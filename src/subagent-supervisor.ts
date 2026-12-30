import { createHash } from 'node:crypto';
import type { AutomationStore } from './automation.js';
import type { SubagentRequest, SubagentResult } from './contract.js';
import type { DurableWork, Next } from './durable-work.js';
import type { WorkerCall } from './mcp.js';
import type { ModelPool, RoutedModel } from './models.js';
import type { Resources } from './runtime.js';
import { LiveSubagent } from './subagent-tools.js';
import type { ChildCheckpoint, SubagentReturn } from './subagents.js';
import { AgentTurnError } from './turn.js';
import { workerCalls, WorkerEvidence } from './worker-calls.js';
import type { WorkerReceipt } from './worker-events.js';

type Origin = SubagentReturn['origin'];
export type SubagentHooks = {
  live: LiveSubagent;
  evidence: WorkerEvidence;
  workerCall?: WorkerCall;
  receipt?: WorkerReceipt;
  checkpoint?: ChildCheckpoint;
  ownerMcp?: Origin['ownerMcp'];
};

export const profileDigest = (role: object, bodies: string[]) =>
  createHash('sha256').update(JSON.stringify([role, bodies])).digest('hex');

// A Durable task owns the lifetime of an assignment. Its active phase holds
// one scoped Pi session. A sleeping phase occupies neither a session nor a
// model slot. Only the host receipt transaction can authorize the next phase.
export function superviseChildren(options: {
  automation: AutomationStore; pool: ModelPool; resources?: Resources; shutdown: AbortSignal; durable: DurableWork;
  liveChildren: Map<string, LiveSubagent>; redact(text: string): string; index(): void;
  capacity(principal: string): boolean; paused(): boolean;
  execute(request: SubagentRequest, target: RoutedModel, hooks: SubagentHooks): Promise<SubagentResult>;
}) {
  const { automation, pool, resources, shutdown, liveChildren, redact, durable } = options;
  const { workers, subagents: children, work } = automation;
  // Do not store expanded role instructions, credentials or model handles.
  const admitted = new Map<string, { request: SubagentRequest; target: RoutedModel }>();
  const writes = new Map<string, () => ReturnType<typeof children.finish>>();

  function restore(principal: string, id: string, model: string, checkpoint: ChildCheckpoint) {
    const { profile, contextBrief, timezone, allowedTools } = checkpoint;
    let task = checkpoint.task;
    if (profile) {
      const snapshot = resources?.snapshot() ?? [];
      const role = snapshot.filter(r => r.kind === 'agent').find(r => r.name === profile.name);
      if (!role) throw Error();
      const bodies = snapshot.flatMap(r => r.kind === 'skill' && role.skills.includes(r.name) ? [r.body] : []);
      if (profileDigest(role, bodies) !== profile.digest) throw Error();
      task = [role.instructions, ...bodies, task].join('\n\n');
    }
    const target = pool.routeForSubagent({ model, thinkingLevel: checkpoint.thinkingLevel });
    return { request: { principalId: principal, task, source: 'subagent:' + id.slice(0, 8),
      contextBrief, timezone, allowedTools }, target };
  }

  function persist(id: string): Next {
    const saved = writes.get(id)!();
    writes.delete(id);
    if (saved?.status === 'waiting_worker') return 'again';
    if (saved?.status === 'failed') console.warn(JSON.stringify({ event: 'subagent_failed', subagentId: id, category: saved.error }));
    options.index();
    return 'done';
  }

  async function drain(principal: string, id: string): Promise<Next> {
    if (shutdown.aborted || automation.signal.aborted) return 'done';
    // A failed receipt commit retries only the write, never the model.
    if (writes.has(id)) return persist(id);
    if (options.paused() || !options.capacity(principal)) return 500;
    const job = children.resume(principal, id);
    const fresh = admitted.get(id);
    admitted.delete(id);
    if (typeof job !== 'object') return job;
    const { origin, checkpoint, receipt } = job;
    const link = { workId: origin.workId!, revision: origin.revision ?? 0 };
    const live = new LiveSubagent(children, principal, id, redact, link);
    liveChildren.set(id, live);
    let result: SubagentResult | undefined;
    let error: unknown;
    let resolved = false;
    try {
      if (!origin.workId || !origin.requestId || origin.exploration || (origin.verificationOf && !job.initial)) throw Error();
      const { request, target } = fresh ?? restore(principal, id, job.model, checkpoint);
      const evidence = new WorkerEvidence();
      const workerCall = origin.verificationOf ? undefined : workerCalls(automation, principal, {
        episodeId: origin.episodeId, requestId: origin.requestId, request: checkpoint.task, supervisorId: id,
        current: () => !live.controller.signal.aborted && liveChildren.get(id) === live && !work.restricted(principal, link),
        link(selected) {
          if (selected && selected !== link.workId) throw Error('A child may only continue its assigned work.');
          return { ...link };
        },
        evidence,
      }, redact);
      resolved = true;
      result = await options.execute(request, target, {
        live, evidence, workerCall, receipt, ownerMcp: origin.ownerMcp, checkpoint: job.initial ? undefined : checkpoint,
      });
    } catch (reason) { error = reason; }
    finally {
      liveChildren.delete(id);
      live.close();
    }
    if (automation.signal.aborted) return 'done';
    const category = !resolved ? 'continuation_unavailable' : error instanceof AgentTurnError
      ? (error.detail === 'chatgpt_limit' ? 'chatgpt_limit' : error.category) : 'model_error';
    const status = shutdown.aborted || live.interrupted ? 'interrupted' : live.controller.signal.aborted ? 'cancelled'
      : result ? 'completed' : 'failed';
    const summary = result ? redact(result.summary) : '';
    writes.set(id, () => children.finish(principal, id, status, summary,
      status === 'completed' ? null : status === 'failed' ? category : status, live.truncated,
      { receipt, checkpoint: { ...checkpoint, summary, summaryTruncated: live.truncated || undefined,
        lastDirection: live.lastDirection ?? checkpoint.lastDirection, direction: undefined } }));
    return persist(id);
  }

  return {
    drain,
    get pending() { return admitted.size; },
    reserved(principal: string) {
      return [...admitted.values()].filter(item => item.request.principalId === principal).length;
    },
    start(id: string, request: SubagentRequest, target: RoutedModel) {
      admitted.set(id, { request, target });
      durable.wake(request.principalId, id);
    },
    bind() {
      workers.wakeSupervisor = durable.wake;
      for (const { principal, id } of children.waiting()) durable.wake(principal, id);
      shutdown.addEventListener('abort', () => { workers.wakeSupervisor = undefined; }, { once: true });
    },
  };
}
