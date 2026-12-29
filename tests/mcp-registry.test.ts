import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { McpContracts, McpRegistry } from '../src/mcp-registry.js';
import { loadMcpConfigFromEnv, McpInvoker } from '../src/mcp.js';
import { ExternalMcp, mcpFile } from '../src/runtime-mcp.js';
import { scan } from '../src/mcp-discovery.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';

const tool = (name: string, type = 'string') => ({
  name, description: 'untrusted-private-text', annotations: { readOnlyHint: true },
  inputSchema: { type: 'object', properties: { query: { type, default: 'untrusted-private-text' } } },
});

async function fixture(t: TestContext) {
  const received: { name: string; arguments: Record<string, unknown> }[] = [];
  const state = { received, pages: [[tool('first')], [tool('second')]], mode: 'ok', lists: 0, calls: 0, starts: 0 };
  const server = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-$literal');
    if (req.method !== 'POST') return res.writeHead(405).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { method, id, params } = JSON.parse(raw);
    if (id === undefined) return res.writeHead(202).end();
    const send = (result: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') {
      state.starts++;
      return send({ protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' }, capabilities: { tools: {} } });
    }
    if (method === 'tools/list') {
      state.lists++;
      if (state.mode === 'deny') return res.writeHead(403).end('untrusted-private-text');
      const index = Number(params?.cursor ?? 0);
      return send({ tools: state.pages[index] ?? [], nextCursor: state.mode === 'cycle' ? '1'
        : state.mode === 'overflow' || index + 1 < state.pages.length ? String(index + 1) : undefined });
    }
    assert.equal(method, 'tools/call');
    state.calls++;
    state.received.push(params);
    if (state.mode === 'fail-call') return res.writeHead(503).end('untrusted-private-text');
    send({ content: [{ type: 'text', text: 'success' }] });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port + '/mcp';
  return { state, url };
}

async function bind(t: TestContext, registry: McpRegistry) {
  const handlers = new Map<string, Function[]>();
  const tools = new Map<string, ToolDefinition>();
  await registry.extension({
    on(name: string, fn: Function) { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    registerTool(def: ToolDefinition) { tools.set(def.name, def); },
    getAllTools: () => [...tools.values()], getActiveTools: () => [], getPendingNamespaces: () => [],
  } as never);
  const emit = async (event: string) => {
    for (const fn of handlers.get(event) ?? []) await fn({ systemPromptOptions: { sections: {} } });
  };
  t.after(() => emit('session_shutdown'));
  await emit('session_start');
  const turn = () => emit('before_agent_start');
  await turn();
  return { turn, tools };
}

test('builtin discovery bounds cursors, reports generic errors and recovers without replay or automatic grants', async t => {
  const { state, url } = await fixture(t);
  const { config } = await loadMcpConfigFromEnv({ HOMEVIEW_MCP_HA_URL: url, HOMEVIEW_MCP_HA_TOKEN: 'fixture-$literal' });
  const db = new DatabaseSync(':memory:');
  const contracts = new McpContracts(db, 'test');
  const external = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  t.after(async () => { await external.close(); db.close(); });
  const owner = new AbortController();
  const make = () => new McpRegistry(config, external, undefined, contracts, () => owner.signal, new Map());
  const registry = make();
  const { turn, tools } = await bind(t, registry);
  const report = async (action = 'mcp_status') => {
    const result = await registry.manage(action, 'ha', 'first');
    assert(!Array.isArray(result));
    assert.doesNotMatch(JSON.stringify(result), /literal|untrusted-private-text|127\.0\.0|Bearer/);
    return result;
  };
  assert.deepEqual((await report()).loaded, ['first', 'second']);
  assert.equal(state.lists, 2);
  const first = tools.get('mcp__ha__first')!;
  assert.equal(first.exposure, 'direct');
  const invoke = (def: ToolDefinition) => def.execute('id', {}, owner.signal, undefined, undefined as never);
  state.pages = [[tool('first', 'object'), tool('new')]];
  const changed = await report('mcp_discover');
  assert.deepEqual(changed.changed, ['first']);
  assert.deepEqual(changed.missing, ['second']);
  assert.deepEqual(changed.added, ['new']);
  assert.deepEqual(changed.callable, []);
  assert.match(JSON.stringify(changed.schema), /object/);
  await assert.rejects(invoke(first));
  assert.equal(state.calls, 0);
  await turn();
  assert.equal(tools.get(first.name)?.exposure, 'hidden');
  const reopened = make();
  await bind(t, reopened);
  assert.deepEqual((await reopened.manage('mcp_status', 'ha') as any).loaded, []);
  for (const mode of ['cycle', 'deny', 'overflow']) {
    state.mode = mode;
    const before = state.lists;
    const failed = await report('mcp_refresh');
    assert.equal(failed.phase, 'list');
    assert.equal(failed.error, mode === 'deny' ? 'authorization' : mode === 'cycle' ? 'invalid_or_incomplete_list' : 'page_limit');
    assert(state.lists - before <= 64);
    assert.deepEqual(failed.callable, []);
  }
  state.mode = 'ok';
  state.pages = [[tool('first')]];
  const fresh = await report('mcp_reconnect');
  assert.deepEqual(fresh.nextOwnerTurn, ['first']);
  assert.deepEqual(fresh.loaded, []);
  await turn();
  assert.deepEqual((await report()).callable, ['first']);
  await invoke(tools.get(first.name)!);
  state.mode = 'fail-call';
  await assert.rejects(invoke(tools.get(first.name)!), /MCP call failed/);
  assert.equal(state.calls, 2);
  assert.equal((await report()).phase, 'call');
  await assert.rejects(registry.manage('mcp_refresh', 'https://arbitrary.invalid'));
  owner.abort();
  await assert.rejects(report());
});

test('external binding caps metadata, preserves in-flight work, disables stale and revoked clients', async t => {
  const db = new DatabaseSync(':memory:');
  const external = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  t.after(async () => { await external.close(); db.close(); });
  const file = mcpFile.parse({ servers: { docs: { credential: 'docs', tools: ['first', 'second'] },
    disabled: { url: 'https://example.com', tools: ['tool'], enabled: false } } });
  const signal = new AbortController().signal;
  let allowed = true, stale = false, calls = 0, closed = 0;
  let release!: () => void;
  const running = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(external, 'connect', async () => ({
    current: () => allowed, stale: () => stale, selected: [tool('first'), tool('notConfigured')], hidden: 1,
    client: { close: async () => { closed++; }, callTool: async () => { calls++; await running; return { content: [] }; } },
  }));
  const registry = new McpRegistry({ servers: [], errors: [] }, external, file, new McpContracts(db, 'test'),
    () => signal, new Map());
  const { turn, tools } = await bind(t, registry);
  const status = async () => await registry.manage('mcp_status', 'docs', 'notConfigured') as any;
  assert.equal((await status()).schema, undefined);
  assert.equal((await status()).hiddenCount, 1);
  assert.deepEqual((await status()).loaded, ['first']);
  assert.deepEqual((await status()).missing, ['second']);
  await assert.rejects(registry.manage('mcp_refresh', 'disabled'));
  const invoke = () => tools.get('mcp__docs__first')!.execute('id', {}, signal, undefined, undefined as never);
  const inFlight = invoke();
  await registry.manage('mcp_refresh', 'docs');
  await turn();
  assert.equal(closed, 0);
  release();
  await inFlight;
  assert.equal(closed, 1);
  stale = true;
  await assert.rejects(invoke());
  assert.equal((await status()).error, 'list_changed');
  stale = false;
  await registry.manage('mcp_reconnect', 'docs');
  await turn();
  allowed = false;
  await assert.rejects(invoke());
  assert.equal((await status()).error, 'binding_changed');
  assert.equal(calls, 1);
});

test('MCP scan never follows a redirect', async t => {
  const server = createServer((_req, res) => res.writeHead(302, { location: '/forbidden' }).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  await assert.rejects(scan({ url: 'http://127.0.0.1:' + address.port }, 5000), { phase: 'connect' });
});

test('site metadata stops at the binding even after failed startup and publication pins cannot drift', async t => {
  const { MockAgent } = await import('undici');
  const proxy = new MockAgent();
  proxy.disableNetConnect();
  const external = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  await external.close();
  Object.assign(external, { proxy });
  const db = new DatabaseSync(':memory:');
  t.after(async () => { await proxy.close(); db.close(); });
  const file = mcpFile.parse({ servers: { docs: { credential: 'docs', tools: ['first'] } } });
  const contracts = new McpContracts(db, 'test');
  const sample = tool('first');
  contracts.publish('docs', [sample], []);
  contracts.publish('docs', [tool('first', 'number')], ['first']);
  const server = proxy.get('https://example.com');
  let error = true;
  let listed = 0;
  t.mock.method(external, 'resolve', () => ({ url: 'https://example.com/mcp', token: 'fixture-$literal',
    tools: ['first', 'second'] }));
  server.intercept({ path: '/mcp', method: 'POST', headers: { authorization: 'Bearer fixture-$literal' } })
    .reply(({ body }) => {
      const { method, id, params } = JSON.parse(String(body));
      if (error) return { statusCode: 401, data: 'untrusted-private-text' };
      if (id === undefined) return { statusCode: 202, data: '' };
      if (method === 'tools/list') listed++;
      const result = method === 'initialize'
        ? { protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' }, capabilities: { tools: {} } }
        : params?.cursor ? { tools: [tool('second'), tool('invisible')] } : { tools: [sample], nextCursor: 'next' };
      return { statusCode: 200, data: { jsonrpc: '2.0', id, result }, responseOptions: { headers: { 'content-type': 'application/json' } } };
    }).persist();
  const signal = new AbortController().signal;
  const registry = new McpRegistry({ servers: [], errors: [] }, external, file, contracts, () => signal, new Map());
  const { turn } = await bind(t, registry);
  const report = async (action: string) => {
    const result = await registry.manage(action, 'docs', 'first');
    assert(!Array.isArray(result));
    assert.doesNotMatch(JSON.stringify(result), /invisible|private-text|literal|example.com/);
    return result;
  };
  assert.equal((await report('mcp_status')).error, 'authorization');
  error = false;
  const probe = await report('mcp_discover');
  assert.equal(listed, 2);
  assert.deepEqual(probe.visible, ['first', 'second']);
  assert.deepEqual(probe.allowed, ['first']);
  assert.equal(probe.hiddenCount, 1);
  assert.deepEqual(probe.loaded, []);
  assert.deepEqual((await report('mcp_reconnect')).nextOwnerTurn, ['first']);
  await turn();
  assert.deepEqual((await report('mcp_status')).callable, ['first']);
});

for (const exposure of ['direct', 'hybrid']) {
  test('Email remains draft-only after discovery, refresh and reconnect in ' + exposure, async t => {
    const { state, url } = await fixture(t);
    const messages = { ...tool('messages'), inputSchema: { type: 'object', properties: {
      query: { type: 'string', default: '' }, action: { type: 'string', enum: ['read', 'search', 'new', 'reply', 'forward', 'send'] },
      draft: { type: 'boolean' },
    } } };
    state.pages = [[tool('send')], [messages]];
    const { config } = await loadMcpConfigFromEnv({ HOMEVIEW_MCP_EMAIL_URL: url,
      HOMEVIEW_MCP_EMAIL_TOKEN: 'fixture-$literal', HOMEVIEW_MCP_EXPOSURE: exposure });
    const db = new DatabaseSync(':memory:');
    const external = new ExternalMcp('/unused', 'http://127.0.0.1:1');
    const saved = new McpInvoker(config);
    t.after(async () => { await saved.close(); await external.close(); db.close(); });
    const signal = new AbortController().signal;
    const registry = new McpRegistry(config, external, undefined, new McpContracts(db, 'test'), () => signal, new Map());
    const { turn, tools } = await bind(t, registry);
    for (const action of ['mcp_status', 'mcp_discover', 'mcp_refresh', 'mcp_reconnect']) {
      const report = await registry.manage(action, 'email', 'messages');
      assert(!Array.isArray(report));
      assert.deepEqual(report.allowed, ['messages']);
      assert.doesNotMatch(JSON.stringify(report), /"send"|"draft"|untrusted-private-text/);
      await turn();
      assert.equal(tools.has('mcp__email__send'), false);
      const messagesTool = tools.get('mcp__email__messages')!;
      assert.equal(messagesTool.exposure, exposure === 'direct' ? 'direct' : 'deferred');
      assert.doesNotMatch(JSON.stringify(messagesTool.parameters), /"send"|"draft"/);
      await assert.rejects(saved.call('mcp__email__send', {}, signal), /draft-only/);
      for (const invoke of [
        (args: object) => messagesTool.execute('test', args, signal, undefined, undefined as never),
        (args: object) => saved.call(messagesTool.name, args, signal),
      ]) {
        const before = state.received.length;
        await assert.rejects(invoke({ action: 'send' }), /Unsupported email action/);
        for (const action of ['new', 'reply', 'forward']) await invoke({ action, draft: false });
        await invoke({ action: 'read', uid: 3 });
        await invoke({ action: 'search', query: 'UNSEEN' });
        assert.deepEqual(state.received.slice(before).map(p => [p.name, p.arguments]), [
          ['messages', { action: 'new', draft: true }], ['messages', { action: 'reply', draft: true }],
          ['messages', { action: 'forward', draft: true }], ['messages', { action: 'read', uid: 3 }],
          ['messages', { action: 'search', query: 'UNSEEN' }],
        ]);
      }
    }
  });
}
