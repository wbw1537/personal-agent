import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChatGPT } from '../src/chatgpt.js';
import { piRunner } from '../src/pi.js';
import { AutomationStore } from '../src/automation.js';
import { chatGPTProvider } from '../src/chatgpt-models.js';
import { loadModelPool } from '../src/models.js';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { agentServer } from '../src/http.js';

async function temporary(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const astra = 'gpt-6.3-astra';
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

test('OAuth state, identity and scope checks, single-use pairing, registration reuse, refresh rotation', async t => {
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
  const proof = await account.finish('code=ok&state=' + params.get('state'));
  const owner = account.claim(proof);
  assert.ok(account.owns(owner));
  assert.equal(account.claim(proof), undefined);
  assert.equal((await stat(join(dir, 'connection.json'))).mode & 0o777, 0o600);
  const restored = await ChatGPT.open(dir, request, async () => subject);
  assert.ok(restored.owns(owner));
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

test('shared model discovery, owner-only resources, Pi Responses stream and heavy schedule renewal', async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  let requests = 0;
  let visible = true;
  let renew = false;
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
    if (requests > 0) assert.equal(payload.reasoning?.effort, 'high');
    assert.equal(payload.store, false);
    assert.equal(payload.stream, true);
    assert.ok(!('max_output_tokens' in payload || 'temperature' in payload || 'previous_response_id' in payload));
    if (requests > 0 && requests < 6) assert.ok(payload.input.some((i: any) => i.type === 'additional_tools'));
    requests++;
    if (renew) {
      renew = false;
      const item = { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'schedule_upsert',
        arguments: JSON.stringify({ ...schedule, runAt, enabled: true }) };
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
  const ordinary = { ...common, cookie: session.headers.get('set-cookie')!.split(';')[0]! };
  const proof = run.subscription!.account.pair();
  const pair = () => local(base + '/v1/console/chatgpt/pair',
    { method: 'POST', headers: ordinary, body: JSON.stringify({ proof }) });
  const paired = await pair();
  assert.equal(paired.status, 200);
  assert.equal((await pair()).status, 403);
  const planCookie = paired.headers.get('set-cookie')!;
  assert.match(planCookie, /HttpOnly; Secure; SameSite=Strict/);
  const owner = { ...ordinary, cookie: ordinary.cookie + '; ' + planCookie.split(';')[0] };
  const bootstrap = async (headers: HeadersInit) =>
    (await local(base + '/v1/console/bootstrap?refresh=1', { headers })).json();
  const plain = await bootstrap(ordinary);
  assert.equal(plain.chatgpt, 'connected');
  const config = await bootstrap(owner);
  assert.equal(config.runtimeOwner,true);
  assert.equal(plain.runtimeOwner,undefined);
  const endpoint=base+'/v1/console/runtime';
  const draft=await run.resources!.submit('agents/sample.json',{'agents/sample.json':JSON.stringify({
    instructions:'Summarize',description:'Reader',allowedTools:[]})},AbortSignal.timeout(5000));
  const body=JSON.stringify({id:draft.id,digest:draft.digest,action:'approve'});
  for(const headers of [ordinary,{...common,Authorization:'Bearer '+bearer}]) {
    assert.equal((await local(endpoint,{headers})).status,403);
    assert.equal((await local(endpoint,{method:'POST',body,headers})).status,403);
  }
  assert.equal((await local(endpoint,{method:'POST',body,headers:owner})).status,200);
  assert.equal((await local(endpoint,{method:'POST',body,headers:owner})).status,409);
  assert.deepEqual(config.routes, plain.routes);
  assert.deepEqual(plain.presets, config.presets);
  assert.deepEqual(plain.models, config.models);
  assert.deepEqual(config.presets.map((p: any) => p.alias), ['text', 'heavy']);
  assert.deepEqual(config.models.map((m: any) => m.id), ['deepseek/deepseek-flash', 'chatgpt/' + astra, 'chatgpt/future-model']);
  assert.deepEqual(config.models[1].thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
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
  visible = false;
  assert.deepEqual((await bootstrap(ordinary)).models.map((m: any) => m.id), ['deepseek/deepseek-flash']);
  assert.equal((await send(owner)).status, 400);
  assert.equal((await send(owner, 'heavy')).status, 400);
  assert.deepEqual((await bootstrap(owner)).presets.map((p: any) => p.alias), ['text']);
  await assert.rejects(run.runSubagent!(request, signal), { detail: 'chatgpt_unavailable' });
  assert.equal(requests, 9);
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
  assert.equal(pool.select('openai/' + astra).provider, 'openai');
  assert.equal(pool.routeForSubagent({}).alias, 'text');
  assert.equal(pool.routeForSubagent({ model: 'heavy', isTrigger: true }).model.provider, 'chatgpt');
  assert.equal(pool.resolveAlias('heavy').apiKey, '');
  await assert.rejects(pool.discoverCatalog(), /Reconnect/);
  await assert.rejects(load({ heavy: { ...heavy, apiKeyEnv: 'K' } }), /manages its own/);
  const configured = await load({ review: heavy }, { subagent: 'review' });
  assert.equal(configured.routeForSubagent({}).alias, 'review');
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
  assert.throws(() => store.upsertSchedule('owner', { ...schedule, model: 'bad alias' }), /Invalid model alias/);
});
