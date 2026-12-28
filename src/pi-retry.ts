import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { modelIdleError } from './stall-watchdog.js';

export const modelRetryDelaysMs = [5_000, 10_000, 30_000] as const;
export type ModelRetryDelays = readonly [number, number, number];

const cloudflareTransientPattern = /(?<![a-z0-9])(?:520|522|524)(?![a-z0-9])/;
const nonRetryableLimitPattern = /insufficient_quota|available balance|out of budget|quota exceeded|billing/i;

export function isCloudflareTransientError(message: { stopReason?: unknown; errorMessage?: unknown } | undefined) {
  if (!message || message.stopReason !== 'error' || typeof message.errorMessage !== 'string') return false;
  return !nonRetryableLimitPattern.test(message.errorMessage) && cloudflareTransientPattern.test(message.errorMessage);
}

type RetryableSession = {
  _isRetryableError?: (message: { stopReason?: unknown; errorMessage?: unknown }) => boolean;
};

export function piModelRetry(session: AgentSession, scope: 'foreground' | 'subagent' | 'trigger',
  delaysMs: ModelRetryDelays) {
  const settings = session.settingsManager;
  const getRetrySettings = settings.getRetrySettings;
  const retryableSession = session as unknown as RetryableSession;
  const originalIsRetryable = retryableSession._isRetryableError;
  let retries = 0;
  let retriedIdle = false;
  let nonTransient = false;
  let compacting = false;
  if (typeof originalIsRetryable === 'function') {
    retryableSession._isRetryableError = (message: { stopReason?: unknown; errorMessage?: unknown }) =>
      originalIsRetryable.call(session, message) || isCloudflareTransientError(message);
  }
  // Pi applies its exponential calculation and then clamps it to maxAgentDelayMs.
  // Give it the next delay as both values and let Pi own the continuation and abortable sleep.
  settings.getRetrySettings = () => {
    const defaults = getRetrySettings.call(settings);
    if (compacting) return defaults;
    const delayMs = delaysMs[retries];
    return { ...defaults, enabled: delayMs !== undefined && !nonTransient, maxRetries: delaysMs.length,
      ...(delayMs !== undefined && { baseDelayMs: delayMs, maxAgentDelayMs: delayMs }) };
  };

  function observe(event: AgentSessionEvent) {
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      // Pi's provider errors are flattened to text. A 4xx response can include wording
      // that matches Pi's transient error classifier, even when its status is terminal.
      const message = event.message.stopReason === 'error' ? event.message.errorMessage : undefined;
      const status = message?.match(/^(?:(?:HTTP(?: status)?|status(?: code)?)\s*[:=]?\s*)?(4\d\d)\b/i)?.[1]
        ?? message?.match(/^[^\r\n(]+ \((4\d\d)\):/)?.[1];
      nonTransient = !!status && status !== '408' && status !== '429';
      // One early recovery per turn, within the regular retry budget.
      if (message === modelIdleError) {
        nonTransient = retriedIdle;
        retriedIdle = true;
      }
    } else if (event.type === 'compaction_start' || event.type === 'compaction_end') {
      compacting = event.type === 'compaction_start';
    } else if (event.type === 'auto_retry_start') {
      retries++;
      const category = event.errorMessage === modelIdleError ? 'timeout' : 'model_error';
      console.warn(JSON.stringify({ event: 'model_retry', scope, category, retry: retries,
        delayMs: event.delayMs }));
    }
  }

  return {
    observe,
    close: () => {
      settings.getRetrySettings = getRetrySettings;
      if (originalIsRetryable) retryableSession._isRetryableError = originalIsRetryable;
    },
  };
}
