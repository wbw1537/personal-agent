import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { MemoryManager, MemoryStore } from '../src/memory.js';
import { emptyMemory, memorySections, renderMemory } from '../src/state-documents.js';
import { historySearchTool, updateStateTool } from '../src/state-tools.js';

const principal = 'house_owner';
const now = Date.UTC(2026, 11, 3);

async function directory(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'homeview-state-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('legacy state and transcripts migrate once, preserve private files and stage objective and overflow records', async t => {
  const path = await directory(t);
  const dbPath = join(path, principal + '.sqlite3');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE memories (id TEXT PRIMARY KEY, principal TEXT NOT NULL, category TEXT NOT NULL, key TEXT NOT NULL,
      content TEXT NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER, deleted_at INTEGER);
    CREATE TABLE transcripts (entry_id TEXT PRIMARY KEY, principal TEXT NOT NULL, timestamp INTEGER NOT NULL,
      role TEXT NOT NULL, text TEXT NOT NULL);
    CREATE VIRTUAL TABLE transcript_fts USING fts5(text, content='transcripts', tokenize='trigram');
    CREATE TRIGGER transcripts_insert AFTER INSERT ON transcripts BEGIN
      INSERT INTO transcript_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  const insert = legacy.prepare('INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insert.run('profile', principal, 'profile', 'display-name', 'Goes by River.', now, null, null);
  insert.run('pref', principal, 'preference', 'tea', '喜欢茉莉茶。', now - 86_400_000, null, null);
  insert.run('commit', principal, 'commitment', 'reading', 'Finish reading the draft.', now, null, null);
  insert.run('fact', principal, 'fact', 'nas', 'Primary appliance entity.', now, now + 1, null);
  insert.run('device', principal, 'device_note', 'gateway', 'Gateway note to reconcile.', now, null, null);
  insert.run('episode', principal, 'episode', 'repair', 'Repaired the sample device.', now, null, null);
  insert.run('expired', principal, 'preference', 'old-tea', 'expired-marker', now, now, null);
  insert.run('deleted', principal, 'fact', 'deleted', 'deleted-marker', now, null, now);
  insert.run('other', 'other', 'fact', 'different', 'private-other-principal', now, null, null);
  for (let i = 0; i < 5; i++) insert.run('long-' + i, principal, 'preference', 'extended-' + i,
    '多'.repeat(660) + ' overflow-' + i, now - 1000 - i, null, null);
  legacy.prepare('INSERT INTO transcripts VALUES (?, ?, ?, ?, ?)').run('history', principal, 1, 'user', '以前谈过茉莉茶。');
  legacy.close();
  await writeFile(join(path, principal + '.profile.md'),
    'Enjoys gardening.\n## Behavioral Guardrails\n- Ask before purchases.\n## Environment Shortcuts\n- Objective profile topology.',
    { mode: 0o600 });
  const store = new MemoryStore(principal, path, now);
  const state = store.state();
  assert.deepEqual(state.memoryMd.match(/^## .+$/gm), memorySections.map(name => '## ' + name));
  assert.match(state.memoryMd, /-\[2026-12\] Enjoys gardening\./);
  assert.match(state.memoryMd, /-\[2026-12\] Ask before purchases\./);
  assert.match(state.memoryMd, /-\[2026-12\] 喜欢茉莉茶。/);
  assert.doesNotMatch(state.memoryMd + state.workingMd, /Primary appliance entity|expired-marker|deleted-marker|private-other-principal/);
  assert.match(state.workingMd, /Finish reading the draft/);
  assert.match(state.workingMd, /knowledge-service/);
  assert.match(state.workingMd, new RegExp(store.legacyMigrationEpisodeId));
  const archive = store.historySearch({ episode_id: store.legacyMigrationEpisodeId }).episodes[0]!;
  const archived = archive.transcripts.map(row => row.text).join('\n');
  assert.match(archived, /\[fact\] nas\nPrimary appliance entity\./);
  assert.match(archived, /Gateway note to reconcile|Repaired the sample device/);
  assert.match(archived, /Objective profile topology/);
  assert.match(archived, /overflow-4/);
  assert.doesNotMatch(archived, /expired-marker|deleted-marker|private-other-principal/);
  assert.equal(store.historySearch({ query: '茉莉茶' }).episodes[0]?.transcripts[0]?.entry_id, 'history');
  assert.ok(Buffer.byteLength(state.memoryMd) <= 6144);
  assert.ok(Buffer.byteLength(state.workingMd) <= 4096);
  const files = join(path, principal);
  assert.deepEqual((await readdir(files)).sort(), ['MEMORY.md', 'WORKING.md']);
  assert.equal((await stat(files)).mode & 0o777, 0o700);
  for (const name of ['MEMORY.md', 'WORKING.md']) assert.equal((await stat(join(files, name))).mode & 0o777, 0o600);
  store.close();

  const db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('SELECT count(*) AS count FROM schema_meta WHERE key=?').get('four_quadrant_storage_v1')?.count, 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='transcript_fts'").get(), undefined);
  db.prepare("UPDATE memories SET content='later legacy edit' WHERE id='profile'").run();
  db.close();
  const reopened = new MemoryStore(principal, path, now);
  try {
    assert.deepEqual(reopened.state(), state);
    assert.deepEqual(reopened.historySearch({ episode_id: store.legacyMigrationEpisodeId }).episodes[0], archive);
  } finally { reopened.close(); }
});

test('compaction cannot overwrite newer working state even if the text was restored', async t => {
  const store = new MemoryStore(principal, await directory(t), now);
  t.after(() => store.close());
  const docs = store.documents;
  docs.updateWorking('open tasks');
  const snapshot = docs.reflectionSnapshot();
  docs.updateWorking('one more');
  docs.updateCompactedWorking(snapshot, 'stale proposal', 'manual');
  assert.equal(store.state().workingMd, 'one more');
  docs.updateWorking('open tasks');
  docs.updateCompactedWorking(snapshot, 'stale proposal', 'manual');
  assert.equal(store.state().workingMd, 'open tasks');
  docs.updateCompactedWorking(docs.reflectionSnapshot(), 'fresh proposal', 'manual');
  assert.equal(store.state().workingMd, 'fresh proposal');
});

test('line patches, UTF-8 bounds, revision retention, and the consolidation shrink breaker', async t => {
  const path = await directory(t);
  const store = new MemoryStore(principal, path, now);
  t.after(() => store.close());
  const tool = updateStateTool(store, () => true);
  const section = 'Communication Preferences';
  const call = (input: Record<string, unknown>) => tool.execute('patch', input as never);
  assert.equal((await call({ action: 'patch_memory', section, op: 'replace', match: 'missing', content: 'revised' })).isError, true);
  assert.equal((await call({ action: 'patch_memory', section, op: 'add', content: 'one\ntwo' })).isError, true);
  assert.equal((await call({ action: 'patch_memory', section, op: 'add', content: 'Keep replies short.' })).isError, undefined);
  assert.match(store.state().memoryMd, /-\[\d{4}-\d{2}\] Keep replies short\./);
  assert.equal((await call({ action: 'patch_memory', section, op: 'replace', match: 'short', content: '-[2025-08] Send short summaries.' })).isError, undefined);
  assert.match(store.state().memoryMd, /-\[2025-08\] Send short summaries\./);
  assert.equal((await call({ action: 'patch_memory', section, op: 'remove', match: 'short summaries' })).isError, undefined);
  assert.equal(store.state().memoryMd, emptyMemory);
  assert.equal((await call({ action: 'patch_memory', section, op: 'add', content: '界'.repeat(2048) })).isError, true);
  assert.equal((await call({ action: 'update_working', content: '界'.repeat(1365) + 'x' })).isError, undefined);
  assert.equal((await call({ action: 'update_working', content: '界'.repeat(1365) + 'xy' })).isError, true);
  assert.equal(Buffer.byteLength(store.state().workingMd), 4096);
  assert.equal((await updateStateTool(store, () => false).execute('denied',
    { action: 'update_working', content: 'denied' })).isError, true);

  for (let i = 0; i < 24; i++) {
    store.documents.patchMemory({ section, op: 'add', content: 'Long-lasting preference ' + i }, now);
    store.documents.updateWorking('work-' + i);
  }
  const before = store.state();
  assert.throws(() => store.documents.consolidateMemory(emptyMemory, now), /65% shrink/);
  assert.deepEqual(store.state(), before);
  store.documents.consolidateMemory(before.memoryMd.replace('Long-lasting preference 0', 'Revised durable preference 0'), now);
  const db = new DatabaseSync(join(path, principal + '.sqlite3'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT doc_name, count(*) AS n FROM doc_revisions GROUP BY doc_name ORDER BY doc_name').all()
      .map(row => [row.doc_name, row.n]), [['MEMORY.md', 20], ['WORKING.md', 20]]);
    const last = db.prepare('SELECT content, bytes, reason FROM doc_revisions WHERE doc_name=? ORDER BY id DESC LIMIT 1')
      .get('MEMORY.md');
    assert.equal(last?.content, before.memoryMd);
    assert.equal(last?.bytes, Buffer.byteLength(before.memoryMd));
    assert.equal(last?.reason, 'consolidate_memory');
  } finally { db.close(); }
});

test('update_state supports consolidate_memory, normalized bullet matching, and duplicate add suppression', async t => {
  const path = await directory(t);
  const store = new MemoryStore(principal, path, now);
  t.after(() => store.close());
  const tool = updateStateTool(store, () => true);
  const section = 'Behavioral Guardrails';
  const call = (input: Record<string, unknown>) => tool.execute('mem', input as never);
  const initial = renderMemory([[], [], [
    '-[2026-12] 记忆维护自主：MEMORY.md 由助手自行整理，过期或碎片条目合并进 /workspace/memory/ 沙箱文档并在 MEMORY 留指针，不为此逐次征询用户；删改条目用关键子串匹配。',
    '-[2026-12] ' + 'B'.repeat(400),
    '-[2026-12] ' + 'C'.repeat(400),
  ]]);
  store.documents.consolidateMemory(initial, now);
  // Near-duplicate shorter prefix bullet (like reflection re-adding an existing rule) is suppressed.
  assert.equal((await call({
    action: 'patch_memory', section, op: 'add',
    content: '记忆维护自主：MEMORY.md 由助手自行整理，过期或碎片条目合并进 /workspace/memory/ 沙箱文档并在 MEMORY 留指针，不为此逐次征询用户。',
  })).isError, undefined);
  assert.equal(store.state().memoryMd.match(/记忆维护自主/g)?.length, 1);

  // Consolidate via update_state shrinking ~55% (allowed under 65% shrink limit).
  const lean = renderMemory([[], [], [
    '-[2026-12] 记忆维护自主：MEMORY.md 由助手自行整理，过期或碎片条目合并进 /workspace/memory/ 沙箱文档。',
    '-[2026-12] ' + 'D'.repeat(280),
  ]]);
  assert.equal((await call({ action: 'consolidate_memory', content: lean })).isError, undefined);
  // Normalized bullet prefix match ("- [2026-12] ..." matches "-[2026-12] ...").
  assert.equal((await call({
    action: 'patch_memory', section, op: 'remove',
    match: '- [2026-12] 记忆维护自主：MEMORY.md 由助手自行整理，过期或碎片条目合并进 /workspace/memory/ 沙箱文档。',
  })).isError, undefined);
  assert.doesNotMatch(store.state().memoryMd, /记忆维护自主/);
});

test('pending revisions replay after restart and memory-only principals remain isolated', async t => {
  const path = await directory(t);
  const first = new MemoryStore(principal, path, now);
  first.documents.updateWorking('Previously committed');
  first.close();
  const db = new DatabaseSync(join(path, principal + '.sqlite3'));
  db.prepare('INSERT INTO doc_pending VALUES (?, ?)').run('WORKING.md', 'Recover me');
  db.close();
  const reopened = new MemoryStore(principal, path, now);
  try {
    assert.equal(reopened.state().workingMd, 'Recover me');
    assert.equal(await readFile(join(path, principal, 'WORKING.md'), 'utf8'), 'Recover me');
  } finally { reopened.close(); }

  const manager = await MemoryManager.open({});
  try {
    manager.store(principal).documents.updateWorking('only mine');
    manager.release(principal);
    assert.equal(manager.store(principal).state().workingMd, 'only mine');
    assert.equal(manager.store('other').state().workingMd, '');
  } finally { manager.close(); }
  await chmod(path, 0o755);
  await assert.rejects(MemoryManager.open({ HOMEVIEW_MEMORY_DIR: path }), /mode 0700/);
  await assert.rejects(MemoryManager.open({ HOMEVIEW_MEMORY_DIR: 'relative' }), /absolute/);
});

test('history prioritizes episode summaries, groups transcript matches, and expands in chronological pages', async t => {
  const store = new MemoryStore(principal);
  t.after(() => store.close());
  store.ensureEpisode('summary', 1);
  store.finishEpisode('summary', 'Reviewed coffee notes.', 2);
  store.ensureEpisode('details', 3);
  store.recordTranscript({ entry_id: 'second', episode_id: 'details', role: 'assistant', timestamp: 5, text: 'Coffee with 燕麦奶.' });
  store.recordTranscript({ entry_id: 'first', episode_id: 'details', role: 'user', timestamp: 4, text: 'Try coffee with 5% 燕麦奶 and x_y.' });
  store.recordTranscript({ entry_id: 'third', episode_id: 'details', role: 'assistant', timestamp: 5, text: 'Different detail.' });
  store.recordTranscript({ entry_id: 'legacy', role: 'user', timestamp: 6, text: 'Coffee with plain milk.' });
  assert.deepEqual(store.historySearch({ query: 'coffee', limit: 1 }).episodes.map(row => row.episode_id), ['summary']);
  const matches = store.historySearch({ query: 'coffee', limit: 3 }).episodes;
  assert.equal(matches[0]?.episode_id, 'summary');
  assert.deepEqual(matches.find(row => row.episode_id === 'details')?.transcripts.map(row => row.entry_id), ['first', 'second']);
  assert.equal(matches.find(row => row.episode_id === null)?.transcripts[0]?.entry_id, 'legacy');
  for (const query of ['5%', 'x_y', '燕麦']) assert.equal(store.historySearch({ query }).episodes[0]?.episode_id, 'details');
  const page = store.historySearch({ episode_id: 'details', limit: 1 });
  assert.equal(page.episodes[0]?.episode?.turn_count, 1);
  assert.equal(page.episodes[0]?.transcripts[0]?.entry_id, 'first');
  const result = await historySearchTool(store, () => true).execute('history', { episode_id: 'details', after: page.next_after });
  const next = JSON.parse((result.content[0] as { text: string }).text);
  assert.deepEqual(next.episodes[0].transcripts.map((row: { entry_id: string }) => row.entry_id), ['second', 'third']);
  assert.equal(next.next_after, undefined);
  assert.throws(() => store.historySearch({ episode_id: 'summary', after: 'first' }), /cursor/);
});

test('inbox admits only notifications and foreground delegations and consumes once per principal', t => {
  const store = new MemoryStore(principal);
  t.after(() => store.close());
  const event = { id: 'trigger', source: 'trigger:maintenance', isTrigger: true, notified: false,
    status: 'completed' as const, summary: 'Maintenance completed.', createdAt: 1 };
  assert.equal(store.recordInboxEvent(event), false);
  assert.equal(store.recordInboxEvent({ ...event, id: 'noop', summary: '[NOOP]' }), false);
  assert.equal(store.recordInboxEvent({ ...event, id: 'notified', notified: true }), true);
  assert.equal(store.recordInboxEvent({ ...event, id: 'failed', isTrigger: false, status: 'failed', createdAt: 2 }), true);
  assert.equal(store.recordInboxEvent({ ...event, id: 'failed', isTrigger: false }), false);
  assert.deepEqual(store.listUnseenInbox('other'), []);
  store.markInboxConsumed('other', ['notified'], 'episode');
  assert.deepEqual(store.listUnseenInbox(principal).map(row => row.id), ['notified', 'failed']);
  store.markInboxConsumed(principal, ['notified'], 'episode', 3);
  assert.deepEqual(store.listUnseenInbox(principal).map(row => row.id), ['failed']);
});

test('inbox prioritizes newest entries, archives older backlog on consume, and migrates failed-trigger check', async t => {
  const path = await directory(t);
  const dbPath = join(path, principal + '.sqlite3');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`
    CREATE TABLE inbox_events (
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL,
      subagent_id TEXT, status TEXT NOT NULL CHECK (status IN ('completed', 'failed')),
      notified_user INTEGER NOT NULL CHECK (notified_user IN (0, 1)), summary TEXT NOT NULL,
      created_at INTEGER NOT NULL, consumed_at INTEGER, consumed_episode_id TEXT,
      CHECK (kind='subagent' OR (kind='trigger' AND notified_user=1))
    );
  `);
  legacy.close();

  const store = new MemoryStore(principal, path, now);
  t.after(() => store.close());
  for (let i = 1; i <= 10; i++) {
    store.recordInboxEvent({ id: `ev-${String(i).padStart(2, '0')}`, source: 'subagent:test', isTrigger: false,
      notified: true, status: 'completed', summary: `Event ${i}`, createdAt: 1000 + i });
  }
  const latest4 = store.listUnseenInbox(principal, 4);
  assert.deepEqual(latest4.map(row => row.id), ['ev-07', 'ev-08', 'ev-09', 'ev-10']);
  // A newer event arriving after bootstrap must remain unseen when ev-07..10 are consumed with archiveOlder=true.
  store.recordInboxEvent({ id: 'ev-11', source: 'subagent:test', isTrigger: false, notified: true,
    status: 'completed', summary: 'Event 11', createdAt: 1011 });
  store.markInboxConsumed(principal, latest4.map(row => row.id), 'ep-1', 2000, true);
  assert.deepEqual(store.listUnseenInbox(principal, 20).map(row => row.id), ['ev-11']);

  // Migrated CHECK allows unnotified failed trigger when allowUnnotifiedFailure is explicitly enabled.
  assert.equal(store.recordInboxEvent({
    id: 'trig-fail', source: 'trigger:windmill:mail', isTrigger: true, notified: false,
    status: 'failed', summary: 'Trigger crashed', createdAt: 1012, allowUnnotifiedFailure: true,
  }), true);
  assert.equal(store.recordInboxEvent({
    id: 'trig-ok', source: 'trigger:windmill:mail', isTrigger: true, notified: false,
    status: 'completed', summary: 'Silent ok', createdAt: 1013, allowUnnotifiedFailure: true,
  }), false);

  store.ensureEpisode('ep-old', 10);
  store.finishEpisode('ep-old', '[Topic A] Older summary', 20);
  store.ensureEpisode('ep-empty', 30);
  store.finishEpisode('ep-empty', '   ', 40);
  store.ensureEpisode('ep-new', 50);
  store.finishEpisode('ep-new', '[Topic B] Newer summary', 60);
  assert.deepEqual(store.recentClosedEpisodeSummaries(5).map(e => e.episode_id), ['ep-new', 'ep-old']);
});
