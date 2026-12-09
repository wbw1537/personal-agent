import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createSandboxServer } from '../sandbox/agent-sandbox/server.mjs';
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
