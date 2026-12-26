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
