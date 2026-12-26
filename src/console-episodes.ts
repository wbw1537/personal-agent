import { realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readA2uiMessages, type A2uiAgentMessage } from './a2ui.js';
import { consoleAnswer } from './assistant-text.js';
import { thinkingLevelInput, type ConsoleBootstrap, type ConsoleMessage } from './contract.js';
import { lastJsonlEntries } from './episode-files.js';
import type { MemoryManager, Transcript } from './memory.js';
import { toolSummary } from './tool-summary.js';
import { splitTurnEnvelope } from './turn.js';

export type ConsoleToolCall = NonNullable<ConsoleMessage['toolCalls']>[number];
export type ConsoleTurn = ConsoleMessage;
type EpisodeRow = ReturnType<MemoryManager['readEpisodePage']>[number];
export type ConsoleEpisode = Omit<EpisodeRow, 'jsonl_path' | 'managed'> & { turns: ConsoleTurn[] };
type EpisodePage = { episodes: ConsoleEpisode[]; hasMore: boolean; nextBefore?: string };

export interface ConsoleReader {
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

function userTurn(id: string, timestamp: number, text: string): ConsoleTurn {
  const { meta, text: message } = splitTurnEnvelope(text);
  const level = thinkingLevelInput.safeParse(meta.thinking_level);
  const model = meta.model_id ?? meta.model_alias;
  return { id, timestamp, role: 'user', text: visibleText(message),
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

function parseTurns(entries: readonly unknown[]) {
  const turns: ConsoleTurn[] = [];
  let reply: ConsoleTurn | undefined;
  let internal = false;
  let diagrams: string[] | undefined;
  const calls = new Map<string, ConsoleToolCall>();
  const a2ui: A2uiAgentMessage[] = [];
  function flush() {
    if (reply && (reply.text || calls.size || a2ui.length)) {
      turns.push({ ...reply, ...(calls.size && { toolCalls: [...calls.values()] }), ...(a2ui.length && { a2ui: [...a2ui] }) });
    }
    reply = undefined;
    calls.clear();
    a2ui.length = 0;
  }

  for (const raw of entries) {
    const entry = object(raw);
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
      internal = splitTurnEnvelope(text).meta.kind === 'worker_return';
      if (internal) {
        flush();
        continue;
      }
      const turn = userTurn(entry.id, timestamp, text);
      if (turn.text) {
        flush();
        diagrams = recordedDiagrams(text);
        turns.push(turn);
      }
      continue;
    }
    if (message.stopReason === 'error' || message.stopReason === 'aborted' || message.stopReason === 'length') continue;
    const visible = visibleText(consoleAnswer(message.content, message.stopReason));
    reply = { ...(diagrams && { diagrams }), id: visible || !reply ? entry.id : reply.id, role: 'assistant',
      text: visible || reply?.text || '', timestamp: visible || !reply ? timestamp : reply.timestamp };
    for (const block of blocks) {
      if (block?.type !== 'toolCall' || typeof block.id !== 'string' || typeof block.name !== 'string') continue;
      const summary = toolSummary(block.name, block.arguments) ?? '';
      calls.set(block.id, { id: block.id, name: block.name, summary, isError: false });
    }
  }
  flush();
  return turns;
}

async function readEpisodeFile(directory: string, principal: string, episode: EpisodeRow) {
  if (!/^[a-z0-9-]{1,100}$/i.test(episode.episode_id)) return [];
  const folder = episode.managed ? ['episodes', principal] : [];
  const path = join(directory, ...folder, (episode.managed ? episode.episode_id : principal) + '.jsonl');
  if (episode.managed && episode.jsonl_path !== path) return [];
  try {
    if (await realpath(dirname(path)) !== join(await realpath(directory), ...folder)) return [];
    return branchFromJsonl(await lastJsonlEntries(path, episode.episode_id));
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

export function consoleEpisodeReader(memory: MemoryManager, bootstrap: ConsoleReader['bootstrap'],
  activeBranch: (principal: string, episodeId: string) => readonly unknown[] | undefined,
  directory?: string, defaultPrincipal?: string): ConsoleReader {
  return {
    defaultPrincipal,
    bootstrap,
    async episodes(principal, limit, before) {
      const rows = memory.readEpisodePage(principal, limit + 1, before);
      const episodes = await Promise.all(rows.slice(0, limit).map(async episode => {
        const { managed: _managed, jsonl_path: _path, ...record } = episode;
        const branch = activeBranch(principal, episode.episode_id)
          ?? (directory ? await readEpisodeFile(directory, principal, episode) : []);
        const fromBranch = parseTurns(branch);
        const turns = fromBranch.length ? fromBranch
          : transcriptTurns(memory.readEpisodeTranscripts(principal, episode.episode_id, 200));
        return { ...record, turns };
      }));
      const hasMore = rows.length > limit;
      return { episodes, hasMore, ...(hasMore && { nextBefore: episodes.at(-1)!.episode_id }) };
    },
  };
}
