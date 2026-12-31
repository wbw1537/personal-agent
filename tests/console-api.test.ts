import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { bearerMatches, ConsoleSessionStore, hash, parseAllowedOrigins } from '../src/console-auth.js';
import type { Runner } from '../src/contract.js';
import { agentServer } from '../src/http.js';
import { AutomationStore } from '../src/automation.js';
import { sseFrames } from '../web/src/sse.js';
import { MemoryManager } from '../src/memory.js';
import { piRunner } from '../src/pi.js';
import { consoleEpisodeReader, timeoutEntry } from '../src/console-episodes.js';
import { ConsolePush } from '../src/console-push.js';
import { generateRequestDetails, generateVAPIDKeys } from 'web-push';
import { isBrowserCommand, toolSummary } from '../src/tool-summary.js';
import { AgentTurnError } from '../src/turn.js';
import { createSandboxServer } from '../sandbox/agent-sandbox/server.mjs';

const token = 'homeview-console-test-token';
const bearer = { Authorization: 'Bearer ' + token };
const jsonHeaders = { 'Content-Type': 'application/json' };
const principal = 'console-owner';
const basic = { version: 1, sessionId: 'desk', request: 'chat', text: 'Hello', inputMode: 'text', replyModes: ['text'] };

async function listen(t: TestContext, server: Server) {
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-console-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type ModelRequest = {
  model: string; reasoning_effort?: string;
  messages: { role: string; content: string | { text: string }[] }[];
  tools?: { function: { name: string } }[];
};
type ToolCall = { name: string; arguments: object };

async function modelFixture(t: TestContext, handle: (body: ModelRequest, res: ServerResponse) => void) {
  return (await listen(t, createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    handle(JSON.parse(Buffer.concat(chunks).toString('utf8')), res);
  }))) + '/v1';
}

function modelReply(res: ServerResponse, model: string, text?: string, tool?: ToolCall) {
  const frame = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'console-fixture', model, object: 'chat.completion.chunk', created: 0,
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(frame(tool ? { role: 'assistant', content: 'Checking before the tool.', tool_calls: [{ index: 0, id: 'console_call', type: 'function',
    function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }] } : { role: 'assistant', content: text }, null));
  res.end(frame({}, tool ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
}

const postTurn = (base: string, body: object, headers: Record<string, string> = bearer) => fetch(base + '/v1/turn', {
  method: 'POST', headers: { ...headers, ...jsonHeaders }, body: JSON.stringify({ ...basic, ...body }),
});

function sseEvents(stream: string, name: string) {
  return stream.split('\n\n').filter(frame => frame.startsWith('event: ' + name + '\n'))
    .map(frame => JSON.parse(frame.split('\ndata: ')[1]!));
}

test('console bootstrap publishes the physical catalog and explicit model and thinking choices survive tool continuations', async t => {
  const requested: [string, string | undefined][] = [];
  const main = await modelFixture(t, (body, res) => {
    requested.push([body.model, body.reasoning_effort]);
    modelReply(res, body.model, 'Main reply');
  });
  const remote = await modelFixture(t, (body, res) => {
    requested.push([body.model, body.reasoning_effort]);
    const tool = body.messages.at(-1)?.role === 'user' && body.model === 'Hydrogen-4'
      ? { name: 'update_state', arguments: { action: 'update_working', content: 'Keep the fixture private.' } } : undefined;
    modelReply(res, body.model, 'Remote reply', tool);
  });
  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      contextWindow: 65_536,
      catalog: [
        { provider: 'primary', model: 'flash', label: 'Daily model', maxTokens: 4_000 },
        { provider: 'remote', model: 'Hydrogen-4', label: 'Hydrogen', baseUrl: remote,
          apiKeyEnv: 'REMOTE_KEY', apiKeyFile: 'remote-key-file', thinkingLevels: ['high', 'medium', 'off'] },
        { provider: 'remote', model: 'plain', thinkingLevels: ['off'] },
      ],
      models: {
        fast_txt: { provider: 'primary', model: 'flash', baseUrl: main, apiKeyEnv: 'PRIMARY_KEY', thinkingLevel: 'high' },
        fast_voice: { provider: 'primary', model: 'flash', thinkingLevel: 'off' },
        heavy: { provider: 'remote', model: 'heavy-fixture', thinkingLevel: 'high' },
      },
      routes: { text: 'fast_txt', voice: 'fast_voice' },
    }),
    PRIMARY_KEY: 'primary-fixture-key', REMOTE_KEY: 'remote-fixture-key', HOMEVIEW_TIMEZONE: 'Asia/Shanghai',
    HOMEVIEW_DEFAULT_PRINCIPAL: principal,
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token));

  assert.equal((await fetch(base + '/v1/console/bootstrap')).status, 401);
  const bootstrap = await (await fetch(base + '/v1/console/bootstrap', { headers: bearer })).json();
  assert.equal(bootstrap.principalId, principal);
  assert.equal(bootstrap.timezone, 'Asia/Shanghai');
  assert.equal(bootstrap.lifecycle, 'episode');
  assert.equal(bootstrap.audioEnabled, false);
  assert.deepEqual(bootstrap.routes, { voice: 'fast_voice', text: 'fast_txt', trigger: 'fast_txt', subagent: 'fast_txt' });
  assert.deepEqual(bootstrap.presets.find((preset: { alias: string }) => preset.alias === 'fast_txt'),
    { alias: 'fast_txt', modelId: 'primary/flash', thinkingLevel: 'high' });
  assert.equal(bootstrap.models.length, 4);
  assert.deepEqual(bootstrap.models.find((model: { id: string }) => model.id === 'remote/Hydrogen-4'), {
    id: 'remote/Hydrogen-4', provider: 'remote', model: 'Hydrogen-4', label: 'Hydrogen', reasoning: true,
    thinkingLevels: ['off', 'medium', 'high'], contextWindow: 65_536, maxTokens: 16_384,
  });
  assert.deepEqual(bootstrap.models.find((model: { id: string }) => model.id === 'remote/plain').thinkingLevels, ['off']);
  assert.equal(bootstrap.models.find((model: { id: string }) => model.id === 'primary/flash').maxTokens, 4_000);
  const { a2ui: _a2ui, ...modelBootstrap } = bootstrap;
  assert.doesNotMatch(JSON.stringify(modelBootstrap), /apiKey|fixture-key|remote-key-file|baseUrl|https?:\/\//);

  for (const [body, error] of [
    [{ model: 'nonexistent' }, 'Unknown model'],
    [{ model: 'remote/nonexistent' }, 'Unknown model'],
    [{ model: 'remote/plain', thinkingLevel: 'high' }, 'Unsupported thinking level for model'],
    [{ model: 'remote/Hydrogen-4', thinkingLevel: 'low' }, 'Unsupported thinking level for model'],
    [{ thinkingLevel: 'xhigh' }, 'Unsupported thinking level for model'],
  ] as const) {
    const response = await postTurn(base, body, { ...bearer, Accept: 'text/event-stream' });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error });
  }
  assert.deepEqual(requested, []);
  for (const body of [
    {}, { inputMode: 'speech' }, { thinkingLevel: 'medium' }, { model: 'heavy' },
    { model: 'fast_voice', thinkingLevel: 'low' },
  ]) {
    const response = await postTurn(base, body);
    assert.equal(response.status, 200);
    await response.json();
  }
  const response = await postTurn(base, { model: 'remote/Hydrogen-4', thinkingLevel: 'medium' },
    { ...bearer, Accept: 'text/event-stream' });
  assert.equal(response.status, 200);
  const events = sseEvents(await response.text(), 'status');
  assert.deepEqual(events.find(event => event.phase === 'tool_start'),
    { phase: 'tool_start', tool: 'update_state', summary: 'update_working' });
  const end = events.find(event => event.phase === 'tool_end');
  assert.equal(end.isError, false);
  assert(Number.isInteger(end.durationMs) && end.durationMs >= 0);
  assert.deepEqual(requested, [
    ['flash', 'high'], ['flash', undefined], ['flash', 'medium'], ['heavy-fixture', 'high'],
    ['flash', 'low'], ['Hydrogen-4', 'medium'], ['Hydrogen-4', 'medium'],
  ]);
});

test('console auth issues, scopes and revokes cookies while bearer clients keep origin-free access', async t => {
  const principals: (string | undefined)[] = [];
  const run: Runner = async (turn) => {
    principals.push(turn.principalId);
    return { version: 1, text: 'ok' };
  };
  const origin = 'http://console.lan:4443';
  const server = agentServer(run, token, undefined, { defaultPrincipal: principal, allowedOrigins: origin + ', http://localhost:4443' });
  const base = await listen(t, server);
  assert.equal(server.requestTimeout, 30_000);
  const auth = (init?: RequestInit) => fetch(base + '/v1/console/auth', init);
  const unauthenticated = await auth();
  assert.equal(unauthenticated.status, 200);
  assert.equal(unauthenticated.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await unauthenticated.json(), { authenticated: false });
  for (const invalid of [token.slice(1), token.slice(0, -1) + 'z', '']) {
    const response = await auth({ method: 'POST', headers: jsonHeaders, body: JSON.stringify({ token: invalid }) });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('set-cookie'), null);
  }

  const login = await auth({ method: 'POST', headers: { ...jsonHeaders, Origin: origin }, body: JSON.stringify({ token }) });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie')!;
  assert.match(setCookie, /^pa_session=[\w-]{43}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=86400$/);
  const Cookie = setCookie.split(';')[0]!;
  const status = await login.json();
  assert.equal(status.authenticated, true);
  assert.equal(status.principalId, principal);
  assert(Date.parse(status.expiresAt) > Date.now());
  const probe = await auth({ headers: { Cookie } });
  assert.equal((await probe.json()).authenticated, true);
  assert.equal((await auth({ headers: { Cookie, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await postTurn(base, {}, { Cookie })).status, 403);
  assert.equal((await postTurn(base, {}, { Cookie, Origin: origin + '/' })).status, 403);
  assert.equal((await postTurn(base, {}, { Cookie, Origin: origin + '.evil.test' })).status, 403);
  assert.equal((await postTurn(base, {}, { Cookie, Origin: origin, 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await postTurn(base, { principalId: 'someone-else' }, { Cookie, Origin: origin })).status, 403);
  assert.equal((await postTurn(base, {}, { Cookie, Origin: origin })).status, 200);
  assert.equal((await postTurn(base, { principalId: 'bearer-client' })).status, 200);
  assert.deepEqual(principals, [principal, 'bearer-client']);
  const outbox = await fetch(base + '/v1/events/stream', { headers: { Cookie } });
  assert.equal(outbox.status, 200);
  assert.match(outbox.headers.get('content-type')!, /text\/event-stream/);
  await outbox.body!.cancel();
  assert.equal((await fetch(base + '/v1/audio/transcriptions', { method: 'POST', headers: { Cookie, Origin: origin } })).status, 503);
  assert.equal((await fetch(base + '/internal/v1/triggers', { method: 'POST', headers: { Origin: origin } })).status, 403);

  assert.equal((await auth({ method: 'DELETE', headers: { Cookie } })).status, 403);
  const logout = await auth({ method: 'DELETE', headers: { Cookie, Origin: origin } });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie')!, /^pa_session=; .*Max-Age=0$/);
  assert.deepEqual(await logout.json(), { authenticated: false });
  assert.deepEqual(await (await auth({ headers: { Cookie } })).json(), { authenticated: false });
  assert.equal((await postTurn(base, {}, { Cookie, Origin: origin })).status, 401);

  const forwarded = await auth({ method: 'POST', headers: { ...bearer, 'X-Forwarded-Proto': 'https' } });
  assert.match(forwarded.headers.get('set-cookie')!, /^__Host-pa_session=[\w-]{43}; HttpOnly; Secure;/);
  const secureBase = await listen(t, agentServer(run, token, undefined, { allowedOrigins: 'https://console.lan:4443' }));
  const httpsLogin = await fetch(secureBase + '/v1/console/auth', { method: 'POST', headers: bearer });
  assert.match(httpsLogin.headers.get('set-cookie')!, /^__Host-pa_session=[\w-]{43}; HttpOnly; Secure;/);
  assert.throws(() => parseAllowedOrigins('https://console.lan/a'), /Invalid HOMEVIEW_ALLOWED_ORIGINS/);
});

test('console session capacity, idle timeout and absolute expiry use a bounded sliding session window', () => {
  let now = 0;
  const hour = 3600_000;
  const sessions = new ConsoleSessionStore(principal, () => now);
  const first = sessions.issue().id;
  const second = sessions.issue().id;
  for (let i = 0; i < 14; i++) sessions.issue();
  assert(sessions.authenticate(first));
  sessions.issue();
  assert.equal(sessions.authenticate(second), undefined);
  now = 11 * hour;
  assert(sessions.authenticate(first));
  now = 22 * hour;
  assert(sessions.authenticate(first));
  now = 24 * hour;
  assert.equal(sessions.authenticate(first), undefined);
  const idle = sessions.issue().id;
  now += 12 * hour;
  assert.equal(sessions.authenticate(idle), undefined);
  const expected = hash('Bearer ' + token);
  assert(bearerMatches('Bearer ' + token, expected));
  assert(!bearerMatches('Bearer ' + token.slice(1), expected));
  assert(!bearerMatches('Bearer ' + token.slice(0, -1) + 'z', expected));
});

test('tool summaries show only useful arguments and redact credential-bearing values', () => {
  assert.equal(toolSummary('codemode', { code: [
    '// tools.comment_only()',
    'const unused = "tools.string_only()";',
    'await tools.mcp__knowledge__knowledge_overview({});',
    'await tools["worker_sessions"]({});',
    'await tools.worker_task({});',
    'await query_backup_status();',
  ].join('\n') }), 'knowledge_overview, worker_sessions, worker_task, query_backup_status');
  assert.equal(toolSummary('bash', { command: 'ls -l ./docs' }), 'ls -l ./docs');
  assert.equal(toolSummary('bash', { command: 'curl -u user:private-value gateway.lan' }), '[redacted]');
  assert.equal(toolSummary('web_search', { query: 'Bearer confidential' }), '[redacted]');
  assert.equal(toolSummary('web_search', { query: '长'.repeat(300) })?.length, 160);
  assert.equal(toolSummary('history_search', { episode_id: 'older-episode' }), 'older-episode');
  assert.equal(toolSummary('spawn_subagent', { model: 'heavy', task: 'Summarize the garden notes' }),
    'heavy · Summarize the garden notes');
  assert.equal(toolSummary('mcp__ha__HassTurnOn', { target: { entity_id: ['light.desk', 'light.hall'] }, ignored: token }),
    'light.desk, light.hall');
  assert.equal(toolSummary('render_a2ui', { messages: [{ version: '1.0', updateDataModel: {
    surfaceId: 'homeview', path: '/private/field', value: 'sensitive input',
  } }] }), 'updateDataModel homeview');
});

test('Console replays owner notifications and learns about completed QQ turns independently of its outbox cursor', async t => {
  const model = await modelFixture(t, (body, res) => modelReply(res, body.model, '客厅空调已关闭。'));
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'fixture-test-key',
    HOMEVIEW_PI_SESSION_DIR: await tempDir(t), HOMEVIEW_DEFAULT_PRINCIPAL: principal,
  });
  const base = await listen(t, agentServer(run, token, undefined, { defaultPrincipal: principal }));
  const login = await fetch(base + '/v1/console/auth', { method: 'POST', headers: bearer });
  const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0]! };
  const history = async () => (await fetch(base + '/v1/console/episodes', { headers })).json();
  const connect = async (after = 0) => {
    const response = await fetch(base + '/v1/events/stream?after=0&history=1', {
      headers: { ...headers, ...(after && { 'Last-Event-ID': String(after) }) }, signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200);
    return sseFrames(response.body!);
  };
  const notify = (owner: string, text: string) => run.automation!.notify(owner,
    { text, urgency: 'normal', channels: ['astrbot'] }, AbortSignal.timeout(5000));
  await notify('another', 'private');
  const old = await notify(principal, '库存提醒');
  const initial = await history();
  assert.ok(initial.historyVersion);
  const stream = await connect();
  assert.deepEqual((await stream.next()).value, { event: 'history', data: initial.historyVersion });
  const replay = (await stream.next()).value!;
  assert.equal(replay.event, 'proactive');
  assert.equal(JSON.parse(replay.data).id, old.id);
  const qq = { sessionId: 'astrbot-qq', originSurfaceId: 'astrbot-qq-official', text: '关闭空调' };
  assert.equal((await postTurn(base, { ...qq, principalId: 'another' })).status, 200);
  assert.equal((await history()).historyVersion, initial.historyVersion);
  const reply = await postTurn(base, { ...qq, principalId: principal }, { ...bearer, Accept: 'text/event-stream' });
  assert.equal(sseEvents(await reply.text(), 'done')[0].text, '客厅空调已关闭。');
  const updated = await history();
  assert.notEqual(updated.historyVersion, initial.historyVersion);
  assert.deepEqual((await stream.next()).value, { event: 'history', data: updated.historyVersion });
  assert.deepEqual(updated.episodes[0].turns.map((turn: { text: string }) => turn.text), [qq.text, '客厅空调已关闭。']);
  await stream.return();
  const missed = await notify(principal, '监测已恢复');
  const resumed = await connect(old.seq);
  assert.deepEqual((await resumed.next()).value, { event: 'history', data: updated.historyVersion });
  assert.equal(JSON.parse((await resumed.next()).value!.data).id, missed.id);
  await resumed.return();
});

test('a Worker decision refreshes the current conversation once and keeps phone delivery independent', { timeout: 15000 }, async t => {
  const question = '请确认 **目标目录**。';
  const tokenForWorker = 'console-worker-test-trigger-token';
  const model = await modelFixture(t, (body, res) => {
    if (body.messages.at(-1)?.role === 'tool') return modelReply(res, body.model, 'private review');
    if (JSON.stringify(body.messages.at(-1)).includes('kind: worker_return')) {
      return modelReply(res, body.model, undefined,
        { name: 'report_outcome', arguments: { reason: 'decision_required', title: '目录', text: question } });
    }
    modelReply(res, body.model, '已开始检查。');
  });
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'fixture-test-key',
    HOMEVIEW_PI_SESSION_DIR: await tempDir(t), HOMEVIEW_DEFAULT_PRINCIPAL: principal,
  });
  const base = await listen(t, agentServer(run, token, undefined, { triggerToken: tokenForWorker }));
  const login = await fetch(base + '/v1/console/auth', { method: 'POST', headers: bearer });
  const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0]! };
  const history = async () => (await fetch(base + '/v1/console/episodes', { headers })).json();
  const connect = async (query: string) => {
    const response = await fetch(base + '/v1/events/stream?after=0&' + query, { headers, signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    return sseFrames(response.body!);
  };
  assert.equal((await postTurn(base, { principalId: principal, text: '开始检查' })).status, 200);
  const before = await history();
  const stream = await connect('history=1');
  assert.deepEqual((await stream.next()).value, { event: 'history', data: before.historyVersion });
  const store = run.automation!;
  store.workers.remember(principal, 'dev', 'job', {
    episodeId: 'earlier-episode', request: 'original request', mandate: 'private mandate',
  });
  const callback = await fetch(base + '/internal/v1/worker-events', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokenForWorker, ...jsonHeaders },
    body: JSON.stringify({ source: 'codex', kind: 'ticket.completed', principal,
      payload: { env: 'dev', taskId: 'job', finalText: 'private evidence' } }),
  });
  assert.equal((await callback.json()).decision, 'queued_main');
  const event = (await stream.next()).value!;
  assert.equal(event.event, 'history');
  assert.notEqual(event.data, before.historyVersion);
  const page = await history();
  assert.equal(page.historyVersion, event.data);
  assert.equal(page.episodes[0].episode_id, before.episodes[0].episode_id);
  const sent = store.nextOutboxEvent(principal, 0)!;
  assert.deepEqual(page.episodes[0].turns, [...before.episodes[0].turns,
    { role: 'assistant', id: sent.id, text: question, timestamp: Date.parse(sent.createdAt) }]);
  assert.doesNotMatch(JSON.stringify(page), /private|report_outcome|worker_return/);
  for (const channel of ['astrbot', 'android']) {
    const phones = await connect('channel=' + channel);
    const push = (await phones.next()).value!;
    assert.equal(push.event, 'proactive');
    assert.equal(JSON.parse(push.data).text, question);
    assert.equal(JSON.parse(push.data).id, sent.id);
    await phones.return();
  }
  // Neither live delivery nor a reconnect should duplicate the question as an alert.
  const alert = await store.notify(principal, { text: '监测已恢复', urgency: 'normal', dedupeKey: 'decision:external' }, store.signal);
  assert.equal(JSON.parse((await stream.next()).value!.data).id, alert.id);
  await stream.return();
  const resumed = await connect('history=1');
  assert.deepEqual((await resumed.next()).value, event);
  assert.equal(JSON.parse((await resumed.next()).value!.data).id, alert.id);
  assert.deepEqual((await history()).episodes[0].turns, page.episodes[0].turns);
  await resumed.return();
  assert.equal((await postTurn(base, { principalId: principal, text: '用第二个目录' })).status, 200);
  const later = (await history()).episodes[0].turns;
  assert.deepEqual(later.map((turn: { text: string }) => turn.text),
    ['开始检查', '已开始检查。', question, '用第二个目录', '已开始检查。']);
});

test('Android has its own cursor and receives only its own successful Console reply signal', { timeout: 10000 }, async t => {
  const automation = new AutomationStore();
  t.after(() => automation.close());
  const Origin = 'https://private-console.example';
  const run: Runner = async turn => {
    if (turn.text === 'fail') throw Error('failed');
    return { version: 1, text: 'private answer', ...(turn.text === 'cancel' && { superseded: true }) };
  };
  const base = await listen(t, agentServer(run, token, undefined, {
    automation, allowedOrigins: Origin, defaultPrincipal: principal,
  }));
  const auth = base + '/v1/console/auth';
  const login = async () => (await fetch(auth, { method: 'POST', headers: bearer }))
    .headers.get('set-cookie')!.split(';')[0]!;
  const Cookie = await login();
  const other = await login();
  const url = base + '/v1/events/stream?channel=android&replies=1';
  const connect = (cookie: string, after?: number) => fetch(url, {
    headers: { Cookie: cookie, Origin, ...after !== undefined && { 'Last-Event-ID': String(after) } },
    signal: AbortSignal.timeout(6000),
  });
  const notify = (text: string, channels?: ('astrbot' | 'surface' | 'android')[]) =>
    automation.notify(principal, { urgency: 'normal', text, channels }, automation.signal);
  const old = await notify('old alert');
  const response = await connect(Cookie);
  assert.equal(response.headers.get('x-pa-latest-seq'), String(old.seq));
  const stream = sseFrames(response.body!);
  const send = async (id: string, text: string, cookie = Cookie) =>
    postTurn(base, { sessionId: 'web-console', text }, { Cookie: cookie, Origin, 'x-console-request-id': id.repeat(32) });
  await send('1', 'other device', other);
  await send('2', 'fail');
  await send('3', 'cancel');
  await notify('screen only', ['surface']);
  await notify('QQ only', ['astrbot']);
  const live = await notify('arrived');
  const frame = (await stream.next()).value!;
  assert.equal(frame.event, 'proactive');
  assert.equal(JSON.parse(frame.data).id, live.id);
  await send('4', 'show result');
  const reply = (await stream.next()).value!;
  assert.equal(reply.event, 'reply');
  const signal = JSON.parse(reply.data);
  assert.deepEqual(Object.keys(signal).sort(), ['at', 'id']);
  assert.equal(signal.id, '4'.repeat(32));
  assert.equal(automation.latestOutboxSeq(principal), live.seq);
  await stream.return();
  const missed = await notify('mobile only', ['android']);
  const recovered = sseFrames((await connect(Cookie, live.seq)).body!);
  assert.deepEqual((await recovered.next()).value, reply);
  assert.equal(JSON.parse((await recovered.next()).value!.data).id, missed.id);
  await fetch(auth, { method: 'DELETE', headers: { Cookie, Origin } });
  await notify('after logout');
  assert.equal((await recovered.next()).done, true);
  assert.equal((await connect(Cookie)).status, 401);
});

test('console episodes read the saved branch and fallback transcripts without initializing Pi or MCP', async t => {
  const dir = await tempDir(t);
  let mcpRequests = 0;
  let toolCalls = 0;
  const mcp = new McpServer({ name: 'knowledge', version: '1.0.0' });
  mcp.registerTool('knowledge_overview', {}, () => {
    toolCalls++;
    return { content: [{ type: 'text', text: 'private tool payload' }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true });
  await mcp.connect(transport);
  t.after(() => mcp.close());
  const mcpBase = await listen(t, createServer((req, res) => {
    mcpRequests++;
    void transport.handleRequest(req, res);
  }));
  let modelRequests = 0;
  const model = await modelFixture(t, (body, res) => {
    modelRequests++;
    assert.match(JSON.stringify(body.messages), /diagram_guidance: .*fenced svg/);
    const call = body.messages.at(-1)?.role === 'user'
      ? { name: 'codemode', arguments: { code: '/* fixture secret comment */ return await tools.mcp__knowledge__knowledge_overview({});' } }
      : undefined;
    modelReply(res, body.model, 'Knowledge checked.', call);
  });
  const env = {
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'fixture-test-key',
    HOMEVIEW_PI_SESSION_DIR: dir, HOMEVIEW_DEFAULT_PRINCIPAL: principal,
    HOMEVIEW_MCP_KNOWLEDGE_URL: mcpBase + '/mcp', HOMEVIEW_MCP_KNOWLEDGE_TOKEN: 'fixture-knowledge-token',
  };
  const first = await piRunner(env);
  t.after(() => first.close?.());
  const firstBase = await listen(t, agentServer(first, token, undefined, { defaultPrincipal: principal }));
  const turn = await postTurn(firstBase, { sessionId: 'web-console', text: 'Check knowledge', model: 'homeview-compatible/console-fixture', thinkingLevel: 'off' },
    { ...bearer, Accept: 'text/event-stream' });
  const stream = await turn.text();
  assert.equal(sseEvents(stream, 'done')[0].text, 'Knowledge checked.');
  const [meta] = sseEvents(stream, 'meta');
  assert.deepEqual(meta.diagrams, ['svg', 'mermaid']);
  assert.ok(meta.startedAt > 0);
  const statuses = sseEvents(stream, 'status');
  const started = statuses.find(event => event.phase === 'tool_start' && event.tool === 'codemode');
  const ended = statuses.find(event => event.phase === 'tool_end' && event.tool === 'codemode');
  assert.equal(started.summary, 'knowledge_overview');
  assert.equal(ended.isError, false);
  assert(ended.durationMs >= 0);
  assert.equal(toolCalls, 1);
  const active = await (await fetch(firstBase + '/v1/console/episodes', { headers: bearer })).json();
  assert.equal(active.episodes[0].turns[1].text, 'Knowledge checked.');
  const id = active.episodes[0].episode_id as string;
  await first.close?.();

  const memory = await MemoryManager.open(env);
  const store = memory.store(principal);
  const file = store.episode(id)!.jsonl_path!;
  const original = await readFile(file, 'utf8');
  assert.match(original, /episode_bootstrap|homeview_state/);
  assert.match(original, /"role":"toolResult"/);
  assert.match(original, /"type":"toolCall"/);
  for (const older of ['old-a', 'old-b', 'old-c', 'old-d']) {
    store.ensureEpisode(older, 100);
    store.recordTranscript({ episode_id: older, entry_id: older + '-message', timestamp: 101, role: 'user', text: older });
    store.finishEpisode(older, older + ' summary', 102);
  }
  store.ensureEpisode('legacy-memory-test');
  memory.store('other').ensureEpisode('other-episode');
  memory.close();

  const restarted = await piRunner(env);
  t.after(() => restarted.close?.());
  const base = await listen(t, agentServer(restarted, token, undefined, { defaultPrincipal: principal }));
  const get = async (query = '') => {
    const response = await fetch(base + '/v1/console/episodes' + query, { headers: bearer });
    assert.equal(response.status, 200);
    return response.json();
  };
  const before = { mcpRequests, modelRequests, file: await stat(file), entries: await readdir(join(dir, 'episodes', principal)) };
  const page = await get('?limit=2&principal=other');
  assert.deepEqual(page.episodes.map((ep: { episode_id: string }) => ep.episode_id), [id, 'old-d']);
  assert.equal(page.nextBefore, 'old-d');
  assert.equal(page.hasMore, true);
  assert.equal(page.episodes[0].status, 'open');
  assert.equal(page.episodes[0].closed_at, null);
  assert.equal(page.episodes[0].turn_count, 1);
  const [user, assistant] = page.episodes[0].turns;
  assert.deepEqual({ role: user.role, text: user.text, model: user.model, source: user.source, thinkingLevel: user.thinkingLevel },
    { role: 'user', text: 'Check knowledge', model: 'homeview-compatible/console-fixture', source: 'homeview:web-console', thinkingLevel: 'off' });
  assert.deepEqual(assistant.diagrams, ['svg', 'mermaid']);
  assert.equal(assistant.text, 'Knowledge checked.');
  assert.deepEqual(assistant.toolCalls, [{ id: 'console_call', name: 'codemode', summary: started.summary,
    isError: false, durationMs: ended.durationMs }]);
  assert.doesNotMatch(JSON.stringify(page), /<turn_meta>|episode_bootstrap|homeview_state|homeview_inbox|private tool payload|fixture secret|jsonl_path/);
  const older = await get('?limit=10&before=' + page.nextBefore);
  assert.deepEqual(older.episodes.map((ep: { episode_id: string }) => ep.episode_id), ['old-c', 'old-b', 'old-a']);
  assert.equal(older.hasMore, false);
  assert.equal(older.nextBefore, undefined);
  assert.equal(older.episodes[0].started_at, 100);
  assert.equal(older.episodes[0].closed_at, 102);
  assert.equal(older.episodes[0].summary, 'old-c summary');
  assert.equal(older.episodes[0].turns[0].text, 'old-c');
  assert.equal((await get()).episodes.length, 4);
  assert.deepEqual(await get('?before=other-episode'), { episodes: [], hasMore: false });
  for (const query of ['?limit=0', '?limit=11', '?before=..']) {
    assert.equal((await fetch(base + '/v1/console/episodes' + query, { headers: bearer })).status, 400);
  }
  assert.equal(mcpRequests, before.mcpRequests);
  assert.equal(modelRequests, before.modelRequests);
  assert.deepEqual(await readdir(join(dir, 'episodes', principal)), before.entries);
  assert.equal((await stat(file)).mtimeMs, before.file.mtimeMs);
  assert.equal(await readFile(file, 'utf8'), original);
});

function rawStatus(base: string, path: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const req = request(base, { path }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
}

test('console static serves secured navigation and immutable assets while blocking traversal and API fallback', async t => {
  const dir = await tempDir(t);
  const root = join(dir, 'web');
  await mkdir(join(root, 'assets'), { recursive: true });
  const index = '<!doctype html><title>Console</title>';
  await writeFile(join(root, 'index.html'), index);
  await writeFile(join(root, 'assets', 'app.mjs'), 'export {};');
  await writeFile(join(root, '.private'), 'hidden');
  await writeFile(join(dir, 'outside.txt'), 'outside the static root');
  await symlink(join(dir, 'outside.txt'), join(root, 'outside.html'));
  await symlink(join(root, '.private'), join(root, 'hidden.html'));
  const runner: Runner = async () => ({ version: 1, text: '' });
  const base = await listen(t, agentServer(runner, token, undefined, { consoleDir: root }));
  const response = await fetch(base + '/');
  assert.equal(response.status, 200);
  assert.equal(await response.text(), index);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('content-security-policy'),
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; "
    + "connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const head = await fetch(base + '/episodes/current', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(index.length));
  assert.equal(await head.text(), '');
  const asset = await fetch(base + '/assets/app.mjs');
  assert.equal(await asset.text(), 'export {};');
  assert.match(asset.headers.get('content-type')!, /javascript/);
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  for (const path of ['/../outside.txt', '/%2e%2e%2foutside.txt', '/assets/../index.html', '/%2eprivate', '/outside.html',
    '/hidden.html', '/assets/missing.js', '/%76%31/unknown', '/internal/unknown']) {
    assert.equal(await rawStatus(base, path), 404, path);
  }
  const api = await fetch(base + '/v1/unknown');
  assert.equal(api.status, 404);
  assert.match(api.headers.get('content-type')!, /application\/json/);
  assert.deepEqual(await api.json(), { error: 'Unavailable' });
  assert.equal((await fetch(base + '/', { method: 'POST' })).status, 404);
  const missing = await listen(t, agentServer(runner, token, undefined, { consoleDir: join(root, 'missing') }));
  assert.equal((await fetch(missing + '/')).status, 404);
});

test('trusted-lan console auth admits same-origin LAN browsers without tokens while enforcing CSRF and principal bounds', async t => {
  const origin = 'https://console.lan:4443';
  const seen: string[] = [];
  const runner: Runner = Object.assign(async (turn: Parameters<Runner>[0]) => {
    seen.push(turn.principalId ?? '');
    return { version: 1 as const, text: 'ok' };
  }, {
    console: {
      defaultPrincipal: principal,
      bootstrap: {
        timezone: 'Asia/Shanghai', lifecycle: 'episode' as const, models: [], presets: [],
        routes: { voice: 'voice', text: 'text', trigger: 'text', subagent: 'text' },
        a2ui: { version: '1.0' as const, catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json' },
      },
      episodes: async () => ({ episodes: [], hasMore: false }),
    },
  });
  assert.throws(() => agentServer(runner, token, undefined, { consoleAuthMode: 'trusted-lan' }),
    /HOMEVIEW_ALLOWED_ORIGINS/);
  assert.throws(() => agentServer(runner, token, undefined, {
    allowedOrigins: origin, consoleAuthMode: 'invalid' as 'token',
  }), /Invalid HOMEVIEW_CONSOLE_AUTH_MODE/);

  const base = await listen(t, agentServer(runner, token, undefined, {
    defaultPrincipal: principal, allowedOrigins: origin, consoleAuthMode: 'trusted-lan',
  }));
  // Same-origin browser enters immediately without a token.
  const authRes = await fetch(base + '/v1/console/auth', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(authRes.status, 200);
  assert.deepEqual(await authRes.json(), { authenticated: true, principalId: principal, authMode: 'trusted-lan' });
  const cookie = authRes.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie?.startsWith('__Host-pa_session='));

  assert.equal((await fetch(base + '/v1/console/bootstrap', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.equal((await fetch(base + '/v1/console/bootstrap', { headers: { Cookie: cookie! } })).status, 200);
  assert.equal((await fetch(base + '/v1/console/episodes', { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);

  // Raw requests without browser same-origin proof remain 401; cross-site/disallowed origin remain 403.
  assert.equal((await fetch(base + '/v1/console/bootstrap')).status, 401);
  assert.equal((await fetch(base + '/v1/console/bootstrap', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(base + '/v1/console/auth', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await postTurn(base, { text: 'no origin' }, {})).status, 401);
  assert.equal((await postTurn(base, { text: 'evil' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await postTurn(base, { text: 'cross' }, { Origin: origin, 'Sec-Fetch-Site': 'cross-site' })).status, 403);

  // Same-origin browser POST /v1/turn succeeds pinned to defaultPrincipal; cross-principal is 403.
  assert.equal((await postTurn(base, { text: 'hi' }, { Origin: origin, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.equal((await postTurn(base, { text: 'other', principalId: 'someone-else' },
    { Origin: origin, 'Sec-Fetch-Site': 'same-origin' })).status, 403);
  assert.deepEqual(seen, [principal]);

  // Origin-free Bearer clients remain unaffected.
  assert.equal((await postTurn(base, { text: 'bearer', principalId: 'other-client' }, bearer)).status, 200);
  assert.deepEqual(seen, [principal, 'other-client']);
});

test('browser access requires Console cookie and origin and validates action before contacting its private socket', async t => {
  const origin = 'https://console.lan:4443';
  const base = await listen(t, agentServer(async () => ({ version: 1, text: '' }), token, undefined, {
    allowedOrigins: origin, consoleAuthMode: 'trusted-lan', browserSocket: join(await tempDir(t), 'offline.sock'),
  }));
  const auth = await fetch(base + '/v1/console/auth');
  const Cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const post = (headers: Record<string,string>, input: object = { action: 'preview', since: 0 }) =>
    fetch(base + '/v1/console/browser', { method: 'POST', headers: { ...jsonHeaders, ...headers }, body: JSON.stringify(input) });
  const headers = { Origin: origin, Cookie, 'Sec-Fetch-Site': 'same-origin' };
  assert.equal((await post({ ...headers, ...bearer })).status, 403);
  assert.equal((await post({ ...headers, Cookie: '' })).status, 403);
  assert.equal((await post({ ...headers, Origin: 'https://elsewhere.invalid' })).status, 403);
  assert.equal((await post({ ...headers, 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await post(headers, { action: 'view', url: 'https://example.org' })).status, 400);
  assert.equal((await post(headers, { action: 'click', target: 'page', x: 2, y: 0 })).status, 400);
  assert.equal((await post(headers)).status, 503);
});

test('only live browser commands qualify for a relay preview, even when the URL is redacted', () => {
  const args = { command: 'playwright-cli open https://private.example/' };
  assert.equal(toolSummary('bash', args), '[redacted]');
  assert.equal(isBrowserCommand('bash', args), true);
  assert.equal(isBrowserCommand('bash', { command: 'git status' }), false);
  assert.equal(isBrowserCommand('spawn_subagent', { task: 'Compare remote browsers' }), false);
  assert.equal(isBrowserCommand('web_search', { query: 'agent-browser' }), false);
});

test('Console disconnect leaves Pi running, writes history and notifies only the submitting device once',
  { timeout: 15_000 }, async t => {
    const dir = await tempDir(t);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const sent = Promise.withResolvers<void>();
    const notifications: unknown[] = [];
    const push = new ConsolePush(dir, async (subscription, payload, options) => {
      const details = generateRequestDetails(subscription, payload, options);
      assert.equal(details.headers['Content-Encoding'], 'aes128gcm');
      notifications.push(JSON.parse(String(payload)));
      sent.resolve();
      return { statusCode: 201, body: '', headers: {} };
    });
    const model = await modelFixture(t, (body, res) => {
      started.resolve();
      void release.promise.then(() => modelReply(res, body.model, 'Private final answer'));
    });
    t.after(() => release.resolve());
    const run = await piRunner({
      HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
      HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'fixture-test-key',
      HOMEVIEW_PI_SESSION_DIR: dir, HOMEVIEW_DEFAULT_PRINCIPAL: principal,
    });
    t.after(() => run.close?.());
    const Origin = 'https://console.lan';
    const base = await listen(t, agentServer(run, token, undefined, { allowedOrigins: Origin, push }));
    const auth = await fetch(base + '/v1/console/auth', { method: 'POST', headers: { ...bearer, Origin } });
    const Cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
    const headers = { Origin, Cookie, ...jsonHeaders };
    const subscribe = base + '/v1/console/push';
    const key = await (await fetch(subscribe, { headers })).json();
    assert.deepEqual(key, { publicKey: new ConsolePush(dir).publicKey() });
    const keys = { auth: Buffer.alloc(16).toString('base64url'), p256dh: generateVAPIDKeys().publicKey };
    for (const endpoint of ['https://127.0.0.1/fcm/send/unsafe', 'https://fcm.googleapis.com.evil.test/fcm/send/unsafe',
      'https://fcm.googleapis.com:444/fcm/send/unsafe', 'https://fcm.googleapis.com/other']) {
      assert.equal((await fetch(subscribe, { method: 'POST', headers, body: JSON.stringify({ endpoint, keys }) })).status, 400);
    }
    const subscription = JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/device', keys });
    assert.equal((await fetch(subscribe, { method: 'POST', headers, body: subscription })).status, 200);
    const id = 'a'.repeat(32);
    const receipt = base + '/v1/console/turns/' + id;
    const submit = () => postTurn(base, { sessionId: 'web-console', text: 'Private question' },
      { ...headers, Accept: 'text/event-stream', 'X-Console-Request-Id': id });
    const response = await submit();
    await started.promise;
    await response.body!.cancel();
    assert.equal((await submit()).status, 409);
    assert.equal((await fetch(receipt)).status, 401);
    assert.equal((await fetch(receipt, { headers: bearer })).status, 403);
    assert.deepEqual(await (await fetch(receipt, { headers })).json(), { type: 'pending' });
    const history = async () => (await fetch(base + '/v1/console/episodes', { headers })).json();
    const partial = await history();
    assert.deepEqual(partial.pending, [id]);
    assert.equal(partial.episodes[0].turns.at(-1).pending, true);
    release.resolve();
    await sent.promise;
    const result = await (await fetch(receipt, { headers })).json();
    assert.equal(result.type, 'done');
    assert.equal(result.text, 'Private final answer');
    const page = await history();
    assert.equal(page.pending, undefined);
    assert.deepEqual(page.episodes[0].turns.map((turn: { text: string }) => turn.text), ['Private question', 'Private final answer']);
    assert.equal((await submit()).status, 409);
    assert.deepEqual(notifications, [{ id }]);
  });

test('only the owner can recover abandoned submissions after restart, without executing them', async t => {
  const dir = await tempDir(t);
  const id = 'a'.repeat(32);
  const Origin = 'https://console.test';
  const headers = { Origin, 'X-Console-Request-Id': id };
  const initial = new AutomationStore(dir);
  assert.ok(initial.rememberInput(principal, id, '带图的问题', 1));
  assert.ok(initial.rememberInput('other', id, 'other private input', 0));
  assert.equal(initial.forgetInput(principal, id, false), false);
  assert.deepEqual(initial.interruptedInputs(principal), []);
  initial.close();

  const store = new AutomationStore(dir);
  let calls = 0;
  const run: Runner = async () => { calls++; return { version: 1, text: 'ok' }; };
  run.console = { defaultPrincipal: principal, bootstrap: {
    lifecycle: 'episode', timezone: 'Asia/Shanghai', models: [], presets: [],
    routes: { voice: 'a', text: 'a', trigger: 'a', subagent: 'a' },
  }, episodes: async () => ({ episodes: [], hasMore: false }) };
  const base = await listen(t, agentServer(run, token, undefined, {
    automation: store, allowedOrigins: Origin, consoleAuthMode: 'trusted-lan',
  }));
  const history = base + '/v1/console/episodes';
  const dismiss = base + '/v1/console/interrupted/' + id;
  const page = await (await fetch(history, { headers })).json();
  assert.equal(page.interrupted.length, 1);
  assert.equal(page.interrupted[0].text, '带图的问题');
  assert.equal(page.interrupted[0].attachments, 1);
  assert.equal(page.pending, undefined);
  assert.deepEqual(page.episodes, []);
  assert.equal((await (await fetch(history, { headers: bearer })).json()).interrupted, undefined);
  assert.equal((await (await fetch(history + '?before=earlier', { headers })).json()).interrupted, undefined);
  assert.equal((await postTurn(base, { sessionId: 'web-console' }, headers)).status, 409);
  assert.equal((await fetch(dismiss, { method: 'DELETE', headers: bearer })).status, 403);
  assert.equal((await fetch(dismiss, { method: 'DELETE', headers })).status, 200);
  assert.equal((await (await fetch(history, { headers })).json()).interrupted, undefined);
  assert.equal(store.interruptedInputs('other').length, 1);
  assert.equal(calls, 0);
  assert.equal((await postTurn(base, { sessionId: 'web-console' }, headers)).status, 200);
  assert.equal(calls, 1);
  const reopened = new AutomationStore(dir);
  assert.deepEqual(reopened.interruptedInputs(principal), []);
  reopened.close();
});

test('explicit Console stop cancels only the selected job and suppresses completion push', { timeout: 8000 }, async t => {
  let pushes = 0;
  const push = new ConsolePush(undefined, async () => {
    pushes++;
    return { statusCode: 201, headers: {}, body: '' };
  });
  const Origin = 'https://console.lan';
  const run: Runner = async (turn, signal) => {
    if (turn.text === 'superseded') return { version: 1, text: 'partial', superseded: true };
    if (turn.text === 'failure') throw new Error('no output');
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { version: 1, text: 'stopped' };
  };
  const base = await listen(t, agentServer(run, token, undefined, { allowedOrigins: Origin, push }));
  const auth = await fetch(base + '/v1/console/auth', { method: 'POST', headers: { ...bearer, Origin } });
  const Cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { Origin, Cookie, ...jsonHeaders };
  assert.equal((await fetch(base + '/v1/console/push', { method: 'POST', headers, body: JSON.stringify({
    endpoint: 'https://web.push.apple.com/device', keys: { auth: 'A'.repeat(22), p256dh: generateVAPIDKeys().publicKey },
  }) })).status, 200);
  const submit = (letter: string, text: string) => postTurn(base, { sessionId: 'web-console', text },
    { ...headers, Accept: 'text/event-stream', 'X-Console-Request-Id': letter.repeat(32) });
  const first = await submit('a', 'active');
  const second = await submit('b', 'queued');
  const receipt = (letter: string) => base + '/v1/console/turns/' + letter.repeat(32);
  assert.equal((await fetch(receipt('a'), { method: 'DELETE', headers: { Cookie } })).status, 403);
  for (const [letter, response] of [['b', second], ['a', first]] as const) {
    assert.deepEqual(await (await fetch(receipt('a'), { headers })).json(), { type: 'pending' });
    assert.equal((await fetch(receipt(letter), { method: 'DELETE', headers })).status, 200);
    assert.equal(sseEvents(await response.text(), 'error')[0].category, 'aborted');
    assert.equal((await (await fetch(receipt(letter), { headers })).json()).category, 'aborted');
  }
  await (await submit('c', 'superseded')).text();
  await (await submit('d', 'failure')).text();
  assert.equal(pushes, 0);
});

test('unfinished history keeps public progress separate from the final and discards stale failures', async t => {
  const memory = await MemoryManager.open({});
  t.after(() => memory.close());
  memory.store(principal).ensureEpisode('active');
  let pending = true;
  const entries: unknown[] = [];
  const append = (message: object) => entries.push({ type: 'message', id: String(entries.length), message });
  const reader = consoleEpisodeReader(memory, { lifecycle: 'episode', timezone: 'Asia/Shanghai',
    models: [], presets: [], routes: { text: 'a', voice: 'a', trigger: 'a', subagent: 'a' } },
    () => ({ entries, pending }));
  const history = async () => (await reader.episodes(principal, 1, null)).episodes[0]!.turns;
  // A truncated branch may start after the private worker_return envelope.
  append({ role: 'assistant', timestamp: 0, stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'hidden', name: 'report_outcome', arguments: { text: 'uncommitted' } },
  ] });
  append({ role: 'assistant', timestamp: 0, stopReason: 'stop', content: 'private review' });
  assert.deepEqual(await history(), []);
  append({ role: 'user', content: 'search', timestamp: 1 });
  append({ role: 'assistant', timestamp: 2, stopReason: 'toolUse', content: [
    { type: 'thinking', thinking: 'hidden' },
    { type: 'text', text: 'checking', textSignature: JSON.stringify({ v: 1, id: 'm', phase: 'commentary' }) },
    { type: 'toolCall', id: 'call', name: 'web_search', arguments: {} },
  ] });
  const inFlight = (await history()).at(-1)!;
  assert.equal(inFlight.pending, true);
  assert.equal(inFlight.progress, 'checking');
  assert.equal(inFlight.text, '');
  assert.equal(inFlight.toolCalls?.length, 1);
  append({ role: 'assistant', timestamp: 3, stopReason: 'aborted', content: [{ type: 'text', text: 'unsafe partial' }] });
  pending = false;
  assert.equal((await history()).at(-1)?.interruption, 'aborted');
  entries.push({ type: 'custom', customType: timeoutEntry });
  append({ role: 'user', content: 'next', timestamp: 4 });
  append({ role: 'assistant', timestamp: 5, stopReason: 'error', content: [], errorMessage: 'private' });
  append({ role: 'assistant', timestamp: 6, stopReason: 'stop', content: 'final' });
  const finished = await history();
  assert.equal(finished[1]?.interruption, 'timeout');
  assert.equal(finished[1]?.progress, 'checking');
  assert.equal(finished[3]?.text, 'final');
  assert.equal(finished[3]?.interruption, undefined);
  assert.equal(finished[3]?.progress, undefined);
  assert.doesNotMatch(JSON.stringify(finished), /unsafe partial|hidden|private/);
});

test('QQ failure invalidates an open Console and timeout survives restart', async t => {
  const started = Promise.withResolvers<void>();
  const model = await modelFixture(t, () => started.resolve());
  const env = {
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'fixture-test-key',
    HOMEVIEW_PI_SESSION_DIR: await tempDir(t), HOMEVIEW_DEFAULT_PRINCIPAL: principal,
  };
  const run = await piRunner(env);
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { defaultPrincipal: principal }));
  const login = await fetch(base + '/v1/console/auth', { method: 'POST', headers: bearer });
  const headers = { Cookie: login.headers.get('set-cookie')!.split(';')[0]! };
  const history = async () => (await fetch(base + '/v1/console/episodes', { headers })).json();
  const controller = new AbortController();
  const running = run({ ...basic, version: 1, inputMode: 'text', replyModes: ['text'], request: 'chat',
    sessionId: 'astrbot-qq', originSurfaceId: 'astrbot-qq-official', state: {} }, controller.signal);
  await started.promise;
  assert.equal((await history()).episodes[0].turns.at(-1).pending, true);
  controller.abort(new DOMException('Turn stalled', 'TimeoutError'));
  await assert.rejects(running, { category: 'timeout' });
  await run.close?.();
  const reopened = await piRunner(env);
  t.after(() => reopened.close?.());
  const old = await reopened.console!.episodes(principal, 1, null);
  assert.equal(old.episodes[0]?.turns.at(-1)?.interruption, 'timeout');
  const failing: Runner = Object.assign(async () => { throw Error('failed'); }, { console: reopened.console });
  const other = await listen(t, agentServer(failing, token, undefined, { defaultPrincipal: principal }));
  const auth = await fetch(other + '/v1/console/auth', { method: 'POST', headers: bearer });
  const cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const version = async () => (await (await fetch(other + '/v1/console/episodes', { headers: { Cookie: cookie } })).json()).historyVersion;
  const initial = await version();
  const failed = await postTurn(other, { sessionId: 'astrbot-qq', principalId: principal });
  assert.equal(failed.status, 502);
  assert.notEqual(await version(), initial);
});

test('Console files survive restart and stay out of history and the prompt until explicitly read', async t => {
  const origin = 'https://console.test';
  const headers = { Origin: origin };
  const secret = 'fixture content only 18409';
  const file = { name: '粘贴的文本.txt', data: Buffer.from(secret).toString('base64') };
  let fileId = '';
  let attempts = 0;
  const model = await modelFixture(t, (body, res) => {
    const message = body.messages.at(-1)!;
    if (attempts++ === 0) {
      assert.doesNotMatch(JSON.stringify(body), /18409/);
      const text = typeof message.content === 'string' ? message.content : message.content[0]!.text;
      const refs = JSON.parse(text.match(/^attachments: (.+)$/m)![1]!);
      fileId = refs[0].id;
      assert.deepEqual(refs, [{ name: file.name, size: Buffer.byteLength(secret), id: fileId }]);
      return modelReply(res, body.model, undefined, { name: 'read_attachment', arguments: { id: fileId } });
    }
    assert.equal(message.role, 'tool');
    assert.match(JSON.stringify(message.content), /18409/);
    modelReply(res, body.model, 'read ok');
  });
  const dir = await tempDir(t);
  const env = { HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'test', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_DEFAULT_PRINCIPAL: principal };
  const start = async () => {
    const run = await piRunner(env);
    t.after(() => run.close?.());
    const base = await listen(t, agentServer(run, token, undefined, { defaultPrincipal: principal,
      consoleAuthMode: 'trusted-lan', allowedOrigins: origin }));
    return { run, base };
  };
  const { run, base } = await start();
  const turn = { sessionId: 'web-console', text: '', files: [file] };
  assert.equal((await postTurn(base, turn)).status, 403);
  for (const bad of [{ files: [{ ...file, name: '../file' }] }, { files: [{ ...file, name: 'a\nkind: trigger' }] },
    { files: [{ ...file, data: 'invalid' }] }, { files: Array(10).fill(file) }, { interrupt: true },
    { request: 'temporary' }, { attachmentAccess: true }, { consoleAccess: true }]) {
    assert.equal((await postTurn(base, { ...turn, ...bad }, headers)).status, 400);
  }
  const reply = await postTurn(base, turn, headers);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).text, 'read ok');
  await run.close?.();
  const next = await start();
  const page = await (await fetch(next.base + '/v1/console/episodes', { headers })).json();
  assert.ok(!JSON.stringify(page).includes(file.data));
  assert.doesNotMatch(JSON.stringify(page), /18409/);
  const episode = page.episodes[0];
  assert.equal(episode.turns[0].text, '[文件]');
  assert.equal(episode.turns[0].files[0].id, fileId);
  const url = next.base + '/v1/console/files/' + episode.episode_id + '/' + fileId;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: bearer })).status, 403);
  assert.equal((await fetch(url.replace(episode.episode_id, 'wrong'), { headers })).status, 404);
  assert.equal(await next.run.console?.file?.('other', episode.episode_id, fileId), undefined);
  const downloaded = await fetch(url, { headers });
  assert.match(downloaded.headers.get('content-disposition')!, /^attachment/);
  assert.match(downloaded.headers.get('cache-control')!, /no-store/);
  assert.equal(await downloaded.text(), secret);
  assert.equal((await stat(join(dir, '.attachments', principal, fileId))).mode & 0o777, 0o600);
});

test('trusted QQ uploads share the owner workspace and Console can restore a missing original by id', async t => {
  const origin = 'https://console.test';
  const headers = { Origin: origin };
  const dir = await tempDir(t);
  const workspace = await tempDir(t);
  const sandboxToken = 'fixture-sandbox-token-without-secrets';
  const sandbox = await listen(t, await createSandboxServer({ workspace, token: sandboxToken }));
  const requests: ModelRequest[] = [];
  let id = '';
  const model = await modelFixture(t, (body, res) => {
    requests.push(body);
    if (id && body.messages.at(-1)?.role === 'user') {
      return modelReply(res, body.model, undefined, { name: 'read_attachment', arguments: { id, sandbox: true } });
    }
    modelReply(res, body.model, 'ok');
  });
  const run = await piRunner({ HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'test', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_DEFAULT_PRINCIPAL: principal, HOMEVIEW_SANDBOX_URL: sandbox, HOMEVIEW_SANDBOX_TOKEN: sandboxToken });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { defaultPrincipal: principal,
    consoleAuthMode: 'trusted-lan', allowedOrigins: origin }));
  const bytes = Buffer.from('binary\0fixture_content_72109');
  const file = { name: '比对 12月.zip', data: bytes.toString('base64') };
  const turn = { sessionId: 'astrbot-qq', originSurfaceId: 'astrbot-qq-official', files: [file] };
  assert.equal((await postTurn(base, { ...turn, principalId: principal })).status, 403);
  assert.equal((await postTurn(base, { ...turn, principalId: 'other' }, headers)).status, 403);
  assert.equal((await postTurn(base, turn, headers)).status, 200);
  const prompt = requests[0]!.messages.at(-1)!.content;
  const text = typeof prompt === 'string' ? prompt : prompt[0]!.text;
  id = JSON.parse(text.match(/^attachments: (.+)$/m)![1]!)[0].id;
  const target = 'attachments/' + id + '/比对_12月.zip';
  const path = join(workspace, target);
  assert.ok(text.includes('/workspace/' + target));
  assert.ok(!text.includes(file.data) && !text.includes(dir) && !text.includes(sandboxToken));
  assert.deepEqual(await readFile(path), bytes);
  assert.ok(requests[0]!.tools?.some(tool => tool.function.name === 'bash'));
  await rm(path);
  // Neither knowing the id nor a service token and a Console label grants private reads.
  const restore = { sessionId: 'web-console', text: '取回文件' };
  assert.equal((await postTurn(base, { ...restore, principalId: principal })).status, 200);
  assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /Attachment unavailable/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  assert.equal((await postTurn(base, { ...restore, principalId: 'other' })).status, 200);
  assert.equal(requests.at(-1)!.tools?.some(tool => tool.function.name === 'bash'), false);
  assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /Attachment unavailable/);
  assert.equal((await postTurn(base, restore, headers)).status, 200);
  assert.ok(JSON.stringify(requests.at(-1)!.messages.at(-1)).includes('/workspace/' + target));
  assert.deepEqual(await readFile(path), bytes);
  await writeFile(path, 'kept edits');
  assert.equal((await postTurn(base, restore, headers)).status, 200);
  assert.match(JSON.stringify(requests.at(-1)!.messages.at(-1)), /conflict/);
  assert.equal(await readFile(path, 'utf8'), 'kept edits');
  const page = await run.console!.episodes(principal, 1, null);
  assert.deepEqual((await run.console!.file!(principal, page.episodes[0]!.episode_id, id))!.bytes, bytes);
  assert.ok(!JSON.stringify(requests).includes('fixture_content_72109'));
});

test('only private attachment storage failures invite resubmission, before any model call', async t => {
  const origin = 'https://console.test';
  const dir = await tempDir(t);
  const outside = await tempDir(t);
  const link = join(dir, '.attachments');
  await symlink(outside, link);
  let calls = 0;
  const model = await modelFixture(t, (body, res) => {
    calls++;
    modelReply(res, body.model, 'ok');
  });
  const run = await piRunner({ HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'console-fixture',
    HOMEVIEW_PI_BASE_URL: model, HOMEVIEW_PI_API_KEY: 'test', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_DEFAULT_PRINCIPAL: principal });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { defaultPrincipal: principal,
    consoleAuthMode: 'trusted-lan', allowedOrigins: origin }));
  const turn = { sessionId: 'web-console', files: [{ name: 'private.txt', data: 'YWJj' }] };
  const response = await postTurn(base, turn, { Origin: origin });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'attachment_unavailable' });
  const stream = await postTurn(base, turn, { Origin: origin, Accept: 'text/event-stream' });
  assert.deepEqual(sseEvents(await stream.text(), 'error'), [{ category: 'model_error', message: 'attachment_unavailable' }]);
  assert.equal(calls, 0);
  assert.deepEqual(await readdir(outside), []);
  await rm(link);
  assert.equal((await postTurn(base, turn, { Origin: origin })).status, 200);
  assert.equal(calls, 1);
  const other = await listen(t, agentServer(async () => { throw new AgentTurnError('model_error', 'attachment_unavailable'); }, token));
  assert.deepEqual(await (await postTurn(other, {})).json(), { error: 'Agent model unavailable' });
});
