import { createCodemodeExtension, type ExtensionFactory, type LoadedMcpConfig, type ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  createMcpResultSchema, createMcpToolName, isMcpInputSchemaDeclarable, limitMcpContent,
  McpConnectionClosedError, normalizeMcpInputSchema, toMcpModelContent, type McpClient, type Tool,
} from '@earendil-works/pi-mcp';
import { acceptsMcpCall, builtinHeaders, guardMcpTool, mcpCallTimeout, scopeMcpTool, type McpLimiterMap, type WorkerCall } from './mcp.js';
import { callOnce, DiscoveryFailure, failure, scan } from './mcp-discovery.js';
import { captureOffered, offeredSnapshot, type CaptureOffered } from './mcp-offered.js';
import type { ExternalMcp, McpFile } from './runtime-mcp.js';
import type { ImportAttachment } from './attachments.js';
import { emailFetch, emailTransferError } from './email-download.js';
import { isToolAllowed } from './extension-policy.js';

type Candidate = {
  client: McpClient;
  selected: Tool[];
  hidden?: number;
  stale?: () => boolean;
};
type Binding = {
  current?: () => boolean;
  open(signal?: AbortSignal, capture?: CaptureOffered): Promise<Candidate>;
};
type Source = {
  id: string;
  kind: 'builtin' | 'external';
  direct: boolean;
  enabled: boolean;
  configured?: string[];
  delegated?: boolean;
} & (Binding | { bind(): Binding });
type Inspection = 'refresh' | 'recover';
type Generation = {
  connection: Candidate;
  definitions: Map<string, ToolDefinition>;
  draining: boolean;
  recoverable: boolean;
  calls: number;
};
type Inventory = {
  visible: string[];
  hiddenCount: number;
  missing: string[];
  schemas: Map<string, unknown>;
};

const identifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
// Ordinary management returns structural metadata only. Never copy descriptions, examples,
// defaults, enum literals, URLs, credentials or arbitrary extension fields.
function shape(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 3) return undefined;
  const { type, properties, required, items } = schema as Record<string, unknown>;
  return {
    type: typeof type === 'string' && /^(object|array|number|integer|string|boolean|null)$/.test(type) ? type : undefined,
    properties: properties && typeof properties === 'object' ? Object.fromEntries(Object.entries(properties)
      .filter(([key]) => identifier.test(key)).slice(0, 40).map(([key, value]) => [key, shape(value, depth + 1)])) : undefined,
    required: Array.isArray(required) ? required.filter(key => typeof key === 'string' && identifier.test(key)).slice(0, 40) : undefined,
    items: shape(items, depth + 1),
  };
}

class Service {
  private inventory?: Inventory;
  // Every connection, including a read-only probe, uses this same snapshot.
  private binding?: Binding;
  private renewal?: Inspection;
  private active?: Generation;
  private pending?: Generation;
  private loaded = new Map<string, ToolDefinition>();
  private phase = 'not_checked';
  private error?: string;
  private attemptedAt?: string;
  private discoveredAt?: string;
  private busy = false;
  private closed = false;
  private readonly closing = new Set<Promise<void>>();

  constructor(readonly source: Source, private external: ExternalMcp,
    private signal: () => AbortSignal | undefined, private limits: McpLimiterMap,
    private worker?: WorkerCall, private importAttachment?: ImportAttachment | null) {}

  private retire(generation?: Generation) {
    if (!generation) return;
    generation.draining = true;
    if (generation.calls) return;
    const done = generation.connection.client.close().catch(() => {}).finally(() => this.closing.delete(done));
    this.closing.add(done);
  }

  private syncDelegation() {
    // Publish only names usable in this turn. A pending catalog cannot
    // expand a child's grant.
    if (this.source.kind === 'external' && !this.source.delegated && !this.closed)
      this.external.observe(this.source.id, this.active?.definitions.keys() ?? []);
  }

  private invalidate(phase: string, error: string, durationMs?: number) {
    this.phase = phase;
    this.error = error;
    this.renewal = error === 'binding_changed' || error === 'list_changed' ? 'refresh' : undefined;
    if (!this.closed) console.warn(JSON.stringify({ event: 'mcp_unavailable', server: this.source.id,
      at: new Date().toISOString(), phase, error, durationMs }));
    this.retire(this.pending);
    this.retire(this.active);
    this.active = this.pending = undefined;
    this.syncDelegation();
  }

  private disconnected(generation: Generation) {
    // A verified replacement may already be waiting for the next turn.
    if (this.active === generation) this.active = undefined;
    if (this.pending === generation) this.pending = undefined;
    this.retire(generation);
    if (this.active || this.pending) return this.syncDelegation();
    this.invalidate('connect', 'closed');
    if (generation.recoverable) this.renewal = 'recover';
  }

  private check(disconnected?: Generation) {
    if (this.binding?.current && !this.binding.current()) {
      this.inventory = this.binding = undefined;
      return this.invalidate('binding', 'binding_changed');
    }
    for (const generation of [this.active, this.pending]) {
      if (!generation) continue;
      if (generation.connection.stale?.()) return this.invalidate('list', 'list_changed');
      if (generation === disconnected || generation.connection.client.connectionState === 'closed') this.disconnected(generation);
    }
  }

  private definition(generation: Generation, tool: Tool) {
    const { id, kind, direct } = this.source;
    const name = kind === 'external' ? 'mcp__' + id + '__' + tool.name : createMcpToolName(id, tool.name);
    const definition: ToolDefinition = {
      name, label: id + '/' + tool.name,
      description: 'MCP tool ' + tool.name + ' from ' + id,
      parameters: normalizeMcpInputSchema(tool.inputSchema) as ToolDefinition['parameters'],
      namespace: { name: 'mcp__' + id, aliases: [id] },
      exposure: direct && isMcpInputSchemaDeclarable(tool.inputSchema) ? 'direct' : 'deferred',
      ...(kind === 'builtin' && { outputSchema: createMcpResultSchema(tool.outputSchema) }),
      execute: async (_call, args, signal) => {
        this.check();
        if (!this.signal() || signal?.aborted || this.active !== generation || !generation.definitions.has(tool.name)
          || this.source.delegated && this.external.revoked(id, tool.name))
          throw Error('MCP tool no longer available');
        generation.calls++;
        const started = performance.now();
        try {
          const result = await callOnce(generation.connection.client, tool.name, args as Record<string, unknown>, signal);
          // A recovered connection earns another recovery only after a response.
          generation.recoverable = true;
          if (kind === 'external') {
            const text = JSON.stringify({ content: result.content, structuredContent: result.structuredContent });
            return { content: [{ type: 'text', text: text.slice(0, 64000) }], details: {}, isError: result.isError };
          }
          const { _meta, ...script } = result;
          const { content } = await limitMcpContent(await toMcpModelContent(id, result));
          return { content, details: {}, structuredContent: script as unknown as Awaited<ReturnType<ToolDefinition['execute']>>['structuredContent'], isError: result.isError };
        } catch (error) {
          const local = emailTransferError();
          if (local) throw Error(local);
          const problem = failure('call', error);
          if (!signal?.aborted && problem.phase === 'call' && problem.code === 'timeout') {
            if (this.active === generation) this.check();
            throw mcpCallTimeout(id, started);
          }
          if (this.active === generation && !signal?.aborted) {
            if (error instanceof McpConnectionClosedError) this.check(generation);
            else this.invalidate('call', problem.code);
          }
          throw Error('MCP call failed. Do not retry automatically.');
        } finally {
          generation.calls--;
          if (generation.draining && !generation.calls) this.retire(generation);
        }
      },
    };
    const scoped = scopeMcpTool(id, definition);
    return scoped && guardMcpTool(scoped, this.signal, this.limits.get(id), this.worker, this.importAttachment);
  }

  private evaluate(connection: Candidate, action: Inspection) {
    const { configured } = this.source;
    const generation: Generation = { connection, definitions: new Map(), draining: false, calls: 0,
      recoverable: action !== 'recover' };
    const schemas = new Map<string, unknown>();
    const names = new Set<string>();
    for (const tool of connection.selected) {
      if (!identifier.test(tool.name)) continue;
      const definition = this.definition(generation, tool);
      if (!definition) continue;
      if (names.has(definition.name)) throw new DiscoveryFailure('catalog', 'ambiguous_name');
      names.add(definition.name);
      generation.definitions.set(tool.name, definition);
      schemas.set(tool.name, { input: shape(definition.parameters), output: shape(tool.outputSchema) });
    }
    const visible = [...generation.definitions.keys()];
    const missing = (configured ?? [...this.loaded.keys()]).filter(name => !generation.definitions.has(name));
    this.inventory = { visible, hiddenCount: (connection.hidden ?? 0) + connection.selected.length - visible.length,
      schemas, missing };
    return generation;
  }

  async inspect(action: Inspection, signal?: AbortSignal, capture?: CaptureOffered) {
    if (!this.source.enabled || this.closed || this.busy) throw new DiscoveryFailure('catalog', 'unavailable_or_busy');
    this.check();
    this.busy = true;
    this.attemptedAt = new Date().toISOString();
    const started = performance.now();
    let candidate: Candidate | undefined;
    try {
      this.binding ??= 'bind' in this.source ? this.source.bind() : this.source;
      const binding = this.binding;
      const previous = this.active ?? this.pending;
      candidate = await binding.open(signal, capture);
      if (this.closed || signal && (signal.aborted || this.signal() !== signal)) throw new DiscoveryFailure('list', 'cancelled');
      this.check();
      if (this.binding !== binding) throw new DiscoveryFailure('binding', 'binding_changed');
      // An older scan cannot supersede a later revocation or list change.
      if (previous?.draining && (this.error === 'authorization' || this.error === 'list_changed')) return;
      if (candidate.stale?.()) throw new DiscoveryFailure('list', 'changed_during_scan');
      if (candidate.client.connectionState === 'closed') throw new DiscoveryFailure('connect', 'closed');
      const next = this.evaluate(candidate, action);
      this.discoveredAt = new Date().toISOString();
      this.phase = 'listed';
      this.error = undefined;
      // Revoke withdrawn or incompatible calls immediately. All definitions
      // from the latest complete scan become usable at the next boundary.
      if (this.active) {
        for (const [name, old] of this.active.definitions)
          if (!acceptsMcpCall(next.definitions.get(name), old)) this.active.definitions.delete(name);
        this.syncDelegation();
      }
      this.renewal = undefined;
      this.retire(this.pending);
      this.pending = next;
      candidate = undefined;
    } catch (error) {
      const problem = failure(candidate ? 'catalog' : 'binding', error);
      if (problem.phase === 'binding') this.inventory = undefined;
      this.invalidate(problem.phase, problem.code, Math.round(performance.now() - started));
      if (capture) throw problem;
    } finally {
      if (candidate) await candidate.client.close().catch(() => {});
      this.busy = false;
    }
  }

  async renew() {
    this.check();
    if (!this.renewal) return;
    const signal = this.signal();
    if (signal && !signal.aborted) await this.inspect(this.renewal, signal);
  }

  async offered(signal: AbortSignal) {
    let projection: Parameters<CaptureOffered>[0] | undefined;
    await this.inspect('refresh', signal, result => { projection = result; });
    const inventory = this.inventory;
    const current = () => {
      this.check();
      return this.signal() === signal && !signal.aborted && this.phase === 'listed' && !this.busy
        && this.inventory === inventory && !this.closed;
    };
    if (!projection || !inventory || !current()) throw new DiscoveryFailure('catalog', 'unavailable');
    const { loaded, callable } = this.status();
    return offeredSnapshot(projection, { ...inventory, current, configured: this.source.configured, loaded, callable });
  }

  // Register only at the turn boundary. Pi has no unregister; hidden is its
  // supported removal operation. Old closures also fail the generation check.
  mount(register: (definition: ToolDefinition) => void) {
    this.check();
    if (this.pending) {
      this.retire(this.active);
      this.active = this.pending;
      this.pending = undefined;
      this.syncDelegation();
    }
    const current = this.active?.definitions ?? new Map<string, ToolDefinition>();
    for (const [name, definition] of this.loaded)
      if (!current.has(name)) register({ ...definition, exposure: 'hidden' });
    for (const [name, definition] of current)
      if (this.loaded.get(name) !== definition) register(definition);
    this.loaded = new Map(current);
  }

  status(tool?: string) {
    this.check();
    const { id, kind, enabled, configured, direct } = this.source;
    const { schemas, ...diff } = this.inventory ?? { schemas: undefined };
    const callable = [...(this.active?.definitions.keys() ?? [])];
    const partial = configured && this.inventory?.missing.length || callable.length !== this.inventory?.visible.length;
    const mounted = !callable.length ? 'none' : partial ? 'partial' : 'ready';
    return { id, kind, enabled, configured: configured ?? 'all', exposure: direct ? 'direct' : 'codemode',
      phase: enabled ? this.phase : 'disabled', error: this.error, checking: this.busy,
      attemptedAt: this.attemptedAt, discoveredAt: this.discoveredAt, stale: Boolean(this.error && this.inventory),
      ...diff, allowed: this.inventory?.visible, mounted, loaded: [...this.loaded.keys()], callable,
      nextOwnerTurn: this.pending && [...this.pending.definitions.keys()], schema: tool ? schemas?.get(tool) : undefined };
  }

  async close() {
    this.closed = true;
    this.invalidate('closed', 'closed');
    await Promise.allSettled(this.closing);
  }
}

export class McpRegistry {
  private services = new Map<string, Service>();
  constructor(config: LoadedMcpConfig, external: ExternalMcp, file: McpFile | undefined,
    private signal: () => AbortSignal | undefined, limits: McpLimiterMap, worker?: WorkerCall, unbound: string[] = [],
    importAttachment?: ImportAttachment | null, private readonly delegation?: { tools: readonly string[]; current(): boolean }) {
    const delegatedSignal = () => delegation?.current() ? signal() : undefined;
    const add = (source: Source) => this.services.set(source.id, new Service(source, external,
      source.delegated ? delegatedSignal : signal, limits, worker, importAttachment));
    for (const id of unbound) {
      add({ id, kind: 'builtin', direct: id === 'ha', enabled: true, async open() {
        throw new DiscoveryFailure('binding', 'missing_credential');
      } });
    }
    for (const { name: id, config: spec } of config.servers) {
      if (spec.type !== 'http') continue;
      add({ id, kind: 'builtin', direct: spec.exposure === 'direct', enabled: true, async open(signal, capture) {
        const headers = builtinHeaders(spec.headers);
        const result = await scan({ url: spec.url, headers, ...(id === 'email' && { fetch: emailFetch }) },
          (spec.timeout ?? 30) * 1000, signal);
        if (capture) await captureOffered(capture, result, id, Object.values(headers).map(v => v.replace(/^Bearer /i, '')));
        return { client: result.client, selected: result.offered, stale: result.stale };
      } });
    }
    for (const [id, spec] of Object.entries(file?.servers ?? {})) {
      const prefix = 'mcp__' + id + '__';
      const tools = delegation ? delegation.tools.filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length))
        .filter(name => (!spec.tools || spec.tools.includes(name)) && !external.revoked(id, name)) : spec.tools;
      if (tools?.length === 0) continue;
      add({ id, kind: 'external', direct: false, enabled: spec.enabled, configured: tools, delegated: !!delegation,
        bind: () => external.bind(id, { ...spec, tools }) });
    }
  }

  delegatedTools(allowed?: readonly string[]) {
    const signal = this.signal();
    if (!signal || signal.aborted || this.delegation) return [];
    return [...this.services.values()].filter(service => service.source.kind === 'external')
      .flatMap(service => service.status().callable.map(name => 'mcp__' + service.source.id + '__' + name))
      .filter(name => !allowed || isToolAllowed(name, allowed));
  }

  extension: ExtensionFactory = async pi => {
    pi.on('session_start', async () => {
      const signal = this.delegation && this.signal();
      if (this.delegation && (!signal || !this.delegation.current())) return;
      await Promise.all([...this.services.values()].filter(s => s.source.enabled)
        .map(s => s.inspect('refresh', signal)));
    });
    pi.on('before_agent_start', async event => {
      if (!this.delegation) await Promise.all([...this.services.values()].map(s => s.renew()));
      for (const service of this.services.values()) service.mount(definition => pi.registerTool(definition));
      event.systemPromptOptions.selectedTools = pi.getActiveTools();
    });
    pi.on('session_shutdown', async () => { await Promise.all([...this.services.values()].map(s => s.close())); });
    await createCodemodeExtension({ mode: 'on', models: false, inlineBudget: 2400 })(pi);
  };

  private ownerSignal() {
    const signal = this.signal();
    if (!signal || signal.aborted || this.delegation) throw new DiscoveryFailure('catalog', 'next_owner_turn_required');
    return signal;
  }

  private service(id?: string, statusOnly = false) {
    const service = id && this.services.get(id);
    if (!service) throw new DiscoveryFailure('binding', 'unknown_server');
    if (!service.source.enabled && !statusOnly) throw new DiscoveryFailure('binding', 'disabled');
    return service;
  }

  async offered(id: string) {
    const signal = this.ownerSignal();
    return this.service(id).offered(signal);
  }

  async manage(action: string, id?: string, tool?: string) {
    const signal = this.ownerSignal();
    if (!id && action === 'mcp_status') return [...this.services.values()].map(s => s.status());
    const service = this.service(id, action === 'mcp_status');
    if (['mcp_discover', 'mcp_refresh', 'mcp_reconnect'].includes(action)) await service.inspect('refresh', signal);
    else if (action !== 'mcp_status') throw Error('Invalid MCP operation');
    if (this.signal() !== signal || signal.aborted) throw Error('Owner turn ended');
    return service.status(tool);
  }
}
