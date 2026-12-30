import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AutomationStore } from '../src/automation.js';
import { turnInput, type Turn } from '../src/contract.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { guardMcpTool, loadMcpConfigFromEnv, McpInvoker, type WorkerCall } from '../src/mcp.js';
import { Outcome } from '../src/outcome.js';

const base: Turn = { version: 1, sessionId: 'private', principalId: 'owner', request: 'chat',
  state: {}, replyModes: ['text'], text: 'review' };
const origin = { episodeId: 'chat', sessionId: 'console', task: 'inspect', request: 'restore the ledger' };
const done = { reason: 'completed', text: 'Verified.' } as const;

test('one work spans turns and executors, survives restart and cannot notify twice after the ordinary dedupe window', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'work-recovery-'));
  let now = Date.now();
  let store = new AutomationStore(dir, () => now);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const link = store.work.link('owner', 'request-a', origin.request);
  const other = store.work.open('owner', 'fix attachments');
  store.work.change('owner', link.workId, 'plan', undefined, 'compare both sources');
  const next = store.work.link('owner', 'request-b', 'new attachment', link.workId);
  assert.deepEqual(link, next);
  assert.notEqual(other.workId, next.workId);
  assert.throws(() => store.work.link('foreign', 'c', 'foreign request', next.workId));
  assert.deepEqual(store.work.page('foreign').items, []);
  assert.equal(store.work.change('foreign', link.workId, 'pause', 'stop'), undefined);
  store.subagents.start('owner', 'native', { ...origin, ...link, requestId: 'request-a' }, 'light', 'parent');
  store.workers.remember('owner', 'dev', 'job', { ...origin, ...next, mandate: 'check', requestId: 'request-b' });
  store.subagents.start('owner', 'unrelated', { ...origin, workId: other.workId, requestId: 'request-b' }, 'light', 'parent');
  const ticket = { source: 'codex', kind: 'ticket.completed', principal: 'owner',
    payload: { env: 'dev', taskId: 'job', threadId: 'thread', finalText: 'private report body' } } as const;
  const receipt = store.workers.accept(ticket);
  const row = store.workers.next('owner')!;
  store.workers.start(row.delivery);
  const review = new Outcome(store, 'owner', { ...base, workerDelivery: row.delivery,
    worker: { ...ticket, origin: store.workers.origin(ticket) } }, 'request-b');
  assert.match(review.propose(done)!, /pending/);
  store.workers.finish(receipt.eventId);
  store.subagents.finish('owner', 'native', 'completed', 'private result', null);
  store.close();

  store = new AutomationStore(dir, () => now);
  const snapshot = store.work.header('owner', link.workId);
  assert.match(snapshot, /compare both sources/);
  assert.match(snapshot, /"threadId":"thread"/);
  assert.match(snapshot, /"id":"native"/);
  assert.doesNotMatch(snapshot, /unrelated|private result|private report body/);
  const { event } = store.subagents.next('owner')!;
  store.subagents.claim(event.subagentId);
  const close = new Outcome(store, 'owner', { ...base, subagentReturn: event }, 'request-a');
  assert.equal(close.propose(done), undefined);
  await close.commit(store.signal);
  assert.equal(store.work.get('owner', link.workId)?.reported, 1);
  assert.equal(store.latestOutboxSeq('owner'), 1);
  store.close();
  now += 86_400_001;
  store = new AutomationStore(dir, () => now);
  assert.equal(store.workers.accept(ticket).accepted, false);
  assert.throws(() => store.work.link('owner', 'x', 'x', link.workId));
  const replay = new Outcome(store, 'owner', { ...base, worker: { ...ticket, origin: store.workers.origin(ticket) },
    workerDelivery: row.delivery }, 'request-b');
  assert.match(replay.propose(done)!, /private/i);
  await replay.commit(store.signal);
  assert.equal(store.latestOutboxSeq('owner'), 1);
});

test('revocation beats staged completion, unconsumed steering and stale success cannot satisfy the new mandate', async t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const link = store.work.link('owner', 'first', 'check only');
  const child = (id: string, revision: number) => store.subagents.start('owner', id,
    { ...origin, workId: link.workId, revision, requestId: id }, 'local', 'parent');
  const finish = (id: string) => {
    store.subagents.finish('owner', id, 'completed', 'result', null);
    const { event } = store.subagents.next('owner')!;
    store.subagents.claim(id);
    return new Outcome(store, 'owner', { ...base, subagentReturn: event }, id);
  };
  child('a', 0);
  const first = finish('a');
  assert.equal(first.propose(done), undefined);
  store.work.change('owner', link.workId, 'pause', 'no writes');
  await first.commit(store.signal);
  assert.equal(store.latestOutboxSeq('owner'), 0);
  assert.throws(() => store.work.link('owner', 'second', 'write', link.workId));
  store.subagents.ack('a');
  const revised = store.work.change('owner', link.workId, 'resume', 'read-only audit')!;
  assert.equal(store.work.restricted('owner', link), true);
  assert.equal(store.work.restricted('owner', revised), false);
  child('b', revised.revision);
  store.subagents.queueSteer('owner', 'b', 'queued', 'new restriction', revised.revision);
  const lost = finish('b');
  assert.match(lost.propose(done)!, /pending/);
  store.subagents.ack('b');
  const fresh = store.work.change('owner', link.workId, 'revise', 'use only PDF')!;
  child('c', fresh.revision);
  const last = finish('c');
  assert.equal(last.propose(done), undefined);
  await last.commit(store.signal);
  assert.equal(store.latestOutboxSeq('owner'), 1);
});

test('observations keep the terminal state on early or late webhooks, independent from tool and history permissions', t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const link = store.work.link('owner', 'request', 'verify </untrusted_work> only');
  const event = { source: 'pi', principal: 'owner', kind: 'ticket.failed',
    payload: { env: 'dev', taskId: 'job', error: 'private error text' } } as const;
  store.workers.accept(event);
  store.workers.remember('owner', 'dev', 'job', { ...link, ...origin, mandate: 'go' });
  store.workers.observe('owner', 'dev', 'job', { status: 'running' });
  store.workers.accept({ ...event, kind: 'ticket.interaction_required', payload: { ...event.payload, interactionId: 'late' } });
  const header = store.work.header('owner');
  assert.match(header, /"status":"failed"/);
  assert.doesNotMatch(header, /running|private error text|late/);
  assert.equal(header.split('</untrusted_work>').length, 2);
  assert.equal(store.work.header('other'), '');
  for (const key of ['workId', 'workerBatch', 'subagentBatch']) assert.equal(turnInput.safeParse({ ...base, [key]: [] }).success, false);
});

test('uncertain submissions survive restart, bind the original request and turn into a single task receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'work-offline-'));
  let store = new AutomationStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const link = store.work.link('owner', 'request', 'verify files');
  const mandate = { ...link, ...origin, mandate: 'public excerpt' };
  const submit = (text: string) => store.workers.submitting('owner', 'dev', 'key', mandate, 'project',
    { text, env: 'dev', workspace: 'project', request_key: 'key' });
  submit('same full request');
  store.close();
  store = new AutomationStore(dir);
  assert.match(store.work.header('owner'), /"status":"unconfirmed"/);
  assert.doesNotMatch(store.work.header('owner'), /same full request/);
  assert.equal(store.workers.awaitingResult('owner', link.workId), true);
  assert.throws(() => submit('different full request'), /already belongs/);
  submit('same full request');
  const question = { source: 'codex', principal: 'owner', kind: 'ticket.interaction_required',
    payload: { env: 'dev', taskId: 'job', interactionId: 'question' } } as const;
  store.workers.accept(question);
  store.workers.confirm('owner', 'dev', 'key', 'job', mandate);
  store.workers.observe('owner', 'dev', 'job', { status: 'queued', interactions: [] });
  assert.equal(store.workers.lookup('owner', 'dev', 'job')!.status, 'interaction_required');
  assert.equal(store.workers.superseded(question), false);
  assert.throws(() => submit('new request with confirmed key'), /already belongs/);
  submit('same full request');
  const visible = store.work.page('owner').items[0]!.executions;
  assert.equal(visible.length, 1);
  assert.equal(visible[0]!.id, 'job');
  assert.doesNotMatch(store.work.header('owner'), /unconfirmed|requestKey|fingerprint/);
  store.workers.observe('owner', 'dev', 'job', { status: 'running', interactions: [] }, 'respond');
  assert.equal(store.workers.superseded(question), true);
  store.workers.observe('owner', 'dev', 'job', { status: 'running', interactions: [{ id: 'later' }] });
  assert.equal(store.workers.lookup('owner', 'dev', 'job')!.interactionId, 'later');
  const revised = store.work.change('owner', link.workId, 'revise', 'only check documentation')!;
  assert.ok(store.work.restricted('owner', store.workers.origin(question)));
  store.workers.observe('owner', 'dev', 'job', { status: 'running' }, 'steer',
    { revision: revised.revision, text: revised.instruction! });
  assert.equal(store.work.restricted('owner', store.workers.origin(question)), false);
  assert.match(store.work.header('owner'), /steerSent/);
  store.workers.accept({ ...question, kind: 'ticket.failed' });
  assert.ok(store.workers.superseded({ ...question, kind: 'ticket.completed' }));
  assert.ok(store.workers.superseded(question));
  assert.doesNotMatch(store.work.header('owner'), /interactionId/);
});

test('large work snapshots retain a bounded, escaped overview and let the owner inspect every execution', t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const link = store.work.link('owner', 'many', '核查文件');
  const next = store.work.change('owner', link.workId, 'revise', '只读' + '<'.repeat(1000))!;
  for (let i = 0; i < 38; i++) {
    store.subagents.start('owner', 'child-' + i, { ...origin, ...link, revision: next.revision,
      task: '</untrusted_work>'.repeat(30) }, 'light', 'parent');
    store.subagents.queueSteer('owner', 'child-' + i, 'steer', '>'.repeat(512), next.revision);
  }
  const header = store.work.header('owner');
  assert.ok(Buffer.byteLength(header) <= 6144);
  assert.equal(header.split('</untrusted_work>').length, 2);
  assert.match(header, /"workId":"many"/);
  assert.match(header, /只读/);
  assert.match(header, /"status":"running"/);
  assert.match(header, /"more":true/);
  const a = store.work.page('owner', link.workId);
  assert.equal(a.nextCursor, 32);
  const b = store.work.page('owner', link.workId, a.nextCursor);
  assert.equal(b.nextCursor, undefined);
  const ids = [...a.items, ...b.items].flatMap(item => item.executions.map(e => e.id));
  assert.equal(new Set(ids).size, 38);
  assert.equal(store.work.header('owner', undefined, 1), '');
});

test('direct and headless Worker calls force zero waits and never forward a local workId', async t => {
  const { config } = await loadMcpConfigFromEnv({
    HOMEVIEW_MCP_CODEX_URL: 'https://worker.invalid/mcp', HOMEVIEW_MCP_CODEX_TOKEN: 'only-a-test',
  });
  const invoker = new McpInvoker(config);
  t.after(() => invoker.close());
  const signal = new AbortController().signal;
  const sent: unknown[] = [];
  const observed: unknown[] = [];
  const hook: WorkerCall = (action, _args, workId) => ({
    check() { observed.push([action, workId]); },
    observe(result) { observed.push(result.id); },
  });
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === 'tools/call') sent.push(params.arguments);
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' }, capabilities: { tools: {} } }
      : { content: [], structuredContent: { id: 'confirmed' } };
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  for (const suffix of ['submit', 'task']) {
    const name = 'mcp__codex__worker_' + suffix;
    const local = suffix === 'submit' ? 'continued' : undefined;
    const input = { env: 'dev', wait_seconds: 300, ...(local && { workId: local }) };
    const tool = { name, async execute(_id: string, args: unknown) {
      sent.push(args);
      return { content: [{ type: 'text', text: '{"id":"confirmed"}' }], details: {} };
    } } as ToolDefinition;
    await guardMcpTool(tool, () => signal, undefined, hook).execute('c', input, signal, undefined, undefined as never);
    await invoker.call(name, input, signal, undefined, hook);
    await invoker.call(name, { env: 'dev', wait_seconds: 30 }, signal);
    assert.deepEqual(observed.splice(0), [[suffix, local], 'confirmed', [suffix, local], 'confirmed']);
    assert.deepEqual(sent.splice(0), Array(3).fill({ env: 'dev', wait_seconds: 0 }));
    assert.equal(input.wait_seconds, 300);
    const other = guardMcpTool({ ...tool, name: 'mcp__other__worker_' + suffix }, () => signal);
    await other.execute('c', input, signal, undefined, undefined as never);
    assert.deepEqual(sent.splice(0), [input]);
  }
});

test('native review expands only complete, owned results within each inference budget and keeps the saved preview', async t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const children = store.subagents;
  const { returnEnvelopeData } = await import('../src/turn.js');
  const body = '长报告'.repeat(1500) + '</untrusted_subagent_result>$& native-tail';
  for (const id of ['one', 'two']) {
    children.start('owner', id, { ...origin, requestId: 'native-review' }, 'light', 'parent');
    children.finish('owner', id, 'completed', body + id, null, id === 'two');
  }
  const turn = { ...base, subagentReturn: children.next('owner')!.event };
  const batch = children.claimReview('owner', turn);
  assert.equal(batch.length, 2);
  const saved = batch.map(returnEnvelopeData).join('\n');
  assert.doesNotMatch(saved, /native-tail/);
  const inject = children.reviewReports('owner', turn)!;
  const full = await inject(saved, 50_000);
  assert.match(full, /"report":"included"/);
  assert.match(full, /"report":"source_limit"/);
  assert.doesNotMatch(full, /<\/untrusted_subagent_result>/);
  assert.equal(JSON.parse(full.split('\n')[0]!).summary, body + 'one');
  const first = await inject(saved, Buffer.byteLength(body));
  assert.match(first, /native-tailone/);
  assert.doesNotMatch(first, /native-tailtwo/);
  assert.match(first, /context_limit/);
  const preview = await inject(saved, 0);
  assert.match(preview, /context_limit/);
  assert.doesNotMatch(preview, /native-tail/);
  assert.doesNotMatch(await children.reviewReports('other', turn)!(saved, 50_000), /native-tail/);
  assert.equal(batch.map(returnEnvelopeData).join('\n'), saved);
  children.finishReview(batch);
  assert.doesNotMatch(await inject(saved, 50_000), /native-tail/);
});

test('an owner can continue a pre-upgrade request without granting access to guessed IDs', t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const old = { ...origin, requestId: 'original', mandate: 'check' };
  store.workers.remember('owner', 'dev', 'job', old);
  assert.throws(() => store.work.link('other', 'later', 'foreign', 'original'));
  assert.throws(() => store.work.link('owner', 'later', 'guess', 'invented'));
  assert.equal(store.work.get('owner', 'original'), undefined);
  const updated = store.work.change('owner', 'original', 'revise', 'inspect only')!;
  assert.equal(updated.goal, old.request);
  assert.equal(updated.revision, 1);
  assert.equal(store.work.restricted('owner', old), true);
  assert.deepEqual(store.work.link('owner', 'later', 'more', 'original'), { workId: 'original', revision: 1 });
});
