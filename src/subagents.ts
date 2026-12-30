import type { DatabaseSync } from 'node:sqlite';
import type { SubagentRequest, Turn, TurnUsage } from './contract.js';
import type { WorkerEvents, WorkerReceipt } from './worker-events.js';
import type { PrincipalMailbox } from './mailbox.js';
import { transaction } from './state-documents.js';
import { returnEnvelopeData } from './turn.js';

export const subagentStatuses = ['running', 'waiting_worker', 'cancel_requested', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
type Status = typeof subagentStatuses[number];
type Terminal = Exclude<Status, 'running' | 'waiting_worker' | 'cancel_requested'>;
export type SubagentUsage = TurnUsage & { cacheWrite: number; totalTokens: number };
type Origin = {
  episodeId: string; sessionId: string;
  requestId?: string; workId?: string; revision?: number;
  steer?: { id: string; state: 'queued' | 'consumed' | 'unconsumed'; text: string; revision: number };
  verificationTools?: string[]; verificationOf?: string;
  ownerMcp?: { version: string; tools: string[] };
  exploration?: boolean;
  request: string; task: string; requestTruncated?: boolean; taskTruncated?: boolean;
};
export type Direction = { id: string; text: string; revision: number };
export type ChildCheckpoint = {
  task: string; contextBrief?: string; timezone?: string; allowedTools?: SubagentRequest['allowedTools'];
  thinkingLevel?: Turn['thinkingLevel']; profile?: { name: string; digest: string };
  summary: string; summaryTruncated?: boolean; lastDirection?: string; direction?: string;
};
type Policy = 'parent' | 'silent' | 'notify';
type Callback = 'waiting' | 'synchronous' | 'disabled' | 'pending' | 'delivering' | 'delivered' | 'failed';
type Row = {
  seq: number; id: string; principal: string; origin: string; model: string; policy: Policy;
  started: number; updated: number; ended: number | null; status: Status;
  tool: string | null; usage: string | null; result: string | null; error: string | null; truncated: number;
  notified: number; callback: Callback; attempts: number; next_try: number; last_error: string | null;
  steer_id: string | null; event_seq: number; recent: string;
};
type Event =
  | { type: 'started' | 'cancel_requested' | 'retry' | 'waiting_worker' | 'resumed' }
  | { type: 'tool_start'; tool: string }
  | { type: 'tool_end'; tool: string; durationMs: number; success: boolean }
  | { type: 'progress'; summary: string }
  | { type: 'steer_queued' | 'steer_consumed' | 'steer_unconsumed'; steerId: string }
  | { type: 'terminal'; status: Terminal }
  | { type: 'callback'; state: Callback; attempt: number };
export type SubagentReturn = {
  subagentId: string; origin: Origin; status: Status; error: string | null;
  summary: string; truncated: boolean; attempt: number; notified: boolean;
};
const maxAttempts = 3;
const maxEvents = 128;
const maxPendingDirections = 32;
const retentionMs = 30 * 86_400_000;

export function excerpt(text: string, bytes: number) {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  while ((buffer[bytes]! & 0xc0) === 0x80) bytes--;
  return buffer.toString('utf8', 0, bytes);
}

function view(row: Row) {
  const { episodeId, sessionId, task, workId, requestId, revision } = JSON.parse(row.origin) as Origin;
  return {
    workId: workId ?? requestId, revision: revision ?? 0,
    subagentId: row.id, episodeId, sessionId, task: excerpt(task, 192), model: row.model,
    status: row.status, startedAt: row.started, lastActivityAt: row.updated, endedAt: row.ended,
    currentTool: row.tool, recent: JSON.parse(row.recent), usage: row.usage && JSON.parse(row.usage),
    error: row.error, notified: Boolean(row.notified), policy: row.policy, pendingSteer: row.steer_id,
    callback: { status: row.callback, attempts: row.attempts, error: row.last_error, nextTryAt: row.next_try || null },
  };
}

// One service writer per volume. A job is also its own return receipt and outbox
// item. No terminal result can commit without its delivery decision.
export class SubagentStore {
  wake?: (principal: string) => void;

  constructor(private readonly db: DatabaseSync, private readonly now: () => number,
    private readonly workers?: WorkerEvents) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS subagents (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, principal TEXT NOT NULL,
        origin TEXT NOT NULL, model TEXT NOT NULL, policy TEXT NOT NULL,
        started INTEGER NOT NULL, updated INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL,
        tool TEXT, usage TEXT, result TEXT, error TEXT, truncated INTEGER NOT NULL DEFAULT 0,
        notified INTEGER NOT NULL DEFAULT 0, callback TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_try INTEGER NOT NULL DEFAULT 0, last_error TEXT, steer_id TEXT,
        event_seq INTEGER NOT NULL DEFAULT 0, recent TEXT NOT NULL DEFAULT '{}', indexed INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS subagent_owner ON subagents(principal,seq);
      CREATE INDEX IF NOT EXISTS subagent_pending ON subagents(principal,next_try) WHERE callback='pending';
      CREATE TABLE IF NOT EXISTS subagent_waiting (
        id TEXT PRIMARY KEY, checkpoint TEXT NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS prune_subagent_waiting AFTER DELETE ON subagents
        BEGIN DELETE FROM subagent_waiting WHERE id=OLD.id; END;
      CREATE TABLE IF NOT EXISTS subagent_directions (
        child TEXT NOT NULL, id TEXT NOT NULL, text TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(child,id)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS prune_subagent_directions AFTER DELETE ON subagents
        BEGIN DELETE FROM subagent_directions WHERE child=OLD.id; END;
      -- A previous writer only had one pending correction. Preserve its full
      -- waiting text across an upgrade and use the short receipt for lost runs.
      INSERT OR IGNORE INTO subagent_directions SELECT s.id,s.steer_id,
        coalesce(json_extract(w.checkpoint,'$.direction'),json_extract(s.origin,'$.steer.text'),''),
        coalesce(json_extract(s.origin,'$.steer.revision'),0)
        FROM subagents s LEFT JOIN subagent_waiting w USING(id)
        WHERE s.steer_id IS NOT NULL AND s.ended IS NULL;
      CREATE TABLE IF NOT EXISTS subagent_events (
        id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL CHECK(length(CAST(data AS BLOB))<=768),
        PRIMARY KEY(id,seq)
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS prune_subagent_events AFTER DELETE ON subagents
        BEGIN DELETE FROM subagent_events WHERE id=OLD.id; END;
    `);
  }

  private row(principal: string, id: string) {
    return this.db.prepare('SELECT * FROM subagents WHERE principal=? AND id=?').get(principal, id) as Row | undefined;
  }

  private prune(principal: string) {
    this.db.prepare(`DELETE FROM subagents WHERE principal=? AND indexed=1 AND callback NOT IN ('pending','delivering')
      AND (ended<? OR seq IN (SELECT seq FROM subagents WHERE principal=? AND indexed=1
      AND callback NOT IN ('pending','delivering') ORDER BY seq DESC LIMIT -1 OFFSET 200))`)
      .run(principal, this.now() - retentionMs, principal);
  }

  hasVerification(principal: string, id: string) {
    return !!this.db.prepare("SELECT 1 FROM subagents WHERE principal=? AND json_extract(origin,'$.verificationOf')=? LIMIT 1")
      .get(principal, id);
  }

  start(principal: string, id: string, origin: Origin, model: string, policy: Exclude<Policy, 'notify'>,
    checkpoint?: ChildCheckpoint) {
    return transaction(this.db, () => {
      this.prune(principal);
      if (origin.verificationOf && this.hasVerification(principal, origin.verificationOf)) return false;
      if (this.db.prepare('SELECT 1 FROM subagents WHERE principal=? LIMIT 1 OFFSET 255').get(principal)) return false;
      const at = this.now();
      this.db.prepare(`INSERT INTO subagents(id,principal,origin,model,policy,started,updated,status,callback)
        VALUES(?,?,?,?,?,?,?,'running',?)`).run(id, principal, JSON.stringify(origin), model, policy, at, at,
          policy === 'parent' ? 'waiting' : 'disabled');
      // Keep admission and the first runnable assignment in the same commit.
      // No model or tool can execute until resume() consumes this record.
      if (checkpoint) this.db.prepare('INSERT INTO subagent_waiting(id,checkpoint) VALUES (?,?)')
        .run(id, JSON.stringify(checkpoint));
      this.append(id, { type: 'started' });
      return true;
    });
  }

  awaitingResult(principal: string, workId: string, current: string[] = [], revision = 0) {
    return !!this.db.prepare(`SELECT 1 FROM subagents WHERE principal=? AND policy='parent'
      AND coalesce(json_extract(origin,'$.workId'),json_extract(origin,'$.requestId'))=?
      AND ((callback IN ('waiting','pending','delivering','failed') AND id NOT IN (SELECT value FROM json_each(?))
        AND coalesce(json_extract(origin,'$.revision'),0)=?)
        OR (json_extract(origin,'$.steer.state') IN ('queued','unconsumed')
          AND json_extract(origin,'$.steer.revision')=?)) LIMIT 1`)
      .get(principal, workId, JSON.stringify(current), revision, revision);
  }

  // Only an actual candidate needs a private review. Reuse the same durable
  // receipt and retry path as an asynchronous child, without starting a job.
  reviewExploration(principal: string, id: string, model: string, finding: string) {
    const origin: Origin = { episodeId: '', sessionId: 'automation', exploration: true,
      request: '', task: 'Review a proposed finding from autonomous exploration.' };
    const saved = transaction(this.db, () => {
      this.prune(principal);
      if (this.db.prepare('SELECT 1 FROM subagents WHERE principal=? LIMIT 1 OFFSET 255').get(principal)) return false;
      const at = this.now();
      this.db.prepare(`INSERT INTO subagents
        (id,principal,origin,model,policy,started,updated,ended,status,result,callback,indexed)
        VALUES(?,?,?,?,'parent',?,?,?,'completed',?,'pending',1)`)
        .run(id, principal, JSON.stringify(origin), model, at, at, at, finding);
      this.append(id, { type: 'terminal', status: 'completed' });
      return true;
    });
    if (saved) this.wake?.(principal);
    return saved;
  }

  private append(id: string, event: Event) {
    const at = this.now();
    const data = JSON.stringify(event);
    const recent = event.type === 'terminal' || event.type === 'callback' ? null : data;
    const seq = Number(this.db.prepare(`UPDATE subagents SET event_seq=event_seq+1,updated=?,recent=coalesce(?,recent)
      WHERE id=? RETURNING event_seq`).get(at, recent, id)!.event_seq);
    this.db.prepare('INSERT INTO subagent_events VALUES (?,?,?,?)').run(id, seq, at, data);
    if (seq > maxEvents) this.db.prepare('DELETE FROM subagent_events WHERE id=? AND seq<=?').run(id, seq - maxEvents);
  }

  activity(id: string, tool: string | null, usage?: SubagentUsage, event?: Event) {
    transaction(this.db, () => {
      const updated = this.db.prepare(`UPDATE subagents SET updated=?,tool=?,usage=coalesce(?,usage)
        WHERE id=? AND ended IS NULL`).run(this.now(), tool, usage ? JSON.stringify(usage) : null, id);
      if (updated.changes && event) this.append(id, event);
    });
  }

  // Called inside the notification outbox transaction, including on callback replay.
  markNotified(principal: string, id: string) {
    return this.db.prepare(`UPDATE subagents SET notified=1 WHERE principal=? AND id=? AND notified=0
      AND policy='parent' AND callback='delivering'`)
      .run(principal, id).changes === 1;
  }

  cancel(principal: string, id: string) {
    if (this.db.prepare('SELECT 1 FROM subagents JOIN subagent_waiting USING(id) WHERE principal=? AND id=?').get(principal, id)) {
      this.finish(principal, id, 'cancelled', '', 'cancelled');
      return { status: 'cancelled', remote: 'Inspect outstanding Worker tasks and cancel separately if authorized.' };
    }
    return transaction(this.db, () => {
      const row = this.row(principal, id);
      if (!row) return { error: 'not_found' };
      if (row.status === 'running') {
        this.db.prepare("UPDATE subagents SET status='cancel_requested' WHERE id=?").run(id);
        this.append(id, { type: 'cancel_requested' });
        return { status: 'cancel_requested' };
      }
      return { status: row.status, unchanged: true };
    });
  }

  waiting(principal?: string, workId?: string) {
    return this.db.prepare(`SELECT principal,id FROM subagents JOIN subagent_waiting USING(id) WHERE ended IS NULL
      AND (? IS NULL OR principal=?) AND (? IS NULL OR json_extract(origin,'$.workId')=?)
      ORDER BY updated,seq`).all(principal ?? null, principal ?? null, workId ?? null, workId ?? null) as
      { principal: string; id: string }[];
  }

  // The checkpoint is a single-use claim. Losing a process after the
  // claim can mean an external write happened. Never replay it on reopen.
  resume(principal: string, id: string) {
    const row = this.row(principal, id);
    if (!row || row.ended !== null || !this.workers) return 'done' as const;
    const initial = row.status === 'running';
    const next = initial || row.steer_id ? undefined : this.workers.next(principal, id);
    if (!initial && !row.steer_id && !next) return 'wait' as const;
    if (next && next.wait > 0) return next.wait;
    const receipt: WorkerReceipt | undefined = next && { delivery: next.delivery,
      event: { ...next.event, origin: this.workers.origin(next.event) } };
    return transaction(this.db, () => {
      const saved = this.db.prepare('DELETE FROM subagent_waiting WHERE id=? RETURNING checkpoint').get(id);
      if (!saved) throw Error('Missing subagent continuation');
      if (!initial) {
        this.db.prepare("UPDATE subagents SET status='running' WHERE id=?").run(id);
        this.append(id, { type: 'resumed' });
      }
      if (receipt) this.workers!.start(receipt.delivery);
      return { initial, origin: JSON.parse(row.origin) as Origin, model: row.model, receipt,
        checkpoint: JSON.parse(String(saved.checkpoint)) as ChildCheckpoint };
    });
  }

  directions(principal: string, id: string) {
    return this.db.prepare(`SELECT d.id,d.text,d.revision FROM subagent_directions d
      JOIN subagents s ON s.id=d.child WHERE s.principal=? AND d.child=? ORDER BY d.rowid`)
      .all(principal, id) as Direction[];
  }

  queueSteer(principal: string, id: string, steerId: string, text = '', revision = 0) {
    const queued = transaction(this.db, () => {
      const steer = JSON.stringify({ id: steerId, state: 'queued', text: excerpt(text, 512), revision });
      const updated = this.db.prepare(`UPDATE subagents SET steer_id=?,origin=json_set(origin,'$.steer',json(?))
        WHERE principal=? AND id=? AND status IN ('running','waiting_worker')
          AND NOT EXISTS (SELECT 1 FROM subagent_directions WHERE child=? LIMIT 1 OFFSET ?)`)
        .run(steerId, steer, principal, id, id, maxPendingDirections - 1);
      if (!updated.changes) return false;
      this.db.prepare('INSERT INTO subagent_directions VALUES (?,?,?,?)').run(id, steerId, text, revision);
      this.append(id, { type: 'steer_queued', steerId });
      return true;
    });
    if (queued) this.workers?.wakeSupervisor?.(principal, id);
    return queued;
  }

  settleDirections(id: string, items: Direction[], consumed: boolean) {
    const settle = () => {
      const remove = this.db.prepare('DELETE FROM subagent_directions WHERE child=? AND id=? RETURNING *');
      let item: Direction | undefined;
      let revision = 0;
      for (const direction of items) {
        const found = remove.get(id, direction.id) as Direction | undefined;
        if (!found) continue;
        item = found;
        if (consumed) revision = Math.max(revision, found.revision);
        this.append(id, { type: consumed ? 'steer_consumed' : 'steer_unconsumed', steerId: found.id });
      }
      if (!item) return;
      const pending = this.db.prepare('SELECT * FROM subagent_directions WHERE child=? ORDER BY rowid DESC LIMIT 1')
        .get(id) as Direction | undefined;
      const last = pending ?? item;
      const steer = JSON.stringify({ id: last.id, text: excerpt(last.text, 512), revision: last.revision,
        state: pending ? 'queued' : consumed ? 'consumed' : 'unconsumed' });
      this.db.prepare(`UPDATE subagents SET steer_id=?,origin=json_set(origin,'$.steer',json(?),'$.revision',
        max(coalesce(json_extract(origin,'$.revision'),0),?)) WHERE id=?`)
        .run(pending?.id ?? null, steer, revision, id);
    };
    if (this.db.isTransaction) settle();
    else transaction(this.db, settle);
  }

  finish(principal: string, id: string, status: Terminal, result: string, error: string | null, truncated = false,
    supervisor?: { checkpoint: ChildCheckpoint; receipt?: WorkerReceipt }) {
    const saved = transaction(this.db, () => {
      const row = this.row(principal, id);
      if (!row || row.ended !== null) return;
      if (row.status === 'cancel_requested' && status !== 'interrupted') {
        status = 'cancelled';
        result = '';
        error = 'cancelled';
      }
      const waiting = this.workers?.settleSupervisor(principal, id, !!supervisor && status === 'completed', supervisor?.receipt);
      // A steer accepted as the old prompt ended still needs a turn. A
      // deliberate cancellation, unlike a late answer, withdraws every item.
      if (supervisor && status === 'completed' && (waiting || row.steer_id)) {
        this.db.prepare("UPDATE subagents SET status='waiting_worker',tool=NULL WHERE id=?").run(id);
        this.db.prepare('INSERT INTO subagent_waiting(id,checkpoint) VALUES (?,?)')
          .run(id, JSON.stringify(supervisor.checkpoint));
        this.append(id, { type: 'waiting_worker' });
        return this.row(principal, id)!;
      }
      if (row.steer_id) this.settleDirections(id, this.directions(principal, id), false);
      this.db.prepare('DELETE FROM subagent_waiting WHERE id=?').run(id);
      const callback = row.policy === 'parent' ? 'pending' : 'disabled';
      this.db.prepare(`UPDATE subagents SET ended=?,status=?,tool=NULL,result=?,error=?,truncated=?,callback=?
        WHERE id=? AND ended IS NULL`).run(this.now(), status, result, error, Number(truncated), callback, id);
      this.append(id, { type: 'terminal', status });
      return this.row(principal, id)!;
    });
    if (saved?.status === 'cancelled') this.workers?.wakeSupervisor?.(principal, id);
    if (saved?.callback === 'pending') this.wake?.(principal);
    return saved;
  }

  // The transcript is a projection in a different database. Its stable entry id
  // makes re-indexing after an interrupted cross-database write safe.
  index(write: (principal: string, id: string, at: number, text: string,
    legacy?: { notified: boolean; status: 'completed' | 'failed' }) => void) {
    for (const row of this.db.prepare('SELECT * FROM subagents WHERE ended IS NOT NULL AND indexed=0').iterate() as Iterable<Row>) {
      try {
        write(row.principal, row.id, row.ended!, `[subagent:${row.id} ${row.status}] ${row.result || row.error || ''}`,
          row.policy === 'notify' && row.callback !== 'synchronous'
            ? { notified: Boolean(row.notified), status: row.status === 'completed' ? 'completed' : 'failed' } : undefined);
        this.db.prepare('UPDATE subagents SET indexed=1 WHERE id=?').run(row.id);
      } catch { console.warn(JSON.stringify({ event: 'subagent_index_failed', subagentId: row.id })); }
    }
  }

  get(principal: string, id: string, offset = 0) {
    const row = this.row(principal, id);
    if (!row) return { error: 'not_found' };
    const result = row.result ?? '';
    if (offset > result.length || /[\uDC00-\uDFFF]/.test(result.charAt(offset))) return { error: 'invalid_offset' };
    const summary = excerpt(result.slice(offset), 4096);
    const next = offset + summary.length;
    return { ...view(row), summary, truncated: Boolean(row.truncated) || next < result.length,
      ...(next < result.length && { nextOffset: next }) };
  }

  list(principal: string, status?: Status, limit = 10, cursor?: number) {
    const rows = this.db.prepare(`SELECT * FROM subagents WHERE principal=? AND (? IS NULL OR status=?)
      AND seq<? ORDER BY seq DESC LIMIT ?`).all(principal, status ?? null, status ?? null,
        cursor ?? Number.MAX_SAFE_INTEGER, limit + 1) as Row[];
    const items = rows.slice(0, limit).map(view);
    while (items.length > 1 && Buffer.byteLength(JSON.stringify(items)) > 13_000) items.pop();
    return { items, ...(rows.length > items.length && { nextCursor: rows[items.length - 1]!.seq }) };
  }

  events(principal: string, id: string, after = 0, limit = 16) {
    const row = this.row(principal, id);
    if (!row) return { error: 'not_found' };
    const oldest = Math.max(1, row.event_seq - maxEvents + 1);
    const events = this.db.prepare('SELECT seq,at,data FROM subagent_events WHERE id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(id, after, limit).map(e => ({ cursor: Number(e.seq), at: e.at, ...JSON.parse(String(e.data)) }));
    const nextCursor = events.at(-1)?.cursor ?? after;
    return { events, oldest, expired: after < oldest - 1, nextCursor, hasMore: nextCursor < row.event_seq };
  }

  recover() {
    for (const row of this.db.prepare(`SELECT * FROM subagents WHERE ended IS NULL AND
      NOT EXISTS (SELECT 1 FROM subagent_waiting w WHERE w.id=subagents.id)`).all() as Row[]) {
      this.finish(row.principal, row.id, 'interrupted', '', 'restart', false);
    }
    for (const row of this.db.prepare("SELECT id FROM subagents WHERE callback='delivering'").all() as { id: string }[]) {
      this.ack(row.id, 'restart');
    }
    for (const row of this.db.prepare('SELECT DISTINCT principal FROM subagents').all()) this.prune(String(row.principal));
    return this.db.prepare("SELECT DISTINCT principal FROM subagents WHERE callback='pending'").all() as { principal: string }[];
  }

  next(principal: string) {
    const now = this.now();
    const row = this.db.prepare(`SELECT * FROM subagents WHERE principal=? AND callback='pending'
      ORDER BY max(next_try,?), coalesce(json_extract(origin,'$.exploration'),0),ended,seq LIMIT 1`)
      .get(principal, now) as Row | undefined;
    if (!row) return;
    return { event: this.event(row), delay: row.next_try - now, queuedAt: row.ended! };
  }

  private event(row: Row) {
    const { ownerMcp, ...origin } = JSON.parse(row.origin) as Origin;
    const summary = origin.exploration ? row.result ?? '' : excerpt(row.result ?? '', 1024);
    const event: SubagentReturn = {
      subagentId: row.id, origin, status: row.status, error: row.error, summary,
      truncated: Boolean(row.truncated) || summary !== row.result, attempt: row.attempts + 1, notified: Boolean(row.notified),
    };
    return event;
  }

  queuedResult(principal: string, workId: string, id: string) {
    const row = this.row(principal, id);
    if (!row || row.callback !== 'pending') return;
    const event = this.event(row);
    if (event.origin.exploration || (event.origin.workId ?? event.origin.requestId) !== workId) return;
    return { ...event, summary: row.result ?? '', truncated: !!row.truncated };
  }

  handled(principal: string, workId: string, id: string) {
    return transaction(this.db, () => {
      if (!this.queuedResult(principal, workId, id)) return false;
      this.db.prepare("UPDATE subagents SET callback='delivered',next_try=0,last_error=NULL WHERE id=?").run(id);
      this.append(id, { type: 'callback', state: 'delivered', attempt: this.row(principal, id)!.attempts });
      return true;
    });
  }

  // The saved envelope always carries the preview. Expand only this
  // review's own claimed results, rechecking space on every inference.
  reviewReports(principal: string, turn: Turn) {
    if (!turn.subagentReturn) return;
    const reports = [turn.subagentReturn, ...(turn.subagentBatch ?? [])].filter(event => event.truncated);
    if (!reports.length) return;
    return async (envelope: string, budget: number) => {
      for (const event of reports) {
        const row = this.row(principal, event.subagentId);
        const original = returnEnvelopeData(event);
        let reason = 'unavailable';
        if (row?.callback === 'delivering' && row.attempts === event.attempt && row.result?.startsWith(event.summary)) {
          const full = returnEnvelopeData({ ...event, summary: row.result, truncated: !!row.truncated,
            report: row.truncated ? 'source_limit' : 'included' });
          const bytes = Buffer.byteLength(full) - Buffer.byteLength(original);
          if (bytes <= budget) {
            envelope = envelope.replace(original, () => full);
            budget -= bytes;
            continue;
          }
          reason = 'context_limit';
        }
        envelope = envelope.replace(original, () => returnEnvelopeData({ ...event, report: reason }));
      }
      return envelope;
    };
  }

  claimReview(principal: string, turn: Turn) {
    const first = turn.subagentReturn!;
    const workId = first.origin.workId ?? first.origin.requestId;
    const batch = [first];
    transaction(this.db, () => {
      if (workId && first.attempt === 1 && !first.notified && !first.origin.exploration) {
        const rows = this.db.prepare(`SELECT * FROM subagents WHERE principal=? AND callback='pending'
          AND id!=? AND next_try<=? AND attempts=0 AND notified=0
          AND coalesce(json_extract(origin,'$.workId'),json_extract(origin,'$.requestId'))=?
          AND coalesce(json_extract(origin,'$.revision'),0)=?
          ORDER BY seq LIMIT 3`).all(principal, first.subagentId, this.now(), workId, first.origin.revision ?? 0) as Row[];
        for (const row of rows) batch.push(this.event(row));
      }
      for (const event of batch) this.claim(event.subagentId);
    });
    if (batch.length > 1) turn.subagentBatch = batch.slice(1);
    return batch;
  }

  finishReview(batch: SubagentReturn[], error?: string) {
    transaction(this.db, () => {
      for (const event of batch) this.ack(event.subagentId, error);
    });
  }

  claim(id: string) {
    const claim = () => {
      const row = this.db.prepare(`UPDATE subagents SET callback='delivering',attempts=attempts+1,next_try=0
        WHERE id=? AND callback='pending' RETURNING attempts`).get(id);
      if (!row) throw new Error('Stale subagent receipt');
      this.append(id, { type: 'callback', state: 'delivering', attempt: Number(row.attempts) });
    };
    if (this.db.isTransaction) claim();
    else transaction(this.db, claim);
  }

  ack(id: string, error?: string) {
    const ack = () => {
      const row = this.db.prepare("SELECT attempts FROM subagents WHERE id=? AND callback='delivering'").get(id);
      if (!row) return;
      if (error === 'yield') {
        this.db.prepare("UPDATE subagents SET callback='pending',attempts=attempts-1 WHERE id=?").run(id);
        this.append(id, { type: 'callback', state: 'pending', attempt: Number(row.attempts) - 1 });
        return;
      }
      const attempt = Number(row.attempts);
      const state = !error ? 'delivered' : attempt < maxAttempts ? 'pending' : 'failed';
      const retry = state === 'pending' ? this.now() + 1000 * attempt : 0;
      this.db.prepare('UPDATE subagents SET callback=?,last_error=?,next_try=? WHERE id=?').run(state, error ?? null, retry, id);
      this.append(id, { type: 'callback', state, attempt });
    };
    if (this.db.isTransaction) ack();
    else transaction(this.db, ack);
  }
}

export function startSubagentReturns(store: SubagentStore, mailbox: PrincipalMailbox, signal: AbortSignal, timeoutMs: number) {
  const pending = store.recover();
  store.wake = mailbox.returns.register(signal, timeoutMs, principal => {
    const next = store.next(principal);
    if (!next) return;
    const turn: Turn = { version: 1, principalId: principal, sessionId: 'subagent-return',
      request: 'chat', state: {}, replyModes: ['text'], text: 'subagent_return', subagentReturn: next.event };
    let batch: SubagentReturn[];
    return {
      turn, delay: next.delay, queuedAt: next.queuedAt, priority: next.event.origin.exploration ? 3 : 2,
      claim() { batch = store.claimReview(principal, turn); },
      finish(error) { store.finishReview(batch, error); },
    };
  });
  signal.addEventListener('abort', () => { store.wake = undefined; }, { once: true });
  for (const { principal } of pending) store.wake(principal);
}
