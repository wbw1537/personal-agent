import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';

export const defaultSubagentStallTimeoutMs = 180_000;
export const modelIdleError = 'Model stream idle timeout before output';

export function stallWatchdog(controller: AbortController, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => clearTimeout(timer);
  const progress = (waitMs = 0) => {
    stop();
    if (!controller.signal.aborted) {
      timer = setTimeout(() => controller.abort(new DOMException('Turn stalled', 'TimeoutError')), timeoutMs + waitMs).unref();
    }
  };
  progress();
  return { progress, stop };
}

export function piActivity(event: AgentSessionEvent): number | undefined {
  switch (event.type) {
    case 'auto_retry_start':
    case 'summarization_retry_scheduled':
      return event.delayMs;
    case 'turn_start':
    case 'message_start':
    case 'message_update':
    case 'message_end':
    case 'tool_execution_start':
    case 'tool_execution_update':
    case 'tool_execution_end':
    case 'auto_retry_end':
    case 'compaction_start':
    case 'compaction_end':
    case 'summarization_retry_attempt_start':
    case 'summarization_retry_finished':
      return 0;
  }
}
