import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { A2UI_BASIC_CATALOG_ID, type A2uiAgentMessage } from '../src/a2ui.js';
import { audioFromEnv } from '../src/audio.js';
import type { Runner, TurnEventListener } from '../src/contract.js';
import { agentServer, parseSseTurnTimeoutMs } from '../src/http.js';
import { piRunner } from '../src/pi.js';
import { OrderedSpeechPipeline, SentenceSplitter } from '../src/speech-pipeline.js';
import type { SpeechChunk, SpeechSynthesizer } from '../src/speech-pipeline.js';
import { AgentTurnError } from '../src/turn.js';

const token = 'streaming-fixture-agent-token';
const gatewayToken = 'streaming-fixture-gateway-token';
const auth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
const turn = { version: 1, sessionId: 'test-streaming', text: 'hello', request: 'temporary' };

function visual(surfaceId: string): A2uiAgentMessage[] {
  return [{ version: '1.0', createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID,
    components: [{ id: 'root', component: 'Text', text: 'Fixture view' }] } }];
}

async function listen(t: TestContext, server: Server) {
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function readJson(req: AsyncIterable<Buffer>) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

const gate = () => Promise.withResolvers<void>();
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const audioReply = (text: string) => ({ mime: 'audio/mpeg' as const, data: Buffer.from(text) });

function split(...deltas: string[]) {
  const output: string[] = [];
  const splitter = new SentenceSplitter(text => output.push(text));
  for (const delta of deltas) splitter.push(delta);
  splitter.flush();
  return output;
}

test('sentence splitting sanitizes Markdown, code fences and URLs across model deltas', () => {
  const chunks: string[] = [];
  const splitter = new SentenceSplitter(text => chunks.push(text));
  for (const char of '# **A helpful heading**  \r\n- Say __hello__ to `reader`.  * Goodbye now! ' +
    '这是一个完整的句子。这样说可以吗？现在继续前进；最后给你答案！\n1. See https://example.test/a and http://example.test/b for more. \n' +
    '```js\nconsole.log("do not speak");\n```\n  好的') splitter.push(char);
  assert.deepEqual(chunks, [
    'A helpful heading', 'Say hello to reader.', 'Goodbye now!', '这是一个完整的句子。', '这样说可以吗？',
    '现在继续前进；', '最后给你答案！', 'See and for more.',
  ]);
  splitter.flush();
  assert.equal(chunks.at(-1), '好的');
  assert.deepEqual(split('小。', '这是下一条短句！', 'The value is 3.', '14 today? ', 'The next line  ', '\n', 'OK'),
    ['小。这是下一条短句！', 'The value is 3.14 today?', 'The next line', 'OK']);
  assert.deepEqual(split('```unclosed\nsecret code'), []);
  assert.deepEqual(split('https://example.test/unspoken'), []);
  assert.deepEqual(split('* ', '**', '\t', '__'), []);
});

test('sentence splitting uses the first long comma and bounds long chunks', () => {
  const clauses: string[] = [];
  const splitter = new SentenceSplitter(text => clauses.push(text));
  const first = 'This first clause is deliberately long,';
  splitter.push(first);
  assert.deepEqual(clauses, []);
  splitter.push(' ');
  assert.deepEqual(clauses, [first]);
  splitter.push('This following clause is also quite long, but it stays together. ');
  assert.deepEqual(clauses, [first, 'This following clause is also quite long, but it stays together.']);
  const chinese = '这是一个足够长的中文开场白会在第一个逗号处尽早开始语音合成，';
  const early: string[] = [];
  new SentenceSplitter(text => early.push(text)).push(chinese);
  assert.deepEqual(early, [chinese]);

  const word = 'x'.repeat(255);
  const chunks = split('a'.repeat(225), ' ', word);
  assert.deepEqual(chunks, ['a'.repeat(225), 'x'.repeat(240), 'x'.repeat(15)]);
  const unicode = 'a'.repeat(239) + '😀'.repeat(130);
  const unicodeChunks = split(unicode.slice(0, 240), unicode.slice(240));
  assert.equal(unicodeChunks.join(''), unicode);
  assert(unicodeChunks.every(text => text.length <= 240 && !/[\uD800-\uDBFF]$/u.test(text)));
});

test('speech requests overlap and completed audio is emitted strictly in sequence', async () => {
  const releases = [gate(), gate(), gate()];
  const started: string[] = [];
  const emitted: SpeechChunk[] = [];
  const synth: SpeechSynthesizer = async text => {
    const index = started.push(text) - 1;
    await releases[index]!.promise;
    return audioReply('audio ' + index);
  };
  const pipeline = new OrderedSpeechPipeline(synth, chunk => emitted.push(chunk), new AbortController().signal);
  pipeline.push('First sentence. Second sentence! Third sentence? ');
  assert.deepEqual(started, ['First sentence.', 'Second sentence!']);
  const done = pipeline.finish();
  releases[1]!.resolve();
  await tick();
  assert.deepEqual(started, ['First sentence.', 'Second sentence!', 'Third sentence?']);
  releases[2]!.resolve();
  await tick();
  assert.deepEqual(emitted, []);
  releases[0]!.resolve();
  await done;
  assert.deepEqual(emitted.map(chunk => [chunk.seq, chunk.text, chunk.mime, Buffer.from(chunk.data, 'base64').toString()]), [
    [0, 'First sentence.', 'audio/mpeg', 'audio 0'],
    [1, 'Second sentence!', 'audio/mpeg', 'audio 1'],
    [2, 'Third sentence?', 'audio/mpeg', 'audio 2'],
  ]);
});

test('a failed audio chunk logs only its sequence and releases subsequent audio', async t => {
  const log = t.mock.method(console, 'warn', () => {});
  const emitted: number[] = [];
  const pipeline = new OrderedSpeechPipeline(async text => {
    if (text.includes('Second')) throw new Error('private upstream error and credentials');
    return audioReply(text);
  }, chunk => emitted.push(chunk.seq), new AbortController().signal);
  pipeline.push('First sentence. Second sentence. Third sentence.');
  await pipeline.finish();
  assert.deepEqual(emitted, [0, 2]);
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[JSON.stringify({ event: 'speech_chunk_error', seq: 1 })]]);
});

test('abort cancels both in-flight speech requests and drops queued audio', async t => {
  const log = t.mock.method(console, 'warn', () => {});
  const controller = new AbortController();
  const started: AbortSignal[] = [];
  const emitted: number[] = [];
  const pipeline = new OrderedSpeechPipeline(async (_text, signal) => {
    started.push(signal);
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return audioReply('late audio');
  }, chunk => emitted.push(chunk.seq), controller.signal);
  pipeline.push('First sentence. Second sentence. Third sentence. ');
  const done = pipeline.finish();
  assert.equal(started.length, 2);
  controller.abort();
  assert(started.every(signal => signal.aborted));
  await done;
  await tick();
  assert.equal(started.length, 2);
  assert.deepEqual(emitted, []);
  assert.equal(log.mock.calls.length, 0);
});

test('speech finish flushes a short tail and bounds waiting on an unresponsive synth', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof audioReply>>();
  const emitted: SpeechChunk[] = [];
  let requested: { text: string; signal: AbortSignal } | undefined;
  const pipeline = new OrderedSpeechPipeline((text, signal) => {
    requested = { text, signal };
    return pending.promise;
  }, chunk => emitted.push(chunk), new AbortController().signal);
  pipeline.push('好的');
  assert.equal(requested, undefined);
  await pipeline.finish(20);
  assert.equal(requested?.['text'], '好的');
  assert(requested?.['signal'].aborted);
  pending.resolve(audioReply('past deadline'));
  await tick();
  assert.deepEqual(emitted, []);
});

type Frame = { name: string; data: Record<string, unknown> };

async function* frames(response: Response): AsyncGenerator<Frame> {
  assert(response.body);
  const decode = new TextDecoder();
  let pending = '';
  for await (const chunk of response.body) {
    pending += decode.decode(chunk, { stream: true });
    let end: number;
    while ((end = pending.indexOf('\n\n')) !== -1) {
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (frame === ': keepalive') continue;
      const match = /^event: (\w+)\ndata: (.+)$/u.exec(frame);
      assert(match, 'expected a complete SSE frame');
      yield { name: match[1]!, data: JSON.parse(match[2]!) };
    }
  }
  assert.equal(pending, '');
}

async function collect(response: Response) {
  const output = [];
  for await (const frame of frames(response)) output.push(frame);
  return output;
}

function postTurn(origin: string, overrides = {}, accept = 'text/event-stream', signal = AbortSignal.timeout(5000)) {
  return fetch(origin + '/v1/turn', { method: 'POST', headers: { ...auth, Accept: accept }, signal,
    body: JSON.stringify({ ...turn, ...overrides }) });
}

async function gateway(t: TestContext, handler: (input: string, res: ServerResponse, data: Record<string, string>) => void) {
  const origin = await listen(t, createServer(async (req, res) => {
    assert.equal(req.url, '/v1/audio/speech');
    assert.equal(req.headers.authorization, 'Bearer ' + gatewayToken);
    const data = await readJson(req);
    handler(data.input, res, data);
  }));
  const audio = await audioFromEnv({ HOMEVIEW_VOICE_GATEWAY_URL: origin, HOMEVIEW_VOICE_GATEWAY_TOKEN: gatewayToken });
  assert(audio);
  return audio;
}

test('turn SSE streams text and tool events, then ordered gateway audio and a usage-bearing done', { timeout: 8000 }, async t => {
  const modelFinish = gate();
  const heardFirst = gate();
  const spokeSecond = gate();
  const inputs: Record<string, string>[] = [];
  let firstAudio: ServerResponse | undefined;
  const audio = await gateway(t, (input, res, data) => {
    inputs.push(data);
    res.setHeader('Content-Type', 'audio/mpeg');
    if (input === 'First answer.') {
      firstAudio = res;
      heardFirst.resolve();
    } else {
      res.end('wav bytes 2');
      spokeSecond.resolve();
    }
  });
  const a2ui = visual('stream-fixture');
  const legacy = { version: 1 as const, text: 'First answer. Second answer!', speech: 'An alternative.', a2ui };
  const usage = { input: 30, output: 9, cacheRead: 24 };
  const run: Runner = async (input, _signal, event) => {
    if (!event) return { ...legacy, usage };
    event({ type: 'meta', turnId: 'turn-fixture', principalId: 'owner', sessionId: input.sessionId,
      replyModes: ['text', 'speech'] });
    event({ type: 'status', phase: 'thinking' });
    event({ type: 'text_delta', delta: 'First answer. ' });
    event({ type: 'text_delta', delta: 'Second answer! ' });
    event({ type: 'status', phase: 'tool_start', tool: 'render_a2ui' });
    event({ type: 'a2ui', messages: a2ui });
    event({ type: 'status', phase: 'tool_end', tool: 'render_a2ui', isError: false });
    event({ type: 'speech_override', text: legacy.speech });
    await modelFinish.promise;
    return { ...legacy, usage };
  };
  t.after(() => modelFinish.resolve());
  const origin = await listen(t, agentServer(run, token, audio));
  const response = await postTurn(origin, {}, 'application/json, text/event-stream; charset=utf-8');
  assert.equal(response.status, 200);
  for (const [header, value] of Object.entries({ 'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' })) {
    assert.equal(response.headers.get(header), value);
  }
  const stream = frames(response);
  const observed: Frame[] = [];
  for (let i = 0; i < 8; i++) observed.push((await stream.next()).value as Frame);
  assert.deepEqual(observed, [
    { name: 'meta', data: { turnId: 'turn-fixture', principalId: 'owner', sessionId: turn.sessionId,
      replyModes: ['text', 'speech'] } },
    { name: 'status', data: { phase: 'thinking' } },
    { name: 'text_delta', data: { delta: 'First answer. ' } },
    { name: 'text_delta', data: { delta: 'Second answer! ' } },
    { name: 'status', data: { phase: 'tool_start', tool: 'render_a2ui' } },
    { name: 'a2ui', data: { messages: a2ui } },
    { name: 'status', data: { phase: 'tool_end', tool: 'render_a2ui', isError: false } },
    { name: 'speech_override', data: { text: legacy.speech } },
  ]);
  await Promise.all([heardFirst.promise, spokeSecond.promise]);
  assert(firstAudio);
  firstAudio.end('wav bytes 1');
  for (let seq = 0; seq < 2; seq++) {
    const { value } = await stream.next();
    assert.deepEqual(value, { name: 'audio_chunk', data: { seq, text: seq === 0 ? 'First answer.' : 'Second answer!',
      mime: 'audio/mpeg', data: Buffer.from('wav bytes ' + (seq + 1)).toString('base64') } });
  }
  modelFinish.resolve();
  assert.deepEqual((await stream.next()).value, { name: 'done', data: { ...legacy, usage, turnId: 'turn-fixture' } });
  assert.equal((await stream.next()).done, true);
  assert.deepEqual(inputs.sort((a, b) => a.input.localeCompare(b.input)), ['First answer.', 'Second answer!'].map(input => ({
    model: 'homeview-tts', voice: 'default', response_format: 'mp3', input,
  })));

  const json = await postTurn(origin, {}, 'application/json');
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('content-type'), 'application/json');
  assert.deepEqual(await json.json(), legacy);
});

test('SSE validates before headers and sends a redacted event for a runner failure', async t => {
  const origin = await listen(t, agentServer(async () => {
    throw new AgentTurnError('model_error', 'Private upstream detail with credential Bearer fixture-model-token');
  }, token));
  const url = origin + '/v1/turn';
  for (const [headers, body, status, error] of [
    [{ 'Content-Type': 'application/json' }, JSON.stringify(turn), 401, 'Unauthorized'],
    [{ ...auth, 'Content-Type': 'text/plain' }, JSON.stringify(turn), 415, 'JSON required'],
    [auth, '{', 400, 'Invalid turn'],
  ] as const) {
    const response = await fetch(url, { method: 'POST', headers: { ...headers, Accept: 'text/event-stream' }, body });
    assert.equal(response.status, status);
    assert.equal(response.headers.get('content-type'), 'application/json');
    assert.deepEqual(await response.json(), { error });
  }
  const response = await postTurn(origin);
  assert.equal(response.status, 200);
  assert.deepEqual(await collect(response), [
    { name: 'error', data: { category: 'model_error', message: 'Agent model unavailable' } },
  ]);
});

test('HOMEVIEW_SSE_TURN_TIMEOUT_MS accepts integer milliseconds within its range', () => {
  assert.equal(parseSseTurnTimeoutMs(), 90_000);
  for (const value of [10_000, 180_000, 300_000]) assert.equal(parseSseTurnTimeoutMs(String(value)), value);
  for (const value of ['', '9999', '300001', '-10000', '10000.5', '1e5', '0x10000', 'invalid']) {
    assert.throws(() => parseSseTurnTimeoutMs(value),
      /Invalid HOMEVIEW_SSE_TURN_TIMEOUT_MS, expected integer milliseconds from 10000 to 300000/);
  }
});

test('SSE completes after more than one stall interval when the turn makes progress', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const release = gate();
  const started = Promise.withResolvers<{ signal: AbortSignal; emit: TurnEventListener }>();
  const run: Runner = async (_turn, signal, emit) => {
    started.resolve({ signal, emit: emit! });
    await release.promise;
    return { version: 1, text: 'Finished' };
  };
  t.after(() => release.resolve());
  const origin = await listen(t, agentServer(run, token, undefined, { sseTurnTimeoutMs: 10_000 }));
  const response = await postTurn(origin);
  const { emit, signal } = await started.promise;
  t.mock.timers.tick(9_000);
  emit({ type: 'status', phase: 'thinking' });
  t.mock.timers.tick(9_000);
  emit({ type: 'activity', waitMs: 0 });
  t.mock.timers.tick(9_000);
  emit({ type: 'text_delta', delta: 'Finished' });
  assert.equal(signal.aborted, false);
  release.resolve();
  assert.deepEqual((await collect(response)).map(frame => frame.name), ['meta', 'status', 'text_delta', 'done']);
});

test('a stalled SSE turn aborts the runner and emits a timeout error with status 504 in the log', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const sseTurnTimeoutMs = parseSseTurnTimeoutMs('180000');
  const started = Promise.withResolvers<AbortSignal>();
  const run: Runner = async (_turn, signal) => {
    started.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { version: 1, text: 'After deadline' };
  };
  const origin = await listen(t, agentServer(run, token, undefined, { sseTurnTimeoutMs }));
  const response = await postTurn(origin);
  const signal = await started.promise;
  t.mock.timers.tick(sseTurnTimeoutMs - 1);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.deepEqual(await collect(response), [
    { name: 'error', data: { category: 'timeout', message: 'Agent model unavailable' } },
  ]);
  assert.equal(JSON.parse(String(log.mock.calls[0]!.arguments[0])).status, 504);
});

test('JSON turn completes after more than one stall interval on progress and returns 504 when stalled', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const log = t.mock.method(console, 'error', () => {});
  const release = gate();
  const firstStarted = Promise.withResolvers<{ signal: AbortSignal; emit: TurnEventListener }>();
  const secondStarted = Promise.withResolvers<AbortSignal>();
  let calls = 0;
  const run: Runner = async (_turn, signal, emit) => {
    if (++calls === 1) {
      firstStarted.resolve({ signal, emit: emit! });
      await release.promise;
      return { version: 1, text: 'JSON finished' };
    }
    secondStarted.resolve(signal);
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    return { version: 1, text: 'After stall' };
  };
  t.after(() => release.resolve());
  const origin = await listen(t, agentServer(run, token, undefined, { jsonTurnTimeoutMs: 10_000 }));

  const firstPending = postTurn(origin, { text: 'multi-step json' }, 'application/json');
  const { emit, signal } = await firstStarted.promise;
  t.mock.timers.tick(9_000);
  emit({ type: 'activity', waitMs: 0 });
  t.mock.timers.tick(9_000);
  emit({ type: 'status', phase: 'tool_end', tool: 'codemode' });
  assert.equal(signal.aborted, false);
  release.resolve();
  const firstRes = await firstPending;
  assert.equal(firstRes.status, 200);
  assert.equal((await firstRes.json()).text, 'JSON finished');

  const secondPending = postTurn(origin, { text: 'stalled json' }, 'application/json');
  const secondSignal = await secondStarted.promise;
  t.mock.timers.tick(9_999);
  assert.equal(secondSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(secondSignal.aborted, true);
  const secondRes = await secondPending;
  assert.equal(secondRes.status, 504);
  assert.equal(JSON.parse(String(log.mock.calls[0]!.arguments[0])).status, 504);
});

test('queued SSE turns report status and can wait longer than their execution watchdog', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const started = gate();
  const release = gate();
  t.after(() => release.resolve());
  const run: Runner = async (input, _signal, emit) => {
    if (input.text === 'active') {
      started.resolve();
      await release.promise;
    } else {
      emit?.({ type: 'text_delta', delta: input.text });
    }
    return { version: 1, text: input.text };
  };
  const origin = await listen(t, agentServer(run, token, undefined, { sseTurnTimeoutMs: 10_000 }));
  const first = postTurn(origin, { text: 'active' }, 'application/json');
  await started.promise;
  const queued = frames(await postTurn(origin, { text: 'queued' }));
  assert.deepEqual((await queued.next()).value, { name: 'status', data: { phase: 'queued' } });
  t.mock.timers.tick(15_000);
  release.resolve();
  const active = await first;
  assert.deepEqual(await active.json(), { version: 1, text: 'active' });
  const rest = [];
  for await (const frame of queued) rest.push(frame);
  assert.deepEqual(rest.map(frame => frame.name), ['meta', 'text_delta', 'done']);
  assert.equal(rest[0]!.data.turnId, rest[2]!.data.turnId);
});

test('SSE synthesizes an override once only when no text can be spoken and honors text-only mode', async t => {
  const spoken: string[] = [];
  const audio = await gateway(t, (input, res) => {
    spoken.push(input);
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end('test wave');
  });
  const origin = await listen(t, agentServer(async (input, _signal, emit) => {
    emit?.({ type: 'speech_override', text: '**A shorter answer.** Here it is.' });
    emit?.({ type: 'text_delta', delta: input.text });
    return { version: 1, text: input.text, speech: '**A shorter answer.** Here it is.' };
  }, token, audio));
  const fallback = await collect(await postTurn(origin, { text: '```js\nignored()\n```' }));
  const chunk = fallback.find(event => event.name === 'audio_chunk');
  assert.deepEqual(chunk?.data, { seq: 0, text: 'A shorter answer. Here it is.', mime: 'audio/wav',
    data: Buffer.from('test wave').toString('base64') });
  assert.equal(fallback.filter(event => event.name === 'audio_chunk').length, 1);
  assert.equal(fallback.at(-1)?.name, 'done');
  const short = await collect(await postTurn(origin, { text: '好的' }));
  assert.equal(short.find(event => event.name === 'audio_chunk')?.data.text, '好的');
  const silent = await collect(await postTurn(origin, { replyModes: ['text'] }));
  assert(!silent.some(event => event.name === 'audio_chunk'));
  assert.deepEqual(spoken, ['A shorter answer. Here it is.', '好的']);
});

function modelChunk(res: ServerResponse, delta: object, finishReason: string | null = null) {
  res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
    model: 'fixture', choices: [{ index: 0, delta, finish_reason: finishReason }] }) + '\n\n');
}
function modelDone(res: ServerResponse, finishReason = 'stop') {
  modelChunk(res, {}, finishReason);
  res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [], usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38,
      prompt_tokens_details: { cached_tokens: 12 } } }) + '\n\n');
  res.end('data: [DONE]\n\n');
}

test('QQ text steering can repeat after each tool batch and moves the final to the latest stream in the same chat', { timeout: 12_000 }, async t => {
  const started = [gate(), gate()];
  const release = [gate(), gate()];
  const accepted = [gate(), gate()];
  t.after(() => release.forEach(g => g.resolve()));
  const roles: string[][] = [];
  const users: string[][] = [];
  const model = await listen(t, createServer(async (req, res) => {
    const { messages } = await readJson(req);
    roles.push(messages.map((m: { role: string }) => m.role));
    users.push(messages.filter((m: { role: string }) => m.role === 'user')
      .map((m: { content: unknown }) => JSON.stringify(m.content)));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const i = users.length - 1;
    if (i < 2) {
      started[i]!.resolve();
      await release[i]!.promise;
      modelChunk(res, { role: 'assistant', content: 'Starting work.', tool_calls: [
        { index: 0, id: 'clock' + i, type: 'function', function: { name: 'get_surface_state', arguments: '{}' } },
      ] });
      return modelDone(res, 'tool_calls');
    }
    modelChunk(res, { role: 'assistant', content: 'Updated answer.' });
    modelDone(res);
  }));
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'streaming-fixture-model-key', HOMEVIEW_PI_BASE_URL: model + '/v1',
  });
  t.after(() => run.close?.());
  const steer = run.steer!;
  run.steer = (...args) => {
    const result = steer(...args);
    if (result) accepted[users.length - 1]!.resolve();
    return result;
  };
  const origin = await listen(t, agentServer(run, token));
  const qq = { request: 'chat', principalId: 'test-qq', originSurfaceId: 'astrbot-qq-official', replyModes: ['text'] };
  const first = collect(await postTurn(origin, { ...qq, text: 'original task' }));
  await started[0]!.promise;
  const follow = { ...qq, interrupt: true, text: 'amend task' };
  const other = frames(await postTurn(origin, { ...follow, sessionId: 'test-other-chat', text: 'separate chat' }));
  assert.deepEqual((await other.next()).value, { name: 'status', data: { phase: 'queued' } });
  const next = collect(await postTurn(origin, follow));
  await accepted[0]!.promise;
  release[0]!.resolve();
  await started[1]!.promise;
  const latest = collect(await postTurn(origin, { ...follow, text: 'amend again' }));
  await accepted[1]!.promise;
  release[1]!.resolve();
  const [oldFrames, middleFrames, newFrames] = await Promise.all([first, next, latest]);
  assert.equal(middleFrames.at(-1)?.data.superseded, true);
  assert.match(users[2]!.at(-1)!, /amend again/);
  for (const batch of roles.slice(1, 3)) assert.deepEqual(batch.slice(-2), ['tool', 'user']);
  assert.equal(oldFrames.at(-1)?.data.superseded, true);
  assert.equal(newFrames.at(-1)?.data.text, 'Updated answer.');
  assert.equal(newFrames.at(-1)?.data.superseded, undefined);
  assert.match(users[1]!.at(-2)!, /original task/);
  assert.match(users[1]!.at(-1)!, /amend task/);
  for await (const frame of other) if (frame.name === 'done') assert.equal(frame.data.superseded, undefined);
});


test('QQ queues a follow-up once the final body has started streaming', { timeout: 12_000 }, async t => {
  const writing = gate();
  const release = gate();
  t.after(() => release.resolve());
  let requests = 0;
  const model = await listen(t, createServer(async (req, res) => {
    await readJson(req);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (++requests === 1) {
      modelChunk(res, { role: 'assistant', content: 'First' });
      writing.resolve();
      await release.promise;
      modelChunk(res, { content: ' answer.' });
    } else modelChunk(res, { role: 'assistant', content: 'Next answer.' });
    modelDone(res);
  }));
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'streaming-fixture-model-key', HOMEVIEW_PI_BASE_URL: model + '/v1',
  });
  t.after(() => run.close?.());
  const origin = await listen(t, agentServer(run, token));
  const qq = { request: 'chat', principalId: 'test-qq', originSurfaceId: 'astrbot-qq-official', replyModes: ['text'] };
  const first = collect(await postTurn(origin, qq));
  await writing.promise;
  // QQ intentionally hides deltas. Let the local SDK consume the partial chunk.
  await new Promise(resolve => setTimeout(resolve, 100));
  const next = frames(await postTurn(origin, { ...qq, interrupt: true, text: 'next' }));
  try {
    assert.deepEqual((await next.next()).value, { name: 'status', data: { phase: 'queued' } });
    assert.equal(requests, 1);
  } finally { release.resolve(); }
  assert.equal((await first).at(-1)?.data.text, 'First answer.');
  const rest = await Array.fromAsync(next);
  assert.equal(rest.at(-1)?.data.text, 'Next answer.');
});

test('Pi steer cancels old speech on acceptance, then switches stream events at delivery', { timeout: 12_000 }, async t => {
  const oldSpeechStarted = gate();
  const oldSpeechAborted = gate();
  const releaseOldModel = gate();
  const releaseNewModel = gate();
  const providerPrefixes: string[] = [];
  const spoken: string[] = [];
  const audio = await gateway(t, (input, res) => {
    spoken.push(input);
    if (input === 'The initial answer.') {
      res.once('close', () => { if (!res.writableEnded) oldSpeechAborted.resolve(); });
      oldSpeechStarted.resolve();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('new audio');
  });
  t.after(() => { releaseOldModel.resolve(); releaseNewModel.resolve(); });
  const model = await listen(t, createServer(async (req, res) => {
    const { messages, tools } = await readJson(req);
    providerPrefixes.push(JSON.stringify({ system: messages.filter((message: { role: string }) => message.role === 'system'), tools }));
    const content = messages.findLast((message: { role: string }) => message.role === 'user').content;
    const user = typeof content === 'string' ? content : content.map((part: { text: string }) => part.text).join('');
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (user.endsWith('\ninitial')) {
      modelChunk(res, { role: 'assistant', content: 'The initial answer. ' });
      await releaseOldModel.promise;
      return modelDone(res);
    }
    if (user.endsWith('\ninterrupt') && messages.at(-1).role === 'user') {
      await releaseNewModel.promise;
      modelChunk(res, { role: 'assistant', tool_calls: [
        { index: 0, id: 'visual', type: 'function', function: { name: 'render_a2ui',
          arguments: JSON.stringify({ messages: visual('new') }) } },
        { index: 1, id: 'speech', type: 'function', function: { name: 'speak',
          arguments: JSON.stringify({ text: 'A shorter answer.' }) } },
      ] });
      return modelDone(res, 'tool_calls');
    }
    modelChunk(res, { role: 'assistant', content: user.endsWith('\ninterrupt') ? 'A replacement answer.' : 'Follow-up answer.' });
    modelDone(res);
  }));
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'streaming-fixture-model-key', HOMEVIEW_PI_BASE_URL: model + '/v1',
  });
  t.after(() => run.close?.());
  const origin = await listen(t, agentServer(run, token, audio));

  const old = collect(await postTurn(origin, { request: 'chat', text: 'initial' }, undefined, AbortSignal.timeout(10_000)));
  await oldSpeechStarted.promise;
  // Even an identical session ID cannot make a non-QQ run eligible for automatic QQ steering.
  assert.equal(run.steer!({ ...turn, version: 1, request: 'chat', state: {}, interrupt: true,
    originSurfaceId: 'astrbot-qq-official' }, AbortSignal.timeout(1000)), undefined);
  const next = collect(await postTurn(origin, { text: 'interrupt', interrupt: true, originSurfaceId: 'desk-main',
    replyModes: ['text', 'speech'] }, undefined, AbortSignal.timeout(10_000)));
  await oldSpeechAborted.promise;
  releaseOldModel.resolve();
  const oldFrames = await old;
  assert.deepEqual(oldFrames.map(event => event.name), ['meta', 'status', 'text_delta', 'done']);
  const oldId = oldFrames[0]!.data.turnId;
  assert.match(String(oldId), /^[0-9a-f-]{36}$/u);
  assert.deepEqual(oldFrames[3]!.data, { version: 1, turnId: oldId, text: 'The initial answer.',
    superseded: true, usage: { input: 18, output: 8, cacheRead: 12 } });

  const queued = frames(await postTurn(origin, { text: 'follow-up', replyModes: ['text'] }));
  assert.deepEqual((await queued.next()).value, { name: 'status', data: { phase: 'queued' } });
  releaseNewModel.resolve();
  const newFrames = await next;
  assert.equal(newFrames[0]?.name, 'meta');
  const newId = newFrames[0]!.data.turnId;
  assert.notEqual(newId, oldId);
  assert.deepEqual(newFrames[0]!.data.replyModes, ['text', 'speech']);
  assert.deepEqual(newFrames[1], { name: 'status', data: { phase: 'thinking' } });
  const a2ui = visual('new');
  assert.deepEqual(newFrames.find(event => event.name === 'a2ui')?.data, { messages: a2ui });
  assert.deepEqual(newFrames.find(event => event.name === 'speech_override')?.data, { text: 'A shorter answer.' });
  for (const tool of ['render_a2ui', 'speak']) {
    assert(newFrames.some(event => event.name === 'status' && event.data.phase === 'tool_start' && event.data.tool === tool));
    assert(newFrames.some(event => event.name === 'status' && event.data.phase === 'tool_end' && event.data.tool === tool
      && event.data.isError === false));
  }
  assert.deepEqual(newFrames.filter(event => event.name === 'text_delta').map(event => event.data.delta), ['A replacement answer.']);
  assert.deepEqual(newFrames.find(event => event.name === 'audio_chunk')?.data, {
    seq: 0, text: 'A replacement answer.', mime: 'audio/mpeg', data: Buffer.from('new audio').toString('base64'),
  });
  assert.deepEqual(newFrames.at(-1), { name: 'done', data: { version: 1, turnId: newId, text: 'A replacement answer.',
    speech: 'A shorter answer.', a2ui, usage: { input: 18, output: 8, cacheRead: 12 } } });
  for await (const event of queued) assert.notEqual(event.name, 'audio_chunk');
  assert.deepEqual(spoken, ['The initial answer.', 'A replacement answer.']);
  assert.equal(providerPrefixes.length, 4);
  assert(providerPrefixes.every(prefix => prefix === providerPrefixes[0]));
});

test('an SSE disconnect stops Voice Gateway synthesis while the model continues', { timeout: 8000 }, async t => {
  const started = gate();
  const closed = gate();
  const audio = await gateway(t, (_input, res) => {
    res.once('close', () => { if (!res.writableEnded) closed.resolve(); });
    started.resolve();
  });
  const completed = Promise.withResolvers<boolean>();
  const origin = await listen(t, agentServer(async (_turn, signal, emit) => {
    emit?.({ type: 'text_delta', delta: 'A complete sentence. ' });
    await closed.promise;
    completed.resolve(!signal.aborted);
    return { version: 1, text: 'A complete sentence.' };
  }, token, audio));
  const controller = new AbortController();
  const response = await postTurn(origin, {}, undefined, controller.signal);
  const stream = frames(response);
  assert.equal((await stream.next()).value?.name, 'meta');
  assert.equal((await stream.next()).value?.name, 'text_delta');
  await started.promise;
  controller.abort();
  assert.equal(await completed.promise, true);
  await assert.rejects(stream.next(), { name: 'AbortError' });
});

test('speech proxy forwards its first bytes while the upstream response remains open', { timeout: 8000 }, async t => {
  let upstream: ServerResponse | undefined;
  const audio = await gateway(t, (_input, res) => {
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.write('first audio');
  });
  const origin = await listen(t, agentServer(async () => ({ version: 1, text: '' }), token, audio));
  const response = await fetch(origin + '/v1/audio/speech', { method: 'POST', headers: auth,
    body: JSON.stringify({ input: 'stream this' }), signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/mpeg');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const reader = response.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'first audio');
  assert(upstream && !upstream.writableEnded);
  upstream.end('second audio');
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'second audio');
  assert.equal((await reader.read()).done, true);
});

test('speech proxy sends a JSON error for an empty upstream and cancels a disconnected stream', { timeout: 8000 }, async t => {
  const disconnected = gate();
  const audio = await gateway(t, (input, res) => {
    res.setHeader('Content-Type', 'audio/wav');
    if (input === 'empty') return res.end();
    res.once('close', () => { if (!res.writableEnded) disconnected.resolve(); });
    res.write('first');
  });
  const origin = await listen(t, agentServer(async () => ({ version: 1, text: '' }), token, audio));
  const post = (input: string) => fetch(origin + '/v1/audio/speech', { method: 'POST', headers: auth,
    body: JSON.stringify({ input }), signal: AbortSignal.timeout(5000) });
  const empty = await post('empty');
  assert.equal(empty.status, 502);
  assert.deepEqual(await empty.json(), { error: { message: 'Voice Gateway response is empty', type: 'server_error' } });
  const response = await post('disconnect');
  const reader = response.body!.getReader();
  assert.equal(Buffer.from((await reader.read()).value!).toString(), 'first');
  await reader.cancel();
  await disconnected.promise;
});

test('speech proxy stops above four MiB and the synthesis client enforces a two MiB bound', { timeout: 8000 }, async t => {
  let request: Record<string, string> | undefined;
  const audio = await gateway(t, (input, res, data) => {
    request = data;
    res.writeHead(200, { 'Content-Type': 'audio/wav' }).end(Buffer.alloc(input === 'client' ? 2_097_153 : 4_194_305));
  });
  await assert.rejects(audio.synthesize('client', AbortSignal.timeout(5000), { voice: 'custom', format: 'wav' }),
    { message: 'Voice Gateway synthesis failed' });
  assert.deepEqual(request, { model: 'homeview-tts', voice: 'custom', response_format: 'wav', input: 'client' });

  const origin = await listen(t, agentServer(async () => ({ version: 1, text: '' }), token, audio));
  const response = await fetch(origin + '/v1/audio/speech', { method: 'POST', headers: auth, body: '{"input":"proxy"}',
    signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  let bytes = 0;
  await assert.rejects(async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      bytes += value.length;
    }
  });
  assert(bytes > 0 && bytes <= 4_194_304);
});

test('local maintenance needs service auth, refuses active turns and blocks admission before stop', async t => {
  const started = gate();
  const finish = gate();
  const run: Runner = async () => {
    started.resolve();
    await finish.promise;
    return { text: 'done' } as Awaited<ReturnType<Runner>>;
  };
  const origin = await listen(t, agentServer(run, token));
  const pause = (headers = auth) => fetch(origin + '/internal/v1/quiesce', { method: 'POST', headers });
  const send = () => fetch(origin + '/v1/turn', { method: 'POST', headers: auth, body: JSON.stringify(turn) });
  assert.equal((await pause({ ...auth, Authorization: 'Bearer invalid' })).status, 403);
  const result = send();
  await started.promise;
  try { assert.equal((await pause()).status, 409); } finally { finish.resolve(); }
  await result;
  run.busy = () => true;
  assert.equal((await pause()).status, 409);
  run.busy = () => false;
  assert.equal((await pause()).status, 200);
  assert.equal((await send()).status, 503);
  assert.equal((await fetch(origin + '/healthz')).status, 200);
});
