import { createHash } from 'node:crypto';
import { z } from 'zod';
import { abortable } from './episodes.js';
import type { McpInvoker } from './mcp.js';
import { readBoundedJson } from './remote-json.js';
import { sandboxEndpoint } from './sandbox.js';

type Knowledge = Pick<McpInvoker, 'hasServer' | 'call'>;
type GraphRead = 'resolve' | 'query' | 'traverse';

// Match sandbox/agent-sandbox/memory.mjs before accepting a pending write.
export const memoryNotePath = z.string().max(240).regex(/\.md$/i).refine(path => {
  const parts = path.split('/');
  return parts.length <= 8 && parts.every(name =>
    name && Buffer.byteLength(name) <= 255 && !name.startsWith('.') && !/[\\\p{Cc}\p{Cs}]/u.test(name));
});
const version = z.strictObject({ path: memoryNotePath, revision: z.string().regex(/^[0-9a-f]{64}$/) });
const page = version.extend({ text: z.string().max(16384), nextOffset: z.int().positive().optional() });
const results = z.strictObject({
  hits: z.array(z.strictObject({ path: memoryNotePath, line: z.int().positive(), text: z.string().max(400) })).max(20),
  truncated: z.boolean(),
});

export type MemorySources = {
  notes?: {
    search(query: string, signal: AbortSignal): Promise<z.infer<typeof results>>;
    read(path: string, signal: AbortSignal, offset?: number): Promise<z.infer<typeof page>>;
    write(path: string, text: string, expectedRevision: string | null, signal: AbortSignal): Promise<z.infer<typeof version>>;
  };
  graph?: (op: GraphRead, args: Record<string, unknown>, signal: AbortSignal) => Promise<{ text: string; truncated: boolean }>;
};

function notesClient(url: URL, token: string): NonNullable<MemorySources['notes']> {
  async function send<T>(input: object, schema: z.ZodType<T>, signal: AbortSignal) {
    signal.throwIfAborted();
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    if (!response.ok) {
      if (response.status === 404) {
        const error = z.object({ error: z.literal('ENOENT') }).safeParse(await readBoundedJson(response, 1024));
        if (error.success) throw Object.assign(new Error('Memory note not found'), { code: 'ENOENT' });
        throw new Error('Memory notes unavailable');
      }
      await response.body?.cancel();
      if (response.status === 409) throw Object.assign(new Error('Memory note revision conflict'), { code: 'EEXIST' });
      throw new Error('Memory notes unavailable or request denied');
    }
    const result = schema.safeParse(await readBoundedJson(response, 128 * 1024));
    signal.throwIfAborted();
    if (!result.success) throw new Error('Invalid memory notes response');
    return result.data;
  }
  return {
    search: (query, signal) => send({ op: 'search', query }, results, signal),
    async read(path, signal, offset = 0) {
      const result = await send({ op: 'read', path, offset }, page, signal);
      if (result.path !== path || (result.nextOffset !== undefined && result.nextOffset <= offset)) {
        throw new Error('Invalid memory note page');
      }
      return result;
    },
    async write(path, text, expectedRevision, signal) {
      const result = await send({ op: 'write', path, text, expectedRevision }, version, signal);
      if (result.path !== path || result.revision !== createHash('sha256').update(text).digest('hex')) {
        throw new Error('Unverified memory note write');
      }
      return result;
    },
  };
}

function graphClient(mcp: Knowledge): NonNullable<MemorySources['graph']> {
  return async (op, args, signal) => {
    signal.throwIfAborted();
    if (op !== 'resolve' && op !== 'query' && op !== 'traverse') throw new Error('Unsupported graph read');
    // McpInvoker may still be opening a shared connection when the caller cancels.
    try {
      const raw = await abortable(signal, () => mcp.call('mcp__knowledge__knowledge_' + op, args, signal));
      const result = z.object({ isError: z.boolean().optional(), content: z.array(
        z.object({ type: z.literal('text'), text: z.string() }),
      ).nonempty() }).safeParse(raw);
      if (!result.success || result.data.isError) throw new Error('Graph read failed');
      const text = result.data.content.map(item => item.text).join('\n');
      return { text: text.slice(0, 8192), truncated: text.length > 8192 };
    } catch {
      signal.throwIfAborted();
      throw new Error('Knowledge Graph unavailable or request denied');
    }
  };
}

// The caller limits these shared external stores to the configured owner.
export async function memorySourcesFromEnv(env: NodeJS.ProcessEnv, mcp: Knowledge): Promise<MemorySources> {
  const sources: MemorySources = {};
  const endpoint = await sandboxEndpoint(env, 'memory');
  if (endpoint) sources.notes = notesClient(endpoint.url, endpoint.token);
  if (mcp.hasServer('knowledge')) sources.graph = graphClient(mcp);
  return sources;
}
