import type { Output, Runner, Turn, TurnEventListener } from './contract.js';
import { PrivateReturns } from './private-returns.js';
import { abortError, AgentTurnError, resolvePrincipalId } from './turn.js';

type Priority = 'interactive' | 'background';
type Job = {
  execute: () => Promise<unknown>;
  signal: AbortSignal;
  priority: Priority;
  resolve: (output: unknown) => void;
  reject: (error: unknown) => void;
  onAbort: () => void;
  onPreempt?: () => void;
  sessionId?: string;
};
type Lane = { active?: Job; queue: Job[] };

export class PrincipalMailbox {
  readonly returns = new PrivateReturns((principal, signal, execute, preempt) =>
    this.runExclusive(principal, signal, () => execute(this.run), 'background', preempt));
  private readonly lanes = new Map<string, Lane>();
  private running = 0;
  private pausedUntil = 0;

  get paused() { return performance.now() < this.pausedUntil; }

  // Acquire on the event loop, with no await between checking and closing admission.
  // Expire automatically if the local operator disconnects before stopping the service.
  pauseIfIdle() {
    if (this.lanes.size || this.run.busy?.() || this.paused) return false;
    this.pausedUntil = performance.now() + 30_000;
    return true;
  }

  constructor(private readonly run: Runner, private readonly maxActive = 4,
    private readonly maxQueuedPerPrincipal = 8, private readonly maxWaitingPrincipals = 32) {}

  principalId(turn: Turn) {
    return this.run.principalId?.(turn) ?? resolvePrincipalId(turn);
  }

  canSubmitBackground(principal: string) {
    if (this.paused) return false;
    const lane = this.lanes.get(principal);
    return lane ? lane.queue.length < Math.max(1, this.maxQueuedPerPrincipal - 1)
      : this.running < this.maxActive || this.lanes.size - this.running < this.maxWaitingPrincipals;
  }

  runExclusive<T>(principal: string, signal: AbortSignal, execute: () => Promise<T>, priority: Priority = 'interactive',
    onPreempt?: () => void): Promise<T> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    if (this.paused) return Promise.reject(new AgentTurnError('capacity'));
    let lane = this.lanes.get(principal);
    if (!lane) {
      if (this.running >= this.maxActive && this.lanes.size - this.running >= this.maxWaitingPrincipals) {
        return Promise.reject(new AgentTurnError('capacity'));
      }
      lane = { queue: [] };
      this.lanes.set(principal, lane);
    }
    const current = lane;
    return new Promise<T>((resolve, reject) => {
      const limit = priority === 'interactive' ? this.maxQueuedPerPrincipal : Math.max(1, this.maxQueuedPerPrincipal - 1);
      if (current.queue.length >= limit) {
        reject(new AgentTurnError('capacity'));
        return;
      }
      const job: Job = {
        execute,
        signal,
        priority,
        resolve: resolve as (output: unknown) => void,
        reject,
        onPreempt: priority === 'background' ? onPreempt : undefined,
        onAbort: () => {
          const index = current.queue.indexOf(job);
          if (index < 0 && job.onPreempt) return;
          if (index >= 0) current.queue.splice(index, 1);
          if (!current.active && !current.queue.length) this.lanes.delete(principal);
          reject(abortError(signal));
        },
      };
      signal.addEventListener('abort', job.onAbort, { once: true });
      current.queue.push(job);
      if (priority === 'interactive') this.preempt(current);
      this.drain();
    });
  }

  submit(turn: Turn, signal: AbortSignal, priority: Priority = 'interactive', onEvent?: TurnEventListener,
    onStart?: () => void, onPreempt?: () => void): Promise<Output> {
    if (signal.aborted) return Promise.reject(abortError(signal));
    if (this.paused) return Promise.reject(new AgentTurnError('capacity'));
    const principal = this.principalId(turn);
    let lane = this.lanes.get(principal);
    if (!lane) {
      if (this.running >= this.maxActive && this.lanes.size - this.running >= this.maxWaitingPrincipals) {
        return Promise.reject(new AgentTurnError('capacity'));
      }
      lane = { queue: [] };
      this.lanes.set(principal, lane);
    }
    const current = lane;
    return new Promise((resolve, reject) => {
      const execute = () => {
        onStart?.();
        return this.run(turn, signal, onEvent);
      };
      const job: Job = { execute, signal, priority, sessionId: turn.sessionId,
        resolve: resolve as (output: unknown) => void, reject, onAbort: () => {
        const index = current.queue.indexOf(job);
        // Never release a durable receipt while its runner can still execute tools.
        if (index < 0 && job.onPreempt) return;
        if (index >= 0) current.queue.splice(index, 1);
        if (!current.active && !current.queue.length) this.lanes.delete(principal);
        reject(abortError(signal));
      } };
      // A file upload or another non-steerable message in this chat is a
      // FIFO boundary. A separate chat can still wait for its own reply.
      if (current.active?.priority === 'interactive' && priority === 'interactive' && turn.interrupt
        && !current.queue.some(item => item.priority === 'interactive' && item.sessionId === turn.sessionId)) {
        const steered = this.run.steer?.(turn, signal, onEvent);
        if (steered) {
          signal.addEventListener('abort', job.onAbort, { once: true });
          void this.deliver(job, () => steered);
          return;
        }
      }
      const limit = priority === 'interactive' ? this.maxQueuedPerPrincipal : Math.max(1, this.maxQueuedPerPrincipal - 1);
      if (current.queue.length >= limit) {
        reject(new AgentTurnError('capacity'));
        return;
      }
      if (priority === 'background' && onPreempt) {
        job.onPreempt = () => { if (current.active === job) onPreempt(); };
      }
      signal.addEventListener('abort', job.onAbort, { once: true });
      current.queue.push(job);
      if (priority === 'interactive') this.preempt(current);
      if (current.active || this.running >= this.maxActive) {
        try { onEvent?.({ type: 'status', phase: 'queued' }); }
        catch { /* Keep stream listeners out of scheduling. */ }
      }
      this.drain();
    });
  }

  private preempt(lane: Lane) {
    for (const job of [lane.active, ...lane.queue]) {
      try { if (job && !job.signal.aborted) job.onPreempt?.(); }
      catch { /* A background callback cannot prevent interactive admission. */ }
    }
  }

  private async deliver(job: Job, execute: () => Promise<unknown>) {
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
    // Drain two snapshots so waiting interactive lanes also take precedence across principals.
    for (const priority of ['interactive', 'background'] as const) {
      this.drainPriority(priority);
    }
  }

  private drainPriority(priority: Priority) {
    for (const [principal, lane] of [...this.lanes]) {
      if (this.running >= this.maxActive) break;
      if (lane.active || !lane.queue.length) continue;
      const index = lane.queue.findIndex(job => job.priority === priority);
      if (index < 0) continue;
      const job = lane.queue.splice(index, 1)[0]!;
      lane.active = job;
      this.running++;
      void this.deliver(job, job.execute).then(() => {
        lane.active = undefined;
        this.running--;
        this.lanes.delete(principal);
        if (lane.queue.length) this.lanes.set(principal, lane);
        this.drain();
      });
    }
  }
}
