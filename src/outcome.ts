import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { AutomationStore } from './automation.js';
import type { Turn } from './contract.js';
import { workIdOf } from './work-context.js';

type Report = { reason: 'completed' | 'decision_required' | 'finding'; title?: string; text: string };

// A return is one opportunity for the main agent to close the user's request.
// Wait for the end of the turn so that a later delegation in the same response
// also suppresses a premature report.
export class Outcome {
  private report?: Report;
  continued = false;

  constructor(private store: AutomationStore, private principal: string, private turn: Turn,
    readonly requestId: string) {}

  private get origin() { return this.turn.worker?.origin ?? this.turn.subagentReturn?.origin; }
  private get workId() { return workIdOf(this.origin) ?? this.requestId; }

  private blocked(reason: Report['reason']) {
    const { worker, subagentReturn: child, workerDelivery } = this.turn;
    if (workerDelivery?.reviewOnly || child?.notified || (!worker && !child)
      || (worker && this.store.workers.superseded(worker))) return 'Private review only.';
    if (child?.origin.exploration) return reason === 'finding' ? undefined : 'Only an independent finding can be shared.';
    if (reason === 'finding') return 'This is a task return. Keep findings private.';
    if (this.store.work.restricted(this.principal, this.origin)) return 'Work changed or already reported. Private review only.';
    if (this.continued) return 'Work continues. Wait for the next private return.';
    if (reason === 'completed' && (worker?.kind === 'ticket.interaction_required'
      || (child?.status === 'cancelled' && !this.turn.subagentBatch?.some(item => item.status !== 'cancelled'))
      || this.store.workers.awaitingResult(this.principal, this.workId,
        workerDelivery && [workerDelivery.id, ...(this.turn.workerBatch ?? []).map(item => item.delivery.id)], this.origin?.revision)
      || this.store.subagents.awaitingResult(this.principal, this.workId,
        child && [child.subagentId, ...(this.turn.subagentBatch ?? []).map(item => item.subagentId)], this.origin?.revision))) {
      return 'Related work is still pending. Do not send progress.';
    }
  }

  propose(report: Report) {
    if (this.report) return 'A report is already pending for this review.';
    if (!report.text.trim()) return 'A report needs user-facing text.';
    const blocked = this.blocked(report.reason);
    if (!blocked) this.report = report;
    return blocked;
  }

  async commit(signal: AbortSignal, episodeId?: string) {
    if (!this.report || this.blocked(this.report.reason)) return;
    const { reason, title, text } = this.report;
    const { workerDelivery, subagentReturn: child } = this.turn;
    const deliveryId = workerDelivery?.id ?? child?.subagentId ?? this.requestId;
    const revision = this.origin?.revision ?? 0;
    const dedupeKey = reason === 'completed' ? 'completed:' + this.workId + (revision ? ':' + revision : '')
      : (reason === 'finding' ? 'explore:' : 'decision:') + deliveryId;
    await this.store.notify(this.principal, { text, title, urgency: reason === 'finding' ? 'low' : 'normal',
      dedupeKey, dedupeWindowSeconds: 86400 }, signal, child?.subagentId, {
      episodeId: reason === 'finding' ? undefined : episodeId,
      completed: reason === 'completed' && this.store.work.get(this.principal, this.workId)
        ? { workId: this.workId, revision } : undefined,
    });
  }
}

export function reportOutcomeTool(current: () => Outcome | undefined) {
  return defineTool({
    name: 'report_outcome', label: 'Report the user outcome',
    description: 'Main agent only. Use once for the verified completion of the entire user request, or a specific decision only the user can make. Only exploration reviews may report a standalone finding. Write the message yourself. Delivery is deferred until the turn succeeds without further delegation.',
    parameters: Type.Object({
      reason: Type.Union([Type.Literal('completed'), Type.Literal('decision_required'), Type.Literal('finding')]),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 160 })),
      text: Type.String({ minLength: 1, maxLength: 3000 }),
    }, { additionalProperties: false }),
    async execute(_id, input) {
      const outcome = current();
      const error = outcome ? outcome.propose(input) : 'Unavailable outside a private main-agent review.';
      return { content: [{ type: 'text' as const, text: error ?? 'Pending end-of-turn check. Do not repeat.' }],
        details: {}, ...(error && { isError: true }) };
    },
  });
}
