import { randomBytes } from 'node:crypto';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import type { BootstrapMetrics } from './episodes.js';
import type { Output, Turn } from './contract.js';
import type { TurnErrorCategory } from './turn.js';
import { credential } from './credentials.js';

type Value = string | number | boolean | string[];
type Attributes = Record<string, Value>;
type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: 1;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: ReturnType<typeof attributes>;
  status?: { code: 2 };
};

function attributes(data: Attributes) {
  return Object.entries(data).map(([key, value]) => ({
    key,
    value: Array.isArray(value) ? { arrayValue: { values: value.map(stringValue => ({ stringValue })) } }
      : typeof value === 'boolean' ? { boolValue: value }
      : typeof value === 'number' ? (Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value })
      : { stringValue: value },
  }));
}

const maxSpans = 128;

export class TelemetryExporter {
  private readonly queue: Span[] = [];
  private timer?: NodeJS.Timeout;
  private inFlight = 0;
  private lastWarning = -Infinity;

  private constructor(private readonly url: URL, private readonly authorization: string) {}

  static async fromEnv(env: NodeJS.ProcessEnv) {
    if (!env.HOMEVIEW_LANGFUSE_URL) return;
    try {
      const auth = await credential(env, 'HOMEVIEW_LANGFUSE_AUTH', 'homeview-langfuse-auth');
      if (!auth) return;
      const url = new URL(env.HOMEVIEW_LANGFUSE_URL);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
      return new TelemetryExporter(url, auth.startsWith('Basic ') ? auth : 'Basic ' + Buffer.from(auth).toString('base64'));
    } catch {
      console.warn('Langfuse telemetry configuration unavailable');
    }
  }

  start(name: string, data: Attributes, parent?: TelemetrySpan, started = performance.now()): TelemetrySpan {
    const nanos = (time: number) => BigInt(Math.round(performance.timeOrigin * 1e6)) + BigInt(Math.round(time * 1e6));
    const traceId = parent?.traceId ?? randomBytes(16).toString('hex');
    const spanId = randomBytes(8).toString('hex');
    let ended = false;
    return {
      traceId, spanId,
      end: (extra = {}, isError = false) => {
        if (ended) return;
        ended = true;
        if (this.queue.length + this.inFlight >= maxSpans) return;
        try {
          this.queue.push({
            traceId, spanId, parentSpanId: parent?.spanId, name, kind: 1,
            startTimeUnixNano: String(nanos(started)), endTimeUnixNano: String(nanos(performance.now())),
            attributes: attributes({ ...data, ...extra, ...(isError && { 'langfuse.observation.level': 'ERROR' }) }),
            ...(isError && { status: { code: 2 } }),
          });
          this.schedule();
        } catch {
          this.warn();
        }
      },
    };
  }

  private schedule() {
    if (this.inFlight || this.timer || !this.queue.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 5).unref();
  }

  private warn() {
    const now = Date.now();
    if (now - this.lastWarning < 60_000) return;
    this.lastWarning = now;
    console.warn('Langfuse telemetry export failed');
  }

  private async flush() {
    const spans = this.queue.splice(0);
    this.inFlight = spans.length;
    try {
      const response = await fetch(this.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(2000),
        headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resourceSpans: [{
          resource: { attributes: attributes({ 'service.name': 'homeview-agent' }) },
          scopeSpans: [{ scope: { name: 'homeview-agent' }, spans }],
        }] }),
      });
      await response.body?.cancel();
      if (!response.ok) this.warn();
    } catch {
      this.warn();
    } finally {
      this.inFlight = 0;
      this.schedule();
    }
  }
}

export type TelemetrySpan = {
  traceId: string;
  spanId: string;
  end: (data?: Attributes, isError?: boolean) => void;
};

const knownArguments: Record<string, readonly string[]> = {
  get_surface_state: [], codemode: ['code'], bash: ['command', 'timeout'], web_search: ['query', 'limit'],
  speak: ['text'], render_a2ui: ['messages'],
  compact_context: ['instructions', 'keepRecentTokens'],
  work_context: ['action', 'workId', 'text', 'next', 'cursor'],
  spawn_subagent: ['task', 'workId', 'model', 'contextBrief', 'notifyOnComplete', 'returnToParent', 'allowedTools'],
  subagent_list: ['status', 'limit', 'cursor'], subagent_get: ['id', 'offset'], subagent_events: ['id', 'after', 'limit'],
  subagent_verify: ['id', 'question'], subagent_cancel: ['id'], subagent_steer: ['id', 'text'],
  update_state: ['action', 'section', 'op', 'match', 'content'],
  recall: ['query'], recall_wait: ['id'],
  history_search: ['query', 'episode_id', 'limit', 'after', 'worker_task_id'],
  schedule_upsert: ['id', 'name', 'kind', 'runAt', 'delaySeconds', 'cronExpr', 'intervalSeconds', 'timezone', 'prompt', 'priority', 'enabled', 'model', 'inheritContext', 'inboxPolicy', 'handlerType', 'extensionId', 'extensionInput', 'fallbackPolicy', 'allowedTools'],
  schedule_list: ['includeDisabled'],
  schedule_delete: ['id'],
  trigger_rule_upsert: ['id', 'source', 'eventMatch', 'mode', 'cooldownSeconds', 'dedupeWindowSeconds', 'priority', 'respectQuietHours', 'instruction', 'model', 'inheritContext', 'inboxPolicy', 'handlerType', 'extensionId', 'extensionInput', 'fallbackPolicy', 'allowedTools'],
  trigger_rule_list: [],
  trigger_rule_delete: ['id'],
  trigger_history_list: ['source', 'decision', 'limit'],
  attention_policy_get: [],
  attention_policy_set: ['quietStart', 'quietEnd', 'timezone', 'allowCriticalInQuiet', 'defaultSpeak', 'reset'],
  notify_user: ['urgency', 'title', 'text', 'speakText', 'channels', 'dedupeKey', 'dedupeWindowSeconds'],
  report_outcome: ['reason', 'title', 'text'],
  extension_manage: ['action', 'id', 'version', 'code', 'manifest', 'changelog', 'includeDisabled', 'includeCode', 'clearKv', 'input', 'replayTriggerEventId', 'dryRun', 'mockTools', 'prefix', 'limit'],
  extension_call: ['id', 'input'],
};

export function observeExtensionRun(exporter: TelemetryExporter, info: {
  principal: string;
  extensionId: string;
  caller: 'trigger' | 'schedule';
  eventId: string;
  source: string;
  kind: string;
}) {
  const input = JSON.stringify({
    extensionId: info.extensionId, caller: info.caller, eventId: info.eventId, source: info.source, kind: info.kind,
  });
  const root = exporter.start('extension-run', {
    'user.id': info.principal, 'session.id': info.principal, 'langfuse.user.id': info.principal, 'langfuse.session.id': info.principal,
    'langfuse.trace.name': 'homeview-extension',
    'langfuse.trace.tags': ['homeview', 'extension', info.caller],
    'langfuse.observation.type': 'span',
    'homeview.extension.id': info.extensionId,
    'homeview.extension.caller': info.caller,
    'langfuse.trace.input': input,
    'langfuse.observation.input': input,
  });
  return {
    finish(outcome: {
      ok: boolean;
      status?: string;
      action?: string;
      version?: number;
      durationMs: number;
      rolledBackTo?: number;
      circuitOpened?: boolean;
      error?: string;
    }) {
      root.end({
        'homeview.extension.duration_ms': outcome.durationMs,
        ...(outcome.version !== undefined && { 'homeview.extension.version': outcome.version }),
        ...(outcome.action && { 'homeview.extension.action': outcome.action }),
        ...(outcome.status && { 'homeview.extension.status': outcome.status }),
        ...(outcome.rolledBackTo !== undefined && { 'homeview.extension.rolled_back_to': outcome.rolledBackTo }),
        ...(outcome.circuitOpened !== undefined && { 'homeview.extension.circuit_opened': outcome.circuitOpened }),
        'langfuse.observation.output': JSON.stringify({
          ok: outcome.ok,
          ...(outcome.action && { action: outcome.action }),
          ...(outcome.status && { status: outcome.status }),
          ...(outcome.version !== undefined && { version: outcome.version }),
          durationMs: outcome.durationMs,
          ...(outcome.rolledBackTo !== undefined && { rolledBackTo: outcome.rolledBackTo }),
          ...(outcome.circuitOpened !== undefined && { circuitOpened: outcome.circuitOpened }),
          ...(outcome.error && { error: outcome.error }),
        }),
      }, !outcome.ok);
    },
  };
}

type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };

export function usageAttributes(usage?: UsageTotals): Attributes {
  if (!usage) return {};
  return {
    'gen_ai.usage.input_tokens': usage.input + usage.cacheRead + usage.cacheWrite,
    'gen_ai.usage.output_tokens': usage.output,
    'gen_ai.usage.cache_read_input_tokens': usage.cacheRead,
    'gen_ai.usage.total_tokens': usage.totalTokens,
    'langfuse.observation.usage_details': JSON.stringify({
      input: usage.input, output: usage.output, cache_read_input_tokens: usage.cacheRead,
      ...(usage.cacheWrite > 0 && { cache_creation_input_tokens: usage.cacheWrite }),
      total: usage.totalTokens,
    }),
  };
}

export function observeReflection(exporter: TelemetryExporter, info: {
  principal: string;
  episodeId: string;
  model: string;
  kind: 'idle' | 'catchup';
  attempt: number;
}) {
  const input = JSON.stringify({ episodeId: info.episodeId, kind: info.kind, attempt: info.attempt });
  const root = exporter.start('episode-reflection', {
    'user.id': info.principal, 'session.id': info.principal, 'langfuse.user.id': info.principal, 'langfuse.session.id': info.principal,
    'langfuse.trace.name': 'homeview-reflection',
    'langfuse.trace.tags': ['homeview', 'reflection', info.kind],
    'langfuse.observation.type': 'generation',
    'gen_ai.request.model': info.model,
    'langfuse.trace.input': input,
    'langfuse.observation.input': input,
  });
  return {
    finish(outcome: {
      ok: boolean;
      error?: string;
      usage?: UsageTotals;
      summaryChars?: number;
      memoryOps?: number;
      consolidated?: boolean;
    }) {
      root.end({
        ...(outcome.usage && {
          ...usageAttributes(outcome.usage),
          'gen_ai.usage.cache_read.input_tokens': outcome.usage.cacheRead,
          'gen_ai.usage.cache_creation.input_tokens': outcome.usage.cacheWrite,
        }),
        'langfuse.observation.output': JSON.stringify({
          ok: outcome.ok,
          ...(outcome.summaryChars !== undefined && { summaryChars: outcome.summaryChars }),
          ...(outcome.memoryOps !== undefined && { memoryOps: outcome.memoryOps }),
          ...(outcome.consolidated !== undefined && { consolidated: outcome.consolidated }),
          ...(outcome.error && { error: outcome.error }),
        }),
      }, !outcome.ok);
    },
  };
}

function redactedToolArguments(keys: readonly string[], args: unknown) {
  return JSON.stringify(Object.fromEntries(keys
    .filter(key => args && typeof args === 'object' && Object.hasOwn(args, key))
    .map(key => [key, '[redacted]'])));
}

// Never copy a tool exception or any argument to telemetry. Pi validation
// failures can include the complete submitted batch, even on nested calls.
function knowledgeFailure(result: unknown): Attributes {
  const blocks = (result as { content?: unknown })?.content;
  const first = Array.isArray(blocks) && blocks.find(block => block?.type === 'text');
  const text = typeof first?.text === 'string' ? first.text.slice(0, 512) : '';
  const tagged = /\bknowledge_error=(value_length|value_shape|prop_count|qualifiers|summary|secret|reference|alias|role|entity|graph)\b(?: ops\[(\d{1,2})\])?/.exec(text);
  const code = /Validation failed for tool|Input validation error|unknown field/i.test(text) ? 'arguments'
    : tagged?.[1] ?? (/timed out|timeout/i.test(text) ? 'timeout' : 'other');
  const index = Number(tagged?.[2]);
  return { 'homeview.knowledge.error': code,
    ...(code === tagged?.[1] && index < 64 && { 'homeview.knowledge.op_index': index }) };
}

export function observeTurn(exporter: TelemetryExporter, turn: Turn, principal: string, model: string,
  mcpArgumentKeys: (name: string) => readonly string[] | undefined = () => undefined,
  modelAlias?: string) {
  const input = JSON.stringify({ characters: turn.text.length, inputMode: turn.inputMode ?? 'text', request: turn.request });
  const root = exporter.start('turn', {
    'user.id': principal, 'session.id': principal, 'langfuse.user.id': principal, 'langfuse.session.id': principal,
    'langfuse.trace.name': 'homeview-turn',
    'langfuse.trace.tags': ['homeview', turn.request, ...(modelAlias ? ['model:' + modelAlias] : [])],
    'langfuse.observation.type': 'agent', 'langfuse.trace.input': input, 'langfuse.observation.input': input,
    ...(modelAlias && { 'homeview.model.alias': modelAlias }),
  });
  let generation: TelemetrySpan | undefined;
  let generationStarted = 0;
  let firstToken: number | undefined;
  let compaction: TelemetrySpan | undefined;
  let bootstrap: BootstrapMetrics | undefined;
  const tools = new Map<string, { span: TelemetrySpan; started: number }>();
  const knowledgeCalls = new Map<string, number>();

  return {
    root,
    setBootstrapMetrics(metrics: BootstrapMetrics) {
      bootstrap = metrics;
    },
    event(event: AgentSessionEvent, cycleStarted: number) {
      switch (event.type) {
        case 'message_start':
          if (event.message.role === 'assistant') {
            generationStarted = cycleStarted;
            firstToken = undefined;
            const requestModel = event.message.model && event.message.model !== 'auto' ? event.message.model : model;
            generation = exporter.start('generation', { 'langfuse.observation.type': 'generation',
              'gen_ai.request.model': requestModel, ...(modelAlias && { 'homeview.model.alias': modelAlias }) },
              root, cycleStarted);
          }
          break;
        case 'message_update':
          if (firstToken === undefined && ['text_delta', 'thinking_delta', 'toolcall_delta', 'toolcall_start']
            .includes(event.assistantMessageEvent.type)) firstToken = performance.now();
          break;
        case 'message_end':
          if (event.message.role === 'assistant' && generation) {
            const { model, usage, stopReason } = event.message;
            generation.end({
              'langfuse.observation.model.name': model, 'gen_ai.response.model': model,
              ...usageAttributes(usage),
              'gen_ai.response.finish_reasons': [stopReason], stopReason,
              ...(firstToken !== undefined && {
                'langfuse.observation.completion_start_time': new Date(performance.timeOrigin + firstToken).toISOString(),
                ttftMs: Math.round(firstToken - generationStarted),
              }),
            }, !['stop', 'toolUse'].includes(stopReason));
            generation = undefined;
          }
          break;
        case 'tool_execution_start': {
          const started = performance.now();
          const keys = Object.hasOwn(knownArguments, event.toolName) ? knownArguments[event.toolName]
            : /^mcp__[a-z0-9_-]+__[a-zA-Z0-9_-]+$/.test(event.toolName) ? mcpArgumentKeys(event.toolName) : undefined;
          const toolName = keys ? event.toolName : 'unrecognized';
          const knowledge = toolName.startsWith('mcp__knowledge__knowledge_');
          const ordinal = (knowledgeCalls.get(toolName) ?? 0) + 1;
          if (knowledge) knowledgeCalls.set(toolName, ordinal);
          tools.set(event.toolCallId, { started, span: exporter.start('tool', {
            'langfuse.observation.type': 'tool', 'gen_ai.tool.name': toolName, toolName,
            ...(knowledge && { 'homeview.knowledge.call': ordinal }),
            'langfuse.observation.input': redactedToolArguments(keys ?? [], event.args),
          }, root, started) });
          break;
        }
        case 'tool_execution_end': {
          const tool = tools.get(event.toolCallId);
          tool?.span.end({ durationMs: Math.round(event.durationMs ?? performance.now() - tool.started),
            ...(event.isError && event.toolName.startsWith('mcp__knowledge__knowledge_') && knowledgeFailure(event.result)),
            isError: event.isError }, event.isError);
          tools.delete(event.toolCallId);
          break;
        }
        case 'compaction_start':
          compaction = exporter.start('compaction', { reason: event.reason }, root);
          break;
        case 'compaction_end': {
          const details = event.result?.details as { extractedMemoriesCount?: number; model?: string } | undefined;
          compaction?.end({ ...usageAttributes(event.result?.usage),
            ...(details?.model && { 'gen_ai.response.model': details.model }),
            tokensBefore: event.result?.tokensBefore ?? 0,
            extractedMemoriesCount: details?.extractedMemoriesCount ?? 0 }, !event.result || event.aborted);
          compaction = undefined;
          break;
        }
      }
    },
    end(output: Output, error?: TurnErrorCategory) {
      generation?.end({}, true);
      compaction?.end({}, true);
      for (const { span } of tools.values()) span.end({ isError: true }, true);
      const metadata = JSON.stringify({ characters: output.text.length, speech: !!output.speech, a2uiMessages: output.a2ui?.length ?? 0 });
      root.end({ 'langfuse.trace.output': metadata, 'langfuse.observation.output': metadata,
        ...(bootstrap && {
          'homeview.bootstrap.core_memory_bytes': bootstrap.coreMemoryBytes,
          'homeview.bootstrap.working_state_bytes': bootstrap.workingStateBytes,
          'homeview.bootstrap.unseen_inbox_bytes': bootstrap.unseenInboxBytes,
          'homeview.bootstrap.recent_tail_bytes': bootstrap.recentTailBytes,
          'homeview.bootstrap.recent_episodes_bytes': bootstrap.recentEpisodesBytes,
          'homeview.bootstrap.total_bytes': bootstrap.totalBytes,
          'homeview.bootstrap.inbox_count': bootstrap.inboxCount,
        }),
        ...(error && { 'error.type': error }) }, !!error);
    },
  };
}

// Aggregate only counts and timing. Questions, text and identifiers from
// retrieved documents never belong in the memory worker spans.
export function observeMemoryTask(exporter: TelemetryExporter | undefined,
  kind: 'recall' | 'dreaming', principal: string, model: string, parent?: TelemetrySpan) {
  if (!exporter) return;
  const span = exporter.start(kind, {
    'user.id': principal, 'session.id': principal, ...(!parent && { 'langfuse.trace.name': 'homeview-' + kind }),
    'langfuse.observation.type': 'generation', 'gen_ai.request.model': model,
  }, parent);
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  let calls = 0;
  return {
    usage(usage?: typeof totals, count = 1) {
      calls += count;
      if (usage) for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += usage[key];
    },
    finish(status: string, counts: Record<string, number> = {}) {
      span.end({
        status, calls, ...counts, ...usageAttributes(totals),
      }, status === 'failed');
    },
  };
}
