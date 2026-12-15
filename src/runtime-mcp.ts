import { McpClient, StreamableHttpTransport, normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { ProxyAgent, fetch as proxyFetch } from 'undici';
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { readPrivateDocument, writePrivateDocument } from './private-storage.js';

const name = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,31}$/)
  .refine((n) => !['ha', 'windmill', 'codex', 'colab', 'knowledge', 'email', 'constructor', 'prototype'].includes(n));
const tools = z
  .array(z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/))
  .min(1)
  .max(32);
const url = z
  .string()
  .max(1024)
  .refine((value) => {
    try {
      const u = new URL(value);
      return (
        u.protocol === 'https:' &&
        !u.port &&
        !u.username &&
        !u.password &&
        !/[?#\\\s$]/.test(value) &&
        /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/.test(u.hostname) &&
        !isIP(u.hostname) &&
        !/(?:^|\.)(?:localhost|lan|local|internal|home\.arpa)$/.test(u.hostname)
      );
    } catch {
      return false;
    }
  });
const binding = z.strictObject({ url, token: z.string().regex(/^[!-~]{16,4096}$/), tools });
export const mcpFile = z
  .strictObject({
    servers: z.record(
      name,
      z
        .strictObject({
          url: url.optional(),
          credential: name.optional(),
          auth: z.literal('bearer').optional(),
          tools,
          timeoutSeconds: z.number().int().min(5).max(120).default(30),
          enabled: z.boolean().default(true),
        })
        .refine((v) => Boolean(v.url) !== Boolean(v.credential) && (!v.auth || Boolean(v.url))),
    ),
  })
  .refine((v) => Object.keys(v.servers).length <= 8);
export type McpFile = z.infer<typeof mcpFile>;
type Spec = McpFile['servers'][string];

export class ExternalMcp {
  private readonly proxy: ProxyAgent;
  constructor(
    private readonly directory: string,
    proxy: string,
    private readonly privateDir?: string,
  ) {
    this.proxy = new ProxyAgent(proxy);
  }
  close() {
    return this.proxy.destroy();
  }

  private secretPath(id: string, spec: Spec) {
    if (!this.privateDir) throw Error('Private storage required');
    const key = createHash('sha256')
      .update(JSON.stringify([id, spec.url, spec.tools]))
      .digest('hex');
    return join(this.privateDir, 'mcp-' + key + '.secret');
  }
  required(file: McpFile) {
    return Object.entries(file.servers)
      .filter(([id, s]) => s.enabled && s.auth && !readPrivateDocument(this.secretPath(id, s), 4096))
      .map(([id, s]) => ({ id, url: s.url! }));
  }
  install(file: McpFile, tokens: Record<string, string>) {
    for (const { id } of this.required(file)) {
      writePrivateDocument(this.secretPath(id, file.servers[id]!), binding.shape.token.parse(tokens[id]));
    }
  }

  // A draft may name a binding, never supply both a credential and a destination.
  resolve(id: string, spec: Spec) {
    name.parse(id);
    const path = join(this.directory, 'runtime-mcp-' + id + '.json');
    const raw = readPrivateDocument(path, 8192, true);
    if (spec.credential) {
      if (spec.credential !== id || !raw || spec.url) throw Error('Missing or mismatched credential binding');
      const bound = binding.parse(JSON.parse(raw));
      if (spec.tools.some((t) => !bound.tools.includes(t))) throw Error('Tool outside credential binding');
      return bound;
    }
    if (raw || !spec.url) throw Error('Reserved credential name');
    return {
      url: url.parse(spec.url),
      token: spec.auth ? readPrivateDocument(this.secretPath(id, spec), 4096) : undefined,
    };
  }

  private async connect(id: string, spec: Spec, supplied?: string) {
    const target = this.resolve(id, spec);
    if (spec.auth && !target.token) target.token = binding.shape.token.parse(supplied);
    const client = new McpClient({
      name: 'personal-agent',
      version: '1',
      connectTimeoutMs: 6000,
      requestTimeoutMs: spec.timeoutSeconds * 1000,
    });
    try {
      await client.connect(
        new StreamableHttpTransport({
          url: target.url,
          openGetStream: false,
          maxMessageBytes: 1_000_000,
          headers: target.token ? { Authorization: 'Bearer ' + target.token } : {},
          fetch: async (input, init) => {
            if (new URL(input).href !== new URL(target.url).href) throw Error('Destination changed');
            return (await proxyFetch(input, { ...init, dispatcher: this.proxy, redirect: 'error' } as Parameters<
              typeof proxyFetch
            >[1])) as unknown as Response;
          },
        }),
      );
      const offered = await client.listTools({ timeoutMs: 6000 });
      const selected = spec.tools.map((key) => offered.find((t) => t.name === key));
      if (selected.some((t) => !t)) throw Error('Configured tool unavailable');
      return { client, selected: selected.map((t) => t!) };
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async verify(file: McpFile, tokens: Record<string, string> = {}) {
    return Promise.all(
      Object.entries(file.servers)
        .filter(([, s]) => s.enabled)
        .map(async ([id, spec]) => {
          const { client, selected } = await this.connect(id, spec, tokens[id]);
          await client.close();
          return { id, tools: selected.map((t) => t.name) };
        }),
    );
  }

  // Only the paired foreground session gets this registry. No headless client or
  // provider OAuth fallback, even for an endpoint that answers with a challenge.
  extension(file: McpFile, signal: () => AbortSignal | undefined): ExtensionFactory {
    return (pi) => {
      const clients: McpClient[] = [];
      pi.on('session_start', async () => {
        await Promise.allSettled(
          Object.entries(file.servers).map(async ([id, spec]) => {
            if (!spec.enabled) return;
            const { client, selected } = await this.connect(id, spec);
            clients.push(client);
            for (const tool of selected) {
              const label = 'mcp__' + id + '__' + tool.name;
              pi.registerTool({
                name: label,
                label,
                description: (tool.description ?? tool.name).slice(0, 1500),
                namespace: { name: 'mcp__' + id, aliases: [id] },
                exposure: 'deferred',
                parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition['parameters'],
                async execute(_call, args, cancel) {
                  const active = signal();
                  if (!active || active.aborted) throw Error('Owner turn required');
                  try {
                    const result = await client.callTool(tool.name, args as Record<string, unknown>, {
                      signal: cancel ? AbortSignal.any([active, cancel]) : active,
                    });
                    const text = JSON.stringify({
                      content: result.content,
                      structuredContent: result.structuredContent,
                    });
                    return {
                      content: [{ type: 'text', text: text.slice(0, 64000) }],
                      details: {},
                      isError: result.isError,
                    };
                  } catch {
                    throw Error('External MCP call failed');
                  }
                },
              });
            }
          }),
        );
      });
      pi.on('session_shutdown', async () => {
        await Promise.allSettled(clients.map((c) => c.close()));
      });
    };
  }
}
