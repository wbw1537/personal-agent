import type { Turn } from './contract.js';

export type TurnErrorCategory = 'tool_budget_exceeded' | 'model_error' | 'timeout' | 'aborted' | 'capacity' | 'empty_turn'
  | 'isolated_model';

export class AgentTurnError extends Error {
  constructor(readonly category: TurnErrorCategory) {
    super(category);
    this.name = 'AgentTurnError';
  }
}

export function abortError(signal: AbortSignal) {
  return new AgentTurnError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'aborted');
}

export function resolvePrincipalId(turn: Turn, defaultPrincipal?: string) {
  return turn.principalId ?? (turn.sessionId.startsWith('test-') || turn.sessionId === 'synthetic'
    ? turn.sessionId : defaultPrincipal || turn.sessionId);
}

export function resolveReplyModes(turn: Turn) {
  return [...(turn.replyModes ?? ['text', 'speech']), ...(turn.request === 'chat' ? [] : ['scene'])];
}

function formatter(timeZone: string) {
  if (/^[+-]/.test(timeZone)) return;
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}

export function formatTurnEnvelope(turn: Turn, principalId: string, defaultTimezone?: string, now = new Date()) {
  const format = (turn.timezone && formatter(turn.timezone)) || (defaultTimezone && formatter(defaultTimezone))
    || formatter('Asia/Shanghai')!;
  const parts = Object.fromEntries(format.formatToParts(now).map(({ type, value }) => [type, value]));
  const hour = Number(parts.hour);
  const period = hour < 5 || hour >= 22 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const offset = parts.timeZoneName?.slice(3) || '+00:00';
  const sceneMode = turn.request === 'preview' ? 'pinned' : turn.request === 'temporary' ? 'temporary' : 'none';
  const replyModes = resolveReplyModes(turn);
  const trigger = turn.trigger;
  // Escape anything that could create a new header field or close the trusted envelope.
  const kind = trigger?.kind.replace(/[<>\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const modelAlias = turn.model ?? trigger?.model;
  return [
    '<turn_meta>',
    `time: ${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset} (${parts.weekday}, ${period})`,
    'timezone: ' + format.resolvedOptions().timeZone,
    'principal: ' + principalId,
    'source: ' + (trigger ? `trigger:${trigger.source}:${kind}` : 'homeview:' + (turn.originSurfaceId ?? turn.sessionId)),
    'kind: ' + (trigger ? 'trigger' : 'user_turn'),
    ...(trigger ? [`rule_id: ${trigger.ruleId ?? 'none'}`, `quiet_hours: ${trigger.quietHours ? 'active' : 'inactive'}`] : []),
    'input_mode: ' + (turn.inputMode ?? 'text'),
    'reply_modes: ' + replyModes.join(','),
    'scene_mode: ' + sceneMode,
    ...(modelAlias ? ['model_alias: ' + modelAlias] : []),
    '</turn_meta>',
    turn.text,
  ].join('\n');
}

export function formatSubagentEnvelope(options: {
  principalId: string;
  source: string;
  task: string;
  modelAlias: string;
  contextBrief?: string;
  notifyOnComplete: boolean;
  timezone?: string;
  defaultTimezone?: string;
  trigger?: Turn['trigger'];
}, now = new Date()) {
  const format = (options.timezone && formatter(options.timezone))
    || (options.defaultTimezone && formatter(options.defaultTimezone))
    || formatter('Asia/Shanghai')!;
  const parts = Object.fromEntries(format.formatToParts(now).map(({ type, value }) => [type, value]));
  const hour = Number(parts.hour);
  const period = hour < 5 || hour >= 22 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
  const offset = parts.timeZoneName?.slice(3) || '+00:00';
  const trigger = options.trigger;
  const kind = trigger?.kind.replace(/[<>\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
  const source = trigger ? `trigger:${trigger.source}:${kind}` : options.source;
  const lines = [
    '<turn_meta>',
    `time: ${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset} (${parts.weekday}, ${period})`,
    'timezone: ' + format.resolvedOptions().timeZone,
    'principal: ' + options.principalId,
    'source: ' + source,
    'kind: ' + (trigger ? 'trigger' : 'subagent'),
    ...(trigger ? [`rule_id: ${trigger.ruleId ?? 'none'}`, `quiet_hours: ${trigger.quietHours ? 'active' : 'inactive'}`] : []),
    'input_mode: text',
    'reply_modes: text',
    'scene_mode: none',
    'model_alias: ' + options.modelAlias,
    '</turn_meta>',
  ];
  if (options.contextBrief) {
    const brief = JSON.stringify(options.contextBrief).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
    lines.push('<context_brief>', brief, '</context_brief>');
  }
  if (trigger) {
    lines.push(options.task);
  } else {
    lines.push(
      '<subagent_task>',
      options.notifyOnComplete
        ? 'You are running asynchronously as a subagent. Complete the task using available tools. When finished, call notify_user directly to deliver the result to the user, then output a concise final summary for the main conversation log.'
        : 'You are running asynchronously as a subagent. Complete the task using available tools and output a concise final summary for the main conversation log without calling notify_user.',
      'Task: ' + options.task,
      '</subagent_task>',
    );
  }
  return lines.join('\n');
}

export function parseTurnMeta(text: string): Record<string, string> {
  if (!text.startsWith('<turn_meta>\n')) return {};
  const end = text.indexOf('\n</turn_meta>');
  if (end < 0) return {};
  const result: Record<string, string> = {};
  for (const line of text.slice('<turn_meta>\n'.length, end).split('\n')) {
    const colon = line.indexOf(': ');
    if (colon <= 0) continue;
    result[line.slice(0, colon)] = line.slice(colon + 2);
  }
  return result;
}
