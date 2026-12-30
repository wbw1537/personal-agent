import assert from 'node:assert/strict';
import test from 'node:test';
import { addNotification, followLatest, latestHistory, timeline } from '../src/timeline.ts';
import { refreshEpisodePage } from '../src/api.ts';

test('one history event survives a failed read without resubmitting a turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push([url, init.method ?? 'GET']);
    if (requests.length === 1) return new Response(null, { status: 502 });
    if (requests.length === 2) throw new TypeError('network');
    return Response.json({ historyVersion: 'new', episodes: [], hasMore: false });
  });
  const done = Promise.withResolvers();
  const stop = refreshEpisodePage(done.resolve, done.reject);
  t.after(stop);
  await new Promise(setImmediate);
  t.mock.timers.tick(1000);
  await new Promise(setImmediate);
  t.mock.timers.tick(2000);
  assert.equal((await done.promise).historyVersion, 'new');
  assert.deepEqual(requests, Array(3).fill(['/v1/console/episodes?limit=4', 'GET']));
});

test('stale history reads cannot replace a new submission or retry after logout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const old = Promise.withResolvers();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1 ? old.promise : new Response(null, { status: 401 }));
  const pages = [];
  const stop = refreshEpisodePage(page => pages.push(page), assert.fail);
  stop();
  old.resolve(Response.json({ historyVersion: 'old', episodes: [] }));
  const errors = [];
  const leave = refreshEpisodePage(page => pages.push(page), error => errors.push(error.status));
  await new Promise(setImmediate);
  t.mock.timers.tick(60_000);
  leave();
  assert.deepEqual(pages, []);
  assert.deepEqual(errors, [401]);
  assert.equal(calls, 2);
});

test('delayed growth keeps the latest message in view until the reader scrolls up', () => {
  const viewport = scrollTop => ({ scrollHeight: 2630, clientHeight: 630, scrollTop });
  assert.equal(followLatest(true, 1500, viewport(1500)), true);
  assert.equal(followLatest(true, 2000, viewport(1490)), false);
  assert.equal(followLatest(false, 1490, viewport(1600)), false);
  assert.equal(followLatest(false, 1600, viewport(1999)), true);
});

const notice = (id, time) => ({ id, createdAt: new Date(time).toISOString(), text: '库存提醒', urgency: 'normal' });
const first = { started_at: 10, turns: [{ id: 'qq', timestamp: 11 }, { id: 'reply', timestamp: 15 }] };
const second = { started_at: 30, turns: [{ id: 'later', timestamp: 32 }] };
const live = [{ id: 'console', timestamp: 40 }];
const events = [notice('early', 5), notice('between', 13), notice('gap', 20), notice('boundary', 30),
  notice('before', 35), notice('after', 42)];

test('QQ refresh keeps the cursor of the oldest contiguous episode after a reconnect', () => {
  const page = (...ids) => ({ episodes: ids.map(episode_id => ({ episode_id })), hasMore: true, nextBefore: ids.at(-1) });
  const initial = latestHistory(page('b', 'a'));
  const overlap = latestHistory(page('c', 'b'), initial);
  assert.deepEqual(overlap.episodes.map(item => item.episode_id), ['a', 'b', 'c']);
  assert.equal(overlap.nextBefore, 'a');
  assert.equal(latestHistory(page('g', 'f'), overlap).nextBefore, 'f');
});

test('replay interleaves notifications with saved and live turns without changing the transcript', () => {
  const result = timeline([first, second], live, events, false);
  const ids = entries => entries.map(entry => entry.id);
  assert.deepEqual(ids(result.leading), ['early']);
  assert.deepEqual(ids(result.sections[0].entries), ['qq', 'between', 'reply', 'gap']);
  assert.deepEqual(ids(result.sections[1].entries), ['boundary', 'later']);
  assert.deepEqual(ids(result.tail), ['before', 'console', 'after']);
  assert.deepEqual(ids(first.turns), ['qq', 'reply']);
  assert.deepEqual(ids(live), ['console']);
  assert.deepEqual(timeline([], [], events, false).tail, events);
});

test('older notifications follow episode pagination and equal timestamps retain stream order', () => {
  const result = timeline([second], [], [...events, notice('boundary2', 30)], true);
  assert.deepEqual(result.leading, []);
  assert.deepEqual(result.sections[0].entries.map(entry => entry.id), ['boundary', 'boundary2', 'later']);
  assert.deepEqual(result.tail, events.slice(4));
  assert.equal(timeline([first, second], [], events, true).sections[0].entries.at(-1), events[2]);
});

test('reconnection deduplicates by event ID, preserves identical alerts, and bounds retained events', () => {
  assert.equal(addNotification(events, { ...events[1] }), events);
  const history = Array.from({ length: 201 }, (_, i) => notice(String(i), i)).reduce(addNotification, []);
  assert.equal(history.length, 200);
  assert.equal(history[0].id, '1');
  assert.equal(history.at(-1).id, '200');
});
