import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { InMemoryCredentialStore } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { AutomationStore, type TriggerJob } from '../src/automation.js';
import type { ProactiveEvent, Runner } from '../src/contract.js';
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

  const run = await piRunner({ HOMEVIEW_PI_MODELS_FILE: modelsFile, HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: modelsDir, K: 'fixture-key' });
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
  assert.equal((await retry.json()).text, 'ok:backup-fixture');
  assert.deepEqual(recorded.slice(5).map(request => request.model), ['flash-fixture', 'backup-fixture']);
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

test('cross-provider subagent receives only an explicit brief, notifies and reports without blocking voice', async t => {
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
        args: { task: 'Investigate the project status thoroughly', model: 'heavy', contextBrief: 'Only check the alpha status.' },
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
      const sawReport = joined.includes('<unseen_inbox>') && joined.includes('ALPHA_REPORT_VERIFIED');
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
      assert.ok(!body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'update_state'));
      // Try foreground-only tools and deliver the authorized notification.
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

  // 4. Subagent notifies user directly via outbox
  const event = await outbox.next();
  assert.match(event.text, /ALPHA_REPORT_VERIFIED/);

  // Wait for subagent completion request (exactly 1 more deepServer call, ZERO main-lane LLM turn!)
  await waitFor(() => recorded.length >= countBeforeFinish + 1);
  await delay(50);
  assert.equal(recorded.length, countBeforeFinish + 1, 'subagent completion must not trigger a main-lane LLM turn');

  const state = await MemoryManager.open({ HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: dir });
  t.after(() => state.close());
  await waitFor(() => state.store('wbw1537').listUnseenInbox('wbw1537').some(row => row.kind === 'subagent' && row.notified_user));
  // The next foreground turn appends and consumes the inbox event.
  const followUp = await voiceTurn('what did background find');
  assert.equal(followUp.status, 200);
  assert.equal((await followUp.json()).text, '看到后台报告了：ALPHA_REPORT_VERIFIED');

  const entries = (await readFile(join(dir, 'wbw1537.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(entries.some(entry => entry.type === 'custom_message' && entry.customType === 'homeview_inbox'));
  const foregroundResponses = entries.filter(entry => entry.type === 'message' && entry.message.role === 'assistant');
  assert.ok(foregroundResponses.length > 0);
  assert.ok(foregroundResponses.every(entry => entry.message.provider === 'fast-provider'));
  assert.doesNotMatch(JSON.stringify(entries), /nested forbidden|forbidden in subagent/);
  assert.deepEqual(state.store('wbw1537').listUnseenInbox('wbw1537'), []);
  assert.equal(state.store('wbw1537').state().workingMd, '');
  const db = new DatabaseSync(join(dir, 'memory', 'wbw1537.sqlite3'), { readOnly: true });
  try {
    assert.ok(db.prepare('SELECT consumed_episode_id FROM inbox_events').get()?.consumed_episode_id);
  } finally { db.close(); }
  for (const provider of ['fast-provider', 'deep-provider']) {
    const lane = recorded.filter(request => request.provider === provider);
    for (const req of lane) assert.equal(prefixOf(req), prefixOf(lane[0]!));
  }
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

test('Pi preserves sanitized provider error detail in both lanes and trigger dispatch retries only once', async t => {
  const apiKey = 'fixture-bare-model-credential';
  let recovered = false;
  const provider = createServer(async (req, res) => {
    const body = await readJson(req);
    const prompt = plain(body.messages.at(-1).content);
    if (prompt.includes('recovery') && recovered) return sseReply(res, body.model, 'Recovered.');
    if (prompt.includes('recovery')) recovered = true;
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      error: { message: `Fixture provider error\nBearer bearer-fixture api_key=labelled-fixture password="quoted fixture" rejected ${apiKey}` },
    }));
  });
  const providerUrl = await listen(t, provider);
  const run = await piRunner({
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'failure-fixture',
    HOMEVIEW_PI_API_KEY: apiKey, HOMEVIEW_PI_BASE_URL: providerUrl + '/v1',
  });
  t.after(() => run.close!());
  const expectDetail = (detail: string | undefined) => {
    assert.match(detail!, /400.*Fixture provider error/);
    assert.doesNotMatch(detail!, /bearer-fixture|labelled-fixture|quoted fixture|fixture-bare-model-credential|\\n|[\r\n]/);
  };
  await assert.rejects(run({ version: 1, sessionId: 'test-pi-detail', text: 'Foreground failure',
    request: 'chat', replyModes: ['text'], state: {} }, AbortSignal.timeout(5000)), error => {
    assert(error instanceof AgentTurnError);
    assert.equal(error.category, 'model_error');
    expectDetail(error.detail);
    return true;
  });

  const store = run.automation!;
  const warn = t.mock.method(console, 'warn', () => {});
  const jobs: { eventId?: string; signal: AbortSignal }[] = [];
  let completed = false;
  const scheduler = startTriggers(store, new PrincipalMailbox(run), 10_000, async (request, signal) => {
    jobs.push({ eventId: request.trigger?.eventId, signal });
    const outcome = await run.runSubagent!(request, signal);
    if (outcome.summary === 'Recovered.') completed = true;
    return outcome;
  }, 5000, 5);
  t.after(() => scheduler.stop());

  scheduler.enqueue({ event: { principal: 'wbw1537', source: 'codex', kind: 'ticket.completed' },
    eventId: 'failed-event', ruleId: 'codex.ticket_terminal', priority: 'normal', respectQuietHours: true });
  const failures = () => warn.mock.calls.flatMap(call => {
    const log = JSON.parse(String(call.arguments[0]));
    return log.event === 'background_trigger_failed' ? [log] : [];
  });
  await waitFor(() => failures().length === 1);
  assert.equal(jobs.length, 2);
  assert.notEqual(jobs[0]?.signal, jobs[1]?.signal);
  const [{ detail, ...log }] = failures();
  expectDetail(detail);
  assert.deepEqual(log, { event: 'background_trigger_failed', source: 'codex', kind: 'ticket.completed',
    ruleId: 'codex.ticket_terminal', eventId: 'failed-event', category: 'model_error', attempts: 2 });

  scheduler.enqueue({ event: { principal: 'wbw1537', source: 'custom', kind: 'test.recovery' },
    eventId: 'recovered-event', priority: 'normal', respectQuietHours: true });
  await waitFor(() => completed);
  assert.deepEqual(jobs.map(job => job.eventId), ['failed-event', 'failed-event', 'recovered-event', 'recovered-event']);
  assert.equal(failures().length, 1);
});

test('trigger dispatch skips non-model retries and cancels model backoff on shutdown', async t => {
  const store = new AutomationStore();
  t.after(() => store.close());
  const warn = t.mock.method(console, 'warn', () => {});
  const calls: string[] = [];
  const runSubagent: NonNullable<Runner['runSubagent']> = async request => {
    calls.push(request.trigger!.kind);
    throw new AgentTurnError(request.trigger!.kind === 'capacity' ? 'capacity' : 'model_error');
  };
  const mailbox = new PrincipalMailbox(async () => ({ version: 1, text: '' }));
  const scheduler = startTriggers(store, mailbox, 10_000, runSubagent, 1000, 30);
  t.after(() => scheduler.stop());
  const job = (kind: string): TriggerJob => ({ event: { principal: 'wbw1537', source: 'custom', kind },
    eventId: `${kind}-event`, priority: 'normal', respectQuietHours: true });
  scheduler.enqueue(job('capacity'));
  await waitFor(() => warn.mock.callCount() === 1);
  assert.deepEqual(JSON.parse(String(warn.mock.calls[0]!.arguments[0])), {
    event: 'background_trigger_failed', source: 'custom', kind: 'capacity', ruleId: null,
    eventId: 'capacity-event', category: 'capacity', attempts: 1,
  });
  scheduler.enqueue(job('model'));
  // Let the first rejection enter the abortable retry delay.
  await Promise.resolve();
  scheduler.stop();
  await delay(50);
  assert.deepEqual(calls, ['capacity', 'model']);
  assert.equal(warn.mock.callCount(), 1);
});

test('timeout parsers, fallback references and heavy route guards validate configuration strictly', async () => {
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
    await assert.rejects(() => piRunner({
      HOMEVIEW_PI_MODELS: JSON.stringify({
        models: {
          default: { provider: 'p', model: 'm1', baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'K' },
          heavy: { provider: 'p', model: 'm2', apiKeyEnv: 'K' },
        },
        routes: { [route]: 'heavy' },
      }),
      K: 'fixture-key',
    }), new RegExp('heavy model cannot be the default ' + route));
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
  assert.equal(pool.virtualModel.contextWindow, 268_000);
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
