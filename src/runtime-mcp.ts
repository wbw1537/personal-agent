import { DiscoveryFailure, scan } from './mcp-discovery.js';
import { captureOffered, type CaptureOffered } from './mcp-offered.js';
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
const credentialInput = binding.extend({ id: name });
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
  needsCredential(file: McpFile) {
    return Object.entries(file.servers).some(([id, s]) => s.enabled && s.auth && !this.resolve(id, s).token);
  }
  credentialRevision = 0;
  setCredential(input: unknown) {
    const { id, url, tools, token } = credentialInput.parse(input);
    const spec = { url, tools, auth: 'bearer' as const, enabled: true, timeoutSeconds: 30 };
    this.resolve(id, spec); // Site bindings reserve their names.
    writePrivateDocument(this.secretPath(id, spec), token);
    this.credentialRevision++;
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
      tools: undefined,
      url: url.parse(spec.url),
      token: spec.auth ? readPrivateDocument(this.secretPath(id, spec), 4096) : undefined,
    };
  }

  async connect(id: string, spec: Spec, signal?: AbortSignal, capture?: CaptureOffered) {
    const target = this.resolve(id, spec);
    if (spec.auth && !target.token) throw new DiscoveryFailure('binding', 'missing_credential');
    const current = () => {
      const now = this.resolve(id, spec);
      return now.url === target.url && now.token === target.token &&
        JSON.stringify(now.tools) === JSON.stringify(target.tools);
    };
    const result = await scan({
      url: target.url,
      openGetStream: false,
      headers: target.token ? { Authorization: 'Bearer ' + target.token } : {},
      fetch: async (input, init) => {
        if (new URL(input).href !== new URL(target.url).href) throw Error('Destination changed');
        return (await proxyFetch(input, { ...init, dispatcher: this.proxy, redirect: 'error' } as Parameters<
          typeof proxyFetch
        >[1])) as unknown as Response;
      },
    }, spec.timeoutSeconds * 1000, signal);
    const visible = target.tools ?? (spec.auth ? spec.tools : undefined);
    if (capture) await captureOffered(capture, result, id, target.token ? [target.token] : [], visible);
    const selected = result.offered.filter(t => !visible || visible.includes(t.name));
    return { client: result.client, stale: result.stale, current, selected,
      hidden: result.offered.length - selected.length };
  }

  async verify(file: McpFile) {
    return Promise.all(Object.entries(file.servers).filter(([, s]) => s.enabled).map(async ([id, spec]) => {
      const { client, selected } = await this.connect(id, spec);
      await client.close();
      // Publication still requires a fully verified allowlist. Live mounts tolerate partial outages.
      if (spec.tools.some(name => !selected.some(tool => name === tool.name)))
        throw new DiscoveryFailure('list', 'configured_tool_unavailable');
      return { id, tools: selected.filter(t => spec.tools.includes(t.name)) };
    }));
  }
}
