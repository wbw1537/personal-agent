import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { HistoryScope, MemoryStore } from './memory.js';
import { memoryBytes, memorySections, StateInputError, workingBytes } from './state-documents.js';

const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });
const errorResult = (error: string) => ({ ...result({ error }), isError: true });

function perform(available: () => boolean, operation: () => unknown) {
  if (!available()) return errorResult('State operation unavailable for this turn.');
  try { return result(operation()); }
  catch (error) {
    return errorResult(error instanceof StateInputError ? error.message : 'State operation failed.');
  }
}

export function updateStateTool(store: MemoryStore, available: () => boolean) {
  return defineTool({
    name: 'update_state',
    label: 'Update personal state',
    description: 'Foreground-only state tool (unavailable in background triggers/subagents). Use patch_memory for one MEMORY.md bullet, consolidate_memory to atomically rewrite/deduplicate/prune MEMORY.md with its three fixed headings, or update_working to replace WORKING.md.'
      + ' For WORKING.md preserve open commitments before recent topics and references. Prune completed work and aim for 3000 UTF-8 bytes (hard limit ' + workingBytes + ').',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('patch_memory'),
        Type.Literal('consolidate_memory'),
        Type.Literal('update_working'),
      ]),
      section: Type.Optional(Type.Union(memorySections.map(name => Type.Literal(name)))),
      op: Type.Optional(Type.Union([Type.Literal('add'), Type.Literal('replace'), Type.Literal('remove')])),
      match: Type.Optional(Type.String({ minLength: 1, maxLength: memoryBytes })),
      content: Type.Optional(Type.String({ maxLength: memoryBytes })),
    }, { additionalProperties: false }),
    async execute(_id, { action, section, op, match, content }) {
      return perform(available, () => {
        if (action === 'update_working' && content !== undefined && !section && !op && match === undefined) {
          return store.documents.updateWorking(content);
        }
        if (action === 'consolidate_memory' && content !== undefined && !section && !op && match === undefined) {
          return { ...store.documents.consolidateMemory(content), limit: memoryBytes };
        }
        if (action === 'patch_memory' && section && op && (op === 'add' ? match === undefined
          : op === 'remove' ? content === undefined : true)) {
          return store.documents.patchMemory({ section, op, match, content });
        }
        throw new StateInputError('Provide content for update_working/consolidate_memory, or section and op for patch_memory.');
      });
    },
  });
}

export function historySearchTool(store: MemoryStore, available: () => boolean, scope: () => HistoryScope = () => 'main',
  receipts?: (taskId: string) => unknown) {
  return defineTool({
    name: 'history_search',
    label: 'Search conversation history',
    description: 'Find earlier episodes and matching conversation text. Provide episode_id to read messages in chronological order. Use next_after as after to continue an episode.'
      + ' In foreground chat, use worker_task_id alone to check private callback delivery. Read actual results with worker_task.',
    parameters: Type.Object({
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
      episode_id: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      after: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      worker_task_id: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    }, { additionalProperties: false }),
    async execute(_id, input) {
      return perform(available, () => {
        if (input.worker_task_id !== undefined) {
          if (!receipts || scope() !== 'main' || Object.keys(input).length !== 1) {
            throw new StateInputError('Use worker_task_id alone in foreground chat.');
          }
          return { receipts: receipts(input.worker_task_id) };
        }
        return store.historySearch(input, scope());
      });
    },
  });
}
