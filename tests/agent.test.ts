import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { turnInput } from '../src/contract.js';
import { audioFromEnv } from '../src/audio.js';
import { agentServer } from '../src/http.js';
import { fixtureRunner } from '../src/fixture.js';
import { formatTurnEnvelope, piRunner } from '../src/pi.js';
import { MemoryManager } from '../src/memory.js';
import { AgentTurnError } from '../src/turn.js';
import { TelemetryExporter } from '../src/telemetry.js';
import type { Runner } from '../src/contract.js';

const staticTools = ['get_surface_state', 'memory_forget', 'memory_profile', 'memory_search', 'memory_upsert',
  'present_scene', 'speak'];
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
  const health = await fetch('http://127.0.0.1:' + port + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ready' });
  assert.equal((await post(turn)).status, 401);
  assert.equal((await post({ ...turn, principalId: '../private' }, token)).status, 400);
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
    assert.deepEqual(available, [...staticTools, 'read_navidrome_health'].sort());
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
  t.after(() => run.close?.());
  const result = await run({ ...turn, request: 'temporary' }, AbortSignal.timeout(15_000));
  assert.equal(called, 1);
  assert.equal(result.text, '房间空气卡片已提交。');
  assert.match(result.scene?.xml ?? '', /model_card/);
});

test('principal mapping restores conversation and preserves isolation across restarts', async t => {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-agent-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const chat = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), staticTools);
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
    HOMEVIEW_PI_SESSION_DIR: directory, HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537' };
  const ask = (sessionId: string, text: string) => turnInput.parse({ version: 1, sessionId, request: 'chat', text });
  const first = await piRunner({ ...env, HOMEVIEW_DEFAULT_PRINCIPAL: undefined });
  await first(ask('wbw1537', 'Remember the synthetic marker demo-cerulean.'), AbortSignal.timeout(5000));
  await first.close!();
  const oldFile = createHash('sha256').update('wbw1537').digest('hex') + '.jsonl';
  await rename(join(directory, 'wbw1537.jsonl'), join(directory, oldFile));
  await rm(join(directory, '.legacy-sessions'), { recursive: true });

  const reopened = await piRunner(env);
  try {
    assert.equal((await reopened({ ...ask('legacy-alias', 'What was the marker?'), principalId: oldFile.slice(0, 64) },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
    for (const sessionId of ['owner-a', 'owner-b']) {
      assert.equal((await reopened(ask(sessionId, 'What was the marker?'), AbortSignal.timeout(5000))).text,
        'Found the synthetic marker.');
    }
    for (const sessionId of ['test-isolated', 'synthetic']) {
      assert.equal((await reopened(ask(sessionId, 'What was the marker?'), AbortSignal.timeout(5000))).text,
        'The synthetic marker is absent.');
    }
    assert.equal((await reopened({ ...ask('test-isolated', 'What was the marker?'), principalId: 'other_owner' },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
  } finally {
    await reopened.close!();
  }
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort(),
    [oldFile, 'other_owner.jsonl', 'synthetic.jsonl', 'test-isolated.jsonl', 'wbw1537.jsonl'].sort());
  const afterRestart = await piRunner(env);
  try {
    assert.equal((await afterRestart({ ...ask('legacy-alias', 'What was the marker?'), principalId: oldFile.slice(0, 64) },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
  } finally { await afterRestart.close!(); }
  const memory = await MemoryManager.open(env);
  try {
    assert.deepEqual(memory.store('wbw1537').search('cerulean', { include_transcripts: true }).transcripts
      .map(item => [item.role, item.text]), [['user', 'Remember the synthetic marker demo-cerulean.']]);
    assert.equal(memory.store('wbw1537').search('Found the synthetic marker.', { include_transcripts: true }).transcripts.length, 3);
    assert.equal(memory.store('other_owner').search('cerulean', { include_transcripts: true }).transcripts.length, 0);
  } finally { memory.close(); }

  const transcript = (await readFile(join(directory, 'wbw1537.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const userId = transcript.find(entry => entry.message?.role === 'user').id;
  const verification = await MemoryManager.open(env);
  try {
    assert.equal(verification.store('wbw1537').search('cerulean', { include_transcripts: true }).transcripts[0]?.entry_id, userId);
  } finally { verification.close(); }
});

type ModelRequest = {
  messages: { role: string; content: string | { type: string; text: string }[] }[];
  tools: { function: { name: string } }[];
};

async function readJson(req: AsyncIterable<Buffer>) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function streamReply(res: import('node:http').ServerResponse, content?: string, calls?: { name: string; args: object }[],
  usage = { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38, prompt_tokens_details: { cached_tokens: 12 } }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (choices: unknown[], stats?: object) => res.write('data: ' + JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices, usage: stats,
  }) + '\n\n');
  send([{ index: 0, delta: { role: 'assistant', content, tool_calls: calls?.map(({ name, args }, index) => ({
    index, id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) }, finish_reason: null }]);
  send([{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }]);
  send([], usage);
  res.end('data: [DONE]\n\n');
}

const modelEnv = (port: number) => ({
  HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture', HOMEVIEW_PI_API_KEY: 'fixture-model-key',
  HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + port + '/v1',
});
const plainText = (content: ModelRequest['messages'][number]['content']) =>
  typeof content === 'string' ? content : content?.map(part => part.text).join('') ?? '';
const latestUser = ({ messages }: ModelRequest) =>
  plainText(messages.findLast(message => message.role === 'user')!.content);

function postTurn(port: number, data: object, signal?: AbortSignal) {
  return fetch('http://127.0.0.1:' + port + '/v1/turn', { method: 'POST', signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...turn, ...data }) });
}

function latch() {
  return Promise.withResolvers<void>();
}

test('the model sees a byte-stable prefix and runtime guards honor each delivery mode', async t => {
  const requests: ModelRequest[] = [];
  const provider = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role !== 'user') return streamReply(res, '收到。');
    streamReply(res, undefined, [
      { name: 'present_scene', args: { xml: '<Scene id="guard_test"/>' } },
      { name: 'speak', args: { text: '说话测试' } },
      { name: 'get_surface_state', args: {} },
    ]);
  });
  const port = await listen(provider);
  t.after(() => provider.close());
  const run = await piRunner({ ...modelEnv(port), HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537', HOMEVIEW_TIMEZONE: 'Asia/Shanghai' });
  t.after(() => run.close?.());
  const ask = (options: object) => run(turnInput.parse({ ...turn, ...options, state: {
    'air.co2': { source: 'mock', observedAt: 1, value: 842 },
  } }), AbortSignal.timeout(5000));
  assert.deepEqual(await ask({ request: 'chat', inputMode: 'text', replyModes: ['text'], originSurfaceId: 'first-screen' }),
    { version: 1, text: '收到。' });
  const temporary = await ask({ request: 'temporary', inputMode: 'speech', replyModes: ['text', 'speech'],
    originSurfaceId: 'second-screen', timezone: 'America/New_York' });
  assert.equal(temporary.speech, '说话测试');
  assert.match(temporary.scene?.xml ?? '', /guard_test/);
  const preview = await ask({ request: 'preview', replyModes: ['text'], originSurfaceId: 'third-screen', timezone: 'Bogus/Zone' });
  assert.equal(preview.speech, undefined);
  assert.ok(preview.scene);
  assert.equal(requests.length, 6);
  const prefix = (request: ModelRequest) => JSON.stringify({
    system: request.messages.filter(message => message.role === 'system'), tools: request.tools,
  });
  for (const request of requests) assert.equal(prefix(request), prefix(requests[0]!));
  assert.deepEqual(requests[0]?.tools.map(tool => tool.function.name).sort(), staticTools);
  assert.match(latestUser(requests[0]!), /<turn_meta>\ntime: .*\+08:00 .*\ntimezone: Asia\/Shanghai\nprincipal: wbw1537\nsource: homeview:first-screen\nkind: user_turn\ninput_mode: text\nreply_modes: text\nscene_mode: none\n<\/turn_meta>/);
  assert.match(latestUser(requests[2]!), /timezone: America\/New_York[\s\S]*homeview:second-screen\nkind: user_turn\ninput_mode: speech\nreply_modes: text,speech,scene\nscene_mode: temporary/);
  assert.match(latestUser(requests[4]!), /timezone: Asia\/Shanghai[\s\S]*homeview:third-screen[\s\S]*scene_mode: pinned/);
  const toolResults = (index: number) => requests[index]!.messages.filter(message => message.role === 'tool');
  assert.deepEqual(toolResults(1).map(message => plainText(message.content)), [
    'Scene delivery is unavailable in chat.', 'Speech is unavailable for this turn.', '{}',
  ]);
  assert(toolResults(3).some(message => /842/.test(plainText(message.content))));
});

test('time envelope handles DST, fractional offsets, and invalid defaults', () => {
  const now = new Date('2026-11-23T12:25:00Z');
  const input = turnInput.parse({ ...turn, timezone: 'not/a_zone' });
  assert.match(formatTurnEnvelope(input, 'wbw1537', 'invalid', now), /2026-11-23T20:25:00\+08:00 \(Mon, evening\)/);
  assert.match(formatTurnEnvelope({ ...input, timezone: 'America/New_York' }, 'wbw1537', undefined,
    new Date('2026-07-04T03:10:00Z')), /2026-07-03T23:10:00-04:00 \(Fri, night\)/);
  assert.match(formatTurnEnvelope(input, 'wbw1537', 'Asia/Kathmandu', now), /2026-11-23T18:10:00\+05:45/);
  assert.match(formatTurnEnvelope({ ...input, timezone: '+01:00' }, 'wbw1537', 'Asia/Shanghai', now),
    /2026-11-23T20:25:00\+08:00/);
});

test('legacy session IDs mapped to one principal queue through HTTP and receive distinct outputs', async t => {
  const firstStarted = latch();
  const releaseFirst = latch();
  const order: string[] = [];
  const model = createServer(async (req, res) => {
    const user = latestUser(await readJson(req)).split('\n').at(-1)!;
    order.push(user);
    if (user === 'first') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    streamReply(res, 'reply to ' + user);
  });
  t.after(() => { releaseFirst.resolve(); model.closeAllConnections(); model.close(); });
  const run = await piRunner({ ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  const secondQueued = latch();
  const principalId = run.principalId!;
  run.principalId = input => {
    if (input.text === 'second') secondQueued.resolve();
    return principalId(input);
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const first = postTurn(port, { request: 'chat', sessionId: 'legacy-a', text: 'first' }, signal);
  await Promise.race([firstStarted.promise, first]);
  const second = postTurn(port, { request: 'chat', sessionId: 'legacy-b', text: 'second' }, signal);
  await Promise.race([secondQueued.promise, second]);
  assert.deepEqual(order, ['first']);
  releaseFirst.resolve();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.deepEqual((await Promise.all(responses.map(response => response.json()))).map(output => output.text),
    ['reply to first', 'reply to second']);
  assert.deepEqual(order, ['first', 'second']);
});

test('Pi steering resolves both HTTP callers and switches source, speech, and scene at delivery', async t => {
  const firstStarted = latch();
  const steered = latch();
  const release = latch();
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const provider = await readJson(req) as ModelRequest;
    const user = latestUser(provider);
    requests.push(user);
    if (user.endsWith('initial')) {
      firstStarted.resolve();
      await release.promise;
      // Pi would normally call the model again after this tool. The queued
      // steering message enters that cycle, so this caller has no final text.
      return streamReply(res, undefined, [{ name: 'get_surface_state', args: {} }]);
    }
    if (provider.messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [
        { name: 'speak', args: { text: 'new speech' } },
        { name: 'present_scene', args: { xml: '<Scene id="new"/>' } },
      ]);
    }
    streamReply(res, 'new reply');
  });
  t.after(() => { release.resolve(); model.closeAllConnections(); model.close(); });
  const run = await piRunner(modelEnv(await listen(model)));
  const steer = run.steer!;
  run.steer = (input, signal) => {
    const accepted = steer(input, signal);
    if (accepted) steered.resolve();
    return accepted;
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const first = postTurn(port, { request: 'chat', text: 'initial', originSurfaceId: 'old-screen', replyModes: ['text'] }, signal);
  await Promise.race([firstStarted.promise, first]);
  const second = postTurn(port, { request: 'temporary', interrupt: true, text: 'interrupt',
    originSurfaceId: 'new-screen', replyModes: ['text', 'speech'] }, signal);
  await Promise.race([steered.promise, second]);
  release.resolve();
  const [oldResponse, newResponse] = await Promise.all([first, second]);
  assert.equal(oldResponse.status, 200);
  assert.equal(newResponse.status, 200);
  assert.deepEqual(await oldResponse.json(), { version: 1, text: 'Turn superseded by a newer request.' });
  assert.deepEqual(await newResponse.json(), { version: 1, text: 'new reply', speech: 'new speech',
    scene: { xml: '<Scene id="new"/>' } });
  assert.equal(requests.length, 3);
  assert.match(requests[0]!, /source: homeview:old-screen/);
  assert.match(requests[1]!, /source: homeview:new-screen/);
});

test('a queued HTTP disconnect is logged and never executes', async t => {
  const starting = latch();
  const queued = latch();
  const disconnected = latch();
  const release = latch();
  const called: string[] = [];
  const log = t.mock.method(console, 'error', () => disconnected.resolve());
  const run: Runner = async input => {
    called.push(input.text);
    starting.resolve();
    await release.promise;
    return { version: 1, text: input.text };
  };
  run.principalId = input => {
    if (input.text === 'queued') queued.resolve();
    return 'owner';
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
  const first = postTurn(port, { text: 'active' }, AbortSignal.timeout(5000));
  await Promise.race([starting.promise, first]);
  const stop = new AbortController();
  const second = postTurn(port, { text: 'queued' }, AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
  await Promise.race([queued.promise, second]);
  stop.abort();
  await assert.rejects(second, { name: 'AbortError' });
  await disconnected.promise;
  release.resolve();
  assert.equal((await first).status, 200);
  assert.deepEqual(called, ['active']);
  assert.equal(JSON.parse(String(log.mock.calls[0]?.arguments[0])).status, 499);
});

test('turn errors map to safe status bodies and structured logs', async t => {
  const privateText = 'fixture client text and hidden detail';
  const log = t.mock.method(console, 'error', () => {});
  const run: Runner = async input => {
    if (input.text === privateText) throw new Error('internal stack and ' + privateText);
    throw new AgentTurnError(input.text as AgentTurnError['category']);
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => server.close());
  for (const [input, category, status, label] of [
    [privateText, 'model_error', 502, 'Agent model unavailable'],
    ['tool_budget_exceeded', 'tool_budget_exceeded', 502, 'Agent model unavailable'],
    ['empty_turn', 'empty_turn', 502, 'Agent model unavailable'],
    ['timeout', 'timeout', 504, 'Agent model unavailable'],
    ['capacity', 'capacity', 429, 'Agent busy'],
    ['aborted', 'aborted', 499, 'Agent model unavailable'],
  ] as const) {
    const response = await postTurn(port, { text: input, principalId: 'owner' });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: label });
    const logged = String(log.mock.calls.at(-1)?.arguments[0]);
    assert.doesNotMatch(logged, /hidden detail|internal stack|fixture-internal-token/);
    const { durationMs, ...data } = JSON.parse(logged);
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
    assert.deepEqual(data, { event: 'turn_error', category, status, principalId: 'owner' });
  }
});

type ExportedSpan = {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  status?: { code: number };
};
const attrs = (span: ExportedSpan) => Object.fromEntries(span.attributes
  .map(({ key, value }) => [key, Object.values(value)[0]]));
async function collectSpans(t: import('node:test').TestContext) {
  const spans: ExportedSpan[] = [];
  const endpoint = createServer(async (req, res) => {
    assert.equal(req.url, '/api/public/otel/v1/traces');
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('pk-fixture:sk-fixture').toString('base64'));
    const payload = await readJson(req);
    const [{ resource, scopeSpans }] = payload.resourceSpans;
    assert.deepEqual(resource.attributes, [{ key: 'service.name', value: { stringValue: 'homeview-agent' } }]);
    assert.equal(scopeSpans[0].scope.name, 'homeview-agent');
    spans.push(...scopeSpans[0].spans);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  const port = await listen(endpoint);
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const waitFor = async (condition: () => boolean) => {
    for (let attempts = 0; attempts < 400 && !condition(); attempts++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert(condition(), 'expected OTLP spans to be exported');
  };
  return { spans, waitFor, env: { HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + port + '/api/public/otel/v1/traces',
    HOMEVIEW_LANGFUSE_AUTH: 'pk-fixture:sk-fixture' } };
}

test('Langfuse OTLP exports trace, generations with cache and TTFT, and redacted tools', async t => {
  const collector = await collectSpans(t);
  const model = createServer(async (req, res) => {
    const { messages } = await readJson(req) as ModelRequest;
    if (messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [{ name: 'speak', args: { text: 'secret fixture spoken content' } }]);
    }
    streamReply(res, 'private answer');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...collector.env });
  const server = agentServer(run, token);
  t.after(() => server.close());
  const response = await postTurn(await listen(server), { request: 'chat', principalId: 'house_owner', text: 'private question' });
  assert.equal(response.status, 200);
  await collector.waitFor(() => collector.spans.length === 4);
  const [root] = collector.spans.filter(span => span.name === 'turn');
  assert.ok(root);
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.match(root.spanId, /^[a-f0-9]{16}$/);
  assert.equal(root.parentSpanId, undefined);
  assert.equal(attrs(root)['langfuse.user.id'], 'house_owner');
  assert.equal(attrs(root)['langfuse.session.id'], 'house_owner');
  assert.equal(JSON.parse(String(attrs(root)['langfuse.observation.output'])).speech, true);
  for (const child of collector.spans.filter(span => span !== root)) {
    assert.equal(child.traceId, root.traceId);
    assert.equal(child.parentSpanId, root.spanId);
    assert.ok(BigInt(child.endTimeUnixNano) >= BigInt(child.startTimeUnixNano));
  }
  const generations = collector.spans.filter(span => span.name === 'generation');
  assert.equal(generations.length, 2);
  for (const generation of generations) {
    const a = attrs(generation);
    assert.equal(a['langfuse.observation.type'], 'generation');
    assert.equal(a['gen_ai.request.model'], 'fixture');
    assert.equal(a['gen_ai.usage.input_tokens'], '30');
    assert.equal(a['gen_ai.usage.output_tokens'], '8');
    assert.equal(a['gen_ai.usage.cache_read_input_tokens'], '12');
    assert.deepEqual(JSON.parse(String(a['langfuse.observation.usage_details'])), {
      input: 18, cache_read_input_tokens: 12, output: 8, total: 38,
    });
    assert.ok(Number(a.ttftMs) >= 0);
  }
  const tool = collector.spans.find(span => span.name === 'tool')!;
  assert.equal(attrs(tool).toolName, 'speak');
  assert.equal(attrs(tool).isError, false);
  assert.ok(Number(attrs(tool).durationMs) >= 0);
  assert.deepEqual(JSON.parse(String(attrs(tool)['langfuse.observation.input'])), { text: '[redacted]' });
  assert.doesNotMatch(JSON.stringify(collector.spans), /private question|private answer|secret fixture|sk-fixture/);
});

test('Langfuse 500, refused, and hanging collector requests never delay successful turns', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const model = createServer(async (req, res) => { await readJson(req); streamReply(res, 'reply'); });
  const provider = await listen(model);
  t.after(() => model.close());
  const failing = createServer(async (req, res) => { await readJson(req); res.writeHead(500).end(); });
  const failed = await listen(failing);
  t.after(() => failing.close());
  const refusedServer = createServer();
  const refused = await listen(refusedServer);
  const closed = once(refusedServer, 'close');
  refusedServer.close();
  await closed;
  const hangingStarted = latch();
  const hangingClosed = latch();
  const hanging = createServer(async (req, res) => {
    await readJson(req);
    assert.equal(req.headers.authorization, 'Basic fixture-already-encoded');
    res.once('close', hangingClosed.resolve);
    hangingStarted.resolve();
  });
  const hung = await listen(hanging);
  t.after(() => { hanging.closeAllConnections(); hanging.close(); });
  for (const endpoint of [failed, refused, hung]) {
    const run = await piRunner({ ...modelEnv(provider), HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + endpoint,
      HOMEVIEW_LANGFUSE_AUTH: 'Basic fixture-already-encoded' });
    const server = agentServer(run, token);
    const port = await listen(server);
    t.after(() => server.close());
    const response = await postTurn(port, { request: 'chat' }, AbortSignal.timeout(1500));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, 'reply');
  }
  await hangingStarted.promise;
  await hangingClosed.promise;
  assert(warn.mock.calls.length >= 1);
  for (const { arguments: args } of warn.mock.calls) assert.deepEqual(args, ['Langfuse telemetry export failed']);
});

test('Pi auto-compaction distills durable memories, saves a personal timeline, and keeps discarded text searchable', async t => {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-compaction-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const collector = await collectSpans(t);
  const huge = 'Recent conversation about the garden. '.repeat(2300);
  const timeline = 'Personal timeline: may plant basil and prefers meals without cilantro.';
  const updatedTimeline = 'Personal timeline update: basil planting remains open.';
  let distillations = 0;
  let summaries = 0;
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    const system = request.messages.filter(message => message.role === 'system').map(message => plainText(message.content)).join('\n');
    const user = latestUser(request);
    if (/Distill new durable memories/.test(system)) {
      const input = JSON.parse(user);
      distillations++;
      if (distillations === 2) return streamReply(res, 'malformed extraction');
      assert.match(input.conversation, /不要放香菜/);
      assert.ok(input.existingKeys.includes('forgotten_device'));
      return streamReply(res, JSON.stringify([
        { category: 'preference', key: 'cilantro', content: '晚饭不要放香菜。' },
        { category: 'preference', key: 'cilantro', content: 'Duplicate must not replace the first value.' },
        { category: 'device_note', key: 'forgotten_device', content: 'An old note must remain forgotten.' },
        { category: 'invalid', key: 'bad', content: 'invalid entry' },
      ]));
    }
    if (/personal-assistant timeline summary/.test(system)) {
      const input = JSON.parse(user);
      summaries++;
      assert.match(input.profile, /Enjoys gardening/);
      assert.match(input.recentThread, /garden/);
      if (summaries === 2) {
        assert.equal(input.previousSummary, timeline);
        return streamReply(res, updatedTimeline);
      }
      assert.match(input.conversation, /不要放香菜/);
      return streamReply(res, timeline);
    }
    if (user.endsWith('Discuss the garden') || user.endsWith('Discuss another garden')) {
      return streamReply(res, huge, undefined, { prompt_tokens: 22000, completion_tokens: 3000,
        total_tokens: 25000, prompt_tokens_details: { cached_tokens: 0 } });
    }
    if (user.endsWith('Continue')) {
      assert.match(JSON.stringify(request.messages), /Personal timeline/);
      assert.doesNotMatch(JSON.stringify(request.messages), /discarded-transcript-marker/);
    }
    if (user.endsWith('Continue again')) assert.match(JSON.stringify(request.messages), /basil planting remains open/);
    streamReply(res, 'Acknowledged.');
  });
  const port = await listen(model);
  t.after(() => { model.closeAllConnections(); model.close(); });
  const env = { ...modelEnv(port), ...collector.env, HOMEVIEW_PI_SESSION_DIR: directory };
  const setup = await MemoryManager.open(env);
  try {
    const store = setup.store('test-compact');
    store.updateProfile('Enjoys gardening');
    store.upsert({ category: 'device_note', key: 'forgotten_device', content: 'Old device configuration' });
    store.forget('forgotten_device');
  } finally { setup.close(); }

  const run = await piRunner(env);
  try {
    const ask = (text: string) => run(turnInput.parse({ ...turn, sessionId: 'test-compact', request: 'chat', text }),
      AbortSignal.timeout(8000));
    await ask('discarded-transcript-marker 晚饭不要放香菜。');
    await ask('Discuss the garden');
    const result = await ask('Continue');
    assert.equal(result.text, 'Acknowledged.');
    await ask('Discuss another garden');
    assert.equal((await ask('Continue again')).text, 'Acknowledged.');
  } finally { await run.close?.(); }

  assert.equal(distillations, 2);
  assert.equal(summaries, 2);
  const contents = await readFile(join(directory, 'test-compact.jsonl'), 'utf8');
  const entries = contents.trim().split('\n').map(line => JSON.parse(line));
  const [checkpoint, updated] = entries.filter(entry => entry.type === 'compaction');
  assert.equal(checkpoint.summary, timeline);
  assert.equal(checkpoint.details.extractedMemoriesCount, 1);
  assert.ok(checkpoint.tokensBefore > 0);
  assert.ok(entries.some(entry => entry.id === checkpoint.firstKeptEntryId));
  assert.equal(updated.summary, updatedTimeline);
  assert.equal(updated.details.extractedMemoriesCount, 0);
  const memory = await MemoryManager.open(env);
  try {
    const store = memory.store('test-compact');
    assert.equal(store.search('香菜').memories[0]?.content, '晚饭不要放香菜。');
    assert.equal(store.search('forgotten_device').memories.length, 0);
    assert.equal(store.search('invalid entry').memories.length, 0);
    assert.equal(store.search('discarded-transcript-marker', { include_transcripts: true }).transcripts[0]?.role, 'user');
  } finally { memory.close(); }
  await collector.waitFor(() => collector.spans.some(span => span.name === 'compaction'));
  const span = collector.spans.find(span => span.name === 'compaction')!;
  assert.equal(attrs(span).reason, 'threshold');
  assert.equal(attrs(span).tokensBefore, String(checkpoint.tokensBefore));
  assert.equal(attrs(span).extractedMemoriesCount, '1');
});

test('a failed steered delivery preserves the earlier answer and releases the mailbox', { timeout: 10_000 }, async t => {
  const firstStarted = latch();
  const steered = latch();
  const release = latch();
  const model = createServer(async (req, res) => {
    const input = latestUser(await readJson(req)).split('\n').at(-1);
    if (input === 'initial') {
      firstStarted.resolve();
      await release.promise;
      return streamReply(res, 'initial answer');
    }
    streamReply(res, input === 'interrupt' ? undefined : 'follow-up answer');
  });
  t.after(() => { release.resolve(); model.closeAllConnections(); model.close(); });
  const run = await piRunner(modelEnv(await listen(model)));
  const steer = run.steer!;
  run.steer = (input, signal) => {
    const accepted = steer(input, signal);
    if (accepted) steered.resolve();
    return accepted;
  };
  const log = t.mock.method(console, 'error', () => {});
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const first = postTurn(port, { request: 'chat', text: 'initial' }, signal);
  await Promise.race([firstStarted.promise, first]);
  const second = postTurn(port, { request: 'chat', interrupt: true, text: 'interrupt' }, signal);
  await Promise.race([steered.promise, second]);
  release.resolve();
  const [initial, interrupted] = await Promise.all([first, second]);
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).text, 'initial answer');
  assert.equal(interrupted.status, 502);
  assert.equal(JSON.parse(String(log.mock.calls[0]?.arguments[0])).category, 'empty_turn');
  const followup = await postTurn(port, { request: 'chat', text: 'follow-up' }, signal);
  assert.equal(followup.status, 200);
  assert.equal((await followup.json()).text, 'follow-up answer');
});

test('a tool budget failure is categorized and marks the root telemetry span as an error', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const collector = await collectSpans(t);
  const model = createServer(async (req, res) => {
    await readJson(req);
    streamReply(res, undefined, [{ name: 'get_surface_state', args: {} }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...collector.env });
  const server = agentServer(run, token);
  t.after(() => server.close());
  const response = await postTurn(await listen(server), { request: 'chat' }, AbortSignal.timeout(5000));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'Agent model unavailable' });
  assert.equal(JSON.parse(String(log.mock.calls[0]?.arguments[0])).category, 'tool_budget_exceeded');
  await collector.waitFor(() => collector.spans.some(span => span.name === 'turn'));
  const root = collector.spans.find(span => span.name === 'turn')!;
  assert.deepEqual(root.status, { code: 2 });
  assert.equal(attrs(root)['langfuse.observation.level'], 'ERROR');
  assert.equal(attrs(root)['error.type'], 'tool_budget_exceeded');
});

test('telemetry keeps at most 128 spans queued or in flight and rate-limits failed exports', { timeout: 10_000 }, async t => {
  assert.equal(await TelemetryExporter.fromEnv({ HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:1' }), undefined);
  const warn = t.mock.method(console, 'warn', () => {});
  const sent = [latch(), latch()];
  const reply = [latch(), latch()];
  const received: number[] = [];
  const endpoint = createServer(async (req, res) => {
    const payload = await readJson(req);
    const index = received.push(payload.resourceSpans[0].scopeSpans[0].spans.length) - 1;
    sent[index]?.resolve();
    await reply[index]?.promise;
    res.writeHead(500).end();
  });
  const port = await listen(endpoint);
  t.after(() => {
    for (const gate of reply) gate.resolve();
    endpoint.closeAllConnections();
    endpoint.close();
  });
  const exporter = await TelemetryExporter.fromEnv({ HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + port,
    HOMEVIEW_LANGFUSE_AUTH: 'fixture-auth' });
  assert.ok(exporter);
  exporter.start('test', {}).end();
  await sent[0]!.promise;
  for (let i = 0; i < 150; i++) exporter.start('test', {}).end();
  reply[0]!.resolve();
  await sent[1]!.promise;
  assert.deepEqual(received, [1, 127]);
  reply[1]!.resolve();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(warn.mock.calls.length, 1);
});
