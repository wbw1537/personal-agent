import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryManager, memoryTools } from '../src/memory.js';

test('static memory tools search CJK and English, forget and revive keys, and persist the bounded profile', async t => {
  const directory = await mkdtemp(join(process.cwd(), 'homeview-memory-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = { HOMEVIEW_PI_SESSION_DIR: directory };
  const manager = await MemoryManager.open(env);
  try {
    const store = manager.store('house_owner');
    const isolated = manager.store('other');
    const tools = memoryTools(store);
    async function call(name: string, input: object) {
      const tool = tools.find(tool => tool.name === name)!;
      const result = await tool.execute('call', input as never, undefined, undefined, {} as never);
      return { payload: JSON.parse(result.content[0]!.text), isError: result.isError };
    }
    const preference = { category: 'preference', key: 'food_cilantro', content: '我不喜欢吃香菜和芹菜。' };
    const first = (await call('memory_upsert', preference)).payload;
    assert.equal(first.key, preference.key);
    const again = (await call('memory_upsert', preference)).payload;
    assert.equal(again.id, first.id);
    assert.equal(again.created_at, first.created_at);
    await call('memory_upsert', { category: 'fact', key: 'expired', content: '临时香菜记录', expires_at: Date.now() - 1000 });
    await call('memory_upsert', { category: 'fact', key: 'english', content: 'Always order Mint Tea.' });
    await call('memory_upsert', { category: 'fact', key: 'wildcard', content: 'Literal 5% or x_y, and "quotes".' });
    assert.equal(store.search('5%').memories[0]?.key, 'wildcard');
    assert.equal(store.search('x_y').memories[0]?.key, 'wildcard');
    assert.equal(store.search('"quotes"').memories[0]?.key, 'wildcard');
    assert.equal(store.search('mint tea').memories.length, 1);
    assert.equal(store.search('香菜', { category: 'fact' }).memories.length, 0);
    assert.equal(isolated.search('香菜').memories.length, 0);

    store.recordTranscript({ entry_id: 'a', timestamp: 1, role: 'user', text: '晚饭不要放香菜，谢谢！' });
    store.recordTranscript({ entry_id: 'b', timestamp: 2, role: 'assistant', text: '好的，我记住晚饭不要放香菜。' });
    for (const query of ['香菜', '不要放香菜', '喜欢吃香菜']) {
      const { memories, transcripts } = (await call('memory_search', { query, include_transcripts: true })).payload;
      assert.equal(memories.length, query === '不要放香菜' ? 0 : 1);
      assert.equal(transcripts.length, query === '喜欢吃香菜' ? 0 : 2);
    }
    assert.equal(store.search('香菜', { include_transcripts: true, limit: 1 }).transcripts.length, 0);
    assert.equal((await call('memory_forget', { id_or_key: first.id, reason: 'requested' })).payload.forgotten, true);
    assert.equal(store.search('香菜').memories.length, 0);
    assert.equal((await call('memory_upsert', { ...preference, content: '可以吃香菜。' })).payload.id, first.id);
    assert.equal(store.search('不喜欢吃').memories.length, 0);
    assert.equal((await call('memory_forget', { id_or_key: preference.key, reason: 'requested' })).payload.forgotten, true);
    assert.equal((await call('memory_forget', { id_or_key: preference.key, reason: 'duplicate' })).payload.forgotten, false);

    assert.equal((await call('memory_profile', { action: 'get' })).payload.content, '');
    assert.equal((await call('memory_profile', { action: 'update' })).isError, true);
    const exact = '猫'.repeat(682) + 'ab';
    assert.equal((await call('memory_profile', { action: 'update', content: exact })).payload.content, exact);
    assert.equal((await call('memory_profile', { action: 'update', content: exact + 'c' })).isError, true);
    assert.equal((await call('memory_profile', { action: 'get' })).payload.content, exact);
  } finally {
    manager.close();
  }

  const path = join(directory, 'memory');
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  assert.equal((await stat(join(path, 'house_owner.sqlite3'))).mode & 0o777, 0o600);
  const profileFile = join(path, 'house_owner.profile.md');
  assert.equal((await stat(profileFile)).mode & 0o777, 0o600);
  assert.equal((await readFile(profileFile)).length, 2048);
  const reopened = await MemoryManager.open({ HOMEVIEW_MEMORY_DIR: path, HOMEVIEW_PI_SESSION_DIR: join(directory, 'unused') });
  try {
    assert.equal(reopened.store('house_owner').getProfile().length, 684);
    assert.equal(reopened.store('house_owner').search('香菜', { include_transcripts: true }).memories.length, 0);
    assert.equal(reopened.store('house_owner').search('香菜', { include_transcripts: true }).transcripts[0]?.entry_id, 'b');
    assert.equal(reopened.store('other').getProfile(), '');
  } finally {
    reopened.close();
  }
  await chmod(path, 0o755);
  await assert.rejects(MemoryManager.open({ HOMEVIEW_MEMORY_DIR: path }), /mode 0700/);
  await assert.rejects(MemoryManager.open({ HOMEVIEW_MEMORY_DIR: 'relative' }), /absolute/);
});

test('in-memory profiles and facts remain isolated and survive Pi session eviction', async () => {
  const manager = await MemoryManager.open({});
  try {
    const a = manager.store('a');
    a.updateProfile('A only');
    a.upsert({ category: 'fact', key: 'a-key', content: 'a private fact' });
    assert.equal(manager.store('b').getProfile(), '');
    assert.equal(manager.store('b').search('private').memories.length, 0);
    manager.release('a');
    assert.equal(manager.store('a').getProfile(), 'A only');
    assert.equal(manager.store('a').search('private').memories.length, 1);
  } finally { manager.close(); }
});
