import { hash, randomUUID } from 'node:crypto';
import type { ContextEvent } from '@earendil-works/pi-coding-agent';
import type { AutomationStore } from './automation.js';
import type { WorkerCall } from './mcp.js';
import { excerpt } from './subagents.js';
import { workIdOf, type WorkLink } from './work-context.js';
import type { WorkerReturn } from './worker-events.js';

type Delegate = {
  episodeId: string; requestId: string; request: string; supervisorId?: string;
  review?: WorkerReturn;
  current(): boolean;
  link(selected?: string): WorkLink;
  continued?(): void;
  evidence: WorkerEvidence;
};

// MCP text and structuredContent can serialize the same fields in different
// orders. Compare the verified identity and the exact body, including its middle.
function digest(task: Record<string, unknown>) {
  const result = task.result as { finalText?: unknown } | undefined;
  return hash('sha256', JSON.stringify([task.env, task.id ?? task.taskId, task.workspace, task.status,
    task.thread_id ?? task.threadId, task.turn_id ?? task.turnId, result?.finalText]));
}

// Proof of the agent's selection is local to this delivery. A status read,
// another sibling in the same work, or an unconfirmed submit settles nothing.
export class WorkerEvidence {
  private readonly reads = new Map<string, string>();
  private readonly candidates = new Map<string, () => void>();

  // An MCP response can be filtered by CodeMode or spilled to disk. Keep
  // only its digest until Pi builds the next input. A submit in the very
  // same script cannot acknowledge a result the model has yet to receive.
  observed(task: Record<string, unknown>, env: string, id: string, thread: string, workId: string) {
    this.candidates.set(digest(task), () => this.remember(env, id, thread, workId));
  }

  include(messages: ContextEvent['messages']) {
    if (!this.candidates.size) return;
    let start = messages.length;
    while (start && messages[start - 1]!.role !== 'assistant') start--;
    for (const message of messages.slice(start)) {
      if (message.role !== 'toolResult' || message.isError ||
        (message.toolName !== 'mcp__codex__worker_task' && message.toolName !== 'codemode')) continue;
      for (const block of message.content) {
        if (block.type !== 'text') continue;
        try {
          // A direct call renders the task as JSON. CodeMode may return the
          // task itself or its MCP envelope after the script's output header.
          const value = JSON.parse(block.text.slice(block.text.indexOf('{')));
          const task = value.structuredContent ?? value;
          this.candidates.get(digest(task))?.();
        } catch { /* Partial or transformed output cannot settle a receipt. */ }
      }
    }
    this.candidates.clear();
  }

  remember(env: string, id: string, thread: string, workId: string) {
    this.reads.set(JSON.stringify([env, thread, workId]), id);
  }
  selected(env: string, thread: string, workId: string) {
    return this.reads.get(JSON.stringify([env, thread, workId]));
  }
}

// All Worker transports use the same local authorization, receipt and
// observation boundary, including codemode and saved extensions.
export function workerCalls(store: AutomationStore, principal: string, scope: Delegate,
  redact: (text: string) => string): WorkerCall {
  const { workers, work } = store;
  return (action, args, selected) => {
    const env = args.env;
    if (typeof env !== 'string' || !env || env.length > 256 || env !== redact(env))
      throw Error('Worker call unavailable.');
    const { supervisorId, review } = scope;
    const taskId = typeof args.task_id === 'string' ? args.task_id : undefined;
    const interaction = typeof args.interaction_id === 'string' ? args.interaction_id : undefined;
    if (action === 'submit' && (typeof args.text !== 'string' || !args.text.trim()))
      throw Error('A Worker submission requires a mandate.');
    const link = action === 'submit' ? scope.link(selected) : undefined;
    const origin = link && typeof args.text === 'string' ? {
      episodeId: scope.episodeId, requestId: scope.requestId, request: excerpt(redact(scope.request), 2048),
      mandate: excerpt(redact(args.text), 2048), ...link, supervisorId,
    } : undefined;
    const key = args.request_key ?? randomUUID();
    if (origin) {
      if (typeof key !== 'string' || !key || key.length > 128 || key !== redact(key)) throw Error('Invalid request_key.');
      args.request_key = key;
    }
    const previous = origin && args.mode === 'resume' && typeof args.thread_id === 'string'
      ? scope.evidence.selected(env, args.thread_id, origin.workId) : undefined;
    let release: (() => void) | undefined;
    let firstSubmission: boolean | undefined;
    let steer: { revision: number; text: string } | undefined;
    return {
      check() {
        if (!scope.current()) throw Error('Worker call no longer current.');
        const record = taskId ? workers.lookup(principal, env, taskId) : undefined;
        const target = record ?? link;
        if (supervisorId && action !== 'submit' && record?.supervisorId !== supervisorId)
          throw Error('This child may only operate on its own Worker tasks.');
        if ((supervisorId || review) && action === 'submit' && (args.mode === 'resume' || args.mode === 'fork')
          && (typeof args.thread_id !== 'string' ||
            !workers.ownsThread(principal, supervisorId, env, args.thread_id, link?.workId, args.workspace)))
          throw Error('A private continuation can only resume its own Worker thread.');
        const workId = workIdOf(target);
        if (action === 'steer' && !review && workId && typeof args.text === 'string') {
          const direction = work.get(principal, workId);
          if (direction && !direction.paused && !direction.reported)
            steer = { revision: direction.revision, text: excerpt(redact(args.text), 512) };
        }
        const denial = action === 'respond' && args.action === 'deny';
        if (denial && ((args.decision !== undefined && args.decision !== 'decline' && args.decision !== 'cancel')
          || args.answers !== undefined || args.content !== undefined)) throw Error('Conflicting denial parameters.');
        if (action !== 'task' && action !== 'cancel' && !denial && !steer && work.restricted(principal, target))
          throw Error('The mandate changed. Only inspection, denial or cancellation is permitted.');
        if (action === 'respond' && (record?.terminal || !interaction || record?.answered?.includes(interaction)))
          throw Error('This interaction is no longer pending. Inspect the current task.');
        if (review && action !== 'task' && workers.superseded(review))
          throw Error('This return was superseded. Only inspection is permitted.');
        if (review && taskId && action !== 'task' && (taskId !== review.payload.taskId || env !== review.payload.env)
          && (!workId || workId !== workIdOf(review.origin) || record?.supervisorId))
          throw Error('A private review may only continue its own work.');
        if (action === 'respond') scope.continued?.();
        if (origin && typeof key === 'string') {
          firstSubmission = workers.submitting(principal, env, key, origin,
            typeof args.workspace === 'string' ? excerpt(redact(args.workspace), 256) : undefined, args);
          if (supervisorId) release = workers.holdUnbound(principal, env);
          scope.continued?.();
        }
      },
      rejected(details) {
        const error = details as Record<string, unknown> | undefined;
        if (origin && typeof key === 'string' && error?.status === 'rejected' && error.env === env)
          workers.rejected(principal, env, key, error.requestRef);
      },
      observe(task) {
        const id = task.id ?? task.taskId;
        if (typeof id !== 'string' || !id || id.length > 256 || redact(id) !== id
          || (taskId && taskId !== id) || (task.env && task.env !== env)) return;
        if (task.env === env && action === 'task') workers.correlate(principal, env, id, task);
        const fresh = origin && typeof key === 'string' && workers.confirm(principal, env, key, id, origin);
        const binding = workers.lookup(principal, env, id);
        if (origin && (binding?.requestKey !== key || binding.supervisorId !== supervisorId)) return;
        if (binding && ((task.requestRef && binding.requestRef && binding.requestRef !== task.requestRef)
          || (task.workspace && binding.workspace && binding.workspace !== task.workspace)
          || (task.thread_id && binding.threadId && binding.threadId !== task.thread_id)
          || (task.turn_id && binding.turnId && binding.turnId !== task.turn_id))) return;
        workers.observe(principal, env, id, task, action === 'task' || action === 'submit' ? undefined : action,
          steer, interaction);
        if (previous && (fresh || firstSubmission) && task.env === env && typeof args.workspace === 'string' && task.workspace === args.workspace)
          workers.continued(principal, env, previous, id);
        if (task.webhookSource) workers.recoverTerminal(principal, env, id, task);
        if (action === 'task' && task.env === env && taskId && binding?.supervisorId === supervisorId) {
          const observed = workers.lookup(principal, env, id);
          const result = task.result as Record<string, unknown> | null;
          if (observed?.terminal && observed.workId && observed.status === task.status && observed.threadId && observed.turnId
            && observed.threadId === (task.thread_id ?? task.threadId)
            && observed.turnId === (task.turn_id ?? task.turnId) && observed.workspace === task.workspace
            && typeof result?.finalText === 'string' && result.finalText && !result.finalTextTruncated && result.nextFinalTextCursor == null
            && (result.finalTextOffset ?? 0) === 0 && result.finalTextBytes === Buffer.byteLength(result.finalText)
            && (result.finalTextOriginalBytes ?? result.finalTextBytes) === result.finalTextBytes)
            scope.evidence.observed(task, env, id, observed.threadId, observed.workId);
        }
      },
      finish() { release?.(); },
    };
  };
}
