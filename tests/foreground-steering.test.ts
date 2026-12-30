import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentSession } from '@earendil-works/pi-coding-agent';
import type { Turn, TurnStreamEvent } from '../src/contract.js';
import { PrincipalMailbox } from '../src/mailbox.js';
import { piRunner } from '../src/pi.js';

type Message = { role: string; content: string | { text: string }[] };
const plain = (message: Message) => typeof message.content === 'string'
  ? message.content : message.content.map(part => part.text).join('');
const users = (messages: Message[]) => messages.filter(message => message.role === 'user' && plain(message).startsWith('<turn_meta>'))
  .map(message => plain(message).split('\n').at(-1));

function reply(text?: string) {
  const frame = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'foreground', object: 'chat.completion.chunk', created: 1, model: 'fixture',
    choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  const content = text ? { content: text } : { tool_calls: [{ index: 0, id: 'blocked-call', type: 'function',
    function: { name: 'bash', arguments: JSON.stringify({ command: 'echo fixture' }) } }] };
  return new Response(frame({ role: 'assistant', ...content }, null) + frame({}, text ? 'stop' : 'tool_calls')
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}

async function fixture(t: TestContext, options: { qq?: boolean; final?: boolean; initial?: Partial<Turn> } = {}) {
  const { qq, final, initial } = options;
  const root = await mkdtemp(join(tmpdir(), 'homeview-steering-'));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: Message[][] = [];
  let tools = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url) === 'http://127.0.0.1:2/v1/exec') {
      tools++;
      started.resolve();
      await release.promise;
      return Response.json({ output: 'preserved tool result', exitCode: 0, truncated: false, timedOut: false });
    }
    assert.equal(String(url), 'http://127.0.0.1:1/v1/chat/completions');
    const messages: Message[] = JSON.parse(String(init.body)).messages;
    requests.push(messages);
    if (final && requests.length === 1) {
      started.resolve();
      await release.promise;
      return reply('original answer');
    }
    return reply(requests.length === 1 ? undefined : 'answer ' + users(messages).at(-1));
  });
  const run = await piRunner({
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'test-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:1/v1',
    HOMEVIEW_PI_SESSION_DIR: root, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner',
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:2', HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token',
  }, [1, 2, 3]);
  t.after(async () => { release.resolve(); await run.close!(); await rm(root, { recursive: true, force: true }); });
  const mailbox = new PrincipalMailbox(run);
  run.bindMailbox!(mailbox);
  const turn: Turn = { version: 1, principalId: 'owner', sessionId: qq ? 'astrbot-qq' : 'web-console',
    originSurfaceId: qq ? 'astrbot-qq-official' : 'web-console', request: 'chat', replyModes: ['text'], state: {},
    text: 'first', interrupt: true, attachmentAccess: true };
  const send = (text: string, patch: Partial<Turn> = {}) => {
    const events: TurnStreamEvent[] = [];
    const controller = new AbortController();
    const result = mailbox.submit({ ...turn, text, ...patch }, controller.signal, 'interactive', event => events.push(event));
    return { events, result, cancel: () => controller.abort() };
  };
  const first = send('first', { interrupt: false, ...initial });
  await Promise.race([started.promise, first.result]);
  assert.equal(tools, final ? 0 : 1);
  return { run, send, first, turn, requests, tools: () => tools, release: release.resolve };
}

function captureSession(t: TestContext) {
  let session!: AgentSession;
  const prompt = AgentSession.prototype.prompt;
  t.mock.method(AgentSession.prototype, 'prompt', function (this: AgentSession, ...args: Parameters<typeof prompt>) {
    session = this;
    return prompt.apply(this, args);
  });
  return () => session;
}

test('a late batch follows the original answer and interrupts speech immediately', { timeout: 8000 }, async t => {
  const session = captureSession(t);
  const f = await fixture(t, { final: true });
  const middle = f.send('second');
  const remove = f.send('discard');
  const last = f.send('third');
  // AgentSession has accepted the batch but has not started the next run.
  const rejected = assert.rejects(remove.result, { category: 'aborted' });
  const sizes: number[] = [];
  const unsubscribe = session().subscribe(event => {
    if (event.type !== 'agent_end') return;
    unsubscribe();
    sizes.push(session().agent.peekQueuedMessages().length);
    remove.cancel();
    sizes.push(session().agent.peekQueuedMessages().length);
  });
  assert.equal(f.first.events.filter(event => event.type === 'speech_cancel').length, 1);
  f.release();
  const [original, intermediate, latest] = await Promise.all([f.first.result, middle.result, last.result, rejected]);
  assert.deepEqual(sizes, [3, 2]);
  assert.equal(original.text, 'original answer');
  assert.equal(original.superseded, true);
  assert.equal(intermediate.superseded, true);
  assert.equal(latest.text, 'answer third');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(users(f.requests[1]!), ['first', 'second', 'third']);
});

test('an input can be withdrawn or added during context preparation after tools', { timeout: 8000 }, async t => {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const bind = AgentSession.prototype.bindExtensions;
  t.mock.method(AgentSession.prototype, 'bindExtensions', async function (this: AgentSession, ...args: Parameters<typeof bind>) {
    await bind.apply(this, args);
    const prepare = this.agent.prepareNextTurnWithContext!;
    this.agent.prepareNextTurnWithContext = async (...params) => {
      const next = await prepare(...params);
      entered.resolve();
      await resume.promise;
      return next;
    };
  });
  t.after(() => resume.resolve());
  const f = await fixture(t);
  const keep = f.send('keep');
  const remove = f.send('discard');
  f.release();
  await entered.promise;
  const rejected = assert.rejects(remove.result, { category: 'aborted' });
  remove.cancel();
  await rejected;
  const last = f.send('last');
  resume.resolve();
  const results = await Promise.all([f.first.result, keep.result, last.result]);
  assert.deepEqual(results.map(output => output.superseded), [true, true, undefined]);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(users(f.requests[1]!), ['first', 'keep', 'last']);
});

for (const channel of ['Console', 'QQ']) {
  test(channel + ' consumes all corrections in order after the tool batch, with one final destination', { timeout: 8000 }, async t => {
    const f = await fixture(t, { qq: channel === 'QQ' });
    const middle = f.send('keep checking');
    const last = f.send('withdraw posting permission');
    for (const delivery of [middle, last]) assert.deepEqual(delivery.events, []);
    f.release();
    const [original, superseded, latest] = await Promise.all([f.first.result, middle.result, last.result]);
    assert.equal(original.superseded, true);
    assert.equal(superseded.superseded, true);
    assert.equal(latest.text, 'answer withdraw posting permission');
    assert.equal(latest.superseded, undefined);
    assert.equal(f.tools(), 1);
    assert.equal(f.requests.length, 2);
    const next = f.requests[1]!;
    assert.deepEqual(users(next), ['first', 'keep checking', 'withdraw posting permission']);
    assert.deepEqual(next.slice(-4).map(message => message.role), ['assistant', 'tool', 'user', 'user']);
    assert.match(plain(next.at(-3)!), /preserved tool result/);
    for (const delivery of [f.first, middle]) {
      assert.equal(delivery.events.filter(event => event.type === 'superseded').length, 1);
      assert.equal(delivery.events.some(event => event.type === 'text_delta'), false);
    }
    assert.equal(last.events.filter(event => event.type === 'meta').length, 1);
    assert.equal(last.events.some(event => event.type === 'superseded'), false);
    const page = await f.run.console!.episodes('owner', 1, null);
    assert.deepEqual(page.episodes[0]!.turns.filter(turn => turn.role === 'user').map(turn => turn.text), users(next));
  });
}

test('withdrawing queued text removes only that delivery, including an identical neighbor', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const keep = f.send('same');
  const duplicate = f.send('same');
  const remove = f.send('discard me');
  const latest = f.send('final');
  const rejected = Promise.all([duplicate, remove].map(item => assert.rejects(item.result, { category: 'aborted' })));
  duplicate.cancel();
  remove.cancel();
  await rejected;
  f.release();
  const results = await Promise.all([f.first.result, keep.result, latest.result]);
  assert.deepEqual(results.map(output => output.superseded), [true, true, undefined]);
  assert.equal(results[2].text, 'answer final');
  assert.deepEqual(users(f.requests[1]!), ['first', 'same', 'final']);
  await f.send('next', { interrupt: false }).result;
  assert.deepEqual(users(f.requests[2]!), ['first', 'same', 'final', 'next']);
  assert.equal(f.tools(), 1);
});

test('canceling every pending correction leaves the original response active and no stale queue', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const corrections = [f.send('cancel one'), f.send('cancel two')];
  const rejected = Promise.all(corrections.map(item => assert.rejects(item.result, { category: 'aborted' })));
  corrections.forEach(item => item.cancel());
  await rejected;
  f.release();
  assert.equal((await f.first.result).text, 'answer first');
  assert.equal(f.first.events.some(event => event.type === 'superseded'), false);
  assert.equal((await f.send('fresh', { interrupt: false }).result).text, 'answer fresh');
  assert.deepEqual(users(f.requests.at(-1)!), ['first', 'fresh']);
});

test('private, mismatched and media inputs cannot join an active user batch', { timeout: 8000 }, async t => {
  const f = await fixture(t, { qq: true });
  const next = f.send('accepted');
  const signal = AbortSignal.timeout(6000);
  for (const patch of [
    { sessionId: 'other-chat' }, { principalId: 'other' }, { originSurfaceId: 'other' }, { inputMode: 'speech' },
    { runtimeAccess: true }, { consoleAccess: true }, { attachmentAccess: false },
    { trigger: { source: 'ha', kind: 'test', quietHours: false } },
    { subagentReturn: {} }, { files: [{}] }, { images: [{}] },
  ]) assert.equal(f.run.steer!({ ...f.turn, ...patch } as Turn, signal), undefined);
  const queued = f.send('standalone', { interrupt: false });
  const later = f.send('later');
  for (const item of [queued, later]) assert.deepEqual(item.events, [{ type: 'status', phase: 'queued' }]);
  f.release();
  const results = await Promise.all([f.first.result, next.result, queued.result, later.result]);
  assert.deepEqual(results.slice(1).map(output => output.text), ['answer accepted', 'answer standalone', 'answer later']);
  assert.deepEqual(f.requests.map(body => users(body).at(-1)), ['first', 'accepted', 'standalone', 'later']);
});

test('a trusted owner can hand off to another surface with the same effective access', { timeout: 8000 }, async t => {
  const f = await fixture(t, { initial: { runtimeAccess: true, consoleAccess: true } });
  const next = f.send('on the desk', { originSurfaceId: 'desk-main', sessionId: 'desk-main',
    runtimeAccess: true, attachmentAccess: false });
  f.release();
  assert.equal((await f.first.result).superseded, true);
  assert.equal((await next.result).text, 'answer on the desk');
  assert.equal(f.requests.length, 2);
});

test('steers taken off the SDK queue without a message_start finish as individual turns before later work', { timeout: 8000 }, async t => {
  const session = captureSession(t);
  const f = await fixture(t);
  const second = f.send('second');
  const third = f.send('third');
  const later = f.send('later', { interrupt: false });
  // Simulate Pi stopping between taking the batch and announcing its user messages.
  const taken = t.mock.method(session().agent, 'steer', () => {});
  f.release();
  const results = await Promise.all([f.first.result, second.result, third.result, later.result]);
  assert.deepEqual(results.map(output => output.text), ['answer first', 'answer second', 'answer third', 'answer later']);
  assert.equal(taken.mock.callCount(), 2);
  assert.equal(f.tools(), 1);
  assert.deepEqual(users(f.requests.at(-1)!), ['first', 'second', 'third', 'later']);
});
