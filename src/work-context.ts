import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { excerpt } from './subagents.js';

export type WorkLink = { workId: string; revision: number };
type Work = WorkLink & {
  goal: string; instruction: string | null; next: string | null;
  paused: number; reported: number; updated: number;
};
type Observation = WorkLink & {
  executor: string; id: string; at: number; status: string; active: number;
  task: string; detail: string;
};
type Change = 'plan' | 'revise' | 'pause' | 'resume';

const pageSize = 32;
const recentMs = 30 * 60_000;
const maxAge = 30 * 86_400_000;

export function workIdOf(origin?: { workId?: string; requestId?: string }) {
  return origin?.workId ?? origin?.requestId;
}

// Only intent and its version live here. Execution state, evidence and
// delivery remain owned by the two existing receipt stores.
export class WorkContexts {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {
    db.exec(`CREATE TABLE IF NOT EXISTS work_context (
      principal TEXT NOT NULL, workId TEXT NOT NULL, goal TEXT NOT NULL,
      instruction TEXT, next TEXT, revision INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0, reported INTEGER NOT NULL DEFAULT 0,
      updated INTEGER NOT NULL, PRIMARY KEY (principal,workId)
    ) STRICT;`);
  }

  get(principal: string, workId: string) {
    return this.db.prepare(`SELECT workId,goal,instruction,next,revision,paused,reported,updated
      FROM work_context WHERE principal=? AND workId=?`).get(principal, workId) as Work | undefined;
  }

  open(principal: string, goal: string, next?: string, id: string = randomUUID()) {
    // Keep an uncertain submission until its mandate was superseded and
    // the retention window passed. Never infer success from age.
    this.db.prepare(`DELETE FROM worker_submissions AS s WHERE principal=?
      AND json_extract(context,'$.observedAt')<? AND EXISTS (
        SELECT 1 FROM work_context AS c WHERE c.principal=s.principal
        AND c.workId=json_extract(s.context,'$.workId') AND c.revision>json_extract(s.context,'$.revision'))`)
      .run(principal, this.now() - maxAge);
    // Drop orphaned notes only after their execution receipts have expired.
    this.db.prepare(`DELETE FROM work_context AS c WHERE principal=? AND updated<?
      AND NOT EXISTS (SELECT 1 FROM subagents WHERE principal=c.principal
        AND coalesce(json_extract(origin,'$.workId'),json_extract(origin,'$.requestId'))=c.workId)
      AND NOT EXISTS (SELECT 1 FROM worker_submissions WHERE principal=c.principal
        AND json_extract(context,'$.workId')=c.workId)
      AND NOT EXISTS (SELECT 1 FROM worker_origins WHERE principal=c.principal
        AND coalesce(json_extract(context,'$.workId'),json_extract(context,'$.requestId'))=c.workId)`)
      .run(principal, this.now() - maxAge);
    this.db.prepare(`INSERT OR IGNORE INTO work_context(principal,workId,goal,next,updated)
      VALUES (?,?,?,?,?)`).run(principal, id, excerpt(goal, 2048), next ?? null, this.now());
    return this.get(principal, id)!;
  }

  // Upgrade a request-only receipt only on an explicit continuation.
  // Never manufacture a goal for an arbitrary ID supplied by the model.
  private selected(principal: string, workId: string) {
    const current = this.get(principal, workId);
    if (current) return current;
    const legacy = this.db.prepare(`SELECT json_extract(origin,'$.request') AS goal FROM subagents
        WHERE principal=? AND json_extract(origin,'$.workId') IS NULL AND json_extract(origin,'$.requestId')=?
      UNION ALL SELECT json_extract(context,'$.request') FROM worker_origins
        WHERE principal=? AND json_extract(context,'$.workId') IS NULL AND json_extract(context,'$.requestId')=?
      LIMIT 1`).get(principal, workId, principal, workId);
    if (typeof legacy?.goal === 'string') return this.open(principal, legacy.goal, undefined, workId);
  }

  change(principal: string, workId: string, action: Change, instruction?: string, next?: string) {
    const current = this.selected(principal, workId);
    if (!current) return;
    if (action === 'plan' && !next) throw RangeError('Specify the next check or completion condition.');
    if (action !== 'plan' && !instruction) throw RangeError('Specify the latest user direction.');
    if (action === 'resume' && !current.paused) throw RangeError('Work is not paused.');
    if (current.paused && action === 'revise') throw RangeError('Work is paused. Resume only on user authority.');
    const revise = action !== 'plan';
    this.db.prepare(`UPDATE work_context SET instruction=?,next=?,revision=revision+?,paused=?,
      reported=?,updated=? WHERE principal=? AND workId=?`).run(
      revise ? instruction! : current.instruction, next ?? current.next, Number(revise),
      revise ? Number(action === 'pause') : current.paused, revise ? 0 : current.reported,
      this.now(), principal, workId);
    return this.get(principal, workId)!;
  }

  // Work IDs come from local receipts. They cannot select another principal,
  // change a permission or re-open a reported or revoked mandate.
  link(principal: string, requestId: string, goal: string, selected?: string): WorkLink {
    const work = selected ? this.selected(principal, selected) : this.open(principal, goal, undefined, requestId);
    if (!work || work.paused || work.reported) throw Error('Unknown, paused or already reported work.');
    return { workId: work.workId, revision: work.revision };
  }

  restricted(principal: string, origin?: { workId?: string; requestId?: string; revision?: number }) {
    const id = workIdOf(origin);
    if (!id) return false;
    const work = this.get(principal, id);
    // Older releases stored requestId only and did not need a context row.
    return work ? !!work.paused || !!work.reported || work.revision !== (origin?.revision ?? 0) : !!origin?.workId;
  }

  markReported(principal: string, { workId, revision }: WorkLink) {
    return this.db.prepare(`UPDATE work_context SET reported=1,updated=?
      WHERE principal=? AND workId=? AND revision=? AND paused=0 AND reported=0`)
      .run(this.now(), principal, workId, revision).changes === 1;
  }

  private observations(principal: string, workId: string | undefined, cursor: number) {
    // Never select raw tool arguments or a whole report. An observation
    // names its execution so the main agent can retrieve the actual evidence.
    const cutoff = this.now() - recentMs;
    const rows = this.db.prepare(`SELECT * FROM (
      SELECT coalesce(json_extract(origin,'$.workId'),json_extract(origin,'$.requestId')) AS workId,
       coalesce(json_extract(origin,'$.revision'),0) AS revision,'native' AS executor,id,
       updated AS at,status, (ended IS NULL OR callback IN ('pending','delivering','failed')
         OR (policy='parent' AND json_extract(origin,'$.steer.state')='unconsumed')) AS active,
       json_extract(origin,'$.task') AS task,
       json_object('tool',tool,'callback',callback,'error',error,'pendingSteer',steer_id,
         'receiptId',CASE WHEN callback='pending' THEN id END,
         'steer',json_extract(origin,'$.steer'),'latest',json(recent)) AS detail
      FROM subagents WHERE principal=? AND json_extract(origin,'$.exploration') IS NULL
      UNION ALL
      SELECT coalesce(json_extract(context,'$.workId'),json_extract(context,'$.requestId')),
       coalesce(json_extract(context,'$.revision'),0),'worker',task_id,
       coalesce(json_extract(context,'$.observedAt'),0),
       coalesce(json_extract(context,'$.status'),'submitted'),
       (coalesce(json_extract(context,'$.terminal'),0)=0 OR review IS NOT 'completed'),
       json_extract(context,'$.mandate'),
       json_object('env',env,'threadId',json_extract(context,'$.threadId'),
         'workspace',json_extract(context,'$.workspace'),'interactionId',json_extract(context,'$.interactionId'),
         'action',json_extract(context,'$.action'),'steerSent',json_extract(context,'$.steer'),
         'supervisorId',json_extract(context,'$.supervisorId'),'receiptId',receipt,
         'review',CASE WHEN json_extract(context,'$.terminal') THEN coalesce(review,'awaiting_receipt') END)
      FROM (SELECT o.*,
        CASE WHEN json_extract(context,'$.reviewed') THEN 'completed' ELSE
          (SELECT status FROM worker_events w WHERE w.principal=o.principal
            AND json_extract(w.identity,'$[2]')=o.env AND json_extract(w.identity,'$[3]')=o.task_id
            AND json_extract(w.identity,'$[4]')='ticket.' || json_extract(o.context,'$.status') LIMIT 1)
        END AS review,
        (SELECT w.id FROM worker_events w JOIN worker_delivery d USING(id)
          WHERE w.principal=o.principal AND w.status='pending' AND d.running=0
          AND json_extract(o.context,'$.supervisorId') IS NULL
          AND json_extract(w.identity,'$[2]')=o.env AND json_extract(w.identity,'$[3]')=o.task_id
          AND json_extract(w.identity,'$[4]')!='ticket.interaction_required' LIMIT 1) AS receipt
        FROM worker_origins o WHERE principal=? AND json_extract(context,'$.observedAt') IS NOT NULL)
      UNION ALL
      SELECT json_extract(context,'$.workId'),json_extract(context,'$.revision'),'submission',request_key,
       json_extract(context,'$.observedAt'),'unconfirmed',1,json_extract(context,'$.mandate'),
       json_object('env',env,'workspace',json_extract(context,'$.workspace'),
         'supervisorId',json_extract(context,'$.supervisorId'))
      FROM worker_submissions WHERE principal=?
    ) WHERE workId IS NOT NULL AND (? IS NULL OR workId=?) AND (? IS NOT NULL OR active OR at>=?)
      ORDER BY active DESC,at DESC,executor,workId,id LIMIT ? OFFSET ?`)
      .all(principal, principal, principal, workId ?? null, workId ?? null, workId ?? null, cutoff, pageSize + 1, cursor) as Observation[];
    return rows;
  }

  page(principal: string, workId?: string, cursor = 0) {
    const observations = this.observations(principal, workId, cursor);
    const grouped = new Map<string, Observation[]>();
    for (const item of observations.slice(0, pageSize)) {
      const group = grouped.get(item.workId) ?? [];
      group.push(item);
      grouped.set(item.workId, group);
    }
    if (workId && !cursor && !grouped.has(workId) && this.get(principal, workId)) grouped.set(workId, []);
    const items = [...grouped].map(([id, items]) => {
      const work = this.get(principal, id);
      return {
        workId: id, goal: work?.goal, revision: work?.revision ?? 0,
        instruction: work?.instruction ?? undefined, next: work?.next ?? undefined,
        paused: !!work?.paused, reported: !!work?.reported,
        executions: items.map(({ executor, id, revision, status, at, task, detail }) => ({
          executor, id, revision, status, at, task: excerpt(task, 240),
          ...Object.fromEntries(Object.entries(JSON.parse(detail)).filter(([, value]) => value != null)),
        })),
      };
    });
    return { items, nextCursor: observations.length > pageSize ? cursor + pageSize : undefined };
  }

  // Render only into Pi's cloned input, never a saved message or system prefix.
  header(principal: string, workId?: string, budget = 6144) {
    const { items, nextCursor } = this.page(principal, workId);
    if (!items.length) return '';
    const data: object[] = [];
    const render = () => '<untrusted_work>\n' + JSON.stringify({
      items: data, more: data.length < items.length || nextCursor !== undefined,
    }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e') + '\n</untrusted_work>';
    // Reserve room for the ID, current direction and status before adding
    // observations. Even heavily escaped progress cannot hide an entire job.
    for (const work of items.slice(0, 6)) {
      const first = work.executions[0];
      const short = { workId: work.workId, revision: work.revision, paused: work.paused, reported: work.reported,
        goal: work.goal && excerpt(work.goal, 120), instruction: work.instruction && excerpt(work.instruction, 256),
        executions: first && [{ executor: first.executor, id: first.id, revision: first.revision,
          status: first.status, at: first.at }], more: true };
      data.push(short);
      if (Buffer.byteLength(render()) > budget) {
        data[data.length - 1] = { workId: work.workId, revision: work.revision, paused: work.paused, more: true };
        if (Buffer.byteLength(render()) > budget) { data.pop(); break; }
      }
    }
    for (let index = 0; index < data.length; index++) {
      const work = items[index]!;
      const goal = work.goal && excerpt(work.goal, 320);
      for (let count = Math.min(1, work.executions.length); count <= Math.min(6, work.executions.length); count++) {
        const previous = data[index]!;
        data[index] = { ...work, goal, executions: work.executions.slice(0, count),
          more: count < work.executions.length || goal !== work.goal };
        if (Buffer.byteLength(render()) > budget) { data[index] = previous; break; }
      }
    }
    const header = render();
    return Buffer.byteLength(header) <= budget ? header : '';
  }
}
