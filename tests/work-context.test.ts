import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AutomationStore } from '../src/automation.js';
import { turnInput, type Turn } from '../src/contract.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { guardMcpTool, loadMcpConfigFromEnv, McpInvoker, type WorkerCall } from '../src/mcp.js';
import { Outcome } from '../src/outcome.js';
import { workerCalls, WorkerEvidence } from '../src/worker-calls.js';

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
  const db = new DatabaseSync(join(dir, 'automation.sqlite3'));
  try {
    db.exec(`CREATE TRIGGER reject_reply BEFORE INSERT ON conversation_replies
      BEGIN SELECT RAISE(ABORT, 'fixture cannot save reply'); END;`);
    await assert.rejects(close.commit(store.signal, 'current'), /cannot save reply/);
    assert.equal(store.work.get('owner', link.workId)?.reported, 0);
    assert.equal(store.latestOutboxSeq('owner'), 0);
    db.exec('DROP TRIGGER reject_reply');
  } finally { db.close(); }
  await close.commit(store.signal, 'current');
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
  const sent = store.nextOutboxEvent('owner', 0)!;
  for (let i = 0; i < 200; i++) await store.notify('owner', { urgency: 'normal', text: 'alert' }, store.signal);
  assert.equal(store.nextOutboxEvent('owner', 0)?.seq, 2);
  assert.deepEqual(store.episodeReplies('owner', 'current').map(reply => [reply.id, reply.timestamp, reply.text]),
    [[sent.id, Date.parse(sent.createdAt), done.text]]);
  assert.deepEqual(store.episodeReplies('foreign', 'current'), []);
  assert.deepEqual(store.episodeReplies('owner', 'chat'), []);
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

test('a single pending correction from an older writer migrates once and newer corrections keep their order', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-direction-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const old = new AutomationStore(dir);
  old.subagents.start('owner', 'child', origin, 'default', 'parent');
  old.close();
  const db = new DatabaseSync(join(dir, 'automation.sqlite3'));
  const text = 'complete old correction '.repeat(60);
  try {
    db.prepare(`UPDATE subagents SET status='waiting_worker',steer_id='old',
      origin=json_set(origin,'$.steer',json(?)) WHERE id='child'`)
      .run(JSON.stringify({ id: 'old', state: 'queued', text: 'short', revision: 1 }));
    db.prepare('INSERT INTO subagent_waiting VALUES (?,?)').run('child',
      JSON.stringify({ task: 'check', summary: 'next', direction: text }));
  } finally { db.close(); }
  const first = new AutomationStore(dir);
  assert.deepEqual(first.subagents.directions('owner', 'child').map(item => ({ ...item })),
    [{ id: 'old', text, revision: 1 }]);
  assert.ok(first.subagents.queueSteer('owner', 'child', 'new', 'next', 2));
  first.close();
  const active = new AutomationStore(dir);
  t.after(() => active.close());
  const store = active.subagents;
  const items = store.directions('owner', 'child');
  assert.deepEqual(items.map(item => item.id), ['old', 'new']);
  assert.deepEqual(store.directions('other', 'child'), []);
  store.settleDirections('child', items, true);
  assert.deepEqual(store.directions('owner', 'child'), []);
  for (let i = 0; i < 32; i++) assert.ok(store.queueSteer('owner', 'child', String(i), 'correction'));
  assert.equal(store.queueSteer('owner', 'child', 'overflow', 'would overflow'), false);
  assert.equal(store.directions('owner', 'child').length, 32);
  store.cancel('owner', 'child');
  assert.deepEqual(store.directions('owner', 'child'), []);
});

function workerFixture(t: import('node:test').TestContext) {
  const store = new AutomationStore();
  t.after(() => store.close());
  const link = store.work.link('owner', 'req', 'review');
  const evidence = new WorkerEvidence();
  const hooks = workerCalls(store, 'owner', {
    episodeId: 'session', requestId: 'req', request: 'review', evidence,
    current: () => true, link: id => store.work.link('owner', 'req', 'review', id),
  }, text => text);
  const invoke = (action: Parameters<WorkerCall>[0], args: object, observation?: object) => {
    const hook = hooks(action, { env: 'dev', ...args })!;
    try {
      hook.check!();
      if (observation) hook.observe({ env: 'dev', ...observation });
    } finally { hook.finish?.(); }
  };
  store.workers.remember('owner', 'dev', 'C', { ...origin, ...link, mandate: 'check' });
  return { store, invoke, link, evidence };
}

test('only a complete read and a fresh matching continuation retire one queued result', t => {
  const { store, invoke, evidence } = workerFixture(t);
  const { workers } = store;
  const receipt = workers.accept({ source: 'codex', kind: 'ticket.completed', principal: 'owner',
    payload: { env: 'dev', taskId: 'C', workspace: 'proj', threadId: 'thread', turnId: 'turn', finalText: 'x' } });
  const queued = () => workers.next('owner')?.delivery.id;
  const submit = (key: string, id: string, args = {}, result = {}) => invoke('submit', { text: 'continue',
    workspace: 'proj', mode: 'resume', thread_id: 'thread', request_key: key, ...args },
    { id, status: 'submitted', workspace: 'proj', thread_id: null, ...result });
  const read = (details = {}, result = {}) => {
    const task = { id: 'C', env: 'dev', status: 'completed', workspace: 'proj', thread_id: 'thread', turn_id: 'turn',
      result: { finalText: 'x', finalTextBytes: 1, ...result }, ...details };
    invoke('task', { task_id: 'C' }, task);
    return () => evidence.include([{ role: 'toolResult', toolCallId: 'read', toolName: 'mcp__codex__worker_task',
      isError: false, timestamp: Date.now(), content: [{ type: 'text', text: JSON.stringify(task) }] }]);
  };
  read({}, { finalTextTruncated: true });
  read({}, { finalTextOffset: 3 });
  read({}, { nextFinalTextCursor: 1 });
  read({}, { finalTextOriginalBytes: 9 });
  read({}, { finalText: '', finalTextBytes: 0 });
  read({ turn_id: 'wrong' });
  read({ thread_id: 'wrong' });
  read({ workspace: 'wrong' });
  read({ status: 'running' });
  submit('existing', 'old');
  assert.equal(queued(), receipt.eventId);
  const include = read();
  submit('same-script', 'unseen');
  assert.equal(queued(), receipt.eventId);
  include();
  invoke('submit', { text: 'continue', workspace: 'proj', mode: 'resume', thread_id: 'thread' });
  submit('existing', 'old');
  submit('fork', 'fork', { mode: 'fork' });
  submit('different', 'different', { thread_id: 'other' });
  submit('wrong-workspace', 'wrong-workspace', { workspace: 'other' }, { workspace: 'other' });
  submit('wrong-thread', 'wrong-thread', {}, { thread_id: 'unexpected' });
  assert.equal(queued(), receipt.eventId);
  assert.equal(workers.lookup('owner', 'dev', 'C')?.reviewed, undefined);
  submit('new', 'C2');
  assert.equal(queued(), undefined);
  assert.equal(workers.lookup('owner', 'dev', 'C')?.continuedBy, 'C2');
  assert.equal(workers.receipts('owner', 'C')[0]?.deliveryStatus, 'completed');
});

test('steering leaves an approval open and a paused task can only receive an unambiguous denial', t => {
  const { store, invoke, link } = workerFixture(t);
  const { workers } = store;
  const q = workers.accept({ source: 'codex', principal: 'owner', kind: 'ticket.interaction_required',
    payload: { env: 'dev', taskId: 'C', interactionId: 'approval' } });
  invoke('steer', { task_id: 'C', text: 'no deployment' }, { id: 'C', status: 'running' });
  assert.equal(workers.next('owner')?.delivery.id, q.eventId);
  store.work.change('owner', link.workId, 'pause', 'stop');
  const deny = { task_id: 'C', interaction_id: 'approval', action: 'deny' };
  assert.throws(() => invoke('respond', { ...deny, decision: 'accept' }), /Conflicting/);
  assert.throws(() => invoke('respond', { ...deny, answers: {} }), /Conflicting/);
  assert.throws(() => invoke('respond', { ...deny, action: 'approve' }), /mandate/);
  invoke('respond', deny);
  assert.equal(workers.next('owner')?.delivery.id, q.eventId);
  invoke('respond', deny, { id: 'C', status: 'running' });
  assert.equal(workers.next('owner'), undefined);
  assert.throws(() => invoke('respond', deny), /no longer pending/);
});

test('an authenticated callback binds a lost admission only in the same scope and keeps the original question revision', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'work-correlate-'));
  let store = new AutomationStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const link = store.work.link('owner', 'request', 'inspect');
  const submission = { ...origin, ...link, mandate: 'check', requestId: 'request', supervisorId: 'child' };
  const key = 'private-local-key', requestRef = createHash('sha256').update(key).digest('hex');
  store.workers.submitting('owner', 'dev', key, submission, 'proj');
  store.close();
  store = new AutomationStore(dir);
  const { workers } = store;
  workers.correlate('other', 'dev', 'job', { workspace: 'proj', requestRef });
  workers.correlate('owner', 'staging', 'job', { workspace: 'proj', requestRef });
  workers.correlate('owner', 'dev', 'job', { workspace: 'different', requestRef });
  workers.correlate('owner', 'dev', 'job', { workspace: 'proj', requestRef: '0'.repeat(64) });
  assert.match(store.work.header('owner'), /unconfirmed/);
  const wakes: string[] = [];
  workers.wakeSupervisor = (_, supervisor) => wakes.push(supervisor);
  const ticket = { source: 'codex', kind: 'ticket.interaction_required', principal: 'owner',
    payload: { env: 'dev', workspace: 'proj', taskId: 'job', interactionId: 'prompt', requestRef } } as const;
  const receipt = workers.receive(ticket);
  assert.deepEqual(wakes, ['child']);
  assert.doesNotMatch(store.work.header('owner'), /unconfirmed|private-local-key/);
  assert.equal(workers.next('owner'), undefined);
  const revised = store.work.change('owner', link.workId, 'revise', 'no deployment')!;
  workers.observe('owner', 'dev', 'job', { status: 'running' }, 'steer', { revision: revised.revision, text: 'stop' });
  assert.equal(workers.next('owner', 'child')?.event.receivedRevision, 0);
  assert.equal(workers.origin(ticket)?.revision, 1);
  assert.equal(workers.receive(ticket).eventId, receipt.eventId);
  assert.equal(workers.confirm('owner', 'dev', key, 'job', submission), undefined);
  assert.equal(workers.lookup('owner', 'dev', 'job')?.supervisorId, 'child');
});

test('one verified terminal observation queues a missed callback and survives a late webhook', t => {
  let now = Date.now();
  const store = new AutomationStore(undefined, () => now);
  t.after(() => store.close());
  const { workers } = store;
  const link = store.work.link('owner', 'request', 'check');
  const requestRef = createHash('sha256').update('key').digest('hex');
  const submission = { ...origin, ...link, mandate: 'verify' };
  workers.submitting('owner', 'dev', 'key', submission, 'proj');
  const task = { env: 'dev', id: 'terminal', status: 'completed', workspace: 'proj', webhookSource: 'codex',
    thread_id: 'thread', turn_id: 'turn', requestRef };
  workers.correlate('owner', 'dev', task.id, task);
  workers.observe('owner', 'dev', task.id, task);
  now += 31 * 60_000;
  assert.match(store.work.header('owner'), /awaiting_receipt/);
  workers.recoverTerminal('owner', 'dev', task.id, { ...task, requestRef: 'wrong' });
  workers.recoverTerminal('owner', 'dev', task.id, { ...task, turn_id: 'wrong' });
  assert.equal(workers.next('owner'), undefined);
  let wakes = 0;
  workers.wake = () => wakes++;
  workers.recoverTerminal('owner', 'dev', task.id, task);
  workers.recoverTerminal('owner', 'dev', task.id, task);
  const item = workers.next('owner')!;
  assert.equal(wakes, 1);
  assert.equal(item.event.payload.payloadTruncated, true);
  assert.match(store.work.header('owner'), /receiptId/);
  assert.equal(workers.awaitingResult('owner', link.workId), true);
  workers.finish(item.delivery.id);
  const receipt = workers.accept({ ...item.event, payload: { ...item.event.payload,
    finalText: 'late result', payloadTruncated: false } });
  assert.equal(receipt.eventId, item.delivery.id);
  assert.equal(receipt.decision, 'deduped');
  assert.equal(workers.awaitingResult('owner', link.workId), false);
  assert.equal(store.work.header('owner'), '');
});
