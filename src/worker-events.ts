import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { principalPattern, type Turn } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { transaction } from './state-documents.js';
import { stallWatchdog } from './stall-watchdog.js';
import { AgentTurnError, type TurnErrorCategory } from './turn.js';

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
type Origin = { episodeId: string; request: string; mandate: string; requestId?: string };
export type WorkerReturn = WorkerEvent & { origin?: Origin };
export type WorkerDelivery = { id: string; attempt: number; reviewOnly: boolean };

// Keep this list conservative. In particular, codemode can invoke mutations.
const reviewTools = new Set(['history_search', 'subagent_get', 'subagent_events',
  'attention_policy_get', 'mcp__codex__worker_task', 'mcp__codex__worker_sessions']);
export const workerReviewTool = (name: string) => reviewTools.has(name);

// Share the private SQLite connection, but keep worker receipts independent of
// trigger rules, audit pruning, cooldowns and the notification outbox.
export class WorkerEvents {
  constructor(private readonly db: DatabaseSync, private readonly now = Date.now) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS worker_origins (
        principal TEXT NOT NULL, env TEXT NOT NULL, task_id TEXT NOT NULL, context TEXT NOT NULL,
        PRIMARY KEY (principal, env, task_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS worker_events (
        id TEXT PRIMARY KEY, principal TEXT NOT NULL, identity TEXT NOT NULL UNIQUE,
        event TEXT, status TEXT NOT NULL CHECK(status IN ('pending','completed','failed'))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worker_pending ON worker_events(principal) WHERE status='pending';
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
  }

  remember(principal: string, env: string, taskId: string, origin: Origin) {
    this.db.prepare('INSERT OR IGNORE INTO worker_origins VALUES (?,?,?,?)')
      .run(principal, env, taskId, JSON.stringify(origin));
    this.db.prepare(`DELETE FROM worker_origins WHERE rowid IN (
      SELECT rowid FROM worker_origins WHERE principal=? ORDER BY rowid DESC LIMIT -1 OFFSET 500
    )`).run(principal);
  }

  origin({ principal, payload }: WorkerEvent): Origin | undefined {
    const row = this.db.prepare('SELECT context FROM worker_origins WHERE principal=? AND env=? AND task_id=?')
      .get(principal, payload.env, payload.taskId) as { context: string } | undefined;
    return row && JSON.parse(row.context);
  }

  // Only siblings submitted by this user turn can postpone its final report.
  // A question from a worker leaves its terminal receipt outstanding.
  awaitingResult(principal: string, requestId: string, current?: string) {
    return !!this.db.prepare(`SELECT 1 FROM worker_origins o
      WHERE principal=? AND json_extract(context,'$.requestId')=? AND NOT EXISTS (
        SELECT 1 FROM worker_events w WHERE w.principal=o.principal
        AND json_extract(w.identity,'$[2]')=o.env AND json_extract(w.identity,'$[3]')=o.task_id
        AND json_extract(w.identity,'$[4]')!='ticket.interaction_required'
        AND (w.status!='pending' OR w.id=?)
      ) LIMIT 1`).get(principal, requestId, current ?? null);
  }

  accept(event: WorkerEvent) {
    const { principal, source, kind, payload } = event;
    const identity = JSON.stringify([principal, source, payload.env, payload.taskId, kind,
      kind === 'ticket.interaction_required' ? payload.interactionId : null]);
    return transaction(this.db, () => {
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
        this.db.prepare("INSERT INTO worker_events VALUES (?,?,?,?,'pending')")
          .run(eventId, principal, identity, JSON.stringify(event));
        this.db.prepare('INSERT INTO worker_delivery(id) VALUES (?)').run(eventId);
      }
      return { accepted: true, decision: 'queued_main', eventId };
    });
  }

  pending() {
    return this.db.prepare("SELECT DISTINCT principal FROM worker_events WHERE status='pending'").all() as { principal: string }[];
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
    return this.db.prepare(`SELECT id FROM worker_events JOIN worker_delivery USING(id)
      WHERE status='pending' AND running=1`).all() as { id: string }[];
  }

  next(principal: string) {
    const now = this.now();
    const row = this.db.prepare(`SELECT id,event,attempts,due,review_only
      FROM worker_events w JOIN worker_delivery USING(id)
      WHERE principal=? AND status='pending' AND running=0 ORDER BY max(due,?),w.rowid LIMIT 1`)
      .get(principal, now) as { id: string; event: string; attempts: number; due: number; review_only: number } | undefined;
    if (!row) return;
    const delivery = { id: row.id, attempt: row.attempts + 1, reviewOnly: !!row.review_only };
    return { delivery, event: JSON.parse(row.event) as WorkerEvent, wait: row.due - now };
  }

  start({ id, attempt }: WorkerDelivery) {
    const result = this.db.prepare(`UPDATE worker_delivery SET attempts=?,running=1
      WHERE id=? AND running=0 AND attempts=?`).run(attempt, id, attempt - 1);
    if (!result.changes) throw new Error('Worker receipt unavailable');
  }

  // Persist before executing any tool with possible side effects. Even if
  // the model fails after the tool returns, a retry may only inspect state.
  markEffect({ id, attempt }: WorkerDelivery) {
    const result = this.db.prepare('UPDATE worker_delivery SET review_only=1 WHERE id=? AND attempts=? AND running=1')
      .run(id, attempt);
    if (!result.changes) throw new Error('Worker receipt unavailable');
  }

  finish(id: string, failure?: TurnErrorCategory, delays: readonly number[] = [], interrupted = false) {
    return transaction(this.db, () => {
      const { attempts, manual } = this.db.prepare('SELECT attempts,manual FROM worker_delivery WHERE id=?').get(id)!;
      const delay = failure && !manual ? delays[Number(attempts) - 1] : undefined;
      this.db.prepare('UPDATE worker_delivery SET running=0,last_error=?,due=?,review_only=max(review_only,?) WHERE id=?')
        .run(failure ?? null, delay === undefined ? 0 : this.now() + delay, interrupted ? 1 : 0, id);
      if (delay !== undefined) return delay;
      const row = this.db.prepare(`UPDATE worker_events SET status=?,event=CASE WHEN ? THEN event END
        WHERE id=? RETURNING principal`).get(failure ? 'failed' : 'completed', failure ? 1 : 0, id);
      if (row) this.db.prepare(`DELETE FROM worker_events WHERE rowid IN (
        SELECT rowid FROM worker_events WHERE principal=? AND status!='pending' ORDER BY rowid DESC LIMIT -1 OFFSET 500
      )`).run(row.principal!);
    });
  }
}

export function startWorkerReturns(events: WorkerEvents, mailbox: PrincipalMailbox, signal: AbortSignal,
  timeoutMs: number, retryDelays: readonly number[] = [15_000, 90_000]) {
  const active = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  signal.addEventListener('abort', () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }, { once: true });
  function schedule(principal: string, wait: number) {
    timers.set(principal, setTimeout(() => void drain(principal), wait).unref());
  }
  async function drain(principal: string) {
    if (active.has(principal) || signal.aborted) return;
    clearTimeout(timers.get(principal));
    timers.delete(principal);
    active.add(principal);
    try {
      while (!signal.aborted) {
        const row = events.next(principal);
        if (!row) return;
        if (row.wait > 0) return schedule(principal, row.wait);
        const { delivery } = row;
        const turn: Turn = {
          version: 1, principalId: principal, sessionId: 'worker', request: 'chat', state: {},
          replyModes: ['text'], worker: row.event, workerDelivery: delivery, text: row.event.kind,
        };
        // Only one outstanding turn per principal. A busy mailbox must not
        // spend the model's stall budget or discard a burst of results.
        const stalled = new AbortController();
        let watchdog: ReturnType<typeof stallWatchdog> | undefined;
        try {
          await mailbox.submit(turn, AbortSignal.any([signal, stalled.signal]), 'background',
            event => watchdog?.progress(event.type === 'activity' ? event.waitMs : 0),
            () => { events.start(delivery); watchdog = stallWatchdog(stalled, timeoutMs); });
        } catch (error) {
          if (signal.aborted) return;
          const category = error instanceof AgentTurnError ? error.category : 'model_error';
          if (!watchdog) return schedule(principal, 500);
          const retryMs = events.finish(delivery.id, category, retryDelays);
          console.warn(JSON.stringify({ event: 'worker_return_failed', eventId: delivery.id,
            attempt: delivery.attempt, category, retryMs }));
          continue;
        } finally { watchdog?.stop(); }
        if (!signal.aborted) events.finish(delivery.id);
      }
    } catch {
      console.warn(JSON.stringify({ event: 'worker_queue_unavailable' }));
    } finally { active.delete(principal); }
  }
  for (const { id } of events.interrupted()) events.finish(id, 'aborted', retryDelays, true);
  for (const { principal } of events.pending()) void drain(principal);
  return (event: WorkerEvent) => {
    const receipt = events.accept(event);
    void drain(event.principal);
    return receipt;
  };
}
