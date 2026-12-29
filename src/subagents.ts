import type { DatabaseSync } from 'node:sqlite';
import type { Turn, TurnUsage } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { transaction } from './state-documents.js';
import { stallWatchdog } from './stall-watchdog.js';
import { AgentTurnError } from './turn.js';

export const subagentStatuses = ['running', 'cancel_requested', 'completed', 'failed', 'cancelled', 'interrupted'] as const;
type Status = typeof subagentStatuses[number];
type Terminal = Exclude<Status, 'running' | 'cancel_requested'>;
export type SubagentUsage = TurnUsage & { cacheWrite: number; totalTokens: number };
type Origin = {
  episodeId: string; sessionId: string;
  requestId?: string;
  exploration?: boolean;
  request: string; task: string; requestTruncated?: boolean; taskTruncated?: boolean;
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
  | { type: 'started' | 'wait_expired' | 'cancel_requested' | 'retry' }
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
const retentionMs = 30 * 86_400_000;

export function excerpt(text: string, bytes: number) {
  const buffer = Buffer.from(text);
  if (buffer.length <= bytes) return text;
  while ((buffer[bytes]! & 0xc0) === 0x80) bytes--;
  return buffer.toString('utf8', 0, bytes);
}

function view(row: Row) {
  const { episodeId, sessionId, task } = JSON.parse(row.origin) as Origin;
  return {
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

  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {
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

  start(principal: string, id: string, origin: Origin, model: string, policy: Exclude<Policy, 'notify'>) {
    return transaction(this.db, () => {
      this.prune(principal);
      if (this.db.prepare('SELECT 1 FROM subagents WHERE principal=? LIMIT 1 OFFSET 255').get(principal)) return false;
      const at = this.now();
      this.db.prepare(`INSERT INTO subagents(id,principal,origin,model,policy,started,updated,status,callback)
        VALUES(?,?,?,?,?,?,?,'running',?)`).run(id, principal, JSON.stringify(origin), model, policy, at, at,
          policy === 'parent' ? 'waiting' : 'disabled');
      this.append(id, { type: 'started' });
      return true;
    });
  }

  awaitingResult(principal: string, requestId: string, current?: string) {
    return !!this.db.prepare(`SELECT 1 FROM subagents WHERE principal=? AND policy='parent'
      AND callback IN ('waiting','pending','delivering') AND id IS NOT ?
      AND json_extract(origin,'$.requestId')=? LIMIT 1`).get(principal, current ?? null, requestId);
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

  queueSteer(principal: string, id: string, steerId: string) {
    return transaction(this.db, () => {
      const updated = this.db.prepare(`UPDATE subagents SET steer_id=? WHERE principal=? AND id=?
        AND status='running' AND steer_id IS NULL`).run(steerId, principal, id);
      if (updated.changes) this.append(id, { type: 'steer_queued', steerId });
      return Boolean(updated.changes);
    });
  }

  settleSteer(id: string, steerId: string, consumed: boolean) {
    const settle = () => {
      const updated = this.db.prepare('UPDATE subagents SET steer_id=NULL WHERE id=? AND steer_id=?').run(id, steerId);
      if (updated.changes) this.append(id, { type: consumed ? 'steer_consumed' : 'steer_unconsumed', steerId });
    };
    if (this.db.isTransaction) settle();
    else transaction(this.db, settle);
  }

  finish(principal: string, id: string, status: Terminal, result: string, error: string | null, sync: boolean, truncated = false) {
    const saved = transaction(this.db, () => {
      const row = this.row(principal, id);
      if (!row || row.ended !== null) return;
      if (row.steer_id) this.settleSteer(id, row.steer_id, false);
      if (row.status === 'cancel_requested' && status !== 'interrupted') {
        status = 'cancelled';
        result = '';
        error = 'cancelled';
      }
      const callback = sync ? 'synchronous' : row.policy === 'parent' ? 'pending' : 'disabled';
      this.db.prepare(`UPDATE subagents SET ended=?,status=?,tool=NULL,result=?,error=?,truncated=?,callback=?
        WHERE id=? AND ended IS NULL`).run(this.now(), status, result, error, Number(truncated), callback, id);
      this.append(id, { type: 'terminal', status });
      return this.row(principal, id)!;
    });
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
    for (const row of this.db.prepare('SELECT * FROM subagents WHERE ended IS NULL').all() as Row[]) {
      this.finish(row.principal, row.id, 'interrupted', '', 'restart', false);
    }
    for (const row of this.db.prepare("SELECT id FROM subagents WHERE callback='delivering'").all() as { id: string }[]) {
      this.ack(row.id, 'restart');
    }
    for (const row of this.db.prepare('SELECT DISTINCT principal FROM subagents').all()) this.prune(String(row.principal));
    return this.db.prepare("SELECT DISTINCT principal FROM subagents WHERE callback='pending'").all() as { principal: string }[];
  }

  next(principal: string) {
    const row = this.db.prepare(`SELECT * FROM subagents WHERE principal=? AND callback='pending'
      ORDER BY next_try,seq LIMIT 1`).get(principal) as Row | undefined;
    if (!row) return;
    const origin = JSON.parse(row.origin) as Origin;
    const summary = origin.exploration ? row.result ?? '' : excerpt(row.result ?? '', 1024);
    const event: SubagentReturn = {
      subagentId: row.id, origin, status: row.status, error: row.error, summary,
      truncated: Boolean(row.truncated) || summary !== row.result, attempt: row.attempts + 1, notified: Boolean(row.notified),
    };
    return { event, delay: row.next_try - this.now() };
  }

  claim(id: string) {
    transaction(this.db, () => {
      const row = this.db.prepare(`UPDATE subagents SET callback='delivering',attempts=attempts+1,next_try=0
        WHERE id=? AND callback='pending' RETURNING attempts`).get(id);
      if (!row) throw new Error('Stale subagent receipt');
      this.append(id, { type: 'callback', state: 'delivering', attempt: Number(row.attempts) });
    });
  }

  ack(id: string, error?: string) {
    transaction(this.db, () => {
      const row = this.db.prepare("SELECT attempts FROM subagents WHERE id=? AND callback='delivering'").get(id);
      if (!row) return;
      const attempt = Number(row.attempts);
      const state = !error ? 'delivered' : attempt < maxAttempts ? 'pending' : 'failed';
      const retry = state === 'pending' ? this.now() + 1000 * attempt : 0;
      this.db.prepare('UPDATE subagents SET callback=?,last_error=?,next_try=? WHERE id=?').run(state, error ?? null, retry, id);
      this.append(id, { type: 'callback', state, attempt });
    });
  }
}

// Like worker_return, enqueue at most one private continuation per principal.
// Capacity before admission does not spend a delivery attempt or watchdog time.
export function startSubagentReturns(store: SubagentStore, mailbox: PrincipalMailbox, signal: AbortSignal, timeoutMs: number) {
  const active = new Set<string>();
  const receipts = new Map<string, { id: string; failure?: string }>();
  const timers = new Map<string, NodeJS.Timeout>();
  function later(principal: string, delay: number) {
    if (signal.aborted) return;
    clearTimeout(timers.get(principal));
    timers.set(principal, setTimeout(() => void drain(principal), delay).unref());
  }
  async function drain(principal: string) {
    if (signal.aborted || active.has(principal)) return;
    active.add(principal);
    clearTimeout(timers.get(principal));
    timers.delete(principal);
    try {
      while (!signal.aborted) {
        // On a transient SQLite error retry the ack itself, without running Pi again.
        const receipt = receipts.get(principal);
        if (receipt) {
          store.ack(receipt.id, receipt.failure);
          receipts.delete(principal);
        }
        const next = store.next(principal);
        if (!next) return;
        if (next.delay > 0) return later(principal, next.delay);
        const { event } = next;
        const turn: Turn = { version: 1, principalId: principal, sessionId: 'subagent-return',
          request: 'chat', state: {}, replyModes: ['text'], text: 'subagent_return', subagentReturn: event };
        const stalled = new AbortController();
        let watchdog: ReturnType<typeof stallWatchdog> | undefined;
        let failure: string | undefined;
        try {
          await mailbox.submit(turn, AbortSignal.any([signal, stalled.signal]), 'background',
            e => watchdog?.progress(e.type === 'activity' ? e.waitMs : 0), () => {
              store.claim(event.subagentId);
              watchdog = stallWatchdog(stalled, timeoutMs);
            });
        } catch (error) {
          if (signal.aborted) return;
          if (!watchdog) return later(principal, 500);
          failure = error instanceof AgentTurnError ? error.category : 'model_error';
        } finally { watchdog?.stop(); }
        receipts.set(principal, { id: event.subagentId, failure });
      }
    } catch {
      if (!signal.aborted) {
        console.warn(JSON.stringify({ event: 'subagent_return_unavailable' }));
        later(principal, 1000);
      }
    } finally { active.delete(principal); }
  }
  const pending = store.recover();
  store.wake = principal => { void drain(principal); };
  signal.addEventListener('abort', () => {
    store.wake = undefined;
    for (const timer of timers.values()) clearTimeout(timer);
  }, { once: true });
  for (const { principal } of pending) store.wake(principal);
}
