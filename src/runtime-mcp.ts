import { DiscoveryFailure, scan } from './mcp-discovery.js';
import { captureOffered, type CaptureOffered } from './mcp-offered.js';
import { ProxyAgent, fetch as proxyFetch } from 'undici';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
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
const binding = z.strictObject({ url, token: z.string().regex(/^[!-~]{16,4096}$/) });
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
          tools: tools.optional(),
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
  // The owner's current catalog can revoke a running child's independent
  // connection. A resumed child still has to discover its own granted names.
  private readonly observed = new Map<string, Set<string>>();

  observe(id: string, names: Iterable<string>) {
    this.observed.set(id, new Set(names));
  }
  revoked(id: string, name: string) {
    return this.observed.get(id)?.has(name) === false;
  }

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

  private secretPath(id: string, endpoint: string) {
    if (!this.privateDir) throw Error('Private storage required');
    const key = createHash('sha256').update(JSON.stringify([id, endpoint])).digest('hex');
    return join(this.privateDir, 'mcp-' + key + '.secret');
  }
  private sitePath(id: string) {
    return join(this.directory, 'runtime-mcp-' + id + '.json');
  }

  // A sleeping task must not silently switch accounts. Bind its original
  // publication to file generations, without recording tokens or token hashes.
  delegationVersion(publication: string, file: McpFile, names: readonly string[]) {
    const version = createHash('sha256').update(publication);
    for (const [id, spec] of Object.entries(file.servers)) {
      if (!names.some(name => name.startsWith('mcp__' + id + '__'))) continue;
      if (!spec.credential && !spec.auth) continue;
      try {
        const path = spec.credential ? this.sitePath(id) : this.secretPath(id, spec.url!);
        const info = lstatSync(path, { bigint: true });
        if (!info.isFile()) return;
        version.update([id, info.dev, info.ino, info.ctimeNs].join('/'));
      } catch { return; }
    }
    return version.digest('hex');
  }
  needsCredential(file: McpFile) {
    return Object.entries(file.servers).some(([id, s]) => s.enabled && s.auth && !this.resolve(id, s).token);
  }
  setCredential(input: unknown) {
    const { id, url, token } = credentialInput.parse(input);
    this.resolve(id, { url }); // Site bindings reserve their names.
    writePrivateDocument(this.secretPath(id, url), token);
  }

  // A draft may name a binding, never supply both a credential and a destination.
  resolve(id: string, spec: Pick<Spec, 'credential' | 'url' | 'auth'>) {
    name.parse(id);
    const raw = readPrivateDocument(this.sitePath(id), 8192, true);
    if (spec.credential) {
      if (spec.credential !== id || !raw || spec.url) throw Error('Missing or mismatched credential binding');
      return binding.parse(JSON.parse(raw));
    }
    if (raw !== undefined || !spec.url) throw Error('Reserved credential name');
    return {
      url: url.parse(spec.url),
      token: spec.auth ? readPrivateDocument(this.secretPath(id, spec.url), 4096) : undefined,
    };
  }

  // Keep the change detector even if connecting fails. A corrected credential
  // can recover this server on the next owner turn without polling the network.
  bind(id: string, spec: Spec) {
    const read = () => {
      try { return this.resolve(id, spec); }
      catch { return undefined; }
    };
    const target = read();
    const current = () => {
      const now = read();
      return now?.url === target?.url && now?.token === target?.token;
    };
    const open = async (signal?: AbortSignal, capture?: CaptureOffered) => {
      if (!target) throw new DiscoveryFailure('binding', 'invalid_binding');
      if (spec.auth && !target.token) throw new DiscoveryFailure('binding', 'missing_credential');
      const result = await this.connect(target, spec.timeoutSeconds, signal);
      if (capture) await captureOffered(capture, result, id, target.token ? [target.token] : []);
      const { tools } = spec;
      const selected = tools ? result.offered.filter(t => tools.includes(t.name)) : result.offered;
      return { client: result.client, stale: result.stale, selected, hidden: result.offered.length - selected.length };
    };
    return { current, open };
  }

  private connect(target: { url: string; token?: string }, timeoutSeconds: number, signal?: AbortSignal) {
    return scan({
      url: target.url,
      openGetStream: false,
      headers: target.token ? { Authorization: 'Bearer ' + target.token } : {},
      fetch: async (input, init) => {
        if (new URL(input).href !== new URL(target.url).href) throw Error('Destination changed');
        return (await proxyFetch(input, { ...init, dispatcher: this.proxy, redirect: 'error' } as Parameters<
          typeof proxyFetch
        >[1])) as unknown as Response;
      },
    }, timeoutSeconds * 1000, signal);
  }

  async verify(file: McpFile, signal?: AbortSignal) {
    return Promise.all(Object.entries(file.servers).filter(([, s]) => s.enabled).map(async ([id, spec]) => {
      const { open, current } = this.bind(id, spec);
      const { client, selected, stale } = await open(signal);
      await client.close();
      if (stale()) throw new DiscoveryFailure('list', 'changed_during_scan');
      // An explicit selection must exist when published. Without a selection
      // the server's latest listing defines the tools, including an empty list.
      if (spec.tools?.some(name => !selected.some(tool => name === tool.name)))
        throw new DiscoveryFailure('list', 'configured_tool_unavailable');
      return current;
    }));
  }
}
