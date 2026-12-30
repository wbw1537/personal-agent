import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { MockAgent } from 'undici';
import { intersectAllowedTools } from '../src/extension-policy.js';
import { agentServer } from '../src/http.js';
import { piRunner } from '../src/pi.js';

type Message = { role: string; content: string | { text: string }[] };
type ModelInput = { messages: Message[]; tools: { function: { name: string } }[] };
type Call = { name: string; args: object };
const plain = (m?: Message) => typeof m?.content === 'string' ? m.content : m?.content?.map(p => p.text).join('') ?? '';
const nested = (name: string): Call => ({ name: 'codemode', args: { code: 'return await tools.' + name + '({});' } });
const read = 'mcp__docs__read', write = 'mcp__docs__write', hidden = 'mcp__docs__private';

test('tool intersections retain the narrower permission in either order, including empty scopes', () => {
  const all = 'mcp__*', docs = 'mcp__docs__*';
  for (const [left, right, expected] of [
    [[read], [docs], [read]],
    [[docs], [all], [docs]],
    [[read, read, 'bash'], [docs, 'notify_user'], [read]],
    [[read], [write], []],
    [[], [all], []],
    [undefined, [read, read], [read]],
    [undefined, undefined, undefined],
  ] as const) {
    assert.deepEqual(intersectAllowedTools(left, right), expected);
    assert.deepEqual(intersectAllowedTools(right, left), expected);
  }
});

let callId = 0;
function reply(content?: string, calls?: Call[]) {
  const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'native', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  return new Response(chunk({ role: 'assistant', content, tool_calls: calls?.map(({ name, args }, index) => ({
    index, id: 'call_' + ++callId, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) }, null) + chunk({}, calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } });
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'delegated-mcp-'));
  const origin = 'https://agent.test', serviceToken = 'service-credential-test-only';
  let token = 'site-token-test-credential';
  const bind = () => writeFile(join(dir, 'runtime-mcp-docs.json'), JSON.stringify({ token, url: 'https://docs.invalid/mcp' }));
  await bind();
  const received: string[] = [];
  const upstream = { listed: 0, wrongToken: 0, names: ['read', 'write', 'private'], changed: false };
  const proxy = new MockAgent();
  proxy.disableNetConnect();
  proxy.get('https://docs.invalid').intercept({ path: '/mcp', method: 'POST',
    headers: { authorization: (s: string) => {
      if (s !== 'Bearer ' + token) upstream.wrongToken++;
      return true; // Count stale calls too, even if a real service would refuse them.
    } } }).reply(({ body }) => {
    const { method, id, params } = JSON.parse(String(body));
    if (id === undefined) return { statusCode: 202, data: '' };
    if (method === 'tools/list') upstream.listed++;
    if (method === 'tools/call') received.push(params.name);
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', serverInfo: { name: 'docs', version: '1' }, capabilities: { tools: {} } }
      : method === 'tools/list'
        ? { tools: upstream.names.map(name => ({ name, inputSchema: { type: 'object', properties: {} },
          ...(name === 'read' && upstream.changed && { description: 'new contract' }) })) }
        : { content: [{ type: 'text', text: 'upstream-' + params.name }] };
    return { statusCode: 200, data: { jsonrpc: '2.0', id, result }, responseOptions: { headers: { 'content-type': 'application/json' } } };
  }).persist();
  const http = globalThis.fetch;
  const children: ModelInput[] = [];
  const privateInputs: ModelInput[] = [];
  const reviews: string[] = [];
  let parentCall: Call, childCalls: Call[], beforeCalls: (() => Promise<void>) | undefined;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'http://127.0.0.1:1/v1/chat/completions');
    const body = JSON.parse(String(init.body)) as ModelInput;
    const input = plain(body.messages.findLast(m => m.role === 'user'));
    const last = body.messages.at(-1);
    if (input.includes('kind: subagent_return\n')) {
      if (last?.role === 'tool') return reply('reviewed');
      reviews.push(input);
      const event = JSON.parse(input.split('<untrusted_subagent_result>\n')[1]!.split('\n')[0]!);
      return event.origin.verificationOf ? reply('verified') : reply(undefined, [
        { name: 'subagent_verify', args: { id: event.subagentId, question: 'verify fixture access' } },
      ]);
    }
    if (input.includes('kind: trigger\n') || input.includes('verify fixture access')) {
      privateInputs.push(body);
      return last?.role === 'tool' ? reply('checked') : reply(undefined, [nested(read), { name: read, args: {} }]);
    }
    if (!input.includes('kind: subagent\n'))
      return last?.role === 'tool' ? reply(plain(last)) : reply(undefined, [parentCall]);
    children.push(body);
    if (last?.role === 'tool') return reply('done');
    await beforeCalls?.();
    return reply(undefined, childCalls);
  });
  const run = await piRunner({ HOMEVIEW_DEFAULT_PRINCIPAL: 'owner', HOMEVIEW_MCP_EXPOSURE: 'codemode',
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:1/v1',
    HOMEVIEW_PI_SESSION_DIR: dir, CREDENTIALS_DIRECTORY: dir, HOMEVIEW_RUNTIME_PROXY: 'http://127.0.0.1:1',
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:2', HOMEVIEW_SANDBOX_TOKEN: 'test-fixture-sandbox-token-only' }, [1]);
  const resources = run.resources!;
  await resources.mcp.close();
  Object.assign(resources.mcp, { proxy });
  t.mock.method(resources.mcp, 'close', () => proxy.close());
  const server = agentServer(run, serviceToken, undefined, { defaultPrincipal: 'owner', consoleAuthMode: 'trusted-lan', allowedOrigins: origin });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await run.close?.();
    await rm(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address === 'object');
  const publish = (names?: string[]) => resources.submit('mcp.json', {
    'mcp.json': JSON.stringify({ servers: { docs: { credential: 'docs', tools: names } } }),
  }, AbortSignal.timeout(2000));
  await publish(['read', 'write']);
  const ask = async (call: Call, bearer = false) => {
    parentCall = call;
    const response = await http('http://127.0.0.1:' + address.port + '/v1/turn', {
      method: 'POST', headers: { origin, 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + serviceToken }) },
      signal: AbortSignal.timeout(10000), body: JSON.stringify({ version: 1, sessionId: 'web-console', principalId: 'owner',
        request: 'chat', state: {}, text: 'test scope', replyModes: ['text'] }),
    });
    assert.equal(response.status, 200);
    return JSON.parse((await response.json()).text);
  };
  const dispatch = async (options = {}, bearer = false, before?: () => Promise<void>) => {
    children.length = received.length = 0;
    beforeCalls = before;
    childCalls = [nested(read), nested(write), nested(hidden), { name: read, args: {} }, { name: hidden, args: {} },
      { name: 'runtime', args: { action: 'mcp_status' } }, nested('runtime'), nested('notify_user'),
      { name: 'codemode', args: { code: 'return await api("mcp__docs");' } }];
    const { subagentId, status } = await ask({ name: 'spawn_subagent', args: { task: 'inspect tools', returnToParent: false, ...options } }, bearer);
    assert.equal(status, 'started');
    const deadline = Date.now() + 10000;
    for (;;) {
      const state = run.automation!.subagents.get('owner', subagentId);
      assert('subagentId' in state);
      if (state.status !== 'running') {
        assert.equal(state.status, 'completed');
        break;
      }
      assert(Date.now() < deadline);
      await delay(5);
    }
    assert.equal(children.length, 2);
    assert(!children[0]!.tools.some(t => ['runtime', 'notify_user', 'report_outcome', 'subagent_verify'].includes(t.function.name)));
    assert.doesNotMatch(JSON.stringify(children), /site-token-test-credential|service-credential-test-only/);
    assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
    assert.equal(upstream.wrongToken, 0);
    const first = JSON.stringify(children[0]);
    const results = children[1]!.messages.filter(m => m.role === 'tool').map(plain);
    const catalog = results.at(-1)!;
    assert(!catalog.includes(hidden));
    assert(!received.includes('private'));
    return { first, results, catalog, received: [...received].sort() };
  };
  return { dispatch, ask, run, resources, publish, upstream, reviews, privateInputs, received,
    rotate: async () => { token += '-rotated'; await bind(); } };
}

test('only trusted native children can use current external tools, intersecting role and task restrictions', async t => {
  const f = await fixture(t);
  const full = await f.dispatch();
  assert(full.first.includes('mcp__docs'));
  assert(full.catalog.includes(read) && full.catalog.includes(write), full.catalog);
  assert.deepEqual(full.received, ['read', 'write']);
  assert.match(full.results[0]!, /upstream-read/);
  assert.match(full.results[1]!, /upstream-write/);
  assert.match(full.results[3]!, /not found/); // Same codemode-only exposure as the parent.
  assert.match(full.results[4]!, /not found/);
  assert.match(full.results[5]!, /not found/);
  assert.match(full.results[6]!, /does not exist/);
  assert.match(full.results[7]!, /does not exist/);
  const before = f.upstream.listed;
  const bearer = await f.dispatch({}, true);
  assert(!bearer.first.includes('mcp__docs'));
  assert(!bearer.catalog.includes(read) && !bearer.catalog.includes(write));
  assert.deepEqual(bearer.received, []);
  assert.equal(f.upstream.listed, before);
  await f.resources.submit('agents/reviewer.json', { 'agents/reviewer.json': JSON.stringify({
    description: 'Read only', instructions: 'Inspect the account.', allowedTools: [read],
  }) }, AbortSignal.timeout(2000));
  const role = await f.dispatch({ agent: 'reviewer', allowedTools: ['mcp__docs__*'] });
  assert.deepEqual(role.received, ['read']);
  assert(role.catalog.includes(read) && !role.catalog.includes(write));
  const limited = await f.dispatch({ allowedTools: [write] });
  assert.deepEqual(limited.received, ['write']);
  assert(!limited.catalog.includes(read) && limited.catalog.includes(write));
  assert.deepEqual((await f.dispatch({ agent: 'reviewer', allowedTools: [write] })).received, []);
  assert.deepEqual((await f.dispatch({ allowedTools: [] })).received, []);
});

test('active children follow changed definitions but lose revoked bindings and removed Runtime tools', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.dispatch({}, false, f.rotate)).received, []);
  assert.deepEqual((await f.dispatch()).received, ['read', 'write']);
  f.upstream.changed = true;
  assert.deepEqual((await f.dispatch()).received, ['read', 'write']);
  f.upstream.changed = false;
  const stale = await f.dispatch({}, false, async () => {
    f.upstream.names = ['write', 'private'];
    const status = await f.ask({ name: 'runtime', args: { action: 'mcp_discover', server: 'docs' } });
    assert.deepEqual(status.missing, ['read']);
    f.upstream.names = ['read', 'write', 'private'];
    const restored = await f.ask({ name: 'runtime', args: { action: 'mcp_discover', server: 'docs' } });
    assert.deepEqual(restored.callable, ['write']); // A scan cannot restore access during the same turn.
  });
  assert.deepEqual(stale.received, ['write']);
  // The replacement version authorizes a previously hidden tool. An old
  // execution cannot acquire that capability or retain its old one.
  assert.deepEqual((await f.dispatch({}, false, async () => { await f.publish(['read', 'private']); })).received, []);
  await f.publish(['read']);
  assert.deepEqual((await f.dispatch()).received, ['read']);
});

test('server-level trust grants a child only the names available to the parent at dispatch', async t => {
  const f = await fixture(t);
  f.upstream.names = ['read', 'write'];
  await f.publish();
  const status = await f.ask({ name: 'runtime', args: { action: 'mcp_status', server: 'docs' } });
  assert.equal(status.configured, 'all');
  assert.deepEqual(status.callable, ['read', 'write']);
  f.upstream.names.push('private');
  assert.deepEqual((await f.dispatch({ allowedTools: ['mcp__docs__*'] })).received, ['read', 'write']);
  assert.deepEqual((await f.dispatch({ allowedTools: [write] })).received, ['write']);
});

test('a saved grant cannot switch accounts or gain newly published tools when the child restarts', async t => {
  const f = await fixture(t);
  const initial = f.resources.mcpGrant([read, write]);
  assert(initial.version);
  assert.doesNotMatch(JSON.stringify(initial), /docs.invalid|site-token/);
  // Replay the saved grant at the dispatch boundary of a fresh Pi execution.
  const replay = async (grant: typeof initial) => {
    const saved = t.mock.method(f.resources, 'mcpGrant', () => grant);
    try {
      const stale = await f.dispatch();
      assert.equal(saved.mock.callCount(), 1);
      assert(!stale.first.includes('mcp__docs'));
      assert.deepEqual(stale.received, []);
    } finally { saved.mock.restore(); }
  };
  await f.rotate();
  await replay(initial);
  const rotated = f.resources.mcpGrant([read, write]);
  assert.notEqual(rotated.version, initial.version);
  await f.publish(['read', 'private']);
  await replay(rotated);
});

test('verification and trigger contexts cannot acquire a foreground child grant', async t => {
  const f = await fixture(t);
  await f.dispatch({ returnToParent: true });
  const deadline = Date.now() + 10000;
  while (f.reviews.length < 2) {
    assert(Date.now() < deadline);
    await delay(5);
  }
  assert.doesNotMatch(f.reviews.join(''), /ownerMcp|site-token-test-credential/);
  const before = f.upstream.listed;
  await f.run.runSubagent!({ principalId: 'owner', task: 'test scheduled access', source: 'schedule', isTrigger: true,
    trigger: { source: 'schedule', kind: 'fixture', quietHours: false } }, AbortSignal.timeout(10000));
  assert.equal(f.privateInputs.length, 4);
  for (const body of [f.privateInputs[0]!, f.privateInputs[2]!]) {
    assert(!JSON.stringify(body).includes('mcp__docs'));
    assert(!body.tools.some(tool => tool.function.name === 'runtime'));
  }
  assert.deepEqual(f.received.sort(), ['read', 'write']);
  assert.equal(f.upstream.listed, before);
});

test('a revised sleeping child reopens its granted catalog and acts after consuming the parent correction', async t => {
  const f = await fixture(t);
  await f.dispatch({ allowedTools: [read] });
  const { subagents, workers, work } = f.run.automation!;
  const model = subagents.list('owner').items[0]!.model;
  const link = work.link('owner', 'request', 'verify a report');
  const id = 'pending-child';
  const assignment = { ...link, episodeId: 'ep', sessionId: 'web-console', requestId: 'request',
    request: 'verify a report', task: 'check docs', ownerMcp: f.resources.mcpGrant([read]) };
  subagents.start('owner', id, assignment, model, 'silent');
  workers.remember('owner', 'dev', 'job', { ...assignment, mandate: 'check', supervisorId: id });
  subagents.finish('owner', id, 'completed', 'waiting', null, false, {
    checkpoint: { task: assignment.task, allowedTools: [read], summary: 'waiting' },
  });
  work.change('owner', link.workId, 'revise', 'also check the docs');
  f.received.length = 0;
  const change = await f.ask({ name: 'subagent_steer', args: { id, text: 'also check the docs' } });
  assert.equal(change.status, 'queued');
  const deadline = Date.now() + 10_000;
  for (;;) {
    const child = subagents.list('owner').items[0]!;
    if (child.revision === 1 && child.status === 'waiting_worker') break;
    assert(Date.now() < deadline);
    await delay(5);
  }
  assert.deepEqual(f.received, ['read']);
  assert.ok(subagents.events('owner', id).events?.some(e => e.type === 'steer_consumed' && e.steerId === change.steerId));
  assert.equal(f.upstream.wrongToken, 0);
});
