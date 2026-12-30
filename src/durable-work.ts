import { join } from 'node:path';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai';
import { createRegistry, defineSignal, defineTask, Harness, MemoryStorage, type TaskId } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { bool } from '@earendil-works/pi-schema';
import { initializeFile } from './private-storage.js';

// A task addresses one inbox. Its contents and the authority to act on a receipt
// belong to the application transaction in automation.sqlite3. Never persist
// a Turn, a credential, a tool call or a Worker response in the scheduler.
type Address = { principal: string; child: string | null };
type Checkpoint = { phase: 'drain'; generation: number };
type Slot = { address: Address; id?: TaskId; changed: boolean; parked?: string };
const keyOf = ({ principal, child }: Address) => JSON.stringify([principal, child]);
const available = defineSignal({ name: 'personal.inbox', version: 1, schema: bool() });
const name = 'personal.supervise';

// A positive delay is an interruptible backoff. An empty child inbox can
// sleep indefinitely until a callback, parent correction or cancellation.
export type Next = 'done' | 'again' | 'wait' | number;
type Step = (principal: string, child: string | null) => Promise<Next>;

export async function openDurableWork(directory?: string, models: Models = createModels()) {
  const slots = new Map<string, Slot>();
  let drain: Step | undefined;
  let closed = false;
  let failed = false;
  const task = defineTask<Address, Checkpoint, null>({
    name, version: 1,
    initial: () => ({ phase: 'drain', generation: 0 }),
    phases: {
      async drain(job, runtime, ctx) {
        const key = keyOf(job.input);
        const slot = slots.get(key);
        let next: Next = 'done';
        if (slot && (!slot.id || slot.id === job.id) && drain && !closed) {
          slot.id = job.id;
          slot.changed = false;
          slot.parked = undefined;
          try {
            next = await drain(job.input.principal, job.input.child);
          } catch {
            // The domain store decides what is safe to claim again.
            console.warn(JSON.stringify({ event: 'durable_inbox_retry' }));
            next = 500;
          }
          if (runtime.signal.aborted || closed) return;
          // A notification during selection or execution must win over sleep.
          if (slot.changed) next = 'again';
          if (next === 'done') slots.delete(key);
        }
        if (next === 'done') {
          await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx);
          return;
        }
        const generation = job.state.checkpoint.generation + 1;
        const checkpoint: Checkpoint = { phase: 'drain', generation };
        if (next === 'again') {
          await runtime.commit(() => ({ status: 'running', checkpoint }), ctx);
          return;
        }
        // Publish the signal address before committing sleep. Durable retains
        // an early signal and consumes its key exactly once.
        const token = String(generation);
        slot!.parked = token;
        const until = next === 'wait' ? undefined : runtime.now() + Math.ceil(next);
        await runtime.commit(() => ({ status: 'sleeping', checkpoint, signals: [available.key(token)],
          ...(until !== undefined && { until }) }), ctx);
      },
    },
    async abort(_job, runtime, ctx) {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx);
    },
  });
  const registry = createRegistry();
  registry.install({ name: 'personal', tasks: [task] });
  const file = directory && join(directory, 'pi-durable.sqlite3');
  if (file) initializeFile(file);
  const storage = file ? await openNodeSqliteStorage(file) : new MemoryStorage();
  const harness = await Harness.open(storage, {
    models, registry,
    onReport(report) {
      if (['storage_failed', 'task_faulted', 'migration_failed', 'task_outdated'].includes(report.kind)) failed = true;
      console.warn(JSON.stringify({ event: 'durable_runtime', kind: report.kind }));
    },
  }, context);
  const root = await (async () => {
    for (const { record, state } of (await harness.inspect(context)).tasks) {
      const address = record.input as Address;
      const checkpoint = record.state.checkpoint as Checkpoint;
      if (record.kind !== name || record.version !== 1 || state.kind === 'blocked'
        || typeof address?.principal !== 'string' || (address.child !== null && typeof address.child !== 'string')
        || checkpoint?.phase !== 'drain' || !Number.isSafeInteger(checkpoint.generation) || slots.has(keyOf(address)))
        throw Error('Unsupported Pi Durable task or checkpoint.');
      slots.set(keyOf(address), { address, id: record.id, changed: false,
        parked: state.kind === 'sleeping' ? String(checkpoint.generation) : undefined });
    }
    return harness.root(context);
  })().catch(async error => {
    await harness.close(context);
    throw error;
  });

  function dispatch(slot: Slot) {
    // Both signal and task creation may resume scheduling. Wait until all
    // receipt stores are bound before touching any recovered tasks.
    if (!drain) return;
    if (slot.id) {
      if (!slot.parked) return;
      const token = slot.parked;
      slot.parked = undefined;
      void harness.signal(slot.id, available, token, true, context).catch(failure);
      return;
    }
    void root.commit(tx => tx.createTask(task, slot.address, {
      ownership: { kind: 'conversation' }, background: true,
    }), context).then(id => { slot.id = id; }, failure);
  }

  function wake(principal: string, child: string | null = null) {
    if (closed || failed) return;
    const address = { principal, child };
    const key = keyOf(address);
    const current = slots.get(key);
    if (current) {
      current.changed = true;
      if (current.parked) dispatch(current);
      return;
    }
    const slot: Slot = { address, changed: false };
    slots.set(key, slot);
    dispatch(slot);
  }

  function failure() {
    if (closed) return;
    // A failed storage session is unusable. Its receipts survive and will be
    // reconciled on the next open. Surface the outage to the service owner.
    failed = true;
    console.warn(JSON.stringify({ event: 'durable_wake_failed' }));
  }
  return {
    wake,
    get healthy() { return !closed && !failed; },
    start(step: Step) {
      if (closed || failed || drain) throw Error('Pi Durable scheduler unavailable or already started.');
      drain = step;
      harness.resume();
      // Reconcile receipts committed just before a crash, including cancellation
      // of a parked child. A wake is a hint, never permission to replay a turn.
      for (const slot of slots.values()) dispatch(slot);
    },
    inspect: () => harness.inspect(context),
    async close() {
      closed = true;
      await harness.close(context);
      slots.clear();
    },
  };
}

export type DurableWork = Awaited<ReturnType<typeof openDurableWork>>;
