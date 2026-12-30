import assert from 'node:assert/strict';
import test from 'node:test';
import { watchConsoleEvents } from '../src/events.ts';
import { addNotification } from '../src/timeline.ts';

function browser(t, auth = () => Response.json({ authenticated: true })) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const tab = new AbortController();
  const state = { sources: [], requests: [], history: [], notices: [], locks: 0, tab };
  globalThis.window = Object.assign(new EventTarget(), { setTimeout });
  globalThis.document = new EventTarget();
  globalThis.EventSource = class extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState = EventSource.CONNECTING;
    constructor(url) {
      super();
      this.url = url;
      state.sources.push(this);
    }
    open() { this.readyState = EventSource.OPEN; this.onopen?.(); }
    close() { this.readyState = EventSource.CLOSED; }
    error(terminal = true) {
      this.readyState = terminal ? EventSource.CLOSED : EventSource.CONNECTING;
      return this.onerror?.();
    }
    send(name, data, id = '') {
      this.dispatchEvent(new MessageEvent(name, { data, lastEventId: String(id) }));
    }
    notice(seq) { this.send('proactive', JSON.stringify({ id: String(seq), text: 'notification' }), seq); }
  };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    state.requests.push([url, init.method ?? 'GET']);
    return auth(init.signal);
  });
  t.after(() => {
    tab.abort();
    delete globalThis.EventSource;
    delete globalThis.document;
    delete globalThis.window;
  });
  watchConsoleEvents(tab.signal, {
    authPath: '/v1/console/auth', locked: () => state.locks++,
    history: version => state.history.push(version),
    proactive: notice => { state.notices = addNotification(state.notices, notice); },
  });
  return state;
}

test('a stream and auth outage during restart replay only missed alerts and refresh history', async t => {
  const state = browser(t, () => new Response(null, { status: 502 }));
  const first = state.sources[0];
  assert.equal(first.url, '/v1/events/stream?after=0&history=1');
  first.open();
  first.send('history', 'before');
  first.notice(392);
  first.send('history', 'during', '1000');
  first.send('proactive', '{', 999);
  await first.error();
  t.mock.timers.tick(999);
  assert.equal(state.sources.length, 1);
  t.mock.timers.tick(1);
  const second = state.sources[1];
  assert.equal(second.url, '/v1/events/stream?after=392&history=1');
  second.open();
  first.notice(555);
  first.send('history', 'stale');
  second.send('history', 'after');
  second.notice(392);
  second.notice(393);
  assert.deepEqual(state.history, ['before', 'during', 'after']);
  assert.deepEqual(state.notices.map(entry => entry.id), ['392', '393']);
  assert.deepEqual(state.requests, [['/v1/console/auth', 'GET']]);
  assert.equal(state.locks, 0);
});

test('native reconnect keeps the same reader and cursor, with a fallback for a stuck handshake', async t => {
  const { sources, requests } = browser(t);
  const first = sources[0];
  first.open();
  first.notice(9);
  await first.error(false);
  t.mock.timers.tick(3000);
  first.open();
  t.mock.timers.tick(60_000);
  assert.equal(sources.length, 1);
  assert.deepEqual(requests, []);
  await first.error(false);
  t.mock.timers.tick(30_000);
  assert.equal(first.readyState, EventSource.CLOSED);
  assert.equal(sources[1].url, '/v1/events/stream?after=9&history=1');
});

test('terminal failures back off, reset on open and stop after confirmed logout', async t => {
  let outage = true;
  const state = browser(t, () => {
    if (outage) throw new TypeError('offline');
    return Response.json({ authenticated: false });
  });
  async function expectRetry(delay) {
    const stream = state.sources.at(-1);
    await stream.error();
    t.mock.timers.tick(delay - 1);
    assert.equal(state.sources.at(-1), stream);
    t.mock.timers.tick(1);
    assert.notEqual(state.sources.at(-1), stream);
  }
  for (const delay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) await expectRetry(delay);
  state.sources.at(-1).open();
  await expectRetry(1000);
  outage = false;
  const attempts = state.sources.length;
  await state.sources.at(-1).error();
  assert.equal(state.locks, 1);
  window.dispatchEvent(new Event('online'));
  t.mock.timers.tick(60_000);
  assert.equal(state.sources.length, attempts);
});

test('visibility, online and restored pages replace half-open readers without competing retries', async t => {
  const pending = Promise.withResolvers();
  const state = browser(t, () => pending.promise);
  const first = state.sources[0];
  first.open();
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(state.sources.length, 1);
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  window.dispatchEvent(new Event('online'));
  assert.equal(first.readyState, EventSource.CLOSED);
  assert.equal(state.sources.length, 2);
  const second = state.sources[1];
  second.open();
  const check = second.error();
  window.dispatchEvent(new Event('online'));
  state.sources[2].open();
  pending.resolve(Response.json({ authenticated: false }));
  await check;
  t.mock.timers.tick(60_000);
  assert.equal(state.locks, 0);
  assert.equal(state.sources.length, 3);
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  assert.equal(state.sources.length, 4);
  assert.equal(state.sources[2].readyState, EventSource.CLOSED);
  state.tab.abort();
  window.dispatchEvent(new Event('online'));
  t.mock.timers.tick(60_000);
  assert.equal(state.sources.length, 4);
  assert.equal(state.sources[3].readyState, EventSource.CLOSED);
});

test('unmount cancels a pending retry and ignores late events', async t => {
  const state = browser(t);
  const first = state.sources[0];
  await first.error();
  state.tab.abort();
  first.notice(7);
  t.mock.timers.tick(60_000);
  assert.deepEqual(state.notices, []);
  assert.equal(state.sources.length, 1);
});

test('unmount aborts an in-flight authentication check without locking a new session', async t => {
  let probe;
  const state = browser(t, signal => {
    probe = signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const check = state.sources[0].error();
  state.tab.abort();
  assert.equal(probe.aborted, true);
  await check;
  t.mock.timers.tick(60_000);
  assert.equal(state.locks, 0);
  assert.equal(state.sources.length, 1);
});
