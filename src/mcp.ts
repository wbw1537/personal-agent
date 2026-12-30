import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { createCodemodeExtension, createMcpExtension } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, LoadedMcpConfig, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { codemodeSection } from '@earendil-works/pi-codemode/discovery';
import { credential } from './credentials.js';
import { emailSummary, prepareEmailCall, scopeEmailTool } from './email-mcp.js';
import { downloadEmailAttachment, emailFetch, emailTransferError, isEmailDownload } from './email-download.js';
import type { ImportAttachment } from './attachments.js';

const servers: readonly {
  name: string; url: string; token: string; file: string; timeoutEnv: string; defaultTimeout: number;
  maxConcurrencyEnv: string;
}[] = [
  { name: 'ha', url: 'HOMEVIEW_MCP_HA_URL', token: 'HOMEVIEW_MCP_HA_TOKEN', file: 'homeview-mcp-ha-token',
    timeoutEnv: 'HOMEVIEW_MCP_HA_TIMEOUT_SECONDS', defaultTimeout: 30,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_HA_MAX_CONCURRENCY' },
  { name: 'windmill', url: 'HOMEVIEW_MCP_WINDMILL_URL', token: 'HOMEVIEW_MCP_WINDMILL_TOKEN', file: 'homeview-mcp-windmill-token',
    timeoutEnv: 'HOMEVIEW_MCP_WINDMILL_TIMEOUT_SECONDS', defaultTimeout: 60,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_WINDMILL_MAX_CONCURRENCY' },
  { name: 'codex', url: 'HOMEVIEW_MCP_CODEX_URL', token: 'HOMEVIEW_MCP_CODEX_TOKEN', file: 'homeview-mcp-codex-token',
    timeoutEnv: 'HOMEVIEW_MCP_CODEX_TIMEOUT_SECONDS', defaultTimeout: 60,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_CODEX_MAX_CONCURRENCY' },
  { name: 'colab', url: 'HOMEVIEW_MCP_COLAB_URL', token: 'HOMEVIEW_MCP_COLAB_TOKEN', file: 'homeview-mcp-colab-token',
    timeoutEnv: 'HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS', defaultTimeout: 120,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_COLAB_MAX_CONCURRENCY' },
  { name: 'knowledge', url: 'HOMEVIEW_MCP_KNOWLEDGE_URL', token: 'HOMEVIEW_MCP_KNOWLEDGE_TOKEN', file: 'homeview-mcp-knowledge-token',
    timeoutEnv: 'HOMEVIEW_MCP_KNOWLEDGE_TIMEOUT_SECONDS', defaultTimeout: 30,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_KNOWLEDGE_MAX_CONCURRENCY' },
  { name: 'email', url: 'HOMEVIEW_MCP_EMAIL_URL', token: 'HOMEVIEW_MCP_EMAIL_TOKEN', file: 'homeview-mcp-email-token',
    timeoutEnv: 'HOMEVIEW_MCP_EMAIL_TIMEOUT_SECONDS', defaultTimeout: 30,
    maxConcurrencyEnv: 'HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY' },
];

const startupWaitMs = 4000;

type Exposure = 'hybrid' | 'direct' | 'codemode';

export type McpConcurrencyLimits = Readonly<Record<string, number>>;
export type McpLimiter = <T>(signal: AbortSignal | undefined, fn: () => Promise<T> | T) => Promise<T>;
export type McpLimiterMap = ReadonlyMap<string, McpLimiter>;

export function createMcpLimiters(concurrency: McpConcurrencyLimits): McpLimiterMap {
  const map = new Map<string, McpLimiter>();
  for (const [name, limit] of Object.entries(concurrency)) {
    if (Number.isInteger(limit) && limit >= 1) map.set(name, createSemaphore(limit));
  }
  return map;
}

function createSemaphore(limit: number): McpLimiter {
  let active = 0;
  const queue: Array<() => void> = [];
  async function acquire(signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('Tool execution aborted while waiting for concurrency slot');
    if (active < limit) {
      active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        listener?.[Symbol.dispose]();
        active++;
        resolve();
      };
      const listener = signal ? addAbortListener(signal, () => {
        const index = queue.indexOf(grant);
        if (index >= 0) queue.splice(index, 1);
        reject(new Error('Tool execution aborted while waiting for concurrency slot'));
      }) : undefined;
      queue.push(grant);
    });
  }
  function release() {
    active--;
    queue.shift()?.();
  }
  return async <T>(signal: AbortSignal | undefined, fn: () => Promise<T> | T): Promise<T> => {
    await acquire(signal);
    try { return await fn(); }
    finally { release(); }
  };
}

export async function loadMcpConfigFromEnv(env: NodeJS.ProcessEnv): Promise<{
  config: LoadedMcpConfig; exposure: Exposure; concurrency: McpConcurrencyLimits; unbound: string[];
}> {
  const exposure = env.HOMEVIEW_MCP_EXPOSURE || 'hybrid';
  if (exposure !== 'hybrid' && exposure !== 'direct' && exposure !== 'codemode') throw new Error('Invalid HOMEVIEW_MCP_EXPOSURE');
  const config: LoadedMcpConfig = { servers: [], errors: [] };
  const concurrency: Record<string, number> = {};
  const unbound: string[] = [];
  for (const server of servers) {
    const value = env[server.url];
    if (!value) continue;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error('Invalid ' + server.url);
    }
    const timeoutValue = env[server.timeoutEnv];
    const timeout = timeoutValue === undefined ? server.defaultTimeout : Number(timeoutValue);
    if (timeoutValue !== undefined && (!/^\d+$/.test(timeoutValue) || timeout < 5 || timeout > 300)) {
      throw new Error('Invalid ' + server.timeoutEnv + ', expected integer seconds from 5 to 300');
    }
    const concurrencyValue = env[server.maxConcurrencyEnv];
    if (concurrencyValue !== undefined && concurrencyValue !== '') {
      const parsed = Number(concurrencyValue);
      if (!/^\d+$/.test(concurrencyValue) || !Number.isInteger(parsed) || parsed < 1 || parsed > 32) {
        throw new Error('Invalid ' + server.maxConcurrencyEnv + ', expected integer from 1 to 32');
      }
      concurrency[server.name] = parsed;
    }
    const token = await credential(env, server.token, server.file);
    if (!token) { unbound.push(server.name); continue; }
    // Pi expands dollar references in configured headers. Double them to pass a literal bearer value.
    const serverExposure = exposure === 'hybrid' ? (server.name === 'ha' ? 'direct' : 'codemode') : exposure;
    config.servers.push({ name: server.name, scope: 'extension', source: server.url,
      config: { type: 'http', url: url.href, exposure: serverExposure, timeout,
        ...(server.name === 'email' ? { description: emailSummary } : {}),
        headers: { Authorization: 'Bearer ' + token.replaceAll('$', () => '$$') } } });
  }
  return { config, exposure, concurrency, unbound };
}

type ToolMetadata = Omit<ToolDefinition, 'execute'>;

const submitWorker = 'mcp__codex__worker_submit';
const readWorker = 'mcp__codex__worker_task';

type WorkerAction = 'submit' | 'task' | 'respond' | 'cancel' | 'steer';
export type WorkerCall = (action: WorkerAction, args: Record<string, unknown>, workId?: string) =>
  { check?(): void; observe(task: Record<string, unknown>): void; rejected?(details: unknown): void; finish?(): void } | undefined;

function prepareMcpCall(name: string, input: unknown, worker?: WorkerCall) {
  const args = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
  if (name.startsWith('mcp__email__')) return prepareEmailCall(name, args);
  // Shared by native tools, codemode, the owner registry and saved extensions.
  // A stale schema or a hand-written call must never opt into long polling.
  const action = /^mcp__codex__worker_(submit|task|steer|cancel|respond)$/.exec(name)?.[1] as WorkerAction | undefined;
  if (!action) return { args };
  const { workId, ...remote } = args;
  if (action === 'submit' || action === 'task') remote.wait_seconds = 0;
  if (workId !== undefined && (action !== 'submit' || !worker || typeof workId !== 'string' || !workId))
    throw Error('Invalid local workId.');
  // Capture this delivery before a later foreground correction can steer it.
  const hook = worker?.(action, remote, workId as string | undefined);
  return { args: remote, hook, result: undefined };
}

function observeWorker(hook: ReturnType<WorkerCall>, result: unknown) {
  if (!hook) return;
  try {
    type Reply = { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
    const raw = result as Reply;
    const structured = raw.structuredContent as (Reply & Record<string, unknown>) | undefined;
    if (raw.isError || structured?.isError) {
      hook.rejected?.(structured?.structuredContent ?? structured);
      return;
    }
    // The Pi registries keep the full MCP reply inside structuredContent.
    // Prefer it to the model's possibly shortened text representation.
    const task = structured?.structuredContent ?? (structured?.id || structured?.taskId ? structured
      : JSON.parse((structured?.content ?? raw.content)?.find(item => item.type === 'text')?.text ?? '{}'));
    if (task && typeof task === 'object') hook.observe(task);
  } catch {
    // A task may already be running. Never turn a missing context hint
    // into an error that could trigger a duplicate submission.
    console.warn(JSON.stringify({ event: 'worker_observation_unavailable' }));
  }
}

function formatServerInstructions(tools: readonly ToolMetadata[]): string | undefined {
  const byServer = new Map<string, string>();
  for (const tool of tools) {
    const ns = tool.namespace;
    if (!ns) continue;
    const text = ns.instructions?.trim();
    if (!text) continue;
    const serverName = ns.aliases?.[0] ?? ns.name;
    if (!byServer.has(serverName)) byServer.set(serverName, text);
  }
  if (!byServer.size) return undefined;
  return [...byServer.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, text]) => `[${name}]\n${text}`)
    .join('\n\n');
}

// Pi 1.10 renders declarations in a per-turn section. Render the startup
// snapshot once for our fixed tool prefix, keeping server instructions in
// Pi's mcp_servers section and execution on the live registry.
function describeCodemodeTools(catalog: readonly ToolMetadata[]) {
  const names = new Set(catalog.flatMap(tool => tool.namespace ? [tool.namespace.name] : []));
  return codemodeSection({
    namespaces: [...names].map(name => ({ name })),
    tools: catalog.map(tool => ({
      name: tool.name, namespace: tool.namespace?.name,
      description: [tool.description, ...(tool.promptGuidelines ?? []).map(line => '- ' + line)].join('\n'),
      inputSchema: { ...tool.parameters },
      outputSchema: tool.outputSchema ? { ...tool.outputSchema } : { type: 'string' },
    })),
  }, 2400);
}

export function scopeMcpTool(server: string, definition: ToolDefinition) {
  if (server === 'codex' && (definition.name === submitWorker || definition.name === readWorker)) {
    const schema = definition.parameters;
    const properties = 'properties' in schema ? schema.properties as Record<string, unknown> : undefined;
    return {
      ...definition,
      description: definition.name === submitWorker
        ? 'Submit a mandate with scope and verification. Returns the task ID immediately. For an owned continuation use mode=resume and thread_id. Check sessions before resubmitting an uncertain request.'
        : 'Read the current task snapshot, evidence, events and pending interactions. Returns immediately. Do not poll.',
      parameters: properties ? { ...schema, properties: {
        ...properties,
        ...(properties.wait_seconds !== undefined && { wait_seconds: { type: 'number', description: 'Legacy parameter. Always zero.' } }),
        ...(definition.name === submitWorker && { workId: { type: 'string', minLength: 1, maxLength: 128,
          description: 'Existing local workId for a continuation across messages. Omit for new work.' } }),
      } } : schema,
    };
  }
  return server === 'email' ? scopeEmailTool(definition) : definition;
}

export function guardMcpTool(definition: ToolDefinition, activeSignal: () => AbortSignal | undefined,
  limit?: McpLimiter, workerCall?: WorkerCall, importAttachment?: ImportAttachment | null): ToolDefinition {
  return { ...definition, execute: async (...args) => {
    const turn = activeSignal();
    if (!turn || turn.aborted) throw new Error('Tool unavailable for this turn');
    const call = prepareMcpCall(definition.name, args[1], workerCall);
    if (call.result) return { ...call.result, structuredContent: call.result, details: {} };
    args[1] = call.args;
    const combined = args[2] ? AbortSignal.any([args[2], turn]) : turn;
    args[2] = combined;
    const hook = 'hook' in call ? call.hook : undefined;
    const execute = async () => {
      hook?.check?.();
      if (!isEmailDownload(definition.name, call.args)) return definition.execute(...args);
      const saved = await downloadEmailAttachment(call.args, importAttachment, combined,
        async signal => {
          args[2] = signal;
          return (await definition.execute(...args)).structuredContent;
        });
      return { content: saved.content, details: {}, structuredContent: saved };
    };
    try {
      const result = await (limit ? limit(combined, execute) : execute());
      observeWorker(hook, result);
      return result;
    } finally { hook?.finish?.(); }
  } };
}

export function homeviewMcpExtension(
  config: LoadedMcpConfig,
  codemode: boolean,
  concurrency: McpConcurrencyLimits = {},
  sharedLimiters?: McpLimiterMap,
) {
  const limiters = sharedLimiters ?? createMcpLimiters(concurrency);
  const allowed = config.servers.map(server => ({
    name: server.name,
    prefix: 'mcp__' + server.name + '__',
    exposure: server.config.exposure,
    limit: limiters.get(server.name),
  }));
  let startupTools: Map<string, ToolMetadata> | undefined = new Map();
  let startup: Promise<void> | undefined;
  let directCatalog: ToolMetadata[] = [];
  let directInstructions: string | undefined;
  let declarations: string | undefined;
  let codemodeServerSection: string | null | undefined;
  return (activeSignal: () => AbortSignal | undefined,
    workerCall?: WorkerCall, importAttachment?: ImportAttachment | null): ExtensionFactory => async pi => {
    if (codemode) {
      await createCodemodeExtension({ mode: 'on', models: false, inlineBudget: 0 })({
        ...pi,
        registerTool(tool) {
          pi.registerTool({
            ...tool,
            prepareLoadout(loadout) {
              const changes = tool.prepareLoadout?.(loadout);
              if (!declarations) return changes;
              return { ...changes, descriptions: {
                ...changes?.descriptions, [tool.name]: tool.description + '\n\n' + declarations,
              } };
            },
          });
        },
      });
      // Let the MCP extension list all indirect servers, even if Pi marked
      // them pending before our discovery window elapsed.
      pi.on('before_agent_start', event => { delete event.systemPromptOptions.sections.codemode; });
    }
    function freezeCatalog() {
      if (!startupTools) return;
      const catalog = [...startupTools.values()].sort((a, b) => a.name.localeCompare(b.name));
      startupTools = undefined;
      directCatalog = catalog.filter(tool => tool.exposure === 'direct');
      directInstructions = formatServerInstructions(directCatalog);
      if (codemode) {
        declarations = describeCodemodeTools(catalog.filter(tool => tool.exposure === 'codemode'));
      }
    }
    // Pi's startup wait covers direct servers. Extend discovery to the codemode servers
    // with a single window shared by all sessions in the runner.
    if (codemode && allowed.length) {
      pi.on('session_start', () => {
        startup ??= delay(startupWaitMs, undefined, { ref: false }).then(freezeCatalog);
      });
      pi.on('before_agent_start', async () => { await startup; });
    } else if (codemode) {
      freezeCatalog();
    }

    const nativeWaitMs = codemode && startupTools ? 0 : startupWaitMs;
    const native = createMcpExtension({ loadConfig: () => config, startupWaitMs: nativeWaitMs,
      // These entries are the fixed HTTP bindings from loadMcpConfigFromEnv.
      createTransport: ({ name, config: spec }, _cwd, authProvider) => {
        if (spec.type !== 'http') throw Error('Unsupported built-in MCP transport');
        return new StreamableHttpTransport({ url: spec.url, headers: builtinHeaders(spec.headers), authProvider,
          ...(name === 'email' && { fetch: emailFetch }) });
      },
      logPath: '/dev/null' });
    const direct = new Map<string, ToolDefinition>();
    let registered = false;
    await native({
      ...pi,
      registerTool(tool) {
        const server = allowed.find(server => tool.name.startsWith(server.prefix));
        if (!server) return;
        // Erase SDK generics at the registry boundary. Pi validates against the declared schema.
        const definition = scopeMcpTool(server.name, tool as ToolDefinition);
        if (!definition) return;
        const { execute, ...metadata } = definition;
        if (tool.exposure === 'hidden') startupTools?.delete(tool.name);
        // Use the site's exposure when building the snapshot, independent of Pi's discovery state.
        else startupTools?.set(tool.name, { ...metadata, exposure: server.exposure });
        const guarded = guardMcpTool(definition, activeSignal, server.limit, workerCall, importAttachment);
        if (server.exposure === 'codemode') {
          // Late discovery rebuilds Pi's registry and reactivates allowlisted
          // tools. Indirect tools must leave the current turn's scope intact.
          const selected = registered ? pi.getActiveTools() : undefined;
          pi.registerTool(guarded);
          if (selected) pi.setActiveTools(selected);
        }
        else if (tool.exposure === 'direct') direct.set(tool.name, guarded);
        else direct.delete(tool.name);
      },
    });
    pi.on('before_agent_start', event => {
      if (!codemode) freezeCatalog();
      if (!registered) {
        registered = true;
        for (const definition of directCatalog) pi.registerTool({
          ...definition,
          async execute(...args) {
            const live = direct.get(definition.name);
            if (!live || live.label !== definition.label) throw new Error('MCP tool unavailable');
            return live.execute(...args);
          },
        });
      }
      const sections = event.systemPromptOptions.sections;
      if (directInstructions) sections.mcp_instructions = directInstructions;
      codemodeServerSection ??= sections.mcp_servers ?? null;
      if (codemodeServerSection !== null) sections.mcp_servers = codemodeServerSection;
      else delete sections.mcp_servers;
    });
  };
}

// Only Pi's native extension interpolates $ references.
export function builtinHeaders(raw: Record<string, string> = {}) {
  return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, String(value).replaceAll('$$', '$')]));
}

export function mcpCallTimeout(server: string, started: number) {
  console.warn(JSON.stringify({ event: 'mcp_timeout', server, at: new Date().toISOString(),
    phase: 'call', durationMs: Math.round(performance.now() - started) }));
  return Error('MCP request timed out. The outcome is unknown. Do not retry automatically.');
}

type HeadlessServerSpec = {
  name: string;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  limit?: McpLimiter;
};

type CachedClient = { client: Client; transport: StreamableHTTPClientTransport };

export class McpInvoker {
  private readonly specs = new Map<string, HeadlessServerSpec>();
  private readonly clients = new Map<string, Promise<CachedClient>>();
  private closed = false;

  constructor(config: LoadedMcpConfig, limiters: McpLimiterMap = new Map()) {
    for (const server of config.servers) {
      if (server.config.type !== 'http' || !server.config.url) continue;
      this.specs.set(server.name, {
        name: server.name,
        url: server.config.url,
        headers: builtinHeaders(server.config.headers),
        timeoutMs: (server.config.timeout ?? 30) * 1000,
        limit: limiters.get(server.name),
      });
    }
  }

  hasServer(name: string) { return this.specs.has(name); }

  private connect(spec: HeadlessServerSpec): Promise<CachedClient> {
    let pending = this.clients.get(spec.name);
    if (!pending) {
      pending = (async () => {
        const client = new Client({ name: 'homeview-agent-extensions', version: '0.1.0' });
        const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
          requestInit: { headers: spec.headers },
          ...(spec.name === 'email' && { fetch: emailFetch }),
        });
        await client.connect(transport);
        return { client, transport };
      })().catch(error => {
        if (this.clients.get(spec.name) === pending) this.clients.delete(spec.name);
        throw error;
      });
      this.clients.set(spec.name, pending);
    }
    return pending;
  }

  private async drop(name: string, target?: Promise<CachedClient>) {
    const current = this.clients.get(name);
    if (!current || (target && current !== target)) return;
    this.clients.delete(name);
    try {
      const { client, transport } = await current;
      await Promise.allSettled([client.close(), transport.close()]);
    } catch { /* Ignore close errors on broken transport. */ }
  }

  async call(toolName: string, args: unknown, signal: AbortSignal, importAttachment?: ImportAttachment | null,
    workerCall?: WorkerCall): Promise<unknown> {
    if (this.closed) throw new Error('MCP invoker is closed');
    const match = /^mcp__([a-z0-9_-]+)__([a-zA-Z0-9_-]+)$/.exec(toolName);
    if (!match) throw new Error(`Invalid MCP tool name "${toolName}"`);
    const [, serverName, remoteTool] = match;
    const spec = this.specs.get(serverName!);
    if (!spec) throw new Error(`MCP server "${serverName}" is not configured`);
    const call = prepareMcpCall(toolName, args, workerCall);
    if (call.result) return call.result;
    const callSignal = AbortSignal.any([signal, AbortSignal.timeout(spec.timeoutMs)]);
    const runOnce = async (requestSignal = callSignal) => {
      const handle = this.connect(spec);
      const { client } = await handle;
      requestSignal.throwIfAborted();
      if ('hook' in call) call.hook?.check?.();
      // The SDK keeps its abort listener after a response. Stop forwarding
      // the deadline and caller cancellation as soon as this request settles.
      const request = new AbortController();
      const abort = addAbortListener(requestSignal, () => request.abort(requestSignal.reason));
      const started = performance.now();
      try {
        const raw = await client.callTool(
          { name: remoteTool!, arguments: call.args },
          undefined,
          // The local deadline includes queueing and connection setup. The SDK
          // requires its own timer, used only if cancellation fails to settle.
          { signal: request.signal, timeout: 2 * spec.timeoutMs },
        );
        const { _meta: _ignored, ...rest } = raw as Record<string, unknown>;
        if ('hook' in call) observeWorker(call.hook, rest);
        return rest;
      } catch (error) {
        const local = emailTransferError();
        if (local) throw Error(local);
        // A server can also return RequestTimeout. Only the local deadline
        // isolates a request without closing the client on in-flight peers.
        if (!signal.aborted && callSignal.aborted && error instanceof McpError && error.code === ErrorCode.RequestTimeout)
          throw mcpCallTimeout(spec.name, started);
        if (!signal.aborted) await this.drop(spec.name, handle);
        throw error;
      } finally {
        abort[Symbol.dispose]();
      }
    };
    const execute = isEmailDownload(toolName, call.args)
      ? () => downloadEmailAttachment(call.args, importAttachment, callSignal, runOnce) : runOnce;
    try { return await (spec.limit ? spec.limit(callSignal, execute) : execute()); }
    finally { if ('hook' in call) call.hook?.finish?.(); }
  }

  async close() {
    this.closed = true;
    const names = [...this.clients.keys()];
    await Promise.allSettled(names.map(name => this.drop(name)));
  }
}
