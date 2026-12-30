import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { principalPattern, type Turn } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { transaction } from './state-documents.js';
import type { TurnErrorCategory } from './turn.js';

const sources = ['codex', 'agy', 'acp', 'pi'] as const;
export function workerTicket(source: string, kind: string) {
  return sources.some(name => name === source) && kind.startsWith('ticket.');
}

const identifier = z.string().trim().min(1).max(256);
export const workerEvent = z.object({
  source: z.enum(sources),
  kind: z.enum(['ticket.completed', 'ticket.failed', 'ticket.interrupted', 'ticket.interaction_required']),
  principal: z.string().regex(principalPattern),
  timestamp: z.number().optional(),
  payload: z.looseObject({ env: identifier, taskId: identifier, interactionId: identifier.optional() }),
}).refine(event => event.kind !== 'ticket.interaction_required' || !!event.payload.interactionId);

type WorkerEvent = z.infer<typeof workerEvent>;
type Origin = { episodeId: string; request: string; mandate: string; requestId?: string; workId?: string;
  revision?: number; supervisorId?: string };
type WorkerRecord = Origin & {
  observedAt?: number; status?: string; terminal?: boolean; workspace?: string; threadId?: string; turnId?: string;
  requestKey?: string; requestRef?: string; fingerprint?: string; interactionId?: string; action?: string; steer?: { revision: number; text: string };
  answered?: string[]; continuedBy?: string; reviewed?: boolean;
};
export type WorkerReturn = WorkerEvent & { origin?: Origin; receivedRevision?: number };
export type WorkerDelivery = { id: string; attempt: number; reviewOnly: boolean };

export type WorkerReceipt = { delivery: WorkerDelivery; event: WorkerReturn };

// Only these tools can be exposed during an uncertain-write recovery.
const reviewTools = new Set(['history_search', 'subagent_get', 'subagent_events',
  'attention_policy_get', 'mcp__codex__worker_task', 'mcp__codex__worker_sessions']);
export const workerReviewTool = (name: string) => reviewTools.has(name);

// Share the private SQLite connection, but keep worker receipts independent of
// trigger rules, audit pruning, cooldowns and the notification outbox.
export class WorkerEvents {
  wake?: (principal: string) => void;
  wakeSupervisor?: (principal: string, id: string) => void;
  private readonly inFlight = new Set<{ principal: string; env: string }>();
  private readonly abandoned: { id: string }[];
  constructor(private readonly db: DatabaseSync, private readonly now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_origins (
        principal TEXT NOT NULL, env TEXT NOT NULL, task_id TEXT NOT NULL, context TEXT NOT NULL,
        PRIMARY KEY (principal, env, task_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS worker_submissions (
        principal TEXT NOT NULL, env TEXT NOT NULL, request_key TEXT NOT NULL, context TEXT NOT NULL,
        PRIMARY KEY (principal, env, request_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS worker_events (
        id TEXT PRIMARY KEY, principal TEXT NOT NULL, identity TEXT NOT NULL UNIQUE,
        event TEXT, status TEXT NOT NULL CHECK(status IN ('pending','completed','failed'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worker_pending ON worker_events(principal) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS worker_task_events ON worker_events(
        principal,json_extract(identity,'$[2]'),json_extract(identity,'$[3]'));
      -- Preserve the five-column receipt format for rollback to older writers.
      CREATE TABLE IF NOT EXISTS worker_delivery (
        id TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
        due INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0,
        review_only INTEGER NOT NULL DEFAULT 0, manual INTEGER NOT NULL DEFAULT 0, last_error TEXT
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS worker_delivery_prune AFTER DELETE ON worker_events
        BEGIN DELETE FROM worker_delivery WHERE id=old.id; END;
      -- Older pending rows may already have invoked tools before interruption.
      INSERT OR IGNORE INTO worker_delivery(id,review_only)
        SELECT id,1 FROM worker_events WHERE status='pending';
    `);
    const columns = db.prepare('PRAGMA table_info(worker_delivery)').all();
    for (const name of ['queued_at', 'escalated']) {
      if (!columns.some(column => column.name === name))
        db.exec('ALTER TABLE worker_delivery ADD COLUMN ' + name + ' INTEGER NOT NULL DEFAULT 0');
    }
    // A resumed child may claim a ticket before the HTTP listener opens.
    // Only receipts already running when this writer opened were interrupted.
    this.abandoned = db.prepare(`SELECT id FROM worker_events JOIN worker_delivery USING(id)
      WHERE status='pending' AND running=1`).all() as { id: string }[];
  }

  holdUnbound(principal: string, env: string) {
    // A child's submit can race the webhook even while its parent is idle.
    // Only defer unknown tickets in this environment until the call settles.
    const request = { principal, env };
    this.inFlight.add(request);
    return () => {
      this.inFlight.delete(request);
      this.wake?.(principal);
    };
  }

  // The remote idempotency key is known before transport. On an uncertain
  // result retain the intent, but do not infer a task ID or retry the call.
  submitting(principal: string, env: string, key: string, origin: Origin, workspace?: string,
    args?: Record<string, unknown>) {
    // Bind even the portion of a mandate beyond its redacted display excerpt.
    // The Worker keys requests by actor and environment, independently of text.
    const fingerprint = args && createHash('sha256')
      .update(JSON.stringify(args, Object.keys(args).sort())).digest('hex');
    const row = this.db.prepare(`SELECT context FROM worker_submissions WHERE principal=? AND env=? AND request_key=?
      UNION ALL SELECT context FROM worker_origins WHERE principal=? AND env=?
        AND json_extract(context,'$.requestKey')=? LIMIT 1`).get(principal, env, key, principal, env, key);
    if (row) {
      const old = JSON.parse(String(row.context)) as WorkerRecord;
      if (old.workId !== origin.workId || old.revision !== origin.revision || old.supervisorId !== origin.supervisorId
        || old.fingerprint !== fingerprint
        || old.mandate !== origin.mandate || (!fingerprint && old.workspace !== workspace))
        throw Error('Submission key already belongs to another request.');
      return;
    }
    const requestRef = createHash('sha256').update(key).digest('hex');
    this.db.prepare('INSERT INTO worker_submissions VALUES (?,?,?,?)')
      .run(principal, env, key, JSON.stringify({ ...origin, workspace, fingerprint, requestKey: key, requestRef, observedAt: this.now() }));
    return true;
  }

  rejected(principal: string, env: string, key: string, ref: unknown) {
    if (typeof ref !== 'string') return;
    this.db.prepare(`DELETE FROM worker_submissions WHERE principal=? AND env=? AND request_key=?
      AND json_extract(context,'$.requestRef')=?`).run(principal, env, key, ref);
  }

  // An authenticated callback or owned task view can race, or replace,
  // the submit response. Never correlate by workspace or arrival order alone.
  correlate(principal: string, env: string, id: string, data: Record<string, unknown>) {
    const { workspace, requestRef } = data;
    if (typeof workspace !== 'string' || typeof requestRef !== 'string' || !/^[0-9a-f]{64}$/.test(requestRef)) return;
    const row = this.db.prepare(`SELECT request_key,context FROM worker_submissions WHERE principal=? AND env=?
      AND json_extract(context,'$.workspace')=? AND json_extract(context,'$.requestRef')=?`)
      .get(principal, env, workspace, requestRef);
    if (row) this.confirm(principal, env, String(row.request_key), id, JSON.parse(String(row.context)));
  }

  confirm(principal: string, env: string, key: string, taskId: string, origin: Origin) {
    const bind = () => {
      const row = this.db.prepare('SELECT context FROM worker_submissions WHERE principal=? AND env=? AND request_key=?')
        .get(principal, env, key);
      if (!row) return; // identical, already confirmed submission
      const submitted = JSON.parse(String(row.context)) as WorkerRecord;
      if (submitted.workId !== origin.workId || submitted.revision !== origin.revision
        || submitted.supervisorId !== origin.supervisorId) return;
      if (this.lookup(principal, env, taskId)) return;
      this.remember(principal, env, taskId, submitted);
      if (this.lookup(principal, env, taskId)?.requestKey !== key) return;
      this.db.prepare('DELETE FROM worker_submissions WHERE principal=? AND env=? AND request_key=?')
        .run(principal, env, key);
      return true;
    };
    return this.db.isTransaction ? bind() : transaction(this.db, bind);
  }

  remember(principal: string, env: string, taskId: string, origin: Origin) {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO worker_origins VALUES (?,?,?,?)')
      .run(principal, env, taskId, JSON.stringify({ ...origin, observedAt: this.now() }));
    if (!inserted.changes) return;
    // The webhook may beat the submission response while the foreground
    // still owns the mailbox. Preserve the observed state in either order.
    const early = this.db.prepare(`SELECT event FROM worker_events WHERE principal=? AND status='pending'
      AND json_extract(identity,'$[2]')=? AND json_extract(identity,'$[3]')=?
      ORDER BY json_extract(identity,'$[4]')='ticket.interaction_required',rowid LIMIT 1`)
      .get(principal, env, taskId);
    if (early?.event) this.observeEvent(JSON.parse(String(early.event)));
    this.db.prepare(`DELETE FROM worker_origins WHERE rowid IN (
      SELECT rowid FROM worker_origins o WHERE principal=? AND json_extract(context,'$.supervisorId') IS NULL
        AND NOT EXISTS (SELECT 1 FROM worker_events w WHERE w.principal=o.principal AND w.status='pending'
          AND json_extract(w.identity,'$[2]')=o.env AND json_extract(w.identity,'$[3]')=o.task_id) AND
        (json_extract(context,'$.terminal')=1 OR json_extract(context,'$.observedAt') IS NULL)
        ORDER BY rowid DESC LIMIT -1 OFFSET 500
    )`).run(principal);
  }

  lookup(principal: string, env: string, taskId: string): WorkerRecord | undefined {
    const row = this.db.prepare('SELECT context FROM worker_origins WHERE principal=? AND env=? AND task_id=?')
      .get(principal, env, taskId) as { context: string } | undefined;
    return row && JSON.parse(row.context);
  }

  ownsThread(principal: string, supervisorId: string | undefined, env: string, threadId: string,
    workId?: string, workspace?: unknown) {
    return !!this.db.prepare(`SELECT 1 FROM worker_origins WHERE principal=? AND env=?
      AND json_extract(context,'$.supervisorId') IS ? AND json_extract(context,'$.threadId')=?
      AND coalesce(json_extract(context,'$.workId'),json_extract(context,'$.requestId')) IS ?
      AND json_extract(context,'$.workspace') IS ? LIMIT 1`)
      .get(principal, env, supervisorId ?? null, threadId, workId ?? null, typeof workspace === 'string' ? workspace : null);
  }

  supervised(principal: string, id: string) {
    return this.db.prepare(`SELECT env,task_id AS taskId,json_extract(context,'$.status') AS status,
      json_extract(context,'$.workspace') AS workspace,json_extract(context,'$.threadId') AS threadId,
      json_extract(context,'$.interactionId') AS interactionId FROM worker_origins
      WHERE principal=? AND json_extract(context,'$.supervisorId')=? AND json_extract(context,'$.reviewed') IS NULL
      ORDER BY rowid DESC LIMIT 16`).all(principal, id);
  }

  // Called in the same transaction as the supervising child's checkpoint
  // or terminal result. The child keeps future tickets after escalating a
  // particular question that it could not answer.
  settleSupervisor(principal: string, supervisorId: string, success: boolean, receipt?: WorkerReceipt) {
    if (receipt) {
      const { delivery, event } = receipt;
      if (event.principal !== principal || this.origin(event)?.supervisorId !== supervisorId)
        throw Error('Supervisor receipt mismatch');
      if (success && (event.kind !== 'ticket.interaction_required' || this.superseded(event))) {
        this.finish(delivery.id);
      } else {
        this.db.prepare(`UPDATE worker_delivery SET escalated=1,running=0,attempts=0,due=0,
          review_only=max(review_only,?) WHERE id=? AND running=1 AND attempts=?`)
          .run(Number(!success), delivery.id, delivery.attempt);
        this.wake?.(principal);
      }
    }
    if (success && this.db.prepare(`SELECT 1 FROM worker_origins WHERE principal=?
      AND json_extract(context,'$.supervisorId')=? AND json_extract(context,'$.reviewed') IS NULL
      UNION ALL SELECT 1 FROM worker_submissions WHERE principal=?
      AND json_extract(context,'$.supervisorId')=? LIMIT 1`)
      .get(principal, supervisorId, principal, supervisorId)) return true;
    // A cancelled or lost supervisor must never strand a live Worker.
    const detached = this.db.prepare(`UPDATE worker_origins SET context=json_remove(context,'$.supervisorId')
      WHERE principal=? AND json_extract(context,'$.supervisorId')=?`).run(principal, supervisorId);
    this.db.prepare(`UPDATE worker_submissions SET context=json_remove(context,'$.supervisorId')
      WHERE principal=? AND json_extract(context,'$.supervisorId')=?`).run(principal, supervisorId);
    if (detached.changes) this.wake?.(principal);
    return false;
  }

  origin({ principal, payload }: WorkerEvent): Origin | undefined {
    const record = this.lookup(principal, payload.env, payload.taskId);
    if (!record) return;
    // The local snapshot changes over time. Do not copy it into history or
    // the immutable callback envelope used to verify a long report.
    const { episodeId, request, mandate, requestId, workId, revision, supervisorId } = record;
    return { episodeId, request, mandate, ...(requestId && { requestId }),
      ...(workId && { workId }), ...(revision !== undefined && { revision }), ...(supervisorId && { supervisorId }) };
  }

  observe(principal: string, env: string, id: string, data: Record<string, unknown>, action?: string,
    steer?: WorkerRecord['steer'], respondedTo?: string) {
    const origin = this.lookup(principal, env, id);
    if (!origin || origin.terminal) return;
    const field = (value: unknown) => typeof value === 'string' && /^[\w./:@-]{1,256}$/.test(value) ? value : undefined;
    const status = field(data.status) ?? origin.status;
    const terminal = ['completed', 'failed', 'interrupted', 'cancelled'].includes(status ?? '');
    // A submit response can have been built before a question webhook.
    // Empty pages (including nonzero offsets) cannot revoke that question.
    const resolved = action === 'respond' ? field(respondedTo) ?? origin.interactionId : undefined;
    const answered = resolved ? [...new Set([...(origin.answered ?? []), resolved])] : origin.answered;
    const open = (id: unknown) => {
      const value = field(id);
      return value && !answered?.includes(value) ? value : undefined;
    };
    const pending = Array.isArray(data.interactions) && data.interactions.find(item => open(item?.id));
    const interactionId = terminal ? undefined : open(data.interactionId) ?? open(pending?.id) ?? open(origin.interactionId);
    const observation: WorkerRecord = {
      ...origin, observedAt: this.now(), terminal, interactionId, answered,
      status: interactionId ? 'interaction_required' : status,
      // A steering acknowledgement records delivery. The main agent still
      // verifies the final result against the instruction before reporting.
      ...(steer && !terminal && { steer, revision: steer.revision }),
      workspace: field(data.workspace) ?? origin.workspace,
      threadId: field(data.threadId ?? data.thread_id) ?? origin.threadId,
      turnId: field(data.turnId ?? data.turn_id) ?? origin.turnId,
      action: terminal ? undefined : action ?? origin.action,
    };
    this.db.prepare('UPDATE worker_origins SET context=? WHERE principal=? AND env=? AND task_id=?')
      .run(JSON.stringify(observation), principal, env, id);
    if (terminal || resolved) this.retire(principal, env, id, terminal ? undefined : resolved);
  }

  // An acknowledgement of a specific response remains true after later
  // steering, other interactions, retries and out-of-order webhooks.
  private retire(principal: string, env: string, taskId: string, interaction?: string, result = false) {
    const rows = this.db.prepare(`SELECT w.id FROM worker_events w JOIN worker_delivery d USING(id)
      WHERE principal=? AND status='pending' AND running=0
        AND json_extract(identity,'$[2]')=? AND json_extract(identity,'$[3]')=?
        AND (json_extract(identity,'$[4]')!='ticket.interaction_required')=?
        AND (? IS NULL OR json_extract(identity,'$[5]')=?)`)
      .all(principal, env, taskId, Number(result), interaction ?? null, interaction ?? null);
    for (const row of rows) this.finish(String(row.id));
  }

  continued(principal: string, env: string, taskId: string, successor: string) {
    if (taskId === successor) return;
    const old = this.lookup(principal, env, taskId);
    const next = this.lookup(principal, env, successor);
    if (!old?.terminal || !old.threadId || !old.workId || !next?.requestKey || old.workId !== next.workId
      || old.supervisorId !== next.supervisorId || (next.threadId && old.threadId !== next.threadId)
      || (old.workspace && next.workspace && old.workspace !== next.workspace)) return;
    transaction(this.db, () => {
      this.db.prepare(`UPDATE worker_origins SET context=json_set(context,'$.continuedBy',?,'$.reviewed',1)
        WHERE principal=? AND env=? AND task_id=?`).run(successor, principal, env, taskId);
      this.retire(principal, env, taskId, undefined, true);
    });
  }

  superseded(event: WorkerEvent) {
    const current = this.lookup(event.principal, event.payload.env, event.payload.taskId);
    if (!current) return false;
    if (current.terminal) return !!current.continuedBy || event.kind !== 'ticket.' + current.status;
    return event.kind === 'ticket.interaction_required' && !!event.payload.interactionId
      && !!current.answered?.includes(event.payload.interactionId);
  }

  private observeEvent({ principal, kind, payload }: WorkerEvent) {
    this.observe(principal, payload.env, payload.taskId, { ...payload, status: kind.slice('ticket.'.length) });
  }

  // A question from a worker leaves its terminal receipt outstanding.
  awaitingResult(principal: string, workId: string, current: string[] = [], revision = 0) {
    if (this.db.prepare(`SELECT 1 FROM worker_submissions WHERE principal=?
      AND json_extract(context,'$.workId')=? AND json_extract(context,'$.revision')=? LIMIT 1`)
      .get(principal, workId, revision)) return true;
    return !!this.db.prepare(`SELECT 1 FROM worker_origins o
      WHERE principal=? AND coalesce(json_extract(context,'$.workId'),json_extract(context,'$.requestId'))=?
      AND coalesce(json_extract(context,'$.revision'),0)=? AND json_extract(context,'$.reviewed') IS NULL AND NOT EXISTS (
        SELECT 1 FROM worker_events w WHERE w.principal=o.principal
        AND json_extract(w.identity,'$[2]')=o.env AND json_extract(w.identity,'$[3]')=o.task_id
        AND json_extract(w.identity,'$[4]')!='ticket.interaction_required'
        AND (w.status='completed' OR w.id IN (SELECT value FROM json_each(?)))
      ) LIMIT 1`).get(principal, workId, revision, JSON.stringify(current));
  }

  receive(event: WorkerEvent) {
    const receipt = this.accept(event);
    const supervisor = this.origin(event)?.supervisorId;
    if (supervisor) this.wakeSupervisor?.(event.principal, supervisor);
    else this.wake?.(event.principal);
    return receipt;
  }

  // An owned terminal read can replace a lost webhook. Use the same
  // identity and report reader. Never restart an exhausted delivery here.
  recoverTerminal(principal: string, env: string, taskId: string, task: Record<string, unknown>) {
    const row = this.lookup(principal, env, taskId);
    if (!row?.terminal || row.reviewed || !row.requestRef || task.requestRef !== row.requestRef
      || task.env !== env || row.status !== task.status || !row.workspace || task.workspace !== row.workspace
      || (row.threadId && row.threadId !== task.thread_id) || (row.turnId && row.turnId !== task.turn_id)) return;
    const event = workerEvent.safeParse({ principal, source: task.webhookSource, kind: 'ticket.' + row.status,
      payload: { env, taskId, workspace: row.workspace, threadId: row.threadId, turnId: row.turnId,
        status: row.status, payloadTruncated: true } });
    if (event.success && !this.db.prepare(`SELECT 1 FROM worker_events WHERE principal=?
      AND json_extract(identity,'$[2]')=? AND json_extract(identity,'$[3]')=?
      AND json_extract(identity,'$[4]')=? LIMIT 1`).get(principal, env, taskId, event.data.kind)) this.receive(event.data);
  }

  accept(event: WorkerEvent) {
    const { principal, source, kind, payload } = event;
    const identity = JSON.stringify([principal, source, payload.env, payload.taskId, kind,
      kind === 'ticket.interaction_required' ? payload.interactionId : null]);
    return transaction(this.db, () => {
      this.correlate(principal, payload.env, payload.taskId, payload);
      const previous = this.db.prepare('SELECT id,status FROM worker_events WHERE identity=?')
        .get(identity) as { id: string; status: string } | undefined;
      if (previous && previous.status !== 'failed') {
        return { accepted: false, decision: 'deduped', eventId: previous.id };
      }
      const eventId = previous?.id ?? randomUUID();
      if (previous) {
        // Old builds discarded failed payloads. Only refill an absent payload,
        // and never let an explicit resend start a fresh series of retries.
        this.db.prepare("UPDATE worker_events SET status='pending',event=coalesce(event,?) WHERE id=?")
          .run(JSON.stringify(event), eventId);
        this.db.prepare(`INSERT INTO worker_delivery(id,review_only,manual) VALUES (?,1,1)
          ON CONFLICT(id) DO UPDATE SET due=0,running=0,review_only=1,manual=1`).run(eventId);
      } else {
        const receivedRevision = kind === 'ticket.interaction_required' ? this.origin(event)?.revision : undefined;
        this.db.prepare("INSERT INTO worker_events VALUES (?,?,?,?,'pending')")
          .run(eventId, principal, identity, JSON.stringify({ ...event, receivedRevision }));
        this.db.prepare('INSERT INTO worker_delivery(id,queued_at) VALUES (?,?)').run(eventId, this.now());
        if (!this.superseded(event)) this.observeEvent(event);
      }
      if (this.retired(event)) this.finish(eventId);
      return { accepted: true, decision: 'queued_main', eventId };
    });
  }

  pending() {
    return this.db.prepare("SELECT DISTINCT principal FROM worker_events WHERE status='pending'").all() as { principal: string }[];
  }

  private retired(event: WorkerEvent) {
    if (event.kind === 'ticket.interaction_required') return this.superseded(event);
    const record = this.lookup(event.principal, event.payload.env, event.payload.taskId);
    return !!record?.continuedBy && event.kind === 'ticket.' + record.status;
  }

  queuedResult(principal: string, workId: string, id: string) {
    const row = this.db.prepare(`SELECT event FROM worker_events JOIN worker_delivery USING(id)
      WHERE principal=? AND id=? AND status='pending' AND running=0`).get(principal, id);
    if (!row?.event) return;
    const event = JSON.parse(String(row.event)) as WorkerEvent;
    const origin = this.origin(event);
    if (event.kind === 'ticket.interaction_required' || !origin || origin.supervisorId
      || (origin.workId ?? origin.requestId) !== workId) return;
    return { ...event, origin };
  }

  receipts(principal: string, taskId: string) {
    // This is delivery metadata, never the untrusted event or original mandate.
    return this.db.prepare(`SELECT json_extract(identity,'$[1]') AS source,
      json_extract(identity,'$[2]') AS env,json_extract(identity,'$[4]') AS kind,
      id AS eventId,status AS deliveryStatus,attempts,last_error AS lastError
      FROM worker_events w LEFT JOIN worker_delivery USING(id)
      WHERE principal=? AND json_extract(identity,'$[3]')=? ORDER BY w.rowid DESC LIMIT 20`)
      .all(principal, taskId);
  }

  interrupted() {
    return this.abandoned.splice(0);
  }

  next(principal: string, supervisorId?: string) {
    const now = this.now();
    const row = this.db.prepare(`SELECT id,event,attempts,due,review_only,queued_at
      FROM worker_events w JOIN worker_delivery USING(id) LEFT JOIN worker_origins o
        ON o.principal=w.principal AND o.env=json_extract(identity,'$[2]') AND o.task_id=json_extract(identity,'$[3]')
      WHERE w.principal=? AND status='pending' AND running=0
        AND CASE WHEN escalated=0 THEN json_extract(o.context,'$.supervisorId') END IS ?
        AND (o.context IS NOT NULL OR json_extract(identity,'$[2]') NOT IN (SELECT value FROM json_each(?)))
      ORDER BY max(due,?),
        json_extract(identity,'$[4]')!='ticket.interaction_required',w.rowid LIMIT 1`)
      .get(principal, supervisorId ?? null, JSON.stringify([...this.inFlight]
        .filter(call => call.principal === principal).map(call => call.env)), now) as
        { id: string; event: string; attempts: number; due: number; review_only: number; queued_at: number } | undefined;
    if (!row) return;
    const delivery = { id: row.id, attempt: row.attempts + 1, reviewOnly: !!row.review_only };
    return { delivery, event: JSON.parse(row.event) as WorkerReturn, wait: row.due - now, queuedAt: row.queued_at };
  }

  claimReview(principal: string, turn: Turn) {
    const first = turn.worker!;
    const delivery = turn.workerDelivery!;
    const origin = this.origin(first);
    const workId = origin?.workId ?? origin?.requestId;
    const batch: WorkerReceipt[] = [];
    // Questions need their own answer. A truncated result gets its own
    // context budget and verified full-report fetch. Never mix recovery scopes.
    const short = (event: WorkerEvent) => event.kind !== 'ticket.interaction_required'
      && !event.payload.finalTextTruncated && !event.payload.payloadTruncated;
    transaction(this.db, () => {
      this.start(delivery);
      if (!workId || origin?.supervisorId || delivery.attempt !== 1 || delivery.reviewOnly || !short(first) || this.superseded(first)) return;
      const rows = this.db.prepare(`SELECT w.id,w.event FROM worker_events w
        JOIN worker_delivery d ON d.id=w.id JOIN worker_origins o ON o.principal=w.principal
          AND o.env=json_extract(w.identity,'$[2]') AND o.task_id=json_extract(w.identity,'$[3]')
        WHERE w.principal=? AND w.status='pending' AND d.running=0 AND d.due<=? AND d.attempts=0 AND d.review_only=0
          AND json_extract(o.context,'$.supervisorId') IS NULL
          AND coalesce(json_extract(o.context,'$.workId'),json_extract(o.context,'$.requestId'))=?
          AND coalesce(json_extract(o.context,'$.revision'),0)=?
        ORDER BY w.rowid LIMIT 3`).all(principal, this.now(), workId, origin?.revision ?? 0);
      let bytes = Buffer.byteLength(JSON.stringify(first));
      for (const row of rows) {
        const event: WorkerReturn = JSON.parse(String(row.event));
        if (!short(event) || this.superseded(event)) continue;
        event.origin = this.origin(event);
        bytes += Buffer.byteLength(JSON.stringify(event));
        if (bytes > 16_384) break; // split into separate reviews, never truncate
        const sibling = { id: String(row.id), attempt: 1, reviewOnly: false };
        this.start(sibling);
        batch.push({ delivery: sibling, event });
      }
    });
    if (batch.length) turn.workerBatch = batch;
    return [delivery, ...batch.map(item => item.delivery)];
  }

  start({ id, attempt }: WorkerDelivery) {
    const result = this.db.prepare(`UPDATE worker_delivery SET attempts=?,running=1
      WHERE id=? AND running=0 AND attempts=? AND EXISTS
        (SELECT 1 FROM worker_events w WHERE w.id=worker_delivery.id AND w.status='pending')`)
      .run(attempt, id, attempt - 1);
    if (!result.changes) throw new Error('Worker receipt unavailable');
  }

  // Persist before executing any tool with possible side effects. Even if
  // the model fails after the tool returns, a retry may only inspect state.
  markEffect({ id, attempt }: WorkerDelivery) {
    const result = this.db.prepare('UPDATE worker_delivery SET review_only=1 WHERE id=? AND attempts=? AND running=1')
      .run(id, attempt);
    if (!result.changes) throw new Error('Worker receipt unavailable');
  }

  finishReview(batch: WorkerDelivery[], failure: TurnErrorCategory | 'yield' | undefined, delays: readonly number[]) {
    transaction(this.db, () => {
      for (const { id, attempt } of batch) {
        if (failure === 'yield') {
          // Keep the side-effect fence. A user interruption costs no retry.
          const row = this.db.prepare('SELECT event FROM worker_events WHERE id=?').get(id);
          if (row?.event && this.retired(JSON.parse(String(row.event)))) this.finish(id);
          else this.db.prepare('UPDATE worker_delivery SET running=0,attempts=attempts-1,due=0 WHERE id=? AND running=1')
            .run(id);
        } else {
          const retryMs = this.finish(id, failure, delays);
          if (failure) console.warn(JSON.stringify({ event: 'worker_return_failed', eventId: id,
            attempt, category: failure, retryMs }));
        }
      }
    });
  }

  finish(id: string, failure?: TurnErrorCategory, delays: readonly number[] = [], interrupted = false) {
    const finish = () => {
      if (failure) {
        const row = this.db.prepare('SELECT event FROM worker_events WHERE id=?').get(id);
        if (row?.event && this.retired(JSON.parse(String(row.event)))) failure = undefined;
      }
      const { attempts, manual } = this.db.prepare('SELECT attempts,manual FROM worker_delivery WHERE id=?').get(id)!;
      const delay = failure && !manual ? delays[Number(attempts) - 1] : undefined;
      this.db.prepare('UPDATE worker_delivery SET running=0,last_error=?,due=?,review_only=max(review_only,?) WHERE id=?')
        .run(failure ?? null, delay === undefined ? 0 : this.now() + delay, interrupted ? 1 : 0, id);
      if (delay !== undefined) return delay;
      const row = this.db.prepare(`UPDATE worker_events SET status=?,event=CASE WHEN ? THEN event END
        WHERE id=? RETURNING principal,identity`).get(failure ? 'failed' : 'completed', failure ? 1 : 0, id);
      if (row && !failure) {
        const [principal, , env, taskId, kind] = JSON.parse(String(row.identity));
        if (kind !== 'ticket.interaction_required') this.db.prepare(`UPDATE worker_origins
          SET context=json_set(context,'$.reviewed',1) WHERE principal=? AND env=? AND task_id=?
          AND 'ticket.' || json_extract(context,'$.status')=?`).run(principal, env, taskId, kind);
      }
      if (row) this.db.prepare(`DELETE FROM worker_events WHERE rowid IN (
        SELECT rowid FROM worker_events WHERE principal=? AND status!='pending' ORDER BY rowid DESC LIMIT -1 OFFSET 500
      )`).run(row.principal!);
    };
    return this.db.isTransaction ? finish() : transaction(this.db, finish);
  }
}

export function startWorkerReturns(events: WorkerEvents, mailbox: PrincipalMailbox, signal: AbortSignal,
  timeoutMs: number, retryDelays: readonly number[] = [15_000, 90_000]) {
  const wake = mailbox.returns.register(signal, timeoutMs, principal => {
    const row = events.next(principal);
    if (!row) return;
    const turn: Turn = {
      version: 1, principalId: principal, sessionId: 'worker', request: 'chat', state: {},
      replyModes: ['text'], worker: row.event, workerDelivery: row.delivery, text: row.event.kind,
    };
    let batch: WorkerDelivery[];
    return {
      turn, delay: row.wait, queuedAt: row.queuedAt, priority: row.event.kind === 'ticket.interaction_required' ? 1 : 2,
      claim() { batch = events.claimReview(principal, turn); },
      finish(error) { events.finishReview(batch, error, retryDelays); },
    };
  });
  events.wake = wake;
  signal.addEventListener('abort', () => { if (events.wake === wake) events.wake = undefined; }, { once: true });
  for (const { id } of events.interrupted()) events.finish(id, 'aborted', retryDelays, true);
  for (const { principal } of events.pending()) wake(principal);
  return (event: WorkerEvent) => events.receive(event);
}
