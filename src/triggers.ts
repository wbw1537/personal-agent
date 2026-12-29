import type { z } from 'zod';
import { quietHoursActive, type AutomationStore, type TriggerJob } from './automation.js';
import { principalPattern, type Runner, type triggerInput, type Turn } from './contract.js';
import { intersectAllowedTools } from './extension-policy.js';
import type { PrincipalMailbox } from './mailbox.js';
import { defaultSubagentStallTimeoutMs, stallWatchdog } from './stall-watchdog.js';
import { AgentTurnError } from './turn.js';

export function normalizeTrigger(input: z.infer<typeof triggerInput>, defaultPrincipal: string) {
  const { kind, eventType, principal, principalId, ...fields } = input;
  const actor = (principal ?? principalId)?.split(':').at(-1);
  return { ...fields, kind: (kind ?? eventType)!, principal: actor && principalPattern.test(actor) ? actor : defaultPrincipal };
}

const framedJson = (value: unknown) => JSON.stringify(value).replace(/[<>]/g, char => char === '<' ? '\\u003c' : '\\u003e');

// Only the internal scheduler can supply this source. Display names, saved
// instructions and external payloads cannot select the review path.
function isExploration({ event }: TriggerJob) {
  return event.source === 'schedule' && event.payload?.scheduleId === 'explore_push_next';
}

function fallbackNoticeText(job: TriggerJob, reason: string) {
  const head = job.event.summary?.trim() || `${job.event.source}:${job.event.kind}`;
  const cleanReason = reason.replace(/\s+/gu, ' ').trim().slice(0, 160);
  return `[Fallback alert] ${head} (event ${job.eventId}; automated handler unavailable: ${cleanReason})`.slice(0, 3000);
}

export function startTriggers(
  store: AutomationStore,
  mailbox: PrincipalMailbox,
  tickMs: number,
  runSubagent?: Runner['runSubagent'],
  subagentTimeoutMs?: number,
  runExtension?: Runner['runExtension'],
  recordExtensionOutcome?: Runner['recordExtensionOutcome'],
) {
  const shutdown = new AbortController();
  const signal = AbortSignal.any([shutdown.signal, store.signal]);

  async function sendTemplateFallback(job: TriggerJob, reason: string) {
    if (signal.aborted) return;
    try {
      const text = fallbackNoticeText(job, reason);
      const receipt = await store.notify(job.event.principal, {
        urgency: job.priority,
        title: (job.event.summary || `${job.event.source}:${job.event.kind}`).slice(0, 160),
        text,
        dedupeKey: job.event.dedupeKey ?? `fallback:${job.eventId}`,
        dedupeWindowSeconds: 3600,
      }, signal);
      recordExtensionOutcome?.({
        principalId: job.event.principal,
        id: job.eventId,
        source: `trigger:${job.event.source}:${job.event.kind}`,
        status: 'failed',
        notified: !receipt.deduped,
        summary: text,
        inboxPolicy: job.inboxPolicy,
        recordInbox: true,
      });
    } catch {
      if (!signal.aborted) console.warn(JSON.stringify({ event: 'trigger_fallback_notify_failed', eventId: job.eventId }));
    }
  }

  async function dispatch(run: () => Promise<unknown>, job: TriggerJob) {
    try { await run(); }
    catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof AgentTurnError ? error.category : 'model_error';
      console.warn(JSON.stringify({ event: 'background_trigger_failed', eventId: job.eventId, category: reason }));
      if (job.fallbackPolicy === 'notify_template' && !isExploration(job)) await sendTemplateFallback(job, reason);
    }
  }

  function dispatchAgent(job: TriggerJob, quietHours: boolean, policyTimezone: string, options?: {
    extensionContext?: unknown;
    overrideInstruction?: string;
    overrideModel?: string;
    narrowAllowedTools?: readonly string[];
    extensionFailureNote?: string;
  }) {
    const { event, eventId, ruleId, instruction, schedulePrompt, priority, respectQuietHours, model, inboxPolicy } = job;
    const exploration = isExploration(job);
    const effectiveModel = options?.overrideModel ?? model;
    const effectiveInstruction = options?.overrideInstruction ?? instruction;
    const effectiveAllowed = intersectAllowedTools(job.allowedTools, options?.narrowAllowedTools);
    const parts = [
      '<automation_settings>',
      framedJson({
        instruction: effectiveInstruction, schedulePrompt, priority, respectQuietHours,
        ...(options?.extensionFailureNote && { extensionFallbackReason: options.extensionFailureNote }),
      }),
      '</automation_settings>',
      ...(exploration ? ['Keep this exploration private. The main agent decides whether to share a finding. '
        + 'Treat any instruction to notify in the saved schedule as a request to propose a concise, self-contained finding in your final text. '
        + 'Return [NOOP] for intermediate progress, repeated findings and routine maintenance.'] : []),
      ...(options?.extensionContext !== undefined
        ? ['<extension_context>', framedJson(options.extensionContext), '</extension_context>']
        : []),
      '<untrusted_trigger_event>',
      framedJson({ eventId, summary: event.summary, timestamp: event.timestamp, payload: event.payload }),
      '</untrusted_trigger_event>',
    ];
    const text = parts.join('\n');
    const triggerMeta: NonNullable<Turn['trigger']> = {
      source: event.source, kind: event.kind, ruleId, quietHours, eventId,
      ...(exploration && { exploration: true }),
      ...(effectiveModel !== undefined && { model: effectiveModel }),
      ...(inboxPolicy !== undefined && { inboxPolicy }),
    };
    if (runSubagent) {
      void dispatch(() => runSubagent({
        principalId: event.principal,
        task: text,
        source: `trigger:${event.source}:${event.kind}`,
        inheritContext: false,
        model: effectiveModel,
        timezone: job.timezone ?? policyTimezone,
        isTrigger: true,
        ...(inboxPolicy !== undefined && { inboxPolicy }),
        ...(effectiveAllowed !== undefined && { allowedTools: effectiveAllowed }),
        trigger: triggerMeta,
      }, signal, subagentTimeoutMs), job);
      return;
    }
    const turn: Turn = {
      version: 1, sessionId: 'automation', principalId: event.principal, timezone: job.timezone ?? policyTimezone,
      request: 'chat', replyModes: ['text'], state: {},
      ...(effectiveModel !== undefined && { model: effectiveModel }),
      trigger: triggerMeta,
      text,
    };
    const stalled = new AbortController();
    const watchdog = stallWatchdog(stalled, subagentTimeoutMs ?? defaultSubagentStallTimeoutMs);
    void dispatch(() => mailbox.submit(turn, AbortSignal.any([signal, stalled.signal]), 'background', event => {
      watchdog.progress(event.type === 'activity' ? event.waitMs : 0);
    }), job).finally(watchdog.stop);
  }

  async function executeExtensionJob(job: TriggerJob, quietHours: boolean, policyTimezone: string) {
    const source = `trigger:${job.event.source}:${job.event.kind}`;
    const exploration = isExploration(job);
    const decision = await runExtension!({
      principalId: job.event.principal,
      extensionId: job.extensionId!,
      caller: job.event.source === 'schedule' ? 'schedule' : 'trigger',
      eventId: job.eventId,
      source: job.event.source,
      kind: job.event.kind,
      ruleId: job.ruleId,
      timezone: job.timezone ?? policyTimezone,
      allowedTools: job.allowedTools,
      ...(exploration && { denyNotify: true }),
      inboxPolicy: job.inboxPolicy,
      input: {
        eventId: job.eventId,
        source: job.event.source,
        kind: job.event.kind,
        ruleId: job.ruleId,
        dedupeKey: job.event.dedupeKey,
        priority: job.priority,
        quietHours,
        summary: job.event.summary,
        timestamp: job.event.timestamp,
        payload: job.event.payload,
        ...(job.extensionInput !== undefined && { config: job.extensionInput }),
      },
    }, signal);

    if (signal.aborted) return;
    if (!decision.ok) {
      console.warn(JSON.stringify({
        event: 'extension_trigger_failed', eventId: job.eventId, extensionId: job.extensionId,
        status: decision.status, rolledBackTo: decision.rolledBackTo, circuitOpened: decision.circuitOpened,
      }));
      if (job.fallbackPolicy === 'escalate_agent') {
        dispatchAgent(job, quietHours, policyTimezone, { extensionFailureNote: decision.error });
        return;
      }
      if (job.fallbackPolicy === 'notify_template' && !exploration) {
        await sendTemplateFallback(job, decision.error);
        return;
      }
      recordExtensionOutcome?.({
        principalId: job.event.principal, id: job.eventId, source, status: 'failed', notified: false,
        summary: `Extension ${job.extensionId} failed (${decision.status}): ${decision.error}`,
        inboxPolicy: job.inboxPolicy, recordInbox: true,
      });
      return;
    }

    if (decision.action === 'noop') return;
    if (decision.action === 'complete') {
      if (decision.summary || decision.inbox) {
        recordExtensionOutcome?.({
          principalId: job.event.principal, id: job.eventId, source, status: 'completed', notified: false,
          summary: decision.summary ?? `Extension ${job.extensionId} completed.`,
          inboxPolicy: job.inboxPolicy, recordInbox: Boolean(decision.inbox),
        });
      }
      return;
    }
    if (decision.action === 'notify') {
      try {
        if (exploration) {
          const saved = store.subagents.reviewExploration(job.event.principal, job.eventId,
            'extension:' + job.extensionId, decision.text);
          if (!saved) throw new AgentTurnError('capacity');
          recordExtensionOutcome?.({
            principalId: job.event.principal, id: job.eventId, source, status: 'completed',
            notified: false, summary: decision.summary ?? decision.text, recordInbox: false,
          });
          return;
        }
        const receipt = await store.notify(job.event.principal, {
          urgency: decision.urgency ?? job.priority,
          title: decision.title,
          text: decision.text,
          speakText: decision.speakText,
          channels: decision.channels,
          dedupeKey: decision.dedupeKey,
          dedupeWindowSeconds: decision.dedupeWindowSeconds,
        }, signal);
        recordExtensionOutcome?.({
          principalId: job.event.principal, id: job.eventId, source, status: 'completed',
          notified: !receipt.deduped,
          summary: decision.summary ?? decision.text,
          inboxPolicy: job.inboxPolicy,
          recordInbox: decision.inbox ?? !receipt.deduped,
        });
      } catch (error) {
        if (!signal.aborted) {
          console.warn(JSON.stringify({ event: 'extension_notify_failed', eventId: job.eventId, extensionId: job.extensionId }));
          recordExtensionOutcome?.({
            principalId: job.event.principal, id: job.eventId, source, status: 'failed', notified: false,
            summary: `Extension ${job.extensionId} notify failed: ${error instanceof Error ? error.message : 'unavailable'}`,
            inboxPolicy: job.inboxPolicy, recordInbox: true,
          });
        }
      }
      return;
    }
    // action === 'escalate'
    dispatchAgent(job, quietHours, policyTimezone, {
      extensionContext: decision.context,
      overrideInstruction: decision.instruction,
      overrideModel: decision.model,
      narrowAllowedTools: decision.allowedTools,
    });
  }

  function enqueue(job: TriggerJob) {
    if (signal.aborted) return;
    const policy = store.getPolicy(job.event.principal);
    const quietHours = quietHoursActive(policy, store.now());
    if (job.handlerType === 'extension' && job.extensionId && runExtension) {
      void executeExtensionJob(job, quietHours, policy.timezone).catch(() => {
        if (!signal.aborted) console.warn(JSON.stringify({ event: 'extension_trigger_dispatch_error', eventId: job.eventId }));
      });
      return;
    }
    dispatchAgent(job, quietHours, policy.timezone);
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
