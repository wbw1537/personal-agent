import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Turn } from '../src/contract.js';
import { PrincipalMailbox } from '../src/mailbox.js';
import { piRunner } from '../src/pi.js';
import { startWorkerReturns, type WorkerReturn } from '../src/worker-events.js';

const turn: Turn = { version: 1, principalId: 'owner', sessionId: 'web-console', request: 'chat',
  state: {}, text: 'assign', replyModes: ['text'], runtimeAccess: true };
const origin = { episodeId: 'ep', request: 'review', mandate: 'check' };
const ticket = (taskId: string, extra = {}): WorkerReturn => ({ source: 'codex', kind: 'ticket.completed', principal: 'owner',
  payload: { env: 'dev', workspace: 'proj', taskId, threadId: 'thread-' + taskId, turnId: 'turn-' + taskId,
    finalText: 'result for ' + taskId, ...extra } });
const question = (id: string, interactionId: string): WorkerReturn => ({
  ...ticket(id, { interactionId }), kind: 'ticket.interaction_required',
});

async function until(check: () => unknown) {
  const signal = AbortSignal.timeout(10_000);
  while (!check()) await delay(5, undefined, { signal });
}

let seq = 0;
function reply(text?: string, tool?: string | { name: string; args: object }[], input = {}) {
  const chunk = (delta: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
    id: 'pi', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta, finish_reason }],
  }) + '\n\n';
  const calls = typeof tool === 'string' ? [{ name: tool, args: input }] : tool;
  const content = calls ? { tool_calls: calls.map(({ name, args }, index) => ({ index, id: 'call_' + ++seq, type: 'function',
    function: { name, arguments: JSON.stringify(args) } })) } : { content: text };
  return new Response(chunk({ role: 'assistant', ...content }, null) + chunk({}, tool ? 'tool_calls' : 'stop')
    + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
}
const call = (name: string, args: object) => reply(undefined, name, args);
const worker = (name: string, args: object, hybrid = false) => hybrid
  ? call('codemode', { code: 'return await tools.mcp__codex__worker_' + name + '(' + JSON.stringify(args) + ');' })
  : call('mcp__codex__worker_' + name, args);
type Request = { text: string; kind: string; step: boolean; context: string; last: string; signal: AbortSignal };
type Rpc = { name: string; arguments: Record<string, unknown> };

async function fixture(t: TestContext, respond: (input: Request) => Response | Promise<Response>,
  remote: (call: Rpc) => object | Promise<object>, hybrid = false) {
  const dir = await mkdtemp(join(tmpdir(), 'pa-queue-test-'));
  // Fake fetch leaves no HTTP socket holding Node open for the SDK's
  // unref'ed codemode worker. Bound the fixture even if a callback is lost.
  const lifetime = setTimeout(() => {}, 25_000);
  t.after(() => clearTimeout(lifetime));
  const model: Request[] = [], calls: Rpc[] = [];
  const tools = ['submit', 'task', 'respond', 'steer', 'cancel'].map(name => ({
    name: 'worker_' + name, description: 'fixture only', inputSchema: { type: 'object', additionalProperties: false,
      required: ['env'], properties: Object.fromEntries(
        'env workspace task_id text request_key wait_seconds interaction_id action mode thread_id limit cursor'.split(' ')
          .map(k => [k, { type: ['wait_seconds', 'limit', 'cursor'].includes(k) ? 'number' : 'string' }])) },
  }));
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (String(url) === 'http://127.0.0.1:1/v1/chat/completions') {
      const body = JSON.parse(String(init.body));
      const plain = (message: { content: string | { text: string }[] }) => typeof message.content === 'string'
        ? message.content : message.content.map(item => item.text).join('');
      const text = plain(body.messages.findLast((m: { role: string }) => m.role === 'user'));
      const last = body.messages.at(-1);
      const input = { text, kind: text.match(/\nkind: (\w+)/)![1]!, step: last.role === 'tool',
        context: JSON.stringify(body.messages), last: plain(last), signal: init.signal! };
      model.push(input);
      assert.ok(model.length <= 25, 'unexpected extra model loop');
      return respond(input);
    }
    assert.equal(String(url), 'http://127.0.0.1:2/mcp');
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    let result: object = {};
    if (method === 'initialize') result = { protocolVersion: '2025-11-25',
      serverInfo: { name: 'codex', version: '1' }, capabilities: { tools: {} } };
    if (method === 'tools/list') result = { tools };
    if (method === 'tools/call') {
      calls.push(params);
      const data = await remote(params);
      result = { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data,
        ...('status' in data && data.status === 'rejected' && { isError: true }) };
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  async function open() {
    const run = await piRunner({
      HOMEVIEW_PI_CONTEXT_WINDOW: '131072', HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
      HOMEVIEW_PI_API_KEY: 'test-model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:1/v1',
      HOMEVIEW_PI_SESSION_DIR: dir, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner', HOMEVIEW_MCP_EXPOSURE: hybrid ? 'hybrid' : 'direct',
      HOMEVIEW_MCP_CODEX_URL: 'http://127.0.0.1:2/mcp', HOMEVIEW_MCP_CODEX_TOKEN: 'test-only-mcp',
    }, [1, 2, 3]);
    const box = new PrincipalMailbox(run);
    run.bindMailbox!(box);
    const store = run.automation!;
    const receive = startWorkerReturns(store.workers, box, store.signal, 12_000, [20, 50]);
    const ask = (text: string) => box.submit({ ...turn, text, interrupt: true }, AbortSignal.timeout(18_000));
    const child = () => store.subagents.list('owner').items[0];
    const remember = (taskId: string) => {
      const link = store.work.link('owner', 'goal-' + taskId, 'review ' + taskId);
      store.workers.remember('owner', 'dev', taskId, { ...origin, ...link, requestId: link.workId });
      return link;
    };
    return { run, box, store, ask, child, receive, remember };
  }
  let live = await open();
  t.after(async () => { await live.run.close!(); await rm(dir, { recursive: true, force: true }); });
  return { ...live, model, calls, async restart() {
    await live.run.close!();
    live = await open();
    return live;
  } };
}

test('startup rescues a committed admission without a Durable wake, but never replays an already claimed phase', async t => {
  const h = await fixture(t, ({ kind }) => reply(kind === 'subagent' ? 'finished once' : 'private'), () => ({}));
  const jobs = h.store.subagents;
  const model = h.run.console!.bootstrap.routes.subagent;
  for (const id of ['accepted', 'started', 'cancelled']) {
    const link = h.store.work.link('owner', id, 'test ' + id);
    const assignment = { ...link, episodeId: 'ep', sessionId: 'web-console', task: 'assignment ' + id,
      requestId: id, request: 'original' };
    assert.ok(jobs.start('owner', id, assignment, model, 'parent', {
      task: assignment.task, summary: '', allowedTools: [], contextBrief: 'saved brief',
    }));
  }
  // Simulate a process exit on either side of the single-use claim.
  assert.equal(typeof jobs.resume('owner', 'started'), 'object');
  h.store.workers.wakeSupervisor = undefined;
  jobs.wake = undefined;
  assert.equal(jobs.cancel('owner', 'cancelled').status, 'cancelled');
  jobs.queueSteer('owner', 'accepted', 'first', 'clarification one');
  jobs.queueSteer('owner', 'accepted', 'second', 'clarification two');
  const next = await h.restart();
  await until(() => next.store.subagents.list('owner').items.every(item => item.callback.status === 'delivered'));
  const jobsAfter = next.store.subagents.list('owner').items;
  assert.deepEqual(Object.fromEntries(jobsAfter.map(item => [item.subagentId, item.status])),
    { accepted: 'completed', started: 'interrupted', cancelled: 'cancelled' });
  const turns = h.model.filter(item => item.kind === 'subagent');
  assert.equal(turns.length, 1);
  assert.match(turns[0]!.text, /assignment accepted/);
  assert.match(turns[0]!.text, /saved brief/);
  assert.match(turns[0]!.text, /clarification one[\s\S]+clarification two/);
  assert.equal(next.store.subagents.directions('owner', 'accepted').length, 0);
  assert.equal(next.store.latestOutboxSeq('owner'), 0);
  await h.restart();
  assert.equal(h.model.filter(item => item.kind === 'subagent').length, 1);
});

test('a user stops deployment during a private approval and a later steer cannot resurrect it', async t => {
  const started = Promise.withResolvers<void>();
  let foreground = 0, prompts = 0;
  const h = await fixture(t, ({ kind, signal }) => {
    if (kind === 'worker_return') {
      if (++prompts > 1) return reply('unexpected old question');
      started.resolve();
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    if (++foreground === 1) return worker('respond', { env: 'dev', task_id: 'C', interaction_id: 'ask-1', action: 'deny' });
    if (foreground === 2) return worker('steer', { env: 'dev', task_id: 'C', text: 'return code only' });
    return reply('stopped');
  }, () => ({ id: 'C', env: 'dev', status: 'running', interactions: [] }));
  h.remember('C');
  const q = question('C', 'ask-1');
  h.receive(q);
  await started.promise;
  assert.equal((await h.ask('no deployment')).text, 'stopped');
  await until(() => !h.store.workers.pending().length);
  assert.equal(prompts, 1);
  assert.equal(h.receive(q).decision, 'deduped');
  assert.equal(h.store.workers.superseded(q), true);
  assert.deepEqual(h.calls.map(item => item.name), ['worker_respond', 'worker_steer']);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

for (const mode of ['task', 'read', 'direct', 'status', 'inline', 'truncated'] as const)
test('foreground ' + mode + ' of C retires only a visible report after confirmed C2', async t => {
  const started = Promise.withResolvers<void>();
  const full = '报告'.repeat(mode === 'task' ? 100 : 2300) + ' END-OF-C';
  let foreground = 0, receiptId = '';
  const events: string[] = [];
  const h = await fixture(t, ({ kind, signal, text }) => {
    if (kind === 'worker_return') {
      const id = JSON.parse(text.split('<untrusted_worker_event>\n')[1]!.split('\n')[0]!).payload.taskId;
      events.push(id);
      if (events.length === 1) {
        started.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return reply('private review');
    }
    if (++foreground === 1) {
      if (mode === 'read') return call('work_context', { action: 'read', workId: 'goal-C', receiptId });
      if (mode === 'status' || mode === 'inline') return call('codemode', {
        code: 'const data = await tools.mcp__codex__worker_task({env:"dev",task_id:"C",limit:0});'
          + (mode === 'status' ? 'return data.structuredContent.status;'
            : 'return await tools.mcp__codex__worker_submit({env:"dev",mode:"resume",workspace:"proj",thread_id:"thread-C",workId:"goal-C",text:"verify with the new file"});'),
      });
      return worker('task', { env: 'dev', task_id: 'C', limit: 0 }, mode !== 'direct');
    }
    if (mode === 'inline') return reply('C continued');
    if (foreground === 2) return call('work_context', { action: 'revise', workId: 'goal-C', text: 'add file' });
    if (foreground === 3) return worker('submit', { env: 'dev', mode: 'resume', workspace: 'proj', thread_id: 'thread-C',
      workId: 'goal-C', text: 'verify with the new file' }, mode !== 'direct');
    return reply('C continued');
  }, ({ name }) => name === 'worker_submit'
    ? { id: 'C2', env: 'dev', workspace: 'proj', status: 'submitted', thread_id: null }
    : { id: 'C', env: 'dev', status: 'completed', workspace: 'proj', thread_id: 'thread-C', turn_id: 'turn-C',
      result: { finalText: full, finalTextBytes: Buffer.byteLength(full), finalTextOffset: 0, finalTextTruncated: false } }, mode !== 'direct');
  for (const id of ['A', 'B', 'C']) h.remember(id);
  h.receive(ticket('A'));
  await started.promise;
  h.receive(ticket('B'));
  receiptId = h.receive(ticket('C', { finalText: 'preview', finalTextTruncated: true, finalTextBytes: Buffer.byteLength(full) })).eventId;
  assert.equal((await h.ask('add a file for C')).text, 'C continued');
  await until(() => !h.store.workers.pending().length);
  const hidden = mode === 'status' || mode === 'inline' || mode === 'truncated';
  assert.deepEqual(events, hidden ? ['A', 'A', 'B', 'C'] : ['A', 'A', 'B']);
  assert.equal(h.store.workers.lookup('owner', 'dev', 'C2')?.workId, 'goal-C');
  assert.deepEqual(h.calls.map(item => item.name), ['worker_task', 'worker_submit', ...(hidden ? ['worker_task'] : [])]);
  assert.ok(h.calls.every(item => item.arguments.wait_seconds === 0 && !('workId' in item.arguments)));
  const users = h.model.filter(item => item.kind === 'user_turn');
  assert.ok(users[0]!.context.includes(receiptId));
  assert.ok(!users[0]!.context.includes('END-OF-C'));
  assert.equal(users.some(input => input.context.includes(full)), !hidden);
  if (mode === 'truncated') assert.ok(users[1]!.context.includes('END-OF-C'));
  if (mode === 'read') {
    assert.ok(users[1]!.context.includes('END-OF-C'));
    assert.ok(!h.model.at(-1)!.context.includes('END-OF-C'));
  }
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

test('parallel work_context reads share a budget, keep separate markers and release one selected body at a time', async t => {
  const started = Promise.withResolvers<void>();
  const ids = new Map<string, string>();
  const selected = (id: string, action = 'read') => ({ name: 'work_context', args: {
    action, workId: 'goal-' + id, receiptId: ids.get(id),
  } });
  let foreground = 0, privateTurns = 0;
  const h = await fixture(t, ({ kind, signal }) => {
    if (kind === 'worker_return') {
      if (privateTurns++ === 0) {
        started.resolve();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return reply('reviewed');
    }
    if (++foreground === 1) return reply(undefined, [selected('B'), selected('D'), selected('C'), selected('B')]);
    if (foreground === 2) return reply(undefined, [selected('B', 'handled')]);
    if (foreground === 3) return reply(undefined, [selected('C', 'handled'), selected('D', 'handled')]);
    return reply('finished');
  }, () => assert.fail('known oversized result should not trigger a page read'));
  for (const id of ['A', 'B', 'C', 'D']) h.remember(id);
  h.receive(ticket('A'));
  await started.promise;
  for (const id of ['B', 'C', 'D']) {
    const body = 'distinctive body ' + id;
    ids.set(id, h.receive(ticket(id, { finalText: body, finalTextBytes: id === 'D' ? 1_000_000 : Buffer.byteLength(body),
      finalTextTruncated: id === 'D' })).eventId);
  }
  await h.ask('compare all three');
  await until(() => !h.store.workers.pending().length);
  const visible = h.model.filter(item => item.kind === 'user_turn').map(input => input.context);
  assert.equal(visible.length, 4);
  assert.doesNotMatch(visible[0]!, /distinctive body/);
  assert.equal(visible[1]!.split('distinctive body B').length, 2);
  assert.match(visible[1]!, /distinctive body B[\s\S]*context_limit[\s\S]*distinctive body C/);
  assert.doesNotMatch(visible[2]!, /distinctive body B/);
  assert.match(visible[2]!, /distinctive body C/);
  assert.doesNotMatch(visible[3]!, /distinctive body/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

for (const hybrid of [false, true]) test('only the direct supervisor receives two Worker rounds across restart ' + hybrid, async t => {
  const full = 'verified '.repeat(1300) + 'private-tail';
  let submits = 0;
  const h = await fixture(t, ({ text, kind, step, last }) => {
    if (kind === 'worker_return') return reply('unexpected parent wake');
    if (kind === 'subagent_return') return step ? reply('silent')
      : call('report_outcome', { reason: 'completed', text: 'verified once' });
    if (kind === 'subagent') {
      if (step) return reply('handoff ' + submits);
      if (text.includes('result for two')) return reply('final evidence');
      if (text.includes('private-tail')) return worker('submit', { env: 'dev', workspace: 'proj', mode: 'resume',
        thread_id: 'thread-one', text: 'second pass' }, hybrid);
      return worker('submit', { env: 'dev', workspace: 'proj', text: 'first pass', wait_seconds: 90 }, hybrid);
    }
    return step ? reply(last) : call('spawn_subagent', { task: 'two checks', contextBrief: 'my private brief',
      allowedTools: ['mcp__codex__*'] });
  }, ({ name }) => name === 'worker_task'
    ? { id: 'one', env: 'dev', workspace: 'proj', thread_id: 'thread-one', turn_id: 'turn-one', status: 'completed',
      result: { finalText: full, finalTextBytes: Buffer.byteLength(full) } }
    : { id: ++submits === 1 ? 'one' : 'two', env: 'dev', status: 'submitted', workspace: 'proj', thread_id: null }, hybrid);
  const { subagentId, workId } = JSON.parse((await h.ask('please check')).text);
  await until(() => h.child()?.status === 'waiting_worker' && !h.run.busy!());
  assert.equal(h.store.workers.lookup('owner', 'dev', 'one')?.supervisorId, subagentId);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
  assert.equal(h.child()?.callback.status, 'waiting');
  const next = await h.restart();
  assert.equal(next.child()?.status, 'waiting_worker');
  const first = ticket('one', { finalText: 'preview', finalTextTruncated: true, finalTextBytes: Buffer.byteLength(full) });
  next.receive(first);
  await until(() => submits === 2 && next.child()?.status === 'waiting_worker');
  assert.equal(next.receive(first).decision, 'deduped');
  assert.equal(next.store.workers.lookup('owner', 'dev', 'two')?.supervisorId, subagentId);
  assert.equal(next.store.latestOutboxSeq('owner'), 0);
  assert.equal(next.child()?.subagentId, subagentId);
  next.receive(ticket('two', { threadId: 'thread-one' }));
  await until(() => next.child()?.callback.status === 'delivered');
  assert.equal(next.store.latestOutboxSeq('owner'), 1);
  assert.equal(next.store.work.get('owner', workId)?.reported, 1);
  assert.equal(next.child()?.status, 'completed');
  assert.equal(next.store.workers.pending().length, 0);
  const prompts = h.model.filter(item => !item.step);
  assert.deepEqual(prompts.map(item => item.kind), ['user_turn', 'subagent', 'subagent', 'subagent', 'subagent_return']);
  assert.match(prompts[2]!.text, /handoff 1/);
  assert.match(prompts[2]!.text, /worker_report: included/);
  assert.match(prompts[3]!.text, /handoff 2/);
  assert.match(prompts[3]!.text, /my private brief/);
  assert.match(prompts[4]!.text, /final evidence/);
  assert.doesNotMatch(prompts[4]!.text, /private-tail|my private brief|ownerMcp/);
  assert.deepEqual(h.calls.map(item => item.name), ['worker_submit', 'worker_task', 'worker_submit']);
  assert.ok(h.calls.every(item => item.arguments.wait_seconds === 0 && !('workId' in item.arguments)));
  assert.ok(h.calls.filter(item => item.name === 'worker_submit').every(item => item.arguments.request_key));
});

test('early child approval waits for binding and escalates the question alone without routing the final report to the root', async t => {
  const inbound = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const h = await fixture(t, ({ kind, text, step }) => {
    if (kind === 'subagent') {
      if (text.includes('interaction_required')) return reply('need a decision');
      if (text.includes('result for X')) return reply('finished X');
      return step ? reply('waiting for X') : worker('submit', { env: 'dev', workspace: 'proj', text: 'X' });
    }
    if (kind === 'worker_return') return step ? reply('handled') :
      worker('respond', { env: 'dev', task_id: 'X', interaction_id: 'approval', action: 'deny' });
    if (kind === 'subagent_return') return reply('done');
    return step ? reply('assigned') : call('spawn_subagent', { task: 'X', allowedTools: ['mcp__codex__worker_submit'] });
  }, async ({ name }) => {
    if (name === 'worker_submit') {
      inbound.resolve();
      await release.promise;
    }
    return { env: 'dev', id: 'X', status: 'running', workspace: 'proj', interactions: [] };
  });
  await h.ask('delegate');
  await inbound.promise;
  const q = question('X', 'approval');
  h.receive(q);
  await delay(50);
  assert.ok(!h.model.some(input => input.kind === 'worker_return'));
  release.resolve();
  await until(() => h.store.workers.superseded(q) && !h.store.workers.pending().length);
  assert.equal(h.child()?.status, 'waiting_worker');
  h.receive(ticket('X'));
  await until(() => h.child()?.callback.status === 'delivered');
  assert.deepEqual(h.model.filter(r => !r.step).map(r => r.kind),
    ['user_turn', 'subagent', 'subagent', 'worker_return', 'subagent', 'subagent_return']);
  assert.equal(h.calls.filter(c => c.name === 'worker_respond').length, 1);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

test('a parent can steer a suspended child before the next Worker event and pause it without restarting the task', async t => {
  let id = '', workId = '';
  const h = await fixture(t, ({ text, kind, step, last }) => {
    if (kind === 'subagent') {
      if (text.includes('<subagent_steer>')) return step ? reply('revised') :
        worker('steer', { env: 'dev', task_id: 'one', text: 'verify B too' });
      return step ? reply('waiting') : worker('submit', { env: 'dev', workspace: 'proj', text: 'verify A' });
    }
    if (kind !== 'user_turn') return reply('private');
    if (step) return reply(last);
    if (text.endsWith('change')) return call('subagent_steer', { id, text: 'verify B too' });
    if (text.endsWith('stop')) return call('work_context', { action: 'pause', workId, text: 'stop' });
    return call('spawn_subagent', { task: 'verify A' });
  }, () => ({ id: 'one', env: 'dev', status: 'running', workspace: 'proj', thread_id: 'thread-one' }));
  const admission = JSON.parse((await h.ask('begin')).text);
  id = admission.subagentId;
  workId = admission.workId;
  await until(() => h.child()?.status === 'waiting_worker');
  h.store.work.change('owner', workId, 'revise', 'verify B too');
  const correction = JSON.parse((await h.ask('change')).text);
  assert.equal(correction.status, 'queued');
  await until(() => h.calls.length === 2 && h.child()?.status === 'waiting_worker');
  assert.deepEqual(h.calls.map(item => item.name), ['worker_submit', 'worker_steer']);
  assert.equal(h.child()?.revision, 1);
  assert.ok(h.store.subagents.events('owner', id).events?.some(event =>
    event.type === 'steer_consumed' && event.steerId === correction.steerId));
  assert.equal(h.store.workers.lookup('owner', 'dev', 'one')?.revision, 1);
  await h.ask('stop');
  await until(() => h.child()?.callback.status === 'delivered');
  assert.equal(h.child()?.status, 'cancelled');
  assert.equal(h.store.workers.lookup('owner', 'dev', 'one')?.supervisorId, undefined);
  assert.equal(h.store.workers.lookup('owner', 'dev', 'one')?.status, 'running');
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

test('an in-flight private read drains once before a foreground decision and preserves its result', async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let receiptId = '', interrupted = false;
  const h = await fixture(t, ({ kind, step, signal }) => {
    if (kind === 'worker_return') {
      signal.addEventListener('abort', () => { interrupted = true; });
      return step ? reply('unexpected continued review') : worker('task', { env: 'dev', task_id: 'A', limit: 0 });
    }
    return step ? reply('handled') : call('work_context', { action: 'handled', workId: 'goal-A', receiptId });
  }, async () => {
    started.resolve();
    await release.promise;
    return { env: 'dev', id: 'A', status: 'completed', result: { finalText: 'retained-observation' } };
  });
  h.remember('A');
  receiptId = h.receive(ticket('A')).eventId;
  await started.promise;
  const user = h.ask('this is already resolved');
  await delay(12);
  assert.equal(interrupted, false);
  assert.equal(h.model.length, 1);
  release.resolve();
  await user;
  await until(() => !h.store.workers.pending().length);
  assert.deepEqual(h.model.map(m => m.kind), ['worker_return', 'user_turn', 'user_turn']);
  assert.ok(h.model[1]!.context.includes('retained-observation'));
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.workers.receipts('owner', 'A')[0]?.attempts, 0);
});

test('foreground selection alone preserves the queued result and handling needs both identifiers', async t => {
  let phase = 0, id = '';
  const h = await fixture(t, ({ kind }) => {
    if (kind === 'subagent_return') return reply('reviewed');
    switch (++phase) {
      case 1: return call('work_context', { action: 'read', workId: 'goal', receiptId: id });
      case 2: return call('work_context', { action: 'handled', workId: 'not-this-goal', receiptId: id });
      default: return reply('checked progress');
    }
  }, () => assert.fail('native selection must not read the remote server'));
  id = 'native';
  const link = h.store.work.link('owner', 'goal', 'review');
  h.store.subagents.start('owner', id, { ...origin, ...link, sessionId: 'web-console', task: 'draft' }, 'default', 'parent');
  h.store.subagents.finish('owner', id, 'completed', 'private-body', null);
  await h.ask('progress only');
  await until(() => h.child()?.callback.status === 'delivered');
  assert.match(h.model[1]!.context, /private-body/);
  assert.match(h.model[2]!.last, /No matching queued result/);
  assert.equal(h.model.at(-1)?.kind, 'subagent_return');
  assert.equal(h.child()?.callback.attempts, 1);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

test('a consumed parent instruction survives the next checkpoint, restart and transient claim failure', async t => {
  const direction = 'verify B too ' + '资料'.repeat(160) + ' and never publish';
  let id = '';
  const h = await fixture(t, ({ text, kind, step, last }) => {
    if (kind === 'subagent') {
      if (text.includes('<subagent_steer>')) return reply('acknowledged');
      if (text.includes('<untrusted_worker_event>')) return reply('verified privately');
      return step ? reply('check once the Worker finishes') : worker('submit', { env: 'dev', workspace: 'proj', text: 'verify A' });
    }
    if (kind !== 'user_turn') return reply('private');
    if (step) return reply(last);
    return id ? call('subagent_steer', { id, text: direction }) : call('spawn_subagent', { task: 'verify A' });
  }, () => ({ id: 'one', env: 'dev', status: 'running', workspace: 'proj', thread_id: 'thread-one' }));
  id = JSON.parse((await h.ask('start')).text).subagentId;
  await until(() => h.child()?.status === 'waiting_worker');
  await h.ask('update');
  await until(() => h.child()?.status === 'waiting_worker' && !h.run.busy!()
    && h.model.some(m => m.text.includes('<subagent_steer>')));
  const next = await h.restart();
  await delay(15);
  t.mock.method(next.store.subagents, 'resume', () => { throw Error('temporary database failure'); }, { times: 1 });
  next.receive(ticket('one'));
  await until(() => next.child()?.callback.status === 'delivered');
  const resumed = h.model.filter(m => m.kind === 'subagent' && m.text.includes('<untrusted_worker_event>'));
  assert.equal(resumed.length, 1);
  assert.ok(resumed[0]!.text.includes(JSON.stringify(direction)));
  assert.match(resumed[0]!.text, /acknowledged/);
  assert.doesNotMatch(resumed[0]!.text, /<subagent_steer>/);
  assert.equal(h.calls.length, 1);
  assert.equal(next.store.latestOutboxSeq('owner'), 0);
});

for (const hybrid of [false, true]) test('only explicit matching rejection releases a submission ' + hybrid, async t => {
  const h = await fixture(t, ({ step, text }) => step ? reply('checked')
    : worker('submit', { env: 'dev', workspace: 'proj', text: text.endsWith('first') ? 'first' : 'second' }, hybrid),
  ({ arguments: args }) => ({ status: 'rejected', env: 'dev', requestRef: args.text === 'first'
    ? createHash('sha256').update(String(args.request_key)).digest('hex') : '0'.repeat(64) }), hybrid);
  await h.ask('first');
  assert.equal(h.calls.length, 1);
  assert.doesNotMatch(h.store.work.header('owner'), /unconfirmed/);
  await h.ask('second');
  assert.match(h.store.work.header('owner'), /unconfirmed/);
  assert.equal(h.store.latestOutboxSeq('owner'), 0);
});

test('a late authenticated ticket recovers its child after restart when the submit reply had no task ID', async t => {
  let requestRef = '';
  const h = await fixture(t, ({ text, kind, step, last }) => {
    if (kind === 'subagent') {
      if (text.includes('result for orphan')) return reply('checked the delayed report');
      return step ? reply('confirmation pending') : worker('submit', { env: 'dev', workspace: 'proj', text: 'inspect' });
    }
    if (kind !== 'user_turn') return reply('private review');
    return step ? reply(last) : call('spawn_subagent', { task: 'inspect with Worker' });
  }, ({ arguments: args }) => {
    requestRef = createHash('sha256').update(String(args.request_key)).digest('hex');
    return { status: 'unknown' };
  });
  const { subagentId, workId } = JSON.parse((await h.ask('inspect')).text);
  await until(() => h.child()?.status === 'waiting_worker' && !h.run.busy!());
  assert.match(h.store.work.header('owner'), /unconfirmed/);
  const next = await h.restart();
  assert.equal(next.child()?.subagentId, subagentId);
  const delayed = ticket('orphan', { requestRef });
  next.receive(delayed);
  await until(() => next.child()?.callback.status === 'delivered');
  assert.equal(next.receive(delayed).decision, 'deduped');
  assert.equal(next.store.workers.awaitingResult('owner', workId), false);
  assert.doesNotMatch(next.store.work.header('owner'), /unconfirmed/);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.model.filter(m => !m.step).map(m => m.kind),
    ['user_turn', 'subagent', 'subagent', 'subagent_return']);
  assert.match(h.model.at(-1)!.text, /checked the delayed report/);
  assert.equal(next.store.latestOutboxSeq('owner'), 0);
});
