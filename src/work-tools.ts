import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { AutomationStore } from './automation.js';
import type { LiveSubagent } from './subagent-tools.js';
import type { McpInvoker } from './mcp.js';
import { returnEnvelopeData } from './turn.js';
import type { WorkerEvidence } from './worker-calls.js';
import { reportReader } from './worker-report.js';

export const workIdSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 128,
  description: 'Existing local workId for a continuation. Omit to group new sibling tasks from this message.' }));

export type SelectedResults = Map<string, (budget: number) => Promise<string>>;

function block(receiptId: string | undefined, status: string, data = '') {
  return ['<untrusted_result>', returnEnvelopeData({ receiptId, status }), data, '</untrusted_result>'].join('\n');
}

// Each read in this turn keeps its place. Reserve the longest status marker
// for every receipt before allocating any of the shared budget to bodies.
export async function renderSelected(selected: SelectedResults, budget: number) {
  const entries = [...selected];
  const parts: string[] = [];
  let free = budget - entries.reduce((sum, [id]) => sum + Buffer.byteLength(block(id, 'context_limit')) + 1, 0);
  if (free < 0) return block(undefined, 'context_limit');
  for (const [id, render] of entries) {
    const text = await render(free);
    free += Buffer.byteLength(block(id, 'context_limit')) - Buffer.byteLength(text);
    parts.push(text);
  }
  return parts.join('\n');
}

export function workContextTool(store: AutomationStore, principal: string, live: Map<string, LiveSubagent>,
  foreground: () => { signal: AbortSignal; evidence: WorkerEvidence; selections?: SelectedResults } | undefined,
  redact: (text: string) => string, reader: McpInvoker, redactReport: (text: string) => string) {
  const result = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    details: {}, ...('error' in data && { isError: true }) });
  return defineTool({
    name: 'work_context', label: 'Coordinate related executions',
    description: 'Foreground only. Inspect status without waiting. Read selects one queued result by workId and receiptId for your current context. Handled retires that exact result when already addressed. Open a separate goal only for independent work. Plan updates the next check. Revise records changed requirements. Pause revokes local execution and stops native children. Cancel remote tasks separately. Resume requires explicit user authority.',
    parameters: Type.Object({
      action: Type.Union(['inspect', 'read', 'handled', 'open', 'plan', 'revise', 'pause', 'resume'].map(value => Type.Literal(value))),
      workId: workIdSchema,
      receiptId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
        description: 'For inspect, pass nextCursor to continue a large snapshot.' })),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 1024,
        description: 'Goal for open. For revise, pause or resume, the latest complete constraints for this work only.' })),
      next: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'What to verify once the linked results arrive.' })),
    }, { additionalProperties: false }),
    async execute(_call, { action, workId, text, next, cursor, receiptId }) {
      const delivery = foreground();
      if (!delivery) return result({ error: 'Foreground chat only.' });
      const note = text && redact(text.trim());
      const check = next && redact(next.trim());
      const work = store.work;
      if (action === 'inspect') return result(work.page(principal, workId, cursor));
      if (action === 'open') {
        if (workId || !note) return result({ error: 'Provide a separate goal without a workId.' });
        return result(work.open(principal, note, check));
      }
      if (!workId) return result({ error: 'A known workId is required.' });
      if (action === 'read' || action === 'handled') {
        if (!receiptId) return result({ error: 'A queued receiptId is required.' });
        const worker = store.workers.queuedResult(principal, workId, receiptId);
        const child = worker ? undefined : store.subagents.queuedResult(principal, workId, receiptId);
        const selected = worker ?? child;
        if (!selected) return result({ error: 'No matching queued result.' });
        if (action === 'handled') {
          if (worker) store.workers.finish(receiptId);
          else store.subagents.handled(principal, workId, receiptId);
          delivery.selections?.delete(receiptId);
          return result({ receiptId, handled: true });
        }
        const read = worker && reportReader(worker, reader, delivery.signal, redactReport);
        delivery.selections ??= new Map();
        delivery.selections.set(receiptId, async budget => {
          const report = read ? await read(budget) : undefined;
          const data = (report && 'data' in report && report.data) || returnEnvelopeData(selected);
          const fits = Buffer.byteLength(data) <= budget;
          const status = !fits ? 'context_limit' : report?.status ?? (child && child.truncated ? 'source_limit' : 'included');
          if (worker && status === 'included') {
            const { env, taskId, workspace, threadId, turnId, status: state } = worker.payload;
            const task = store.workers.lookup(principal, env, taskId);
            if (task?.terminal && task.threadId && task.turnId && task.workspace && task.threadId === threadId
              && task.turnId === turnId && task.workspace === workspace && worker.kind === 'ticket.' + task.status
              && (state == null || state === task.status)) delivery.evidence.remember(env, taskId, task.threadId, workId);
          }
          return block(receiptId, status, fits ? data : '');
        });
        return result({ receiptId, selected: true, location: 'untrusted_result in this delivery only' });
      }
      let current;
      try { current = work.change(principal, workId, action, note, check); }
      catch (error) { return result({ error: error instanceof RangeError ? error.message : 'Work update failed.' }); }
      if (!current) return result({ error: 'Unknown workId.' });
      if (action === 'pause') {
        // Commit the revocation first. In-flight external operations may
        // already have taken effect. Never mistake a request for a stop.
        for (const child of live.values()) {
          if (child.principal === principal && child.work?.workId === workId) {
            store.subagents.cancel(principal, child.id);
            child.controller.abort();
          }
        }
        for (const child of store.subagents.waiting(principal, workId)) store.subagents.cancel(principal, child.id);
      }
      return result({ ...current, executions: work.page(principal, workId).items[0]?.executions,
        ...(action === 'pause' && { remote: 'Request worker_cancel for outstanding external tasks. Verify actual effects.' }) });
    },
  });
}
