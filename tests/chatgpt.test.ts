import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ChatGPT } from '../src/chatgpt.js';
import { piRunner } from '../src/pi.js';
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

test('owner-only discovery, real Pi Responses stream, optional Astra and unchanged default', async t => {
  const root = await temporary(t);
  const dir = join(root, 'chatgpt');
  const seed = await ChatGPT.open(dir, async () => Response.json(sample), identity);
  await seed.finish(callback(seed));
  let requests = 0;
  let visible = true;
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
    if (requests === 2) {
      requests++;
      const error = { code: 'subscription_sharing_usage_limit_exceeded', message: 'quota exceeded' };
      const event = { type: 'response.failed', response: { status: 'failed', error } };
      return new Response('data: ' + JSON.stringify(event) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.model, astra);
    assert.equal(payload.store, false);
    assert.equal(payload.stream, true);
    assert.ok(!('max_output_tokens' in payload || 'temperature' in payload || 'previous_response_id' in payload));
    if (requests > 0) assert.ok(payload.input.some((i: any) => i.type === 'additional_tools'));
    requests++;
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
  const run = await piRunner({ HOMEVIEW_PI_PROVIDER: 'deepseek', HOMEVIEW_PI_MODEL: 'deepseek-flash',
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
  assert.equal(plain.chatgpt, undefined);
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
  assert.deepEqual(config.presets, plain.presets);
  assert.deepEqual(config.models.map((m: any) => m.id), ['deepseek/deepseek-flash', 'openai/' + astra, 'openai/future-model']);
  assert.deepEqual(config.models[1].thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  const send = (headers: HeadersInit) => local(base + '/v1/turn', { method: 'POST', headers,
    body: JSON.stringify({ version: 1, sessionId: 'web-console', request: 'chat', text: 'hello', replyModes: ['text'],
      model: 'openai/' + astra, thinkingLevel: 'high' }) });
  assert.equal((await send(ordinary)).status, 403);
  assert.equal((await send({ ...common, Authorization: 'Bearer ' + bearer })).status, 403);
  assert.equal(requests, 0);
  assert.equal(await run.subscription!.probe(), true);
  const answer = await send(owner);
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).text, 'OK');
  assert.equal(requests, 2);
  const limited = await send({ ...owner, Accept: 'text/event-stream' });
  assert.match(await limited.text(), /chatgpt_limit/);
  assert.equal(requests, 3);
  visible = false;
  assert.deepEqual((await bootstrap(owner)).models, plain.models);
  assert.equal((await send(owner)).status, 400);
  assert.equal(requests, 3);
});
