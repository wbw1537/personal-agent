import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { ChatGPT } from '../src/chatgpt.js';
import type { Turn } from '../src/contract.js';
import { piRunner } from '../src/pi.js';
import { AutomationStore } from '../src/automation.js';
import { chatGPTProvider } from '../src/chatgpt-models.js';
import { loadModelPool } from '../src/models.js';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime, SettingsManager } from '@earendil-works/pi-coding-agent';
import { preparePromptImages, promptWithImages } from '../src/prompt-images.js';
import { agentServer } from '../src/http.js';

async function temporary(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const astra = 'gpt-6.3-astra';
const luna = 'gpt-6-luna';
const listed = { slug: astra, display_name: 'Astra 6.3', visibility: 'list' };
const sample = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600,
  scope: 'openid chatgpt.tokens.use.direct offline_access', id_token: 'fixture-identity' };
const identity = async () => 'fixture-owner';
function callback(account: ChatGPT) {
  const p = new URL(account.start(14753)).searchParams;
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('client_id'), 'dynamic_agent_client');
  return 'client_id=oaiapp_fixture&code=fixture&state=' + p.get('state');
}

test('OAuth state, identity and scope checks, registration reuse, refresh rotation', async t => {
  const dir = await temporary(t);
  let refreshes = 0;
  let denied = true;
  let subject = 'owner';
  let invalid = false;
  const request: typeof fetch = async (url, init) => {
    const body = init?.body as URLSearchParams;
    if (String(url).endsWith('/models')) return Response.json({ models: [listed] });
    if (body.get('grant_type') === 'refresh_token') {
      refreshes++;
      if (invalid) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      assert.equal(body.get('refresh_token'), sample.refresh_token);
      return Response.json({ ...sample, refresh_token: 'rotated' });
    }
    return Response.json({ ...sample, expires_in: 1, scope: denied ? 'openid' : sample.scope });
  };
  const account = await ChatGPT.open(dir, request, async (_value, client, nonce) => {
    assert.equal(client, 'oaiapp_fixture');
    assert.ok(nonce);
    return subject;
  });
  const first = callback(account);
  await assert.rejects(account.finish(first + 'invalid'));
  await assert.rejects(account.finish(first));
  assert.equal(account.connected, false);
  const params = new URL(account.start(14753)).searchParams;
  assert.equal(params.get('client_id'), 'oaiapp_fixture');
  denied = false;
  await account.finish('code=ok&state=' + params.get('state'));
  assert.ok(account.connected);
  assert.equal((await stat(join(dir, 'connection.json'))).mode & 0o777, 0o600);
  const restored = await ChatGPT.open(dir, request, async () => subject);
  assert.ok(restored.connected);
  await Promise.all([restored.models(), restored.models(), restored.authorize(astra)]);
  assert.equal(refreshes, 1);
  const later = new URL(restored.start(14753)).searchParams;
  assert.equal(later.get('ext_agent_host_id'), params.get('ext_agent_host_id'));
  subject = 'different';
  await assert.rejects(restored.finish('code=relogin&state=' + later.get('state')));
  subject = 'owner';
  const again = new URL(restored.start(14753)).searchParams;
  await restored.finish('code=retry&state=' + again.get('state'));
  invalid = true;
  await assert.rejects(restored.models());
  assert.equal(restored.connected, false);
});

test('catalog retries one transient GET without replaying token exchange or using stale access', async t => {
  let calls = 0;
  let exchanges = 0;
  let failure: number | Error = new DOMException('timeout', 'TimeoutError');
  const account = await ChatGPT.open(await temporary(t), async url => {
    if (!String(url).endsWith('/models')) {
      exchanges++;
      return Response.json(sample);
    }
    if (++calls === 2) return Response.json({ models: [listed] });
    if (failure instanceof Error) throw failure;
    return new Response(null, { status: failure });
  }, identity);
  await account.finish(callback(account));
  await Promise.all([account.authorize(astra), account.models()]);
  assert.equal(calls, 2);
  failure = 503;
  await assert.rejects(account.models(true));
  assert.equal(calls, 4);
  failure = 401;
  await assert.rejects(account.authorize(astra));
  assert.equal(calls, 5);
  assert.equal(exchanges, 1);
});

test('shared model discovery, owner-only resources, Pi Responses stream and heavy schedule renewal', async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  let requests = 0;
  let visible = true;
  let renew = false;
  let inspectRuntime = false;
  let observed = false;
  const schedule = { id: 'renew', name: 'renew', kind: 'once' as const, model: 'heavy', prompt: 'test' };
  const runAt = new Date(Date.now() + 3_600_000).toISOString();
  const local = globalThis.fetch;
  t.after(() => { globalThis.fetch = local; });
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return local(url, init);
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + sample.access_token);
    if (String(url) === 'https://api.openai.com/v1/models') {
      return Response.json({ models: visible
        ? [listed, { ...listed, slug: 'ignored', visibility: 'hidden' }, listed, { ...listed, slug: 'future-model' }] : [] });
    }
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    if (requests === 2 || requests === 8) {
      requests++;
      const error = { code: 'subscription_sharing_usage_limit_exceeded', message: 'quota exceeded' };
      const event = { type: 'response.failed', response: { status: 'failed', error } };
      return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, astra);
    assert.equal(payload.reasoning?.effort, requests === 0 || requests === 7 ? 'low' : 'high');
    assert.equal(payload.store, false);
    assert.equal(payload.stream, true);
    assert.ok(!('max_output_tokens' in payload || 'temperature' in payload || 'previous_response_id' in payload));
    if (requests > 0 && requests < 6) assert.ok(payload.input.some((i: any) => i.type === 'additional_tools'));
    requests++;
    if (requests === 11) {
      const output = payload.input.find((item: any) => item.type === 'function_call_output');
      const text = typeof output?.output === 'string' ? output.output : output?.output?.[0]?.text;
      observed = Boolean(text && JSON.parse(text).current?.model === 'chatgpt/' + astra);
    }
    if (renew || inspectRuntime) {
      const item = { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: inspectRuntime ? 'runtime' : 'schedule_upsert',
        arguments: JSON.stringify(inspectRuntime ? { action: 'status' } : { ...schedule, runAt, enabled: true }) };
      renew = inspectRuntime = false;
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 0, delta: item.arguments },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: 'resp_tool', output: [item], status: 'completed' } },
      ];
      return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
        { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const item = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: 'OK' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', output: [item], status: 'completed' } },
    ];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const run = await piRunner({ HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
      text: { provider: 'deepseek', model: 'deepseek-flash' },
      heavy: { provider: 'chatgpt', model: astra, thinkingLevel: 'high' },
    } }),
    HOMEVIEW_RUNTIME_PROXY:'http://127.0.0.1:1', HOMEVIEW_MCP_EXPOSURE:'codemode', CREDENTIALS_DIRECTORY:root,
    HOMEVIEW_SANDBOX_URL:'http://127.0.0.1:1', HOMEVIEW_SANDBOX_TOKEN:'fixture-only-sandbox-token-test',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_CHATGPT_DIR: dir, HOMEVIEW_PI_SESSION_DIR: join(root, 'sessions'),
    HOMEVIEW_MEMORY_DIR: join(root, 'memory'), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  const origin = 'https://agent.test';
  const bearer = 'artificial-local-test-bearer';
  const server = agentServer(run, bearer, undefined, { consoleAuthMode: 'trusted-lan', allowedOrigins: origin });
  t.after(async () => { server.close(); await run.close?.(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const common = { origin, 'x-forwarded-proto': 'https', 'Content-Type': 'application/json' };
  const session = await local(base + '/v1/console/auth', { headers: common });
  const owner = { ...common, cookie: session.headers.get('set-cookie')!.split(';')[0]! };
  assert.equal((await session.json()).authMode, 'trusted-lan');
  assert.equal((await local(base + '/v1/console/chatgpt/pair', { method: 'POST', headers: owner })).status, 404);
  const ordinary = { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' };
  const bootstrap = async (headers: HeadersInit) =>
    (await local(base + '/v1/console/bootstrap?refresh=1', { headers })).json();
  const plain = await bootstrap(ordinary);
  assert.equal(plain.chatgpt, 'connected');
  const config = await bootstrap(owner);
  assert.equal(config.runtimeAccess, true);
  assert.equal('ownerLogin' in config, false);
  assert.equal(plain.runtimeAccess, undefined);
  const retired = base + '/v1/console/runtime';
  assert.equal((await local(retired, { headers: owner })).status, 404);
  assert.equal((await local(retired, { method: 'POST', headers: owner, body: '{}' })).status, 404);
  const endpoint = base + '/v1/console/mcp-credentials';
  const credential = { id: 'docs', url: 'https://example.org/mcp', token: 'temporary-fixture-only-value' };
  const body = JSON.stringify(credential);
  // A claimed principal and a hashed session cannot grant Runtime access.
  const forged = await local(base + '/v1/turn', { method: 'POST', headers: ordinary, body: JSON.stringify({
    version: 1, sessionId: 'astrbot-' + 'a'.repeat(64), principalId: 'owner', originSurfaceId: 'astrbot-qq',
    request: 'chat', text: 'test', runtimeAccess: true,
  }) });
  assert.equal(forged.status, 400);
  for (const headers of [{ ...common, 'sec-fetch-site': 'cross-site' }, ordinary, { ...common, Authorization: 'Bearer ' + bearer }]) {
    assert.equal((await local(endpoint, { method: 'POST', body, headers })).status, 403);
  }
  const save = (data: object) => local(endpoint, { method: 'POST', headers: owner, body: JSON.stringify(data) });
  assert.equal((await save({ ...credential, url: 'http://localhost' })).status, 400);
  assert.equal((await save({ ...credential, tools: ['read'] })).status, 400);
  assert.deepEqual(await (await save(credential)).json(), { saved: true });
  assert.deepEqual(run.resources!.snapshot().map(x => x.kind), ['formats', 'models']);
  const result = await run.resources!.submit('agents/sample.json', { 'agents/sample.json': JSON.stringify({
    instructions: 'Summarize', description: 'Reader', allowedTools: [],
  }) }, AbortSignal.timeout(5000));
  assert.equal(result.state, 'active');
  assert.deepEqual(config.routes, plain.routes);
  assert.deepEqual(plain.presets, config.presets);
  assert.deepEqual(plain.models, config.models);
  assert.deepEqual(config.presets.map((p: any) => p.alias), ['text', 'heavy']);
  assert.deepEqual(config.models.map((m: any) => m.id), ['deepseek/deepseek-flash', 'chatgpt/' + astra, 'chatgpt/future-model']);
  assert.deepEqual(config.models[1].thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  const sampleSettings = await readFile(new URL('../deploy/runtime-models.json', import.meta.url), 'utf8');
  const published = await run.resources!.submit('models.json', { 'models.json': sampleSettings }, AbortSignal.timeout(5000));
  assert.equal(published.state, 'active');
  assert.deepEqual((await bootstrap(owner)).routes, {
    text: 'chatgpt/' + astra, voice: 'deepseek/deepseek-flash',
    trigger: 'chatgpt/gpt-6-luna', subagent: 'chatgpt/' + astra,
  });
  assert.throws(() => run.automation!.upsertSchedule('owner', { ...schedule, delaySeconds: 120, model: 'unknown' }), /Unknown configured model/);
  const send = (headers: HeadersInit, model = 'chatgpt/' + astra) => local(base + '/v1/turn', { method: 'POST', headers,
    body: JSON.stringify({ version: 1, sessionId: 'web-console', request: 'chat', text: 'hello', replyModes: ['text'],
      model, thinkingLevel: 'high' }) });
  const request = { principalId: 'owner', source: 'subagent:test', task: 'test', model: 'heavy' };
  const signal = AbortSignal.timeout(20_000);
  assert.equal(requests, 0);
  assert.equal(await run.subscription!.probe(), true);
  const answer = await send(ordinary);
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).text, 'OK');
  assert.equal(requests, 2);
  const limited = await send({ ...ordinary, Accept: 'text/event-stream' });
  assert.match(await limited.text(), /chatgpt_limit/);
  assert.equal(requests, 3);
  assert.equal((await send({ ...common, Authorization: 'Bearer ' + bearer }, 'heavy')).status, 200);
  run.automation!.upsertSchedule('other', { ...schedule, delaySeconds: 120, enabled: false });
  renew = true;
  for (const isTrigger of [true, false]) {
    const result = await run.runSubagent!({ ...request, principalId: 'other', isTrigger,
      ...(isTrigger && { trigger: { source: 'schedule', kind: 'schedule.fired', quietHours: false },
        allowedTools: ['schedule_upsert'] }) }, signal);
    assert.equal(result.modelAlias, 'heavy');
    assert.equal(result.physicalModel, astra);
    assert.equal(result.summary, 'OK');
  }
  const [updated] = run.automation!.listSchedules('other');
  assert.equal(updated?.model, 'heavy');
  assert.equal(updated?.nextRunAt, runAt);
  assert.ok(run.automation!.deleteSchedule('other', schedule.id).deleted);
  assert.equal(await run.subscription!.probe(true), true);
  await assert.rejects(run.runSubagent!(request, signal), { detail: 'chatgpt_limit' });
  inspectRuntime = true;
  assert.equal((await send(owner)).status, 200);
  assert.ok(observed, 'Runtime reports the subscription catalog ID even on the OpenAI transport');
  visible = false;
  assert.deepEqual((await bootstrap(ordinary)).models.map((m: any) => m.id), ['deepseek/deepseek-flash']);
  assert.equal((await send(owner)).status, 400);
  assert.equal((await send(owner, 'heavy')).status, 400);
  assert.deepEqual((await bootstrap(owner)).presets.map((p: any) => p.alias), ['text']);
  await assert.rejects(run.runSubagent!(request, signal), { detail: 'chatgpt_unavailable' });
  assert.equal(requests, 11);
});

test('API-key OpenAI and OAuth can share a slug on cold start with separate credentials', async t => {
  const account = await ChatGPT.open(await temporary(t), async () => { throw Error('unexpected discovery'); }, identity);
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
  });
  const text = { provider: 'openai', model: astra, thinkingLevel: 'low', apiKeyEnv: 'K' };
  const heavy = { provider: 'chatgpt', model: astra, thinkingLevel: 'high' };
  const load = (overrides = {}, routes = {}) => loadModelPool({
    HOMEVIEW_PI_MODELS: JSON.stringify({ models: { text, heavy, ...overrides }, routes }),
    K: 'artificial-test-key',
  }, runtime, [chatGPTProvider(account, runtime)]);
  const pool = await load();
  assert.equal(pool.recall?.alias, 'chatgpt/' + luna);
  assert.equal(pool.recall?.thinkingLevel, 'high');
  assert.equal(pool.recall?.fallback, undefined);
  const unavailable = await pool.recall!.complete(pool.recall!.model, {
    messages: [{ role: 'user', content: 'Test', timestamp: 0 }],
  }, { reasoning: 'high', maxRetries: 0, signal: AbortSignal.timeout(3000) });
  assert.equal(unavailable.stopReason, 'error');
  assert.equal(pool.routeForSubagent({ isTrigger: true }).alias, pool.recall?.alias);
  const trigger = { source: 'test', kind: 'changed', quietHours: false };
  const turn: Turn = { version: 1, sessionId: 'auto', request: 'chat', replyModes: ['text'], text: 'test', state: {}, trigger };
  assert.equal(pool.routeForTurn(turn).alias, pool.recall?.alias);
  assert.equal(pool.routeForTurn({ ...turn, trigger: { ...trigger, model: 'heavy' } }).alias, 'heavy');
  assert.equal(pool.maintenance.alias, 'text');
  pool.setSettings({ default: { model: 'heavy', thinking: 'medium' } });
  assert.equal(pool.maintenance.alias, 'heavy');
  assert.equal(pool.maintenance.thinkingLevel, 'medium');
  assert.equal(pool.routeForSubagent({ isTrigger: true }).alias, 'heavy');
  pool.setSettings({ default: { model: 'text' } });
  assert.equal(pool.select('openai/' + astra).provider, 'openai');
  assert.equal(pool.routeForSubagent({}).alias, 'text');
  assert.equal(pool.routeForSubagent({ model: 'heavy', isTrigger: true }).model.provider, 'chatgpt');
  assert.equal(pool.resolveAlias('heavy').apiKey, '');
  await assert.rejects(pool.discoverCatalog(), /Reconnect/);
  await assert.rejects(load({ heavy: { ...heavy, apiKeyEnv: 'K' } }), /manages its own/);
  const configured = await load({ review: heavy }, { subagent: 'review' });
  assert.equal(configured.routeForSubagent({}).alias, 'review');
  assert.equal((await load({}, { trigger: 'text' })).routeForSubagent({ isTrigger: true }).alias, 'text');
  const noSubscription = await loadModelPool({
    HOMEVIEW_PI_PROVIDER: 'deepseek', HOMEVIEW_PI_MODEL: 'deepseek-flash', HOMEVIEW_PI_API_KEY: 'test',
  }, runtime);
  assert.equal(noSubscription.recall, undefined);
  assert.equal(noSubscription.routeForSubagent({ isTrigger: true }).alias, 'default');
  noSubscription.setSettings({ default: { model: 'removed' } });
  assert.equal(noSubscription.recall, undefined);
});

test('OAuth applies to a Luna schedule, working-model compaction and reflection on a republished main default', async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  const local = globalThis.fetch;
  t.after(() => { globalThis.fetch = local; });
  const seen: string[] = [];
  const cacheKeys: string[] = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + sample.access_token);
    if (String(url).endsWith('/models')) return Response.json({ models: [listed, { ...listed, slug: luna }] });
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    const body = JSON.parse(String(init?.body));
    const content = JSON.stringify(body.input) + body.instructions;
    const kind = content.includes('Write an episode reflection') ? 'reflect'
      : content.includes('Write a concise personal-assistant timeline summary') ? 'compact' : 'turn';
    seen.push([kind, body.model, body.reasoning?.effort].join('/'));
    if (kind !== 'reflect' && seen.length > 1) cacheKeys.push(body.prompt_cache_key);
    const large = kind === 'turn' && seen.length === 3;
    const text = kind === 'reflect' ? '{"episodeSummary":"Reviewed"}' : kind === 'compact' ? '{"summary":"Done"}'
      : large ? 'Discussed the lens. '.repeat(4500) : 'OK';
    const usage = large ? { input_tokens: 22000, output_tokens: 3000, total_tokens: 25000 } : undefined;
    const item = { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_1', output: [item], status: 'completed', usage } },
    ];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const run = await piRunner({ HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
    text: { provider: 'deepseek', model: 'deepseek-flash' },
    heavy: { provider: 'chatgpt', model: astra, thinkingLevel: 'high' },
  } }), HOMEVIEW_CHATGPT_DIR: dir, HOMEVIEW_PI_API_KEY: 'test', HOMEVIEW_EPISODE_IDLE_MS: '700',
    HOMEVIEW_PI_CONTEXT_WINDOW: '32768',
    HOMEVIEW_RUNTIME_PROXY: 'http://127.0.0.1:1', HOMEVIEW_MCP_EXPOSURE: 'codemode', CREDENTIALS_DIRECTORY: root,
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:1', HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token-test',
    HOMEVIEW_PI_SESSION_DIR: join(root, 'sessions'), HOMEVIEW_MEMORY_DIR: join(root, 'memory'), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  t.after(() => run.close?.());
  const signal = AbortSignal.timeout(10_000);
  const principalId = 'owner';
  await run.runSubagent!({ principalId, task: 'Check', source: 'trigger:schedule', isTrigger: true,
    trigger: { source: 'schedule', kind: 'schedule.fired', quietHours: false } }, signal);
  const settings = await readFile(new URL('../deploy/runtime-models.json', import.meta.url), 'utf8');
  await run.resources!.submit('models.json', { 'models.json': settings }, signal);
  for (let i = 0; i < 3; i++) await run({ version: 1, principalId, sessionId: 'owner', text: 'Question ' + i,
    model: 'chatgpt/' + luna, thinkingLevel: 'low', request: 'chat', replyModes: ['text'], state: {} }, signal);
  const result = await run.compact!({ principalId, keepRecentTokens: 0 }, signal);
  assert.ok(result.compacted);
  assert.equal(result.model, 'chatgpt/' + luna);
  while (!seen.some(s => s.startsWith('reflect/'))) await delay(20, undefined, { signal });
  assert.deepEqual(seen, ['turn/' + luna + '/high', ...Array(2).fill('turn/' + luna + '/low'),
    'compact/' + luna + '/low', 'turn/' + luna + '/low', 'compact/' + luna + '/low', 'reflect/' + astra + '/high']);
  assert.ok(cacheKeys[0]);
  assert.equal(new Set(cacheKeys).size, 1);
});

test('automation edits retain saved models when the caller only changes timing', t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const schedule = { id: 'check', name: 'check', kind: 'interval' as const, intervalSeconds: 120, prompt: 'test' };
  const rule = { id: 'check', source: 'test', eventMatch: 'test', mode: 'auto' as const, instruction: 'test' };
  store.upsertSchedule('owner', { ...schedule, model: 'heavy' });
  store.upsertRule('owner', { ...rule, model: 'heavy' });
  assert.equal(store.upsertSchedule('owner', { ...schedule, intervalSeconds: 300 }).model, 'heavy');
  assert.equal(store.upsertRule('owner', { ...rule, cooldownSeconds: 60 }).model, 'heavy');
  const model = 'chatgpt/gpt-6.3-astra';
  assert.equal(store.upsertSchedule('owner', { ...schedule, model }).model, model);
  assert.equal(store.upsertRule('owner', { ...rule, model }).model, model);
  assert.equal(store.upsertSchedule('owner', { ...schedule, model: null }).model, undefined);
  assert.equal(store.upsertRule('owner', { ...rule, model: null }).model, undefined);
  assert.throws(() => store.upsertSchedule('owner', { ...schedule, model: 'bad alias' }), /Invalid model selection/);
});

function silentStream(signal: AbortSignal) {
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(': keepalive\n\n'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}

test('cancelled image preparation stops the batch and Pi restores tool resizing even on preflight failure', async () => {
  const sample = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
  const image = { mimeType: 'image/png' as const, bytes: Buffer.from(sample, 'base64') };
  const model = { inputLimits: { images: { resize: { maxWidth: 1 } } } } as Parameters<typeof preparePromptImages>[1];
  const stop = new AbortController();
  const pending = preparePromptImages([image, image], model, stop.signal);
  stop.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  const { images, notes } = await preparePromptImages([image], model, new AbortController().signal);
  assert.match(notes[0]!, /2x2 to 1x1/);
  const settingsManager = SettingsManager.inMemory();
  for (const fail of [true, false]) {
    let prepared = false;
    const result = promptWithImages({ settingsManager, async prompt(_, options) {
      assert.equal(settingsManager.getImageAutoResize(), false);
      if (fail) throw Error('preflight failed');
      options!.preflightResult!('started');
      assert.equal(settingsManager.getImageAutoResize(), true);
    } }, 'caption', images, () => { prepared = true; });
    if (fail) await assert.rejects(result, /preflight failed/);
    else await result;
    assert.equal(prepared, !fail);
    assert.equal(settingsManager.getImageAutoResize(), true);
  }
});

test('QQ picture and completed tools survive an idle inference and Console follow-up', { timeout: 15_000 }, async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  const local = globalThis.fetch;
  const requests: any[] = [];
  let stalledInput: unknown;
  t.after(() => { globalThis.fetch = local; });
  let catalogs = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return ++catalogs === 1
      ? new Response(null, { status: 503 }) : Response.json({ models: [listed] });
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    if (requests.length === 1 && !stalledInput) {
      stalledInput = JSON.parse(String(init?.body)).input;
      return silentStream(init!.signal!);
    }
    requests.push(JSON.parse(String(init?.body)));
    const text = (id: string, phase: string, value: string) => ({
      id, type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: value }],
    });
    const output = requests.length === 1 ? [
      text('msg_first', 'commentary', '能，我先查一下。'),
      { id: 'fc_test', call_id: 'call_test', type: 'function_call', name: 'schedule_list', arguments: '{}' },
    ] : requests.length === 2 ? [
      text('msg_second', 'commentary', '已经查到了。'),
      text('msg_final', 'final_answer', '完整结果'),
    ] : [text('msg_next', 'final_answer', '继续')];
    const events: any[] = [];
    for (const [output_index, item] of output.entries()) {
      events.push({ type: 'response.output_item.added', output_index, item: { ...item, content: [], arguments: '' } });
      if ('content' in item) {
        for (const delta of item.content[0]!.text) events.push({ type: 'response.output_text.delta', output_index, delta });
      }
      events.push({ type: 'response.output_item.done', output_index, item });
    }
    events.push({ type: 'response.completed', response: { id: 'resp_test', output, status: 'completed' } });
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const run = await piRunner({ HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
    text: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    heavy: { provider: 'chatgpt', model: astra, thinkingLevel: 'high' },
  }, routes: { text: 'heavy' } }), HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_CHATGPT_DIR: dir,
    HOMEVIEW_PI_SESSION_DIR: join(root, 'sessions'), HOMEVIEW_MEMORY_DIR: join(root, 'memory'),
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' }, [5, 10, 15], 750);
  const bearer = 'synthetic-test-agent-token';
  const origin = 'https://console.test';
  const server = agentServer(run, bearer, undefined, { allowedOrigins: origin, consoleAuthMode: 'trusted-lan' });
  t.after(async () => { server.close(); await run.close?.(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const post = (body: object, trusted = false) => local('http://127.0.0.1:' + address.port + '/v1/turn', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(trusted ? { Origin: origin } : { Authorization: 'Bearer ' + bearer }),
      Accept: 'text/event-stream' }, body: JSON.stringify({ version: 1, sessionId: 'astrbot-qq',
      request: 'chat', principalId: 'owner', replyModes: ['text'], ...body }),
  });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
  const images = [{ mimeType: 'image/png', data }];
  const unsupported = await post({ images, model: 'text' });
  assert.equal(unsupported.status, 400);
  assert.match(await unsupported.text(), /does not support images/);
  const response = await post({ images });
  assert.equal(catalogs, 2);
  const sse = await response.text();
  assert.equal(response.status, 200);
  assert.deepEqual([...sse.matchAll(/event: commentary\ndata: (.+)/g)].map(m => JSON.parse(m[1]!).text),
    ['能，我先查一下。', '已经查到了。'], sse);
  assert.ok(sse.indexOf('event: commentary') < sse.indexOf('tool_start'));
  assert.doesNotMatch(sse, /text_delta|tool_preamble|iVBOR/);
  assert.equal(JSON.parse(sse.match(/event: done\ndata: (.+)/)![1]!).text, '完整结果');
  assert.equal(requests.length, 2);
  assert.equal(sse.match(/tool_start/g)?.length, 1);
  assert.equal(requests[1].input.filter((i: any) => i.type === 'function_call_output').length, 1);
  assert.deepEqual(requests[1].input, stalledInput);
  const follow = await post({ sessionId: 'web-console', text: '继续' });
  assert.match(await follow.text(), /event: text_delta/);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.model, astra);
    const user = request.input.find((item: any) => item.role === 'user' && JSON.stringify(item.content).includes('image_count: 1'));
    assert.ok(user.content.some((part: any) => part.type === 'input_image' && part.image_url.startsWith('data:image/png;base64,')));
  }
  assert.deepEqual(requests[2].input.filter((i: any) => i.role === 'assistant').map((i: any) => i.phase),
    ['commentary', 'commentary', 'final_answer']);
  assert.doesNotMatch(JSON.stringify(requests[2].input), /image_originals:/);
  // 4000 x 8 grayscale PNG. Only the model and history preview should get the scaled copy.
  const wide = 'iVBORw0KGgoAAAANSUhEUgAAD6AAAAAICAAAAADIE1+0AAAANklEQVR4nO3BMQEAAADCoPVP7W0HoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADeAH0IAAFKsDegAAAAAElFTkSuQmCC';
  const consolePhoto = await post({ sessionId: 'web-console', originSurfaceId: 'web-console',
    text: '两张图', images: [{ ...images[0], name: '原图.png', data: wide }, ...images] }, true);
  assert.match(await consolePhoto.text(), /event: done/);
  const latest = requests.at(-1).input.filter((item: any) => item.role === 'user').at(-1);
  const sent = latest.content.filter((part: any) => part.type === 'input_image');
  assert.equal(sent.length, 2);
  const scaled = sent[0].image_url.split(',')[1];
  const png = Buffer.from(scaled, 'base64');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2000, 4]);
  assert.equal(sent[1].image_url, 'data:image/png;base64,' + data);
  const envelope = latest.content.find((part: any) => part.type === 'input_text').text;
  assert.match(envelope, /^image_processing: .*Image 1: .*4000x8 to 2000x4/m);
  const originals = JSON.parse(envelope.match(/^image_originals: (.+)$/m)![1]!);
  assert.deepEqual(originals.map((ref: any) => ref.name), ['原图.png', 'image-2.png']);
  assert.doesNotMatch(envelope, /^attachments: /m);
  const page = await run.console!.episodes('owner', 1, null);
  const photoTurn = page.episodes[0]?.turns.find(turn => turn.text === '两张图');
  assert.equal(photoTurn?.imageCount, 2);
  assert.equal(photoTurn?.previews?.length, 2);
  assert.equal(photoTurn?.files, undefined);
  const original = await run.console!.file!('owner', page.episodes[0]!.episode_id, originals[0].id);
  assert.equal(original!.bytes.toString('base64'), wide);
  const qqPhoto = page.episodes[0]?.turns.find(turn => turn.imageCount === 1);
  assert.equal(qqPhoto?.previews?.length, 1);
  const get = (path: string, authenticated = true) => local('http://127.0.0.1:' + address.port + path, {
    headers: authenticated ? { Authorization: 'Bearer ' + bearer } : {},
  });
  for (const path of [...photoTurn!.previews!, ...qqPhoto!.previews!]) {
    assert.equal((await get(path, false)).status, 401);
    const picture = await get(path);
    assert.equal(picture.status, 200);
    assert.equal(picture.headers.get('content-type'), 'image/png');
    assert.match(picture.headers.get('cache-control')!, /no-store/);
    assert.equal(Buffer.from(await picture.arrayBuffer()).toString('base64'), path === photoTurn!.previews![0] ? scaled : data);
  }
  assert.equal((await get(qqPhoto!.previews![0]!.replace(/0$/, '1'))).status, 404);
  assert.equal(await run.console!.image!('someone-else', page.episodes[0]!.episode_id, photoTurn!.id, 0), undefined);
  assert.doesNotMatch(JSON.stringify(page), /iVBOR/);
  const invalid = await post({ text: 'caption', images: [...images, { mimeType: 'image/png', data: data.slice(0, 24) }] });
  assert.match(await invalid.text(), /event: error/);
  assert.equal(requests.length, 4, 'do not submit a partial turn when one picture cannot decode');
});

test('Console bounds silent model retries and respects stop and partial output', { timeout: 15_000 }, async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  const local = globalThis.fetch;
  t.after(() => { globalThis.fetch = local; });
  let calls = 0;
  let mode = 'silent';
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return Response.json({ models: [listed] });
    assert.equal(String(url), 'https://api.openai.com/v1/responses');
    calls++;
    const signal = init!.signal!;
    if (mode === 'cancel') {
      markStarted();
      return silentStream(signal);
    }
    if (mode === 'silent') {
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    const item = { id: 'msg_1', type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: 'Result' }] };
    return new Response(new ReadableStream({
      start(controller) {
        const send = (data: object) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(data) + '\n\n'));
        send({ type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } });
        send({ type: 'response.output_text.delta', output_index: 0, delta: 'Result' });
        const timer = setTimeout(() => {
          send({ type: 'response.output_item.done', output_index: 0, item });
          send({ type: 'response.completed', response: { id: 'resp_test', output: [item], status: 'completed' } });
          controller.close();
        }, 1100);
        signal.addEventListener('abort', () => { clearTimeout(timer); controller.error(signal.reason); }, { once: true });
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const run = await piRunner({ HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
    text: { provider: 'deepseek', model: 'deepseek-v4-pro' },
    heavy: { provider: 'chatgpt', model: astra },
  }, routes: { text: 'heavy' } }), HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_CHATGPT_DIR: dir,
    HOMEVIEW_PI_SESSION_DIR: join(root, 'sessions'), HOMEVIEW_MEMORY_DIR: join(root, 'memory'),
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' }, [5, 10, 15], 750);
  t.after(() => run.close?.());
  const turn = { version: 1 as const, sessionId: 'web-console', originSurfaceId: 'web-console', text: 'test',
    request: 'chat' as const, state: {} };
  await assert.rejects(run(turn, AbortSignal.timeout(5000)), { category: 'timeout' });
  assert.equal(calls, 2);
  const page = await run.console!.episodes('owner', 1, null);
  assert.equal(page.episodes[0]?.turns.at(-1)?.interruption, 'timeout');
  mode = 'cancel';
  const controller = new AbortController();
  const running = run(turn, controller.signal);
  await started;
  controller.abort();
  await assert.rejects(running, { category: 'aborted' });
  assert.equal(calls, 3);
  mode = 'partial';
  assert.equal((await run(turn, AbortSignal.timeout(5000))).text, 'Result');
  assert.equal(calls, 4);
});

test('computer_use is owner-only and screen pixels reach only the current vision inference', async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const account = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await account.finish(callback(account));
  const socket = join(root, 'browser.sock');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
  const { createServer } = await import('node:http');
  let shots = 0;
  const relay = createServer((req, res) => {
    assert.equal(req.url, '/computer-use');
    shots++;
    res.end(JSON.stringify({ data, width: 2, height: 2, frame: crypto.randomUUID() }));
  });
  await new Promise<void>(resolve => relay.listen(socket, resolve));
  t.after(() => relay.close());
  const local = globalThis.fetch;
  t.after(() => { globalThis.fetch = local; });
  const requests: any[] = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/models')) return Response.json({ models: [listed] });
    requests.push(JSON.parse(String(init?.body)));
    const takeShot = requests.length === 2;
    const item = takeShot
      ? { id: 'fc_test', call_id: 'call_test', type: 'function_call', name: 'computer_use', arguments: '{"action":"screenshot"}' }
      : { id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] };
    const events = [
      { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', content: [] } },
      { type: takeShot ? 'response.function_call_arguments.delta' : 'response.output_text.delta',
        output_index: 0, delta: takeShot ? item.arguments : 'OK' },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id: 'resp_test', output: [item], status: 'completed' } },
    ];
    return new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const run = await piRunner({ HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
    heavy: { provider: 'chatgpt', model: astra, thinkingLevel: 'high' },
  }, routes: { text: 'heavy' } }), HOMEVIEW_CHATGPT_DIR: dir,
    HOMEVIEW_PI_SESSION_DIR: join(root, 'sessions'), HOMEVIEW_MEMORY_DIR: join(root, 'memory'),
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_BROWSER_SOCKET: socket, HOMEVIEW_COMPUTER_USE: '1',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  t.after(() => run.close?.());
  const ask = (consoleAccess: boolean) => run({ version: 1, sessionId: 'web-console', principalId: 'owner',
    request: 'chat', text: 'test', consoleAccess }, AbortSignal.timeout(6000));
  await ask(false);
  await ask(true);
  await ask(false);
  assert.equal(shots, 1);
  assert.equal(requests.length, 4);
  const tools = (i: number) => JSON.stringify([requests[i].tools,
    requests[i].input.findLast((item: any) => item.type === 'additional_tools')]);
  assert.doesNotMatch(tools(0), /computer_use/);
  assert.match(tools(1), /mainland China/);
  // Responses retains historical tool definitions and announces removals in a developer message.
  assert.ok(requests[3].input.some((item: any) => item.role === 'developer'
    && /no longer available[\s\S]*- computer_use/.test(item.content)));
  assert.ok(JSON.stringify(requests[2].input).includes(data));
  assert.ok(!JSON.stringify(requests[3].input).includes(data));
  assert.ok(!(await readFile(join(root, 'sessions/owner.jsonl'), 'utf8')).includes(data));
});
