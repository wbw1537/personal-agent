import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { turnInput } from '../src/contract.js';
import { audioFromEnv } from '../src/audio.js';
import { agentServer } from '../src/http.js';
import { fixtureRunner } from '../src/fixture.js';
import { piRunner } from '../src/pi.js';

const token = 'fixture-internal-token-test-only';
const turn = { version: 1, sessionId: 'desk-main', text: '客厅空气怎么样？', request: 'preview', state: {} } as const;
async function listen(server: ReturnType<typeof createServer>, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
test('validates bearer and input, then returns the fixture XML', async t => {
  const server = agentServer(fixtureRunner, token);
  const port = await listen(server);
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + port + '/v1/turn';
  function post(body: unknown, bearer?: string) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
    body: JSON.stringify(body) });
  }
  assert.equal((await post(turn)).status, 401);
  assert.equal((await post({ ...turn, text: '' }, token)).status, 400);
  const response = await post(turn, token);
  assert.equal(response.status, 200);
  assert.match((await response.json()).scene.xml, /mode="pinned"/);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/v1/audio/speech', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
  })).status, 503);
});

test('proxies authenticated audio to the private gateway without running a turn', async t => {
  const gatewayToken = 'fixture-dedicated-gateway-token';
  const paths: string[] = [];
  const gateway = createServer(async (req, res) => {
    paths.push(req.url!);
    assert.equal(req.headers.authorization, 'Bearer ' + gatewayToken);
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/audio/transcriptions') {
      assert.match(req.headers['content-type'] ?? '', /^multipart\/form-data; boundary=/);
      assert.match(body, /fixture recording/);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"text":"你好"}');
    }
    assert.equal(JSON.parse(body).input, '你好');
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('fixture audio');
  });
  const gatewayPort = await listen(gateway);
  t.after(() => gateway.close());
  const proxy = await audioFromEnv({ HOMEVIEW_VOICE_GATEWAY_URL: 'http://127.0.0.1:' + gatewayPort,
    HOMEVIEW_VOICE_GATEWAY_TOKEN: gatewayToken });
  const server = agentServer(() => { throw new Error('Audio routes must skip the Pi runner'); }, token, proxy);
  const port = await listen(server);
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + port;
  const auth = { Authorization: 'Bearer ' + token };
  const stt = new FormData();
  stt.append('file', new Blob(['fixture recording']), 'recording.webm');
  assert.equal((await fetch(base + '/v1/audio/transcriptions', { method: 'POST', body: stt })).status, 401);
  const response = await fetch(base + '/v1/audio/transcriptions', { method: 'POST', headers: auth, body: stt });
  assert.deepEqual(await response.json(), { text: '你好' });
  const speechHeaders = { ...auth, 'Content-Type': 'application/json' };
  const speech = await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders,
    body: JSON.stringify({ model: 'homeview-tts', voice: 'default', input: '你好' }) });
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
  assert.equal(await speech.text(), 'fixture audio');
  assert.equal((await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders, body: ' '.repeat(16_385) })).status, 413);
  assert.deepEqual(paths, ['/v1/audio/transcriptions', '/v1/audio/speech']);
  gateway.close();
  assert.equal((await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders, body: '{}' })).status, 502);
});

test('real Pi SDK executes only approved tools against local model and MCP fixtures', async t => {
  let called = 0;
  const tools = new McpServer({ name: 'fixture', version: '1.0.0' });
  tools.registerTool('probe_http_target', { inputSchema: { target: z.literal('navidrome') } }, ({ target }) => {
    called++;
    assert.equal(target, 'navidrome');
    return { content: [{ type: 'text', text: '200 HTTP mock' }] };
  });
  tools.registerTool('mutate', {}, () => { throw new Error('Mutation must not be invoked'); });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true });
  await tools.connect(transport);
  const mcp = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-mcp-token');
    void transport.handleRequest(req, res);
  });
  const mcpPort = await listen(mcp);
  t.after(async () => { await tools.close(); mcp.close(); });
  const chat = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.match(req.headers.authorization ?? '', /fixture-model-key/);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools: registered, messages } = JSON.parse(body);
    const available = registered.map((tool: { function: { name: string } }) => tool.function.name).sort();
    assert.deepEqual(available, ['get_surface_state', 'present_scene', 'read_navidrome_health', 'speak']);
    const hadRead = messages.some((message: { content?: unknown }) => JSON.stringify(message.content).includes('200 HTTP mock'));
    const hadScene = messages.some((message: { content?: unknown }) => JSON.stringify(message.content).includes('Scene submitted'));
    const reply = hadScene ? { content: '房间空气卡片已提交。' } : {
      tool_calls: [{ index: 0, id: hadRead ? 'call_scene' : 'call_read', type: 'function', function: hadRead
        ? { name: 'present_scene', arguments: JSON.stringify({ xml: '<Scene id="model_card" mode="temporary"/>', ttlSeconds: 12 }) }
        : { name: 'read_navidrome_health', arguments: '{}' } }],
    };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta: unknown, finish_reason: string | null) => res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
      choices: [{ index: 0, delta, finish_reason }],
    }) + '\n\n');
    send({ role: 'assistant', ...reply }, null);
    send({}, hadScene ? 'stop' : 'tool_calls');
    res.end('data: [DONE]\n\n');
  });
  const chatPort = await listen(chat);
  t.after(() => chat.close());
  const run = await piRunner({ HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + chatPort + '/v1',
    HOMEVIEW_MCP_WINDMILL_URL: 'http://127.0.0.1:' + mcpPort + '/mcp', HOMEVIEW_MCP_WINDMILL_TOKEN: 'fixture-mcp-token' });
  const result = await run({ ...turn, request: 'temporary' }, AbortSignal.timeout(15_000));
  assert.equal(called, 1);
  assert.equal(result.text, '房间空气卡片已提交。');
  assert.match(result.scene?.xml ?? '', /model_card/);
});

test('plain chat restores the same conversation without exposing Surface tools', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-agent-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const chat = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name), ['speak']);
    const content = messages.some((message: { role: string; content: unknown }) =>
      message.role === 'user' && JSON.stringify(message.content).includes('demo-cerulean'))
      ? 'Found the synthetic marker.' : 'The synthetic marker is absent.';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const port = await listen(chat);
  t.after(() => chat.close());
  const env = { HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + port + '/v1',
    HOMEVIEW_PI_SESSION_DIR: directory };
  const ask = (sessionId: string, text: string) => turnInput.parse({ version: 1, sessionId, request: 'chat', text });
  const first = await piRunner(env);
  await first(ask('owner-a', 'Remember the synthetic marker demo-cerulean.'), AbortSignal.timeout(5000));
  assert.equal((await readdir(directory)).filter(name => name.endsWith('.jsonl')).length, 1);

  const reopened = await piRunner(env);
  assert.equal((await reopened(ask('owner-a', 'What was the marker?'), AbortSignal.timeout(5000))).text,
    'Found the synthetic marker.');
  assert.equal((await reopened(ask('owner-b', 'What was the marker?'), AbortSignal.timeout(5000))).text,
    'The synthetic marker is absent.');
});

test('the current turn changes its delivery prompt and available speech tool', async t => {
  const requests: { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] }[] = [];
  const provider = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: '收到。' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const port = await listen(provider);
  t.after(() => provider.close());
  const run = await piRunner({ HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + port + '/v1' });
  const ask = (inputMode: 'text' | 'speech', replyModes: ('text' | 'speech')[], originSurfaceId: string) =>
    run(turnInput.parse({ ...turn, request: 'chat', inputMode, replyModes, originSurfaceId }), AbortSignal.timeout(5000));
  await ask('text', ['speech'], 'first-screen');
  await ask('speech', ['text'], 'second-screen');
  const system = (index: number) => JSON.stringify(requests[index]?.messages.filter(message => message.role === 'system'));
  assert.deepEqual(requests[0]?.tools?.map(tool => tool.function.name), ['speak']);
  assert.match(system(0), /Origin surface: first-screen.*Input mode: text.*client can read aloud/);
  assert.equal(requests[1]?.tools?.length ?? 0, 0);
  assert.match(system(1), /Origin surface: second-screen.*Input mode: speech.*displayed as text/);
  assert.doesNotMatch(system(1), /first-screen|client can read aloud/);
});
