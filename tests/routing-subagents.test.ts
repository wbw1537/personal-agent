import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AutomationStore, type TriggerJob } from '../src/automation.js';
import type { ProactiveEvent, Runner, Turn } from '../src/contract.js';
import { agentServer, parseJsonTurnTimeoutMs, parseSubagentTimeoutMs } from '../src/http.js';
import { loadModelPool } from '../src/models.js';
import { MemoryManager } from '../src/memory.js';
import { PrincipalMailbox } from '../src/mailbox.js';
import { piRunner } from '../src/pi.js';
import { startTriggers } from '../src/triggers.js';
import { AgentTurnError } from '../src/turn.js';

const token = 'routing-subagents-fixture-token';
const triggerToken = 'routing-subagents-trigger-token';
const agentAuth = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
const triggerAuth = { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' };

type RecordedRequest = {
  provider: string;
  model: string;
  messages: { role: string; content: string | { type: string; text: string }[] }[];
  tools: { function: { name: string } }[];
};

const plain = (content: RecordedRequest['messages'][number]['content'] | null | undefined) =>
  typeof content === 'string' ? content : content?.map(part => part.text).join('') ?? '';

const prefixOf = (req: RecordedRequest) => JSON.stringify({
  system: req.messages.filter(m => m.role === 'system'),
  tools: req.tools,
});

async function listen(t: TestContext, server: Server) {
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return 'http://127.0.0.1:' + address.port;
}

async function readJson(req: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sseReply(res: ServerResponse, model: string, text?: string, calls?: { name: string; args: object }[]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (choices: unknown[], usage?: object) => res.write('data: ' + JSON.stringify({
    id: 'fixture-' + model, object: 'chat.completion.chunk', created: 1, model, choices, usage,
  }) + '\n\n');
  send([{ index: 0, delta: {
    role: 'assistant',
    content: text,
    tool_calls: calls?.map(({ name, args }, index) => ({
      index, id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })),
  }, finish_reason: null }]);
  send([{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }]);
  send([], { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52, prompt_tokens_details: { cached_tokens: 20 } });
  res.end('data: [DONE]\n\n');
}

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  while (!check()) await delay(10, undefined, { signal: deadline });
}

async function connectOutbox(base: string) {
  const response = await fetch(base + '/v1/events/stream', { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  return {
    async next(): Promise<ProactiveEvent> {
      while (!pending.includes('\n\n')) {
        const item = await reader.read();
        assert.equal(item.done, false);
        pending += decoder.decode(item.value, { stream: true });
      }
      const end = pending.indexOf('\n\n');
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const [, , data] = frame.split('\n');
      return JSON.parse(data!.slice(6)) as ProactiveEvent;
    },
    async cancel() { await reader.cancel(); },
  };
}

test('HTTP foreground routes shared voice and text aliases and skips cross-provider retry targets', async t => {
  const recorded: { model: string; reasoning?: string; messages: RecordedRequest['messages'] }[] = [];
  let remoteRequests = 0;
  const main = createServer(async (req, res) => {
    const body = await readJson(req);
    recorded.push({ model: body.model, reasoning: body.reasoning_effort, messages: body.messages });
    const latest = body.messages.at(-1);
    const user = latest?.role === 'user' ? plain(latest.content) : '';
    if (body.model === 'flash-fixture' && user.includes('retry this turn')) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"overloaded"}');
      return;
    }
    if (user.includes('check tool')) {
      return sseReply(res, body.model, undefined, [{ name: 'get_surface_state', args: {} }]);
    }
    sseReply(res, body.model, user.includes('long output') ? 'A'.repeat(4500) : 'ok:' + body.model);
  });
  const remote = createServer((_, res) => { remoteRequests++; sseReply(res, 'neon-fixture', 'remote reply'); });
  const baseUrl = (await listen(t, main)) + '/v1';
  const remoteUrl = (await listen(t, remote)) + '/v1';
  const modelsDir = await mkdtemp(join(tmpdir(), 'homeview-models-'));
  t.after(() => rm(modelsDir, { recursive: true, force: true }));
  const modelsFile = join(modelsDir, 'models.json');
  await writeFile(modelsFile, JSON.stringify({
    models: {
      voice: { provider: 'main', model: 'flash-fixture', thinkingLevel: 'off', baseUrl, apiKeyEnv: 'K' },
      text: { provider: 'main', model: 'flash-fixture', thinkingLevel: 'high', baseUrl, apiKeyEnv: 'K', fallback: 'remote' },
      backup: { provider: 'main', model: 'backup-fixture', baseUrl, apiKeyEnv: 'K' },
      remote: { provider: 'remote', model: 'neon-fixture', baseUrl: remoteUrl, apiKeyEnv: 'K', fallback: 'heavy' },
      heavy: { provider: 'main', model: 'special-fixture', baseUrl, apiKeyEnv: 'K', fallback: 'backup' },
    },
  }));

  const run = await piRunner({ HOMEVIEW_PI_MODELS_FILE: modelsFile, HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: modelsDir,
    K: 'fixture-key' }, [1, 2, 3]);
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token));
  const post = (body: object, headers = agentAuth) => fetch(base + '/v1/turn', {
    method: 'POST', headers, body: JSON.stringify({ version: 1, sessionId: 'test-main', request: 'chat', ...body }),
  });

  assert.equal((await post({ text: 'hi', model: 'nonexistent' })).status, 400);
  assert.deepEqual(recorded, []);

  const voice = await post({ text: 'check tool', inputMode: 'speech', replyModes: ['text', 'speech'] });
  assert.equal(voice.status, 200);
  assert.equal((await voice.json()).text, 'ok:flash-fixture');
  assert.deepEqual(recorded.map(request => [request.model, request.reasoning]), [
    ['flash-fixture', undefined], ['flash-fixture', undefined],
  ]);

  const longText = 'long output ' + 'x'.repeat(3200);
  const text = await post({ text: longText, inputMode: 'text', replyModes: ['text'] });
  assert.equal(text.status, 200);
  assert.equal((await text.json()).text.length, 4500);
  assert.equal(recorded[2]!.reasoning, 'high');

  const explicit = await post({ text: 'check tool', model: 'text', inputMode: 'speech' });
  assert.equal(explicit.status, 200);
  assert.deepEqual(recorded.slice(3).map(request => request.reasoning), ['high', 'high']);
  const retry = await post({ text: 'retry this turn', replyModes: ['text'] });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).text, 'ok:special-fixture');
  assert.deepEqual(recorded.slice(5).map(request => request.model), ['flash-fixture', 'special-fixture']);
  assert.equal(remoteRequests, 0);

  const remoteTurn = await post({ text: 'Select another provider', model: 'remote' });
  assert.equal(remoteTurn.status, 200);
  assert.equal((await remoteTurn.json()).text, 'remote reply');
  assert.equal(remoteRequests, 1);
  const heavyTurn = await post({ text: 'Select heavy', model: 'heavy' }, { ...agentAuth, Accept: 'text/event-stream' });
  assert.equal(heavyTurn.status, 200);
  assert.match(await heavyTurn.text(), /ok:special-fixture/);
  const entries = await readFile(join(modelsDir, 'test-main.jsonl'), 'utf8');
  assert.match(entries, /"provider":"remote"/);
});

test('cross-provider subagent receives only its brief and returns privately for a main-agent report without blocking voice', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-isolated-subagent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const subagentStarted = Promise.withResolvers<void>();
  const releaseSubagent = Promise.withResolvers<void>();
  t.after(() => releaseSubagent.resolve());

  const recorded: RecordedRequest[] = [];
  const fastServer = createServer(async (req, res) => {
    const body = await readJson(req);
    recorded.push({ provider: 'fast-provider', model: body.model, messages: body.messages, tools: body.tools });
    const last = body.messages.at(-1)!;
    const text = plain(last.content);
    if (plain(body.messages.findLast((m: { role: string }) => m.role === 'user')?.content).includes('kind: subagent_return')) {
      if (last.role === 'tool') return sseReply(res, body.model, 'Reviewed privately.');
      assert.match(text, /ALPHA_REPORT_VERIFIED/);
      assert.ok(!body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'notify_user'));
      return sseReply(res, body.model, undefined, [{
        name: 'report_outcome', args: { reason: 'completed', text: '已核实 Alpha 项目状态。' },
      }]);
    }
    if (last.role === 'user' && text.includes('secret-project-alpha')) {
      return sseReply(res, body.model, '记住了。');
    }
    if (last.role === 'user' && text.includes('oversized context brief')) {
      return sseReply(res, body.model, undefined, [{
        name: 'spawn_subagent', args: { task: 'Do not dispatch', model: 'heavy', contextBrief: '界'.repeat(1366) },
      }]);
    }
    if (last.role === 'user' && text.includes('deep investigate')) {
      return sseReply(res, body.model, undefined, [{
        name: 'spawn_subagent',
        args: { task: 'Investigate the project status thoroughly', model: 'heavy', contextBrief: 'Only check the alpha status.',
          notifyOnComplete: true },
      }]);
    }
    if (last.role === 'tool') {
      if (text.includes('contextBrief must be at most 4096 UTF-8 bytes')) return sseReply(res, body.model, 'brief rejected');
      return sseReply(res, body.model, '收到，我后台查一下，好了通知你。');
    }
    if (last.role === 'user' && text.includes('quick voice check')) {
      return sseReply(res, body.model, '灯光已关闭。');
    }
    if (last.role === 'user' && text.includes('what did background find')) {
      const joined = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
      const sawReport = joined.includes('kind: subagent_return') && joined.includes('ALPHA_REPORT_VERIFIED');
      return sseReply(res, body.model, sawReport ? '看到后台报告了：ALPHA_REPORT_VERIFIED' : '没有看到后台报告');
    }
    sseReply(res, body.model, 'ok');
  });

  const deepServer = createServer(async (req, res) => {
    const body = await readJson(req);
    recorded.push({ provider: 'deep-provider', model: body.model, messages: body.messages, tools: body.tools });
    const last = body.messages.at(-1)!;
    if (last.role === 'user') {
      subagentStarted.resolve();
      await releaseSubagent.promise;
      const allText = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
      assert.match(allText, /<context_brief>\n"Only check the alpha status\."\n<\/context_brief>/);
      assert.doesNotMatch(allText, /secret-project-alpha|deep investigate/);
      assert.equal(body.messages.filter((message: { role: string }) => message.role === 'user').length, 1);
      assert.ok(!body.tools.some((tool: { function: { name: string } }) =>
        ['notify_user', 'report_outcome', 'update_state'].includes(tool.function.name)));
      // Even if the child invents the call, it cannot publish a raw report.
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'nested forbidden' } },
        { name: 'compact_context', args: { instructions: 'forbidden in subagent' } },
        { name: 'update_state', args: { action: 'update_working', content: 'background state mutation' } },
        { name: 'notify_user', args: { urgency: 'normal', text: 'Alpha investigation complete: ALPHA_REPORT_VERIFIED', speakText: '' } },
      ]);
    }
    // Verify nested spawn_subagent and subagent compact_context were blocked
    const toolTexts = body.messages.slice(-4).map((m: { content: string | { type: string; text: string }[] }) => plain(m.content));
    assert.ok(toolTexts.some((txt: string) => /Nested subagents are not permitted/.test(txt)));
    assert.ok(toolTexts.some((txt: string) => /Manual context compaction is only available on the main conversation/.test(txt)));
    assert.ok(toolTexts.some((txt: string) => /update_state.*not found|not found.*update_state/.test(txt)));
    sseReply(res, body.model, 'Summary: ALPHA_REPORT_VERIFIED');
  });

  const fastUrl = await listen(t, fastServer);
  const deepUrl = await listen(t, deepServer);
  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      voice: { provider: 'fast-provider', model: 'flash-fixture', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
      heavy: { provider: 'deep-provider', model: 'neon-fixture', thinkingLevel: 'high', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
    }),
    HOMEVIEW_PI_ROUTES: JSON.stringify({ voice: 'voice', text: 'voice' }),
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir,
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { triggerToken }));
  const outbox = await connectOutbox(base);
  t.after(() => outbox.cancel());

  const voiceTurn = (text: string) => fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'desk-main', request: 'chat', inputMode: 'speech', replyModes: ['text', 'speech'], text }),
  });

  // 1. Seed main context
  assert.equal((await (await voiceTurn('记住项目代号 secret-project-alpha')).json()).text, '记住了。');
  assert.equal((await (await voiceTurn('oversized context brief')).json()).text, 'brief rejected');
  assert.equal(recorded.some(request => request.provider === 'deep-provider'), false);

  // 2. Spawn async subagent from voice turn -> voice returns immediately
  const spawnRes = await voiceTurn('deep investigate');
  assert.equal(spawnRes.status, 200);
  assert.equal((await spawnRes.json()).text, '收到，我后台查一下，好了通知你。');
  await subagentStarted.promise;

  // 3. While heavy subagent is held open, another voice turn runs IMMEDIATELY without blocking!
  const nonBlocking = await voiceTurn('quick voice check');
  assert.equal(nonBlocking.status, 200);
  assert.equal((await nonBlocking.json()).text, '灯光已关闭。');

  const countBeforeFinish = recorded.length;
  releaseSubagent.resolve();

  // 4. Only the parent can report the verified outcome.
  const event = await outbox.next();
  assert.equal(event.text, '已核实 Alpha 项目状态。');
  assert.deepEqual(recorded.slice(countBeforeFinish).map(r => r.provider), ['deep-provider', 'fast-provider', 'fast-provider']);
  assert.equal(run.automation!.latestOutboxSeq('wbw1537'), event.seq);

  const state = await MemoryManager.open({ HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir });
  t.after(() => state.close());
  // The private return is already in context. A second inbox handoff would duplicate it.
  const followUp = await voiceTurn('what did background find');
  assert.equal(followUp.status, 200);
  assert.equal((await followUp.json()).text, '看到后台报告了：ALPHA_REPORT_VERIFIED');

  const entries = (await readFile(join(dir, 'wbw1537.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(!entries.some(entry => entry.type === 'custom_message' && entry.customType === 'homeview_inbox'));
  const foregroundResponses = entries.filter(entry => entry.type === 'message' && entry.message.role === 'assistant');
  assert.ok(foregroundResponses.length > 0);
  assert.ok(foregroundResponses.every(entry => entry.message.provider === 'fast-provider'));
  assert.doesNotMatch(JSON.stringify(entries), /nested forbidden|forbidden in subagent/);
  assert.deepEqual(state.store('wbw1537').listUnseenInbox('wbw1537'), []);
  assert.equal(state.store('wbw1537').state().workingMd, '');
  const db = new DatabaseSync(join(dir, 'memory', 'wbw1537.sqlite3'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT consumed_episode_id FROM inbox_events').get(), undefined);
  } finally { db.close(); }
  for (const provider of ['fast-provider', 'deep-provider']) {
    const lane = recorded.slice(0, countBeforeFinish + 1).filter(request => request.provider === provider);
    for (const req of lane) assert.equal(prefixOf(req), prefixOf(lane[0]!));
  }
  // Pi appends restored declarations after retained tools when replaying the
  // private review. The next foreground turn must have the same complete set.
  const foregroundPrefix = (request: RecordedRequest) => prefixOf({ ...request,
    tools: [...request.tools].sort((a, b) => a.function.name.localeCompare(b.function.name)) });
  assert.equal(foregroundPrefix(recorded.at(-1)!), foregroundPrefix(recorded[0]!));
});

test('custom triggers start isolated and only notified outcomes reach the foreground inbox', async t => {
  // 1. Verify legacy SQLite schema migration preserves rules and accepts new sources like homelab_cr
  const dir = await mkdtemp(join(tmpdir(), 'homeview-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'automation.sqlite3');
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('once','interval','cron')), run_at_ms INTEGER NOT NULL,
      cron_expr TEXT, interval_seconds INTEGER CHECK(interval_seconds >= 60),
      timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', prompt TEXT NOT NULL CHECK(length(prompt) <= 1000),
      priority TEXT NOT NULL CHECK(priority IN ('low','normal','critical')), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      last_fired_at_ms INTEGER, fire_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE trigger_rules (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('ha','codex','windmill','schedule','custom')), event_match TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('off','observe','auto')),
      cooldown_seconds INTEGER NOT NULL DEFAULT 300 CHECK(cooldown_seconds BETWEEN 5 AND 86400),
      dedupe_window_seconds INTEGER NOT NULL DEFAULT 60 CHECK(dedupe_window_seconds BETWEEN 0 AND 86400),
      priority TEXT NOT NULL CHECK(priority IN ('low','normal','critical')),
      respect_quiet_hours INTEGER NOT NULL DEFAULT 1 CHECK(respect_quiet_hours IN (0,1)),
      instruction TEXT NOT NULL CHECK(length(instruction) <= 1000), last_fired_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
    ) STRICT;
    INSERT INTO trigger_rules VALUES ('wbw1537:ha.existing', 'wbw1537', 'ha', 'co2.*', 'auto', 60, 60, 'normal', 1, 'keep me', NULL, 1, 1);
  `);
  legacyDb.close();

  const migrated = new AutomationStore(dir);
  t.after(() => migrated.close());
  assert.ok(migrated.listRules('wbw1537').some(r => r.id === 'ha.existing'));
  const crRule = migrated.upsertRule('wbw1537', {
    id: 'homelab_cr.completed', source: 'homelab_cr', eventMatch: 'cr.*', mode: 'auto',
    cooldownSeconds: 5, dedupeWindowSeconds: 0, priority: 'low',
    model: 'default', inheritContext: true,
    instruction: 'Silently digest homelab CR delta without notifying unless action is needed.',
  });
  assert.equal(crRule.source, 'homelab_cr');
  assert.equal(crRule.model, 'default');
  assert.equal(crRule.inheritContext, true);
  assert.equal(migrated.listRules('wbw1537').find(rule => rule.id === crRule.id)?.inheritContext, true);

  // The stored legacy flag does not affect trigger dispatch.
  const seenPrompts: { model: string; fullText: string }[] = [];
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const fullText = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
    seenPrompts.push({ model: body.model, fullText });
    const latest = plain(body.messages.at(-1).content);
    if (latest.includes('chat-only-marker')) return sseReply(res, body.model, 'Noted.');
    if (latest.includes('CR-20261127-001')) return sseReply(res, body.model, 'Digested CR-20261127-001 into knowledge graph.');
    if (latest.includes('CR-NOOP-002')) return sseReply(res, body.model, '[NOOP]');
    if (latest.includes('send trigger notice')) return sseReply(res, body.model, undefined, [{
      name: 'notify_user', args: { urgency: 'normal', text: 'ALERT-TRIGGER-ONLY fault detected.', speakText: '' },
    }]);
    if (body.messages.at(-1).role === 'tool') return sseReply(res, body.model, '[NOOP]');
    if (latest.includes('check main history')) {
      const hasCr1 = fullText.includes('Digested CR-20261127-001');
      const hasNoop = fullText.includes('CR-NOOP-002');
      const hasNotice = fullText.includes('<unseen_inbox>') && fullText.includes('ALERT-TRIGGER-ONLY');
      return sseReply(res, body.model, `cr1=${hasCr1},noop=${hasNoop},notice=${hasNotice}`);
    }
    sseReply(res, body.model, 'ok');
  });
  const modelUrl = await listen(t, server);

  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      voice: { provider: 'mock', model: 'flash-fixture', baseUrl: modelUrl + '/v1', apiKeyEnv: 'K' },
      default: { provider: 'mock', model: 'hydrogen-fixture', thinkingLevel: 'medium', baseUrl: modelUrl + '/v1', apiKeyEnv: 'K' },
    }),
    HOMEVIEW_PI_ROUTES: JSON.stringify({ voice: 'voice', text: 'default', trigger: 'default' }),
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_MEMORY_DIR: dir,
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { triggerToken }));

  // Seed the foreground with a marker that the trigger must never see.
  await fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'desk-main', request: 'chat', inputMode: 'speech', text: 'chat-only-marker' }),
  });

  // Send homelab_cr webhook matching CR-20261127-001
  const crRes = await fetch(base + '/internal/v1/triggers', {
    method: 'POST', headers: triggerAuth,
    body: JSON.stringify({
      source: 'homelab_cr', kind: 'cr.completed', principal: 'wbw1537', priority: 'low',
      dedupeKey: 'cr:CR-20261127-001:b6ac90b',
      summary: 'CR-20261127-001 已完成：上线 Colab MCP Proxy',
      payload: { cr_id: 'CR-20261127-001', commit_sha: 'b6ac90b', domain: 'homelab', kg_impact_hint: 'likely_update' },
    }),
  });
  assert.equal(crRes.status, 200);
  assert.equal((await crRes.json()).decision, 'queued_auto');
  await waitFor(() => seenPrompts.length >= 2);
  await delay(50);

  // Verify trigger ran on hydrogen-fixture AND did NOT inherit chat-only-marker!
  assert.equal(seenPrompts[1]!.model, 'hydrogen-fixture');
  assert.doesNotMatch(seenPrompts[1]!.fullText, /chat-only-marker/);
  // Verify NO outbox notification was emitted
  assert.equal(run.automation!.latestOutboxSeq('wbw1537'), 0);

  // Now send a [NOOP] trigger via direct runSubagent (bypassing cooldown)
  const noopResult = await run.runSubagent!({
    principalId: 'wbw1537',
    task: 'CR-NOOP-002 routine check',
    source: 'trigger:homelab_cr:cr.completed',
    isTrigger: true,
    trigger: { source: 'homelab_cr', kind: 'cr.completed', quietHours: false },
  }, AbortSignal.timeout(5000));
  assert.equal(noopResult.noop, true);
  assert.doesNotMatch(seenPrompts.at(-1)!.fullText, /chat-only-marker|<context_brief>/);
  const subagent = await run.runSubagent!({
    principalId: 'wbw1537', source: 'subagent:test', task: 'Standalone task.', notifyOnComplete: false,
  }, AbortSignal.timeout(5000));
  assert.equal(subagent.modelAlias, 'default');
  assert.doesNotMatch(seenPrompts.at(-1)!.fullText, /chat-only-marker|<context_brief>/);
  await assert.rejects(run.runSubagent!({
    principalId: 'wbw1537', source: 'subagent:test', task: 'oversized brief', contextBrief: '界'.repeat(1366),
  }, AbortSignal.timeout(5000)), /4096 UTF-8 bytes/);
  assert.equal(noopResult.reportedToMain, false);

  const notified = await run.runSubagent!({
    principalId: 'wbw1537', task: 'send trigger notice', source: 'trigger:homelab_cr:alert',
    isTrigger: true, trigger: { source: 'homelab_cr', kind: 'alert', quietHours: false },
  }, AbortSignal.timeout(5000));
  assert.equal(notified.notified, true);
  assert.equal(notified.reportedToMain, true);
  const state = await MemoryManager.open({ HOMEVIEW_MEMORY_DIR: dir });
  t.after(() => state.close());
  const stored = state.store('wbw1537');
  const unseen = stored.listUnseenInbox('wbw1537');
  assert.deepEqual(unseen.map(row => [row.kind, row.notified_user]), [['subagent', 0], ['trigger', 1]]);
  assert.equal(stored.historySearch({ query: 'CR-20261127-001' }).episodes[0]?.transcripts[0]?.text.includes('Digested'), true);
  assert.equal(stored.historySearch({ query: 'CR-NOOP-002' }).episodes.length, 0);

  // Only the notification and foreground delegation are visible to the next foreground turn.
  const check = await fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'desk-main', request: 'chat', inputMode: 'speech', text: 'check main history' }),
  });
  assert.equal(check.status, 200);
  assert.equal((await check.json()).text, 'cr1=false,noop=false,notice=true');
  assert.deepEqual(stored.listUnseenInbox('wbw1537'), []);
});

test('Pi preserves sanitized provider error detail and skips HTTP 400 retries in both lanes', async t => {
  const apiKey = 'fixture-bare-model-credential';
  let requests = 0;
  const provider = createServer(async (req, res) => {
    await readJson(req);
    requests++;
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      error: { message: `Fixture provider error says overloaded\nBearer bearer-fixture api_key=labelled-fixture password="quoted fixture" rejected ${apiKey}` },
    }));
  });
  const providerUrl = await listen(t, provider);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'failure-fixture',
    HOMEVIEW_PI_API_KEY: apiKey, HOMEVIEW_PI_BASE_URL: providerUrl + '/v1',
  }, [1, 2, 3]);
  t.after(() => run.close!());
  const expectDetail = (detail: string | undefined) => {
    assert.match(detail!, /400.*Fixture provider error/);
    assert.doesNotMatch(detail!, /bearer-fixture|labelled-fixture|quoted fixture|fixture-bare-model-credential|\\n|[\r\n]/);
  };
  const checkError = (error: unknown) => {
    assert(error instanceof AgentTurnError);
    assert.equal(error.category, 'model_error');
    expectDetail(error.detail);
    return true;
  };
  await assert.rejects(run({ version: 1, sessionId: 'test-pi-detail', text: 'Foreground failure',
    request: 'chat', replyModes: ['text'], state: {} }, AbortSignal.timeout(5000)), checkError);
  await assert.rejects(run.runSubagent!({ principalId: 'wbw1537', source: 'fixture', task: 'Subagent failure' },
    AbortSignal.timeout(5000)), checkError);
  assert.equal(requests, 2);
});

test('trigger dispatch handles aborted and capacity rejections without retrying', async t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const warn = t.mock.method(console, 'warn', () => {});
  const calls: string[] = [];
  const runSubagent: NonNullable<Runner['runSubagent']> = async request => {
    calls.push(request.trigger!.kind);
    throw new AgentTurnError(request.trigger!.kind === 'capacity' ? 'capacity' : 'aborted');
  };
  const mailbox = new PrincipalMailbox(async () => ({ version: 1, text: '' }));
  const scheduler = startTriggers(store, mailbox, 10_000, runSubagent);
  t.after(() => scheduler.stop());
  const job = (kind: string): TriggerJob => ({ event: { principal: 'wbw1537', source: 'custom', kind },
    eventId: `${kind}-event`, priority: 'normal', respectQuietHours: true });
  for (const category of ['capacity', 'aborted']) scheduler.enqueue(job(category));
  await waitFor(() => warn.mock.callCount() === 2);
  assert.deepEqual(calls, ['capacity', 'aborted']);
  assert.deepEqual(warn.mock.calls.map(call => JSON.parse(String(call.arguments[0]))),
    ['capacity', 'aborted'].map(category => ({ event: 'background_trigger_failed', eventId: `${category}-event`, category })));
});

const retryScopes = ['foreground', 'subagent', 'trigger'] as const;
type RetryScope = typeof retryScopes[number];
const retryTurn: Turn = { version: 1, sessionId: 'test-retry', text: 'Retry fixture',
  request: 'chat', replyModes: ['text'], state: {} };

async function retryFixture(t: TestContext, scope: RetryScope) {
  const backoff = [5_000, 10_000, 30_000];
  const attempted: number[] = [];
  const retries: number[] = [];
  const backgroundFailure = Promise.withResolvers<unknown>();
  t.mock.method(console, 'warn', (message: string) => {
    const log = JSON.parse(message);
    if (log.event === 'model_retry') {
      assert.deepEqual(log, { event: 'model_retry', scope, category: 'model_error', retry: retries.length + 1,
        delayMs: backoff[retries.length] });
      retries.push(log.delayMs);
    } else if (log.event === 'subagent_failed' || log.event === 'background_trigger_failed') {
      backgroundFailure.resolve(log.category);
    }
  });
  const provider = createServer(async (req, res) => {
    const body = await readJson(req) as RecordedRequest;
    const user = body.messages.findLast(message => message.role === 'user');
    if (scope === 'subagent' && !plain(user?.content).includes('<subagent_task>')) {
      return body.messages.at(-1)?.role === 'tool' ? sseReply(res, body.model, 'Dispatched')
        : sseReply(res, body.model, undefined, [{ name: 'spawn_subagent', args: { task: 'Retry in background' } }]);
    }
    attempted.push(body.messages.filter(message => message.role === 'user' && plain(message.content) === plain(user?.content)).length);
    res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":{"message":"Service overloaded"}}');
  });
  const providerUrl = await listen(t, provider);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'retry-fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_PI_BASE_URL: providerUrl + '/v1', HOMEVIEW_SUBAGENT_TIMEOUT_MS: '10000',
  });
  t.after(() => run.close!());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const waitForRetry = async (count: number) => {
    const deadline = AbortSignal.timeout(5000);
    while (retries.length < count) await immediate(undefined, { signal: deadline });
    assert.equal(attempted.length, count);
  };
  return { run, backoff, attempted, retries, backgroundFailure: backgroundFailure.promise, waitForRetry };
}

for (const scope of retryScopes) {
  test(`${scope} retries a transient model failure exactly three times with the configured backoff`, { timeout: 8000 }, async t => {
    const { run, backoff, attempted, retries, backgroundFailure, waitForRetry } = await retryFixture(t, scope);
    let failure = backgroundFailure;
    if (scope === 'foreground') {
      const base = await listen(t, agentServer(run, token, undefined, { sseTurnTimeoutMs: 10_000 }));
      const response = await fetch(base + '/v1/turn', {
        method: 'POST', headers: { ...agentAuth, Accept: 'text/event-stream' }, body: JSON.stringify(retryTurn),
      });
      failure = response.text().then(text => {
        const error = /event: error\ndata: (.+)\n/.exec(text);
        assert(error);
        return JSON.parse(error[1]!).category;
      });
    } else if (scope === 'subagent') {
      assert.equal((await run(retryTurn, new AbortController().signal)).text, 'Dispatched');
    } else {
      const scheduler = startTriggers(run.automation!, new PrincipalMailbox(run), 10_000, run.runSubagent, 10_000);
      t.after(() => scheduler.stop());
      scheduler.enqueue({ event: { principal: 'wbw1537', source: 'custom', kind: 'test.retry' },
        eventId: 'retry-event', priority: 'normal', respectQuietHours: true });
    }

    for (const [index, waitMs] of backoff.entries()) {
      await waitForRetry(index + 1);
      t.mock.timers.tick(waitMs - 1);
      await immediate();
      assert.equal(attempted.length, index + 1);
      t.mock.timers.tick(1);
    }
    assert.equal(await failure, 'model_error');
    assert.deepEqual(retries, backoff);
    assert.deepEqual(attempted, [1, 1, 1, 1]);
  });
}

for (const scope of retryScopes) {
  test(`${scope} stops immediately on cancellation during model backoff`, { timeout: 8000 }, async t => {
    const { run, attempted, retries, waitForRetry } = await retryFixture(t, scope);
    const controller = new AbortController();
    let cancel = () => controller.abort();
    let settled: Promise<unknown>;
    if (scope === 'foreground') {
      settled = assert.rejects(run(retryTurn, controller.signal), { category: 'aborted' });
    } else if (scope === 'subagent') {
      assert.equal((await run(retryTurn, controller.signal)).text, 'Dispatched');
      const close = Promise.withResolvers<void>();
      cancel = () => { close.resolve(run.close!()); };
      settled = close.promise;
    } else {
      const pending = Promise.withResolvers<void>();
      const scheduler = startTriggers(run.automation!, new PrincipalMailbox(run), 10_000, (request, signal, stallTimeoutMs) => {
        const task = run.runSubagent!(request, signal, stallTimeoutMs);
        pending.resolve(assert.rejects(task, { category: 'aborted' }));
        return task;
      });
      cancel = scheduler.stop;
      t.after(cancel);
      settled = pending.promise;
      scheduler.enqueue({ event: { principal: 'wbw1537', source: 'custom', kind: 'test.cancel' },
        eventId: 'cancel-event', priority: 'normal', respectQuietHours: true });
    }
    await waitForRetry(1);
    cancel();
    await settled;
    t.mock.timers.tick(45_000);
    assert.deepEqual(retries, [5_000]);
    assert.deepEqual(attempted, [1]);
  });
}

test('a subagent completes multiple tool cycles past 180s and a stalled subagent times out', { timeout: 8000 }, async t => {
  type Reply = { model: string; response: ServerResponse };
  const replies = Array.from({ length: 4 }, () => Promise.withResolvers<Reply>());
  let requests = 0;
  const provider = createServer(async (req, response) => {
    const body = await readJson(req) as RecordedRequest;
    replies[requests++]!.resolve({ model: body.model, response });
  });
  const providerUrl = await listen(t, provider);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'stall-fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_PI_BASE_URL: providerUrl + '/v1',
  });
  t.after(() => run.close!());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const task = { principalId: 'wbw1537', source: 'fixture', task: 'Check tools', notifyOnComplete: false };
  const signal = AbortSignal.timeout(5000);
  const active = run.runSubagent!(task, signal);
  for (const [index, name] of ['get_surface_state', 'history_search'].entries()) {
    const { model, response } = await replies[index]!.promise;
    t.mock.timers.tick(100_000);
    sseReply(response, model, undefined, [{ name, args: name === 'history_search' ? { query: 'fixture' } : {} }]);
  }
  const { model, response } = await replies[2]!.promise;
  t.mock.timers.tick(100_000);
  sseReply(response, model, 'Finished after two tools');
  assert.equal((await active).summary, 'Finished after two tools');

  const stalled = assert.rejects(run.runSubagent!(task, signal), { category: 'timeout' });
  await replies[3]!.promise;
  t.mock.timers.tick(180_000);
  await stalled;
  assert.equal(requests, 4);
});

test('timeouts and fallback references are validated, heavy is an ordinary preset', async () => {
  assert.equal(parseJsonTurnTimeoutMs(), 120_000);
  assert.equal(parseSubagentTimeoutMs(), 180_000);
  assert.throws(() => parseJsonTurnTimeoutMs('9999'), /HOMEVIEW_JSON_TURN_TIMEOUT_MS/);
  assert.throws(() => parseSubagentTimeoutMs('600001'), /HOMEVIEW_SUBAGENT_TIMEOUT_MS/);
  await assert.rejects(piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      a: { provider: 'p', model: 'm1', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', fallback: 'a' },
    }),
    K: 'fixture-key',
  }), /cannot fall back to itself/);
  await assert.rejects(piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      a: { provider: 'p', model: 'm1', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K', fallback: 'missing' },
    }),
    K: 'fixture-key',
  }), /unknown fallback/);
  for (const route of ['text', 'trigger', 'subagent']) {
    const run = await piRunner({
      HOMEVIEW_PI_MODELS: JSON.stringify({
        models: {
          default: { provider: 'p', model: 'm1', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K' },
          heavy: { provider: 'p', model: 'm2', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K' },
        },
        routes: { [route]: 'heavy' },
      }),
      K: 'fixture-key',
    });
    assert.equal(run.console!.bootstrap.routes[route], 'heavy');
    await run.close?.();
  }
});

test('shared DeepSeek aliases resolve by state, then turn metadata, then text fallback at 268k', async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false,
  });
  const pool = await loadModelPool({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      models: {
        voice: { provider: 'deepseek', model: 'deepseek-flash', thinkingLevel: 'off' },
        text: { provider: 'deepseek', model: 'deepseek-flash', thinkingLevel: 'high' },
        heavy: { provider: 'google', model: 'gemini-4-neon', thinkingLevel: 'high', contextWindow: 128_000 },
      },
    }),
    HOMEVIEW_PI_DEEPSEEK_API_KEY: 'fixture-deepseek-key',
    HOMEVIEW_PI_GOOGLE_API_KEY: 'fixture-google-key',
  }, runtime);

  const model = pool.resolveAlias('voice').model;
  assert.equal(model.contextWindow, 268_000);
  assert.equal(pool.virtualModel.contextWindow, 128_000);
  assert.equal(runtime.getPhysicalModel('deepseek', 'deepseek-flash')?.contextWindow, 268_000);
  assert.equal(pool.backgroundModel.contextWindow, 128_000);
  assert.equal(pool.resolveWorkingModel({ model }).alias, 'text');
  assert.equal(pool.resolveWorkingModel({ model: pool.resolveAlias('heavy').model }).alias, 'heavy');
  const voice = [{ role: 'user' as const, content: '<turn_meta>\ninput_mode: speech\n</turn_meta>\nHi', timestamp: 0 }];
  assert.equal(pool.resolveWorkingModel({ model, messages: voice }).alias, 'voice');
  assert.equal(pool.resolveWorkingModel({ model, messages: voice, state: { alias: 'text' } }).alias, 'text');
  for (const reason of ['direct', 'retry', 'continuation'] as const) {
    const route = (messages: typeof voice, alias?: string) => runtime.resolveModel(pool.virtualModel, messages, {
      reason, thinkingLevel: 'off', ...(alias && { state: { alias } }),
    });
    assert.equal((await route([], undefined)).thinkingLevel, 'high');
    assert.equal((await route(voice)).thinkingLevel, 'off');
    assert.equal((await route(voice, 'text')).thinkingLevel, 'high');
    assert.equal((await route(voice, 'heavy')).model.provider, 'google');
  }

  const heavy = [{ role: 'user' as const, content: '<turn_meta>\nmodel_alias: heavy\n</turn_meta>\nHi', timestamp: 0 }];
  assert.equal((await runtime.resolveModel(pool.virtualModel, heavy, { reason: 'user', thinkingLevel: 'off' })).model.provider, 'google');
  assert.equal((await runtime.resolveModel(pool.backgroundModel, heavy, { reason: 'user', thinkingLevel: 'off' })).model.provider, 'google');
});

test('POST /v1/compact and compact_context tool compact on the currently working model and serialize safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-manual-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const compactionCalls: { model: string; maxTokens: number; reasoning?: string; customInstructions?: string }[] = [];
  const slowTurnStarted = Promise.withResolvers<void>();
  const releaseSlowTurn = Promise.withResolvers<void>();
  t.after(() => releaseSlowTurn.resolve());

  const handleModelRequest = async (req: import('node:http').IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    const system = body.messages.filter((m: { role: string }) => m.role === 'system')
      .map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
    const last = body.messages.at(-1)!;
    const text = plain(last.content);

    if (/personal-assistant timeline summary/.test(system)) {
      const { customInstructions } = JSON.parse(text);
      compactionCalls.push({ model: body.model, maxTokens: body.max_completion_tokens, reasoning: body.reasoning_effort, customInstructions });
      if (customInstructions === 'invalid summary') return sseReply(res, body.model, '{}');
      const summary = `Summary by ${body.model}${customInstructions ? ` [${customInstructions}]` : ''}`;
      return sseReply(res, body.model, JSON.stringify({ summary }));
    }
    if (last.role === 'user' && text.includes('slow foreground turn')) {
      slowTurnStarted.resolve();
      await releaseSlowTurn.promise;
      return sseReply(res, body.model, 'slow turn completed cleanly');
    }
    if (last.role === 'user' && text.includes('please compact via tool')) {
      return sseReply(res, body.model, undefined, [{
        name: 'compact_context',
        args: { instructions: 'keep project omega' },
      }]);
    }
    if (last.role === 'tool') {
      return sseReply(res, body.model, '好的，本轮结束后立即压缩。');
    }
    if (last.role === 'user' && text.includes('check summary after tool')) {
      const all = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
      return sseReply(res, body.model, all.includes('keep project omega') ? 'saw_omega_summary' : 'missing_omega_summary');
    }
    sseReply(res, body.model, 'reply:' + body.model);
  };

  const fastServer = createServer((req, res) => { void handleModelRequest(req, res); });
  const deepServer = createServer((req, res) => { void handleModelRequest(req, res); });
  const fastUrl = await listen(t, fastServer);
  const deepUrl = await listen(t, deepServer);

  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      contextWindow: 268_000,
      models: {
        voice: { provider: 'fast-provider', model: 'flash-fixture', thinkingLevel: 'off', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
        text: { provider: 'fast-provider', model: 'flash-fixture', thinkingLevel: 'high', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K', maxTokens: 3600 },
        heavy: { provider: 'deep-provider', model: 'neon-fixture', thinkingLevel: 'high', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
      },
    }),
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir,
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token));

  const postTurn = (body: object) => fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'test-manual', request: 'chat', ...body }),
  });
  const postCompact = (body: object, headers: Record<string, string> = agentAuth) => fetch(base + '/v1/compact', {
    method: 'POST', headers, body: JSON.stringify(body),
  });

  // 1. Auth & validation checks
  assert.equal((await postCompact({}, { 'Content-Type': 'application/json' })).status, 401);
  assert.equal((await postCompact({ principalId: 'test-manual', model: 'bogus' })).status, 400);

  // 2. Empty session -> nothing_to_compact
  const emptyRes = await postCompact({ principalId: 'test-manual' });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual(await emptyRes.json(), { compacted: false, principalId: 'test-manual', reason: 'nothing_to_compact' });

  // Two text turns establish the working alias and reasoning level.
  assert.equal((await postTurn({ text: 'First text turn about alpha.', inputMode: 'text', replyModes: ['text'] })).status, 200);
  assert.equal((await postTurn({ text: 'Second text turn about beta.', inputMode: 'text', replyModes: ['text'] })).status, 200);

  const compactDefault = await postCompact({ principalId: 'test-manual', instructions: 'preserve alpha' });
  assert.equal(compactDefault.status, 200);
  const compactDefaultBody = await compactDefault.json();
  assert.equal(compactDefaultBody.compacted, true);
  assert.equal(compactDefaultBody.modelAlias, 'text');
  assert.equal(compactDefaultBody.model, 'fast-provider/flash-fixture');
  assert.match(compactDefaultBody.summary, /Summary by flash-fixture \[preserve alpha\]/);

  // 4. Repeat immediately -> already_compacted
  const repeatRes = await postCompact({ principalId: 'test-manual' });
  assert.equal(repeatRes.status, 200);
  assert.deepEqual(await repeatRes.json(), { compacted: false, principalId: 'test-manual', reason: 'already_compacted' });

  // 5. Switch working model to voice (flash-fixture), and test serialization with an in-flight turn
  const inFlightTurn = postTurn({ text: 'slow foreground turn', inputMode: 'speech', replyModes: ['text', 'speech'] });
  await slowTurnStarted.promise;
  const queuedCompact = postCompact({ principalId: 'test-manual', instructions: 'voice compact' });
  await delay(30);
  releaseSlowTurn.resolve();

  const [turnDone, voiceCompactRes] = await Promise.all([inFlightTurn, queuedCompact]);
  assert.equal(turnDone.status, 200);
  assert.equal((await turnDone.json()).text, 'slow turn completed cleanly');
  assert.equal(voiceCompactRes.status, 200);
  const voiceCompactBody = await voiceCompactRes.json();
  assert.equal(voiceCompactBody.compacted, true);
  assert.equal(voiceCompactBody.modelAlias, 'voice');
  assert.equal(voiceCompactBody.model, 'fast-provider/flash-fixture');

  assert.equal((await postTurn({ text: 'Another turn before heavy compact.', replyModes: ['text'] })).status, 200);
  const heavyCompactRes = await postCompact({ principalId: 'test-manual', model: 'deep-provider/neon-fixture', thinkingLevel: 'medium' });
  assert.equal(heavyCompactRes.status, 200);
  assert.equal((await heavyCompactRes.json()).model, 'deep-provider/neon-fixture');
  assert.equal(compactionCalls.length, 3);

  assert.equal((await postTurn({ text: 'Discuss project omega details.', inputMode: 'text', replyModes: ['text'] })).status, 200);
  const toolTurn = await postTurn({ text: 'please compact via tool', inputMode: 'text', replyModes: ['text'] });
  assert.equal(toolTurn.status, 200);
  assert.equal((await toolTurn.json()).text, '好的，本轮结束后立即压缩。');

  const verifyAfterTool = await postTurn({ text: 'check summary after tool', inputMode: 'text', replyModes: ['text'] });
  assert.equal(verifyAfterTool.status, 200);
  assert.equal((await verifyAfterTool.json()).text, 'saw_omega_summary');

  assert.deepEqual(compactionCalls, [
    { model: 'flash-fixture', maxTokens: 3600, reasoning: 'high', customInstructions: 'preserve alpha' },
    { model: 'flash-fixture', maxTokens: 8192, reasoning: undefined, customInstructions: 'voice compact' },
    { model: 'neon-fixture', maxTokens: 8192, reasoning: 'medium', customInstructions: undefined },
    { model: 'flash-fixture', maxTokens: 3600, reasoning: 'high', customInstructions: 'keep project omega' },
  ]);

  const failedCompact = await postCompact({ principalId: 'test-manual', instructions: 'invalid summary' });
  assert.equal(failedCompact.status, 502);
  assert.equal(compactionCalls.length, 5);

  const lines = (await readFile(join(dir, 'test-manual.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const compactions = lines.filter(e => e.type === 'compaction');
  assert.deepEqual(compactions.map(entry => entry.details.modelAlias), ['text', 'voice', 'deep-provider/neon-fixture', 'text']);
});

test('auto-compaction uses the currently working model rather than a separate compact model', async t => {
  const compactionModels: string[] = [];
  const huge = 'Detailed project discussion note. '.repeat(2600);
  const handleReq = async (req: import('node:http').IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    const system = body.messages.filter((m: { role: string }) => m.role === 'system')
      .map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
    const last = body.messages.at(-1)!;
    const text = plain(last.content);
    if (/personal-assistant timeline summary/.test(system)) {
      compactionModels.push(body.model);
      assert.equal(body.reasoning_effort, 'high');
      assert.equal(JSON.parse(text).conversation.includes('retained-recent-marker'), false);
      return sseReply(res, body.model, JSON.stringify({ summary: 'Auto timeline by ' + body.model }));
    }
    if (text.includes('retained-recent-marker')) return sseReply(res, body.model, 'Recent work. '.repeat(2200));
    if (text.includes('trigger threshold')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (choices: unknown[], usage?: object) => res.write('data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices, usage,
      }) + '\n\n');
      send([{ index: 0, delta: { role: 'assistant', content: huge }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      send([], { prompt_tokens: 250_000, completion_tokens: 3_000, total_tokens: 253_000 });
      return res.end('data: [DONE]\n\n');
    }
    if (text.includes('Continue after auto-compaction')) {
      assert.match(JSON.stringify(body.messages), /retained-recent-marker/);
    }
    sseReply(res, body.model, 'ok');
  };
  const fastServer = createServer((req, res) => { void handleReq(req, res); });
  const fastUrl = await listen(t, fastServer);

  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      contextWindow: 268_000,
      models: {
        voice: { provider: 'fast-provider', model: 'flash-fixture', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
        text: { provider: 'fast-provider', model: 'flash-fixture', thinkingLevel: 'high', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
      },
    }),
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());

  const ask = (text: string) => run({
    version: 1, sessionId: 'test-auto-working', request: 'chat', inputMode: 'text', replyModes: ['text'], text, state: {},
  }, AbortSignal.timeout(8000));

  await ask('Initial user fact.');
  await ask('retained-recent-marker ' + 'project notes '.repeat(1000));
  assert.deepEqual(compactionModels, []);
  await ask('trigger threshold');
  await ask('Continue after auto-compaction');

  assert.deepEqual(compactionModels, ['flash-fixture']);
});

test('parallel dispatch returns two receipts before either result and skips duplicate inbox entries', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-parallel-subagent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workerAStarted = Promise.withResolvers<void>();
  const workerBStarted = Promise.withResolvers<void>();
  const releaseWorkers = Promise.withResolvers<void>();
  t.after(() => releaseWorkers.resolve());

  let activeWorkers = 0;
  let peakWorkers = 0;
  let sawInboxOnFollowup = false;

  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const messages = body.messages as { role: string; content: string | { type: string; text: string }[] }[];
    const last = messages.at(-1)!;
    const text = plain(last.content);

    if (last.role === 'user' && text.includes('<subagent_task>')) {
      assert.match(text, /running asynchronously[\s\S]*without calling notify_user/);
      activeWorkers++;
      peakWorkers = Math.max(peakWorkers, activeWorkers);
      if (text.includes('TASK_ALPHA')) workerAStarted.resolve();
      if (text.includes('TASK_BETA')) workerBStarted.resolve();
      await releaseWorkers.promise;
      activeWorkers--;
      return sseReply(res, body.model, text.includes('TASK_ALPHA') ? 'FINDING_ALPHA' : 'FINDING_BETA');
    }
    if (last.role === 'user' && text.includes('kind: subagent_return')) return sseReply(res, body.model, 'private');
    if (last.role === 'user' && text.includes('fan out both')) {
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'Inspect TASK_ALPHA', wait: true } },
        { name: 'spawn_subagent', args: { task: 'Inspect TASK_BETA', wait: true } },
      ]);
    }
    if (last.role === 'tool') {
      const toolTexts = messages.filter(m => m.role === 'tool').map(m => plain(m.content));
      const parsed = toolTexts.map(item => JSON.parse(item));
      assert.equal(parsed.length, 2);
      assert.deepEqual(parsed.map(item => item.status), ['started', 'started']);
      assert.equal(new Set(parsed.map(item => item.subagentId)).size, 2);
      assert.ok(parsed.every(item => !item.summary));
      return sseReply(res, body.model, 'both accepted');
    }
    if (last.role === 'user' && text.includes('follow-up turn')) {
      const all = messages.map(m => plain(m.content)).join('\n');
      sawInboxOnFollowup = all.includes('<unseen_inbox>');
      return sseReply(res, body.model, 'follow-up ok');
    }
    sseReply(res, body.model, 'ok');
  });

  const url = await listen(t, server);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture-model',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_PI_BASE_URL: url + '/v1',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());

  const turnPromise = run({
    version: 1, sessionId: 'test-fanout', request: 'chat', inputMode: 'text', replyModes: ['text'],
    text: 'fan out both', state: {},
  }, AbortSignal.timeout(5000));

  // Both subagents must start concurrently before either is released.
  await Promise.all([workerAStarted.promise, workerBStarted.promise]);
  assert.equal(peakWorkers, 2);
  assert.equal((await turnPromise).text, 'both accepted');
  assert.equal(activeWorkers, 2);
  const followup = await run({
    version: 1, sessionId: 'test-fanout', request: 'chat', inputMode: 'text', replyModes: ['text'],
    text: 'follow-up turn', state: {},
  }, AbortSignal.timeout(5000));
  assert.equal(followup.text, 'follow-up ok');
  assert.equal(sawInboxOnFollowup, false);
  assert.equal(activeWorkers, 2);
  releaseWorkers.resolve();
  await waitFor(() => run.automation!.subagents.list('test-fanout').items.filter(row => row.callback.status === 'delivered').length === 2);
});

test('legacy wait parameters cannot delay acceptance and completion privately resumes the parent once', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-wait-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const childStarted = Promise.withResolvers<void>();
  const releaseChild = Promise.withResolvers<void>();
  let childFinished = false;
  let childAborted = false;
  let sawReturnLater = false;
  let privateTurns = 0;
  t.after(() => releaseChild.resolve());

  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const messages = body.messages as { role: string; content: string | { type: string; text: string }[] }[];
    const last = messages.at(-1)!;
    const text = plain(last.content);

    if (last.role === 'user' && text.includes('<subagent_task>')) {
      res.once('close', () => { if (!res.writableEnded) childAborted = true; });
      childStarted.resolve();
      await releaseChild.promise;
      childFinished = true;
      return sseReply(res, body.model, 'DELAYED_BACKGROUND_RESULT');
    }
    if (last.role === 'user' && text.includes('kind: subagent_return')) {
      privateTurns++;
      assert.match(text, /DELAYED_BACKGROUND_RESULT/);
      return sseReply(res, body.model, 'private review');
    }
    if (last.role === 'user' && text.includes('wait with short budget')) {
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'Slow research', wait: true, waitTimeoutSeconds: 10 } },
      ]);
    }
    if (last.role === 'tool') {
      const payload = JSON.parse(text);
      assert.equal(payload.status, 'started');
      assert.equal(payload.timedOutWaiting, undefined);
      return sseReply(res, body.model, 'Continuing in background: ' + payload.subagentId);
    }
    if (last.role === 'user' && text.includes('check inbox later')) {
      const all = messages.map(m => plain(m.content)).join('\n');
      assert.doesNotMatch(all, /<unseen_inbox>/);
      sawReturnLater = all.includes('kind: subagent_return') && all.includes('DELAYED_BACKGROUND_RESULT');
      return sseReply(res, body.model, sawReturnLater ? 'got delayed report' : 'missing delayed report');
    }
    sseReply(res, body.model, 'ok');
  });

  const url = await listen(t, server);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture-model',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_PI_BASE_URL: url + '/v1',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const mailbox = new PrincipalMailbox(run);
  run.bindMailbox!(mailbox);
  const firstPromise = mailbox.submit({
    version: 1, sessionId: 'test-fallback', request: 'chat', inputMode: 'text', replyModes: ['text'],
    text: 'wait with short budget', state: {},
  }, AbortSignal.timeout(5000));

  await childStarted.promise;
  const first = await firstPromise;
  assert.match(first.text, /Continuing in background:/);
  assert.equal(childAborted, false);
  assert.equal(childFinished, false);

  // The parent must run before any follow-up, without a second inbox delivery.
  releaseChild.resolve();
  await waitFor(() => privateTurns === 1 && run.automation!.subagents.list('test-fallback').items[0]?.callback.status === 'delivered');
  assert.equal(childFinished, true);

  const second = await mailbox.submit({
    version: 1, sessionId: 'test-fallback', request: 'chat', inputMode: 'text', replyModes: ['text'],
    text: 'check inbox later', state: {},
  }, AbortSignal.timeout(5000));
  assert.equal(second.text, 'got delayed report');
  assert.equal(sawReturnLater, true);
  assert.equal(privateTurns, 1);
});

test('foreground SSE ends before slow child tool steps and explicit cancellation stops only the selected child', { timeout: 8000 }, async t => {
  const childTurn1 = Promise.withResolvers<{ model: string; res: ServerResponse }>();
  const childTurn2 = Promise.withResolvers<{ model: string; res: ServerResponse }>();
  const cancelChildStarted = Promise.withResolvers<void>();
  const cancelChildAborted = Promise.withResolvers<void>();
  let childCalls = 0;

  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const messages = body.messages as { role: string; content: string | { type: string; text: string }[] }[];
    const last = messages.at(-1)!;
    const text = plain(last.content);
    const isSubagent = messages.some(m => m.role === 'user' && plain(m.content).includes('<subagent_task>'));

    if (isSubagent) {
      if (messages.some(m => plain(m.content).includes('CANCEL_ME'))) {
        res.once('close', () => cancelChildAborted.resolve());
        cancelChildStarted.resolve();
        return;
      }
      if (++childCalls === 1) { childTurn1.resolve({ model: body.model, res }); return; }
      childTurn2.resolve({ model: body.model, res });
      return;
    }
    if (last.role === 'user' && text.includes('kind: subagent_return')) return sseReply(res, body.model, 'private');
    if (last.role === 'user' && text.includes('stop child ')) {
      return sseReply(res, body.model, undefined, [
        { name: 'subagent_cancel', args: { id: text.split('stop child ').at(-1) } },
      ]);
    }
    if (last.role === 'user' && text.includes('long sync subagent')) {
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'Multi-step heartbeat check', wait: true, waitTimeoutSeconds: 60 } },
      ]);
    }
    if (last.role === 'user' && text.includes('abort sync subagent')) {
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'CANCEL_ME', wait: true, waitTimeoutSeconds: 60 } },
      ]);
    }
    if (last.role === 'tool') {
      const payload = JSON.parse(text);
      return sseReply(res, body.model, payload.status + ' ' + (payload.subagentId ?? ''));
    }
    sseReply(res, body.model, 'ok');
  });

  const url = await listen(t, server);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline',
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture-model',
    HOMEVIEW_PI_API_KEY: 'fixture-key', HOMEVIEW_PI_BASE_URL: url + '/v1',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { sseTurnTimeoutMs: 10_000 }));
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const ssePromise = fetch(base + '/v1/turn', {
    method: 'POST', headers: { ...agentAuth, Accept: 'text/event-stream' },
    body: JSON.stringify({ version: 1, sessionId: 'test-hb', request: 'chat', replyModes: ['text'], text: 'long sync subagent' }),
  });

  const first = await childTurn1.promise;
  const sseRes = await ssePromise;
  assert.equal(sseRes.status, 200);
  assert.match(await sseRes.text(), /started /);
  // The child can outlive the original SSE stall budget.

  t.mock.timers.tick(8_000);
  sseReply(first.res, first.model, undefined, [{ name: 'get_surface_state', args: {} }]);
  const second = await childTurn2.promise;
  t.mock.timers.tick(8_000);
  sseReply(second.res, second.model, 'HEARTBEAT_OK');

  const jobs = () => run.automation!.subagents.list('test-hb').items;
  await waitFor(() => jobs()[0]?.callback.status === 'delivered');
  const ask = (text: string) => fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'test-hb', request: 'chat', replyModes: ['text'], text }),
  }).then(res => res.json());
  const receipt = await ask('abort sync subagent');
  await cancelChildStarted.promise;
  assert.equal(jobs()[0]?.status, 'running');
  assert.match((await ask('stop child ' + receipt.text.split(' ')[1])).text, /cancel_requested/);
  await cancelChildAborted.promise;
  await waitFor(() => jobs()[0]?.callback.status === 'delivered');
  assert.deepEqual(jobs().map(j => j.status), ['cancelled', 'completed']);
});

test('trigger inboxPolicy suppresses routine briefings, records on_failure crashes, and stores single concise handoffs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-inbox-policy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const last = body.messages.at(-1);
    const prompt = plain(last.content);
    if (last.role === 'tool') return sseReply(res, body.model, 'Long verbose outcome explanation ' + 'Z'.repeat(500));
    if (prompt.includes('fail-on-failure')) {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'bad_request' } }));
      return;
    }
    return sseReply(res, body.model, undefined, [{
      name: 'notify_user', args: { urgency: 'normal', text: 'Concise user alert: ' + 'W'.repeat(400), speakText: '' },
    }]);
  });
  const modelUrl = await listen(t, server);
  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      text: { provider: 'mock', model: 'flash-fixture', baseUrl: modelUrl + '/v1', apiKeyEnv: 'K' },
    }),
    HOMEVIEW_MEMORY_DIR: dir, K: 'fixture-key', HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  }, [1, 2, 3]);
  t.after(() => run.close?.());

  // 1. Default policy: notifies user, stores ONE concise handoff (<= 280 chars, no Notification/Outcome duplication).
  const normal = await run.runSubagent!({
    principalId: 'wbw1537', task: 'normal alert', source: 'trigger:windmill:alert',
    isTrigger: true, trigger: { source: 'windmill', kind: 'alert', quietHours: false },
  }, AbortSignal.timeout(5000));
  assert.equal(normal.notified, true);
  assert.equal(normal.reportedToMain, true);

  // 2. inboxPolicy='never': notifies user, but skips unseen_inbox completely.
  const silentInbox = await run.runSubagent!({
    principalId: 'wbw1537', task: 'routine morning brief', source: 'trigger:schedule:schedule.fired',
    isTrigger: true, inboxPolicy: 'never',
    trigger: { source: 'schedule', kind: 'schedule.fired', quietHours: false, inboxPolicy: 'never' },
  }, AbortSignal.timeout(5000));
  assert.equal(silentInbox.notified, true);
  assert.equal(silentInbox.reportedToMain, false);

  // 3. inboxPolicy='on_failure': skips inbox on success, records unnotified failure on crash.
  const okOnFailure = await run.runSubagent!({
    principalId: 'wbw1537', task: 'ok with on_failure', source: 'trigger:windmill:ok',
    isTrigger: true, inboxPolicy: 'on_failure',
    trigger: { source: 'windmill', kind: 'ok', quietHours: false, inboxPolicy: 'on_failure' },
  }, AbortSignal.timeout(5000));
  assert.equal(okOnFailure.notified, true);
  assert.equal(okOnFailure.reportedToMain, false);

  await assert.rejects(run.runSubagent!({
    principalId: 'wbw1537', task: 'fail-on-failure', source: 'trigger:windmill:broken',
    isTrigger: true, inboxPolicy: 'on_failure',
    trigger: { source: 'windmill', kind: 'broken', quietHours: false, inboxPolicy: 'on_failure' },
  }, AbortSignal.timeout(5000)), { category: 'model_error' });

  const state = await MemoryManager.open({ HOMEVIEW_MEMORY_DIR: dir });
  t.after(() => state.close());
  const unseen = state.store('wbw1537').listUnseenInbox('wbw1537', 20);
  assert.equal(unseen.length, 2);
  assert.equal(unseen[0]!.source, 'trigger:windmill:alert');
  assert.ok([...unseen[0]!.summary].length <= 280);
  assert.doesNotMatch(unseen[0]!.summary, /Notification:|Outcome:/);
  assert.equal(unseen[1]!.source, 'trigger:windmill:broken');
  assert.equal(unseen[1]!.status, 'failed');
  assert.equal(unseen[1]!.notified_user, 0);
});

test('QQ and Console share owner tools, live model settings and isolated profiles without a ChatGPT account', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-models-'));
  const path = 'models.json';
  const settings = {
    default: { model: 'p/strong', thinking: 'high' },
    overrides: { voice: { model: 'fast' }, trigger: { model: 'p/cheap' } },
  };
  const sandbox = await listen(t, createServer(async (req, res) => {
    assert.match((await readJson(req)).command, /"models.json"/);
    res.end(JSON.stringify({ output: JSON.stringify({ [path]: JSON.stringify(settings) }),
      exitCode: 0, truncated: false, timedOut: false }));
  }));
  const requests: (RecordedRequest & { reasoning_effort?: string })[] = [];
  const provider = await listen(t, createServer(async (req, res) => {
    const body = await readJson(req);
    requests.push(body);
    const last = body.messages.at(-1);
    const prompt = last.role === 'user' ? plain(last.content).split('\n').at(-1) : '';
    if (last.role === 'user' && plain(last.content).includes('Use independent evidence')) {
      return sseReply(res, body.model, undefined, [{ name: 'history_search', args: { query: 'irrelevant' } }]);
    }
    if (prompt === 'force render') {
      return sseReply(res, body.model, undefined, [{ name: 'render_a2ui', args: { messages: [
        { version: '1.0', createSurface: { surfaceId: 'channel-check', components: [{ id: 'root', component: 'Text', text: 'Ready' }] } },
      ] } }]);
    }
    if (prompt === 'retry status') {
      if (body.model === 'old') return res.writeHead(503).end('overloaded');
      return sseReply(res, body.model, undefined, [{ name: 'runtime', args: { action: 'status' } }]);
    }
    if (['submit', 'status', 'rollback'].includes(prompt)) {
      return sseReply(res, body.model, undefined, [{ name: 'runtime', args: { action: prompt, path } }]);
    }
    if (prompt === 'review' || prompt === 'change reviewer' || prompt === 'delegate') {
      const args = { returnToParent: false, task: 'Independent check',
        ...(prompt !== 'delegate' && { agent: 'reviewer' }),
        ...(prompt === 'change reviewer' && { model: 'p/cheap' }) };
      return sseReply(res, body.model, undefined, [{ name: 'spawn_subagent', args }]);
    }
    sseReply(res, body.model, 'ok:' + body.model);
  }));
  const spec = (model: string, thinkingLevel = 'off') => ({
    provider: 'p', model, baseUrl: provider + '/v1', apiKeyEnv: 'K', thinkingLevel,
  });
  const env = {
    HOMEVIEW_PI_MODELS: JSON.stringify({ models: {
      text: { ...spec('old'), fallback: 'fast' }, heavy: spec('strong', 'high'), fast: spec('quick'), budget: spec('cheap'), critic: spec('reviewer'),
    } }), K: 'fixture-key', HOMEVIEW_RUNTIME_PROXY: 'http://127.0.0.1:1',
    HOMEVIEW_SANDBOX_URL: sandbox, HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token-test',
    HOMEVIEW_MCP_EXPOSURE: 'codemode', CREDENTIALS_DIRECTORY: dir, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner',
    HOMEVIEW_MEMORY_DIR: join(dir, 'memory'), HOMEVIEW_PI_SESSION_DIR: join(dir, 'sessions'),
  };
  let run = await piRunner(env, [1, 2, 3]);
  t.after(async () => { await run.close?.(); await rm(dir, { recursive: true, force: true }); });
  const origin = 'https://agent.test';
  const options = { allowedOrigins: origin, consoleAuthMode: 'trusted-lan' as const };
  let base = await listen(t, agentServer(run, token, undefined, options));
  const qq = { origin, 'Content-Type': 'application/json' };
  const browser = { ...qq, 'sec-fetch-site': 'same-origin' };
  const post = (headers: HeadersInit, text: string, extra = {}) => fetch(base + '/v1/turn', {
    method: 'POST', headers, body: JSON.stringify({ version: 1, principalId: 'owner', request: 'chat',
      sessionId: headers === browser ? 'web-console' : 'astrbot-qq',
      originSurfaceId: headers === browser ? 'web-console' : 'astrbot-qq-official', replyModes: ['text'], text, ...extra }),
  });
  const ask = async (headers: HeadersInit, text: string, extra = {}) => {
    const start = requests.length;
    const reply = await post(headers, text, extra);
    assert.equal(reply.status, 200, await reply.text());
    return requests.slice(start);
  };
  const names = (q: RecordedRequest) => (q.tools ?? []).map(t => t.function.name).sort();
  const signal = AbortSignal.timeout(30000);
  assert.equal((await post(qq, 'unrelated principal', { principalId: 'unrelated' })).status, 403);
  assert.equal((await post({ ...qq, Authorization: 'Bearer retired-token' }, 'invalid')).status, 401);
  assert.equal((await post({ ...browser, 'sec-fetch-site': 'cross-site' }, 'cross-site')).status, 403);
  assert.equal((await post(qq, 'forged', { runtimeAccess: true })).status, 400);
  for (const headers of [agentAuth, { ...browser, ...agentAuth }]) {
    assert.ok(!names((await ask(headers, 'ordinary'))[0]!).includes('runtime'));
  }
  const published = await ask(qq, 'submit');
  assert.ok(names(published[0]!).includes('runtime'));
  assert.deepEqual(published.map(r => r.model), ['old', 'old']);
  assert.deepEqual(run.resources!.status().models, settings);
  const status = await ask(browser, 'status');
  assert.deepEqual(names(status[0]!), names(published[0]!));
  assert.equal(status[0]!.model, 'strong');
  assert.equal(status[0]!.reasoning_effort, 'high');
  assert.match(JSON.stringify(status[0]!.messages), /astrbot-qq/);
  const current = JSON.parse(plain(status[1]!.messages.at(-1)!.content)).current;
  assert.deepEqual(current, { model: 'p/strong', thinking: 'high', selected: 'p/strong', selection: 'default',
    channel: 'console', formats: ['text', 'markdown', 'a2ui', 'svg', 'mermaid'] });
  const retry = await ask(qq, 'retry status', { model: 'text' });
  assert.deepEqual(retry.map(q => q.model), ['old', 'quick', 'quick']);
  const retried = JSON.parse(plain(retry[2]!.messages.at(-1)!.content)).current;
  assert.deepEqual(retried, { model: 'p/quick', thinking: 'off', selected: 'text', selection: 'explicit',
    channel: 'qq', formats: ['text', 'markdown'] });
  assert.doesNotMatch(JSON.stringify(retry), /a2ui_protocol:/);
  const forceRender = async (headers: HeadersInit, allowed: boolean) => {
    const start = requests.length;
    const response = await post(headers, 'force render');
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.text, 'ok:strong');
    assert.equal(result.a2ui?.length ?? 0, allowed ? 1 : 0);
    const [before, after] = requests.slice(start);
    const prompt = plain(before!.messages.at(-1)!.content);
    assert.equal(prompt.includes('a2ui_protocol:'), allowed);
    assert.equal(prompt.includes('Use render_a2ui'), allowed);
    if (!allowed) assert.match(plain(after!.messages.at(-1)!.content), /unavailable for this turn/);
    assert.deepEqual(names(before!), names(published[0]!));
  };
  await forceRender(qq, false);
  await forceRender(browser, true);
  await run.resources!.submit('formats.json', { 'formats.json': JSON.stringify({
    default: ['markdown', 'a2ui'], overrides: { console: ['markdown'], qq: ['a2ui'] },
  }) }, signal);
  await forceRender(browser, false);
  const restricted = await ask(qq, 'status');
  assert.deepEqual(JSON.parse(plain(restricted[1]!.messages.at(-1)!.content)).current.formats, ['text']);
  assert.match(plain(restricted[0]!.messages.at(-1)!.content), /Use plain text/);
  assert.doesNotMatch(JSON.stringify(restricted), /a2ui_protocol:/);
  assert.equal((await ask(qq, 'reply'))[0]!.model, 'strong');
  assert.equal((await ask(qq, 'voice', { inputMode: 'speech' }))[0]!.model, 'quick');
  assert.equal((await ask(browser, 'explicit', { inputMode: 'speech', model: 'text' }))[0]!.model, 'old');
  for (const choice of [{ model: 'missing' }, { model: 'fast', thinking: 'max' }]) {
    await assert.rejects(run.resources!.submit(path, { [path]: JSON.stringify({ default: choice }) }, signal));
  }
  assert.deepEqual(run.resources!.status().models, settings);
  const profile = 'agents/reviewer.json';
  await run.resources!.submit(profile, { [profile]: JSON.stringify({
    description: 'Review work', instructions: 'Use independent evidence', allowedTools: [], model: 'p/reviewer',
  }) }, signal);
  for (const [prompt, model] of [['review', 'reviewer'], ['change reviewer', 'cheap'], ['delegate', 'strong']] as const) {
    const start = requests.length;
    await ask(browser, prompt, { model: 'fast' });
    await waitFor(() => run.automation!.subagents.list('owner').items[0]?.status === 'completed');
    const all = requests.slice(start);
    const calls = all.filter(c => c.messages.some(m => m.role === 'user' && plain(m.content).includes('<subagent_task>')));
    assert.deepEqual(all.filter(c => !calls.includes(c)).map(c => c.model), ['quick', 'quick']);
    assert.deepEqual(calls.map(c => c.model), prompt === 'delegate' ? [model] : [model, model]);
    assert.doesNotMatch(JSON.stringify(calls[0]!.messages), /astrbot-qq/);
    if (prompt !== 'delegate') {
      assert.match(JSON.stringify(calls[0]!.messages), /Use independent evidence/);
      assert.ok(!names(calls[0]!).includes('runtime'));
      assert.match(plain(calls[1]!.messages.at(-1)!.content), /not permitted by task allowedTools/);
    }
  }
  const job = { principalId: 'owner', task: 'check', source: 'trigger:test', isTrigger: true, notifyOnComplete: false };
  assert.equal((await run.runSubagent!(job, signal)).modelAlias, 'p/cheap');
  assert.equal((await run.runSubagent!({ ...job, model: 'fast' }, signal)).modelAlias, 'fast');
  await run.close?.();
  run = await piRunner(env);
  base = await listen(t, agentServer(run, token, undefined, options));
  assert.equal((await ask(qq, 'after restart'))[0]!.model, 'strong');
  assert.deepEqual((await ask(browser, 'rollback')).map(r => r.model), ['strong', 'strong']);
  assert.equal((await ask(qq, 'after rollback'))[0]!.model, 'old');
  await run.resources!.submit(path, { [path]: JSON.stringify({
    default: settings.default, overrides: { subagent: { model: 'fast' } },
  }) }, signal);
  assert.equal((await ask(qq, 'inherit voice', { inputMode: 'speech' }))[0]!.model, 'strong');
  assert.equal((await run.runSubagent!({ ...job, isTrigger: false }, signal)).modelAlias, 'fast');
  assert.equal((await run.runSubagent!(job, signal)).modelAlias, 'p/strong');
});
