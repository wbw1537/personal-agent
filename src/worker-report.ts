import { z } from 'zod';
import type { Turn } from './contract.js';
import { abortable } from './episodes.js';
import type { McpInvoker } from './mcp.js';
import { returnEnvelopeData } from './turn.js';
import type { WorkerReturn } from './worker-events.js';

type Reader = Pick<McpInvoker, 'call' | 'hasServer'>;
type Report = { status: 'unverified' | 'unavailable' | 'mismatch' | 'incomplete' | 'context_limit' }
  | { status: 'included'; data: string };
const size = z.number().int().nonnegative();
const page = z.object({
  id: z.string(), env: z.string(), status: z.string(), workspace: z.string(),
  thread_id: z.string().nullish(), turn_id: z.string().nullish(),
  result: z.object({
    finalText: z.string(), finalTextBytes: size.optional(), finalTextOriginalBytes: size.optional(),
    finalTextOffset: size.optional(), finalTextTruncated: z.boolean().optional(),
    nextFinalTextCursor: size.nullish(),
  }),
});

function readPage(raw: unknown) {
  const reply = z.object({
    isError: z.boolean().optional(), structuredContent: z.unknown().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
  }).parse(raw);
  if (reply.isError) throw Error();
  return page.parse(reply.structuredContent ?? JSON.parse(reply.content?.find(p => p.type === 'text')?.text ?? ''));
}

// Only a locally correlated submission authorizes this fixed read. Never poll
// the task, walk its timeline, retry a submission or use a callback-supplied URL.
async function fetchReport(event: WorkerReturn, reader: Reader, signal: AbortSignal,
  budget: number, redact: (text: string) => string): Promise<Report> {
  const { payload, kind } = event;
  const { env, taskId } = payload;
  if (!event.origin) return { status: 'unverified' };
  if (!reader.hasServer('codex')) return { status: 'unavailable' };
  let total = payload.finalTextBytes;
  if (total != null && !size.safeParse(total).success) return { status: 'mismatch' };
  if (!budget || (typeof total === 'number' && total > budget)) return { status: 'context_limit' };
  const bound = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  let cursor = 0;
  const parts: string[] = [];
  let identity: string | undefined;
  try {
    // A non-final 64 KiB page can end up to three bytes early at a UTF-8 boundary.
    const pages = Math.ceil(budget / (64 * 1024 - 3));
    for (let i = 0; i < pages; i++) {
      const row = readPage(await abortable(bound, () => reader.call('mcp__codex__worker_task',
        { env, task_id: taskId, wait_seconds: 0, limit: 0, cursor }, bound)));
      const report = row.result;
      const key = JSON.stringify([row.workspace, row.thread_id, row.turn_id]);
      if (row.id !== taskId || row.env !== env || kind !== 'ticket.' + row.status
        || (payload.status != null && payload.status !== row.status)
        || (payload.workspace != null && payload.workspace !== row.workspace)
        || (payload.threadId != null && payload.threadId !== row.thread_id)
        || (payload.turnId != null && payload.turnId !== row.turn_id)
        || (identity !== undefined && key !== identity)
        || (report.finalTextOffset ?? 0) !== cursor) return { status: 'mismatch' };
      identity = key;
      total ??= report.finalTextOriginalBytes ?? report.finalTextBytes;
      if (typeof total !== 'number' || (report.finalTextBytes != null && report.finalTextBytes !== total)
        || (report.finalTextOriginalBytes != null && report.finalTextOriginalBytes !== total))
        return { status: 'incomplete' };
      const end = cursor + Buffer.byteLength(report.finalText);
      if (end > budget || total > budget) return { status: 'context_limit' };
      parts.push(report.finalText);
      if (!report.finalTextTruncated && report.nextFinalTextCursor == null) {
        if (end !== total) return { status: 'incomplete' };
        const data = returnEnvelopeData({ ...event, payload: { ...payload,
          finalText: redact(parts.join('')), finalTextBytes: end, finalTextTruncated: false } });
        return { status: 'included', data };
      }
      if (!report.finalTextTruncated || end <= cursor || end >= total || report.nextFinalTextCursor !== end)
        return { status: 'incomplete' };
      cursor = end;
    }
  } catch {
    // Leave delivery and recovery usable even when the Worker is unreachable.
    return { status: 'unavailable' };
  }
  return { status: 'incomplete' };
}

// Cache only inside the delivery that selected this result.
export function reportReader(event: WorkerReturn, reader: Reader, signal: AbortSignal, redact: (text: string) => string) {
  const preview = returnEnvelopeData(event);
  let pending: Promise<Report> | undefined;
  return async (budget: number) => {
    if (!event.payload.finalTextTruncated && !event.payload.payloadTruncated) {
      const { finalText, finalTextBytes } = event.payload;
      if (typeof finalText !== 'string' || !finalText || Buffer.byteLength(finalText) !== finalTextBytes)
        return { status: 'incomplete', data: preview } as const;
      return { status: 'included', data: preview } as const;
    }
    pending ??= fetchReport(event, reader, signal, Math.max(0, budget - Buffer.byteLength(preview)), redact);
    const report = await pending;
    if (report.status === 'included' && Buffer.byteLength(report.data) > budget)
      return { status: 'context_limit' } as const;
    return report;
  };
}

// Pi receives the expanded copy in its context hook. The original, bounded
// envelope is still used for history and retries.
export function workerReport(turn: Pick<Turn, 'worker' | 'workerDelivery'>, principal: string, reader: Reader, signal: AbortSignal,
  redact: (text: string) => string) {
  const event = turn.worker;
  if (!event || !turn.workerDelivery || event.principal !== principal || event.kind === 'ticket.interaction_required'
    || (event.payload.finalTextTruncated !== true && event.payload.payloadTruncated !== true)) return;
  const original = returnEnvelopeData(event);
  const read = reportReader(event, reader, signal, redact);
  return async (envelope: string, budget: number) => {
    const report = await read(budget + Buffer.byteLength(original));
    const marked = envelope.replace('\n</turn_meta>', '\nworker_report: ' + report.status + '\n</turn_meta>');
    return report.status === 'included' ? marked.replace(original, () => report.data) : marked;
  };
}
