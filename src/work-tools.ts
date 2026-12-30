import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { AutomationStore } from './automation.js';
import type { LiveSubagent } from './subagent-tools.js';

export const workIdSchema = Type.Optional(Type.String({ minLength: 1, maxLength: 128,
  description: 'Existing local workId for a continuation. Omit to group new sibling tasks from this message.' }));

export function workContextTool(store: AutomationStore, principal: string, live: Map<string, LiveSubagent>,
  foreground: () => boolean, redact: (text: string) => string) {
  const result = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    details: {}, ...('error' in data && { isError: true }) });
  return defineTool({
    name: 'work_context', label: 'Coordinate related executions',
    description: 'Foreground only. Inspect local status without waiting. Open a separate goal only for independent work. Plan updates the next check without invalidating results. Revise records changed requirements. Pause revokes further local execution and requests native stops. Send worker_cancel separately for remote tasks. Resume requires explicit user authority and never restarts old jobs.',
    parameters: Type.Object({
      action: Type.Union(['inspect', 'open', 'plan', 'revise', 'pause', 'resume'].map(value => Type.Literal(value))),
      workId: workIdSchema,
      cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
        description: 'For inspect, pass nextCursor to continue a large snapshot.' })),
      text: Type.Optional(Type.String({ minLength: 1, maxLength: 1024,
        description: 'Goal for open. For revise, pause or resume, the latest complete constraints for this work only.' })),
      next: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: 'What to verify once the linked results arrive.' })),
    }, { additionalProperties: false }),
    async execute(_call, { action, workId, text, next, cursor }) {
      if (!foreground()) return result({ error: 'Foreground chat only.' });
      const note = text && redact(text.trim());
      const check = next && redact(next.trim());
      const work = store.work;
      if (action === 'inspect') return result(work.page(principal, workId, cursor));
      if (action === 'open') {
        if (workId || !note) return result({ error: 'Provide a separate goal without a workId.' });
        return result(work.open(principal, note, check));
      }
      if (!workId) return result({ error: 'A known workId is required.' });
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
      }
      return result({ ...current, executions: work.page(principal, workId).items[0]?.executions,
        ...(action === 'pause' && { remote: 'Request worker_cancel for outstanding external tasks. Verify actual effects.' }) });
    },
  });
}
