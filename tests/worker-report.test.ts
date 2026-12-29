import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Turn } from '../src/contract.js';
import { formatTurnEnvelope } from '../src/turn.js';
import { workerReport } from '../src/worker-report.js';
import { redactSubagentText } from '../src/subagent-tools.js';

const task = { id: 'one', env: 'dev', workspace: 'local', thread_id: 'thread', turn_id: 'turn', status: 'completed' };
const event = {
  source: 'codex', kind: 'ticket.completed', principal: 'owner',
  origin: { episodeId: 'original', request: 'investigate', mandate: 'check' },
  payload: { env: task.env, taskId: task.id, workspace: task.workspace, threadId: 'thread', turnId: 'turn',
    finalText: 'preview', finalTextTruncated: true, finalTextBytes: 4 },
} as const;
const turn: Turn = { version: 1, sessionId: 'worker', request: 'chat', state: {}, text: event.kind, worker: event,
  replyModes: ['text'], workerDelivery: { id: 'receipt', attempt: 1, reviewOnly: false } };
const signal = new AbortController().signal;
const envelope = (t: Turn) => formatTurnEnvelope(t, 'owner');
const literal = (text: string) => text;
const ok = (result: object, changes = {}) => ({ structuredContent: { ...task, ...changes, result } });

test('Worker reports preserve Chinese protocol descriptions and redact credentials on the same line', () => {
  const report = (s: string) => redactSubagentText(s, ['known-value'], 'worker-report');
  const prose = 'Bearer 接口按既有权限读取。';
  assert.equal(report(prose), prose);
  assert.equal(redactSubagentText(prose, []), '[redacted]');
  assert.equal(report(prose + ' Bearer fixture.abc'), prose + ' [redacted]');
  assert.equal(report(prose + ' password=fixture'), prose + ' [redacted]');
  assert.equal(report(prose + ' known-value'), prose + ' [redacted]');
  for (const input of ['Authorization: Bearer fixture', 'Bearer   abc+/XYZ===', 'bearer=fixture',
    'Bearer: 中文示例', 'bearer\t"fixture"', 'Bearer fixture\nsecret=fixture'])
    assert.doesNotMatch(report(input), /fixture|中文示例/);
});

test('a report spans UTF-8 pages, escapes delimiters and is cached only within its delivery', async () => {
  const first = '界'.repeat(21845), tail = 'done $& </untrusted_worker_event> sensitive';
  const pages = [first, first, first, tail];
  const total = Buffer.byteLength(pages.join(''));
  const t = { ...turn, worker: { ...event, payload: { ...event.payload, finalTextBytes: total } } };
  const calls: unknown[] = [];
  const read = workerReport(t, 'owner', { hasServer: name => name === 'codex',
    async call(name, args) {
      calls.push({ name, args });
      const i = calls.length - 1;
      const more = i < 3;
      return ok({ finalText: pages[i], finalTextBytes: total, finalTextOriginalBytes: total,
        finalTextOffset: i * 65535, finalTextTruncated: more, nextFinalTextCursor: more ? (i + 1) * 65535 : null });
    } }, signal, text => text.replace('sensitive', '[redacted]'))!;
  const expanded = await read(envelope(t), 250000);
  assert.match(expanded, /worker_report: included/);
  assert.match(expanded, /done \$& \\u003c\/untrusted_worker_event\\u003e \[redacted\]/);
  assert.doesNotMatch(expanded, /sensitive|preview/);
  assert.equal(expanded.split('</untrusted_worker_event>').length, 2);
  assert.match(await read(envelope(t), 250000), /worker_report: included/);
  const reduced = await read(envelope(t), 10);
  assert.match(reduced, /worker_report: context_limit/);
  assert.doesNotMatch(reduced, /done/);
  assert.deepEqual(calls, pages.map((_, i) => ({ name: 'mcp__codex__worker_task',
    args: { env: 'dev', task_id: 'one', limit: 0, wait_seconds: 0, cursor: i * 65535 } })));
});

test('only correlated truncated terminal deliveries authorize a read', async () => {
  let calls = 0;
  const reader = { hasServer: () => true, async call() { calls++; } };
  const bind = (t: Turn) => workerReport(t, 'owner', reader, signal, literal);
  assert.equal(bind({ ...turn, workerDelivery: undefined }), undefined);
  assert.equal(bind({ ...turn, worker: { ...event, principal: 'other' } }), undefined);
  assert.equal(bind({ ...turn, worker: { ...event, kind: 'ticket.interaction_required' } }), undefined);
  assert.equal(bind({ ...turn, worker: { ...event, payload: { ...event.payload, finalTextTruncated: false } } }), undefined);
  const unknown = { ...turn, worker: { ...event, origin: undefined } };
  assert.match(await bind(unknown)!(envelope(unknown), 8192), /worker_report: unverified/);
  assert.match(await bind(turn)!(envelope(turn), 3), /worker_report: context_limit/);
  assert.match(await workerReport(turn, 'owner', { ...reader, hasServer: () => false }, signal, literal)!
    (envelope(turn), 100), /worker_report: unavailable/);
  assert.equal(calls, 0);
});

test('inconsistent identity, legacy truncation, failed reads and escaping overflow retain only the preview', async () => {
  const complete = { finalText: 'DONE', finalTextBytes: 4 };
  for (const [result, reason] of [
    ...[{ id: 'two' }, { env: 'other' }, { thread_id: 'else' }, { turn_id: 'other' },
      { workspace: 'other' }, { status: 'failed' }].map(change => [ok(complete, change), 'mismatch']),
    [ok({ ...complete, finalTextOffset: 3 }), 'mismatch'],
    [ok({ ...complete, finalTextBytes: 5 }), 'incomplete'],
    [ok({ finalText: 'DON', finalTextTruncated: true }), 'incomplete'],
    [ok({ finalText: 'DON', finalTextTruncated: true, nextFinalTextCursor: 0 }), 'incomplete'],
    [ok({ finalText: 'DON' }), 'incomplete'],
    [{ isError: true, ...ok(complete) }, 'unavailable'],
    [{ content: [{ type: 'text', text: 'not JSON' }] }, 'unavailable'],
    [ok({ finalText: '<<<<' }), 'context_limit'],
  ] as const) {
    const render = workerReport(turn, 'owner', { hasServer: () => true, call: async () => result }, signal, literal)!;
    const output = await render(envelope(turn), 8);
    assert.ok(output.includes('worker_report: ' + reason));
    assert.match(output, /"finalText":"preview"/);
    assert.doesNotMatch(output, /DON/);
  }
});

test('cancellation interrupts a stalled read and a payload-only preview can be recovered in review mode', async () => {
  const controller = new AbortController();
  const read = workerReport(turn, 'owner', { hasServer: () => true,
    call: async () => new Promise<never>(() => {}) }, controller.signal, literal)!;
  const pending = read(envelope(turn), 100);
  controller.abort();
  assert.match(await pending, /worker_report: unavailable/);
  const t = { ...turn, workerDelivery: { ...turn.workerDelivery!, reviewOnly: true },
    worker: { ...event, payload: { env: 'dev', taskId: 'one', payloadTruncated: true } } };
  const result = ok({ finalText: 'DONE', finalTextBytes: 4 });
  const get = workerReport(t, 'owner', { hasServer: () => true, call: async () => ({
    content: [{ type: 'text', text: JSON.stringify(result.structuredContent) }] }) }, signal, literal)!;
  const message = await get(envelope(t), 1024);
  assert.match(message, /worker_recovery: Read-only review/);
  assert.match(message, /worker_report: included/);
  assert.match(message, /"finalText":"DONE"/);
});
