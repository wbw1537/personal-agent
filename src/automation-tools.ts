import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { TProperties } from 'typebox';
import { automationError, type AutomationStore, ruleModes, scheduleKinds } from './automation.js';
import { fallbackPolicies, handlerTypes, inboxPolicies, proactiveChannels, triggerDecisions, urgencies } from './contract.js';

const object = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const string = (maxLength: number, minLength = 1) => Type.String({ minLength, maxLength });
const id = string(160);
const timezone = string(64);
const urgency = Type.Union(urgencies.map(value => Type.Literal(value)));
const inboxPolicy = Type.Union(inboxPolicies.map(value => Type.Literal(value)));
const handlerType = Type.Union(handlerTypes.map(value => Type.Literal(value)));
const fallbackPolicy = Type.Union(fallbackPolicies.map(value => Type.Literal(value)));
const allowedTools = Type.Array(string(129), { maxItems: 64 });
const extensionInput = Type.Record(Type.String(), Type.Unknown());
const source = Type.String({ minLength: 1, maxLength: 32, pattern: '^[a-z][a-z0-9_-]{0,31}$' });
const decision = Type.Union(triggerDecisions.map(value => Type.Literal(value)));
const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });

export function automationTools(store: AutomationStore, principal: string, signalForTurn: () => AbortSignal | undefined,
  onNotified?: (text: string) => void, canNotify?: () => boolean) {
  async function perform(operation: (signal: AbortSignal) => unknown) {
    const signal = signalForTurn();
    if (!signal || signal.aborted) return { ...result({ error: 'Automation unavailable for this turn.' }), isError: true };
    try { return result(await operation(signal)); }
    catch (error) { return { ...result({ error: automationError(error) }), isError: true }; }
  }
  return [
    defineTool({
      name: 'schedule_upsert', label: 'Save schedule', description: 'Create or update a one-shot, interval or cron schedule. Set handlerType="extension" with extensionId to run a saved extension without waking the LLM (optional fallbackPolicy & allowedTools). Set enabled false to pause it.',
      parameters: object({
        id: Type.Optional(id), name: string(160), kind: Type.Union(scheduleKinds.map(value => Type.Literal(value))),
        runAt: Type.Optional(string(64)), delaySeconds: Type.Optional(Type.Integer({ minimum: 10 })),
        cronExpr: Type.Optional(string(256)), intervalSeconds: Type.Optional(Type.Integer({ minimum: 60 })),
        timezone: Type.Optional(timezone), prompt: Type.Optional(string(1000, 0)), priority: Type.Optional(urgency), enabled: Type.Optional(Type.Boolean()),
        model: Type.Optional(Type.Union([string(225), Type.Null()], { description: 'Model ID or preset. Omit to keep, null to inherit.' })), inheritContext: Type.Optional(Type.Boolean({ description: 'Legacy storage field. Schedules run in isolated sessions.' })),
        inboxPolicy: Type.Optional(inboxPolicy),
        handlerType: Type.Optional(handlerType),
        extensionId: Type.Optional(string(64)),
        extensionInput: Type.Optional(extensionInput),
        fallbackPolicy: Type.Optional(fallbackPolicy),
        allowedTools: Type.Optional(allowedTools),
      }),
      async execute(_id, input) { return perform(() => store.upsertSchedule(principal, input)); },
    }),
    defineTool({
      name: 'schedule_list', label: 'List schedules', description: 'Inspect your schedules and their next run times. Include disabled schedules if requested.',
      parameters: object({ includeDisabled: Type.Optional(Type.Boolean()) }),
      async execute(_id, { includeDisabled }) { return perform(() => store.listSchedules(principal, includeDisabled)); },
    }),
    defineTool({
      name: 'schedule_delete', label: 'Delete schedule', description: 'Permanently remove one of your schedules by ID.',
      parameters: object({ id }),
      async execute(_id, input) { return perform(() => store.deleteSchedule(principal, input.id)); },
    }),
    defineTool({
      name: 'trigger_rule_upsert', label: 'Save trigger rule', description: 'Configure how to handle an event. Use off to pause, observe to audit, or auto to act. Set handlerType="extension" with extensionId for deterministic zero-LLM handling with optional escalate, fallbackPolicy, and allowedTools.',
      parameters: object({
        id, source, eventMatch: string(256), mode: Type.Union(ruleModes.map(value => Type.Literal(value))),
        cooldownSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86400 })),
        dedupeWindowSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86400 })),
        priority: Type.Optional(urgency), respectQuietHours: Type.Optional(Type.Boolean()), instruction: Type.Optional(string(1000, 0)),
        model: Type.Optional(Type.Union([string(225), Type.Null()], { description: 'Model ID or preset. Omit to keep, null to inherit.' })), inheritContext: Type.Optional(Type.Boolean({ description: 'Legacy storage field. Triggers run in isolated sessions.' })),
        inboxPolicy: Type.Optional(inboxPolicy),
        handlerType: Type.Optional(handlerType),
        extensionId: Type.Optional(string(64)),
        extensionInput: Type.Optional(extensionInput),
        fallbackPolicy: Type.Optional(fallbackPolicy),
        allowedTools: Type.Optional(allowedTools),
      }),
      async execute(_id, input) { return perform(() => store.upsertRule(principal, input)); },
    }),
    defineTool({
      name: 'trigger_rule_list', label: 'List trigger rules', description: 'Inspect your trigger rules and their current modes and settings.',
      parameters: object({}),
      async execute() { return perform(() => store.listRules(principal)); },
    }),
    defineTool({
      name: 'trigger_rule_delete', label: 'Delete trigger rule', description: 'Permanently remove one of your trigger rules by ID.',
      parameters: object({ id }),
      async execute(_id, input) { return perform(() => store.deleteRule(principal, input.id)); },
    }),
    defineTool({
      name: 'trigger_history_list', label: 'Inspect trigger history', description: 'Review recent trigger decisions and untrusted event data to tune your rules.',
      parameters: object({ source: Type.Optional(source), decision: Type.Optional(decision),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })) }),
      async execute(_id, input) { return perform(() => store.listHistory(principal, input)); },
    }),
    defineTool({
      name: 'attention_policy_get', label: 'Read attention policy', description: 'Inspect your quiet hours and speech default.',
      parameters: object({}),
      async execute() { return perform(() => store.getPolicy(principal)); },
    }),
    defineTool({
      name: 'attention_policy_set', label: 'Set attention policy',
      description: 'Update quiet hours (equal endpoints disable the window) and default speech. Use reset alone to delete custom settings.',
      parameters: object({
        quietStart: Type.Optional(string(5)), quietEnd: Type.Optional(string(5)), timezone: Type.Optional(timezone),
        allowCriticalInQuiet: Type.Optional(Type.Boolean()),
        defaultSpeak: Type.Optional(Type.Boolean()), reset: Type.Optional(Type.Boolean()),
      }),
      async execute(_id, input) { return perform(() => store.setPolicy(principal, input)); },
    }),
    defineTool({
      name: 'notify_user', label: 'Notify user',
      description: 'Deliver a proactive notification. Omit channels to reach both astrbot (QQ) and the private Android app. Specify channels only to restrict delivery or include surface for the HomeView screen/speaker when HomeView presence or Home Assistant context indicates the user is available. Use critical for genuinely urgent events. Quiet hours suppress non-critical speech. An empty speakText requests silent delivery.',
      parameters: object({
        urgency, title: Type.Optional(string(160)), text: string(3000), speakText: Type.Optional(string(500, 0)),
        channels: Type.Optional(Type.Array(Type.Union(proactiveChannels.map(v => Type.Literal(v))),
          { minItems: 1, maxItems: proactiveChannels.length, uniqueItems: true })),
        dedupeKey: Type.Optional(string(160)),
        dedupeWindowSeconds: Type.Optional(Type.Integer({ minimum: 0, maximum: 86400 })),
      }),
      async execute(_id, input) {
        if (canNotify && !canNotify()) {
          return { ...result({ error: 'Direct notification disabled for this turn.' }), isError: true };
        }
        return perform(async signal => {
          const receipt = await store.notify(principal, input, signal);
          if (!receipt.deduped) onNotified?.(input.text);
          return receipt;
        });
      },
    }),
  ];
}
