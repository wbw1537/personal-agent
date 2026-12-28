import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setImmediate as nextTick } from 'node:timers/promises';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { archivedSession, createEpisodeSession, episodePath, lastJsonlEntries, reopenEpisode } from './episode-files.js';
import type { PrincipalMailbox } from './mailbox.js';
import type { Episode, InboxEvent, MemoryStore, Transcript } from './memory.js';
import type { CompactionTarget } from './compaction.js';
import { reflectEpisode } from './reflection.js';
import { episodeBootstrapType, memoryBytes, type ReflectionState } from './state-documents.js';
import { observeReflection, type TelemetryExporter } from './telemetry.js';
import { internalEnvelope, splitTurnEnvelope } from './turn.js';

export function lifecycleMode(raw?: string) {
  if (!raw || raw === 'episode') return 'episode';
  if (raw === 'timeline') return 'timeline';
  throw new Error('Invalid HOMEVIEW_LIFECYCLE, expected episode or timeline');
}

export const defaultEpisodeIdleMs = 25 * 60 * 1000;
export const defaultReflectionRetryDelaysMs = [5 * 60 * 1000, 15 * 60 * 1000, 30 * 60 * 1000] as const;
export const episodeWriteTools = new Set([
  'update_state', 'spawn_subagent', 'schedule_create', 'schedule_upsert', 'schedule_delete',
  'trigger_rule_upsert', 'trigger_rule_delete',
]);

export const maxInboxBootstrapBytes = 2048;
export const maxInboxItemSummaryChars = 280;
export const maxRecentEpisodesBytes = 500;

export type BootstrapMetrics = {
  coreMemoryBytes: number;
  workingStateBytes: number;
  unseenInboxBytes: number;
  recentTailBytes: number;
  recentEpisodesBytes: number;
  totalBytes: number;
  inboxCount: number;
};

export const escapeContext = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function formatState({ memoryMd, workingMd }: Pick<ReflectionState, 'memoryMd' | 'workingMd'>) {
  return [
    `<core_memory bytes="${Buffer.byteLength(memoryMd)}" limit="${memoryBytes}">`, escapeContext(memoryMd.trimEnd()),
    '</core_memory>', '<working_state>', escapeContext(workingMd), '</working_state>',
  ].join('\n');
}

function conciseSummary(text: string, limit: number) {
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  const chars = [...collapsed];
  return chars.length > limit ? chars.slice(0, Math.max(1, limit - 1)).join('').trimEnd() + '…' : collapsed;
}

export function formatInbox(events: readonly InboxEvent[]) {
  const normalized = events.map(({ id, source, kind, status, notified_user, summary }) => ({
    id, source: shortText(source, 160), kind, status, notified_user: Boolean(notified_user),
    summary: conciseSummary(summary, maxInboxItemSummaryChars),
    detail_ref: 'subagent:' + id,
  }));
  // Keep newest entries within the UTF-8 byte budget so backlog never bloats bootstrap context.
  const selected: typeof normalized = [];
  for (let i = normalized.length - 1; i >= 0; i--) {
    const candidate = [normalized[i]!, ...selected];
    const encoded = escapeContext(JSON.stringify(candidate));
    if (Buffer.byteLength(encoded) <= maxInboxBootstrapBytes) {
      selected.unshift(normalized[i]!);
    } else if (selected.length === 0) {
      const trimmed = { ...normalized[i]!, summary: conciseSummary(normalized[i]!.summary, 120) };
      selected.push(trimmed);
      break;
    } else {
      break;
    }
  }
  return '<unseen_inbox>\n' + escapeContext(JSON.stringify(selected)) + '\n</unseen_inbox>';
}

function localDate(timestamp: number, timezone: string) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch {
    return new Date(timestamp).toISOString().slice(0, 10);
  }
}

export function formatRecentEpisodes(
  episodes: readonly Pick<Episode, 'episode_id' | 'closed_at' | 'updated_at' | 'summary'>[],
  timezone = 'Asia/Shanghai',
) {
  if (!episodes.length) return '';
  const lines: string[] = [];
  let bytes = Buffer.byteLength('<recent_episodes>\n\n</recent_episodes>');
  for (const episode of episodes) {
    const firstLine = episode.summary.split(/\r?\n/)[0] ?? episode.summary;
    const line = `- [${localDate(episode.closed_at ?? episode.updated_at, timezone)}] (${episode.episode_id.slice(0, 8)}) ${conciseSummary(firstLine, 90)}`;
    const escaped = escapeContext(line);
    const lineBytes = Buffer.byteLength(escaped) + (lines.length ? 1 : 0);
    if (bytes + lineBytes > maxRecentEpisodesBytes) break;
    lines.push(escaped);
    bytes += lineBytes;
  }
  return lines.length ? '<recent_episodes>\n' + lines.join('\n') + '\n</recent_episodes>' : '';
}

function shortText(text: string, limit: number) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trim();
}

function boundedTailPart(text: string, limit: number) {
  let end = 0;
  for (const character of text) {
    limit -= escapeContext(character).length;
    if (limit < 0) break;
    end += character.length;
  }
  return text.slice(0, end).trim();
}

type QA = Pick<Transcript, 'role' | 'text'>;

export function recentTail(messages: readonly QA[]) {
  const rounds: { question: string; answer?: string }[] = [];
  let internal = false;
  for (const message of messages) {
    const text = message.text.trim();
    if (!text) continue;
    if (message.role === 'user') {
      const envelope = splitTurnEnvelope(text);
      internal = internalEnvelope(text);
      if (!internal) rounds.push({ question: envelope.text });
    } else if (!internal) {
      const latest = rounds.at(-1);
      if (latest) latest.answer = text;
    }
  }
  const latest = rounds.filter(round => round.question && round.answer).slice(-2);
  const limit = latest.length === 2 ? 1480 : 2980;
  return latest.map(round => 'User: ' + boundedTailPart(round.question, limit) + '\nAssistant: ' +
    boundedTailPart(round.answer!, limit)).join('\n\n');
}

function tailFromEntries(entries: readonly unknown[]) {
  const dialogue: QA[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || !('type' in entry) || entry.type !== 'message' || !('message' in entry)) continue;
    const { message } = entry as { message: { role?: unknown; stopReason?: unknown; content?: unknown } };
    if (!message || !(message.role === 'user' || message.role === 'assistant' && message.stopReason === 'stop')) continue;
    const text = typeof message.content === 'string' ? message.content : Array.isArray(message.content)
      ? message.content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('')
      : '';
    if (text.trim()) dialogue.push({ role: message.role, text });
  }
  return recentTail(dialogue);
}

function light(episode: Episode) {
  return episode.turn_count <= 2 && episode.token_estimate < 2500 && !episode.wrote_state;
}

type LiveJob = { controller: AbortController; promise: Promise<void> };

type ManagerOptions = {
  cwd: string;
  directory?: string;
  archive?: string;
  idleMs: number;
  timezone?: string;
  reflectionRetryDelaysMs?: readonly number[];
  getStore: (principal: string) => MemoryStore;
  target: CompactionTarget;
  exporter?: TelemetryExporter;
  onClose: (principal: string, episodeId: string) => void;
};

function sanitizeErrorReason(error: unknown) {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown error';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240) || 'unknown error';
}

export async function abortable<T>(signal: AbortSignal, execute: () => Promise<T>) {
  signal.throwIfAborted();
  let listener: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    listener = addAbortListener(signal, () => reject(signal.reason));
  });
  try { return await Promise.race([execute(), aborted]); }
  finally { listener?.[Symbol.dispose](); }
}

export class EpisodeManager {
  private mailbox?: PrincipalMailbox;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly live = new Map<string, LiveJob>();
  private readonly detached = new Map<string, Promise<void>>();
  private readonly attemptedCatchup = new Set<string>();
  private readonly reflectionAttempts = new Map<string, number>();
  private readonly ephemeral = new Map<string, SessionManager>();
  private readonly shutdown = new AbortController();

  constructor(private readonly options: ManagerOptions) {}

  bindMailbox(mailbox: PrincipalMailbox) { this.mailbox = mailbox; }

  async interrupt(principal: string) {
    this.cancelTimer(principal);
    const job = this.live.get(principal);
    if (job) {
      job.controller.abort();
      await job.promise;
    }
  }

  private cancelTimer(principal: string) {
    clearTimeout(this.timers.get(principal));
    this.timers.delete(principal);
  }

  async open(principal: string) {
    this.shutdown.signal.throwIfAborted();
    const { cwd, directory, archive, idleMs, getStore } = this.options;
    const store = getStore(principal);
    const now = Date.now();
    const active = store.managedEpisodes('active')[0];
    let tail: string | undefined;
    if (active) {
      const path = active.jsonl_path && directory && await episodePath(directory, principal, active.episode_id);
      const inMemory = this.ephemeral.get(principal);
      if (now - active.updated_at < idleMs) {
        const session = path && path === active.jsonl_path
          ? await reopenEpisode(cwd, path, active.episode_id)
          : inMemory?.getSessionId() === active.episode_id ? inMemory : undefined;
        if (session) {
          store.setEpisodeStatus(active.episode_id, 'open');
          this.catchupPending(principal);
          return session;
        }
      }
      tail = await this.extractTail(store, active, inMemory, path === active.jsonl_path ? path || undefined : undefined);
      store.setEpisodeStatus(active.episode_id, 'closing', tail);
      this.ephemeral.delete(principal);
      this.catchup(principal, active.episode_id, store.documents.reflectionSnapshot());
    }
    this.catchupPending(principal);
    if (tail === undefined) {
      const closed = store.managedEpisodes('closed')[0];
      const pending = store.managedEpisodes('closing')[0];
      tail = pending && (!closed || pending.started_at > closed.started_at) ? pending.recent_tail : closed?.recent_tail;
    }
    if (tail === undefined && archive) {
      const path = await archivedSession(archive, principal);
      if (path) tail = tailFromEntries(await lastJsonlEntries(path));
    }
    const id = randomUUID();
    const path = directory && await episodePath(directory, principal, id);
    const session = await createEpisodeSession(cwd, path, id);
    const unseen = store.listUnseenInbox(principal, 8);
    const state = store.state();
    const timezone = this.options.timezone ?? 'Asia/Shanghai';
    const coreMemoryBlock = `<core_memory bytes="${Buffer.byteLength(state.memoryMd)}" limit="${memoryBytes}">\n${escapeContext(state.memoryMd.trimEnd())}\n</core_memory>`;
    const workingStateBlock = `<working_state>\n${escapeContext(state.workingMd)}\n</working_state>`;
    const inboxBlock = formatInbox(unseen);
    const recentTailBlock = `<recent_tail>\n${escapeContext(tail ?? '')}\n</recent_tail>`;
    const recentEpisodesBlock = formatRecentEpisodes(store.recentClosedEpisodeSummaries(5), timezone);
    const bootstrapText = [
      '<episode_bootstrap>', coreMemoryBlock, workingStateBlock, inboxBlock, recentTailBlock,
      ...(recentEpisodesBlock ? [recentEpisodesBlock] : []),
      '</episode_bootstrap>',
    ].join('\n');
    const metrics: BootstrapMetrics = {
      coreMemoryBytes: Buffer.byteLength(coreMemoryBlock),
      workingStateBytes: Buffer.byteLength(workingStateBlock),
      unseenInboxBytes: Buffer.byteLength(inboxBlock),
      recentTailBytes: Buffer.byteLength(recentTailBlock),
      recentEpisodesBytes: Buffer.byteLength(recentEpisodesBlock),
      totalBytes: Buffer.byteLength(bootstrapText),
      inboxCount: unseen.length,
    };
    session.appendCustomMessageEntry(episodeBootstrapType, bootstrapText, false, {
      ids: unseen.map(event => event.id),
      metrics,
    });
    store.startManagedEpisode(id, path);
    if (!path) this.ephemeral.set(principal, session);
    return session;
  }

  settled(principal: string, session: SessionManager) {
    if (this.shutdown.signal.aborted) return;
    const id = session.getSessionId();
    this.reflectionAttempts.delete(id);
    this.options.getStore(principal).updateEpisodeActivity(id, { settledAt: Date.now() });
    this.arm(principal, id, session);
  }

  private arm(principal: string, id: string, session: SessionManager, delayMs = this.options.idleMs) {
    this.cancelTimer(principal);
    if (this.shutdown.signal.aborted) return;
    const timer = setTimeout(() => {
      this.timers.delete(principal);
      this.startIdleClose(principal, id, session);
    }, delayMs);
    timer.unref();
    this.timers.set(principal, timer);
  }

  private startIdleClose(principal: string, id: string, session: SessionManager) {
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);
    const retryDelays = this.options.reflectionRetryDelaysMs ?? defaultReflectionRetryDelaysMs;
    const maxAttempts = retryDelays.length;
    const attempt = (this.reflectionAttempts.get(id) ?? 0) + 1;
    const execute = () => this.closeIdle(principal, id, session, signal, attempt);
    const task = this.mailbox
      ? this.mailbox.runExclusive(principal, signal, execute, 'background', () => controller.abort())
      : execute();
    const promise = task.catch(error => {
      if (!signal.aborted) {
        const reason = sanitizeErrorReason(error);
        this.reflectionAttempts.set(id, attempt);
        console.warn(JSON.stringify({
          event: 'episode_reflection_failed', principalId: principal, episodeId: id,
          attempt, maxAttempts, reason,
        }));
        if (attempt < maxAttempts) {
          this.arm(principal, id, session, retryDelays[attempt - 1] ?? this.options.idleMs);
        } else {
          this.fallbackClose(principal, id, session, attempt);
        }
      }
    }).finally(() => {
      if (this.live.get(principal)?.controller === controller) this.live.delete(principal);
    });
    this.live.set(principal, { controller, promise });
  }

  private fallbackClose(principal: string, id: string, session: SessionManager, attempts: number) {
    try {
      const store = this.options.getStore(principal);
      const episode = store.episode(id);
      if (episode?.status !== 'open') return;
      const tail = tailFromEntries(session.getBranch()) || recentTail(store.recentEpisodeTranscripts(id, 24));
      const fallbackSummary = episode.summary || tail.slice(0, 400);
      if (store.commitEpisode(id, fallbackSummary, tail, 'open')) {
        this.closed(principal, id);
        console.warn(JSON.stringify({
          event: 'episode_reflection_exhausted', principalId: principal, episodeId: id, attempts,
        }));
      }
    } catch (error) {
      console.warn(JSON.stringify({
        event: 'episode_reflection_fallback_failed', principalId: principal, episodeId: id,
        reason: sanitizeErrorReason(error),
      }));
    }
  }

  private async closeIdle(principal: string, id: string, session: SessionManager, signal: AbortSignal, attempt = 1) {
    signal.throwIfAborted();
    const store = this.options.getStore(principal);
    const episode = store.episode(id);
    if (episode?.status !== 'open') return;
    const tail = tailFromEntries(session.getBranch()) || recentTail(store.recentEpisodeTranscripts(id, 24));
    if (light(episode)) {
      if (store.commitEpisode(id, episode.summary, tail, 'open')) this.closed(principal, id);
      return;
    }

    const state = store.documents.reflectionSnapshot();
    const messages = store.recentEpisodeTranscripts(id, 200);
    const target = this.options.target;
    store.setEpisodeStatus(id, 'reflecting');
    const trace = this.options.exporter && observeReflection(this.options.exporter, {
      principal, episodeId: id, model: target.model.id, kind: 'idle', attempt,
    });
    let closed = false;
    try {
      const changes = await abortable(signal, () => reflectEpisode(target, episode, state, messages, signal, this.options.timezone));
      signal.throwIfAborted();
      trace?.finish({
        ok: true, usage: changes.usage, summaryChars: changes.episodeSummary.length,
        memoryOps: changes.memoryOps?.length ?? 0, consolidated: changes.consolidatedMemoryMd !== undefined,
      });
      closed = this.options.getStore(principal).commitEpisode(id, changes.episodeSummary, tail, 'reflecting', { state, changes });
    } catch (error) {
      trace?.finish({ ok: false, error: sanitizeErrorReason(error) });
      throw error;
    } finally {
      const current = this.options.getStore(principal);
      const status = current.episode(id)?.status;
      if (status === 'reflecting') current.setEpisodeStatus(id, 'open');
      if (closed || status === 'closed') this.closed(principal, id);
    }
  }

  private closed(principal: string, id: string) {
    this.reflectionAttempts.delete(id);
    if (this.ephemeral.get(principal)?.getSessionId() === id) this.ephemeral.delete(principal);
    this.options.onClose(principal, id);
  }

  private async extractTail(store: MemoryStore, episode: Episode, session?: SessionManager, path?: string) {
    if (episode.recent_tail) return episode.recent_tail;
    const entries = session?.getSessionId() === episode.episode_id ? session.getBranch() : path ? await lastJsonlEntries(path) : [];
    return tailFromEntries(entries) || recentTail(store.recentEpisodeTranscripts(episode.episode_id, 24));
  }

  private catchupPending(principal: string) {
    for (const episode of this.options.getStore(principal).managedEpisodes('closing', 16)) {
      this.catchup(principal, episode.episode_id);
    }
  }

  private catchup(principal: string, id: string, expected?: ReflectionState) {
    if (this.shutdown.signal.aborted || this.attemptedCatchup.has(id)) return;
    this.attemptedCatchup.add(id);
    const signal = this.shutdown.signal;
    const task = nextTick().then(() => this.finishCatchup(principal, id, signal, expected))
      .then(() => { this.attemptedCatchup.delete(id); })
      .catch(error => {
        if (!signal.aborted) console.warn(JSON.stringify({
          event: 'episode_catchup_failed', principalId: principal, episodeId: id, reason: sanitizeErrorReason(error),
        }));
      }).finally(() => this.detached.delete(id));
    this.detached.set(id, task);
  }

  private async finishCatchup(principal: string, id: string, signal: AbortSignal, expected?: ReflectionState) {
    if (signal.aborted) return;
    const store = this.options.getStore(principal);
    const episode = store.episode(id);
    if (episode?.status !== 'closing') return;
    if (light(episode)) {
      store.commitEpisode(id, episode.summary, episode.recent_tail, 'closing');
      return;
    }
    const state = expected ?? store.documents.reflectionSnapshot();
    const messages = store.recentEpisodeTranscripts(id, 200);
    const target = this.options.target;
    const trace = this.options.exporter && observeReflection(this.options.exporter, {
      principal, episodeId: id, model: target.model.id, kind: 'catchup', attempt: 1,
    });
    try {
      const changes = await abortable(signal, () => reflectEpisode(target, episode, state, messages, signal, this.options.timezone));
      signal.throwIfAborted();
      trace?.finish({
        ok: true, usage: changes.usage, summaryChars: changes.episodeSummary.length,
        memoryOps: changes.memoryOps?.length ?? 0, consolidated: changes.consolidatedMemoryMd !== undefined,
      });
      // A previously detached row has no trustworthy revision baseline after another restart.
      this.options.getStore(principal).commitEpisode(id, changes.episodeSummary, episode.recent_tail, 'closing',
        expected && { state, changes });
    } catch (error) {
      trace?.finish({ ok: false, error: sanitizeErrorReason(error) });
      throw error;
    }
  }

  async close() {
    this.shutdown.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.live.values()].map(job => job.promise).concat([...this.detached.values()]));
    this.ephemeral.clear();
  }
}
