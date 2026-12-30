import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { turnInput, type Runner, type Turn } from '../src/contract.js';
import { PrincipalMailbox } from '../src/mailbox.js';
import { AgentTurnError, formatTurnEnvelope } from '../src/turn.js';
import { startWorkerReturns, WorkerEvents } from '../src/worker-events.js';

const event = { source: 'codex', kind: 'ticket.completed', principal: 'owner',
  payload: { env: 'dev', taskId: 'job', finalText: 'original' } } as const;
const another = { ...event, payload: { ...event.payload, taskId: 'second' } };
const output = { version: 1, text: '' } as const;

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const store = new WorkerEvents(db);
  const controller = new AbortController();
  t.after(() => { controller.abort(); db.close(); });
  function start(run: Runner, delays = [30, 50], timeout = 2_000) {
    return startWorkerReturns(store, new PrincipalMailbox(run), controller.signal, timeout, delays);
  }
  return { db, store, controller, start };
}

async function until(condition: () => unknown) {
  const signal = AbortSignal.timeout(5000);
  while (!condition()) await delay(2, undefined, { signal });
}

test('stalls and model failures retry with the same receipt, without blocking later work', async t => {
  const { start, store } = fixture(t);
  const calls: Turn[] = [];
  const receive = start(async (turn, signal) => {
    calls.push(turn);
    if (turn.worker?.payload.taskId === 'job') {
      if (turn.workerDelivery?.attempt === 1) await new Promise(resolve => signal.addEventListener('abort', resolve));
      if (turn.workerDelivery?.attempt === 2) throw new AgentTurnError('model_error');
    }
    return output;
  }, [80, 10], 15);
  const { eventId } = receive(event);
  await until(() => store.receipts('owner', 'job')[0]?.lastError === 'timeout');
  assert.deepEqual(receive(event), { accepted: false, decision: 'deduped', eventId });
  receive(another);
  await until(() => !store.pending().length);
  assert.deepEqual(calls.map(turn => turn.worker?.payload.taskId), ['job', 'second', 'job', 'job']);
  assert.deepEqual(calls.at(-1)?.workerDelivery, { id: eventId, attempt: 3, reviewOnly: false });
  assert.equal(store.receipts('owner', 'job')[0]?.deliveryStatus, 'completed');
  assert.equal(receive(event).decision, 'deduped');
});

test('a potential side effect fences every later attempt and manual re-delivery preserves the payload', async t => {
  const { start, store, db } = fixture(t);
  const calls: Turn[] = [];
  const receive = start(async turn => {
    calls.push(turn);
    if (calls.length === 1) store.markEffect(turn.workerDelivery!);
    if (calls.length < 5) throw new AgentTurnError('model_error');
    return output;
  }, [5, 10]);
  const { eventId } = receive(event);
  await until(() => !store.pending().length);
  assert.deepEqual(calls.map(turn => turn.workerDelivery?.reviewOnly), [false, true, true]);
  assert.equal(store.receipts('owner', 'job')[0]?.deliveryStatus, 'failed');
  assert.equal(store.receipts('other', 'job').length, 0);
  assert.doesNotMatch(JSON.stringify(store.receipts('owner', 'job')), /original/);
  const resend = { ...event, payload: { ...event.payload, finalText: 'replacement' } };
  assert.deepEqual(receive(resend), { accepted: true, decision: 'queued_main', eventId });
  assert.equal(receive(resend).decision, 'deduped');
  await until(() => !store.pending().length);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3]?.worker, event);
  assert.match(formatTurnEnvelope(calls[3]!, 'owner'), /worker_recovery: Read-only/);
  assert.equal(turnInput.safeParse({ ...calls[3], worker: undefined }).success, false);
  assert.equal(receive(resend).eventId, eventId);
  await until(() => !store.pending().length);
  assert.equal(calls.length, 5);
  assert.equal(db.prepare('SELECT event FROM worker_events').get()?.event, null);
  assert.equal(receive(event).decision, 'deduped');
});

test('binding the HTTP listener after a live supervisor claim leaves that claim intact', async t => {
  const { store, start } = fixture(t);
  store.remember('owner', 'dev', 'job', { episodeId: 'ep', request: 'review', mandate: 'check', supervisorId: 'child' });
  store.accept(event);
  const selected = store.next('owner', 'child')!;
  store.start(selected.delivery);
  start(async () => { throw Error('A live supervisor still owns this delivery'); });
  assert.equal(store.receipts('owner', 'job')[0]?.lastError, null);
  assert.equal(store.next('owner', 'child'), undefined);
  store.settleSupervisor('owner', 'child', true, selected);
  assert.equal(store.pending().length, 0);
});

test('restart recovers an interrupted receipt once in read-only mode and respects backoff', async t => {
  const { store, db, controller } = fixture(t);
  store.accept(event);
  store.start(store.next('owner')!.delivery);
  const recovered = new WorkerEvents(db);
  const calls: Turn[] = [];
  const mailbox = new PrincipalMailbox(async turn => { calls.push(turn); return output; });
  startWorkerReturns(recovered, mailbox, controller.signal, 500, [25]);
  assert.equal(recovered.receipts('owner', 'job')[0]?.lastError, 'aborted');
  assert.equal(calls.length, 0);
  controller.abort();
  const restart = new AbortController();
  t.after(() => restart.abort());
  startWorkerReturns(new WorkerEvents(db), mailbox, restart.signal, 500, [25]);
  await until(() => !store.pending().length);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.workerDelivery?.reviewOnly, true);
  assert.equal(calls[0]?.workerDelivery?.attempt, 2);
});

test('old failed callbacks need explicit redelivery, old completed ones remain settled and pruning is bounded', async t => {
  const { db, store, start } = fixture(t);
  const identity = (id: string) => JSON.stringify(['owner', 'codex', 'dev', id, 'ticket.completed', null]);
  db.prepare("INSERT INTO worker_events VALUES ('prior','owner',?,NULL,'failed')").run(identity('job'));
  db.prepare("INSERT INTO worker_events VALUES ('other','owner',?,NULL,'completed')").run(identity('second'));
  const calls: Turn[] = [];
  const receive = start(async turn => { calls.push(turn); return output; });
  assert.equal(calls.length, 0);
  assert.equal(receive(another).decision, 'deduped');
  assert.deepEqual(receive(event), { accepted: true, decision: 'queued_main', eventId: 'prior' });
  await until(() => !store.pending().length);
  assert.equal(calls[0]?.workerDelivery?.reviewOnly, true);
  assert.deepEqual(calls[0]?.worker, event);
  for (let i = 0; i < 501; i++) {
    const receipt = store.accept({ ...event, payload: { env: 'dev', taskId: String(i) } });
    store.finish(receipt.eventId);
  }
  for (const table of ['worker_events', 'worker_delivery']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get()?.n, 500);
  }
});

test('interactive admission releases an active Worker review and preserves the effect fence on resume', async t => {
  const { store, controller } = fixture(t);
  const reviewing = Promise.withResolvers<void>();
  const calls: Turn[] = [];
  let active = 0;
  const mailbox = new PrincipalMailbox(async (turn, signal) => {
    assert.equal(++active, 1);
    calls.push(turn);
    if (calls.length === 1) {
      store.markEffect(turn.workerDelivery!);
      reviewing.resolve();
      await new Promise(resolve => signal.addEventListener('abort', resolve));
    }
    active--;
    return output;
  });
  const receive = startWorkerReturns(store, mailbox, controller.signal, 5000);
  const receipt = receive(event);
  await reviewing.promise;
  await mailbox.submit({ version: 1, sessionId: 'web-console', principalId: 'owner', text: 'a question',
    request: 'chat', state: {} }, AbortSignal.timeout(2000));
  await until(() => !store.pending().length);
  assert.deepEqual(calls.map(turn => turn.text), ['ticket.completed', 'a question', 'ticket.completed']);
  assert.deepEqual(calls[2]?.workerDelivery, { id: receipt.eventId, attempt: 1, reviewOnly: true });
  assert.equal(receive(event).decision, 'deduped');
  assert.equal(store.receipts('owner', 'job')[0]!.attempts, 1);
});

test('same-work terminal callbacks share a review but keep distinct durable receipts and separate long reports', async t => {
  const { store, start } = fixture(t);
  const calls: Turn[] = [];
  const receive = start(async turn => { calls.push(turn); return output; });
  for (const id of ['job', 'second', 'report', 'other']) {
    store.remember('owner', 'dev', id, { episodeId: 'chat', request: 'compare', mandate: 'check', requestId: id,
      workId: id === 'other' ? 'different' : 'compare' });
  }
  const first = receive(event);
  await Promise.resolve(); // separate I/O callbacks can run a microtask checkpoint
  const second = receive(another);
  receive({ ...event, payload: { ...event.payload, taskId: 'report', finalTextTruncated: true } });
  receive({ ...event, payload: { ...event.payload, taskId: 'other' } });
  await until(() => !store.pending().length);
  assert.deepEqual(calls.map(item => item.worker?.payload.taskId), ['job', 'report', 'other']);
  assert.equal(calls[0]?.workerDelivery?.id, first.eventId);
  assert.equal(calls[0]?.workerBatch?.[0]?.delivery.id, second.eventId);
  assert.equal(calls[0]?.workerBatch?.[0]?.event.origin?.workId, 'compare');
  assert.match(formatTurnEnvelope(calls[0]!, 'owner'), /"taskId":"job"[\s\S]*"taskId":"second"/);
  assert.equal(store.receipts('owner', 'second')[0]?.deliveryStatus, 'completed');
  assert.equal(receive(another).decision, 'deduped');
});

test('the mailbox selects again at admission, prioritizing user then late questions across both return stores', async t => {
  const { AutomationStore } = await import('../src/automation.js');
  const { startSubagentReturns } = await import('../src/subagents.js');
  let now = 100;
  const store = new AutomationStore(undefined, () => ++now);
  t.after(() => store.close());
  const release = Promise.withResolvers<void>();
  const sequence: string[] = [];
  const mailbox = new PrincipalMailbox(async turn => {
    sequence.push(turn.worker?.payload.interactionId ?? turn.worker?.payload.taskId ?? turn.subagentReturn?.subagentId ?? turn.text);
    if (turn.text === 'busy') await release.promise;
    return output;
  });
  const primary: Turn = { version: 1, principalId: 'owner', sessionId: 'chat', request: 'chat', text: 'busy', state: {} };
  const busy = mailbox.submit(primary, store.signal);
  startSubagentReturns(store.subagents, mailbox, store.signal, 2000);
  const receive = startWorkerReturns(store.workers, mailbox, store.signal, 2000);
  const native = { episodeId: 'ep', sessionId: 'chat', request: 'check', task: 'draft' };
  store.subagents.reviewExploration('owner', 'finding', 'default', 'new candidate');
  store.subagents.start('owner', 'native', native, 'default', 'parent');
  store.subagents.finish('owner', 'native', 'completed', 'private', null);
  receive(event);
  await new Promise(resolve => setImmediate(resolve));
  receive({ ...event, kind: 'ticket.interaction_required', payload: { env: 'dev', taskId: 'a', interactionId: 'q1' } });
  receive({ ...event, kind: 'ticket.interaction_required', payload: { env: 'dev', taskId: 'b', interactionId: 'q2' } });
  const user = mailbox.submit({ ...primary, text: 'user' }, store.signal);
  release.resolve();
  await Promise.all([busy, user]);
  await until(() => sequence.length === 7);
  assert.deepEqual(sequence, ['busy', 'user', 'q1', 'q2', 'native', 'job', 'finding']);
});

test('one answered interaction cannot erase a sibling or return after steering, retry or a late delivery', t => {
  const { db, store } = fixture(t);
  const question = (interactionId: string) => ({ ...event, kind: 'ticket.interaction_required' as const,
    payload: { env: 'dev', taskId: 'job', interactionId } });
  store.remember('owner', 'dev', 'job', { episodeId: 'ep', request: 'check', mandate: 'inspect' });
  const first = store.accept(question('first'));
  const second = store.accept(question('second'));
  const current = store.next('owner')!;
  store.start(current.delivery);
  store.observe('owner', 'dev', 'job', { status: 'running' }, 'respond', undefined, 'first');
  store.observe('owner', 'dev', 'job', { status: 'running' }, 'steer');
  store.finish(first.eventId, 'model_error', [1000]);
  const reopened = new WorkerEvents(db);
  assert.equal(reopened.next('owner')!.delivery.id, second.eventId);
  assert.equal(reopened.superseded(question('first')), true);
  assert.equal(reopened.superseded(question('second')), false);
  assert.equal(reopened.lookup('owner', 'dev', 'job')!.interactionId, 'second');
  assert.equal(reopened.accept(question('first')).decision, 'deduped');
  reopened.accept(event);
  assert.equal(reopened.next('owner')!.event.kind, 'ticket.completed');
  reopened.accept(question('after-terminal'));
  reopened.finish(reopened.next('owner')!.delivery.id);
  assert.equal(reopened.next('owner'), undefined);
});
