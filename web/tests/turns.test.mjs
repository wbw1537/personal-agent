import assert from 'node:assert/strict';
import test from 'node:test';
import { followTurn, requestId, stopTurn, turnFailure } from '../src/turns.ts';
import { forgetSending, readSending, saveSending } from '../src/recovery.ts';

test('in-flight text survives a reload independently of the next draft and other owners', t => {
  const entries = new Map([['console-draft', '新草稿'], ['console-sending:owner:bad', '{']]);
  globalThis.sessionStorage = {
    get length() { return entries.size; }, key: i => [...entries.keys()][i],
    setItem: (key, value) => entries.set(key, value), getItem: key => entries.get(key),
    removeItem: key => entries.delete(key),
  };
  t.after(() => { delete globalThis.sessionStorage; });
  const row = { id: requestId(), text: '原文', timestamp: Date.now(), attachments: 1 };
  const queued = { ...row, id: requestId(), text: '补充' };
  saveSending('owner', row);
  saveSending('owner', queued);
  assert.deepEqual(readSending('other'), []);
  assert.deepEqual(readSending('owner'), [row, queued]);
  forgetSending('owner', queued.id);
  assert.deepEqual(readSending('owner'), [row]);
  assert.equal(entries.get('console-draft'), '新草稿');
});

function browser(t, fetch) {
  globalThis.document = new EventTarget();
  globalThis.window = Object.assign(new EventTarget(), { setTimeout });
  t.mock.method(globalThis, 'fetch', fetch);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
}

test('live and recovered upload failures keep a fixed message and never display arbitrary error details', async t => {
  const failure = { type: 'error', category: 'model_error', message: 'attachment_unavailable' };
  const id = requestId();
  browser(t, async url => url === '/v1/turn'
    ? new Response('event: error\ndata: ' + JSON.stringify(failure) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    : Response.json(failure));
  const notices = [];
  for (const payload of [{ method: 'POST' }, undefined]) {
    await followTurn(id, new AbortController().signal, event => notices.push(turnFailure(event)), payload);
  }
  assert.deepEqual(notices, ['附件保存失败，请稍后重新发送', '附件保存失败，请稍后重新发送']);
  assert.equal(turnFailure({ ...failure, message: '/some/private/path' }), '回复失败');
});

test('missing SSE tail recovers final text and UI without resubmission', async t => {
  const id = requestId();
  assert.match(id, /^[0-9a-f]{32}$/);
  let submissions = 0;
  const done = { type: 'done', turnId: 'server', text: '完整回复', a2ui: [{ version: '1.0' }] };
  browser(t, async (url, init) => {
    if (url === '/v1/turn') {
      submissions++;
      assert.equal(init.headers['X-Console-Request-Id'], id);
      return new Response('event: text_delta\ndata: {"delta":"完整"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    }
    assert.equal(url, '/v1/console/turns/' + id);
    return Response.json(done);
  });
  const events = [];
  await followTurn(id, new AbortController().signal, event => events.push(event), { method: 'POST' });
  assert.equal(submissions, 1);
  assert.deepEqual(events, [{ type: 'text_delta', delta: '完整' }, done]);
});

test('resuming a half-open stream reconciles once and closes the stale transport', async t => {
  const id = requestId();
  const started = Promise.withResolvers();
  const done = { type: 'done', text: 'finished', turnId: 'server' };
  let checks = 0;
  browser(t, async (url, init) => {
    if (url === '/v1/turn') {
      started.resolve(init.signal);
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    }
    checks++;
    return Response.json(done);
  });
  const events = [];
  const pending = followTurn(id, new AbortController().signal, event => events.push(event), { method: 'POST' });
  const stream = await started.promise;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  await pending;
  assert(stream.aborted);
  window.dispatchEvent(new Event('pageshow'));
  assert.equal(checks, 1);
  assert.deepEqual(events, [done]);
});

test('leaving the page only detaches the reader, explicit Stop uses a separate request', async t => {
  const id = requestId();
  const methods = [];
  browser(t, async (url, init) => {
    methods.push(init.method);
    if (init.method === 'DELETE') assert.equal(url, '/v1/console/turns/' + id);
    return Response.json({ type: 'pending' });
  });
  const tab = new AbortController();
  const pending = followTurn(id, tab.signal, () => assert.fail());
  tab.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(methods, [undefined]);
  await stopTurn(id);
  assert.deepEqual(methods, [undefined, 'DELETE']);
});

test('image admission failures reach the composer without polling or resubmitting', async t => {
  const errors = [[400, 'Model does not support images'], [503, 'ChatGPT unavailable'], [413, undefined]];
  let count = 0;
  browser(t, async () => {
    const [status, error] = errors[count++];
    return error ? Response.json({ error }, { status }) : new Response('too large', { status });
  });
  for (const [status, reason] of errors) {
    await assert.rejects(followTurn(requestId(), new AbortController().signal, assert.fail, { method: 'POST' }),
      { status, reason });
  }
  assert.equal(count, errors.length);
});
