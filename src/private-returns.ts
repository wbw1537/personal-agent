import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import type { Runner, Turn } from './contract.js';
import type { DurableWork, Next } from './durable-work.js';
import { stallWatchdog } from './stall-watchdog.js';
import { abortError, AgentTurnError, type TurnErrorCategory } from './turn.js';

type Review = {
  turn: Turn;
  delay: number;
  priority: number;
  queuedAt: number;
  claim(): void;
  finish(failure?: TurnErrorCategory | 'yield'): void;
};
type Source = { signal: AbortSignal; timeoutMs: number; next(principal: string): Review | undefined };

// A user can interrupt inference immediately. Once Pi starts a batch, record
// results for the calls already in flight and block further dispatches.
export class ReviewBoundary {
  private inBatch = false;
  yielding = false;

  constructor(private readonly stop: AbortController) {}
  toolStarted() { this.inBatch = true; }
  toolsDrained() {
    this.inBatch = false;
    if (this.yielding) this.stop.abort();
  }
  yield() {
    this.yielding = true;
    if (!this.inBatch) this.stop.abort();
  }
}

// Register durable sources on the same mailbox. Only a wake-up waits behind
// interactive jobs. Select and claim the actual mail after winning the lane.
export class PrivateReturns {
  private readonly sources = new Set<Source>();
  private work?: DurableWork;
  private readonly standalone = new Map<string, AbortController>();
  private readonly receipts = new Map<string, () => void>();
  private lifetime = new AbortController();

  constructor(private readonly admit: (principal: string, signal: AbortSignal,
    execute: (run: Runner) => Promise<void>, preempt: () => void) => Promise<void>) {}

  bind(work: DurableWork) {
    this.work = work;
  }

  register(signal: AbortSignal, timeoutMs: number, next: Source['next']) {
    const source = { signal, timeoutMs, next };
    if (!signal.aborted) {
      if (!this.sources.size && this.lifetime.signal.aborted) this.lifetime = new AbortController();
      this.sources.add(source);
      signal.addEventListener('abort', () => {
        this.sources.delete(source);
        if (!this.sources.size) {
          this.lifetime.abort();
          this.receipts.clear();
        }
      }, { once: true });
    }
    return (principal: string) => { if (!signal.aborted) this.wake(principal); };
  }

  private select(principal: string) {
    const candidates = [...this.sources].flatMap(source => {
      const review = source.next(principal);
      return review ? [{ source, review }] : [];
    });
    return candidates.sort(({ review: a }, { review: b }) =>
      Math.max(0, a.delay) - Math.max(0, b.delay) || a.priority - b.priority || a.queuedAt - b.queuedAt)[0];
  }

  private wake(principal: string) {
    if (!this.sources.size) return;
    if (this.work) return this.work.wake(principal);
    // The standalone fixture must bundle without any Pi dependencies.
    // Pi runners always bind Durable, including when using in-memory storage.
    const pending = this.standalone.get(principal);
    if (pending) pending.abort();
    else void this.fixtureLoop(principal);
  }

  private async fixtureLoop(principal: string) {
    this.standalone.set(principal, new AbortController());
    try {
      await setImmediate();
      while (this.sources.size && !this.work) {
        const changed = new AbortController();
        this.standalone.set(principal, changed);
        const next = await this.drain(principal);
        if (changed.signal.aborted) continue;
        if (next === 'done') return;
        if (typeof next === 'number') {
          const signal = AbortSignal.any([this.lifetime.signal, changed.signal]);
          await sleep(next, undefined, { signal }).catch(() => {});
        }
      }
    } finally { this.standalone.delete(principal); }
  }

  async drain(principal: string): Promise<Next> {
    try {
      // A receipt write failure must never re-run Pi in this process.
      this.receipts.get(principal)?.();
      this.receipts.delete(principal);
      const next = this.select(principal);
      if (!next) return 'done';
      if (next.review.delay > 0) return next.review.delay;
      let boundary: ReviewBoundary | undefined;
      await this.admit(principal, this.lifetime.signal, async run => {
        const ready = this.select(principal);
        if (!ready || ready.review.delay > 0) return;
        const { review, source } = ready;
        const stop = new AbortController();
        const signal = AbortSignal.any([source.signal, stop.signal]);
        review.claim();
        const watchdog = stallWatchdog(stop, source.timeoutMs);
        boundary = review.turn.reviewBoundary = new ReviewBoundary(stop);
        let failure: TurnErrorCategory | undefined;
        try {
          await run(review.turn, signal, event => watchdog.progress(event.type === 'activity' ? event.waitMs : 0));
          if (signal.aborted) throw abortError(signal);
        } catch (error) {
          failure = error instanceof AgentTurnError ? error.category : 'model_error';
        } finally { watchdog.stop(); }
        if (source.signal.aborted) return;
        const reason = boundary.yielding ? 'yield' : failure;
        // Release the receipt before the user turn sees the mailbox.
        const acknowledge = () => { if (!source.signal.aborted) review.finish(reason); };
        this.receipts.set(principal, acknowledge);
        acknowledge();
        this.receipts.delete(principal);
      }, () => boundary?.yield());
      return 'again';
    } catch (error) {
      if (this.sources.size && !(error instanceof AgentTurnError && error.category === 'capacity'))
        console.warn(JSON.stringify({ event: 'private_return_unavailable' }));
      return this.sources.size ? 500 : 'done';
    }
  }
}
