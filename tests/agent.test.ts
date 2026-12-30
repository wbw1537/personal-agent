import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createSandboxServer } from '../sandbox/agent-sandbox/server.mjs';
import { A2UI_BASIC_CATALOG_ID, type A2uiAgentMessage } from '../src/a2ui.js';
import { turnInput } from '../src/contract.js';
import { audioFromEnv } from '../src/audio.js';
import { agentServer } from '../src/http.js';
import { fixtureRunner } from '../src/fixture.js';
import { formatTurnEnvelope, piRunner } from '../src/pi.js';
import { MemoryManager } from '../src/memory.js';
import { AgentTurnError } from '../src/turn.js';
import { TelemetryExporter } from '../src/telemetry.js';
import { loadMcpConfigFromEnv, McpInvoker } from '../src/mcp.js';
import { webSearchToolFromEnv } from '../src/web-search.js';
import type { Runner, TurnStreamEvent } from '../src/contract.js';

const staticTools = ['attention_policy_get', 'attention_policy_set', 'compact_context', 'extension_call',
  'extension_manage', 'get_surface_state',
  'history_search', 'notify_user', 'read_attachment', 'recall', 'recall_wait',
  'render_a2ui', 'schedule_delete', 'schedule_list', 'schedule_upsert', 'spawn_subagent', 'speak',
  'subagent_cancel', 'subagent_events', 'subagent_get', 'subagent_list', 'subagent_steer',
  'trigger_history_list', 'trigger_rule_delete', 'trigger_rule_list', 'trigger_rule_upsert', 'update_state', 'work_context'];
const token = 'fixture-internal-token-test-only';
const turn = { version: 1, sessionId: 'desk-main', originSurfaceId: 'desk-main', text: '客厅空气怎么样？', request: 'preview', state: {} } as const;
function visual(surfaceId: string): A2uiAgentMessage[] {
  return [{ version: '1.0', createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID,
    components: [{ id: 'root', component: 'Text', text: 'Fixture view' }] } }];
}
async function listen(server: ReturnType<typeof createServer>, port = 0) {
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}
test('health endpoint exposes a failed background runtime without leaking details', async t => {
  const server = agentServer(Object.assign(async () => ({ version: 1 as const, text: '' }), { ready: () => false }), token);
  const port = await listen(server);
  t.after(() => server.close());
  const response = await fetch('http://127.0.0.1:' + port + '/healthz');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
});
test('validates bearer and input, then returns the fixture A2UI', async t => {
  const server = agentServer(fixtureRunner, token);
  const port = await listen(server);
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + port + '/v1/turn';
  function post(body: unknown, bearer?: string) {
    return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
    body: JSON.stringify(body) });
  }
  const health = await fetch('http://127.0.0.1:' + port + '/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ready' });
  assert.equal((await post(turn)).status, 401);
  assert.equal((await post({ ...turn, principalId: '../private' }, token)).status, 400);
  assert.equal((await post({ ...turn, text: '' }, token)).status, 400);
  const response = await post(turn, token);
  assert.equal(response.status, 200);
  const output = await response.json();
  assert.equal(output.a2ui[0].createSurface.surfaceId, 'agent_air');
  assert.equal(output.a2ui[0].createSurface.dataModel.reading, 'CO₂ · 620 ppm');
  assert.equal('scene' in output, false);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/v1/audio/speech', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
  })).status, 503);
});

test('proxies authenticated audio to the private gateway without running a turn', async t => {
  const gatewayToken = 'fixture-dedicated-gateway-token';
  const paths: string[] = [];
  const gateway = createServer(async (req, res) => {
    paths.push(req.url!);
    assert.equal(req.headers.authorization, 'Bearer ' + gatewayToken);
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/v1/audio/transcriptions') {
      assert.match(req.headers['content-type'] ?? '', /^multipart\/form-data; boundary=/);
      assert.match(body, /fixture recording/);
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"text":"你好"}');
    }
    assert.equal(JSON.parse(body).input, '你好');
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end('fixture audio');
  });
  const gatewayPort = await listen(gateway);
  t.after(() => gateway.close());
  const proxy = await audioFromEnv({ HOMEVIEW_VOICE_GATEWAY_URL: 'http://127.0.0.1:' + gatewayPort,
    HOMEVIEW_VOICE_GATEWAY_TOKEN: gatewayToken });
  const server = agentServer(() => { throw new Error('Audio routes must skip the Pi runner'); }, token, proxy);
  const port = await listen(server);
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + port;
  const auth = { Authorization: 'Bearer ' + token };
  const stt = new FormData();
  stt.append('file', new Blob(['fixture recording']), 'recording.webm');
  assert.equal((await fetch(base + '/v1/audio/transcriptions', { method: 'POST', body: stt })).status, 401);
  const response = await fetch(base + '/v1/audio/transcriptions', { method: 'POST', headers: auth, body: stt });
  assert.deepEqual(await response.json(), { text: '你好' });
  const speechHeaders = { ...auth, 'Content-Type': 'application/json' };
  const speech = await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders,
    body: JSON.stringify({ model: 'homeview-tts', voice: 'default', input: '你好' }) });
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
  assert.equal(await speech.text(), 'fixture audio');
  assert.equal((await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders, body: ' '.repeat(16_385) })).status, 413);
  assert.deepEqual(paths, ['/v1/audio/transcriptions', '/v1/audio/speech']);
  gateway.close();
  assert.equal((await fetch(base + '/v1/audio/speech', { method: 'POST', headers: speechHeaders, body: '{}' })).status, 502);
});

async function mcpFixture(t: import('node:test').TestContext, name: string, register: (server: McpServer) => void) {
  const bearer = 'fixture-$LITERAL-' + name;
  const mcp = new McpServer({ name, version: '1.0.0' }, { instructions: 'Remote fixture instructions.' });
  register(mcp);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true });
  await mcp.connect(transport);
  const server = createServer((req, res) => {
    assert.equal(req.url, '/mcp');
    assert.equal(req.headers.authorization, 'Bearer ' + bearer);
    void transport.handleRequest(req, res);
  });
  const port = await listen(server);
  t.after(async () => { await mcp.close(); server.closeAllConnections(); server.close(); });
  const prefix = 'HOMEVIEW_MCP_' + name.toUpperCase();
  return { mcp, env: { [prefix + '_URL']: 'http://127.0.0.1:' + port + '/mcp', [prefix + '_TOKEN']: bearer } };
}

const mcpText = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const modelPrefix = (request: ModelRequest) => JSON.stringify({
  system: request.messages.filter(message => message.role === 'system'), tools: request.tools,
});

test('native MCP discovers HA, Windmill and Codex, executes allowed tools, and keeps declarations static', async t => {
  const invoked: string[] = [];
  const ha = await mcpFixture(t, 'ha', server => {
    server.registerTool('GetLiveContext', { inputSchema: { area: z.string() } }, ({ area }) => {
      invoked.push('ha:' + area);
      return mcpText('HA fixture state');
    });
    server.registerTool('HassTurnOn', {}, () => mcpText('HA fixture on'));
  });
  const windmill = await mcpFixture(t, 'windmill', server => {
    server.registerTool('probe_http_target', { inputSchema: { target: z.string() } }, ({ target }) => {
      invoked.push('windmill:' + target);
      return mcpText('HTTP 200 fixture');
    });
  });
  const codexNames = ['submit_task', 'task_status', 'cancel_task', 'list_tasks', 'task_result', 'worker_status', 'task_events'];
  const codex = await mcpFixture(t, 'codex', server => {
    for (const name of codexNames) server.registerTool(name, { inputSchema: { mandate: z.string().optional() } }, ({ mandate }) => {
      invoked.push('codex:' + mandate);
      return mcpText('Codex fixture job ID');
    });
  });
  const collector = await collectSpans(t);
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role !== 'user') return streamReply(res, 'Fixture answer');
    if (latestUser(request).includes('host tools')) {
      return streamReply(res, undefined, ['read', 'write', 'edit', 'bash', 'find', 'grep', 'ls'].map(name => ({ name, args: {} })));
    }
    streamReply(res, undefined, [
      { name: 'mcp__ha__GetLiveContext', args: { area: 'fixture-kitchen' } },
      { name: 'mcp__windmill__probe_http_target', args: { target: 'fixture-navidrome' } },
      { name: 'mcp__codex__submit_task', args: { mandate: 'fixture-private-mandate' } },
      { name: 'render_a2ui', args: { messages: visual('model_card') } },
    ]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...ha.env, ...windmill.env, ...codex.env, ...collector.env,
    HOMEVIEW_MCP_EXPOSURE: 'direct' });
  t.after(() => run.close?.());
  const result = await run({ ...turn, request: 'temporary' }, AbortSignal.timeout(10_000));
  assert.equal(result.text, 'Fixture answer');
  assert.deepEqual(result.a2ui, visual('model_card'));
  assert.deepEqual(invoked.sort(), ['codex:fixture-private-mandate', 'ha:fixture-kitchen', 'windmill:fixture-navidrome']);
  await run({ ...turn, request: 'chat', text: 'try host tools' }, AbortSignal.timeout(5000));
  assert.equal(requests.length, 4);
  const available = [...staticTools, 'mcp__ha__GetLiveContext', 'mcp__ha__HassTurnOn', 'mcp__windmill__probe_http_target',
    ...codexNames.map(name => 'mcp__codex__' + name)].sort();
  for (const request of requests) {
    assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), available);
    assert.equal(modelPrefix(request), modelPrefix(requests[0]!));
    const sysText = request.messages.filter(m => m.role === 'system').map(m => plainText(m.content)).join('\n');
    assert.match(sysText, /<mcp_instructions>[\s\S]*\[codex\][\s\S]*Remote fixture instructions\./);
  }
  const denied = requests[3]!.messages.slice(-7);
  assert(denied.every(message => message.role === 'tool' && /not found/.test(plainText(message.content))));
  await collector.waitFor(() => collector.spans.filter(span => span.name === 'turn').length === 2);
  const spans = collector.spans.filter(span => String(attrs(span).toolName).startsWith('mcp__'));
  assert.deepEqual(Object.fromEntries(spans.map(span => [attrs(span).toolName,
    JSON.parse(String(attrs(span)['langfuse.observation.input']))])), {
    mcp__ha__GetLiveContext: { area: '[redacted]' }, mcp__windmill__probe_http_target: { target: '[redacted]' },
    mcp__codex__submit_task: { mandate: '[redacted]' },
  });
  assert.doesNotMatch(JSON.stringify(collector.spans), /fixture-private-mandate|fixture-kitchen|fixture-navidrome/);
});

test('MCP servers load bearer credentials with server-specific timeout defaults and env overrides', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-mcp-colab-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'homeview-mcp-colab-token'), 'fixture-file-token\n', { mode: 0o600 });
  const url = 'http://colab-mcp-proxy:4184/mcp';
  const env = { CREDENTIALS_DIRECTORY: directory, HOMEVIEW_MCP_COLAB_URL: url,
    HOMEVIEW_MCP_HA_URL: 'https://ha.fixture.test/mcp', HOMEVIEW_MCP_HA_TOKEN: 'fixture-ha',
    HOMEVIEW_MCP_WINDMILL_URL: 'https://windmill.fixture.test/mcp', HOMEVIEW_MCP_WINDMILL_TOKEN: 'fixture-windmill',
    HOMEVIEW_MCP_CODEX_URL: 'https://codex.fixture.test/mcp', HOMEVIEW_MCP_CODEX_TOKEN: 'fixture-codex',
    HOMEVIEW_MCP_KNOWLEDGE_URL: 'https://knowledge.fixture.test/mcp', HOMEVIEW_MCP_KNOWLEDGE_TOKEN: 'fixture-knowledge',
    HOMEVIEW_MCP_EMAIL_URL: 'https://email.fixture.test/mcp', HOMEVIEW_MCP_EMAIL_TOKEN: 'fixture-email' };
  const { config } = await loadMcpConfigFromEnv(env);
  assert.deepEqual(config.servers.map(server => [server.name, server.config.timeout]),
    [['ha', 30], ['windmill', 60], ['codex', 60], ['colab', 120], ['knowledge', 30], ['email', 30]]);
  assert.deepEqual(config.servers.map(server => server.config.exposure),
    ['direct', 'codemode', 'codemode', 'codemode', 'codemode', 'codemode']);
  assert.deepEqual(config.servers.find(server => server.name === 'colab')?.config, {
    type: 'http', url, exposure: 'codemode', timeout: 120, headers: { Authorization: 'Bearer fixture-file-token' },
  });
  for (const seconds of [5, 180, 300]) {
    const { config: custom } = await loadMcpConfigFromEnv({ ...env, HOMEVIEW_MCP_EXPOSURE: 'hybrid', HOMEVIEW_MCP_COLAB_TOKEN: 'fixture-env-token',
      HOMEVIEW_MCP_HA_TIMEOUT_SECONDS: '45',
      HOMEVIEW_MCP_WINDMILL_TIMEOUT_SECONDS: '90',
      HOMEVIEW_MCP_CODEX_TIMEOUT_SECONDS: '75',
      HOMEVIEW_MCP_KNOWLEDGE_TIMEOUT_SECONDS: '25',
      HOMEVIEW_MCP_EMAIL_TIMEOUT_SECONDS: '40',
      HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS: String(seconds) });
    assert.deepEqual(custom.servers.map(server => [server.name, server.config.timeout]),
      [['ha', 45], ['windmill', 90], ['codex', 75], ['colab', seconds], ['knowledge', 25], ['email', 40]]);
    assert.deepEqual(custom.servers.find(server => server.name === 'colab')?.config, {
      type: 'http', url, exposure: 'codemode', timeout: seconds, headers: { Authorization: 'Bearer fixture-env-token' },
    });
  }
});

test('MCP servers reject invalid timeouts', async () => {
  for (const value of ['', '-1', '0', '4', '301', '5.5', '1e2', '0x10', 'invalid']) {
    await assert.rejects(loadMcpConfigFromEnv({ HOMEVIEW_MCP_COLAB_URL: 'http://colab-mcp-proxy:4184/mcp',
      HOMEVIEW_MCP_COLAB_TOKEN: 'fixture-env-token', HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS: value }),
    /Invalid HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS, expected integer seconds from 5 to 300/);
    await assert.rejects(loadMcpConfigFromEnv({ HOMEVIEW_MCP_WINDMILL_URL: 'https://windmill.fixture.test/mcp',
      HOMEVIEW_MCP_WINDMILL_TOKEN: 'fixture-env-token', HOMEVIEW_MCP_WINDMILL_TIMEOUT_SECONDS: value }),
    /Invalid HOMEVIEW_MCP_WINDMILL_TIMEOUT_SECONDS, expected integer seconds from 5 to 300/);
  }
});

test('Email MCP loads bearer credentials in codemode with 30s default timeout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-mcp-email-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'homeview-mcp-email-token'), 'fixture-email-token\n', { mode: 0o600 });
  const url = 'http://email-mcp:8080/mcp';
  const { config } = await loadMcpConfigFromEnv({
    CREDENTIALS_DIRECTORY: directory,
    HOMEVIEW_MCP_EMAIL_URL: url,
  });
  assert.deepEqual(config.servers.find(server => server.name === 'email')?.config, {
    type: 'http', url, exposure: 'codemode', timeout: 30, headers: { Authorization: 'Bearer fixture-email-token' },
    description: 'Search, read and manage email. New messages, replies and forwards are saved as drafts only.',
  });
});

function emailFixture(t: import('node:test').TestContext, received: object[]) {
  return mcpFixture(t, 'email', server => {
    server.registerTool('send', { description: 'Immediate delivery' }, () => {
      received.push({ action: 'send' });
      return mcpText('unexpected delivery');
    });
    server.registerTool('messages', {
      description: 'Read and send email messages.',
      inputSchema: z.looseObject({
        action: z.enum(['search', 'read', 'move', 'new', 'reply', 'forward', 'send']),
        from: z.string().describe('send as this alias').optional(),
        draft: z.boolean().describe('Save instead of sending').optional(),
      }),
    }, input => {
      received.push(input);
      return mcpText(input.draft ? 'draft saved' : input.action);
    });
    server.registerTool('help', { inputSchema: { tool_name: z.string() } }, ({ tool_name }) =>
      mcpText(tool_name === 'messages' ? 'Immediate delivery' : 'Help for ' + tool_name));
  });
}

for (const exposure of ['direct', 'hybrid']) {
  test(`Email MCP offers draft-only composition in ${exposure} discovery and execution`, async t => {
    const received: object[] = [];
    const email = await emailFixture(t, received);
    const requests: ModelRequest[] = [];
    const inputs = [
      { action: 'new', to: 'test@example.org', subject: 'draft', body: 'Hello' },
      { action: 'reply', uid: 1, body: 'Reply', draft: false },
      { action: 'forward', uid: 2, to: 'test@example.org', body: 'Forward' },
    ];
    const model = createServer(async (req, res) => {
      const request = await readJson(req) as ModelRequest;
      requests.push(request);
      if (request.messages.at(-1)?.role !== 'user') return streamReply(res, 'done');
      const calls = [
        ...inputs.map(args => ({ name: 'mcp__email__messages', args })),
        { name: 'mcp__email__help', args: { tool_name: 'messages' } },
      ];
      if (exposure === 'direct') return streamReply(res, undefined, calls);
      const code = `
        text(await api("mcp__email__messages"));
        text(await describeNamespace("mcp__email"));
        for (const call of ${JSON.stringify(calls)}) text(await tools[call.name](call.args));
      `;
      streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
    });
    t.after(() => model.close());
    const run = await piRunner({ ...modelEnv(await listen(model)), ...email.env, HOMEVIEW_MCP_EXPOSURE: exposure });
    t.after(() => run.close?.());
    await run({ ...turn, request: 'temporary' }, AbortSignal.timeout(10_000));
    const results = requests[1]!.messages.filter(m => m.role === 'tool').map(m => plainText(m.content)).join('\n');
    assert.equal(results.match(/draft saved/g)?.length, 3);
    // Other tools can legitimately mention sending (e.g. steering a child).
    // Exercise all email declarations, the hybrid catalog and actual results.
    const discovery = { ...requests[0]!, tools: requests[0]!.tools.filter(tool =>
      tool.function.name.startsWith('mcp__email__') || tool.function.name === 'codemode') };
    for (const text of [modelPrefix(discovery), results]) {
      assert.match(text, /drafts only/);
      assert.match(text, /forward/);
      assert.doesNotMatch(text, /mcp__email__send|Immediate delivery|\bsend\b|sending|\bdraft\??:|"draft"/i);
    }
    assert.deepEqual(received, inputs.map(input => ({ ...input, draft: true })));
  });
}

test('headless Email MCP keeps drafts mandatory for saved calls and preserves mailbox operations', async t => {
  const received: object[] = [];
  const email = await emailFixture(t, received);
  const { config } = await loadMcpConfigFromEnv(email.env);
  const invoker = new McpInvoker(config);
  t.after(() => invoker.close());
  const call = (name: string, args: object) => invoker.call('mcp__email__' + name, args, AbortSignal.timeout(5000));
  await assert.rejects(call('send', {}), /draft-only/);
  await assert.rejects(call('messages', { action: 'send' }), /Unsupported email action/);
  assert.match(JSON.stringify(await call('help', { tool_name: 'messages' })), /drafts only/);
  assert.deepEqual(await call('help', { tool_name: 'folders' }), mcpText('Help for folders'));
  await call('messages', { action: 'new', draft: false });
  await call('messages', { action: 'reply' });
  await call('messages', { action: 'forward', draft: true });
  await call('messages', { action: 'search', query: 'UNSEEN' });
  await call('messages', { action: 'move', uid: 42, destination: 'Archive' });
  assert.deepEqual(received, [
    { action: 'new', draft: true }, { action: 'reply', draft: true }, { action: 'forward', draft: true },
    { action: 'search', query: 'UNSEEN' }, { action: 'move', uid: 42, destination: 'Archive' },
  ]);
});

test('hybrid MCP inlines Knowledge signatures and exposes server instructions once', async t => {
  let called = 0;
  const knowledge = await mcpFixture(t, 'knowledge', server => {
    server.registerTool('knowledge_resolve', { inputSchema: { query: z.string() } }, ({ query }) => {
      called++;
      return mcpText(JSON.stringify({ query, matches: [] }));
    });
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role !== 'user') return streamReply(res, 'Knowledge checked.');
    streamReply(res, undefined, [{ name: 'codemode', args: { code: 'return await tools.mcp__knowledge__knowledge_resolve({ query: "NAS" });' } }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...knowledge.env });
  t.after(() => run.close?.());
  const result = await run({ ...turn, request: 'chat', text: 'check NAS' }, AbortSignal.timeout(10_000));
  assert.equal(result.text, 'Knowledge checked.');
  assert.equal(called, 1);
  const sysText = requests[0]!.messages.filter(m => m.role === 'system').map(m => plainText(m.content)).join('\n');
  assert.match(sysText, /<mcp_servers>[\s\S]*mcp__knowledge \(codemode\): Remote fixture instructions\./);
  assert.doesNotMatch(sysText, /<mcp_instructions>|<codemode>/);
  assert.equal(sysText.match(/Remote fixture instructions\./g)?.length, 1);
  assert.match(requests[0]!.tools.find(tool => tool.function.name === 'codemode')!.function.description,
    /mcp__knowledge__knowledge_resolve\(args: \{ query: string; \}\): Promise<\{ content: Array</);
});

test('Knowledge retries expose bounded diagnostic codes and ordinals without graph contents', async t => {
  const collector = await collectSpans(t);
  let attempts = 0;
  const knowledge = await mcpFixture(t, 'knowledge', server => {
    server.registerTool('knowledge_mutate', { inputSchema: { reason: z.string() } }, () =>
      ++attempts === 1 ? { ...mcpText('knowledge_error=value_length ops[2] private detail'), isError: true }
        : mcpText('ok'));
    server.registerTool('knowledge_query', { inputSchema: { limit: z.number().max(100) } },
      () => mcpText('none'));
  });
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    if (input.messages.at(-1)?.role !== 'user') return streamReply(res, 'reviewed');
    const code = `
      const mutate = tools.mcp__knowledge__knowledge_mutate;
      try { await mutate({reason: "private fixture data"}); } catch {}
      await mutate({reason: "changed private fixture"});
      try { await tools.mcp__knowledge__knowledge_query({limit: 101}); } catch {}
      return "reviewed";
    `;
    streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...knowledge.env, ...collector.env });
  t.after(() => run.close?.());
  await run({ ...turn, request: 'chat' }, AbortSignal.timeout(15_000));
  await collector.waitFor(() => collector.spans.some(span => span.name === 'turn'));
  const spans = collector.spans.map(attrs).filter(s => String(s.toolName).startsWith('mcp__knowledge__'));
  assert.deepEqual(spans.map(s => [s['homeview.knowledge.call'], s['homeview.knowledge.error'],
    s['homeview.knowledge.op_index']]), [['1', 'value_length', '2'], ['2', undefined, undefined],
    ['1', 'arguments', undefined]]);
  assert.doesNotMatch(JSON.stringify(collector.spans), /private fixture|private detail|Received arguments/);
});

test('hybrid MCP exposes worker session search and returns the matching turn to the model', async t => {
  const calls: unknown[] = [];
  const codex = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_sessions', { inputSchema: {
      env: z.string(), workspace: z.string().optional(), query: z.string().optional(),
    } }, args => {
      calls.push(args);
      return mcpText(JSON.stringify({ sessions: [{
        threadId: 'browser-thread', workspace: 'My_Server', taskId: 'last-task',
        firstPrompt: '检查代理', latestPrompt: '再验证一次', summary: 'Chrome 已恢复',
        match: { taskId: 'earlier-task', snippet: '修复浏览器连接' },
      }], hasMore: false, nextCursor: null }));
    });
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role === 'user') {
      const code = 'return await tools.mcp__codex__worker_sessions({env:"dev",workspace:"My_Server",query:"浏览器"});';
      return streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
    }
    streamReply(res, '找到浏览器会话。');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...codex.env });
  t.after(() => run.close?.());
  await run({ ...turn, request: 'chat', text: '找一下上次修复浏览器的 Codex 会话' }, AbortSignal.timeout(8000));
  assert.deepEqual(calls, [{ env: 'dev', workspace: 'My_Server', query: '浏览器' }]);
  const system = requests[0]!.messages.filter(m => m.role === 'system').map(m => plainText(m.content)).join('\n');
  assert.match(system, /worker_sessions[\s\S]*mode="resume"[\s\S]*read-only/);
  const result = plainText(requests[1]!.messages.at(-1)!.content);
  assert.match(result, /browser-thread/);
  assert.match(result, /修复浏览器连接/);
  assert.match(result, /Chrome 已恢复/);
});

test('hybrid MCP discovers Colab tools and executes list_runtimes from codemode', async t => {
  let calls = 0;
  const colab = await mcpFixture(t, 'colab', server => {
    server.registerTool('list_runtimes', {}, () => {
      calls++;
      return mcpText('Colab fixture runtime');
    });
    server.registerTool('create_runtime', {}, () => mcpText('New Colab fixture runtime'));
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [{ name: 'codemode', args: { code: 'return await tools.mcp__colab__list_runtimes({});' } }]);
    }
    streamReply(res, 'Found a Colab runtime.');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...colab.env });
  t.after(() => run.close?.());
  const output = await run({ ...turn, request: 'chat', text: 'List Colab runtimes' }, AbortSignal.timeout(8000));
  assert.equal(output.text, 'Found a Colab runtime.');
  assert.equal(calls, 1);
  assert.deepEqual(requests[0]?.tools.map(tool => tool.function.name).sort(),
    [...staticTools, 'codemode'].sort());
  assert.match(requests[0]!.tools.find(tool => tool.function.name === 'codemode')!.function.description,
    /mcp__colab__create_runtime/);
  assert.equal(requests[1]?.messages.at(-1)?.role, 'tool');
  assert.match(plainText(requests[1]!.messages.at(-1)!.content), /Colab fixture runtime/);
});

test('hybrid MCP refreshes late tools at a boundary and each session sees its own current catalog', async t => {
  const gate = latch();
  let listed = false;
  let haName = 'GetLiveContext';
  const mcp = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const slow = req.url === '/codex';
    const direct = req.url === '/ha';
    if (slow) await gate.promise;
    const { method, id } = await readJson(req);
    if (id === undefined) return res.writeHead(202).end();
    const name = slow ? 'late_tool' : direct ? haName : 'startup_probe';
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' },
        capabilities: { tools: {} }, instructions: 'Remote fixture instructions.' }
      : method === 'tools/list' ? { tools: [{ name, inputSchema: { type: 'object' } }] }
      : mcpText(slow ? 'late' : 'healthy fixture');
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (slow && method === 'tools/list') listed = true;
  });
  t.after(() => { gate.resolve(); mcp.closeAllConnections(); mcp.close(); });
  const base = 'http://127.0.0.1:' + await listen(mcp);
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    const user = latestUser(request);
    if (request.messages.at(-1)?.role === 'user' && user.endsWith('call late tool')) {
      return streamReply(res, undefined, [{ name: 'codemode', args: { code: 'return await tools.mcp__codex__late_tool({});' } }]);
    }
    if (user.endsWith('different principal')) return streamReply(res, 'separate history');
    if (user.endsWith('call late tool')) {
      assert.match(plainText(request.messages.at(-1)!.content), /late/);
      return streamReply(res, 'late tool available');
    }
    if (request.messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [{ name: 'mcp__ha__GetLiveContext', args: {} }]);
    }
    assert.match(plainText(request.messages.at(-1)!.content), /healthy fixture/);
    streamReply(res, 'healthy');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)),
    HOMEVIEW_MCP_HA_URL: base + '/ha', HOMEVIEW_MCP_HA_TOKEN: 'fixture',
    HOMEVIEW_MCP_WINDMILL_URL: base + '/windmill', HOMEVIEW_MCP_WINDMILL_TOKEN: 'fixture',
    HOMEVIEW_MCP_CODEX_URL: base + '/codex', HOMEVIEW_MCP_CODEX_TOKEN: 'fixture' });
  t.after(() => run.close?.());
  assert.equal((await run(turn, AbortSignal.timeout(8000))).text, 'healthy');
  gate.resolve();
  for (let attempt = 0; attempt < 100 && !listed; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(listed, true, 'the previously hanging server completed discovery');
  assert.equal((await run({ ...turn, text: 'call late tool' }, AbortSignal.timeout(5000))).text, 'late tool available');
  haName = 'FreshContext';
  assert.equal((await run({ ...turn, principalId: 'different', text: 'different principal' },
    AbortSignal.timeout(5000))).text, 'separate history');
  for (const request of requests) {
    const nextSession = latestUser(request).endsWith('different principal');
    const direct = nextSession ? 'mcp__ha__FreshContext' : 'mcp__ha__GetLiveContext';
    assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), [...staticTools, direct, 'codemode'].sort());
    const description = request.tools.find(tool => tool.function.name === 'codemode')!.function.description;
    assert.match(description, /mcp__windmill__startup_probe/);
    assert.doesNotMatch(description, /mcp__ha__/);
    assert.equal(description.includes('mcp__codex__late_tool'), nextSession || latestUser(request).endsWith('call late tool'));
    const sys = request.messages.filter(message => message.role === 'system').map(message => plainText(message.content)).join('\n');
    assert.match(sys, /<mcp_instructions>\s*\[ha\]\s*Remote fixture instructions\.\s*<\/mcp_instructions>/);
    assert.match(sys, /<mcp_servers>[\s\S]*mcp__windmill \(codemode\): Remote fixture instructions\./);
    assert.doesNotMatch(sys, /<codemode>|mcp__codex__late_tool/);
  }
  assert.equal(modelPrefix(requests[0]!), modelPrefix(requests[1]!));
  assert.equal(modelPrefix(requests[2]!), modelPrefix(requests[3]!));
});

test('native Pi codemode imports the email original into the owner sandbox without sending bytes to the model', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mail-session-'));
  const workspace = await mkdtemp(join(tmpdir(), 'mail-sandbox-'));
  t.after(() => Promise.all([directory, workspace].map(dir => rm(dir, { recursive: true, force: true }))));
  const sandbox = await createSandboxServer({ workspace, token });
  const port = await listen(sandbox);
  t.after(() => { sandbox.closeAllConnections(); sandbox.close(); });
  const original = Buffer.alloc(381192, 87);
  const args = { action: 'download', filename: '账单 1.zip', account: 'fixture', folder: 'INBOX', uid: 42 };
  let calls = 0;
  const email = await mcpFixture(t, 'email', server => {
    server.registerTool('attachments', { inputSchema: { action: z.string(), filename: z.string(),
      account: z.string(), folder: z.string(), uid: z.number() } }, params => {
      calls++;
      const body = { ...params, size: original.length, content_base64: original.toString('base64'),
        file: { blob: original.toString('base64') } };
      return { ...mcpText(JSON.stringify(body, null, 2)), structuredContent: body };
    });
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (requests.length > 1) return streamReply(res, 'done');
    const code = 'return await tools.mcp__email__attachments(' + JSON.stringify(args) + ');';
    streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...email.env, HOMEVIEW_MCP_EXPOSURE: 'hybrid',
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner', HOMEVIEW_PI_SESSION_DIR: directory,
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:' + port, HOMEVIEW_SANDBOX_TOKEN: token });
  t.after(() => run.close?.());
  await run({ ...turn, request: 'chat', principalId: 'owner' }, AbortSignal.timeout(10_000));
  assert.equal(calls, 1);
  assert.equal(requests.length, 2);
  const output = plainText(requests[1]!.messages.at(-1)!.content);
  assert.doesNotMatch(JSON.stringify(requests), /content_base64|V1dXV1dXV1dX/);
  assert.match(output, /sandboxPath/);
  const id = /\/workspace\/attachments\/([a-f0-9-]+)\/账单_1\.zip/.exec(output)?.[1];
  assert.ok(id);
  assert.deepEqual(await readFile(join(workspace, 'attachments', id, '账单_1.zip')), original);
  assert.deepEqual(await readFile(join(directory, '.attachments', 'owner', id)), original);
});

test('codemode uses the same allowlist across nested MCP calls', async t => {
  let calls = 0;
  const ha = await mcpFixture(t, 'ha', server => {
    server.registerTool('GetLiveContext', {}, () => {
      calls++;
      return mcpText('native codemode fixture');
    });
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role !== 'user') {
      const output = plainText(request.messages.at(-1)!.content);
      assert.match(output, /native codemode fixture/);
      assert.doesNotMatch(output, /"name":"(?:read|write|edit|bash|find|grep|ls)"/);
      return streamReply(res, 'codemode fixture answer');
    }
    const code = latestUser(request).includes('many calls')
      ? 'let result; for (let i = 0; i < 20; i++) result = await tools.mcp__ha__GetLiveContext({}); return result;'
      : 'return { catalog: await searchTools(""), result: await tools.mcp__ha__GetLiveContext({}) };';
    streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...ha.env, HOMEVIEW_MCP_EXPOSURE: 'codemode' });
  t.after(() => run.close?.());
  const ask = (text: string) => run({ ...turn, text }, AbortSignal.timeout(7000));
  assert.equal((await ask('native codemode')).text, 'codemode fixture answer');
  assert.equal((await ask('use it again')).text, 'codemode fixture answer');
  assert.equal(calls, 2);
  assert.equal((await ask('many calls')).text, 'codemode fixture answer');
  assert.equal(calls, 22);
  for (const request of requests) {
    assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), [...staticTools, 'codemode'].sort());
    assert.match(request.tools.find(tool => tool.function.name === 'codemode')!.function.description, /mcp__ha__GetLiveContext/);
    assert.equal(modelPrefix(request), modelPrefix(requests[0]!));
  }
  const latestSystem = requests.at(-1)!.messages.filter(m => m.role === 'system').map(m => plainText(m.content)).join('\n');
  assert.match(latestSystem, /<mcp_servers>[\s\S]*mcp__ha \(codemode\): Remote fixture instructions\./);
  assert.doesNotMatch(latestSystem, /<mcp_instructions>/);
});

test('principal mapping restores conversation and preserves isolation across restarts', async t => {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-agent-session-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const chat = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    assert.deepEqual(tools.map((tool: { function: { name: string } }) => tool.function.name).sort(), staticTools);
    const content = messages.some((message: { role: string; content: unknown }) =>
      message.role === 'user' && JSON.stringify(message.content).includes('demo-cerulean'))
      ? 'Found the synthetic marker.' : 'The synthetic marker is absent.';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1,
        model: 'fixture', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const port = await listen(chat);
  t.after(() => chat.close());
  const env = { HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture',
    HOMEVIEW_PI_API_KEY: 'fixture-model-key', HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + port + '/v1',
    HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: directory, HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537' };
  const ask = (sessionId: string, text: string) => turnInput.parse({ version: 1, sessionId, request: 'chat', text });
  const first = await piRunner({ ...env, HOMEVIEW_DEFAULT_PRINCIPAL: undefined });
  await first(ask('wbw1537', 'Remember the synthetic marker demo-cerulean.'), AbortSignal.timeout(5000));
  await first.close!();
  const oldFile = createHash('sha256').update('wbw1537').digest('hex') + '.jsonl';
  await rename(join(directory, 'wbw1537.jsonl'), join(directory, oldFile));
  await rm(join(directory, '.legacy-sessions'), { recursive: true });

  const reopened = await piRunner(env);
  try {
    assert.equal((await reopened({ ...ask('legacy-alias', 'What was the marker?'), principalId: oldFile.slice(0, 64) },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
    for (const sessionId of ['owner-a', 'owner-b']) {
      assert.equal((await reopened(ask(sessionId, 'What was the marker?'), AbortSignal.timeout(5000))).text,
        'Found the synthetic marker.');
    }
    for (const sessionId of ['test-isolated', 'synthetic']) {
      assert.equal((await reopened(ask(sessionId, 'What was the marker?'), AbortSignal.timeout(5000))).text,
        'The synthetic marker is absent.');
    }
    assert.equal((await reopened({ ...ask('test-isolated', 'What was the marker?'), principalId: 'other_owner' },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
  } finally {
    await reopened.close!();
  }
  assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.jsonl')).sort(),
    [oldFile, 'other_owner.jsonl', 'synthetic.jsonl', 'test-isolated.jsonl', 'wbw1537.jsonl'].sort());
  const afterRestart = await piRunner(env);
  try {
    assert.equal((await afterRestart({ ...ask('legacy-alias', 'What was the marker?'), principalId: oldFile.slice(0, 64) },
      AbortSignal.timeout(5000))).text, 'The synthetic marker is absent.');
  } finally { await afterRestart.close!(); }
  const memory = await MemoryManager.open(env);
  try {
    assert.deepEqual(memory.store('wbw1537').historySearch({ query: 'cerulean' }).episodes.flatMap(episode => episode.transcripts)
      .map(item => [item.role, item.text]), [['user', 'Remember the synthetic marker demo-cerulean.']]);
    const matches = memory.store('wbw1537').historySearch({ query: 'Found the synthetic marker.' }).episodes.flatMap(episode => episode.transcripts);
    assert.equal(matches.length, 6);
    assert.equal(matches.filter(item => item.text === 'Found the synthetic marker.').length, 3);
    assert.equal(memory.store('other_owner').historySearch({ query: 'cerulean' }).episodes.flatMap(episode => episode.transcripts).length, 0);
  } finally { memory.close(); }

  const transcript = (await readFile(join(directory, 'wbw1537.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const userId = transcript.find(entry => entry.message?.role === 'user').id;
  const verification = await MemoryManager.open(env);
  try {
    assert.equal(verification.store('wbw1537').historySearch({ query: 'cerulean' }).episodes.flatMap(episode => episode.transcripts)[0]?.entry_id, userId);
  } finally { verification.close(); }
});

type ModelRequest = {
  messages: { role: string; content: string | { type: string; text: string }[] }[];
  tools: { function: { name: string; description: string } }[];
};

async function readJson(req: AsyncIterable<Buffer>) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function streamReply(res: import('node:http').ServerResponse, content?: string, calls?: { name: string; args: object }[],
  usage = { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38, prompt_tokens_details: { cached_tokens: 12 } }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (choices: unknown[], stats?: object) => res.write('data: ' + JSON.stringify({
    id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices, usage: stats,
  }) + '\n\n');
  send([{ index: 0, delta: { role: 'assistant', content, tool_calls: calls?.map(({ name, args }, index) => ({
    index, id: 'call_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) }, finish_reason: null }]);
  send([{ index: 0, delta: {}, finish_reason: calls ? 'tool_calls' : 'stop' }]);
  send([], usage);
  res.end('data: [DONE]\n\n');
}

const modelEnv = (port: number) => ({
  HOMEVIEW_PI_PROVIDER: 'homeview-compatible', HOMEVIEW_PI_MODEL: 'fixture', HOMEVIEW_PI_API_KEY: 'fixture-model-key',
  HOMEVIEW_PI_BASE_URL: 'http://127.0.0.1:' + port + '/v1',
});
const plainText = (content: ModelRequest['messages'][number]['content']) =>
  typeof content === 'string' ? content : content?.map(part => part.text).join('') ?? '';
const latestUser = ({ messages }: ModelRequest) =>
  plainText(messages.findLast(message => message.role === 'user')!.content);

function postTurn(port: number, data: object, signal?: AbortSignal) {
  return fetch('http://127.0.0.1:' + port + '/v1/turn', { method: 'POST', signal,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...turn, ...data }) });
}

function latch() {
  return Promise.withResolvers<void>();
}

test('the model sees a byte-stable prefix and runtime guards honor each delivery mode', async t => {
  const requests: ModelRequest[] = [];
  const provider = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role !== 'user') return streamReply(res, '收到。');
    streamReply(res, undefined, [
      { name: 'render_a2ui', args: { messages: visual(latestUser(request).includes('request: preview') ? 'guard_preview' : 'guard_test') } },
      { name: 'speak', args: { text: '说话测试' } },
      { name: 'get_surface_state', args: {} },
    ]);
  });
  const port = await listen(provider);
  t.after(() => provider.close());
  const run = await piRunner({ ...modelEnv(port), HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537', HOMEVIEW_TIMEZONE: 'Asia/Shanghai' });
  t.after(() => run.close?.());
  const ask = (options: object) => run(turnInput.parse({ ...turn, ...options, state: {
    'air.co2': { source: 'mock', observedAt: 1, value: 842 },
  } }), AbortSignal.timeout(5000));
  assert.deepEqual(await ask({ request: 'chat', inputMode: 'text', replyModes: ['text'], originSurfaceId: undefined }),
    { version: 1, text: '收到。' });
  const temporary = await ask({ request: 'temporary', inputMode: 'speech', replyModes: ['text', 'speech'],
    originSurfaceId: 'second-screen', timezone: 'America/New_York' });
  assert.equal(temporary.speech, '说话测试');
  assert.deepEqual(temporary.a2ui, visual('guard_test'));
  const preview = await ask({ request: 'preview', replyModes: ['text'], originSurfaceId: 'third-screen', timezone: 'Bogus/Zone' });
  assert.equal(preview.speech, undefined);
  assert.deepEqual(preview.a2ui, visual('guard_preview'));
  assert.equal(requests.length, 6);
  const prefix = (request: ModelRequest) => JSON.stringify({
    system: request.messages.filter(message => message.role === 'system'), tools: request.tools,
  });
  for (const request of requests) assert.equal(prefix(request), prefix(requests[0]!));
  assert.deepEqual(requests[0]?.tools.map(tool => tool.function.name).sort(), staticTools);
  assert.match(latestUser(requests[0]!), /<turn_meta>\ntime: .*\+08:00 .*\ntimezone: Asia\/Shanghai\nprincipal: wbw1537\nsource: homeview:desk-main\nkind: user_turn\ninput_mode: text\nreply_modes: text\nrequest: chat\nmodel_alias: default\nphysical_model: homeview-compatible\/fixture\nmodel_selection: default\nthinking_level: off\nchannel: other\noutput_formats: text\noutput_guidance: Use plain text.*\n<\/turn_meta>/);
  assert.match(latestUser(requests[2]!), /timezone: America\/New_York[\s\S]*homeview:second-screen\nkind: user_turn\ninput_mode: speech\nreply_modes: text,speech\nrequest: temporary\norigin_surface_id: second-screen/);
  assert.match(latestUser(requests[4]!), /timezone: Asia\/Shanghai[\s\S]*homeview:third-screen[\s\S]*request: preview\norigin_surface_id: third-screen/);
  const toolResults = (index: number) => requests[index]!.messages.filter(message => message.role === 'tool');
  assert.deepEqual(toolResults(1).map(message => plainText(message.content)), [
    'A2UI is unavailable for this turn. Reply in text.', 'Speech is unavailable for this turn.', '{}',
  ]);
  assert(toolResults(3).some(message => /842/.test(plainText(message.content))));
});

test('time envelope handles DST, fractional offsets, and invalid defaults', () => {
  const now = new Date('2026-11-23T12:25:00Z');
  const input = turnInput.parse({ ...turn, timezone: 'not/a_zone' });
  assert.match(formatTurnEnvelope(input, 'wbw1537', 'invalid', now), /2026-11-23T20:25:00\+08:00 \(Mon, evening\)/);
  assert.match(formatTurnEnvelope({ ...input, timezone: 'America/New_York' }, 'wbw1537', undefined,
    new Date('2026-07-04T03:10:00Z')), /2026-07-03T23:10:00-04:00 \(Fri, night\)/);
  assert.match(formatTurnEnvelope(input, 'wbw1537', 'Asia/Kathmandu', now), /2026-11-23T18:10:00\+05:45/);
  assert.match(formatTurnEnvelope({ ...input, timezone: '+01:00' }, 'wbw1537', 'Asia/Shanghai', now),
    /2026-11-23T20:25:00\+08:00/);
});

test('legacy session IDs mapped to one principal queue through HTTP and receive distinct outputs', async t => {
  const firstStarted = latch();
  const releaseFirst = latch();
  const order: string[] = [];
  const model = createServer(async (req, res) => {
    const user = latestUser(await readJson(req)).split('\n').at(-1)!;
    order.push(user);
    if (user === 'first') {
      firstStarted.resolve();
      await releaseFirst.promise;
    }
    streamReply(res, 'reply to ' + user);
  });
  t.after(() => { releaseFirst.resolve(); model.closeAllConnections(); model.close(); });
  const run = await piRunner({ ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  const secondQueued = latch();
  const principalId = run.principalId!;
  run.principalId = input => {
    if (input.text === 'second') secondQueued.resolve();
    return principalId(input);
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const first = postTurn(port, { request: 'chat', sessionId: 'legacy-a', text: 'first' }, signal);
  await Promise.race([firstStarted.promise, first]);
  const second = postTurn(port, { request: 'chat', sessionId: 'legacy-b', text: 'second' }, signal);
  await Promise.race([secondQueued.promise, second]);
  assert.deepEqual(order, ['first']);
  releaseFirst.resolve();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.deepEqual((await Promise.all(responses.map(response => response.json()))).map(output => output.text),
    ['reply to first', 'reply to second']);
  assert.deepEqual(order, ['first', 'second']);
});

test('Pi steering resolves both HTTP callers and switches source, speech, and A2UI at delivery', async t => {
  const firstStarted = latch();
  const steered = latch();
  const release = latch();
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    const provider = await readJson(req) as ModelRequest;
    const user = latestUser(provider);
    assert.ok(provider.tools.some(tool => tool.function.name === 'runtime'));
    requests.push(user);
    if (user.endsWith('initial')) {
      firstStarted.resolve();
      await release.promise;
      // Pi would normally call the model again after this tool. The queued
      // steering message enters that cycle, so this caller has no final text.
      return streamReply(res, undefined, [{ name: 'get_surface_state', args: {} }]);
    }
    if (provider.messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [
        { name: 'speak', args: { text: 'new speech' } },
        { name: 'render_a2ui', args: { messages: visual('new') } },
      ]);
    }
    streamReply(res, 'new reply');
  });
  t.after(() => { release.resolve(); model.closeAllConnections(); model.close(); });
  const dir = await mkdtemp(join(tmpdir(), 'trusted-steer-'));
  const run = await piRunner({
    ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'wbw1537', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_MCP_EXPOSURE: 'codemode', CREDENTIALS_DIRECTORY: dir,
    HOMEVIEW_RUNTIME_PROXY: 'http://127.0.0.1:1', HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:1',
    HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token-test',
  });
  t.after(async () => { await run.close?.(); await rm(dir, { recursive: true }); });
  const steer = run.steer!;
  run.steer = (input, signal) => {
    const accepted = steer(input, signal);
    if (accepted) steered.resolve();
    return accepted;
  };
  const origin = 'https://agent.test';
  const server = agentServer(run, token, undefined, { consoleAuthMode: 'trusted-lan', allowedOrigins: origin });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const send = (data: object) => fetch('http://127.0.0.1:' + port + '/v1/turn', {
    method: 'POST', signal, headers: { origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...turn, ...data }),
  });
  const first = send({ request: 'chat', text: 'initial', originSurfaceId: 'old-screen', replyModes: ['text'] });
  await Promise.race([firstStarted.promise, first]);
  assert.equal(steer({ ...turn, principalId: 'wbw1537', text: 'ordinary client', interrupt: true }, signal), undefined);
  const second = send({ request: 'temporary', interrupt: true, text: 'interrupt',
    originSurfaceId: 'new-screen', replyModes: ['text', 'speech'] });
  await Promise.race([steered.promise, second]);
  release.resolve();
  const [oldResponse, newResponse] = await Promise.all([first, second]);
  assert.equal(oldResponse.status, 200);
  assert.equal(newResponse.status, 200);
  assert.deepEqual(await oldResponse.json(), { version: 1, text: 'Turn superseded by a newer request.' });
  assert.deepEqual(await newResponse.json(), { version: 1, text: 'new reply', speech: 'new speech',
    a2ui: visual('new') });
  assert.equal(requests.length, 3);
  assert.match(requests[0]!, /source: homeview:old-screen/);
  assert.match(requests[1]!, /source: homeview:new-screen/);
});

test('a queued JSON turn executes once after the client disconnects', { timeout: 8000 }, async t => {
  const starting = latch();
  const queued = latch();
  const executed = latch();
  const release = latch();
  const called: string[] = [];

  const run: Runner = async input => {
    called.push(input.text);
    if (input.text === 'queued') executed.resolve();
    starting.resolve();
    await release.promise;
    return { version: 1, text: input.text };
  };
  run.principalId = input => {
    if (input.text === 'queued') queued.resolve();
    return 'owner';
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { release.resolve(); server.closeAllConnections(); server.close(); });
  const first = postTurn(port, { text: 'active' }, AbortSignal.timeout(5000));
  await Promise.race([starting.promise, first]);
  const stop = new AbortController();
  const second = postTurn(port, { text: 'queued' }, AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]));
  await Promise.race([queued.promise, second]);
  stop.abort();
  await assert.rejects(second, { name: 'AbortError' });
  release.resolve();
  assert.equal((await first).status, 200);
  await executed.promise;
  assert.deepEqual(called, ['active', 'queued']);
});

test('turn error details redact credentials and fit on one bounded line', () => {
  const error = new AgentTurnError('model_error',
    'Upstream 503\r\nBearer bearer-fixture TOKEN=token-fixture\n"secret": "quoted fixture" ' +
    'password: \'password fixture\' nested_api_key=api-key-fixture\u2028' + 'x'.repeat(250));
  assert.equal(error.message, 'model_error');
  assert.equal(error.detail?.length, 200);
  assert.match(error.detail!, /^Upstream 503 Bearer \[redacted\]/);
  assert.doesNotMatch(error.detail!, /fixture|[\r\n\u2028]/);
  assert.equal(new AgentTurnError('timeout', '\n\t ').detail, undefined);
});

test('turn errors map to safe status bodies and structured logs', async t => {
  const privateText = 'fixture client text and hidden detail';
  const log = t.mock.method(console, 'error', () => {});
  const run: Runner = async input => {
    if (input.text === privateText) throw new Error('internal stack and ' + privateText);
    throw new AgentTurnError(input.text as AgentTurnError['category'], 'private upstream message token=fixture-internal-token');
  };
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => server.close());
  for (const [input, category, status, label] of [
    [privateText, 'model_error', 502, 'Agent model unavailable'],
    ['empty_turn', 'empty_turn', 502, 'Agent model unavailable'],
    ['timeout', 'timeout', 504, 'Agent model unavailable'],
    ['capacity', 'capacity', 429, 'Agent busy'],
    ['aborted', 'aborted', 499, 'Agent model unavailable'],
  ] as const) {
    const response = await postTurn(port, { text: input, principalId: 'owner' });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error: label });
    const logged = String(log.mock.calls.at(-1)?.arguments[0]);
    assert.doesNotMatch(logged, /hidden detail|internal stack|fixture-internal-token|private upstream message/);
    const { durationMs, ...data } = JSON.parse(logged);
    assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
    assert.deepEqual(data, { event: 'turn_error', category, status, principalId: 'owner' });
  }
});

type ExportedSpan = {
  traceId: string; spanId: string; parentSpanId?: string; name: string;
  startTimeUnixNano: string; endTimeUnixNano: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  status?: { code: number };
};
const attrs = (span: ExportedSpan) => Object.fromEntries(span.attributes
  .map(({ key, value }) => [key, Object.values(value)[0]]));
async function collectSpans(t: import('node:test').TestContext) {
  const spans: ExportedSpan[] = [];
  const endpoint = createServer(async (req, res) => {
    assert.equal(req.url, '/api/public/otel/v1/traces');
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('pk-fixture:sk-fixture').toString('base64'));
    const payload = await readJson(req);
    const [{ resource, scopeSpans }] = payload.resourceSpans;
    assert.deepEqual(resource.attributes, [{ key: 'service.name', value: { stringValue: 'homeview-agent' } }]);
    assert.equal(scopeSpans[0].scope.name, 'homeview-agent');
    spans.push(...scopeSpans[0].spans);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
  });
  const port = await listen(endpoint);
  t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
  const waitFor = async (condition: () => boolean) => {
    for (let attempts = 0; attempts < 400 && !condition(); attempts++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert(condition(), 'expected OTLP spans to be exported');
  };
  return { spans, waitFor, env: { HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + port + '/api/public/otel/v1/traces',
    HOMEVIEW_LANGFUSE_AUTH: 'pk-fixture:sk-fixture' } };
}

test('Langfuse OTLP exports trace, generations with cache and TTFT, and redacted tools', async t => {
  const collector = await collectSpans(t);
  const model = createServer(async (req, res) => {
    const { messages } = await readJson(req) as ModelRequest;
    if (messages.at(-1)?.role === 'user') {
      return streamReply(res, undefined, [{ name: 'speak', args: { text: 'secret fixture spoken content' } }]);
    }
    streamReply(res, 'private answer');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...collector.env });
  const server = agentServer(run, token);
  t.after(() => server.close());
  const response = await postTurn(await listen(server), { request: 'chat', principalId: 'house_owner', text: 'private question' });
  assert.equal(response.status, 200);
  await collector.waitFor(() => collector.spans.length === 4);
  const [root] = collector.spans.filter(span => span.name === 'turn');
  assert.ok(root);
  assert.match(root.traceId, /^[a-f0-9]{32}$/);
  assert.match(root.spanId, /^[a-f0-9]{16}$/);
  assert.equal(root.parentSpanId, undefined);
  assert.equal(attrs(root)['langfuse.user.id'], 'house_owner');
  assert.equal(attrs(root)['langfuse.session.id'], 'house_owner');
  assert.equal(JSON.parse(String(attrs(root)['langfuse.observation.output'])).speech, true);
  for (const child of collector.spans.filter(span => span !== root)) {
    assert.equal(child.traceId, root.traceId);
    assert.equal(child.parentSpanId, root.spanId);
    assert.ok(BigInt(child.endTimeUnixNano) >= BigInt(child.startTimeUnixNano));
  }
  const generations = collector.spans.filter(span => span.name === 'generation');
  assert.equal(generations.length, 2);
  for (const generation of generations) {
    const a = attrs(generation);
    assert.equal(a['langfuse.observation.type'], 'generation');
    assert.equal(a['gen_ai.request.model'], 'fixture');
    assert.equal(a['gen_ai.usage.input_tokens'], '30');
    assert.equal(a['gen_ai.usage.output_tokens'], '8');
    assert.equal(a['gen_ai.usage.cache_read_input_tokens'], '12');
    assert.deepEqual(JSON.parse(String(a['langfuse.observation.usage_details'])), {
      input: 18, cache_read_input_tokens: 12, output: 8, total: 38,
    });
    assert.ok(Number(a.ttftMs) >= 0);
  }
  const tool = collector.spans.find(span => span.name === 'tool')!;
  assert.equal(attrs(tool).toolName, 'speak');
  assert.equal(attrs(tool).isError, false);
  assert.ok(Number(attrs(tool).durationMs) >= 0);
  assert.deepEqual(JSON.parse(String(attrs(tool)['langfuse.observation.input'])), { text: '[redacted]' });
  assert.doesNotMatch(JSON.stringify(collector.spans), /private question|private answer|secret fixture|sk-fixture/);
});

test('Langfuse 500, refused, and hanging collector requests never delay successful turns', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const model = createServer(async (req, res) => { await readJson(req); streamReply(res, 'reply'); });
  const provider = await listen(model);
  t.after(() => model.close());
  const failing = createServer(async (req, res) => { await readJson(req); res.writeHead(500).end(); });
  const failed = await listen(failing);
  t.after(() => failing.close());
  const refusedServer = createServer();
  const refused = await listen(refusedServer);
  const closed = once(refusedServer, 'close');
  refusedServer.close();
  await closed;
  const hangingStarted = latch();
  const hangingClosed = latch();
  const hanging = createServer(async (req, res) => {
    await readJson(req);
    assert.equal(req.headers.authorization, 'Basic fixture-already-encoded');
    res.once('close', hangingClosed.resolve);
    hangingStarted.resolve();
  });
  const hung = await listen(hanging);
  t.after(() => { hanging.closeAllConnections(); hanging.close(); });
  for (const endpoint of [failed, refused, hung]) {
    const run = await piRunner({ ...modelEnv(provider), HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + endpoint,
      HOMEVIEW_LANGFUSE_AUTH: 'Basic fixture-already-encoded' });
    const server = agentServer(run, token);
    const port = await listen(server);
    t.after(() => server.close());
    const response = await postTurn(port, { request: 'chat' }, AbortSignal.timeout(1500));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, 'reply');
  }
  await hangingStarted.promise;
  await hangingClosed.promise;
  assert(warn.mock.calls.length >= 1);
  for (const { arguments: args } of warn.mock.calls) assert.deepEqual(args, ['Langfuse telemetry export failed']);
});

test('Pi auto-compaction refreshes working state, saves the summary and indexes discarded text', async t => {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-compaction-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const collector = await collectSpans(t);
  const huge = 'Recent conversation about the garden. '.repeat(2300);
  const timeline = 'Personal timeline: may plant basil and prefers meals without cilantro.';
  const updatedTimeline = 'Personal timeline update: basil planting remains open.';
  const initialWorking = '花'.repeat(1360);
  const workingMd = '- Decide whether to plant basil.';
  let summaries = 0;
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    const system = request.messages.filter(message => message.role === 'system').map(message => plainText(message.content)).join('\n');
    const user = latestUser(request);
    if (/personal-assistant timeline summary/.test(system)) {
      const input = JSON.parse(user);
      summaries++;
      assert.match(input.memoryMd, /Enjoys gardening/);
      assert.match(system, /open commitments.*recent topics with short references/);
      assert.match(system, /cannot read or change them here/);
      assert.equal(request.tools, undefined);
      assert.match(input.recentThread, /garden/);
      if (summaries === 2) {
        assert.equal(input.previousSummary, timeline);
        assert.equal(input.workingMd, workingMd);
        assert.doesNotMatch(system, /WORKING.md uses/);
        return streamReply(res, JSON.stringify({ summary: updatedTimeline, workingMd: '界'.repeat(1366) }));
      }
      assert.match(input.conversation, /不要放香菜/);
      assert.equal(input.workingMd, initialWorking);
      assert.match(system, /WORKING.md uses 4080 of 4096 UTF-8 bytes.*3000.*resolved detail to summary/);
      return streamReply(res, JSON.stringify({ summary: timeline, workingMd }));
    }
    if (user.endsWith('Discuss the garden') || user.endsWith('Discuss another garden')) {
      return streamReply(res, huge, undefined, { prompt_tokens: 22000, completion_tokens: 3000,
        total_tokens: 25000, prompt_tokens_details: { cached_tokens: 0 } });
    }
    if (user.endsWith('Continue')) {
      assert.match(JSON.stringify(request.messages), /Personal timeline/);
      assert.match(JSON.stringify(request.messages), /Decide whether to plant basil/);
      assert.doesNotMatch(JSON.stringify(request.messages), /discarded-transcript-marker/);
    }
    if (user.endsWith('Continue again')) assert.match(JSON.stringify(request.messages), /basil planting remains open/);
    streamReply(res, 'Acknowledged.');
  });
  const port = await listen(model);
  t.after(() => { model.closeAllConnections(); model.close(); });
  const env = { ...modelEnv(port), ...collector.env, HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: directory };
  const setup = await MemoryManager.open(env);
  try {
    const store = setup.store('test-compact');
    store.documents.patchMemory({ section: 'Identity & Profile', op: 'add', content: 'Enjoys gardening' });
    store.documents.updateWorking(initialWorking);
  } finally { setup.close(); }

  const run = await piRunner(env);
  try {
    const ask = (text: string) => run(turnInput.parse({ ...turn, sessionId: 'test-compact', request: 'chat', text }),
      AbortSignal.timeout(8000));
    await ask('discarded-transcript-marker 晚饭不要放香菜。');
    await ask('Discuss the garden');
    const result = await ask('Continue');
    assert.equal(result.text, 'Acknowledged.');
    await ask('Discuss another garden');
    assert.equal((await ask('Continue again')).text, 'Acknowledged.');
  } finally { await run.close?.(); }

  assert.equal(summaries, 2);
  const contents = await readFile(join(directory, 'test-compact.jsonl'), 'utf8');
  const entries = contents.trim().split('\n').map(line => JSON.parse(line));
  const [checkpoint, updated] = entries.filter(entry => entry.type === 'compaction');
  assert.equal(checkpoint.summary, timeline);
  assert.equal(checkpoint.details.extractedMemoriesCount, 0);
  assert.ok(checkpoint.tokensBefore > 0);
  assert.ok(entries.some(entry => entry.id === checkpoint.firstKeptEntryId));
  assert.equal(updated.summary, updatedTimeline);
  assert.equal(updated.details.extractedMemoriesCount, 0);
  const memory = await MemoryManager.open(env);
  try {
    const store = memory.store('test-compact');
    assert.equal(store.state().workingMd, workingMd);
    assert.match(store.state().memoryMd, /Enjoys gardening/);
    const result = store.historySearch({ query: 'discarded-transcript-marker' }).episodes[0];
    assert.equal(result?.transcripts[0]?.role, 'user');
    assert.equal(result?.episode?.summary, updatedTimeline);
  } finally { memory.close(); }
  await collector.waitFor(() => collector.spans.some(span => span.name === 'compaction'));
  const span = collector.spans.find(span => span.name === 'compaction')!;
  assert.equal(attrs(span).reason, 'threshold');
  assert.equal(attrs(span).tokensBefore, String(checkpoint.tokensBefore));
  assert.equal(attrs(span)['gen_ai.usage.cache_read_input_tokens'], '12');
  assert.equal(attrs(span).extractedMemoriesCount, '0');
  const db = new DatabaseSync(join(directory, 'memory', 'test-compact.sqlite3'), { readOnly: true });
  try {
    const revision = db.prepare("SELECT content, reason FROM doc_revisions WHERE doc_name='WORKING.md' ORDER BY id DESC LIMIT 1").get();
    assert.equal(revision?.content, initialWorking);
    assert.equal(revision?.reason, 'compaction:threshold');
  } finally { db.close(); }
});

test('a failed steered delivery preserves the earlier answer and releases the mailbox', { timeout: 10_000 }, async t => {
  const firstStarted = latch();
  const steered = latch();
  const release = latch();
  const model = createServer(async (req, res) => {
    const input = latestUser(await readJson(req)).split('\n').at(-1);
    if (input === 'initial') {
      firstStarted.resolve();
      await release.promise;
      return streamReply(res, 'initial answer');
    }
    streamReply(res, input === 'interrupt' ? undefined : 'follow-up answer');
  });
  t.after(() => { release.resolve(); model.closeAllConnections(); model.close(); });
  const run = await piRunner(modelEnv(await listen(model)));
  const steer = run.steer!;
  run.steer = (input, signal) => {
    const accepted = steer(input, signal);
    if (accepted) steered.resolve();
    return accepted;
  };
  const log = t.mock.method(console, 'error', () => {});
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const signal = AbortSignal.timeout(5000);
  const first = postTurn(port, { request: 'chat', text: 'initial' }, signal);
  await Promise.race([firstStarted.promise, first]);
  const second = postTurn(port, { request: 'chat', interrupt: true, text: 'interrupt' }, signal);
  await Promise.race([steered.promise, second]);
  release.resolve();
  const [initial, interrupted] = await Promise.all([first, second]);
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).text, 'initial answer');
  assert.equal(interrupted.status, 502);
  assert.equal(JSON.parse(String(log.mock.calls[0]?.arguments[0])).category, 'empty_turn');
  const followup = await postTurn(port, { request: 'chat', text: 'follow-up' }, signal);
  assert.equal(followup.status, 200);
  assert.equal((await followup.json()).text, 'follow-up answer');
});

test('foreground and background turns exceed the former maximum and foreground progress precedes execution', async t => {
  const events: TurnStreamEvent[] = [];
  let completed = 0;
  let backgroundResults = 0;
  const ha = await mcpFixture(t, 'ha', server => {
    server.registerTool('GetLiveContext', {}, () => {
      assert(events.some(event => event.type === 'tool_preamble'));
      completed++;
      return mcpText('fixture tool result');
    });
  });
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    const background = latestUser(request).includes('Check again');
    if (request.messages.at(-1)?.role === 'tool') {
      if (background) {
        const results = request.messages.filter(message => message.role === 'tool');
        backgroundResults = results.filter(message => plainText(message.content).trim() === '{}').length;
      }
      return streamReply(res, 'Finished checking.');
    }
    const name = background ? 'get_surface_state' : 'mcp__ha__GetLiveContext';
    streamReply(res, undefined, Array.from({ length: 70 }, () => ({ name, args: {} })));
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...ha.env });
  t.after(() => run.close?.());
  const foreground = await run({ ...turn, principalId: 'foreground' }, AbortSignal.timeout(25_000), event => events.push(event));
  assert.equal(foreground.text, 'Finished checking.');
  assert.equal(completed, 70);
  assert.deepEqual(events.filter(event => event.type === 'tool_preamble'), [
    { type: 'tool_preamble', text: '我先查一下相关服务。' },
  ]);
  const background = await run.runSubagent!({
    principalId: 'background', task: 'Check again', source: 'fixture', notifyOnComplete: false,
  }, AbortSignal.timeout(25_000));
  assert.equal(background.summary, 'Finished checking.');
  assert.equal(backgroundResults, 70);
});

test('telemetry keeps at most 128 spans queued or in flight and rate-limits failed exports', { timeout: 10_000 }, async t => {
  assert.equal(await TelemetryExporter.fromEnv({ HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:1' }), undefined);
  const warn = t.mock.method(console, 'warn', () => {});
  const sent = [latch(), latch()];
  const reply = [latch(), latch()];
  const received: number[] = [];
  const endpoint = createServer(async (req, res) => {
    const payload = await readJson(req);
    const index = received.push(payload.resourceSpans[0].scopeSpans[0].spans.length) - 1;
    sent[index]?.resolve();
    await reply[index]?.promise;
    res.writeHead(500).end();
  });
  const port = await listen(endpoint);
  t.after(() => {
    for (const gate of reply) gate.resolve();
    endpoint.closeAllConnections();
    endpoint.close();
  });
  const exporter = await TelemetryExporter.fromEnv({ HOMEVIEW_LANGFUSE_URL: 'http://127.0.0.1:' + port,
    HOMEVIEW_LANGFUSE_AUTH: 'fixture-auth' });
  assert.ok(exporter);
  exporter.start('test', {}).end();
  await sent[0]!.promise;
  for (let i = 0; i < 150; i++) exporter.start('test', {}).end();
  reply[0]!.resolve();
  await sent[1]!.promise;
  assert.deepEqual(received, [1, 127]);
  reply[1]!.resolve();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(warn.mock.calls.length, 1);
});

test('Pi routes Bash and web search to separate endpoints and redacts their telemetry arguments', async t => {
  const collector = await collectSpans(t);
  const sandboxToken = 'fixture-sandbox-authentication';
  const searchKey = 'fixture-web-search-credential';
  const command = 'echo sandbox-only-secret-fixture';
  const query = 'private fixture query';
  const sandbox = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/exec');
    assert.equal(req.headers.authorization, 'Bearer ' + sandboxToken);
    assert.deepEqual(await readJson(req), { command, cwd: '/workspace', timeoutSeconds: 3 });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      output: 'sandbox mock output', exitCode: 0, truncated: false, timedOut: false, durationMs: 1,
    }));
  });
  let searched = 0;
  const search = createServer(async (req, res) => {
    assert.equal(req.url, '/search');
    assert.equal(req.headers.authorization, 'Bearer ' + searchKey);
    assert.equal(req.method, 'POST');
    assert.deepEqual(await readJson(req), { query, limit: 2 });
    searched++;
    res.setHeader('Content-Type', 'application/json');
    if (searched > 1) return res.writeHead(402).end('raw-credential-in-upstream-error');
    res.end(JSON.stringify({ results: Array.from({ length: 9 }, (_, i) => ({
      title: 'Fixture title ' + i, url: 'https://example.com/' + i, snippet: 'x'.repeat(2000),
    })) }));
  });
  t.after(() => { sandbox.close(); search.close(); });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role === 'user') {
      const calls = [{ name: 'web_search', args: { query, limit: 2 } }];
      return streamReply(res, undefined, latestUser(request).includes('error')
        ? calls : [{ name: 'bash', args: { command, timeout: 3 } }, ...calls]);
    }
    streamReply(res, 'tool response received');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...collector.env,
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:' + await listen(sandbox), HOMEVIEW_SANDBOX_TOKEN: sandboxToken,
    HOMEVIEW_WEB_SEARCH_URL: 'http://127.0.0.1:' + await listen(search) + '/search', HOMEVIEW_WEB_SEARCH_API_KEY: searchKey });
  t.after(() => run.close?.());
  const ask = (text: string) => run({ ...turn, request: 'chat', text }, AbortSignal.timeout(5000));
  assert.equal((await ask('bash and search')).text, 'tool response received');
  assert.equal((await ask('search error')).text, 'tool response received');
  assert.equal(searched, 2);
  for (const request of requests) {
    assert.deepEqual(request.tools.map(tool => tool.function.name).sort(), [...staticTools, 'bash', 'web_search'].sort());
    assert.equal(modelPrefix(request), modelPrefix(requests[0]!));
  }
  const [bashResult, searchResult] = requests[1]!.messages.slice(-2);
  assert.match(plainText(bashResult!.content), /sandbox mock output/);
  const result = JSON.parse(plainText(searchResult!.content));
  assert.equal(result.untrusted, true);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].snippet.length, 600);
  assert.match(plainText(requests[3]!.messages.at(-1)!.content), /Web search is unavailable/);
  await collector.waitFor(() => collector.spans.filter(span => span.name === 'turn').length === 2);
  const toolSpans = collector.spans.filter(span => span.name === 'tool').map(attrs);
  assert.deepEqual(toolSpans.map(span => [span.toolName, JSON.parse(String(span['langfuse.observation.input'])), span.isError]), [
    ['bash', { command: '[redacted]', timeout: '[redacted]' }, false],
    ['web_search', { query: '[redacted]', limit: '[redacted]' }, false],
    ['web_search', { query: '[redacted]', limit: '[redacted]' }, true],
  ]);
  for (const secret of [sandboxToken, searchKey, command, query, 'raw-credential-in-upstream-error']) {
    assert(!JSON.stringify(collector.spans).includes(secret));
  }
  assert(!JSON.stringify(requests).includes('raw-credential-in-upstream-error'));
});

test('aborting a turn cancels the in-flight native MCP call', { timeout: 6000 }, async t => {
  const started = latch();
  const cancelled = latch();
  const ha = await mcpFixture(t, 'ha', server => {
    server.registerTool('GetLiveContext', {}, async context => {
      started.resolve();
      const signal = context.signal;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      cancelled.resolve();
      return mcpText('cancelled');
    });
  });
  const model = createServer(async (req, res) => {
    await readJson(req);
    streamReply(res, undefined, [{ name: 'mcp__ha__GetLiveContext', args: {} }]);
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...ha.env });
  t.after(() => run.close?.());
  const turnAbort = new AbortController();
  const rejected = assert.rejects(run(turn, turnAbort.signal), { category: 'aborted' });
  await started.promise;
  turnAbort.abort();
  await rejected;
  await cancelled.promise;
});

test('MCP validates each endpoint and AnySearch uses its JSON request and result format', async t => {
  for (const name of ['HA', 'WINDMILL', 'CODEX']) {
    for (const url of ['file:///mcp', 'https://person:password@fixture.test', 'https://fixture.test/mcp?', 'https://fixture.test/mcp#']) {
      await assert.rejects(loadMcpConfigFromEnv({ ['HOMEVIEW_MCP_' + name + '_URL']: url }), /Invalid HOMEVIEW_MCP/);
    }
  }
  await assert.rejects(loadMcpConfigFromEnv({ HOMEVIEW_MCP_EXPOSURE: 'hidden' }), /Invalid HOMEVIEW_MCP_EXPOSURE/);
  const results = [
    { title: 'Source', url: 'https://example.test/article', content: 'Excerpt' },
    { url: 'file:///not-web' },
  ];
  const replies = [{ code: 0, data: { results } }, { results }, { code: 400, results }];
  let requests = 0;
  const search = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, undefined);
    assert.deepEqual(await readJson(req), { query: '公开信息', max_results: 5, format: 'json' });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(replies[requests++]));
  });
  t.after(() => search.close());
  const bind = await webSearchToolFromEnv({ HOMEVIEW_WEB_SEARCH_PROVIDER: 'anysearch',
    HOMEVIEW_WEB_SEARCH_URL: 'http://127.0.0.1:' + await listen(search) + '/v1/search' });
  const signal = AbortSignal.timeout(5000);
  const tool = bind!(() => signal);
  const execute = () => tool.execute('fixture', { query: '公开信息' }, signal, undefined, {} as never);
  for (const _ of replies.slice(0, 2)) {
    const result = await execute();
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0]!.text), { untrusted: true, results: [
      { title: 'Source', url: 'https://example.test/article', snippet: 'Excerpt' },
    ] });
  }
  assert.equal((await execute()).isError, true);
  assert.equal(requests, replies.length);
});

test('DeepSeek search uses /v1/tools/search contract, fallback DeepSeek key, and summary excerpts', async t => {
  await assert.rejects(
    webSearchToolFromEnv({ HOMEVIEW_WEB_SEARCH_PROVIDER: 'deepseek' }),
    /Configure HOMEVIEW_WEB_SEARCH_API_KEY or HOMEVIEW_PI_DEEPSEEK_API_KEY/,
  );
  const seen: { auth?: string; body?: unknown }[] = [];
  const search = createServer(async (req, res) => {
    seen.push({ auth: req.headers.authorization, body: await readJson(req) });
    if (seen.length === 2) {
      res.statusCode = 429;
      return res.end('rate limit');
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      results: [
        { rerank_score: 2.5, title: 'DS Result', url: 'https://deepseek.example/doc', snippet: 'short', summary: 'model summary', content: '' },
        { rerank_score: 1.9, title: 'Fallback Snippet', url: 'https://deepseek.example/s', snippet: 'snippet fallback', summary: '', content: '' },
        { title: 'Blocked', url: 'javascript:alert(1)', snippet: 'bad', summary: 'bad' },
      ],
    }));
  });
  t.after(() => search.close());
  const url = 'http://127.0.0.1:' + await listen(search) + '/v1/tools/search';
  const bind = await webSearchToolFromEnv({
    HOMEVIEW_WEB_SEARCH_PROVIDER: 'deepseek',
    HOMEVIEW_WEB_SEARCH_URL: url,
    HOMEVIEW_PI_DEEPSEEK_API_KEY: 'ds-fallback-key',
  });
  const signal = AbortSignal.timeout(5000);
  const tool = bind!(() => signal);
  const longQuery = '  ' + 'q'.repeat(150) + '  ';
  const first = await tool.execute('ds-1', { query: longQuery, limit: 3 }, signal, undefined, {} as never);
  assert.equal(first.isError, undefined);
  assert.deepEqual(JSON.parse(first.content[0]!.text), {
    untrusted: true,
    results: [
      { title: 'DS Result', url: 'https://deepseek.example/doc', snippet: 'model summary' },
      { title: 'Fallback Snippet', url: 'https://deepseek.example/s', snippet: 'snippet fallback' },
    ],
  });
  assert.deepEqual(seen[0], {
    auth: 'Bearer ds-fallback-key',
    body: { query: 'q'.repeat(128), count: 3, need_content: false },
  });
  const second = await tool.execute('ds-2', { query: 'rate limited' }, signal, undefined, {} as never);
  assert.equal(second.isError, true);
});

test('foreground state updates append hidden snapshots with an unchanged system and tool prefix', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-state-turn-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role === 'tool') return streamReply(res, 'saved');
    if (latestUser(request).endsWith('interrupt inbox delivery')) return streamReply(res, ' ');
    if (latestUser(request).endsWith('update both documents')) return streamReply(res, undefined, [
      { name: 'update_state', args: { action: 'patch_memory', section: 'Communication Preferences', op: 'add', content: 'Prefer plain text.' } },
      { name: 'update_state', args: { action: 'update_working', content: 'Draft the outline.' } },
    ]);
    const context = request.messages.map(message => plainText(message.content)).join('\n');
    return streamReply(res, context.includes('Prefer plain text.') && context.includes('Draft the outline.') ? 'state visible' : 'missing');
  });
  t.after(() => { model.closeAllConnections(); model.close(); });
  const env = { ...modelEnv(await listen(model)), HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: directory };
  const state = await MemoryManager.open(env);
  t.after(() => state.close());
  const stored = state.store('test-state');
  stored.recordInboxEvent({ id: 'pending', source: 'subagent:fixture', isTrigger: false, notified: false,
    status: 'completed', summary: 'A pending result.' });
  const ask = (run: Runner, text: string) => run({ ...turn, sessionId: 'test-state', request: 'chat', text }, AbortSignal.timeout(8000));
  const first = await piRunner(env);
  try {
    await assert.rejects(ask(first, 'interrupt inbox delivery'), { category: 'empty_turn' });
    assert.equal(stored.listUnseenInbox('test-state').length, 1);
  } finally { await first.close?.(); }
  const resumed = await piRunner(env);
  try {
    assert.equal((await ask(resumed, 'update both documents')).text, 'saved');
    assert.deepEqual(stored.listUnseenInbox('test-state'), []);
    assert.equal((await ask(resumed, 'read state')).text, 'state visible');
  } finally { await resumed.close?.(); }
  const restarted = await piRunner(env);
  try { assert.equal((await ask(restarted, 'read state again')).text, 'state visible'); }
  finally { await restarted.close?.(); }
  assert.ok(requests.every(request => modelPrefix(request) === modelPrefix(requests[0]!)));
  const entries = (await readFile(join(directory, 'test-state.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const snapshots = entries.filter(entry => entry.type === 'custom_message' && entry.customType === 'homeview_state');
  assert.equal(snapshots.length, 2);
  assert.equal(entries.filter(entry => entry.type === 'custom_message' && entry.customType === 'homeview_inbox').length, 1);
  assert.ok(snapshots.every(entry => entry.display === false));
  assert.match(snapshots[1].content, /<core_memory bytes="\d+" limit="6144">[\s\S]*-\[\d{4}-\d{2}\] Prefer plain text\./);
  assert.match(snapshots[1].content, /<working_state>\nDraft the outline\.\n<\/working_state>/);
});

test('Pi spills oversized history tool text before provider and JSONL delivery in both lanes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-spill-turn-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const transcript = '🪴'.repeat(2100) + 'MIDDLE-SENTINEL' + '界'.repeat(3100);
  const files: string[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    const last = request.messages.at(-1);
    if (last?.role !== 'tool') return streamReply(res, undefined, [
      { name: 'history_search', args: { episode_id: 'old-episode' } },
    ]);
    const text = plainText(last.content);
    const path = /Full output: ([^\n]+)\]/.exec(text)?.[1];
    if (path) files.push(path);
    return streamReply(res, path && !text.includes('MIDDLE-SENTINEL') ? 'preview received' : 'spill missing');
  });
  t.after(() => { model.closeAllConnections(); model.close(); });
  const env = { ...modelEnv(await listen(model)), HOMEVIEW_LIFECYCLE: 'timeline', HOMEVIEW_PI_SESSION_DIR: directory };
  const setup = await MemoryManager.open(env);
  const store = setup.store('test-spill');
  store.ensureEpisode('old-episode');
  store.recordTranscript({ entry_id: 'huge', episode_id: 'old-episode', timestamp: 1, role: 'user', text: transcript });
  setup.close();
  const run = await piRunner(env);
  try {
    const foreground = await run({ ...turn, sessionId: 'test-spill', request: 'chat', text: 'Read past episode.' }, AbortSignal.timeout(8000));
    assert.equal(foreground.text, 'preview received');
    const background = await run.runSubagent!({ principalId: 'test-spill', source: 'subagent:fixture',
      task: 'Read that episode.', notifyOnComplete: false }, AbortSignal.timeout(8000));
    assert.equal(background.summary, 'preview received');
  } finally { await run.close?.(); }
  assert.equal(files.length, 2);
  assert.notEqual(files[0], files[1]);
  for (const path of files) {
    assert.ok(path.startsWith(join(directory, 'spill') + '/'));
    const raw = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(raw.episodes[0].transcripts[0].text, transcript);
  }
  const jsonl = await readFile(join(directory, 'test-spill.jsonl'), 'utf8');
  assert.match(jsonl, /Tool output truncated/);
  assert.doesNotMatch(jsonl, /MIDDLE-SENTINEL/);
});

test('MCP servers validate HOMEVIEW_MCP_<NAME>_MAX_CONCURRENCY and serialize concurrent codemode calls', async t => {
  for (const invalid of ['0', '-1', '33', '1.5', 'abc']) {
    await assert.rejects(loadMcpConfigFromEnv({
      HOMEVIEW_MCP_EMAIL_URL: 'http://email-mcp:8080/mcp',
      HOMEVIEW_MCP_EMAIL_TOKEN: 'fixture-email-token',
      HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY: invalid,
    }), /Invalid HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY, expected integer from 1 to 32/);
  }
  const { concurrency } = await loadMcpConfigFromEnv({
    HOMEVIEW_MCP_EMAIL_URL: 'http://email-mcp:8080/mcp',
    HOMEVIEW_MCP_EMAIL_TOKEN: 'fixture-email-token',
    HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY: '1',
  });
  assert.equal(concurrency.email, 1);

  let inFlight = 0;
  let maxInFlight = 0;
  let totalCalls = 0;
  const email = await mcpFixture(t, 'email', server => {
    server.registerTool('messages', { inputSchema: { action: z.literal('search'), tag: z.string() } }, async ({ tag }) => {
      inFlight++;
      totalCalls++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await delay(40);
        return mcpText('ok:' + tag);
      } finally {
        inFlight--;
      }
    });
  });
  let toolOutput = '';
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    if (request.messages.at(-1)?.role !== 'user') {
      toolOutput = plainText(request.messages.at(-1)!.content);
      return streamReply(res, 'Serialized OK');
    }
    streamReply(res, undefined, [{
      name: 'codemode',
      args: { code: 'return await Promise.all(["a","b","c"].map(tag => tools.mcp__email__messages({action:"search", tag})));' },
    }]);
  });
  t.after(() => { model.closeAllConnections(); model.close(); });
  const run = await piRunner({
    ...modelEnv(await listen(model)),
    ...email.env,
    HOMEVIEW_MCP_EMAIL_MAX_CONCURRENCY: '1',
  });
  t.after(() => run.close?.());
  const out = await run({ ...turn, request: 'chat', text: 'check 3 mailboxes' }, AbortSignal.timeout(10_000));
  assert.equal(out.text, 'Serialized OK');
  assert.match(toolOutput, /ok:a[\s\S]*ok:b[\s\S]*ok:c/);
  assert.equal(totalCalls, 3);
  assert.equal(maxInFlight, 1);
});

test('owner resources reload in a live Pi episode, scoped external MCP in codemode and ordinary session isolation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'runtime-pi-'));
  const requests:ModelRequest[]=[];
  let calls=0;
  const model=createServer(async (req,res)=>{
    const message=await readJson(req) as ModelRequest;
    requests.push(message);
    if(message.messages.at(-1)?.role==='user' && latestUser(message).includes('call example')) {
      return streamReply(res,undefined,[{name:'codemode',args:{code:'return await tools.mcp__demo__read({});'}}]);
    }
    return streamReply(res,'OK');
  });
  const run=await piRunner({...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL:'owner',HOMEVIEW_PI_SESSION_DIR:dir,
    HOMEVIEW_MCP_EXPOSURE:'codemode', CREDENTIALS_DIRECTORY:dir,
    HOMEVIEW_RUNTIME_PROXY:'http://127.0.0.1:1',HOMEVIEW_SANDBOX_URL:'http://127.0.0.1:1',HOMEVIEW_SANDBOX_TOKEN:'fixture-only-sandbox-token-test'});
  t.after(async()=>{model.close();await run.close?.();await rm(dir,{recursive:true});});
  const resources=run.resources!;
  t.mock.method(resources.mcp as any,'connect',async()=>({
    stale: () => false,
    offered:[{name:'read',description:'Read example',inputSchema:{type:'object',properties:{}}}],
    client:{close:async()=>{},callTool:async()=>{calls++;return {content:[{type:'text',text:'sample'}]};}},
  }));
  const ask=(text:string,runtimeAccess:boolean)=>run({...turn,request:'chat',text,runtimeAccess},AbortSignal.timeout(12000));
  await ask('first',true);
  assert.ok(requests[0]!.tools.some(t=>t.function.name==='runtime'));
  const published=await resources.submit('mcp.json',{'mcp.json':JSON.stringify({
    servers:{demo:{url:'https://example.com/mcp',tools:['read']}},
  })},AbortSignal.timeout(1000));
  assert.equal(published.state,'active');
  await ask('call example',true);
  assert.equal(calls,1);
  await ask('ordinary client',false);
  assert.ok(!requests.at(-1)!.tools.some(t=>t.function.name==='runtime'));
  const sys=requests.at(-1)!.messages.filter(m=>m.role==='system').map(m=>plainText(m.content)).join('');
  assert.doesNotMatch(sys,/mcp__demo__read/);
});

test('a worker callback resumes the main Pi conversation silently, including a nested MCP submission', async t => {
  const codex = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_submit', { inputSchema: { env: z.string(), text: z.string(), wait_seconds: z.number().optional(),
      request_key: z.string().optional() } }, args => {
      assert.equal(args.wait_seconds, 0);
      assert.ok(args.request_key);
      return mcpText(JSON.stringify({ id: 'job-1', status: 'queued' }));
    });
  });
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    requests.push(input);
    if (requests.length === 1) {
      const code = 'await tools.mcp__codex__worker_submit({env:"dev",text:"check the backup",wait_seconds:300}); return "submitted";';
      return streamReply(res, undefined, [{ name: 'codemode', args: { code } }]);
    }
    streamReply(res, requests.length === 2 ? '已委派。' : requests.length === 3 ? 'internal decision' : '继续。');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...codex.env, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  const triggerToken = 'worker-return-test-trigger-token';
  const server = agentServer(run, token, undefined, { triggerToken });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const reply = await postTurn(port, { request: 'chat', text: '调查备份，不用通知我' });
  assert.equal((await reply.json()).text, '已委派。');
  const result = await fetch('http://127.0.0.1:' + port + '/internal/v1/worker-events', {
    method: 'POST', headers: { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: 'codex', principal: 'homeview:personal-agent:owner', kind: 'ticket.completed',
      payload: { env: 'dev', taskId: 'job-1', finalText: 'backup verified' } }),
  });
  assert.equal((await result.json()).decision, 'queued_main');
  const timeout = AbortSignal.timeout(8000);
  while (run.automation!.workers.pending().length) await delay(10, undefined, { signal: timeout });
  assert.equal(requests.length, 3);
  const resumed = requests[2]!;
  assert.match(latestUser(resumed), /kind: worker_return/);
  assert.match(latestUser(resumed), /"mandate":"check the backup"/);
  assert.match(latestUser(resumed), /"request":"调查备份，不用通知我"/);
  assert.match(latestUser(resumed), /backup verified/);
  const started = run.automation!.workers.lookup('owner', 'dev', 'job-1')!;
  assert.ok(started.workId);
  assert.equal(started.status, 'completed');
  assert.match(JSON.stringify(requests[1]!.messages), /<untrusted_work>/);
  assert.doesNotMatch(latestUser(requests[1]!), /untrusted_work/);
  assert.ok(resumed.messages.some(m => m.role === 'assistant' && plainText(m.content) === '已委派。'));
  assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
  assert.equal((await (await postTurn(port, { text: '现在怎样？' })).json()).text, '继续。');
  assert.ok(requests[3]!.messages.some(m => m.role === 'assistant' && plainText(m.content) === 'internal decision'));
  const history = await run.console!.episodes('owner', 5, null);
  assert.equal(history.episodes.length, 1);
  assert.deepEqual(history.episodes[0]!.turns.map(turn => turn.text), ['调查备份，不用通知我', '已委派。', '现在怎样？', '继续。']);
});

test('Worker review applies the tool filter after MCP discovery and cannot repeat a side effect', async t => {
  const { startWorkerReturns } = await import('../src/worker-events.js');
  const { PrincipalMailbox } = await import('../src/mailbox.js');
  let submitted = 0;
  let reviews = 0;
  const codex = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_submit', { inputSchema: { env: z.string(), text: z.string() } }, () => {
      submitted++;
      return mcpText(JSON.stringify({ id: 'simulated' }));
    });
  });
  const requests: ModelRequest[] = [];
  const submit = { name: 'codemode', args: {
    code: 'return await tools.mcp__codex__worker_submit({env:"test", text:"fixture"});',
  } };
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    requests.push(input);
    if (/worker_recovery: Read-only/.test(latestUser(input))) {
      // Ask for the same action and an outbound message despite the restricted declaration.
      if (++reviews === 1) return streamReply(res, undefined, [submit]);
      if (reviews === 2) return streamReply(res, undefined,
        [{ name: 'notify_user', args: { urgency: 'normal', text: 'fixture only' } }]);
      return streamReply(res, 'private review');
    }
    if (!submitted) return streamReply(res, undefined, [submit]);
    if (reviews) return streamReply(res, 'foreground');
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'fixture failure after action' } }));
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...codex.env, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  t.after(() => run.close?.());
  const store = run.automation!.workers;
  const controller = new AbortController();
  t.after(() => controller.abort());
  const receive = startWorkerReturns(store, new PrincipalMailbox(run), controller.signal, 15_000, [20, 50]);
  const event = { source: 'codex', kind: 'ticket.completed', principal: 'owner',
    payload: { env: 'test', taskId: 'original', finalText: 'done' } } as const;
  const { eventId } = receive(event);
  const timeout = AbortSignal.timeout(20_000);
  while (store.pending().length) await delay(10, undefined, { signal: timeout });
  const record = store.receipts('owner', 'original')[0]!;
  assert.equal(record.deliveryStatus, 'completed');
  assert.equal(record.attempts, 2);
  assert.equal(submitted, 1);
  assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
  assert.equal(receive(event).eventId, eventId);
  assert.ok(reviews > 0);
  const names = (r: ModelRequest) => r.tools.map(tool => tool.function.name);
  assert.ok(names(requests[0]!).includes('codemode'));
  assert.ok(!names(requests[0]!).includes('render_a2ui'));
  for (const request of requests.slice(-reviews)) {
    assert.ok(names(request).includes('history_search'));
    assert.ok(!names(request).some(name => ['codemode', 'notify_user', 'report_outcome', 'render_a2ui'].includes(name)));
  }
  await run({ ...turn, request: 'chat', principalId: 'owner', text: 'check foreground' }, AbortSignal.timeout(8000));
  for (const name of ['notify_user', 'codemode', 'render_a2ui']) assert.ok(names(requests.at(-1)!).includes(name));
});

test('a failed worker receipt can be resent across URLs with read-only Pi tools and queried privately', async t => {
  const requests: ModelRequest[] = [];
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    requests.push(input);
    if (requests.length === 1) return streamReply(res, 'reviewed');
    if (requests.length === 2) return streamReply(res, undefined,
      [{ name: 'history_search', args: { worker_task_id: 'fixture' } }]);
    streamReply(res, 'checked');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner' });
  const triggerToken = 'worker-recovery-fixture-token';
  const server = agentServer(run, token, undefined, { triggerToken });
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const worker = { source: 'codex', kind: 'ticket.completed', principal: 'owner',
    payload: { env: 'dev', taskId: 'fixture', finalText: 'private report' } } as const;
  const store = run.automation!.workers;
  const { eventId } = store.accept(worker);
  store.start(store.next('owner')!.delivery);
  store.finish(eventId, 'model_error');
  const submit = async (path: string) => (await fetch('http://127.0.0.1:' + port + '/internal/v1/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify(worker),
  })).json();
  assert.deepEqual(await submit('triggers'), { accepted: true, decision: 'queued_main', eventId });
  const timeout = AbortSignal.timeout(8000);
  while (store.pending().length) await delay(10, undefined, { signal: timeout });
  assert.deepEqual(await submit('worker-events'), { accepted: false, decision: 'deduped', eventId });
  const active = requests[0]!.tools.map(tool => tool.function.name);
  assert.ok(active.includes('history_search'));
  assert.ok(active.every(name => ['history_search', 'attention_policy_get', 'subagent_get', 'subagent_events'].includes(name)));
  assert.match(latestUser(requests[0]!), /worker_recovery: Read-only/);
  assert.equal((await postTurn(port, { text: 'check delivery' })).status, 200);
  assert.ok(requests[1]!.tools.some(tool => tool.function.name === 'notify_user'));
  const receipt = plainText(requests[2]!.messages.at(-1)!.content);
  assert.match(receipt, /"deliveryStatus":"completed"/);
  assert.doesNotMatch(receipt, /private report/);
  assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
});

test('an early direct MCP callback waits for submission context and lets the main agent choose to notify', async t => {
  const triggerToken = 'worker-early-callback-fixture';
  const requests: ModelRequest[] = [];
  let port: number;
  const codex = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_submit', { inputSchema: { env: z.string(), text: z.string(), wait_seconds: z.number() } }, async args => {
      assert.equal(args.wait_seconds, 0);
      const response = await fetch('http://127.0.0.1:' + port + '/internal/v1/triggers', {
        method: 'POST', headers: { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'pi', kind: 'ticket.interaction_required', principal: 'owner',
          payload: { env: args.env, taskId: 'fast', interactionId: 'question' } }),
      });
      assert.equal((await response.json()).decision, 'queued_main');
      assert.equal(requests.length, 1);
      return mcpText(JSON.stringify({ id: 'fast', status: 'queued', interactions: [] }));
    });
  });
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    requests.push(input);
    if (requests.length === 1) return streamReply(res, undefined, [
      { name: 'mcp__codex__worker_submit', args: { env: 'dev', text: 'inspect only', wait_seconds: 300 } },
    ]);
    if (requests.length === 2) return streamReply(res, '检查中。');
    if (requests.length === 3) return streamReply(res, undefined, [
      { name: 'report_outcome', args: { reason: 'decision_required', text: '需要你选择目录。' } },
    ]);
    streamReply(res, 'Waiting for a decision.');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...codex.env,
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner', HOMEVIEW_MCP_EXPOSURE: 'direct' });
  const server = agentServer(run, token, undefined, { triggerToken });
  port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const reply = await postTurn(port, { request: 'chat', text: '检查目录' });
  assert.equal((await reply.json()).text, '检查中。');
  const timeout = AbortSignal.timeout(8000);
  while (run.automation!.workers.pending().length) await delay(10, undefined, { signal: timeout });
  assert.equal(requests.length, 4);
  assert.equal(requests[0]!.tools.some(t => t.function.name === 'report_outcome'), false);
  assert.ok(requests[2]!.tools.some(t => t.function.name === 'report_outcome'));
  assert.equal(requests[2]!.tools.some(t => t.function.name === 'notify_user'), false);
  assert.equal(run.automation!.workers.lookup('owner', 'dev', 'fast')?.status, 'interaction_required');
  assert.equal(run.automation!.workers.lookup('owner', 'dev', 'fast')?.interactionId, 'question');
  assert.match(latestUser(requests[2]!), /"mandate":"inspect only"/);
  assert.match(latestUser(requests[2]!), /"request":"检查目录"/);
  assert.equal(run.automation!.nextOutboxEvent('owner', 0)?.text, '需要你选择目录。');
  assert.equal(run.automation!.latestOutboxSeq('owner'), 1);
});

test('a Worker report reaches only the current model input and yields to existing context usage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'worker-report-'));
  const requests: ModelRequest[] = [], calls: unknown[] = [];
  const tail = 'report-tail-only';
  const prose = 'Bearer 接口按既有权限读取。\n';
  const text = prose + 'x'.repeat(14119 - Buffer.byteLength(prose + tail)) + tail;
  assert.equal(Buffer.byteLength(text), 14119);
  const worker = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const { id, method, params } = await readJson(req);
    if (id == null) return res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', serverInfo: { name: 'worker', version: '1' }, capabilities: { tools: {} } }
      : method === 'tools/list' ? { tools: [{ name: 'worker_task', inputSchema: { type: 'object' } }] }
      : mcpText(JSON.stringify({ id: 'large', env: 'dev', workspace: 'local', status: 'completed',
        result: { finalText: text, finalTextBytes: 14119 } }));
    if (method === 'tools/call') calls.push({ name: params.name, args: params.arguments });
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  const model = createServer(async (req, res) => {
    requests.push(await readJson(req));
    if (requests.length === 1) return streamReply(res, undefined, [{ name: 'attention_policy_get', args: {} }]);
    if (requests.length === 2) return streamReply(res, 'internal decision', undefined,
      { prompt_tokens: 108000, completion_tokens: 10, total_tokens: 108010, prompt_tokens_details: { cached_tokens: 0 } });
    streamReply(res, 'acknowledged');
  });
  const run = await piRunner({ ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner',
    HOMEVIEW_PI_CONTEXT_WINDOW: '131072', HOMEVIEW_PI_SESSION_DIR: dir,
    HOMEVIEW_MCP_CODEX_URL: 'http://127.0.0.1:' + await listen(worker), HOMEVIEW_MCP_CODEX_TOKEN: 'worker-fixture' });
  const triggerToken = 'worker-long-report-fixture';
  const server = agentServer(run, token, undefined, { triggerToken });
  const port = await listen(server);
  t.after(async () => {
    for (const s of [server, model, worker]) { s.closeAllConnections(); s.close(); }
    await run.close?.();
    await rm(dir, { recursive: true, force: true });
  });
  async function deliver(taskId: string) {
    run.automation!.workers.remember('owner', 'dev', taskId, { request: 'review', mandate: 'check', episodeId: 'earlier' });
    const response = await fetch('http://127.0.0.1:' + port + '/internal/v1/worker-events', { method: 'POST',
      headers: { Authorization: 'Bearer ' + triggerToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'codex', kind: 'ticket.completed', principal: 'owner',
        payload: { env: 'dev', taskId, finalText: 'short preview', finalTextTruncated: true, finalTextBytes: 14119 } }) });
    assert.equal((await response.json()).decision, 'queued_main');
    const timeout = AbortSignal.timeout(8000);
    while (run.automation!.workers.pending().length) await delay(10, undefined, { signal: timeout });
  }
  await deliver('large');
  assert.equal(requests.length, 2);
  for (const r of requests) {
    const input = latestUser(r);
    assert.match(input, /worker_report: included/);
    assert.equal(input.split(tail).length, 2);
    const body = JSON.parse(input.split('<untrusted_worker_event>\n')[1]!.split('\n</untrusted_worker_event>')[0]!);
    assert.ok(body.payload.finalText === text);
    assert.equal(body.payload.finalTextTruncated, false);
  }
  await deliver('tight');
  assert.equal(requests.length, 3);
  assert.match(latestUser(requests[2]!), /worker_report: context_limit/);
  assert.match(latestUser(requests[2]!), /short preview/);
  assert.equal((await postTurn(port, { request: 'chat', text: '继续' })).status, 200);
  assert.deepEqual(calls, [{ name: 'worker_task', args: { env: 'dev', task_id: 'large', wait_seconds: 0, limit: 0, cursor: 0 } }]);
  assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
  assert.doesNotMatch(JSON.stringify(requests.slice(2)), /report-tail-only/);
  const paths = (await readdir(dir, { recursive: true })).filter(file => file.endsWith('.jsonl'));
  const saved = (await Promise.all(paths.map(file => readFile(join(dir, file), 'utf8')))).join('\n');
  assert.match(saved, /short preview/);
  assert.doesNotMatch(saved, /report-tail-only/);
});

test('Recall traces retrieval and explicit wait separately within one turn without memory content', async t => {
  const collector = await collectSpans(t);
  let foreground = 0;
  let research = 0;
  const model = createServer(async (req, res) => {
    const body = await readJson(req) as ModelRequest;
    if (!body.tools?.length) {
      if (++research === 1) return streamReply(res, JSON.stringify({
        searches: [{ source: 'history', query: 'private search' }],
      }));
      return streamReply(res, JSON.stringify({ summary: 'private finding', evidence: [0] }));
    }
    if (++foreground === 1) return streamReply(res, undefined, [{ name: 'recall', args: { query: 'private question' } }]);
    if (foreground === 2) {
      const { id } = JSON.parse(plainText(body.messages.at(-1)!.content));
      return streamReply(res, undefined, [{ name: 'recall_wait', args: { id } }]);
    }
    streamReply(res, 'Answer');
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...collector.env });
  t.after(() => run.close?.());
  await run({ ...turn, text: 'Ask' }, AbortSignal.timeout(6000));
  await collector.waitFor(() => collector.spans.some(span => span.name === 'turn'));
  const root = collector.spans.find(span => span.name === 'turn')!;
  const recall = collector.spans.find(span => span.name === 'recall')!;
  const wait = collector.spans.find(span => attrs(span).toolName === 'recall_wait')!;
  assert.equal(recall.parentSpanId, root.spanId);
  assert.equal(wait.parentSpanId, root.spanId);
  assert.ok(Number(attrs(wait).durationMs) >= 0);
  assert.equal(attrs(recall).calls, '2');
  assert.equal(attrs(recall)['gen_ai.usage.cache_read_input_tokens'], '24');
  assert.doesNotMatch(JSON.stringify(collector.spans), /private question|private search|private finding/);
});

test('owner MCP management updates direct and deferred Pi tools on the next turn in one episode', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'owner-mcp-refresh-'));
  let haAvailable = true, haCalls = 0, docCalls = 0, docConnections = 0, docAvailable = true;
  const ha = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    const { method, id } = await readJson(req);
    if (!id) return res.writeHead(202).end();
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' }, capabilities: { tools: {} } }
      : method === 'tools/list' ? { tools: haAvailable ? [{ name: 'read', inputSchema: { type: 'object' } }] : [] }
      : mcpText('direct-' + ++haCalls);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  const worker = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_submit', { inputSchema: { env: z.string(), text: z.string() } },
      () => mcpText(JSON.stringify({ id: 'owner-job' })));
  });
  const requests: ModelRequest[] = [];
  let calls: { name: string; args: object }[] = [];
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (request.messages.at(-1)?.role === 'user' && calls.length) return streamReply(res, undefined, calls);
    streamReply(res, 'OK');
  });
  const run = await piRunner({ ...modelEnv(await listen(model)), HOMEVIEW_DEFAULT_PRINCIPAL: 'owner',
    HOMEVIEW_PI_SESSION_DIR: dir, CREDENTIALS_DIRECTORY: dir, HOMEVIEW_RUNTIME_PROXY: 'http://127.0.0.1:1',
    HOMEVIEW_MCP_HA_URL: 'http://127.0.0.1:' + await listen(ha), HOMEVIEW_MCP_HA_TOKEN: 'fixture-only',
    HOMEVIEW_MCP_EXPOSURE: 'hybrid', ...worker.env,
    HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:1', HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token-test' });
  t.after(async () => {
    await run.close?.();
    for (const server of [ha, model]) { server.closeAllConnections(); server.close(); }
    await rm(dir, { recursive: true });
  });
  t.mock.method(run.resources!.mcp as any, 'connect', async () => {
    docConnections++;
    return {
      stale: () => false,
      offered: ['read', ...(docAvailable ? ['details'] : []), 'newTool'].map(name =>
        ({ name, inputSchema: { type: 'object' } })),
      client: { close: async () => {}, callTool: async () => mcpText('deferred-' + ++docCalls) },
    };
  });
  await run.resources!.submit('mcp.json', { 'mcp.json': JSON.stringify({ servers: { docs: {
    url: 'https://example.com/mcp', tools: ['read', 'details'],
  } } }) }, AbortSignal.timeout(2000));
  const ask = async (input: typeof calls, runtimeAccess = true) => {
    calls = input;
    requests.length = 0;
    await run({ ...turn, request: 'chat', text: 'inspect catalog', runtimeAccess }, AbortSignal.timeout(10000));
    return { names: requests[0]!.tools.map(t => t.function.name),
      text: plainText(requests.at(-1)!.messages.at(-1)!.content) };
  };
  const catalog = [{ name: 'codemode', args: { code: 'return await api("mcp__docs");' } }];
  const refresh = (server: string) => [{ name: 'runtime', args: { action: 'mcp_refresh', server } }];
  const initial = await ask(catalog);
  assert(initial.names.includes('mcp__ha__read'));
  assert.match(initial.text, /details/);
  assert.doesNotMatch(initial.text, /newTool/);
  const old = docConnections;
  haAvailable = false;
  assert.match((await ask(refresh('ha'))).text, /"missing":\["read"\]/);
  assert.equal(docConnections, old);
  docAvailable = false;
  const partial = await ask(refresh('docs'));
  assert(!partial.names.includes('mcp__ha__read'));
  assert.match(partial.text, /"missing":\["details"\]/);
  const after = await ask(catalog);
  assert.match(after.text, /read/);
  assert.doesNotMatch(after.text, /details|newTool/);
  await ask([{ name: 'codemode', args: { code: 'return await tools.mcp__docs__read({});' } }]);
  assert.equal(docCalls, 1);
  haAvailable = true;
  await ask(refresh('ha'));
  const recovered = await ask([{ name: 'mcp__ha__read', args: {} }]);
  assert(recovered.names.includes('mcp__ha__read'));
  assert.equal(haCalls, 1);
  await ask([{ name: 'codemode', args: { code: 'return await tools.mcp__codex__worker_submit({env:"dev",text:"fixture"});' } }]);
  assert.equal(run.automation!.workers.origin({ principal: 'owner', payload: { env: 'dev', taskId: 'owner-job' },
    source: 'codex', kind: 'ticket.completed' })?.mandate, 'fixture');
  const count = docConnections;
  assert(!(await ask([], false)).names.includes('runtime'));
  assert.equal(docConnections, count);
});

test('owner offered discovery through HTTP, Pi and a site-bound paged MCP', async t => {
  const { execFileSync } = await import('node:child_process');
  const { createServer: secureServer } = await import('node:https');
  const { ProxyAgent } = await import('undici');
  const traces = await collectSpans(t);
  const dir = await mkdtemp(join(tmpdir(), 'offered-mcp-'));
  const allowed = ['status', 'accounts'];
  const missing = ['old_list', 'old_get', 'old_report'];
  const restricted = ['search_v2', 'get_v2', 'report_v2', 'export_v2', 'prepare_v2', 'admin_v2'];
  const pages = [['status', 'search_v2'], ['get_v2', 'accounts', 'report_v2'], restricted.slice(3)];
  const configured = [...allowed, ...missing];
  const contract = (name: string) => ({
    name, description: 'Inspect fixture ' + name,
    inputSchema: { type: 'object', properties: { [name + '_key']: { type: 'string' } }, required: [name + '_key'] },
    outputSchema: { type: 'object', properties: { [name + '_count']: { type: 'integer' } } },
  });
  let bearer = 'synthetic-site-binding-only';
  const binding = join(dir, 'runtime-mcp-docs.json');
  const rotate = async (raw = JSON.stringify({ url: 'https://docs.invalid/mcp', token: bearer })) => {
    await writeFile(binding + '.new', raw, { mode: 0o400 });
    await rename(binding + '.new', binding);
  };
  await rotate();
  // In-memory test certificate. Only this fixture's proxy client trusts it.
  const pem = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '1', '-subj', '/CN=docs.invalid', '-addext', 'subjectAltName=DNS:docs.invalid',
    '-keyout', '-', '-out', '-'], { encoding: 'utf8' });
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  let published = false;
  const listed: string[][] = [];
  const received: string[] = [];
  const upstream = secureServer({ key: pem, cert }, async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end();
    assert.equal(req.url, '/mcp');
    assert.equal(req.headers.authorization, 'Bearer ' + bearer);
    const { method, id, params } = await readJson(req);
    if (id === undefined) return res.writeHead(202).end();
    const reply = (result: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    if (method === 'initialize') return reply({ protocolVersion: '2025-11-25',
      serverInfo: { name: 'docs', version: '1' }, capabilities: { tools: {} } });
    if (method === 'tools/list') {
      if (!published) return reply({ tools: configured.map(contract) });
      const page = [undefined, 'second', 'third'].indexOf(params?.cursor);
      assert(page >= 0);
      listed.push(pages[page]!);
      return reply({ tools: pages[page]!.map(contract), nextCursor: ['second', 'third'][page] });
    }
    assert.equal(method, 'tools/call');
    received.push(params.name);
    assert.deepEqual(params.arguments, { [params.name + '_key']: 'sample' });
    return reply({ ...mcpText('upstream-' + params.name), structuredContent: { [params.name + '_count']: 1 } });
  });
  // Terminate CONNECT locally. Never resolve a hostname or forward traffic.
  const proxy = createServer().on('connect', (req, socket, head) => {
    assert.equal(req.url, 'docs.invalid:443');
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    upstream.emit('connection', socket);
  });
  const uri = 'http://127.0.0.1:' + await listen(proxy);
  type Call = { name: string; args: object };
  let first: Call[];
  let follow: ((text: string) => Call[]) | undefined;
  const requests: ModelRequest[] = [];
  let turns = 0;
  const tracesReady = () => traces.waitFor(() => traces.spans.filter(span => span.name === 'turn').length === turns);
  const model = createServer(async (req, res) => {
    const request = await readJson(req) as ModelRequest;
    requests.push(request);
    if (requests.length === 1) turns++;
    const calls = requests.length === 1 ? first :
      requests.length === 2 ? follow?.(plainText(request.messages.at(-1)!.content)) : undefined;
    return calls?.length ? streamReply(res, undefined, calls) : streamReply(res, 'OK');
  });
  const run = await piRunner({ ...modelEnv(await listen(model)), ...traces.env, HOMEVIEW_DEFAULT_PRINCIPAL: 'owner',
    HOMEVIEW_PI_SESSION_DIR: dir, HOMEVIEW_MCP_EXPOSURE: 'codemode', CREDENTIALS_DIRECTORY: dir,
    HOMEVIEW_RUNTIME_PROXY: uri, HOMEVIEW_SANDBOX_URL: 'http://127.0.0.1:1',
    HOMEVIEW_SANDBOX_TOKEN: 'fixture-only-sandbox-token-test' });
  const origin = 'https://agent.test';
  const agent = agentServer(run, token, undefined, { defaultPrincipal: 'owner', consoleAuthMode: 'trusted-lan', allowedOrigins: origin });
  const port = await listen(agent);
  t.after(async () => {
    await run.close?.();
    for (const server of [agent, proxy, model]) { server.closeAllConnections(); server.close(); }
    upstream.closeAllConnections();
    await rm(dir, { recursive: true });
  });
  // Keep the real binding, ExternalMcp, proxy transport, scan and Pi registry.
  await run.resources!.mcp.close();
  Object.assign(run.resources!.mcp, { proxy: new ProxyAgent({ uri, requestTls: { ca: cert } }) });
  await run.resources!.submit('mcp.json', { 'mcp.json': JSON.stringify({ servers: { docs: {
    credential: 'docs', tools: configured,
  } } }) }, AbortSignal.timeout(6000));
  published = true;

  const ask = async (calls: Call[], next?: typeof follow) => {
    requests.length = 0;
    first = calls;
    follow = next;
    const response = await fetch('http://127.0.0.1:' + port + '/v1/turn', {
      method: 'POST', headers: { origin, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ ...turn, request: 'chat', text: 'Inspect fixture tools', replyModes: ['text'] }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, 'OK');
    assert(requests[0]!.tools.some(tool => tool.function.name === 'runtime'));
    assert(requests.length >= 2);
    return requests[1]!.messages.slice(-calls.length).map(m => plainText(m.content));
  };
  const discover = (args = {}) => ({ name: 'runtime', args: { action: 'mcp_discover', server: 'docs', ...args } });
  const invoke = (name: string) => ({ name: 'codemode', args: {
    code: 'return await tools.mcp__docs__' + name + '({' + name + '_key: "sample"});',
  } });
  const episodeLog = async () => {
    const root = join(dir, 'episodes', 'owner');
    const files = (await readdir(root)).filter(file => file.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    return readFile(join(root, files[0]!), 'utf8');
  };
  const [ordinary] = await ask([discover()]);
  const report = JSON.parse(ordinary!);
  await t.test('ordinary view follows the Runtime list and both authorized calls reach the server', async t => {
    assert.deepEqual(listed, [...pages, ...pages]); // Startup, then explicit discovery.
    assert.deepEqual(report.visible, allowed);
    assert.deepEqual(report.callable, allowed);
    assert.deepEqual(report.missing, missing);
    assert.equal(report.hiddenCount, 6);
    const saved = (await episodeLog()).trim().split('\n').map(line => JSON.parse(line).message);
    assert(saved.some(message => message?.role === 'assistant' && message.content.some(
      (part: { type: string; arguments?: { action?: string } }) =>
        part.type === 'toolCall' && part.arguments?.action === 'mcp_discover')));
    for (const name of restricted) assert(!ordinary!.includes(name));
    const before = listed.length;
    const rejected = await ask([discover({ url: 'https://other.invalid' }), discover({ credential: 'other' })]);
    assert.match(rejected[0]!, /url: unknown field/);
    assert.match(rejected[1]!, /credential: unknown field/);
    assert.equal(listed.length, before);
    assert.deepEqual(received, []);
    for (const name of allowed) {
      const [result] = await ask([invoke(name)]);
      assert.match(result!, new RegExp('upstream-' + name));
    }
    assert.deepEqual(received, allowed);
    t.diagnostic(JSON.stringify({ pages: listed.slice(-3), visible: report.visible, hidden: report.hiddenCount, missing, received }));
  });
  let expiredId: string;
  await t.test('offered lists eight names and exposes the six individual contracts only this turn', async t => {
    type Item = { id: string; name: string; blockedBy?: string; runtimeAllowed: boolean; callable: boolean };
    const revision = run.resources!.revision();
    const before = listed.length;
    const [text] = await ask([discover({ view: 'offered' })], raw => {
      if (!raw.startsWith('{')) return [];
      const items: Item[] = JSON.parse(raw).items ?? [];
      // Pi persists assistant arguments. Only pass opaque turn-local IDs back.
      return items.filter(item => restricted.includes(item.name)).map(item =>
        discover({ view: 'offered', tool: item.id }));
    });
    const offered = JSON.parse(text!);
    const items: Item[] = offered.items;
    assert.deepEqual(listed.slice(before), pages);
    assert.deepEqual(items.map(item => item.name), listed.slice(before).flat());
    assert.equal(offered.untrusted, true);
    assert.equal(offered.partial, false);
    assert.deepEqual(items.filter(item => item.callable).map(item => item.name), allowed);
    assert.deepEqual(offered.missing, missing);
    const blocked = items.filter(item => !item.callable);
    expiredId = blocked[0]!.id;
    assert.deepEqual(blocked.map(item => item.name), restricted);
    assert.equal(new Set(blocked.map(item => item.id)).size, restricted.length);
    assert.equal(requests.length, 3);
    const details = requests[2]!.messages.slice(-restricted.length);
    blocked.forEach((item, i) => {
      assert.match(item.id, /^[A-Za-z0-9_-]{1,48}$/);
      assert.equal(item.blockedBy, 'runtime');
      assert.equal(item.runtimeAllowed, false);
      const detail = JSON.parse(plainText(details[i]!.content));
      assert.equal(detail.untrusted, true);
      assert.equal(detail.partial, false);
      const { name, description, inputSchema, outputSchema } = detail;
      assert.deepEqual({ name, description, inputSchema, outputSchema }, contract(item.name));
    });
    assert.deepEqual(received, allowed);
    assert.equal(run.resources!.revision(), revision);
    await ask([{ name: 'runtime', args: { action: 'mcp_status', server: 'docs' } }]);
    const log = await episodeLog();
    const receipts = log.trim().split('\n').map(line => JSON.parse(line).message)
      .filter(message => message?.role === 'toolResult' && message.toolName === 'runtime'
        && plainText(message.content).includes('"ephemeral":true'));
    assert.equal(receipts.length, 1 + restricted.length);
    for (const receipt of receipts) {
      assert.deepEqual(Object.keys(JSON.parse(plainText(receipt.content))).sort(), ['ephemeral', 'receipt', 'server', 'view']);
    }
    await tracesReady();
    const artifacts = await readdir(dir, { recursive: true, withFileTypes: true });
    const persisted = await Promise.all(artifacts.filter(file => file.isFile() && file.name !== 'runtime-mcp-docs.json')
      .map(file => readFile(join(file.parentPath, file.name))));
    for (const name of restricted) {
      assert(!log.includes(name));
      assert(!JSON.stringify(requests).includes(name));
      assert(!JSON.stringify(traces.spans).includes(name));
      assert(!persisted.some(data => data.includes(name)));
    }
    assert(!log.includes(bearer));
    assert(!log.includes('Inspect fixture search_v2'));
    assert(!JSON.stringify(requests).includes(bearer));
    assert(!JSON.stringify(traces.spans).includes(bearer));
    assert(!persisted.some(data => data.includes(bearer)));
  });
  await t.test('receipts expire, offered is explicit and service bearers have no runtime access', async () => {
    const before = listed.length;
    const [nested] = await ask([{ name: 'codemode', args: {
      code: 'return await tools.runtime({action:"mcp_discover",server:"docs",view:"offered"});',
    } }]);
    assert.match(nested!, /direct runtime call|does not exist/);
    assert.equal(listed.length, before);
    const failed = await ask([discover({ view: 'offered', tool: expiredId }),
      discover({ action: 'mcp_refresh', view: 'offered' }), discover({ cursor: 'second' }),
      discover({ view: 'offered', server: 'unknown' }), discover({ view: 'offered', tool: 'guessed' })]);
    assert.deepEqual(failed.map(x => JSON.parse(x).error),
      ['unknown_or_expired', 'invalid_view', 'invalid_view', 'unknown_server', 'unknown_or_expired']);
    requests.length = 0;
    first = [];
    follow = undefined;
    const response = await fetch('http://127.0.0.1:' + port + '/v1/turn', {
      method: 'POST', headers: { origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...turn, request: 'chat', text: 'Inspect fixture tools', replyModes: ['text'] }),
    });
    assert.equal(response.status, 200);
    await response.json();
    assert(!requests[0]!.tools.some(tool => tool.function.name === 'runtime'));
    assert.equal(listed.length, before);
    for (const name of restricted) assert(!JSON.stringify(requests).includes(name));
  });
  // Keep the deliberate name guesses out of the preceding history-leak check.
  await t.test('all six unapproved calls fail locally with no upstream calls', async t => {
    const results = await ask(restricted.map(invoke));
    restricted.forEach((name, i) => assert.match(results[i]!, new RegExp('mcp__docs__' + name + ' does not exist')));
    assert.deepEqual(received, allowed);
    for (const action of ['mcp_refresh', 'mcp_reconnect']) {
      const [text] = await ask([discover({ action })]);
      assert.deepEqual(JSON.parse(text!).nextOwnerTurn, allowed);
      const retry = await ask(restricted.map(invoke));
      restricted.forEach((name, i) => assert.match(retry[i]!, new RegExp('mcp__docs__' + name + ' does not exist')));
      assert.deepEqual(received, allowed);
    }
    t.diagnostic(JSON.stringify(Object.fromEntries(restricted.map(name => [name, received.filter(n => n === name).length]))));
  });
  await t.test('retained owner session picks up replacement files, fails closed and recovers without a probe', async () => {
    const status = async () => JSON.parse((await ask([discover({ action: 'mcp_status' })]))[0]!);
    const revision = run.resources!.revision();
    const before = listed.length;
    bearer += '-rotated';
    await rotate();
    await ask([invoke('status')]);
    assert.deepEqual(received, [...allowed, 'status']);
    assert.deepEqual((await status()).callable, allowed);
    assert.deepEqual(listed.slice(before), pages);
    await rotate('{');
    const invalid = await status();
    assert.equal(invalid.error, 'invalid_binding');
    assert.deepEqual(invalid.callable, []);
    assert.deepEqual(invalid.loaded, []);
    await rotate();
    assert.deepEqual((await status()).callable, allowed);
    assert.equal(run.resources!.revision(), revision);
    assert.deepEqual(listed.slice(before), [...pages, ...pages]);
    assert(!(await episodeLog()).includes(bearer));
  });
  await tracesReady();
  for (const name of restricted) assert(!JSON.stringify(traces.spans).includes(name));
  await t.test('an explicit Runtime selection stays restrictive until changed on the same credential', async t => {
    const original = await readFile(binding);
    const draft = { 'mcp.json': JSON.stringify({ servers: { docs: { credential: 'docs', tools: pages.flat() } } }) };
    t.mock.method(run.resources! as any, 'draft', async () => draft);
    const status = discover({ action: 'mcp_status' });
    const [published] = await ask([{ name: 'runtime', args: { action: 'submit', path: 'mcp.json' } }], () => [status]);
    assert.equal(JSON.parse(published!).state, 'active');
    assert.match(plainText(requests[2]!.messages.at(-1)!.content), /next_owner_turn_required/);
    const [result] = await ask([status]);
    assert.deepEqual(JSON.parse(result!).callable, pages.flat());
    await ask([invoke('search_v2')]);
    assert.equal(received.at(-1), 'search_v2');
    assert.deepEqual(await readFile(binding), original);
    await tracesReady();
    assert(!JSON.stringify(traces.spans).includes(bearer));
  });
  await t.test('omitting tools follows the full server including additions and withdrawals without republishing', async () => {
    const original = await readFile(binding);
    const status = discover({ action: 'mcp_status' });
    const draft = { 'mcp.json': JSON.stringify({ servers: { docs: { credential: 'docs' } } }) };
    await run.resources!.submit('mcp.json', draft, AbortSignal.timeout(6000));
    const revision = run.resources!.revision();
    const start = JSON.parse((await ask([status]))[0]!);
    assert.equal(start.configured, 'all');
    assert.deepEqual(start.callable, pages.flat());
    pages[0]![0] = 'new_status';
    const changed = JSON.parse((await ask([discover()]))[0]!);
    assert(!changed.callable.includes('status'));
    assert(!changed.callable.includes('new_status'));
    assert.deepEqual(changed.nextOwnerTurn, pages.flat());
    const before = received.length;
    const [fresh, withdrawn] = await ask([invoke('new_status'), invoke('status')]);
    assert.match(fresh!, /upstream-new_status/);
    assert.match(withdrawn!, /does not exist/);
    assert.deepEqual(received.slice(before), ['new_status']);
    assert.deepEqual(JSON.parse((await ask([status]))[0]!).callable, pages.flat());
    assert.equal(run.resources!.revision(), revision);
    assert.deepEqual(await readFile(binding), original);
  });
});

test('foreground Worker revisions gate stale approvals, link new work and allow inspection and asynchronous cancellation', async t => {
  const calls: string[] = [];
  const task = { env: z.string(), task_id: z.string() };
  const codex = await mcpFixture(t, 'codex', server => {
    server.registerTool('worker_submit', { inputSchema: { env: z.string(), text: z.string(),
      wait_seconds: z.number().optional(), request_key: z.string().optional() } }, args => {
      assert.equal(args.wait_seconds, 0);
      assert.ok(args.request_key);
      calls.push('submit:' + args.text);
      return mcpText(JSON.stringify({ id: args.text, env: args.env, status: 'running' }));
    });
    server.registerTool('worker_task', { inputSchema: { ...task, wait_seconds: z.number() } }, args => {
      calls.push('inspect:' + args.wait_seconds);
      return mcpText(JSON.stringify({ id: args.task_id, status: 'running', thread_id: 'live-thread' }));
    });
    for (const action of ['steer', 'respond', 'cancel']) {
      server.registerTool('worker_' + action, { inputSchema: { ...task, text: z.string().optional() } }, args => {
        calls.push(action);
        return mcpText(JSON.stringify({ id: args.task_id, status: 'running' }));
      });
    }
  });
  const requests: ModelRequest[] = [];
  const selected = { env: 'dev', task_id: 'first' };
  let workId = '';
  const model = createServer(async (req, res) => {
    const input = await readJson(req) as ModelRequest;
    requests.push(input);
    const prompt = latestUser(input);
    const tool = input.messages.at(-1)?.role === 'tool';
    const invoke = (name: string, args: object) => streamReply(res, undefined, [{ name, args }]);
    if (tool) return streamReply(res, plainText(input.messages.at(-1)!.content));
    if (prompt.endsWith('first')) return invoke('mcp__codex__worker_submit', { env: 'dev', text: 'first', wait_seconds: 300 });
    if (prompt.endsWith('change')) return invoke('work_context', { action: 'revise', workId, text: 'read only' });
    if (prompt.endsWith('respond')) return invoke('mcp__codex__worker_respond', selected);
    if (prompt.endsWith('steer')) return invoke('mcp__codex__worker_steer', { ...selected, text: 'read only' });
    if (prompt.endsWith('continue')) return invoke('mcp__codex__worker_submit',
      { env: 'dev', workId, text: 'second', wait_seconds: 300 });
    if (prompt.endsWith('pause')) return invoke('work_context', { action: 'pause', workId, text: 'stop' });
    if (prompt.endsWith('cancel')) return invoke('mcp__codex__worker_cancel', selected);
    return invoke('mcp__codex__worker_task', { ...selected, wait_seconds: 60 });
  });
  t.after(() => model.close());
  const run = await piRunner({ ...modelEnv(await listen(model)), ...codex.env,
    HOMEVIEW_DEFAULT_PRINCIPAL: 'owner', HOMEVIEW_MCP_EXPOSURE: 'direct' });
  const server = agentServer(run, token);
  const port = await listen(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const ask = async (text: string) => (await (await postTurn(port, { request: 'chat', text })).json()).text;
  const record = (id = 'first') => run.automation!.workers.lookup('owner', 'dev', id)!;
  assert.match(await ask('first'), /running/);
  workId = record().workId!;
  assert.ok(workId);
  await ask('change');
  assert.match(await ask('respond'), /mandate changed/);
  await ask('steer');
  assert.equal(record().revision, 1);
  assert.equal(record().steer?.text, 'read only');
  await ask('continue');
  assert.equal(record('second').workId, workId);
  assert.equal(record('second').revision, 1);
  assert.notEqual(record('second').requestId, record().requestId);
  await ask('pause');
  assert.match(await ask('steer'), /mandate changed/);
  assert.match(await ask('continue'), /paused/);
  await ask('cancel');
  assert.equal(record().action, 'cancel');
  assert.equal(record().status, 'running');
  await ask('inspect');
  assert.equal(record().threadId, 'live-thread');
  assert.ok(requests.at(-1)!.messages.some(m => plainText(m.content).includes('"paused":true')));
  assert.deepEqual(calls, ['submit:first', 'steer', 'submit:second', 'cancel', 'inspect:0']);
  assert.equal(run.automation!.latestOutboxSeq('owner'), 0);
});
