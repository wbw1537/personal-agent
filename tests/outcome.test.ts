import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AutomationStore } from '../src/automation.js';
import type { Turn } from '../src/contract.js';
import { Outcome } from '../src/outcome.js';

const requestId = 'original-request';
const origin = { requestId, episodeId: 'original-episode', request: 'verify the result', mandate: 'check' };
const base: Turn = { version: 1, sessionId: 'internal', principalId: 'owner', request: 'chat',
  state: {}, replyModes: ['text'], text: 'private' };
const completed = { reason: 'completed', text: 'All checks finished.' } as const;
const decision = { reason: 'decision_required', text: 'Which of the two targets should I use?' } as const;

function fixture(t: TestContext) {
  const store = new AutomationStore();
  t.after(() => store.close());
  const { workers, subagents } = store;
  const review = (taskId: string, interactionId?: string) => {
    const worker: NonNullable<Turn['worker']> = {
      principal: 'owner', source: taskId === 'one' ? 'codex' : 'pi',
      kind: interactionId ? 'ticket.interaction_required' : 'ticket.completed',
      payload: { env: 'dev', taskId, interactionId },
    };
    const id = workers.accept(worker).eventId;
    const workerDelivery = { id, attempt: 1, reviewOnly: false };
    workers.start(workerDelivery);
    const turn = { ...base, worker: { ...worker, origin: workers.origin(worker) }, workerDelivery };
    return { outcome: new Outcome(store, 'owner', turn, requestId), turn, finish: () => workers.finish(id) };
  };
  return { store, workers, subagents, review };
}

test('a worker question leaves its task open, a genuine choice can reach the user, and only the last result can close the request', async t => {
  const { store, workers, review } = fixture(t);
  for (const id of ['one', 'two']) workers.remember('owner', 'dev', id, origin);
  workers.remember('another', 'dev', 'unrelated', origin);
  workers.remember('owner', 'dev', 'unrelated', { ...origin, requestId: 'another-request' });
  const question = review('one', 'approval');
  assert.match(question.outcome.propose(completed)!, /pending/);
  assert.equal(question.outcome.propose(decision), undefined);
  await question.outcome.commit(store.signal, 'current');
  await question.outcome.commit(store.signal, 'current');
  assert.equal(store.latestOutboxSeq('owner'), 1);
  assert.equal(store.nextOutboxEvent('owner', 0)?.text, decision.text);
  question.finish();
  const partial = review('two');
  assert.match(partial.outcome.propose(completed)!, /pending/);
  assert.match(partial.outcome.propose({ ...completed, reason: 'finding' })!, /private/);
  partial.finish();
  const last = review('one');
  assert.equal(last.outcome.propose(completed), undefined);
  await last.outcome.commit(store.signal, 'current');
  last.finish();
  assert.equal(store.latestOutboxSeq('owner'), 2);
  assert.equal(store.nextOutboxEvent('owner', 1)?.text, completed.text);
  assert.deepEqual(store.episodeReplies('owner', 'current').map(row => row.text), [decision.text, completed.text]);
  assert.equal(store.latestOutboxSeq('another'), 0);
});

test('exploration deduplicates replay of a review without silencing other reviews', async t => {
  const now = Date.parse('2026-03-05T12:00:00+08:00');
  const store = new AutomationStore(undefined, () => now);
  t.after(() => store.close());
  const { subagents } = store;
  for (const id of ['network', 'storage']) {
    assert.ok(subagents.reviewExploration('owner', id, 'local', id));
    const { event } = subagents.next('owner')!;
    subagents.claim(id);
    const outcome = new Outcome(store, 'owner', { ...base, subagentReturn: event }, requestId);
    assert.equal(outcome.propose({ reason: 'finding', text: id }), undefined);
    await outcome.commit(store.signal, 'explore');
    await outcome.commit(store.signal, 'explore');
    subagents.ack(id, 'interrupted after notification');
    const retry = subagents.next('owner')!.event;
    subagents.claim(id);
    const replay = new Outcome(store, 'owner', { ...base, subagentReturn: retry }, requestId);
    assert.match(replay.propose({ reason: 'finding', text: 'retry' })!, /private/i);
    subagents.ack(id);
  }
  assert.equal(store.latestOutboxSeq('owner'), 2);
  assert.equal(store.nextOutboxEvent('owner', 0)?.text, 'network');
  assert.equal(store.nextOutboxEvent('owner', 1)?.text, 'storage');
  assert.deepEqual(store.episodeReplies('owner', 'explore'), []);
});

test('a newly dispatched worker or child keeps an already proposed completion private', async t => {
  const { store, workers, subagents, review } = fixture(t);
  workers.remember('owner', 'dev', 'one', origin);
  const first = review('one');
  assert.equal(first.outcome.propose(completed), undefined);
  workers.remember('owner', 'dev', 'two', origin);
  await first.outcome.commit(store.signal);
  first.finish();
  const second = review('two');
  assert.equal(second.outcome.propose(completed), undefined);
  const child = { ...origin, sessionId: 'parent', task: 'cross-check' };
  subagents.start('owner', 'native', child, 'local', 'parent');
  await second.outcome.commit(store.signal);
  second.finish();
  assert.equal(store.latestOutboxSeq('owner'), 0);
  subagents.finish('owner', 'native', 'completed', 'private evidence', null, false);
  const { event } = subagents.next('owner')!;
  subagents.claim(event.subagentId);
  const parent = new Outcome(store, 'owner', { ...base, subagentReturn: event }, requestId);
  assert.equal(parent.propose(completed), undefined);
  await parent.commit(store.signal);
  subagents.ack(event.subagentId);
  assert.equal(store.latestOutboxSeq('owner'), 1);
  assert.equal(store.nextOutboxEvent('owner', 0)?.text, completed.text);
});

test('recovery, continued execution, cancellation of the turn and foreground delivery do not leak a staged report', async t => {
  const { store, review } = fixture(t);
  const { outcome, turn } = review('one');
  const recovery = new Outcome(store, 'owner', {
    ...turn, workerDelivery: { ...turn.workerDelivery, reviewOnly: true },
  }, requestId);
  assert.match(recovery.propose(decision)!, /private/i);
  assert.match(new Outcome(store, 'owner', base, requestId).propose(completed)!, /private/i);
  assert.equal(outcome.propose(completed), undefined);
  await assert.rejects(outcome.commit(AbortSignal.abort(), 'current'), { name: 'AbortError' });
  outcome.continued = true;
  await outcome.commit(store.signal, 'current');
  assert.equal(store.latestOutboxSeq('owner'), 0);
  assert.deepEqual(store.episodeReplies('owner', 'current'), []);
});
