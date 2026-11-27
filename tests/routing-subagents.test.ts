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
import { AutomationStore } from '../src/automation.js';
import type { ProactiveEvent } from '../src/contract.js';
import { agentServer, parseJsonTurnTimeoutMs, parseSubagentTimeoutMs } from '../src/http.js';
import { loadModelPool } from '../src/models.js';
import { piRunner } from '../src/pi.js';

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

test('VirtualModel routes voice, text, explicit model overrides, sticky continuations, and fallback on retry', async t => {
  const recorded: RecordedRequest[] = [];
  let failHeavyOnce = true;

  const fastServer = createServer(async (req, res) => {
    const body = await readJson(req);
    recorded.push({ provider: 'fast-provider', model: body.model, messages: body.messages, tools: body.tools });
    if (body.messages.at(-1)?.role === 'user' && plain(body.messages.at(-1).content).includes('check tool')) {
      return sseReply(res, body.model, undefined, [{ name: 'get_surface_state', args: {} }]);
    }
    sseReply(res, body.model, 'fast:' + body.model);
  });
  const deepServer = createServer(async (req, res) => {
    const body = await readJson(req);
    recorded.push({ provider: 'deep-provider', model: body.model, messages: body.messages, tools: body.tools });
    if (body.model === 'neon-fixture' && failHeavyOnce) {
      failHeavyOnce = false;
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"overloaded"}');
      return;
    }
    if (body.messages.at(-1)?.role === 'user' && plain(body.messages.at(-1).content).includes('long output')) {
      return sseReply(res, body.model, 'A'.repeat(4500));
    }
    sseReply(res, body.model, 'deep:' + body.model);
  });
  const fastUrl = await listen(t, fastServer);
  const deepUrl = await listen(t, deepServer);

  const modelsDir = await mkdtemp(join(tmpdir(), 'homeview-models-'));
  t.after(() => rm(modelsDir, { recursive: true, force: true }));
  const modelsFile = join(modelsDir, 'models.json');
  await writeFile(modelsFile, JSON.stringify({
    models: {
      voice: { provider: 'fast-provider', model: 'flash-fixture', thinkingLevel: 'off', baseUrl: fastUrl + '/v1',
        apiKeyEnv: 'FAST_KEY', fallback: 'default' },
      default: { provider: 'deep-provider', model: 'hydrogen-fixture', thinkingLevel: 'medium', baseUrl: deepUrl + '/v1',
        apiKeyEnv: 'DEEP_KEY', fallback: 'voice' },
      heavy: { provider: 'deep-provider', model: 'neon-fixture', thinkingLevel: 'high', baseUrl: deepUrl + '/v1',
        apiKeyEnv: 'DEEP_KEY', fallback: 'default' },
    },
    routes: { voice: 'voice', text: 'default', trigger: 'default', subagent: 'default' },
  }));

  const run = await piRunner({
    HOMEVIEW_PI_MODELS_FILE: modelsFile,
    FAST_KEY: 'fixture-fast-key',
    DEEP_KEY: 'fixture-deep-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token));

  const post = (body: object) => fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth, body: JSON.stringify({ version: 1, sessionId: 'desk-main', request: 'chat', ...body }),
  });

  // 1. Unknown model alias rejected with 400
  assert.equal((await post({ text: 'hi', model: 'nonexistent' })).status, 400);

  // 2. Voice turn -> routes to flash-fixture and stays sticky across tool continuation
  const voiceRes = await post({ text: 'check tool', inputMode: 'speech', replyModes: ['text', 'speech'] });
  assert.equal(voiceRes.status, 200);
  assert.equal((await voiceRes.json()).text, 'fast:flash-fixture');
  assert.deepEqual(recorded.slice(0, 2).map(r => r.model), ['flash-fixture', 'flash-fixture']);

  // 3. Text-only turn with >2000 char input & >3000 char output -> routes directly to hydrogen-fixture without truncation
  const longText = 'long output ' + 'x'.repeat(3200);
  const textRes = await post({ text: longText, inputMode: 'text', replyModes: ['text'] });
  assert.equal(textRes.status, 200);
  const textBody = await textRes.json();
  assert.equal(textBody.text.length, 4500);
  assert.equal(recorded[2]!.model, 'hydrogen-fixture');

  // 4. Explicit heavy override -> neon fails once with 503 -> VirtualModel retries on fallback (hydrogen-fixture)
  const heavyRes = await post({ text: 'hard question', inputMode: 'text', replyModes: ['text'], model: 'heavy' });
  assert.equal(heavyRes.status, 200);
  assert.equal((await heavyRes.json()).text, 'deep:hydrogen-fixture');
  assert.deepEqual(recorded.slice(3, 5).map(r => r.model), ['neon-fixture', 'hydrogen-fixture']);

  // 5. Explicit heavy override succeeds on next turn
  const heavyOk = await post({ text: 'hard question 2', inputMode: 'text', replyModes: ['text'], model: 'heavy' });
  assert.equal(heavyOk.status, 200);
  assert.equal((await heavyOk.json()).text, 'deep:neon-fixture');
  assert.equal(recorded[5]!.model, 'neon-fixture');

  // Byte-identical prefix across all models and turns
  for (const req of recorded) assert.equal(prefixOf(req), prefixOf(recorded[0]!));
});

test('fork-context async subagent inherits settled history, notifies directly, silently commits report without blocking voice', async t => {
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
    if (last.role === 'user' && text.includes('deep investigate')) {
      return sseReply(res, body.model, undefined, [{
        name: 'spawn_subagent',
        args: { task: 'Investigate the project status thoroughly', model: 'heavy', inheritContext: true, notifyOnComplete: true },
      }]);
    }
    if (last.role === 'tool') {
      return sseReply(res, body.model, '收到，我后台查一下，好了通知你。');
    }
    if (last.role === 'user' && text.includes('quick voice check')) {
      return sseReply(res, body.model, '灯光已关闭。');
    }
    if (last.role === 'user' && text.includes('what did background find')) {
      const joined = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
      const sawReport = joined.includes('<subagent_report>') && joined.includes('ALPHA_REPORT_VERIFIED');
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
      // Verify the subagent inherited the settled conversation context!
      const allText = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
      assert.match(allText, /secret-project-alpha/);
      // Try nested spawn_subagent, disallowed compact_context, and notify_user
      return sseReply(res, body.model, undefined, [
        { name: 'spawn_subagent', args: { task: 'nested forbidden' } },
        { name: 'compact_context', args: { instructions: 'forbidden in subagent' } },
        { name: 'notify_user', args: { urgency: 'normal', text: 'Alpha investigation complete: ALPHA_REPORT_VERIFIED', speakText: '' } },
      ]);
    }
    // Verify nested spawn_subagent and subagent compact_context were blocked
    const toolTexts = body.messages.slice(-3).map((m: { content: string | { type: string; text: string }[] }) => plain(m.content));
    assert.ok(toolTexts.some((txt: string) => /Nested subagents are not permitted/.test(txt)));
    assert.ok(toolTexts.some((txt: string) => /Manual context compaction is only available on the main conversation/.test(txt)));
    sseReply(res, body.model, 'Summary: ALPHA_REPORT_VERIFIED');
  });

  const fastUrl = await listen(t, fastServer);
  const deepUrl = await listen(t, deepServer);
  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      voice: { provider: 'fast-provider', model: 'flash-fixture', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
      heavy: { provider: 'deep-provider', model: 'neon-fixture', thinkingLevel: 'high', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
    }),
    HOMEVIEW_PI_ROUTES: JSON.stringify({ voice: 'voice', text: 'heavy', subagent: 'heavy' }),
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

  // 5. Next foreground voice turn sees the silently-committed <subagent_report>
  const followUp = await voiceTurn('what did background find');
  assert.equal(followUp.status, 200);
  assert.equal((await followUp.json()).text, '看到后台报告了：ALPHA_REPORT_VERIFIED');

  // Prefix stayed byte-identical between main lane and forked subagent
  for (const req of recorded) assert.equal(prefixOf(req), prefixOf(recorded[0]!));
});

test('custom trigger source (homelab_cr) supports inheritContext:false, silent digestion, NOOP suppression, and SQLite migration', async t => {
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
    model: 'default', inheritContext: false,
    instruction: 'Silently digest homelab CR delta without notifying unless action is needed.',
  });
  assert.equal(crRule.source, 'homelab_cr');
  assert.equal(crRule.model, 'default');
  assert.equal(crRule.inheritContext, false);

  // 2. End-to-end homelab_cr webhook -> runs on default model with inheritContext:false, silent report without outbox notification,
  //    and [NOOP] trigger leaves main JSONL untouched
  const seenPrompts: { model: string; fullText: string }[] = [];
  const server = createServer(async (req, res) => {
    const body = await readJson(req);
    const fullText = body.messages.map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
    seenPrompts.push({ model: body.model, fullText });
    const latest = plain(body.messages.at(-1).content);
    if (latest.includes('chat-only-marker')) return sseReply(res, body.model, 'Noted.');
    if (latest.includes('CR-20261127-001')) return sseReply(res, body.model, 'Digested CR-20261127-001 into knowledge graph.');
    if (latest.includes('CR-NOOP-002')) return sseReply(res, body.model, '[NOOP]');
    if (latest.includes('check main history')) {
      const hasCr1 = fullText.includes('Digested CR-20261127-001');
      const hasNoop = fullText.includes('CR-NOOP-002');
      return sseReply(res, body.model, `cr1=${hasCr1},noop=${hasNoop}`);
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
    HOMEVIEW_MEMORY_DIR: dir,
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());
  const base = await listen(t, agentServer(run, token, undefined, { triggerToken }));

  // Seed main chat with a marker that inheritContext:false trigger MUST NOT see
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
    inheritContext: false,
    isTrigger: true,
    trigger: { source: 'homelab_cr', kind: 'cr.completed', quietHours: false },
  }, AbortSignal.timeout(5000));
  assert.equal(noopResult.noop, true);
  assert.equal(noopResult.reportedToMain, false);

  // Verify main conversation sees CR-20261127-001 silent report, NOT the NOOP trigger!
  const check = await fetch(base + '/v1/turn', {
    method: 'POST', headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'desk-main', request: 'chat', inputMode: 'speech', text: 'check main history' }),
  });
  assert.equal(check.status, 200);
  assert.equal((await check.json()).text, 'cr1=true,noop=false');
});

test('timeout parsers and self-fallback detection validate configuration strictly', async () => {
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
});

test('pool contextWindow caps built-in models (272k) across ModelRuntime and VirtualModel', async () => {
  const runtime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const pool = await loadModelPool({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      contextWindow: 272_000,
      models: {
        voice: { provider: 'deepseek', model: 'deepseek-flash', thinkingLevel: 'off', fallback: 'default' },
        default: { provider: 'google', model: 'gemini-4-hydrogen', thinkingLevel: 'medium', fallback: 'voice' },
        heavy: { provider: 'google', model: 'gemini-4-neon', thinkingLevel: 'high', fallback: 'default' },
      },
      routes: { voice: 'voice', text: 'default', trigger: 'default', subagent: 'default' },
    }),
    HOMEVIEW_PI_DEEPSEEK_API_KEY: 'fixture-deepseek-key',
    HOMEVIEW_PI_GOOGLE_API_KEY: 'fixture-google-key',
  }, runtime);

  assert.equal(pool.minContextWindow, 272_000);
  assert.equal(pool.virtualModel.contextWindow, 272_000);
  for (const alias of ['voice', 'default', 'heavy']) {
    const resolved = pool.resolveAlias(alias);
    assert.equal(resolved.model.contextWindow, 272_000);
    assert.equal(runtime.getPhysicalModel(resolved.provider, resolved.modelId)?.contextWindow, 272_000);
  }
});

test('POST /v1/compact and compact_context tool compact on the currently working model and serialize safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-manual-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const compactionCalls: { model: string; kind: 'distill' | 'summary'; customInstructions?: string }[] = [];
  const slowTurnStarted = Promise.withResolvers<void>();
  const releaseSlowTurn = Promise.withResolvers<void>();
  t.after(() => releaseSlowTurn.resolve());

  const handleModelRequest = async (req: import('node:http').IncomingMessage, res: ServerResponse) => {
    const body = await readJson(req);
    const system = body.messages.filter((m: { role: string }) => m.role === 'system')
      .map((m: { content: string | { type: string; text: string }[] }) => plain(m.content)).join('\n');
    const last = body.messages.at(-1)!;
    const text = plain(last.content);

    if (/Distill new durable memories/.test(system)) {
      compactionCalls.push({ model: body.model, kind: 'distill' });
      return sseReply(res, body.model, '[]');
    }
    if (/personal-assistant timeline summary/.test(system)) {
      const payload = JSON.parse(text) as { customInstructions?: string };
      compactionCalls.push({ model: body.model, kind: 'summary', customInstructions: payload.customInstructions });
      return sseReply(res, body.model, `Summary by ${body.model}${payload.customInstructions ? ` [${payload.customInstructions}]` : ''}`);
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
      contextWindow: 272_000,
      models: {
        voice: { provider: 'fast-provider', model: 'flash-fixture', thinkingLevel: 'off', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
        default: { provider: 'deep-provider', model: 'hydrogen-fixture', thinkingLevel: 'medium', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
        heavy: { provider: 'deep-provider', model: 'neon-fixture', thinkingLevel: 'high', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
      },
      routes: { voice: 'voice', text: 'default', trigger: 'default', subagent: 'default' },
    }),
    HOMEVIEW_PI_SESSION_DIR: dir,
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

  // 3. Two text turns (default = hydrogen-fixture) -> manual compact uses hydrogen-fixture & passes instructions
  assert.equal((await postTurn({ text: 'First text turn about alpha.', inputMode: 'text', replyModes: ['text'] })).status, 200);
  assert.equal((await postTurn({ text: 'Second text turn about beta.', inputMode: 'text', replyModes: ['text'] })).status, 200);

  const compactDefault = await postCompact({ principalId: 'test-manual', instructions: 'preserve alpha' });
  assert.equal(compactDefault.status, 200);
  const compactDefaultBody = await compactDefault.json();
  assert.equal(compactDefaultBody.compacted, true);
  assert.equal(compactDefaultBody.modelAlias, 'default');
  assert.equal(compactDefaultBody.model, 'deep-provider/hydrogen-fixture');
  assert.match(compactDefaultBody.summary, /Summary by hydrogen-fixture \[preserve alpha\]/);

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

  // 6. Explicit model override (heavy = neon-fixture)
  assert.equal((await postTurn({ text: 'Another turn before heavy compact.', inputMode: 'speech', replyModes: ['text', 'speech'] })).status, 200);
  const heavyCompactRes = await postCompact({ principalId: 'test-manual', model: 'heavy' });
  assert.equal(heavyCompactRes.status, 200);
  const heavyCompactBody = await heavyCompactRes.json();
  assert.equal(heavyCompactBody.compacted, true);
  assert.equal(heavyCompactBody.modelAlias, 'heavy');
  assert.equal(heavyCompactBody.model, 'deep-provider/neon-fixture');

  // 7. Agent tool compact_context during a default text turn runs post-turn on hydrogen-fixture
  assert.equal((await postTurn({ text: 'Discuss project omega details.', inputMode: 'text', replyModes: ['text'] })).status, 200);
  const toolTurn = await postTurn({ text: 'please compact via tool', inputMode: 'text', replyModes: ['text'] });
  assert.equal(toolTurn.status, 200);
  assert.equal((await toolTurn.json()).text, '好的，本轮结束后立即压缩。');

  const verifyAfterTool = await postTurn({ text: 'check summary after tool', inputMode: 'text', replyModes: ['text'] });
  assert.equal(verifyAfterTool.status, 200);
  assert.equal((await verifyAfterTool.json()).text, 'saw_omega_summary');

  const summaryModels = compactionCalls.filter(c => c.kind === 'summary').map(c => c.model);
  assert.deepEqual(summaryModels, ['hydrogen-fixture', 'flash-fixture', 'neon-fixture', 'hydrogen-fixture']);

  // Verify persisted JSONL recorded compaction details with model metadata
  const lines = (await readFile(join(dir, 'test-manual.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const compactions = lines.filter(e => e.type === 'compaction');
  assert.equal(compactions.length, 4);
  assert.equal(compactions[0].details.modelAlias, 'default');
  assert.equal(compactions[1].details.modelAlias, 'voice');
  assert.equal(compactions[2].details.modelAlias, 'heavy');
  assert.equal(compactions[3].details.modelAlias, 'default');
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
    if (/Distill new durable memories/.test(system)) {
      compactionModels.push('distill:' + body.model);
      return sseReply(res, body.model, '[]');
    }
    if (/personal-assistant timeline summary/.test(system)) {
      compactionModels.push('summary:' + body.model);
      return sseReply(res, body.model, 'Auto timeline by ' + body.model);
    }
    if (text.includes('trigger threshold')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (choices: unknown[], usage?: object) => res.write('data: ' + JSON.stringify({
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: body.model, choices, usage,
      }) + '\n\n');
      send([{ index: 0, delta: { role: 'assistant', content: huge }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: 'stop' }]);
      send([], { prompt_tokens: 22_000, completion_tokens: 3_000, total_tokens: 25_000 });
      return res.end('data: [DONE]\n\n');
    }
    sseReply(res, body.model, 'ok');
  };
  const fastServer = createServer((req, res) => { void handleReq(req, res); });
  const deepServer = createServer((req, res) => { void handleReq(req, res); });
  const fastUrl = await listen(t, fastServer);
  const deepUrl = await listen(t, deepServer);

  const run = await piRunner({
    HOMEVIEW_PI_MODELS: JSON.stringify({
      contextWindow: 32_768,
      models: {
        voice: { provider: 'fast-provider', model: 'flash-fixture', baseUrl: fastUrl + '/v1', apiKeyEnv: 'K' },
        default: { provider: 'deep-provider', model: 'hydrogen-fixture', thinkingLevel: 'medium', baseUrl: deepUrl + '/v1', apiKeyEnv: 'K' },
      },
      routes: { voice: 'voice', text: 'default' },
    }),
    K: 'fixture-key',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537',
  });
  t.after(() => run.close?.());

  const ask = (text: string) => run({
    version: 1, sessionId: 'test-auto-working', request: 'chat', inputMode: 'text', replyModes: ['text'], text, state: {},
  }, AbortSignal.timeout(8000));

  await ask('Initial user fact.');
  await ask('trigger threshold');
  await ask('Continue after auto-compaction');

  assert.ok(compactionModels.includes('summary:hydrogen-fixture'), 'auto-compaction must run on the working default model');
  assert.ok(!compactionModels.some(m => m.includes('flash-fixture')), 'voice model must not be called for text-lane compaction');
});
