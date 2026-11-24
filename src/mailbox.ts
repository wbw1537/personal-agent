import type { Output, Runner, Turn, TurnEventListener } from './contract.js';
import { abortError, AgentTurnError, resolvePrincipalId } from './turn.js';

type Priority = 'interactive' | 'background';
type Job = {
  turn: Turn;
  signal: AbortSignal;
  priority: Priority;
  onEvent?: TurnEventListener;
  resolve: (output: Output) => void;
  reject: (error: unknown) => void;
  onAbort: () => void;
};
type Lane = { running: boolean; queue: Job[] };

export class PrincipalMailbox {
  private readonly lanes = new Map<string, Lane>();
  private running = 0;

  constructor(private readonly run: Runner, private readonly maxActive = 4,
    private readonly maxQueuedPerPrincipal = 8, private readonly maxWaitingPrincipals = 32) {}

  principalId(turn: Turn) {
    return this.run.principalId?.(turn) ?? resolvePrincipalId(turn);
  }

  submit(turn: Turn, signal: AbortSignal, priority: Priority = 'interactive', onEvent?: TurnEventListener): Promise<Output> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    const principal = this.principalId(turn);
    let lane = this.lanes.get(principal);
    if (!lane) {
      if (this.running >= this.maxActive && this.lanes.size - this.running >= this.maxWaitingPrincipals) {
        return Promise.reject(new AgentTurnError('capacity'));
      }
      lane = { running: false, queue: [] };
      this.lanes.set(principal, lane);
    }
    const current = lane;
    return new Promise((resolve, reject) => {
      const job: Job = { turn, signal, priority, onEvent, resolve, reject, onAbort: () => {
        const index = current.queue.indexOf(job);
        if (index >= 0) current.queue.splice(index, 1);
        if (!current.running && !current.queue.length) this.lanes.delete(principal);
        reject(abortError(signal));
      } };
      if (current.running && turn.interrupt) {
        const steered = this.run.steer?.(turn, signal, onEvent);
        if (steered) {
          signal.addEventListener('abort', job.onAbort, { once: true });
          void this.deliver(job, () => steered);
          return;
        }
      }
      if (current.queue.length >= this.maxQueuedPerPrincipal) {
        reject(new AgentTurnError('capacity'));
        return;
      }
      signal.addEventListener('abort', job.onAbort, { once: true });
      current.queue.push(job);
      if (current.running || this.running >= this.maxActive) {
        try { onEvent?.({ type: 'status', phase: 'queued' }); }
        catch { /* Keep stream listeners out of scheduling. */ }
      }
      this.drain();
    });
  }

  private async deliver(job: Job, execute: () => Promise<Output>) {
    try {
      if (job.signal.aborted) throw abortError(job.signal);
      job.resolve(await execute());
    } catch (error) {
      job.reject(error);
    } finally {
      job.signal.removeEventListener('abort', job.onAbort);
    }
  }

  private drain() {
    // Snapshot the lanes because an immediately starting runner can submit more work.
    for (const [principal, lane] of [...this.lanes]) {
      if (this.running >= this.maxActive) break;
      if (lane.running || !lane.queue.length) continue;
      const interactive = lane.queue.findIndex(job => job.priority === 'interactive');
      const job = lane.queue.splice(Math.max(0, interactive), 1)[0]!;
      lane.running = true;
      this.running++;
      void this.deliver(job, () => this.run(job.turn, job.signal, job.onEvent)).then(() => {
        lane.running = false;
        this.running--;
        this.lanes.delete(principal);
        if (lane.queue.length) this.lanes.set(principal, lane);
        this.drain();
      });
    }
  }
}
