import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { principalPattern, type Turn } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { stallWatchdog } from './stall-watchdog.js';
import { AgentTurnError } from './turn.js';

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
type Origin = { episodeId: string; request: string; mandate: string };
export type WorkerReturn = WorkerEvent & { origin?: Origin };

// Share the private SQLite connection, but keep worker receipts independent of
// trigger rules, audit pruning, cooldowns and the notification outbox.
export class WorkerEvents {
  constructor(private readonly db: DatabaseSync) {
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

  accept(event: WorkerEvent) {
    const { principal, source, kind, payload } = event;
    const identity = JSON.stringify([principal, source, payload.env, payload.taskId, kind,
      kind === 'ticket.interaction_required' ? payload.interactionId : null]);
    const eventId = randomUUID();
    const inserted = this.db.prepare("INSERT OR IGNORE INTO worker_events VALUES (?,?,?,?,'pending')")
      .run(eventId, principal, identity, JSON.stringify(event));
    if (inserted.changes) return { accepted: true, decision: 'queued_main', eventId };
    const previous = this.db.prepare('SELECT id FROM worker_events WHERE identity=?').get(identity)!;
    return { accepted: false, decision: 'deduped', eventId: previous.id };
  }

  pending() {
    return this.db.prepare("SELECT DISTINCT principal FROM worker_events WHERE status='pending'").all() as { principal: string }[];
  }

  next(principal: string) {
    const row = this.db.prepare("SELECT id,event FROM worker_events WHERE principal=? AND status='pending' ORDER BY rowid LIMIT 1")
      .get(principal) as { id: string; event: string } | undefined;
    return row && { id: row.id, event: JSON.parse(row.event) as WorkerEvent };
  }

  finish(id: string, status: 'completed' | 'failed') {
    const row = this.db.prepare('UPDATE worker_events SET status=?, event=NULL WHERE id=? RETURNING principal').get(status, id);
    if (row) this.db.prepare(`DELETE FROM worker_events WHERE rowid IN (
      SELECT rowid FROM worker_events WHERE principal=? AND status!='pending' ORDER BY rowid DESC LIMIT -1 OFFSET 500
    )`).run(row.principal!);
  }
}

export function startWorkerReturns(events: WorkerEvents, mailbox: PrincipalMailbox, signal: AbortSignal, timeoutMs: number) {
  const active = new Set<string>();
  async function drain(principal: string) {
    if (active.has(principal) || signal.aborted) return;
    active.add(principal);
    try {
      while (!signal.aborted) {
        const row = events.next(principal);
        if (!row) return;
        const turn: Turn = {
          version: 1, principalId: principal, sessionId: 'worker', request: 'chat', state: {},
          replyModes: ['text'], worker: row.event, text: row.event.kind,
        };
        // Only one outstanding turn per principal. A busy mailbox must not
        // spend the model's stall budget or discard a burst of results.
        const stalled = new AbortController();
        let watchdog: ReturnType<typeof stallWatchdog> | undefined;
        try {
          await mailbox.submit(turn, AbortSignal.any([signal, stalled.signal]), 'background',
            event => watchdog?.progress(event.type === 'activity' ? event.waitMs : 0),
            () => { watchdog = stallWatchdog(stalled, timeoutMs); });
        } catch (error) {
          if (signal.aborted) return;
          const category = error instanceof AgentTurnError ? error.category : 'model_error';
          if (category === 'capacity') {
            setTimeout(() => void drain(principal), 500).unref();
            return;
          }
          console.warn(JSON.stringify({ event: 'worker_return_failed', eventId: row.id, category }));
          events.finish(row.id, 'failed');
          continue;
        } finally { watchdog?.stop(); }
        if (!signal.aborted) events.finish(row.id, 'completed');
      }
    } catch {
      console.warn(JSON.stringify({ event: 'worker_queue_unavailable' }));
    } finally { active.delete(principal); }
  }
  for (const { principal } of events.pending()) void drain(principal);
  return (event: WorkerEvent) => {
    const receipt = events.accept(event);
    void drain(event.principal);
    return receipt;
  };
}
