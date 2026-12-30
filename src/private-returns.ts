import type { Turn } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { stallWatchdog } from './stall-watchdog.js';
import { abortError, AgentTurnError, type TurnErrorCategory } from './turn.js';

type Review = {
  turn: Turn;
  delay: number;
  claim(): void;
  finish(failure?: TurnErrorCategory | 'yield'): void;
};

// Each source owns its SQLite receipts. Both use the same mailbox admission,
// foreground preemption and retry rules. One live Pi prompt per principal.
export function privateReturns(mailbox: PrincipalMailbox, signal: AbortSignal, timeoutMs: number,
  next: (principal: string) => Review | undefined) {
  const active = new Set<string>();
  const timers = new Map<string, NodeJS.Timeout>();
  const receipts = new Map<string, () => void>();
  function later(principal: string, ms: number) {
    if (signal.aborted) return;
    clearTimeout(timers.get(principal));
    timers.set(principal, setTimeout(() => void drain(principal), ms).unref());
  }
  async function drain(principal: string) {
    if (active.has(principal) || signal.aborted) return;
    clearTimeout(timers.get(principal));
    timers.delete(principal);
    active.add(principal);
    try {
      while (!signal.aborted) {
        // If a write fails, retry only the acknowledgement. Re-running Pi
        // could repeat an effect or lose the reason we stopped.
        receipts.get(principal)?.();
        receipts.delete(principal);
        const review = next(principal);
        if (!review) return;
        if (review.delay > 0) return later(principal, review.delay);
        const stop = new AbortController();
        const execution = AbortSignal.any([signal, stop.signal]);
        let watchdog: ReturnType<typeof stallWatchdog> | undefined;
        let failure: TurnErrorCategory | 'yield' | undefined;
        try {
          await mailbox.submit(review.turn, execution, 'background',
            event => watchdog?.progress(event.type === 'activity' ? event.waitMs : 0),
            () => {
              review.claim();
              watchdog = stallWatchdog(stop, timeoutMs);
            }, () => {
              if (!execution.aborted) {
                failure = 'yield';
                stop.abort();
              }
            });
          if (execution.aborted) throw abortError(execution);
        } catch (error) {
          if (signal.aborted) return;
          if (!watchdog) return later(principal, 500);
          failure ??= error instanceof AgentTurnError ? error.category : 'model_error';
        } finally { watchdog?.stop(); }
        receipts.set(principal, () => review.finish(failure));
      }
    } catch {
      if (!signal.aborted) {
        console.warn(JSON.stringify({ event: 'private_return_unavailable' }));
        later(principal, 1000);
      }
    } finally { active.delete(principal); }
  }
  signal.addEventListener('abort', () => {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  }, { once: true });

  // Let separate callbacks from this I/O cycle join the same review.
  // Never occupy a mailbox slot while collecting them.
  const scheduled = new Set<string>();
  return (principal: string) => {
    if (signal.aborted || active.has(principal) || scheduled.has(principal)) return;
    scheduled.add(principal);
    setImmediate(() => {
      scheduled.delete(principal);
      void drain(principal);
    });
  };
}
