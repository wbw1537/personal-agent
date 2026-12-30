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
import { turnInput, type ModelSettings } from '../src/contract.js';

const models = {
  settings: { default: { model: 'text' } }, configuredModels: [], configuredPresets: [],
  validateChoice(model: string) { if (model !== 'text') throw Error('Unknown model'); },
  setSettings() {},
};
const path = 'skills/sample/SKILL.md';
const skill = (description: string, body = 'Example') => ({
  [path]: '---\nname: sample\ndescription: ' + description + '\n---\n' + body,
});
const signal = new AbortController().signal;
test('only the previous subscription template migrates and an explicit rollback survives restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-trigger-upgrade-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1');
  const store = new ExtensionStore(dir);
  t.after(async () => { store.close(); await mcp.close(); await rm(dir, { recursive: true }); });
  const old: ModelSettings = {
    default: { model: 'chatgpt/gpt-6.3-astra', thinking: 'high' },
    overrides: { voice: { model: 'deepseek/deepseek-flash', thinking: 'off' },
      trigger: { model: 'deepseek/deepseek-flash', thinking: 'high' } },
  };
  const subscriptionBackground = { model: 'chatgpt/gpt-6-luna', thinking: 'high' } as const;
  const open = (owner: string, initial: ModelSettings, enabled = true) => {
    let settings = initial;
    return new Resources(owner, store, mcp, async () => ({}), {
      ...models, get settings() { return settings; }, setSettings(value) { settings = value; }, validateChoice() {},
      ...(enabled && { subscriptionBackground }),
    });
  };
  assert.deepEqual(open('owner', old, false).status().models, old);
  const migrated = open('owner', models.settings);
  const next = { ...old, overrides: { ...old.overrides, trigger: subscriptionBackground } };
  assert.deepEqual(migrated.status().models, next);
  assert.deepEqual(open('owner', models.settings).status().models, next);
  const rollback = await migrated.tool(() => signal).execute('r', { action: 'rollback', path: 'models.json' },
    signal, undefined, {} as never);
  assert.equal(rollback.isError, undefined);
  assert.deepEqual(open('owner', models.settings).status().models, old);
  const custom = { ...old, overrides: { ...old.overrides, subagent: { model: 'text' } } };
  assert.deepEqual(open('other', custom).status().models, custom);
});

test('check does not publish, submit is immediate and durable, rollback restores the previous version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-resources-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1');
  let store = new ExtensionStore(dir);
  t.after(async () => {
    store.close();
    await mcp.close();
    await rm(dir, { recursive: true });
  });
  const draft = skill('One');
  const make = () => new Resources('owner', store, mcp, async () => draft, models);
  let r = make();
  const invoke = async (action: string, allowed = true) => {
    const reply = await r.tool(() => allowed ? signal : undefined)
      .execute('call', { action, path }, signal, undefined, {} as never);
    return JSON.parse(reply.content[0]!.text);
  };
  assert.equal(typeof (await invoke('submit', false)).error, 'string');
  assert.equal((await invoke('check')).valid, true);
  assert.deepEqual(r.snapshot().map(x => x.kind), ['formats', 'models']);
  const initial = await invoke('submit');
  assert.equal(initial.state, 'active');
  assert.deepEqual(await invoke('submit'), initial);
  draft[path] = 'changed later';
  assert.equal(typeof (await invoke('submit')).error, 'string');
  assert.deepEqual(await invoke('read'), skill('One'));
  await r.submit(path, skill('Two'), signal);
  store.close();
  store = new ExtensionStore(dir);
  r = make();
  assert.deepEqual(await invoke('read'), skill('Two'));
  assert.equal((await invoke('rollback')).state, 'active');
  assert.deepEqual(await invoke('read'), skill('One'));
  const role = 'agents/reader.json';
  const files = (spec: object) => ({ [role]: JSON.stringify({ description:'Read', instructions:'Read', allowedTools:[], ...spec }) });
  await assert.rejects(r.submit(role, files({ model:'missing' }), signal), /Unknown model/);
  await assert.rejects(r.submit(role, files({ skills:['missing'] }), signal), /Unknown skill/);
  assert.equal((await r.submit(role, files({ skills:['sample'] }), signal)).state, 'active');
  assert.equal(turnInput.safeParse({ version: 1, sessionId: 'x', request: 'chat', text: 'yes', runtimeOwner: true }).success, false);
});

test('one-time migration imports only published versions and keeps rollback history', async t => {
  const store = new ExtensionStore();
  const mcp = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  t.after(async () => { store.close(); await mcp.close(); });
  store.db.exec(`CREATE TABLE runtime_changes(id TEXT, principal TEXT, path TEXT, files TEXT,
    created INTEGER, state TEXT, delegated INTEGER)`);
  for (const state of ['previous','active','pending','rejected','failed']) {
    store.db.prepare("INSERT INTO runtime_changes VALUES(?,'owner',?,?,1,?,1)")
      .run(state, path, JSON.stringify(skill(state)), state);
  }
  const make = () => new Resources('owner', store, mcp, async () => ({}), models);
  const r = make();
  assert.deepEqual(r.status().active.filter(v => v.path === path).map(v => v.id), ['active']);
  assert.deepEqual(r.status().recent.map(v => v.id), ['previous']);
  assert.equal('pending' in r.status(), false);
  await r.tool(() => signal).execute('call', { action:'rollback', path }, signal, undefined, {} as never);
  assert.equal((make().snapshot().find(x => x.kind === 'skill')!).description, 'previous');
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
    models,
  );
  const key = 'extensions/test';
  const draft = (code: string) => ({
    [key + '/manifest.json']: JSON.stringify({ kind: 'tool', description: 'example', allowedTools: [] }),
    [key + '/handler.js']: code,
  });
  await r.submit(key, draft('return 42;'), signal);
  const runtime = new ExtensionRuntime(store, async () => assert.fail(), 'UTC');
  const call = () => runtime.execute({ principal: 'owner', extensionId: 'test', caller: 'tool', signal });
  assert.equal((await call()).value, 42);
  await assert.rejects(r.submit(key, draft('throw Error("bad");'), signal));
  assert.equal((await call()).value, 42);
  await r.submit(key, draft('return 43;'), signal);
  assert.equal((await call()).value, 43);
  await r.tool(() => signal).execute('call', { action:'rollback', path:key }, signal, undefined, {} as never);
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
      { action, id: 'test' } as never,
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
  const file = join(dir, 'runtime-mcp-demo.json');
  const binding = { url: 'https://example.com/mcp', token: 'fixture-only-placeholder' };
  const spec = { tools: ['read'], enabled: true, timeoutSeconds: 15 };
  await writeFile(file, '', { mode: 0o600 });
  assert.throws(() => mcp.setCredential({ id: 'demo', ...binding }));
  await writeFile(file, JSON.stringify({ ...binding, tools: ['read'] }));
  assert.throws(() => mcp.resolve('demo', { credential: 'demo' })); // Migrate old grants explicitly.
  await writeFile(file, JSON.stringify(binding));
  assert.equal(mcp.resolve('demo', { ...spec, credential: 'demo' }).url, 'https://example.com/mcp');
  assert.throws(() => mcp.resolve('demo', { ...spec, url: 'https://other.test/' }));
  assert.throws(() => mcp.setCredential({ id: 'demo', ...binding }));
  assert.throws(() => mcp.resolve('demo', { credential: 'other' }));
  assert.deepEqual(mcp.resolve('demo', { credential: 'demo' }), binding);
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

test('Console tokens follow the exact server and URL across tool changes, outside history', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'runtime-secrets-'));
  const mcp = new ExternalMcp(dir, 'http://127.0.0.1:1', dir);
  const store = new ExtensionStore();
  t.after(async () => {
    store.close();
    await mcp.close();
    await rm(dir, { recursive: true });
  });
  const r = new Resources('owner', store, mcp, async () => ({}), models);
  t.mock.method(mcp, 'verify', async () => []);
  const spec = {
    url: 'https://example.org/mcp',
    tools: ['read'],
    auth: 'bearer' as const,
    timeoutSeconds: 15,
    enabled: true,
  };
  const files = (patch: object) => ({ 'mcp.json': JSON.stringify({ servers: { demo: { ...spec, ...patch } } }) });
  await assert.rejects(r.submit('mcp.json', files({}), signal));
  assert.deepEqual(r.snapshot().map(x => x.kind), ['formats', 'models']);
  const token = 'temporary-fixture-only-value';
  const revision = r.revision();
  mcp.setCredential({ id:'demo', url:spec.url, token });
  assert.equal(revision, r.revision());
  assert.deepEqual(r.snapshot().map(x => x.kind), ['formats', 'models']);
  assert.equal(mcp.resolve('demo', spec).token, token);
  assert.equal(mcp.resolve('demo', { ...spec, url: 'https://other.example/api' }).token, undefined);
  assert.equal(mcp.resolve('other', spec).token, undefined);
  assert.equal(mcp.resolve('demo', { ...spec, auth: undefined }).token, undefined);
  const scope = { ...spec, tools: ['write'] };
  assert.equal(mcp.resolve('demo', scope).token, token);
  await r.submit('mcp.json', files({}), signal);
  assert.equal((await r.submit('mcp.json', files({ timeoutSeconds: 20 }), signal)).state, 'active');
  assert.equal((await r.submit('mcp.json', files(scope), signal)).state, 'active');
  const saved = r.snapshot();
  const { current } = mcp.bind('demo', scope);
  t.mock.method(mcp, 'verify', async () => {
    mcp.setCredential({ id: 'demo', url: spec.url, token: token + '-rotated' });
    return [current];
  });
  await assert.rejects(r.submit('mcp.json', files({}), signal), /binding_changed/);
  assert.deepEqual(r.snapshot(), saved);
  assert.equal(JSON.stringify([r.status(), r.snapshot(), store.db.prepare('SELECT * FROM runtime_versions').all()]).includes(token), false);
});

test('legacy MCP pin rows remain untouched across publication and restart', async t => {
  const store = new ExtensionStore();
  const mcp = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  t.after(async () => { store.close(); await mcp.close(); });
  const open = () => new Resources('owner', store, mcp, async () => ({}), models);
  open();
  assert.equal(store.db.prepare("SELECT name FROM sqlite_master WHERE name='runtime_mcp_contracts'").get(), undefined);
  store.db.exec(`CREATE TABLE runtime_mcp_contracts (
    principal TEXT NOT NULL, server TEXT NOT NULL, contracts TEXT NOT NULL, PRIMARY KEY(principal, server)
  ) STRICT;
  INSERT INTO runtime_mcp_contracts VALUES('owner', 'demo', 'legacy-opaque-value');`);
  const rows = () => store.db.prepare('SELECT * FROM runtime_mcp_contracts').all();
  const before = rows();
  let stale = false;
  t.mock.method(mcp as any, 'connect', async () => ({
    client: { close: async () => {} }, stale: () => stale, offered: [{ name: 'read', inputSchema: { type: 'object' } }],
  }));
  const files = (tools?: string[]) => ({ 'mcp.json': JSON.stringify({
    servers: { demo: { url: 'https://example.org/mcp', tools } },
  }) });
  assert.equal((await open().submit('mcp.json', files(), signal)).state, 'active');
  const r = open();
  const saved = r.snapshot().find(item => item.kind === 'mcp');
  assert(saved?.servers.demo);
  assert.equal(saved.servers.demo.tools, undefined);
  await assert.rejects(r.submit('mcp.json', files(['absent']), signal), /configured_tool_unavailable/);
  await assert.rejects(r.submit('mcp.json', files([]), signal));
  stale = true;
  await assert.rejects(r.submit('mcp.json', files(['read']), signal), /changed_during_scan/);
  assert.deepEqual(r.snapshot().find(item => item.kind === 'mcp'), saved);
  assert.deepEqual(rows(), before);
});

test('a cancelled or stale MCP verification cannot overwrite a later submission', async t => {
  const store = new ExtensionStore();
  const mcp = new ExternalMcp('/unused', 'http://127.0.0.1:1');
  t.after(async () => { store.close(); await mcp.close(); });
  const r = new Resources('owner', store, mcp, async () => ({}), models);
  const verify = Promise.withResolvers<never[]>();
  t.mock.method(mcp, 'verify', () => verify.promise);
  const files = { 'mcp.json': '{"servers":{}}' };
  const first = r.submit('mcp.json', files, signal);
  const controller = new AbortController();
  const cancelled = r.submit('mcp.json', files, controller.signal);
  controller.abort();
  t.mock.method(mcp, 'verify', async () => []);
  const latest = await r.submit('mcp.json', { 'mcp.json': '{ "servers": {} }' }, signal);
  verify.resolve([]);
  await assert.rejects(first, /changed during validation/);
  await assert.rejects(cancelled, /abort/i);
  assert.deepEqual(r.status().active.filter(v => v.path !== 'models.json' && v.path !== 'formats.json'), [latest]);
  assert.deepEqual(r.status().recent, []);
});

test('formats are versioned, strict and independent of the live tool revision', async t => {
  const store = new ExtensionStore();
  const mcp = new ExternalMcp(tmpdir(), 'http://127.0.0.1:1');
  t.after(async () => { store.close(); await mcp.close(); });
  const path = 'formats.json';
  const config = { default: ['markdown'], overrides: { qq: [], console: ['a2ui'] } };
  const draft = { [path]: JSON.stringify(config) };
  const open = () => new Resources('owner', store, mcp, async () => draft, models);
  const r = open();
  const revision = r.revision();
  const invoke = async (action: string) => JSON.parse((await r.tool(() => signal)
    .execute('call', { action, path }, signal, undefined, {} as never)).content[0]!.text);
  assert.equal((await invoke('check')).valid, true);
  assert.deepEqual(JSON.parse((await invoke('read'))[path]), { default: ['markdown', 'a2ui', 'svg', 'mermaid'] });
  assert.equal((await invoke('submit')).state, 'active');
  assert.deepEqual(open().formats, config);
  assert.deepEqual((await invoke('status')).supportedFormats.qq, ['text', 'markdown']);
  for (const invalid of [{}, { default: ['markdown', 'markdown'] }, { default: ['html'] },
    { default: ['inline_svg'] }, { default: [], overrides: { typo: [] } }, { default: [], prompt: 'injected' }]) {
    await assert.rejects(r.submit(path, { [path]: JSON.stringify(invalid) }, signal));
  }
  assert.deepEqual(r.status().formats, config);
  assert.equal(r.revision(), revision);
  assert.equal((await invoke('rollback')).state, 'active');
  assert.deepEqual(open().formats, { default: ['markdown', 'a2ui', 'svg', 'mermaid'] });
  assert.equal(r.revision(), revision);
});
