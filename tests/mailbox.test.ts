import assert from 'node:assert/strict';
import { test } from 'node:test';
import { turnInput } from '../src/contract.js';
import { PrincipalMailbox } from '../src/mailbox.js';

const turn = (principalId: string, text: string) => turnInput.parse({ version: 1, sessionId: 'legacy', principalId,
  text, request: 'chat' });

test('mailbox caps active principals and queue depths, drops aborted work, and runs queued jobs in order', async () => {
  const started: string[] = [];
  const gates = new Map(['a1', 'a2', 'b1', 'c1'].map(text => [text, Promise.withResolvers<void>()]));
  const mailbox = new PrincipalMailbox(async turn => {
    started.push(turn.text);
    await gates.get(turn.text)?.promise;
    return { version: 1, text: turn.text };
  }, 2, 2, 1);
  const signal = AbortSignal.timeout(5000);
  const a1 = mailbox.submit(turn('a', 'a1'), signal);
  const b1 = mailbox.submit(turn('b', 'b1'), signal);
  const c1 = mailbox.submit(turn('c', 'c1'), signal);
  const cancel = new AbortController();
  const dropped = mailbox.submit(turn('a', 'dropped'), cancel.signal);
  const a2 = mailbox.submit(turn('a', 'a2'), signal);
  await assert.rejects(mailbox.submit(turn('a', 'over depth'), signal), { category: 'capacity' });
  await assert.rejects(mailbox.submit(turn('d', 'over principals'), signal), { category: 'capacity' });
  cancel.abort();
  await assert.rejects(dropped, { category: 'aborted' });
  const a3 = mailbox.submit(turn('a', 'a3'), signal);
  assert.deepEqual(started, ['a1', 'b1']);
  gates.get('a1')!.resolve();
  assert.equal((await a1).text, 'a1');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a1', 'b1', 'c1']);
  gates.get('b1')!.resolve();
  await b1;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ['a1', 'b1', 'c1', 'a2']);
  gates.get('a2')!.resolve();
  gates.get('c1')!.resolve();
  assert.deepEqual((await Promise.all([a2, a3, c1])).map(result => result.text), ['a2', 'a3', 'c1']);
  assert.deepEqual(started, ['a1', 'b1', 'c1', 'a2', 'a3']);
});

test('a queued deadline removes the job before it can run', async () => {
  const gate = Promise.withResolvers<void>();
  const mailbox = new PrincipalMailbox(async turn => {
    assert.equal(turn.text, 'active');
    await gate.promise;
    return { version: 1, text: turn.text };
  });
  const active = mailbox.submit(turn('a', 'active'), new AbortController().signal);
  const expired = new AbortController();
  const queued = mailbox.submit(turn('a', 'queued'), expired.signal);
  expired.abort(new DOMException('deadline', 'TimeoutError'));
  await assert.rejects(queued, { category: 'timeout' });
  gate.resolve();
  await active;
});

test('interactive jobs take the next slot before background work', async () => {
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  const mailbox = new PrincipalMailbox(async turn => {
    order.push(turn.text);
    await gate.promise;
    return { version: 1, text: turn.text };
  });
  const signal = new AbortController().signal;
  const first = mailbox.submit(turn('a', 'active'), signal);
  const background = mailbox.submit(turn('a', 'background'), signal, 'background');
  const interactive = mailbox.submit(turn('a', 'interactive'), signal);
  gate.resolve();
  await Promise.all([first, background, interactive]);
  assert.deepEqual(order, ['active', 'interactive', 'background']);
});

test('a queued preemptible reflection is dropped when the same principal sends an interactive job', async () => {
  const order: string[] = [];
  const release = Promise.withResolvers<void>();
  const mailbox = new PrincipalMailbox(async turn => {
    order.push(turn.text);
    if (turn.text === 'other active') await release.promise;
    return { version: 1, text: turn.text };
  }, 1);
  const blocker = mailbox.submit(turn('other', 'other active'), AbortSignal.timeout(5000));
  const reflection = new AbortController();
  const pending = mailbox.runExclusive('a', reflection.signal, async () => {
    order.push('reflection');
  }, 'background', () => reflection.abort());
  const cancelled = assert.rejects(pending, { category: 'aborted' });
  const foreground = mailbox.submit(turn('a', 'new foreground'), AbortSignal.timeout(5000));
  assert.equal(reflection.signal.aborted, true);
  await cancelled;
  release.resolve();
  await Promise.all([blocker, foreground]);
  assert.deepEqual(order, ['other active', 'new foreground']);
});
