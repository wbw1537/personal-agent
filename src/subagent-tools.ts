import { randomUUID } from 'node:crypto';
import { defineTool, type AgentSession, type AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { Turn } from './contract.js';
import { exactToolNamePattern } from './extension-policy.js';
import { excerpt, subagentStatuses, type Direction, type SubagentStore, type SubagentUsage } from './subagents.js';
import { safePreview } from './tool-summary.js';
import { internalTurn, returnEnvelopeData } from './turn.js';
import type { WorkContexts, WorkLink } from './work-context.js';

export function redactSubagentText(text: string, secrets: readonly string[], source: 'summary' | 'worker-report' = 'summary') {
  for (const key of secrets) if (key) text = text.replaceAll(key, '[redacted]');
  // A Bearer credential cannot start with a Han character. Keep Chinese
  // explanations of the scheme in reports. Still scan the rest of that line
  // for other credentials, including a second Bearer value.
  const bearer = source === 'worker-report'
    ? /\bbearer\b(?![ \t]+\p{Script=Han})["']?(?:[ \t]*[=:]|[ \t])[^\n]*/giu
    : /\bbearer\b["']?(?:[ \t]*[=:]|[ \t])[^\n]*/gi;
  return text.replace(/<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi, '[redacted]')
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[redacted]')
    .replace(bearer, '[redacted]')
    .replace(/\b(?:authorization|password|passwd|passphrase|secret|cookie|(?:[\w-]{1,128}[-_])?(?:api[-_]?key|token|credentials?|private[-_]?key))\b["']?(?:[ \t]*[=:]|[ \t])[^\n]*/gi, '[redacted]')
    .replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@')
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w+|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, '[redacted]')
    .replace(/[\p{Cc}\p{Cf}]/gu, ch => ch === '\n' ? ch : ' ');
}

// Keep live capabilities only in memory. Only Pi's announcement of the exact
// queued message counts as consumption. Durable owns any subsequent phase.
export class LiveSubagent {
  readonly controller = new AbortController();
  private readonly pending = new Map<string, Direction[]>();
  private batch: string[] = [];
  lastDirection?: string;
  interrupted = false;
  private session?: AgentSession;
  private readonly tools = new Map<string, { name: string; start: number }>();
  private usage?: SubagentUsage;
  private updated = 0;
  truncated = false;

  constructor(private readonly store: SubagentStore, readonly principal: string, readonly id: string,
    readonly redact: (text: string) => string, readonly work: WorkLink) {}

  close() {
    this.session = undefined;
  }

  private message({ id, text }: Direction) {
    return '<subagent_steer>\nParent clarification within the original task and permissions only.\n'
      + returnEnvelopeData({ id, text }) + '\n</subagent_steer>';
  }

  initialInput(envelope: string) {
    const directions = this.store.directions(this.principal, this.id);
    if (!directions.length) return envelope;
    const complete = [envelope, ...directions.map(item => this.message(item))].join('\n');
    this.pending.set(complete, directions);
    return complete;
  }

  async steer(item: Direction) {
    const session = this.session;
    if (!session?.isStreaming || this.controller.signal.aborted) return 'queued';
    const envelope = this.message(item);
    this.pending.set(envelope, [item]);
    // If Pi is already closing this prompt, the receipt remains pending for
    // the next Durable phase. Never race it with a second session.prompt().
    try { await session.steer(envelope); } catch { /* Still in the inbox. */ }
    return this.pending.has(envelope) ? 'queued' : 'consumed';
  }

  observe(session: AgentSession, event: AgentSessionEvent, progress?: string) {
    const currentTool = () => [...this.tools.values()].at(-1)?.name ?? null;
    const now = performance.now();
    if (event.type === 'message_start' && event.message.role === 'assistant') this.batch = [];
    if (event.type === 'message_start' && event.message.role === 'user') {
      this.session = session;
      const text = typeof event.message.content === 'string' ? event.message.content
        : event.message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
      const directions = this.pending.get(text);
      if (directions) {
        try {
          this.store.settleDirections(this.id, directions, true);
        } catch (error) {
          // A prompt with an unrecorded correction cannot safely issue tools
          // and then receive the same correction again on its next phase.
          this.interrupted = true;
          this.controller.abort();
          throw error;
        }
        this.work.revision = Math.max(this.work.revision, ...directions.map(item => item.revision));
        this.batch.push(...directions.map(item => item.text));
        this.lastDirection = this.batch.join('\n');
        this.pending.delete(text);
      }
    }
    if (event.type === 'tool_execution_start') {
      const tool = exactToolNamePattern.test(event.toolName) && session.getToolDefinition(event.toolName)
        ? event.toolName : 'unrecognized';
      this.tools.set(event.toolCallId, { name: tool, start: now });
      this.store.activity(this.id, tool, this.usage, { type: 'tool_start', tool });
    } else if (event.type === 'tool_execution_end') {
      const started = this.tools.get(event.toolCallId);
      this.tools.delete(event.toolCallId);
      this.store.activity(this.id, currentTool(), this.usage, {
        type: 'tool_end', tool: started?.name ?? 'unrecognized', success: !event.isError,
        durationMs: Math.round(started ? now - started.start : event.durationMs ?? 0),
      });
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const usage = event.message.usage;
      this.usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) {
        if (Number.isSafeInteger(usage[key]) && usage[key] >= 0) this.usage[key] += usage[key];
      }
      const summary = progress && safePreview(this.redact(progress));
      this.store.activity(this.id, currentTool(), this.usage,
        summary ? { type: 'progress', summary: excerpt(summary, 256) } : undefined);
    } else if (event.type === 'auto_retry_start') {
      this.store.activity(this.id, currentTool(), this.usage, { type: 'retry' });
    } else if (now - this.updated > 2000) {
      this.updated = now;
      this.store.activity(this.id, currentTool(), this.usage);
    }
  }
}

const id = Type.String({ minLength: 1, maxLength: 64 });
const cursor = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 16 }));
const strict = { additionalProperties: false };

export function subagentTools(store: SubagentStore, live: Map<string, LiveSubagent>, principal: string,
  activeTurn: () => Turn | undefined, contexts: WorkContexts, redact: (text: string) => string) {
  function result(value: object) {
    return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {},
      ...('error' in value && !('subagentId' in value) && { isError: true }) };
  }
  function allowed(readId?: string) {
    const turn = activeTurn();
    return turn && !turn.trigger && (!internalTurn(turn) || (readId && (turn.subagentReturn?.subagentId === readId
      || turn.subagentBatch?.some(event => event.subagentId === readId))));
  }
  const denied = () => result({ error: 'not_found' });
  return [
    defineTool({
      name: 'subagent_list', label: 'List subagents',
      description: 'Inspect your delegated tasks, newest first. Use nextCursor to continue. Do not poll.',
      parameters: Type.Object({ status: Type.Optional(Type.Union(subagentStatuses.map(value => Type.Literal(value)))), limit, cursor }, strict),
      async execute(_call, input) {
        return allowed() ? result(store.list(principal, input.status, input.limit, input.cursor)) : denied();
      },
    }),
    defineTool({
      name: 'subagent_get', label: 'Read subagent',
      description: 'Read task status, callback receipt and untrusted result. Pass nextOffset as offset for more.',
      parameters: Type.Object({ id, offset: cursor }, strict),
      async execute(_call, input) {
        return allowed(input.id) ? result(store.get(principal, input.id, input.offset)) : denied();
      },
    }),
    defineTool({
      name: 'subagent_events', label: 'Read subagent events',
      description: 'Read bounded public activity after a cursor. Check expired and use nextCursor for the next page.',
      parameters: Type.Object({ id, after: cursor, limit }, strict),
      async execute(_call, input) {
        return allowed(input.id) ? result(store.events(principal, input.id, input.after, input.limit)) : denied();
      },
    }),
    defineTool({
      name: 'subagent_cancel', label: 'Request subagent cancellation',
      description: 'Only on user authority. Request a stop. Already executed effects cannot be rolled back.',
      parameters: Type.Object({ id }, strict),
      async execute(_call, { id }) {
        if (!allowed()) return denied();
        const execution = live.get(id);
        if (execution?.principal !== principal) {
          const task = store.get(principal, id);
          if (!('status' in task)) return denied();
          if (task.endedAt === null) return result(store.cancel(principal, id));
          return result({ status: task.status, unchanged: true });
        }
        const receipt = store.cancel(principal, id);
        if (receipt.status === 'cancel_requested') execution.controller.abort();
        return result(receipt);
      },
    }),
    defineTool({
      name: 'subagent_steer', label: 'Clarify subagent task',
      description: 'Send an authorized correction to a running child or wake one awaiting its Worker. Check steerId in events for consumption.',
      parameters: Type.Object({ id, text: Type.String({ minLength: 1, maxLength: 2000, pattern: '\\S' }) }, strict),
      async execute(_call, { id, text }) {
        if (!allowed()) return denied();
        const task = store.get(principal, id);
        if (!('status' in task)) return denied();
        if (task.endedAt !== null || task.status === 'cancel_requested') return result({ error: 'not_running', status: task.status });
        const current = task.workId && contexts.get(principal, task.workId);
        if (!current || current.paused || current.reported) return result({ error: 'work_closed' });
        const item = { id: randomUUID(), text: redact(text), revision: current.revision };
        if (!store.queueSteer(principal, id, item.id, item.text, item.revision)) return result({ error: 'queue_full' });
        const execution = live.get(id);
        const status = execution?.principal === principal ? await execution.steer(item) : 'queued';
        return result({ steerId: item.id, status });
      },
    }),
  ];
}
