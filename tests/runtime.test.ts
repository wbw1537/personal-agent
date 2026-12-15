import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Resources } from '../src/runtime.js';
import { parseResource, paths } from '../src/runtime-files.js';
import { ExternalMcp, mcpFile } from '../src/runtime-mcp.js';
import { ExtensionStore, ExtensionRuntime } from '../src/extensions.js';
import { extensionTools } from '../src/extension-tools.js';
import { turnInput } from '../src/contract.js';

const path = 'skills/sample/SKILL.md';
const skill = (description: string, body = 'Example') => ({
  [path]: '---\nname: sample\ndescription: ' + description + '\n---\n' + body,
});
const signal = new AbortController().signal;
const decide = (r: Resources, req: { id: string; digest: string }, action = 'approve') =>
  r.decide({ id: req.id, digest: req.digest, action });

test('resource approvals are durable, version-bound, single use and constrained by revocable grants', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-resources-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1');
  let store = new ExtensionStore(dir);
  t.after(async () => {
    store.close();
    await mcp.close();
    await rm(dir, { recursive: true });
  });
  let reviews = 0;
  let fail = false;
  const make = () =>
    new Resources(
      'owner',
      store,
      mcp,
      async () => ({}),
      async (diff) => {
        reviews++;
        assert.doesNotMatch(diff, /Example/);
        if (fail) throw Error();
        return true;
      },
      () => true,
    );
  let r = make();
  const draft = skill('One');
  const first = await r.submit(path, draft, signal);
  draft[path] = 'changed after review';
  assert.equal(r.status().pending[0]!.state, 'pending');
  assert.equal(r.snapshot().length, 0);
  store.close();
  store = new ExtensionStore(dir);
  r = make();
  await assert.rejects(decide(r, { ...first, digest: 'a'.repeat(64) }));
  await decide(r, first, 'delegate');
  await assert.rejects(decide(r, first));
  assert.equal((r.snapshot()[0] as any).body, 'Example');
  const second = await r.submit(path, skill('Two'), signal);
  assert.equal(second.state, 'active');
  assert.equal(second.reason, 'auto');
  assert.equal(reviews, 1);
  const unsafe = await r.submit(path, skill('Two', 'New workflow'), signal);
  assert.equal(unsafe.state, 'pending');
  assert.equal(reviews, 1);
  await decide(r, unsafe, 'reject');
  await assert.rejects(decide(r, unsafe));
  fail = true;
  const uncertain = await r.submit(path, skill('Three'), signal);
  assert.equal(uncertain.state, 'pending');
  await decide(r, second, 'revoke');
  await assert.rejects(decide(r, uncertain));
  const third = await r.submit(path, skill('Four'), signal);
  assert.equal(third.state, 'pending');
  await decide(r, third);
  const tool = r.tool(() => signal);
  await tool.execute('rollback', { action: 'rollback', path }, signal, undefined, {} as never);
  const pending = r.status().pending[0]!;
  await decide(r, pending);
  assert.equal((r.snapshot()[0] as any).description, 'Two');
  assert.equal(reviews, 2);
  const expiring = await r.submit(path, skill('Five'), signal);
  store.db.prepare('UPDATE runtime_changes SET expires=0 WHERE id=?').run(expiring.id);
  await assert.rejects(decide(r, expiring));
  const forged = turnInput.safeParse({ version: 1, sessionId: 'x', request: 'chat', text: 'yes', runtimeOwner: true });
  assert.equal(forged.success, false);
});

test('published extensions use isolated tests, transactional activation and no model-provided bypass', async (t) => {
  const store = new ExtensionStore();
  const mcp = new ExternalMcp('/does-not-exist', 'http://127.0.0.1:1');
  t.after(async () => {
    store.close();
    await mcp.close();
  });
  const r = new Resources(
    'owner',
    store,
    mcp,
    async () => ({}),
    async () => true,
    () => true,
  );
  const key = 'extensions/test';
  const draft = (code: string) => ({
    [key + '/manifest.json']: JSON.stringify({ kind: 'tool', description: 'example', allowedTools: [] }),
    [key + '/handler.js']: code,
  });
  const initial = await r.submit(key, draft('return 42;'), signal);
  await decide(r, initial);
  const runtime = new ExtensionRuntime(store, async () => assert.fail(), 'UTC');
  const call = () => runtime.execute({ principal: 'owner', extensionId: 'test', caller: 'tool', signal });
  assert.equal((await call()).value, 42);
  const broken = await r.submit(key, draft('throw Error("bad");'), signal);
  await assert.rejects(decide(r, broken));
  assert.equal((await call()).value, 42);
  const manage = extensionTools({
    runtime,
    managed: true,
    principal: 'owner',
    automation: {} as never,
    canMutate: () => true,
    signalForTurn: () => signal,
  })[0]!;
  for (const action of ['activate', 'rollback', 'save', 'enable', 'delete']) {
    const blocked = await manage.execute(
      'x',
      { action, id: 'test', confirmPrivileged: true } as never,
      signal,
      undefined,
      {} as never,
    );
    assert.equal((blocked as any).isError, true);
  }
});

test('strict files, isolated endpoint credentials, tool boundaries and HTTPS only', async (t) => {
  for (const key of ['../mcp.json', 'agents/../../escape.json', 'extensions/../../etc', 'skills/a/.env'])
    assert.throws(() => paths(key));
  assert.throws(() => parseResource(path, { [path]: 'bad' }));
  const dir = await mkdtemp(join(tmpdir(), 'pa-bindings-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1');
  t.after(async () => {
    await mcp.close();
    await rm(dir, { recursive: true });
  });
  await writeFile(
    join(dir, 'runtime-mcp-demo.json'),
    JSON.stringify({
      url: 'https://example.com/mcp',
      tools: ['read'],
      token: 'fixture-only-placeholder',
    }),
    { mode: 0o400 },
  );
  const spec = { tools: ['read'], enabled: true, timeoutSeconds: 15 };
  assert.equal(mcp.resolve('demo', { ...spec, credential: 'demo' }).url, 'https://example.com/mcp');
  assert.throws(() => mcp.resolve('demo', { ...spec, url: 'https://other.test/' }));
  assert.throws(() => mcp.resolve('demo', { ...spec, credential: 'demo', tools: ['write'] }));
  for (const url of [
    'http://test.test',
    'https://127.0.0.1',
    'https://foo.lan',
    'https://user@example.com',
    'https://example.org/?t=x',
    'https://example.org:4443/',
  ])
    assert.throws(() => mcpFile.parse({ servers: { x: { url, ...spec } } }));
  assert.throws(() => mcpFile.parse({ servers: { ha: { ...spec, url: 'https://example.com/' } } }));
  assert.throws(() => mcpFile.parse({ servers: { x: { ...spec, url: 'https://example.com/', credential: 'demo' } } }));
});

test('owner input is separate from snapshots, bound to URL and tool scope, and never sent to review', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-secrets-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1', dir);
  const store = new ExtensionStore();
  t.after(async () => {
    store.close();
    await mcp.close();
    await rm(dir, { recursive: true });
  });
  const reviews: string[] = [];
  const r = new Resources(
    'owner',
    store,
    mcp,
    async () => ({}),
    async (diff) => {
      reviews.push(diff);
      return true;
    },
    () => true,
  );
  t.mock.method(mcp, 'verify', async () => []);
  const spec = {
    url: 'https://example.org/mcp',
    tools: ['read'],
    auth: 'bearer' as const,
    timeoutSeconds: 15,
    enabled: true,
  };
  const files = (patch: object) => ({ 'mcp.json': JSON.stringify({ servers: { demo: { ...spec, ...patch } } }) });
  const p = await r.submit('mcp.json', files({}), signal);
  assert.equal(r.status(true).pending[0]?.required?.[0]?.url, spec.url);
  const token = 'temporary-fixture-only-value';
  await r.decide({ id: p.id, digest: p.digest, action: 'delegate', tokens: { demo: token } });
  assert.equal(mcp.resolve('demo', spec).token, token);
  assert.equal(mcp.resolve('demo', { ...spec, url: 'https://other.example/api' }).token, undefined);
  assert.equal(mcp.resolve('demo', { ...spec, tools: ['write'] }).token, undefined);
  assert.equal((await r.submit('mcp.json', files({ timeoutSeconds: 20 }), signal)).state, 'active');
  assert.equal((await r.submit('mcp.json', files({ tools: ['write'] }), signal)).state, 'pending');
  assert.equal(reviews.length, 1);
  assert.doesNotMatch(JSON.stringify(reviews), /example|fixture/);
  assert.equal(
    JSON.stringify([r.status(true), r.snapshot(), store.db.prepare('SELECT * FROM runtime_changes').all()]).includes(
      token,
    ),
    false,
  );
});
