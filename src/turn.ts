import type { Turn } from './contract.js';

export type TurnErrorCategory = 'tool_budget_exceeded' | 'model_error' | 'timeout' | 'aborted' | 'capacity' | 'empty_turn';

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
    '</turn_meta>',
    turn.text,
  ].join('\n');
}
