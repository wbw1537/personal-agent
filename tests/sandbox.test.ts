import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSandboxServer } from '../sandbox/agent-sandbox/server.mjs';
import { memoryNotePath, memorySourcesFromEnv } from '../src/memory-sources.js';
import { sandboxBashOperations, sandboxToolFromEnv } from '../src/sandbox.js';

const token = 'fixture-sandbox-exec-token';

async function sandbox(t: TestContext, concurrency?: number) {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-sandbox-test-'));
  const workspace = join(directory, 'workspace');
  await mkdir(workspace);
  const server = await createSandboxServer({ workspace, token, concurrency, env: {
    SANDBOX_EXEC_TOKEN: token, CREDENTIALS_DIRECTORY: '/credential-fixture',
    HOMEVIEW_WEB_SEARCH_API_KEY: 'search-fixture-key', PATH: '/usr/bin:/bin', HTTP_PROXY: 'http://proxy:3128',
    HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: 'fixture.test',
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  const exec = (body: object, bearer = token, signal?: AbortSignal) => fetch(base + '/v1/exec', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer && { Authorization: 'Bearer ' + bearer }) },
    body: JSON.stringify(body), signal,
  });
  return { base, exec, directory, workspace };
}

test('Sandbox authenticates exec, validates real cwd and passes a minimal child environment', async t => {
  const { base, exec, directory, workspace } = await sandbox(t);
  assert.deepEqual(await (await fetch(base + '/healthz')).json(), { status: 'ready' });
  for (const denied of ['', 'wrong-but-long-enough-token']) {
    assert.equal((await exec({ command: 'true' }, denied)).status, 401);
  }
  await mkdir(join(workspace, 'nested'));
  await symlink(directory, join(workspace, 'outside'));
  for (const cwd of ['..', '/tmp', 'outside']) {
    assert.equal((await exec({ command: 'pwd', cwd })).status, 400);
  }
  for (const body of [{ command: '' }, { command: 'x'.repeat(16_385) }, { command: 'x\0y' },
    { command: 'true', timeoutSeconds: 0 }, { command: 'true', timeoutSeconds: 181 }]) {
    assert.equal((await exec(body)).status, 400);
  }
  assert.equal((await exec({ command: 'true', timeoutSeconds: 180 })).status, 200);
  const response = await exec({ cwd: 'nested', command: [
    'pwd', 'printf "%s\\n" "$HOME" "$TMPDIR" "$HTTP_PROXY" "$http_proxy" "$HTTPS_PROXY" "$NO_PROXY"',
    'test -z "${SANDBOX_EXEC_TOKEN+x}${CREDENTIALS_DIRECTORY+x}${HOMEVIEW_WEB_SEARCH_API_KEY+x}"',
  ].join('; ') });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.equal(result.output, [join(workspace, 'nested'), workspace, '/tmp', 'http://proxy:3128',
    'http://proxy:3128', 'http://proxy:3128', 'fixture.test', ''].join('\n'));
  assert.ok(result.durationMs >= 0);
  assert.equal((await (await exec({ command: 'exit 27' })).json()).exitCode, 27);
});

test('Sandbox kills process groups on timeout and disconnect and releases its concurrency slot', { timeout: 6500 }, async t => {
  const { exec, workspace } = await sandbox(t, 1);
  const result = await (await exec({ command: '(sleep 1.5; touch survived-timeout) & wait', timeoutSeconds: 1 })).json();
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 137);
  assert.ok(result.durationMs >= 900 && result.durationMs < 2000);
  const disconnect = new AbortController();
  const request = exec({ command: 'touch started; (sleep 1.5; touch survived-disconnect) & wait' }, token, disconnect.signal);
  const outcome = assert.rejects(request, { name: 'AbortError' });
  const started = join(workspace, 'started');
  let running = false;
  for (let i = 0; i < 50 && !running; i++) {
    running = await access(started).then(() => true, () => false);
    if (!running) await wait(10);
  }
  assert.equal(running, true);
  assert.equal((await exec({ command: 'true' })).status, 429);
  disconnect.abort();
  await outcome;
  let response: Response | undefined;
  for (let i = 0; i < 30 && response?.status !== 200; i++) {
    await wait(10);
    response = await exec({ command: 'true' });
  }
  assert.equal(response?.status, 200);
  await wait(1550);
  for (const marker of ['survived-timeout', 'survived-disconnect']) {
    await assert.rejects(access(join(workspace, marker)), { code: 'ENOENT' });
  }
});

test('Sandbox bounds combined output and the Pi BashOperations adapter streams the daemon result', async t => {
  const { base, exec, workspace } = await sandbox(t);
  const large = await (await exec({ command: 'printf "%40000s" x; printf "%40000s" y >&2' })).json();
  assert.equal(large.truncated, true);
  assert.equal(Buffer.byteLength(large.output), 64 * 1024);
  const adapter = sandboxBashOperations(new URL(base + '/v1/exec'), token);
  const output: Buffer[] = [];
  const result = await adapter.exec('printf via-adapter; exit 17', workspace, {
    timeout: 3, onData: chunk => output.push(chunk),
  });
  assert.equal(result.exitCode, 17);
  assert.equal(Buffer.concat(output).toString(), 'via-adapter');
  assert.equal(await sandboxToolFromEnv({}), undefined);
  for (const address of ['http://external.example:4183', 'file:///workspace', 'https://user@host.test', 'https://host.test?']) {
    await assert.rejects(sandboxToolFromEnv({ HOMEVIEW_SANDBOX_URL: address }), /Invalid HOMEVIEW_SANDBOX_URL/);
  }
});

const noGraph = { hasServer: () => false, call: async () => assert.fail('Unexpected MCP call') };
const active = new AbortController().signal;

async function memorySandbox(t: TestContext) {
  const { base, workspace } = await sandbox(t);
  const { notes } = await memorySourcesFromEnv({ HOMEVIEW_SANDBOX_URL: base, HOMEVIEW_SANDBOX_TOKEN: token }, noGraph);
  assert.ok(notes);
  return { notes, base, workspace, root: join(workspace, 'memory') };
}

test('Memory Notes authenticate, use literal queries and reject stale or racing writes', async t => {
  const { notes, base, root, workspace } = await memorySandbox(t);
  assert.equal((await fetch(base + '/v1/memory', { method: 'POST', body: '{}' })).status, 401);
  assert.deepEqual(await notes.search('', active), { hits: [], truncated: false });
  await assert.rejects(notes.read('camera.md', active), { code: 'ENOENT' });
  const path = 'camera.md';
  const text = '# 设备\n旅行镜头 Prime $(touch BAD)';
  const initial = await notes.write(path, text, null, active);
  assert.deepEqual(await notes.read(path, active), { ...initial, text });
  await assert.rejects(notes.write(path, 'stale create', null, active), { code: 'EEXIST' });
  assert.deepEqual(await notes.search('镜头 prime', active), { hits: [{ path, text, line: 2 }], truncated: false });
  assert.deepEqual(await notes.search('.*', active), { hits: [], truncated: false });
  await notes.search('$(touch BAD)', active);
  await assert.rejects(access(join(workspace, 'BAD')), { code: 'ENOENT' });
  const results = await Promise.allSettled(['first', 'second'].map(newText => notes.write(path, newText, initial.revision, active)));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const current = await notes.read(path, active);
  assert.ok(['first', 'second'].includes(current.text));
  await assert.rejects(notes.write(path, 'stale', initial.revision, active), { code: 'EEXIST' });
  await assert.rejects(notes.write(path, 'x'.repeat(16385), current.revision, active));
  await assert.rejects(notes.write(path, 'aborted', current.revision, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(await readFile(join(root, path), 'utf8'), current.text);
});

test('Memory Notes refuse escapes and links, page Unicode and bound search results', async t => {
  const { notes, workspace, root } = await memorySandbox(t);
  const outside = join(workspace, 'outside.md');
  await writeFile(outside, 'private');
  await symlink(workspace, root);
  await assert.rejects(notes.read('outside.md', active));
  await assert.rejects(notes.write('new.md', 'attempted', null, active));
  await assert.rejects(notes.search('', active));
  await rm(root);
  await mkdir(join(root, 'nested'), { recursive: true });
  await symlink(workspace, join(root, 'other'));
  await symlink(outside, join(root, 'secret.md'));
  await link(outside, join(root, 'hard.md'));
  for (const path of ['../outside.md', '/outside.md', '.hidden.md', 'a/../outside.md', 'a\\b.md', 'secret.md', 'hard.md',
    'other/outside.md', 'foo.js', '雪'.repeat(90) + '.md']) {
    if (!['secret.md', 'hard.md', 'other/outside.md'].includes(path)) assert.equal(memoryNotePath.safeParse(path).success, false);
    await assert.rejects(notes.read(path, active));
    await assert.rejects(notes.write(path, 'attempted', null, active));
  }
  assert.equal(await readFile(outside, 'utf8'), 'private');
  assert.deepEqual((await notes.search('private', active)).hits, []);
  const path = 'nested/photo.md';
  assert.equal(memoryNotePath.parse(path), path);
  const text = 'x'.repeat(16383) + '🏔雪鞋';
  await writeFile(join(root, path), text);
  const page = await notes.read(path, active);
  assert.equal(page.nextOffset, 16383);
  const tail = await notes.read(path, active, page.nextOffset);
  assert.equal(page.text + tail.text, text);
  assert.equal(tail.nextOffset, undefined);
  assert.equal(page.revision, tail.revision);
  await assert.rejects(notes.write(path, 'replacement', page.revision, active), { code: 'EEXIST' });
  assert.equal((await notes.search('雪鞋', active)).hits[0]?.path, path);
  for (let i = 0; i < 21; i++) await writeFile(join(root, i + '.md'), 'notes');
  const results = await notes.search('notes', active);
  assert.equal(results.hits.length, 20);
  assert.equal(results.truncated, true);
});

test('Memory graph uses only Knowledge reads, bounds evidence and respects cancellation', async () => {
  assert.deepEqual(await memorySourcesFromEnv({}, noGraph), {});
  const calls: string[] = [];
  const { graph } = await memorySourcesFromEnv({}, {
    hasServer: name => name === 'knowledge',
    async call(name, args, signal) {
      calls.push(name);
      if (signal !== active) return new Promise(() => {});
      if (!args) return { isError: true, content: [{ type: 'text', text: 'private' }] };
      return { content: [{ type: 'text', text: 'x'.repeat(9000) }] };
    },
  });
  assert.ok(graph);
  for (const op of ['resolve', 'query', 'traverse'] as const) {
    const result = await graph(op, {}, active);
    assert.equal(result.text.length, 8192);
    assert.equal(result.truncated, true);
  }
  await assert.rejects(graph('mutate' as never, {}, active));
  await assert.rejects(graph('resolve', {}, AbortSignal.abort()), { name: 'AbortError' });
  assert.deepEqual(calls, ['mcp__knowledge__knowledge_resolve', 'mcp__knowledge__knowledge_query', 'mcp__knowledge__knowledge_traverse']);
  await assert.rejects(graph('query', null as never, active), /^Error: Knowledge Graph unavailable/);
  const controller = new AbortController();
  const waiting = graph('resolve', {}, controller.signal);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
});
