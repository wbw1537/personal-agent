import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Attachments, type ImportAttachment } from '../src/attachments.js';
import { downloadEmailAttachment, emailFetch } from '../src/email-download.js';
import { McpContracts, McpRegistry } from '../src/mcp-registry.js';
import { loadMcpConfigFromEnv, McpInvoker } from '../src/mcp.js';
import { ExternalMcp } from '../src/runtime-mcp.js';
import { maxImageBytes } from '../src/turn-images.js';

const name = 'mcp__email__attachments';
const request = { action: 'download', filename: '账单 (1).zip', uid: 42, folder: 'INBOX', account: 'fixture' };
const endpoint = 'https://email.invalid/mcp';
const fixture = { HOMEVIEW_MCP_EMAIL_URL: endpoint, HOMEVIEW_MCP_EMAIL_TOKEN: 'only-a-test' };
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

// Model the installed server, including its second copy under file.blob
// and the pretty-printed text mirror of the entire result.
function result(filename: string, data: Buffer) {
  const content_base64 = data.toString('base64');
  const body = { ...request, filename, size: data.length, content_base64,
    file: { name: filename, sizeBytes: data.length, blob: content_base64 } };
  return { content: [{ type: 'text', text: '<untrusted_email_content> ' + JSON.stringify(body, null, 2)
    + ' </untrusted_email_content>' }], structuredContent: { ...body, _untrusted_source: 'email' } };
}

function reply(id: number, result: unknown, sse: boolean, step = 16381) {
  const text = JSON.stringify({ jsonrpc: '2.0', id, result });
  const bytes = Buffer.from(sse ? 'event: message\r\ndata: ' + text + '\r\n\r\n' : text);
  let at = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, at += step));
    },
  }), { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json', 'content-length': String(bytes.length) } });
}

async function setup(t: TestContext, save: ImportAttachment | null) {
  const controller = new AbortController();
  const state = { data: Buffer.alloc(381192, 87), calls: 0, started: 0, sse: true, mode: 'ok', step: 16381 };
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { method, id, params } = JSON.parse(String(init.body));
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === 'initialize') {
      state.started++;
      return reply(id, { protocolVersion: '2025-11-25', serverInfo: { name: 'local', version: '1' },
        capabilities: { tools: {} } }, false);
    }
    if (method === 'tools/list') return reply(id, { tools: ['attachments', 'messages', 'folders', 'config', 'help']
      .map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) }, false);
    assert.equal(method, 'tools/call');
    state.calls++;
    if (params.arguments.action === 'list') return reply(id, { content: [{ type: 'text', text: 'inventory' }] }, false);
    const payload = result(params.arguments.filename, params.arguments.filename === 'b.txt' ? Buffer.from('second') : state.data);
    if (state.mode === 'name') payload.structuredContent.filename = 'other.zip';
    if (state.mode === 'size') payload.structuredContent.size++;
    if (state.mode === 'uid') payload.structuredContent.uid++;
    if (state.mode === 'folder') payload.structuredContent.folder = 'other';
    if (state.mode === 'envelope') payload.content[0]!.text += 'x'.repeat(1_000_000);
    if (state.mode === 'encoding') payload.structuredContent.content_base64 = 'ab==';
    if (state.mode === 'http') return new Response(null, { status: 403 });
    return reply(id, payload, state.sse, state.step);
  });
  const { config } = await loadMcpConfigFromEnv(fixture);
  const db = new DatabaseSync(':memory:');
  const external = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  const invoker = new McpInvoker(config);
  const registry = new McpRegistry(config, external, undefined, new McpContracts(db, 'fixture'),
    () => controller.signal, new Map(), undefined, [], save);
  const listeners = new Map<string, Function[]>();
  const tools = new Map<string, ToolDefinition>();
  await registry.extension({
    on(n: string, f: Function) { listeners.set(n, [...(listeners.get(n) ?? []), f]); },
    registerTool(t: ToolDefinition) { tools.set(t.name, t); },
    getAllTools: () => [...tools.values()], getActiveTools: () => [], getPendingNamespaces: () => [],
  } as never);
  async function emit(n: string) {
    for (const f of listeners.get(n) ?? []) await f({ systemPromptOptions: { sections: {} } });
  }
  t.after(async () => { await emit('session_shutdown'); await invoker.close(); await external.close(); db.close(); });
  await emit('session_start');
  await emit('before_agent_start');
  const owner = (args: object = request) => tools.get(name)!.execute('fixture', args, controller.signal, undefined, undefined as never);
  const headless = (args: object = request) => invoker.call(name, args, controller.signal, save);
  const status = () => registry.manage('mcp_status', 'email');
  return { state, owner, headless, status, controller };
}

test('email download extracts the exact original for both SDKs without exposing any copy to Pi or scripts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-mail-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const received = new Map<string, string>();
  const storage = new Attachments(dir, async (file, bytes) => {
    received.set(file.id, digest(bytes));
    return { ...file, sandboxPath: '/workspace/attachments/' + file.id + '/example.zip' };
  });
  const { owner, headless, state, status } = await setup(t, storage.importer('owner'));
  for (const sse of [true, false]) {
    state.sse = sse;
    for (const call of [owner, headless]) {
      const envelope = await call() as { structuredContent: Record<string, unknown> };
      const parsed = (call === owner ? envelope.structuredContent.structuredContent : envelope.structuredContent) as
        { id: string; name: string; size: number; sandboxPath: string };
      assert.equal(parsed.name, request.filename);
      assert.equal(parsed.size, state.data.length);
      assert.match(parsed.sandboxPath, /^\/workspace\/attachments\//);
      assert.equal(received.get(parsed.id), digest(state.data));
      assert.deepEqual(await readFile(join(dir, '.attachments', 'owner', parsed.id)), state.data);
      assert.equal((await storage.imported('owner', parsed.id))?.id, parsed.id);
      assert.equal(await storage.imported('other', parsed.id), undefined);
      assert.doesNotMatch(JSON.stringify(envelope), /content_base64|blob|V1dXV1dX|only-a-test/);
      assert.ok(JSON.stringify(envelope).length < 1600);
    }
  }
  assert.equal(received.size, 4);
  assert.equal(state.calls, 4);
  assert.equal((await status()).callable.length, 5);
  assert.equal(state.started, 2);
});

test('split headers, UTF-8 filenames, parallel bodies, absent sandbox and invalid results stay local to the download', async t => {
  const files = new Map<string, string>();
  const { owner, state, status } = await setup(t, async (name, data) => {
    files.set(name, data.toString());
    return { id: 'local', name, size: data.length, sandboxError: 'unavailable' };
  });
  state.data = Buffer.from('small');
  state.step = 1;
  const a = owner();
  const b = owner({ ...request, filename: 'b.txt' });
  const both = await Promise.all([a, b]);
  assert.equal(files.get(request.filename), 'small');
  assert.equal(files.get('b.txt'), 'second');
  assert.match(JSON.stringify(both), /sandboxError/);
  for (state.mode of ['name', 'size', 'encoding', 'uid', 'folder']) {
    await assert.rejects(owner(), /Invalid email attachment/);
    assert.equal((await status()).callable.length, 5);
  }
  await assert.rejects(owner({ ...request, filename: '../never' }), /Invalid attachment filename/);
  assert.equal(state.calls, 7);
  assert.match(JSON.stringify(await owner({ ...request, action: 'list' })), /inventory/);
  state.mode = 'http';
  await assert.rejects(owner(), /MCP call failed/);
  assert.equal((await status()).error, 'authorization');
});

test('excessive metadata and storage failures do not replay, expose paths or retire the email catalog', { timeout: 5000 }, async t => {
  const { owner, state, status, headless } = await setup(t, async () => { throw Error('/private/storage/problem'); });
  state.data = Buffer.from('tiny');
  for (const call of [owner, headless]) {
    for (state.sse of [true, false]) {
      state.mode = 'envelope';
      await assert.rejects(call(), /Invalid email attachment/);
      state.mode = 'ok';
      await assert.rejects(call(), { message: 'Email attachment storage unavailable.' });
      assert.equal((await status()).callable.length, 5);
    }
  }
  assert.equal(state.calls, 8);
  assert.equal(state.started, 2);
});

test('unscoped callers cannot download or persist email files', async t => {
  const { owner, headless, state } = await setup(t, null);
  for (const call of [owner, headless]) await assert.rejects(call(), /unavailable for this principal/);
  assert.equal(state.calls, 0);
});

test('email file size limit and cancellation do not publish partial originals', async t => {
  let saved = 0;
  const save: ImportAttachment = async (name, bytes) => {
    saved++;
    assert.equal(bytes.length, maxImageBytes);
    return { id: 'local', name, size: bytes.length };
  };
  const caller = new AbortController();
  let size = maxImageBytes + 1;
  let abort = false;
  t.mock.method(globalThis, 'fetch', async () => {
    // Generate the large response lazily. Neither test nor client needs to
    // materialize a 100+ MiB JSON string.
    const head = JSON.stringify({ ...request, size, content_base64: '' }).slice(0, -2);
    let remaining = size;
    return new Response(new ReadableStream({
      start(out) { out.enqueue(Buffer.from('{"structuredContent":' + head)); },
      pull(out) {
        if (abort) caller.abort();
        if (!remaining) { out.enqueue(Buffer.from('"}}')); out.close(); return; }
        const n = Math.min(remaining, 49152);
        remaining -= n;
        out.enqueue(Buffer.from(Buffer.alloc(n, 6).toString('base64')));
      },
    }), { headers: { 'content-type': 'application/json' } });
  });
  const send = () => downloadEmailAttachment(request, save, caller.signal, async () =>
    (await emailFetch(endpoint, { method: 'POST', body: JSON.stringify({ method: 'tools/call',
      params: { name: 'attachments', arguments: request } }) })).json());
  await assert.rejects(send(), /20 MiB/);
  assert.equal(saved, 0);
  size--;
  await send();
  abort = true;
  await assert.rejects(send());
  assert.equal(saved, 1);
});
