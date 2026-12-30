import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { openDurableWork, type DurableWork } from '../src/durable-work.js';

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'personal-durable-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function until(work: DurableWork, check: (tasks: Awaited<ReturnType<DurableWork['inspect']>>['tasks']) => boolean) {
  const signal = AbortSignal.timeout(5_000);
  while (!check((await work.inspect()).tasks)) await delay(3, undefined, { signal });
}

test('one Durable task per inbox coalesces signals before startup, during execution and during sleep', async t => {
  const work = await openDurableWork();
  const release = Promise.withResolvers<void>();
  t.after(async () => { release.resolve(); await work.close(); });
  let calls = 0, concurrent = 0, peak = 0;
  const others: (string | null)[][] = [];
  const signal = () => work.wake('owner', 'child');
  for (let i = 0; i < 10; i++) signal();
  assert.equal((await work.inspect()).tasks.length, 0);
  work.start(async (principal, child) => {
    if (principal !== 'owner' || !child) {
      others.push([principal, child]);
      return 'done';
    }
    peak = Math.max(peak, ++concurrent);
    if (++calls === 1) await release.promise;
    concurrent--;
    return calls < 3 ? 'wait' : 'done';
  });
  await until(work, () => calls === 1);
  for (let i = 0; i < 10; i++) signal();
  work.wake('other', 'child');
  work.wake('owner');
  await until(work, tasks => others.length === 2 && tasks.length === 1);
  assert.deepEqual(others.sort(), [['other', 'child'], ['owner', null]]);
  assert.equal(calls, 1);
  release.resolve();
  await until(work, tasks => tasks[0]?.state.kind === 'sleeping');
  assert.equal(calls, 2);
  for (let i = 0; i < 10; i++) signal();
  await until(work, tasks => !tasks.length);
  assert.equal(calls, 3);
  assert.equal(peak, 1);
  assert.ok(work.healthy);
});

test('Durable retries on a real deadline and a new callback preempts a long delay', async t => {
  const work = await openDurableWork();
  t.after(() => work.close());
  const attempts: number[] = [];
  work.start(async () => {
    attempts.push(Date.now());
    if (attempts.length === 1) return 50;
    if (attempts.length === 2) return 60_000;
    return 'done';
  });
  work.wake('owner');
  await until(work, tasks => attempts.length === 2 && tasks[0]?.state.kind === 'sleeping');
  assert.ok(attempts[1]! >= attempts[0]! + 50);
  work.wake('owner');
  await until(work, tasks => !tasks.length);
  assert.equal(attempts.length, 3);
});

test('a parked task keeps only its address on disk and reconciles a missed wake after reopen', async t => {
  const dir = await directory(t);
  const first = await openDurableWork(dir);
  try {
    first.start(async () => 'wait');
    first.wake('owner', 'child');
    await until(first, tasks => tasks[0]?.state.kind === 'sleeping');
  } finally { await first.close(); }
  assert.equal((await stat(join(dir, 'pi-durable.sqlite3'))).mode & 0o777, 0o600);
  const reopened = await openDurableWork(dir);
  t.after(() => reopened.close());
  const tasks = (await reopened.inspect()).tasks;
  assert.equal(tasks.length, 1);
  const { record, state } = tasks[0]!;
  assert.deepEqual(record.input, { principal: 'owner', child: 'child' });
  assert.equal(record.background, true);
  assert.equal(record.kind, 'personal.supervise');
  assert.equal(state.kind, 'sleeping');
  assert.deepEqual(record.state.checkpoint, { phase: 'drain', generation: 1 });
  const resumed: unknown[] = [];
  reopened.start(async (...address) => { resumed.push(address); return 'done'; });
  await until(reopened, pending => !pending.length);
  assert.deepEqual(resumed, [['owner', 'child']]);
});

test('a process exit in a running phase is recovered through the same inbox', async t => {
  const dir = await directory(t);
  const module = new URL('../src/durable-work.ts', import.meta.url).href;
  // Exit from inside a committed reservation without running any cleanup.
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import { openDurableWork } from " + JSON.stringify(module) + ";" +
    "const w = await openDurableWork(process.argv[1]); w.start(async () => process.exit(0));" +
    "w.wake('owner', 'child'); setTimeout(() => process.exit(2), 5000);", dir], { timeout: 15_000 });
  const reopened = await openDurableWork(dir);
  t.after(() => reopened.close());
  const [task] = (await reopened.inspect()).tasks;
  assert.equal(task?.state.kind, 'pending');
  const resumed: unknown[] = [];
  reopened.wake('owner', 'child');
  reopened.start(async (...address) => { resumed.push(address); return 'done'; });
  await until(reopened, tasks => !tasks.length);
  assert.deepEqual(resumed, [['owner', 'child']]);
});
