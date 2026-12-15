import type { z } from 'zod';
import { quietHoursActive, type AutomationStore, type TriggerJob } from './automation.js';
import { principalPattern, type Runner, type triggerInput, type Turn } from './contract.js';
import type { PrincipalMailbox } from './mailbox.js';
import { defaultSubagentStallTimeoutMs, stallWatchdog } from './stall-watchdog.js';
import { AgentTurnError } from './turn.js';

export function normalizeTrigger(input: z.infer<typeof triggerInput>, defaultPrincipal: string) {
  const { kind, eventType, principal, principalId, ...fields } = input;
  const actor = (principal ?? principalId)?.split(':').at(-1);
  return { ...fields, kind: (kind ?? eventType)!, principal: actor && principalPattern.test(actor) ? actor : defaultPrincipal };
}

const framedJson = (value: unknown) => JSON.stringify(value).replace(/[<>]/g, char => char === '<' ? '\\u003c' : '\\u003e');

export function startTriggers(
  store: AutomationStore,
  mailbox: PrincipalMailbox,
  tickMs: number,
  runSubagent?: Runner['runSubagent'],
  subagentTimeoutMs?: number,
) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([shutdown.signal, store.signal]);

  async function dispatch(run: () => Promise<unknown>, eventId: string) {
    try { await run(); }
    catch (error) {
      if (!signal.aborted) console.warn(JSON.stringify({ event: 'background_trigger_failed', eventId,
        category: error instanceof AgentTurnError ? error.category : 'model_error' }));
    }
  }

  function enqueue(job: TriggerJob) {
    if (signal.aborted) return;
    const { event, eventId, ruleId, instruction, schedulePrompt, priority, respectQuietHours, model, inboxPolicy } = job;
    const policy = store.getPolicy(event.principal);
    const quietHours = quietHoursActive(policy, store.now());
    const text = [
      '<automation_settings>',
      framedJson({ instruction, schedulePrompt, priority, respectQuietHours }),
      '</automation_settings>',
      '<untrusted_trigger_event>',
      framedJson({ eventId, summary: event.summary, timestamp: event.timestamp, payload: event.payload }),
      '</untrusted_trigger_event>',
    ].join('\n');
    const triggerMeta: NonNullable<Turn['trigger']> = {
      source: event.source, kind: event.kind, ruleId, quietHours, eventId,
      ...(model !== undefined && { model }),
      ...(inboxPolicy !== undefined && { inboxPolicy }),
    };
    if (runSubagent) {
      void dispatch(() => runSubagent({
        principalId: event.principal,
        task: text,
        source: `trigger:${event.source}:${event.kind}`,
        inheritContext: false,
        model,
        timezone: job.timezone ?? policy.timezone,
        isTrigger: true,
        notifyOnComplete: true,
        ...(inboxPolicy !== undefined && { inboxPolicy }),
        trigger: triggerMeta,
      }, signal, subagentTimeoutMs), eventId);
      return;
    }
    const turn: Turn = {
      version: 1, sessionId: 'automation', principalId: event.principal, timezone: job.timezone ?? policy.timezone,
      request: 'chat', replyModes: ['text'], state: {},
      ...(model !== undefined && { model }),
      trigger: triggerMeta,
      text,
    };
    const stalled = new AbortController();
    const watchdog = stallWatchdog(stalled, subagentTimeoutMs ?? defaultSubagentStallTimeoutMs);
    void dispatch(() => mailbox.submit(turn, AbortSignal.any([signal, stalled.signal]), 'background', event => {
      watchdog.progress(event.type === 'activity' ? event.waitMs : 0);
    }), eventId).finally(watchdog.stop);
  }

  function tick() {
    if (signal.aborted) return;
    try {
      const now = store.now();
      let claimed = 0;
      for (const { id, principal } of store.dueScheduleIds(now)) {
        if (claimed >= 32) break;
        if (!runSubagent && !mailbox.canSubmitBackground(principal)) continue;
        const admission = store.claimSchedule(id, now);
        if (!admission) continue;
        claimed++;
        if (admission.job) enqueue(admission.job);
      }
    } catch {
      console.warn(JSON.stringify({ event: 'scheduler_tick_failed' }));
    }
  }

  const timer = setInterval(tick, tickMs).unref();
  const stop = () => { clearInterval(timer); shutdown.abort(); };
  signal.addEventListener('abort', stop, { once: true });
  tick();
  return { enqueue, stop };
}
