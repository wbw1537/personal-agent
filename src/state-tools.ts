import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { MemoryStore } from './memory.js';
import { memoryBytes, memorySections, StateInputError } from './state-documents.js';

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
    description: 'Foreground-only state tool (unavailable in background triggers/subagents). Use patch_memory for one MEMORY.md bullet, consolidate_memory to atomically rewrite/deduplicate/prune MEMORY.md with its three fixed headings, or update_working to replace WORKING.md.',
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

export function historySearchTool(store: MemoryStore, available: () => boolean) {
  return defineTool({
    name: 'history_search',
    label: 'Search conversation history',
    description: 'Find earlier episodes and matching conversation text. Provide episode_id to read messages in chronological order. Use next_after as after to continue an episode.',
    parameters: Type.Object({
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
      episode_id: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
      after: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    }, { additionalProperties: false }),
    async execute(_id, input) { return perform(available, () => store.historySearch(input)); },
  });
}
