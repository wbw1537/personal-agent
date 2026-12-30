import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { AutomationStore, type TriggerJob } from '../src/automation.js';
import type { ProactiveEvent } from '../src/contract.js';
import {
  ExtensionInputError, ExtensionRuntime, ExtensionStore, intersectAllowedTools, isPrivilegedTool, isToolAllowed,
  MAX_EXTENSION_KV_VALUE_BYTES,
} from '../src/extensions.js';
import { agentServer } from '../src/http.js';
import { PrincipalMailbox } from '../src/mailbox.js';
import { piRunner } from '../src/pi.js';
import { startTriggers } from '../src/triggers.js';

const principal = 'wbw1537';
const agentToken = 'extensions-fixture-agent-secret';
const triggerToken = 'extensions-fixture-trigger-secret';
const agentAuth = { Authorization: 'Bearer ' + agentToken, 'Content-Type': 'application/json' };
const triggerAuth = { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' };

test('exploration extensions cannot bypass review via direct, handler or fallback delivery', async t => {
  const automation = new AutomationStore();
  const store = new ExtensionStore();
  const calls: string[] = [];
  const recorded: string[] = [];
  const runtime = new ExtensionRuntime(store, async (_owner, tool) => { calls.push(tool); return {}; });
  store.saveVersion(principal, {
    id: 'investigate', manifest: { description: 'fixture', kind: 'handler', allowedTools: ['notify_user'] },
    code: `
      if (input.summary === 'fail') throw Error('private failure');
      try { await tools.notify_user({ urgency: 'normal', text: 'direct' }); }
      catch { /* Continue with a proposal when direct delivery is unavailable. */ }
      return { action: 'notify', text: 'evidence', urgency: 'normal' };
    `,
  });
  store.activateVersion(principal, 'investigate', 1);
  const mailbox = new PrincipalMailbox(async () => ({ version: 1, text: '' }));
  const triggers = startTriggers(automation, mailbox, 60_000, undefined, undefined,
    (job, signal) => runtime.runHandler(job, signal), result => recorded.push(result.id));
  t.after(() => { triggers.stop(); store.close(); automation.close(); });
  const fire = async (id: string, source: string, summary: string) => {
    const job: TriggerJob = { eventId: id, handlerType: 'extension', extensionId: 'investigate',
      fallbackPolicy: 'notify_template', priority: 'normal', respectQuietHours: true,
      event: { principal, source, kind: 'schedule.fired', payload: { scheduleId: 'explore_push_next' }, summary } };
    triggers.enqueue(job);
    await waitFor(() => recorded.includes(id));
  };
  await fire('first', 'schedule', 'proposed');
  await fire('second', 'schedule', 'fail');
  assert.deepEqual(calls, []);
  assert.equal(automation.latestOutboxSeq(principal), 0);
  const review = automation.subagents.next(principal)!.event;
  assert.equal(review.origin.exploration, true);
  assert.equal(review.summary, 'evidence');
  // An external alert cannot claim the reserved schedule by copying its payload.
  await fire('third', 'monitor', 'important');
  assert.deepEqual(calls, ['notify_user']);
  assert.equal(automation.nextOutboxEvent(principal, 0)?.text, 'evidence');
  await fire('fourth', 'monitor', 'fail');
  assert.match(automation.nextOutboxEvent(principal, 1)!.text, /Fallback alert/);
});

type RecordedRequest = {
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
    id: 'ext-fixture-' + model, object: 'chat.completion.chunk', created: 1, model, choices, usage,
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

async function waitFor(check: () => unknown, timeoutMs = 8000) {
  const deadline = AbortSignal.timeout(timeoutMs);
  while (!check()) await delay(15, undefined, { signal: deadline });
}

async function connectOutbox(base: string) {
  const response = await fetch(base + '/v1/events/stream', {
    headers: { Authorization: 'Bearer ' + agentToken },
    signal: AbortSignal.timeout(8000),
  });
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

async function statelessMcpFixture(
  t: TestContext,
  name: string,
  register: (server: McpServer) => void,
) {
  const bearer = 'fixture-$EXT-' + name;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/mcp');
    assert.equal(req.headers.authorization, 'Bearer ' + bearer);
    const mcp = new McpServer({ name, version: '1.0.0' }, { instructions: 'Stateless MCP fixture.' });
    register(mcp);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    try {
      await transport.handleRequest(req, res);
    } finally {
      await mcp.close();
    }
  });
  const url = (await listen(t, server)) + '/mcp';
  const prefix = 'HOMEVIEW_MCP_' + name.toUpperCase();
  return { env: { [prefix + '_URL']: url, [prefix + '_TOKEN']: bearer } };
}

function modelEnv(baseUrl: string): NodeJS.ProcessEnv {
  return {
    HOMEVIEW_PI_BASE_URL: baseUrl + '/v1',
    HOMEVIEW_PI_API_KEY: 'fixture-model-key',
    HOMEVIEW_PI_MODEL: 'fixture-model',
    HOMEVIEW_PI_PROVIDER: 'homeview-compatible',
    HOMEVIEW_LIFECYCLE: 'episode',
    HOMEVIEW_DEFAULT_PRINCIPAL: principal,
  };
}

test('ExtensionStore enforces versioning, privilege reporting, rollback, KV semantics, and 0600 persistence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-ext-store-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  let now = Date.parse('2026-12-15T04:00:00Z');
  const store = new ExtensionStore(dir, () => now);
  t.after(() => store.close());

  assert.equal((await stat(join(dir, 'extensions.sqlite3'))).mode & 0o777, 0o600);

  // Forbidden tools are always rejected.
  assert.throws(() => store.saveVersion(principal, {
    id: 'bad_ext',
    code: 'return { ok: true };',
    manifest: { description: 'bad', kind: 'tool', allowedTools: ['extension_manage'] },
  }), ExtensionInputError);

  assert.throws(() => store.saveVersion(principal, {
    id: 'bad_ext_2',
    code: 'return { ok: true };',
    manifest: { description: 'bad', kind: 'tool', allowedTools: ['update_state'] },
  }), ExtensionInputError);

  // Safe tools vs privileged tools classification.
  assert.equal(isPrivilegedTool('notify_user'), false);
  assert.equal(isPrivilegedTool('history_search'), false);
  assert.equal(isPrivilegedTool('mcp__email__list_messages'), false);
  assert.equal(isPrivilegedTool('mcp__knowledge__knowledge_query'), false);
  assert.equal(isPrivilegedTool('mcp__email__messages'), true);
  assert.equal(isPrivilegedTool('bash'), true);
  assert.equal(isPrivilegedTool('schedule_upsert'), true);

  // Pattern matching and intersection.
  assert.equal(isToolAllowed('mcp__email__list', ['mcp__email__*']), true);
  assert.equal(isToolAllowed('mcp__ha__turn_on', ['mcp__email__*']), false);
  assert.deepEqual(
    intersectAllowedTools(['mcp__email__*', 'notify_user'], ['mcp__email__list', 'bash', 'notify_user']),
    ['mcp__email__list', 'notify_user'],
  );

  // Save & activate safe v1.
  const v1 = store.saveVersion(principal, {
    id: 'mail_filter',
    code: 'return { action: "noop" };',
    manifest: { description: 'safe v1', kind: 'handler', allowedTools: ['notify_user', 'mcp__email__list_messages'] },
    changelog: 'initial',
  });
  assert.equal(v1.version, 1);
  assert.equal(v1.privileged, false);
  assert.deepEqual(v1.privilegedTools, []);
  const act1 = store.activateVersion(principal, 'mail_filter', 1);
  assert.equal(act1.activeVersion, 1);

  // Save v2 adding a privileged tool. Activation reports the new scope.
  const v2 = store.saveVersion(principal, {
    id: 'mail_filter',
    code: 'return { action: "noop" };',
    manifest: { description: 'priv v2', kind: 'handler', allowedTools: ['notify_user', 'mcp__email__messages'] },
    changelog: 'adds messages tool',
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.privileged, true);
  assert.deepEqual(v2.privilegedTools, ['mcp__email__messages']);
  const act2 = store.activateVersion(principal, 'mail_filter', 2);
  assert.deepEqual(act2.privilegedTools, ['mcp__email__messages']);
  assert.equal(act2.activeVersion, 2);
  assert.equal(act2.previousActiveVersion, 1);

  // Rollback returns to v1.
  const rb = store.rollback(principal, 'mail_filter');
  assert.equal(rb.activeVersion, 1);

  // Disable / enable.
  assert.equal(store.setEnabled(principal, 'mail_filter', false).enabled, false);
  assert.equal(store.listExtensions(principal, false).length, 0);
  assert.equal(store.listExtensions(principal, true).length, 1);
  assert.equal(store.setEnabled(principal, 'mail_filter', true).enabled, true);

  // Retention cap (keep max 20 versions while preserving active & previous).
  for (let i = 3; i <= 25; i++) {
    store.saveVersion(principal, {
      id: 'mail_filter',
      code: `return { action: "noop", summary: "v${i}" };`,
      manifest: { description: `v${i}`, kind: 'handler', allowedTools: [] },
    });
  }
  const detail = store.getExtension(principal, 'mail_filter', undefined, false)!;
  assert.ok(detail.versions.length >= 20 && detail.versions.length <= 22, 'retains 20 newest plus active/previous');
  assert.ok(detail.versions.some(v => v.version === 1), 'active version 1 retained');
  assert.ok(detail.versions.some(v => v.version === 25), 'latest version 25 retained');

  // Persistent KV: set, get, cas, incr, ttl, list, quota, isolation.
  assert.equal(store.kvGet(principal, 'mail_filter', 'cursor'), null);
  assert.deepEqual(store.kvSet(principal, 'mail_filter', 'cursor', { uid: 42 }), { version: 1 });
  assert.deepEqual(store.kvGet(principal, 'mail_filter', 'cursor'), { value: { uid: 42 }, version: 1 });
  assert.deepEqual(store.kvCas(principal, 'mail_filter', 'cursor', null, { uid: 99 }), { swapped: false, version: 1 });
  assert.deepEqual(store.kvCas(principal, 'mail_filter', 'cursor', 1, { uid: 43 }), { swapped: true, version: 2 });
  assert.deepEqual(store.kvCas(principal, 'mail_filter', 'fresh', null, 'hello', 10), { swapped: true, version: 1 });
  assert.deepEqual(store.kvIncr(principal, 'mail_filter', 'hits', 3), { value: 3, version: 1 });
  assert.deepEqual(store.kvIncr(principal, 'mail_filter', 'hits'), { value: 4, version: 2 });
  assert.throws(() => store.kvIncr(principal, 'mail_filter', 'cursor', 1), /finite number/);
  assert.throws(
    () => store.kvSet(principal, 'mail_filter', 'huge', 'x'.repeat(MAX_EXTENSION_KV_VALUE_BYTES + 10)),
    /exceeds/,
  );
  // Namespace isolation.
  assert.equal(store.kvGet(principal, 'other_ext', 'cursor'), null);
  assert.equal(store.kvGet('other-principal', 'mail_filter', 'cursor'), null);

  // Prefix listing & TTL expiry.
  assert.deepEqual(store.kvList(principal, 'mail_filter', 'cur').map(k => k.key), ['cursor']);
  now += 15_000;
  assert.equal(store.kvGet(principal, 'mail_filter', 'fresh'), null);

  // Persist across SQLite reopen.
  store.close();
  const reopened = new ExtensionStore(dir, () => now);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.kvGet(principal, 'mail_filter', 'cursor'), { value: { uid: 43 }, version: 2 });
  assert.equal(reopened.getExtension(principal, 'mail_filter', undefined, false)?.activeVersion, 1);

  // Delete with clearKv.
  assert.deepEqual(reopened.deleteExtension(principal, 'mail_filter', true), { deleted: true, clearedKv: true });
  assert.equal(reopened.kvGet(principal, 'mail_filter', 'cursor'), null);
});

test('ExtensionRuntime enforces dryRun KV/tool isolation, schema validation, circuit breaker auto-rollback, timeout & recursion cap', async t => {
  const store = new ExtensionStore();
  t.after(() => store.close());

  const executedTools: Array<{ tool: string; args: unknown }> = [];
  const runtime = new ExtensionRuntime(store, async (p, toolName, args, signal, depth) => {
    executedTools.push({ tool: toolName, args });
    if (toolName === 'extension_call') {
      const rec = args as { id: string; input?: unknown };
      const rep = await runtime.execute({
        principal: p, extensionId: rec.id, caller: 'tool', input: rec.input, signal, depth,
      });
      if (!rep.ok) throw new Error(rep.error);
      return rep.value;
    }
    return { echo: toolName, args };
  });

  // 1. dryRun isolates KV writes and intercepts notify_user & privileged tools, while allowing mockTools.
  store.saveVersion(principal, {
    id: 'triage',
    code: `
      const prev = await state.get('seen');
      await state.set('seen', (prev?.value ?? 0) + 1);
      const list = await tools.mcp__email__list_messages({ folder: 'INBOX' });
      const sent = await tools.notify_user({ urgency: 'normal', text: 'hi' });
      const sh = await tools.bash({ command: 'echo dangerous' });
      return { action: 'complete', summary: JSON.stringify({ list, sent, sh }) };
    `,
    manifest: {
      description: 'triage handler',
      kind: 'handler',
      allowedTools: ['mcp__email__list_messages', 'notify_user', 'bash'],
    },
  });

  const dry = await runtime.execute({
    principal, extensionId: 'triage', version: 1, caller: 'test', input: { test: true },
    signal: AbortSignal.timeout(5000), dryRun: true,
    mockTools: { mcp__email__list_messages: [{ id: 1, subject: 'Mocked' }] },
  });
  assert.equal(dry.ok, true);
  assert.equal(executedTools.length, 0, 'no real tool executed during dryRun with mocks/interception');
  assert.equal(store.kvGet(principal, 'triage', 'seen'), null, 'real KV untouched by dryRun');
  assert.equal(dry.kvWrites?.seen?.value, 1);
  assert.equal(dry.interceptedCalls?.length, 3);
  assert.ok(store.getExtension(principal, 'triage', 1, false)?.versions[0]?.testedAt, 'testedAt stamped');

  // 2. Invalid handler return fails validation, does NOT stamp testedAt, and trips circuit breaker after 3 active failures.
  store.saveVersion(principal, {
    id: 'breaker_ext',
    code: 'return { action: "noop", summary: "good v1" };',
    manifest: { description: 'good v1', kind: 'handler', allowedTools: [] },
  });
  store.activateVersion(principal, 'breaker_ext', 1);
  store.saveVersion(principal, {
    id: 'breaker_ext',
    code: 'return { invalidField: true };',
    manifest: { description: 'broken v2', kind: 'handler', allowedTools: [] },
  });
  const badTest = await runtime.execute({
    principal, extensionId: 'breaker_ext', version: 2, caller: 'test', input: {},
    signal: AbortSignal.timeout(5000), dryRun: true,
  });
  assert.equal(badTest.ok, false);
  assert.match(badTest.error!, /invalid decision/i);
  assert.equal(store.getExtension(principal, 'breaker_ext', 2, false)?.versions[0]?.testedAt, undefined);

  store.activateVersion(principal, 'breaker_ext', 2);
  const job = {
    principalId: principal, extensionId: 'breaker_ext', caller: 'trigger' as const,
    eventId: 'e1', source: 'custom', kind: 'ping', input: {},
  };
  const f1 = await runtime.runHandler(job, AbortSignal.timeout(5000));
  assert.equal(f1.ok, false);
  assert.equal(f1.rolledBackTo, undefined);
  const f2 = await runtime.runHandler(job, AbortSignal.timeout(5000));
  assert.equal(f2.ok, false);
  assert.equal(f2.rolledBackTo, undefined);
  const f3 = await runtime.runHandler(job, AbortSignal.timeout(5000));
  assert.equal(f3.ok, false);
  assert.equal(f3.rolledBackTo, 1, '3rd consecutive failure auto-rolled back to v1');

  const recovered = await runtime.runHandler(job, AbortSignal.timeout(5000));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.action, 'noop');
  assert.equal(recovered.version, 1);

  // 3. No previous version -> opens circuit breaker after 3 failures.
  store.saveVersion(principal, {
    id: 'solo_crash',
    code: 'throw new Error("boom");',
    manifest: { description: 'always fails', kind: 'handler', allowedTools: [] },
  });
  store.activateVersion(principal, 'solo_crash', 1);
  const soloJob = { ...job, extensionId: 'solo_crash' };
  await runtime.runHandler(soloJob, AbortSignal.timeout(5000));
  await runtime.runHandler(soloJob, AbortSignal.timeout(5000));
  const tripped = await runtime.runHandler(soloJob, AbortSignal.timeout(5000));
  assert.equal(tripped.ok, false);
  assert.equal(tripped.circuitOpened, true);
  const blocked = await runtime.runHandler(soloJob, AbortSignal.timeout(5000));
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'circuit_open');

  // 4. Infinite loop hits QuickJS timeout cleanly.
  store.saveVersion(principal, {
    id: 'spin',
    code: 'while (true) {}',
    manifest: { description: 'spin', kind: 'tool', allowedTools: [], timeoutMs: 1000 },
  });
  store.activateVersion(principal, 'spin', 1);
  const spun = await runtime.execute({
    principal, extensionId: 'spin', caller: 'tool', input: {}, signal: AbortSignal.timeout(5000),
  });
  assert.equal(spun.ok, false);
  assert.equal(spun.status, 'timeout');

  // 5. Recursion depth cap prevents infinite extension_call loop.
  store.saveVersion(principal, {
    id: 'recurse',
    code: 'return await tools.extension_call({ id: "recurse", input: (input ?? 0) + 1 });',
    manifest: { description: 'self recursion', kind: 'tool', allowedTools: ['extension_call'] },
  });
  store.activateVersion(principal, 'recurse', 1);
  const rec = await runtime.execute({
    principal, extensionId: 'recurse', caller: 'tool', input: 0, signal: AbortSignal.timeout(5000),
  });
  assert.equal(rec.ok, false);
  assert.match(rec.error!, /Maximum extension call depth/);
});

test('End-to-end headless triggers/schedules run extensions with 0 LLM calls, share MCP concurrency, escalate, and honor fallbackPolicy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-ext-e2e-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  let inFlightMcp = 0;
  let maxInFlightMcp = 0;
  let totalMcpCalls = 0;
  const email = await statelessMcpFixture(t, 'email', server => {
    server.registerTool('list_messages', { inputSchema: { tag: z.string().optional() } }, async ({ tag }) => {
      inFlightMcp++;
      totalMcpCalls++;
      if (inFlightMcp > maxInFlightMcp) maxInFlightMcp = inFlightMcp;
      try {
        await delay(40);
        return { content: [{ type: 'text', text: JSON.stringify({ tag: tag ?? 'default', count: 2 }) }] };
      } finally {
        inFlightMcp--;
      }
    });
    server.registerTool('delete_message', { inputSchema: { id: z.string() } }, ({ id }) => ({
      content: [{ type: 'text', text: 'deleted:' + id }],
    }));
  });

  let modelRequests = 0;
  let failModel503 = false;
  const recorded: RecordedRequest[] = [];
  const modelServer = createServer(async (req, res) => {
    const body = await readJson(req) as RecordedRequest;
    modelRequests++;
    recorded.push(body);
    if (failModel503) {
      res.writeHead(503, { 'Content-Type': 'application/json' }).end('{"error":"unavailable"}');
      return;
    }
    const last = body.messages.at(-1);
    const text = plain(last?.content);
    if (last?.role !== 'user') {
      return sseReply(res, body.model, 'tool-reply:' + text.slice(0, 300));
    }
    if (text.includes('CREATE_AND_TEST_EXTENSIONS')) {
      return sseReply(res, body.model, undefined, [
        {
          name: 'extension_manage',
          args: {
            action: 'save',
            id: 'mail_router',
            manifest: {
              description: 'Deterministic mail router',
              kind: 'handler',
              allowedTools: ['mcp__email__list_messages'],
            },
            code: `
              const tag = input.payload?.tag ?? input.config?.tag ?? 'none';
              const mode = input.payload?.mode ?? input.config?.mode ?? 'noop';
              const mail = await tools.mcp__email__list_messages({ tag });
              await state.incr('runs');
              if (mode === 'crash') throw new Error('simulated_handler_crash');
              if (mode === 'noop') return { action: 'noop', summary: 'quiet:' + tag };
              if (mode === 'notify') return { action: 'notify', urgency: 'normal', title: 'Mail Alert', text: 'Direct notice: ' + tag + ' ' + mail.content[0].text };
              return {
                action: 'escalate',
                context: { tag, mail: mail.content[0].text },
                instruction: 'Handle escalated alert concisely.',
                allowedTools: ['mcp__email__list_messages', 'notify_user'],
              };
            `,
          },
        },
        {
          name: 'extension_manage',
          args: { action: 'activate', id: 'mail_router', version: 1 },
        },
        {
          name: 'extension_manage',
          args: {
            action: 'save',
            id: 'helper_double',
            manifest: { description: 'double helper', kind: 'tool', allowedTools: [] },
            code: 'return { doubled: (input?.n ?? 0) * 2 };',
          },
        },
        {
          name: 'extension_manage',
          args: { action: 'activate', id: 'helper_double', version: 1 },
        },
        {
          name: 'trigger_rule_upsert',
          args: {
            id: 'mail_ext_rule',
            source: 'custom',
            eventMatch: 'mail.*',
            mode: 'auto',
            cooldownSeconds: 0,
            dedupeWindowSeconds: 0,
            handlerType: 'extension',
            extensionId: 'mail_router',
            fallbackPolicy: 'escalate_agent',
            allowedTools: ['mcp__email__*', 'notify_user'],
          },
        },
        {
          name: 'trigger_rule_upsert',
          args: {
            id: 'mail_fallback_tpl',
            source: 'custom',
            eventMatch: 'tpl.*',
            mode: 'auto',
            cooldownSeconds: 0,
            dedupeWindowSeconds: 0,
            handlerType: 'extension',
            extensionId: 'mail_router',
            fallbackPolicy: 'notify_template',
          },
        },
      ]);
    }
    if (text.includes('CALL_VIA_CODEMODE')) {
      return sseReply(res, body.model, undefined, [{
        name: 'codemode',
        args: { code: 'return await tools.extension_call({ id: "helper_double", input: { n: 21 } });' },
      }]);
    }
    if (text.includes('REPLAY_EVENT:')) {
      const id = text.match(/REPLAY_EVENT:([a-f0-9-]+)/)?.[1];
      return sseReply(res, body.model, undefined, [{
        name: 'extension_manage',
        args: {
          action: 'test',
          id: 'mail_router',
          replayTriggerEventId: id,
          dryRun: true,
          mockTools: { mcp__email__list_messages: { content: [{ type: 'text', text: '{"mocked":true}' }] } },
        },
      }]);
    }
    if (text.includes('Handle escalated alert concisely.')) {
      // Try BOTH a disallowed tool inside codemode AND a disallowed direct mutation, plus an allowed tool!
      return sseReply(res, body.model, undefined, [
        {
          name: 'extension_manage',
          args: { action: 'disable', id: 'mail_router' },
        },
        {
          name: 'codemode',
          args: {
            code: `
              let blockedDelete = null;
              try { await tools.mcp__email__delete_message({ id: '99' }); }
              catch (err) { blockedDelete = String(err); }
              const okList = await tools.mcp__email__list_messages({ tag: 'escalated' });
              return { blockedDelete, okList };
            `,
          },
        },
      ]);
    }
    if (text.includes('extensionFallbackReason')) {
      return sseReply(res, body.model, 'Escalated fallback handled');
    }
    sseReply(res, body.model, 'OK');
  });

  const modelBase = await listen(t, modelServer);
  const run = await piRunner({
    ...modelEnv(modelBase),
    ...email.env,
    HOMEVIEW_MEMORY_DIR: dir,
    HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY: '1',
  }, [1, 1, 1]);
  t.after(() => run.close?.());

  const httpServer = agentServer(run, agentToken, undefined, {
    triggerToken,
    schedulerTickMs: 50,
    subagentTimeoutMs: 10_000,
  });
  const base = await listen(t, httpServer);
  const outbox = await connectOutbox(base);
  t.after(() => outbox.cancel());

  // Step 1: Foreground turn creates & activates extensions + rules.
  const setupRes = await fetch(base + '/v1/turn', {
    method: 'POST',
    headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'main', text: 'CREATE_AND_TEST_EXTENSIONS', request: 'chat', state: {} }),
  });
  assert.equal(setupRes.status, 200);

  // Step 2: Foreground extension_call works inside codemode, and system/tools prefix stays byte-identical.
  const cmRes = await fetch(base + '/v1/turn', {
    method: 'POST',
    headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'main', text: 'CALL_VIA_CODEMODE', request: 'chat', state: {} }),
  });
  assert.equal(cmRes.status, 200);
  const cmBody = await cmRes.json() as { text: string };
  assert.match(cmBody.text, /"doubled":42/);
  assert.equal(prefixOf(recorded[0]!), prefixOf(recorded.at(-1)!), 'static prompt + tool prefix stays cache-identical');

  // Step 3: Headless trigger -> noop (0 LLM requests) & notify (0 LLM requests) concurrently -> MCP semaphore maxInFlight === 1!
  const beforeHeadless = modelRequests;
  const [noopResp, notifyResp] = await Promise.all([
    fetch(base + '/internal/v1/triggers', {
      method: 'POST',
      headers: triggerAuth,
      body: JSON.stringify({ source: 'custom', kind: 'mail.arrived', payload: { mode: 'noop', tag: 'batch-1' } }),
    }),
    fetch(base + '/internal/v1/triggers', {
      method: 'POST',
      headers: triggerAuth,
      body: JSON.stringify({ source: 'custom', kind: 'mail.arrived', payload: { mode: 'notify', tag: 'batch-2' } }),
    }),
  ]);
  assert.equal(noopResp.status, 200);
  assert.equal(notifyResp.status, 200);
  const noopData = await noopResp.json() as { eventId: string };
  const directEvent = await outbox.next();
  assert.match(directEvent.text, /Direct notice: batch-2/);
  assert.equal(modelRequests, beforeHeadless, 'headless noop & notify woke 0 LLM turns');
  assert.equal(maxInFlightMcp, 1, 'headless McpInvoker honored HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY=1');
  assert.ok(totalMcpCalls >= 2);

  // Step 4: Replay real trigger event in dryRun via extension_manage(action='test', replayTriggerEventId).
  const replayRes = await fetch(base + '/v1/turn', {
    method: 'POST',
    headers: agentAuth,
    body: JSON.stringify({ version: 1, sessionId: 'main', text: 'REPLAY_EVENT:' + noopData.eventId, request: 'chat', state: {} }),
  });
  assert.equal(replayRes.status, 200);
  const replayBody = await replayRes.json() as { text: string };
  assert.match(replayBody.text, /"ok":true/);
  assert.match(replayBody.text, /"action":"noop"/);

  // Step 5: Headless trigger -> escalate wakes LLM with <extension_context> and enforces narrowed allowedTools across direct + codemode!
  const beforeEscalate = recorded.length;
  const escResp = await fetch(base + '/internal/v1/triggers', {
    method: 'POST',
    headers: triggerAuth,
    body: JSON.stringify({ source: 'custom', kind: 'mail.urgent', payload: { mode: 'escalate', tag: 'urgent-1' } }),
  });
  assert.equal(escResp.status, 200);
  await waitFor(() => recorded.length >= beforeEscalate + 2);
  const escFirst = recorded[beforeEscalate]!;
  const escSecond = recorded[beforeEscalate + 1]!;
  assert.match(plain(escFirst.messages.at(-1)?.content), /<extension_context>/);
  assert.match(plain(escFirst.messages.at(-1)?.content), /allowed_tools: mcp__email__list_messages,notify_user/);
  const toolResults = escSecond.messages.filter(m => m.role === 'tool').map(m => plain(m.content)).join('\n');
  assert.match(toolResults, /not permitted by task allowedTools/, 'disallowed extension_manage blocked');
  assert.match(toolResults, /blockedDelete.*not permitted by task allowedTools/, 'disallowed nested mcp__email__delete_message blocked inside codemode');
  assert.match(toolResults, /tag\\?"?:\\?"?escalated/, 'allowed nested mcp__email__list_messages succeeded inside codemode');

  // Step 6: Extension crash + fallbackPolicy='escalate_agent' falls back to LLM with extensionFallbackReason.
  const beforeCrashEsc = recorded.length;
  const crashResp = await fetch(base + '/internal/v1/triggers', {
    method: 'POST',
    headers: triggerAuth,
    body: JSON.stringify({ source: 'custom', kind: 'mail.crash', payload: { mode: 'crash', tag: 'crash-1' } }),
  });
  assert.equal(crashResp.status, 200);
  await waitFor(() => recorded.length > beforeCrashEsc);
  assert.match(plain(recorded[beforeCrashEsc]!.messages.at(-1)?.content), /extensionFallbackReason/);

  // Step 7: Extension crash + fallbackPolicy='notify_template' delivers direct template alert with 0 LLM calls.
  const beforeTpl = modelRequests;
  const tplResp = await fetch(base + '/internal/v1/triggers', {
    method: 'POST',
    headers: triggerAuth,
    body: JSON.stringify({ source: 'custom', kind: 'tpl.crash', summary: 'Critical sensor lost', payload: { mode: 'crash', tag: 'tpl-1' } }),
  });
  assert.equal(tplResp.status, 200);
  const fallbackEvent = await outbox.next();
  assert.match(fallbackEvent.text, /\[Fallback alert\] Critical sensor lost/);
  assert.equal(modelRequests, beforeTpl, 'notify_template fallback requires 0 LLM calls');

  // Step 8: Escalated LLM failure (503) + fallbackPolicy='notify_template' also delivers fallback alert.
  failModel503 = true;
  const escFailResp = await fetch(base + '/internal/v1/triggers', {
    method: 'POST',
    headers: triggerAuth,
    body: JSON.stringify({ source: 'custom', kind: 'tpl.llm_down', summary: 'Door sensor alert', payload: { mode: 'escalate', tag: 'llm-down' } }),
  });
  assert.equal(escFailResp.status, 200);
  const llmFallback = await outbox.next();
  assert.match(llmFallback.text, /\[Fallback alert\] Door sensor alert/);
  failModel503 = false;

  // Step 9: Schedule with handlerType='extension' and omitted prompt fires headlessly with 0 LLM calls!
  const beforeSched = modelRequests;
  run.automation!.upsertSchedule(principal, {
    name: 'Headless Poll',
    kind: 'once',
    runAt: new Date(Date.now() + 30).toISOString(),
    handlerType: 'extension',
    extensionId: 'mail_router',
    extensionInput: { mode: 'notify', tag: 'sched-poll' },
  });
  const schedEvent = await outbox.next();
  assert.match(schedEvent.text, /Direct notice: sched-poll/);
  assert.equal(modelRequests, beforeSched, 'headless schedule fired with 0 LLM calls');
});

test('spawn_subagent allowedTools enforces hard runtime capability bounds and background blocks extension mutations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-ext-scope-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  let capturedSubagentToolResults = '';
  let capturedEmptyAllowedResults = '';
  const modelServer = createServer(async (req, res) => {
    const body = await readJson(req) as RecordedRequest;
    const last = body.messages.at(-1);
    const text = plain(last?.content);
    if (last?.role !== 'user') {
      const toolTexts = body.messages.filter(m => m.role === 'tool').map(m => plain(m.content)).join('\n');
      if (body.messages.some(m => m.role === 'user' && plain(m.content).includes('Task: SCOPE_TEST_LIMITED'))) {
        capturedSubagentToolResults = toolTexts;
      }
      if (body.messages.some(m => m.role === 'user' && plain(m.content).includes('Task: SCOPE_TEST_EMPTY'))) {
        capturedEmptyAllowedResults = toolTexts;
      }
      return sseReply(res, body.model, 'done:' + toolTexts.slice(0, 200));
    }
    if (text.includes('SPAWN_SCOPED')) {
      return sseReply(res, body.model, undefined, [
        {
          name: 'spawn_subagent',
          args: {
            task: 'SCOPE_TEST_LIMITED',
            notifyOnComplete: false,
            allowedTools: ['extension_manage'],
          },
        },
        {
          name: 'spawn_subagent',
          args: {
            task: 'SCOPE_TEST_EMPTY',
            notifyOnComplete: false,
            allowedTools: [],
          },
        },
      ]);
    }
    if (text.includes('SCOPE_TEST_LIMITED')) {
      // extension_manage is allowed, so list succeeds, save MUST fail foreground-only, history_search MUST be blocked by allowedTools.
      return sseReply(res, body.model, undefined, [
        { name: 'extension_manage', args: { action: 'list' } },
        {
          name: 'extension_manage',
          args: {
            action: 'save',
            id: 'unauth_bg',
            code: 'return 1;',
            manifest: { description: 'nope', kind: 'tool', allowedTools: [] },
          },
        },
        { name: 'history_search', args: { query: 'secret' } },
      ]);
    }
    if (text.includes('SCOPE_TEST_EMPTY')) {
      return sseReply(res, body.model, undefined, [
        { name: 'history_search', args: { query: 'anything' } },
      ]);
    }
    sseReply(res, body.model, 'OK');
  });

  const run = await piRunner({
    ...modelEnv(await listen(t, modelServer)),
    HOMEVIEW_MEMORY_DIR: dir,
    HOMEVIEW_PI_SESSION_DIR: dir,
  });
  t.after(() => run.close?.());

  const out = await run({
    version: 1, sessionId: 'main', text: 'SPAWN_SCOPED', request: 'chat', state: {},
  }, AbortSignal.timeout(10_000));
  assert.match(out.text, /done:/);
  await waitFor(() => capturedSubagentToolResults && capturedEmptyAllowedResults);
  assert.match(capturedSubagentToolResults, /\[\]/, 'read-only extension_manage(list) succeeded');
  assert.match(capturedSubagentToolResults, /foreground-only/, 'background save rejected as foreground-only');
  assert.match(capturedSubagentToolResults, /not permitted by task allowedTools/, 'disallowed history_search blocked');
  assert.match(capturedEmptyAllowedResults, /not permitted by task allowedTools/, 'empty allowedTools blocks all tools');
});

test('AutomationStore migrates legacy schedules and trigger_rules tables with extension handler columns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-auto-ext-mig-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Seed a pre-CR-002 automation.sqlite3 without the 5 new extension columns.
  const { DatabaseSync } = await import('node:sqlite');
  const legacyDb = new DatabaseSync(join(dir, 'automation.sqlite3'));
  legacyDb.exec(`
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('once', 'interval', 'cron')),
      run_at_ms INTEGER NOT NULL, cron_expr TEXT, interval_seconds INTEGER,
      timezone TEXT NOT NULL, prompt TEXT NOT NULL,
      priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'critical')),
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      last_fired_at_ms INTEGER, fire_count INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      model TEXT, inherit_context INTEGER, inbox_policy TEXT
    );
    CREATE TABLE trigger_rules (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, source TEXT NOT NULL, event_match TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('off', 'observe', 'auto')),
      cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds BETWEEN 0 AND 86400),
      dedupe_window_seconds INTEGER NOT NULL CHECK (dedupe_window_seconds BETWEEN 0 AND 86400),
      priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'critical')),
      respect_quiet_hours INTEGER NOT NULL CHECK (respect_quiet_hours IN (0, 1)),
      instruction TEXT NOT NULL, last_fired_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
      model TEXT, inherit_context INTEGER, inbox_policy TEXT
    );
    INSERT INTO schedules VALUES ('${principal}:legacy_s', '${principal}', 'Legacy Morning', 'interval', 9999999999999, NULL, 3600, 'Asia/Shanghai', 'check status', 'normal', 1, NULL, 0, 1, 1, NULL, NULL, NULL);
    INSERT INTO trigger_rules VALUES ('${principal}:legacy_r', '${principal}', 'custom', 'legacy.*', 'auto', 0, 0, 'normal', 1, 'handle legacy', NULL, 1, 1, NULL, NULL, NULL);
  `);
  legacyDb.close();
  await chmod(join(dir, 'automation.sqlite3'), 0o600);

  const store = new AutomationStore(dir);
  t.after(() => store.close());

  const legacyScheds = store.listSchedules(principal, true);
  assert.equal(legacyScheds.length, 1);
  assert.equal(legacyScheds[0]?.handlerType, undefined, 'legacy default agent handlerType omitted from view');
  assert.equal(legacyScheds[0]?.fallbackPolicy, undefined, 'legacy default none fallbackPolicy omitted from view');
  const legacyRules = store.listRules(principal);
  assert.ok(legacyRules.some(r => r.id === 'legacy_r' && r.handlerType === undefined && r.fallbackPolicy === undefined));
  // Updating the migrated legacy row to extension handler works seamlessly.
  const upgraded = store.upsertRule(principal, {
    id: 'legacy_r', source: 'custom', eventMatch: 'legacy.*', mode: 'auto',
    handlerType: 'extension', extensionId: 'legacy_ext', fallbackPolicy: 'escalate_agent',
  });
  assert.equal(upgraded.handlerType, 'extension');
  assert.equal(upgraded.extensionId, 'legacy_ext');
  assert.equal(upgraded.fallbackPolicy, 'escalate_agent');

  // Extension schedule allows omitted prompt, rejects invalid fallbackPolicy / missing extensionId.
  assert.throws(() => store.upsertSchedule(principal, {
    name: 'bad', kind: 'interval', intervalSeconds: 60, handlerType: 'extension',
  }), /requires a valid extensionId/);

  const sched = store.upsertSchedule(principal, {
    name: 'good-ext-sched', kind: 'interval', intervalSeconds: 120,
    handlerType: 'extension', extensionId: 'poll_ext',
    extensionInput: { limit: 10 }, fallbackPolicy: 'notify_template', allowedTools: ['mcp__email__*'],
  });
  assert.equal(sched.handlerType, 'extension');
  assert.equal(sched.extensionId, 'poll_ext');
  assert.deepEqual(sched.extensionInput, { limit: 10 });
  assert.equal(sched.fallbackPolicy, 'notify_template');
  assert.deepEqual(sched.allowedTools, ['mcp__email__*']);

  const rule = store.upsertRule(principal, {
    id: 'ext-rule', source: 'custom', eventMatch: 'sensor.*', mode: 'auto',
    handlerType: 'extension', extensionId: 'sensor_filter',
    fallbackPolicy: 'escalate_agent', allowedTools: ['mcp__ha__GetLiveContext'],
  });
  assert.equal(rule.handlerType, 'extension');
  assert.equal(rule.extensionId, 'sensor_filter');
  assert.equal(rule.fallbackPolicy, 'escalate_agent');
  assert.deepEqual(rule.allowedTools, ['mcp__ha__GetLiveContext']);

  // Admit event and retrieve via getEvent.
  const admitted = store.admit({ principal, source: 'custom', kind: 'sensor.temp', summary: 'Temp 25C', payload: { c: 25 } });
  const fetched = store.getEvent(principal, admitted.response.eventId);
  assert.equal(fetched?.summary, 'Temp 25C');
  assert.deepEqual(fetched?.payload, { c: 25 });
  assert.equal(store.getEvent('other', admitted.response.eventId), undefined);
});
