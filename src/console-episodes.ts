import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readA2uiMessages, type A2uiAgentMessage } from './a2ui.js';
import { consoleAnswer, textPhase } from './assistant-text.js';
import { imageTypes, maxImageBytes, maxImages } from './turn-images.js';
import { maxTurnBodyBytes, thinkingLevelInput, type ConsoleBootstrap, type ConsoleMessage } from './contract.js';
import { lastJsonlEntries } from './episode-files.js';
import type { MemoryManager, Transcript } from './memory.js';
import { toolSummary } from './tool-summary.js';
import { internalEnvelope, splitTurnEnvelope } from './turn.js';
import { recordedFiles, type Attachments } from './attachments.js';
import type { AutomationStore } from './automation.js';

export type ConsoleToolCall = NonNullable<ConsoleMessage['toolCalls']>[number];
export type ConsoleTurn = ConsoleMessage;
type EpisodeRow = ReturnType<MemoryManager['readEpisodePage']>[number];
export type ConsoleEpisode = Omit<EpisodeRow, 'jsonl_path' | 'managed'> & { turns: ConsoleTurn[] };
type EpisodePage = { episodes: ConsoleEpisode[]; hasMore: boolean; nextBefore?: string };

type Picture = { mimeType: string; data: string };

export interface ConsoleReader {
  file?(principal: string, episodeId: string, fileId: string): Promise<{ name: string; bytes: Buffer } | undefined>;
  image?(principal: string, episodeId: string, entryId: string, index: number): Promise<Picture | undefined>;
  readonly defaultPrincipal?: string;
  readonly bootstrap: Omit<ConsoleBootstrap, 'principalId' | 'audioEnabled'>;
  episodes(principal: string, limit: number, before: string | null): Promise<EpisodePage>;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function branchFromJsonl(entries: readonly unknown[]) {
  const nodes = entries.flatMap(entry => {
    const node = object(entry);
    return typeof node?.id === 'string' && 'parentId' in node ? [node] : [];
  });
  // Older logs without branch links can still be read in file order.
  if (!nodes.length) return entries;
  const byId = new Map(nodes.map(node => [node.id, node]));
  const branch = [];
  let cursor = nodes.at(-1);
  while (cursor && byId.delete(cursor.id)) {
    branch.push(cursor);
    cursor = byId.get(cursor.parentId);
  }
  return branch.reverse();
}

function visibleText(text: string) {
  return text.trimStart().startsWith('<episode_bootstrap>') ? '' : text.trim();
}

function userTurn(id: string, timestamp: number, text: string, includeOriginals = false): ConsoleTurn {
  const { meta, text: message } = splitTurnEnvelope(text);
  const level = thinkingLevelInput.safeParse(meta.thinking_level);
  const model = meta.model_id ?? meta.model_alias;
  const files = [...(recordedFiles(meta.attachments) ?? []), ...(includeOriginals ? recordedFiles(meta.image_originals) ?? [] : [])];
  return { id, timestamp, role: 'user', text: visibleText(message),
    ...(files.length && { files }),
    ...(meta.image_count && { imageCount: Number(meta.image_count) }),
    ...(meta.source && { source: meta.source }), ...(model && { model }),
    ...(level.success && { thinkingLevel: level.data }) };
}

function recordedDiagrams(text: string) {
  return splitTurnEnvelope(text).meta.output_formats?.split(',').filter(f => f === 'svg' || f === 'mermaid');
}

function transcriptTurns(entries: Transcript[]) {
  let diagrams: string[] | undefined;
  const turns: ConsoleTurn[] = [];
  for (const entry of entries) {
    if (entry.role === 'user') {
      diagrams = recordedDiagrams(entry.text);
      turns.push(userTurn(entry.entry_id, entry.timestamp, entry.text));
    } else if (visibleText(entry.text)) {
      // Legacy transcripts have no phase or stop reason. Keep the last
      // assistant record between two user turns, as live delivery does.
      if (turns.at(-1)?.role === 'assistant') turns.pop();
      turns.push({ id: entry.entry_id, timestamp: entry.timestamp, role: 'assistant',
        ...(diagrams && { diagrams }), text: visibleText(entry.text) });
    }
  }
  return turns.filter(turn => turn.text);
}

export const timeoutEntry = 'homeview-turn-timeout';

function parseTurns(entries: readonly unknown[], episodeId: string, pending: boolean, pictures?: Map<string, Picture[]>,
  includeOriginals = false) {
  const turns: ConsoleTurn[] = [];
  let reply: ConsoleTurn | undefined;
  let interruption: ConsoleTurn['interruption'];
  let progress: string | undefined;
  // A bounded JSONL tail can start midway through a private return. Until
  // the next user envelope its assistant and tool entries have no audience.
  let internal = true;
  let diagrams: string[] | undefined;
  const calls = new Map<string, ConsoleToolCall>();
  const a2ui: A2uiAgentMessage[] = [];
  function flush(running = false) {
    const user = turns.at(-1);
    if (!reply && user?.role === 'user' && (running || interruption)) {
      reply = { id: 'reply-' + user.id, role: 'assistant', timestamp: user.timestamp, text: '' };
    }
    if (reply && (reply.text || calls.size || a2ui.length || interruption || running)) {
      const unfinished = !reply.text && !a2ui.length;
      turns.push({ ...reply, ...(calls.size && { toolCalls: [...calls.values()] }), ...(a2ui.length && { a2ui: [...a2ui] }),
        ...(unfinished && progress && { progress }),
        ...(unfinished && (running ? { pending: true } : { interruption: interruption ?? 'aborted' })) });
    }
    reply = undefined;
    progress = undefined;
    interruption = undefined;
    calls.clear();
    a2ui.length = 0;
  }

  for (const raw of entries) {
    const entry = object(raw);
    if (!internal && entry?.type === 'custom' && entry.customType === timeoutEntry) interruption = 'timeout';
    if (entry?.type !== 'message' || typeof entry.id !== 'string') continue;
    const message = object(entry.message);
    if (!message) continue;
    if (internal && message.role !== 'user') continue;
    if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      const call = calls.get(message.toolCallId);
      if (call) {
        call.isError = Boolean(message.isError);
        const ms = message.durationMs;
        if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) call.durationMs = ms;
      }
      if (reply && (message.toolName ?? call?.name) === 'render_a2ui' && !message.isError) {
        const messages = readA2uiMessages(object(message.details)?.a2ui);
        if (messages) a2ui.push(...messages);
      }
      continue;
    }
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : Date.parse(String(entry.timestamp));
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
    if (message.role === 'user') {
      const text = typeof message.content === 'string' ? message.content
        : blocks.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('');
      internal = internalEnvelope(text);
      if (internal) {
        flush();
        continue;
      }
      const turn = userTurn(entry.id, timestamp, text, includeOriginals);
      if (turn.text) {
        if (turn.imageCount && turn.imageCount <= maxImages) {
          const images = blocks.flatMap(block => {
            if (block?.type !== 'image' || typeof block.data !== 'string'
                || block.data.length > 4 * Math.ceil(maxImageBytes / 3)) return [];
            const mimeType = imageTypes.find(type => type === block.mimeType);
            return mimeType ? [{ mimeType, data: block.data }] : [];
          });
          if (images.length === turn.imageCount) {
            pictures?.set(entry.id, images);
            turn.previews = images.map((_, i) => `/v1/console/images/${episodeId}/${entry.id}/${i}`);
          }
        }
        flush();
        diagrams = recordedDiagrams(text);
        turns.push(turn);
      }
      continue;
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted' || message.stopReason === 'length') {
      interruption = message.stopReason;
      continue;
    }
    // Only completed public progress can accompany a missing answer. A successful
    // continuation replaces it, including after a transient model failure.
    interruption = undefined;
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string' && textPhase(block.textSignature) === 'commentary'
          && block.text.trim()) progress = block.text.trim().slice(0, 1000);
    }
    const visible = visibleText(consoleAnswer(message.content, message.stopReason));
    reply = { ...(diagrams && { diagrams }), id: visible || !reply ? entry.id : reply.id, role: 'assistant',
      text: visible || reply?.text || '', timestamp: visible || !reply ? timestamp : reply.timestamp };
    for (const block of blocks) {
      if (block?.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
      const summary = toolSummary(block.name, block.arguments) ?? '';
      calls.set(block.id, { id: block.id, name: block.name, summary, isError: false });
    }
  }
  flush(pending && !internal);
  return turns;
}

export function branchFile(entries: readonly unknown[], episodeId: string, id: string) {
  return parseTurns(entries, episodeId, false, undefined, true).flatMap(turn => turn.files ?? []).find(file => file.id === id);
}

async function readEpisodeFile(directory: string, principal: string, episode: EpisodeRow) {
  if (!/^[a-z0-9-]{1,100}$/i.test(episode.episode_id)) return [];
  const folder = episode.managed ? ['episodes', principal] : [];
  const path = join(directory, ...folder, (episode.managed ? episode.episode_id : principal) + '.jsonl');
  if (episode.managed && episode.jsonl_path !== path) return [];
  try {
    if (await realpath(dirname(path)) !== join(await realpath(directory), ...folder)) return [];
    // A single photo message can exceed the normal 2 MiB text tail.
    return branchFromJsonl(await lastJsonlEntries(path, episode.episode_id, maxTurnBodyBytes));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

export function consoleEpisodeReader(memory: MemoryManager, bootstrap: ConsoleReader['bootstrap'],
  activeBranch: (principal: string, episodeId: string) => { entries: readonly unknown[]; pending: boolean } | undefined,
  directory?: string, defaultPrincipal?: string, attachments?: Attachments,
  automation?: Pick<AutomationStore, 'episodeReplies'>): ConsoleReader {
  // Concurrent thumbnail requests share a read, without caching private sessions.
  const reads = new Map<string, Promise<readonly unknown[]>>();
  async function branch(principal: string, episode: EpisodeRow) {
    const active = activeBranch(principal, episode.episode_id);
    if (active) return active;
    if (!directory) return { entries: [], pending: false };
    const key = principal + '/' + episode.episode_id;
    let read = reads.get(key);
    if (!read) {
      read = readEpisodeFile(directory, principal, episode).finally(() => reads.delete(key));
      reads.set(key, read);
    }
    return { entries: await read, pending: false };
  }
  return {
    defaultPrincipal,
    bootstrap,
    async file(principal, episodeId, fileId) {
      if (!attachments) return;
      const episode = memory.readEpisode(principal, episodeId);
      if (!episode) return;
      const { entries } = await branch(principal, episode);
      const visible = parseTurns(entries, episodeId, false, undefined, true);
      const turns = visible.length ? visible : transcriptTurns(memory.readEpisodeTranscripts(principal, episodeId, 200));
      const file = turns.flatMap(turn => turn.files ?? []).find(file => file.id === fileId);
      if (file) return { name: file.name, bytes: await attachments.read(principal, file) };
    },
    async image(principal, episodeId, entryId, index) {
      const episode = memory.readEpisode(principal, episodeId);
      if (!episode) return;
      const pictures = new Map<string, Picture[]>();
      const { entries } = await branch(principal, episode);
      parseTurns(entries, episodeId, false, pictures);
      return pictures.get(entryId)?.[index];
    },
    async episodes(principal, limit, before) {
      const rows = memory.readEpisodePage(principal, limit + 1, before);
      const episodes: ConsoleEpisode[] = [];
      for (const episode of rows.slice(0, limit)) {
        const { managed: _managed, jsonl_path: _path, ...record } = episode;
        const { entries, pending } = await branch(principal, episode);
        const fromBranch = parseTurns(entries, episode.episode_id, pending);
        const branchTurns = fromBranch.length ? fromBranch
          : transcriptTurns(memory.readEpisodeTranscripts(principal, episode.episode_id, 200));
        // Only a committed publication is public. A private tool call in the
        // branch may have been cancelled or superseded before the turn ended.
        const turns: ConsoleTurn[] = [];
        let index = 0;
        for (const reply of automation?.episodeReplies(principal, episode.episode_id) ?? []) {
          while (index < branchTurns.length && branchTurns[index]!.timestamp <= reply.timestamp) {
            turns.push(branchTurns[index++]!);
          }
          turns.push({ role: 'assistant', ...reply });
        }
        episodes.push({ ...record, turns: turns.length ? turns.concat(branchTurns.slice(index)) : branchTurns });
      }
      const hasMore = rows.length > limit;
      return { episodes, hasMore, ...(hasMore && { nextBefore: episodes.at(-1)!.episode_id }) };
    },
  };
}
