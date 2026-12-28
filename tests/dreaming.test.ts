import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { CompactionTarget } from '../src/compaction.js';
import { dream } from '../src/dreaming.js';
import { MemoryStore } from '../src/memory.js';
import type { MemorySources } from '../src/memory-sources.js';
import { emptyMemory, renderMemory } from '../src/state-documents.js';

const now = Date.UTC(2026, 11, 12, 15, 59);
function fixture(t: TestContext, directory?: string) {
  const store = new MemoryStore('owner', directory, now);
  t.after(() => store.close());
  return store;
}
function enqueue(store: MemoryStore, id = 'one', summary = 'Compare camera lenses for travel') {
  store.ensureEpisode(id, now);
  store.finishEpisode(id, summary, now);
}
function options(answer: (request: any) => object, sources?: MemorySources, controller = new AbortController()) {
  const target = () => ({
    model: { maxTokens: 10_000 }, thinkingLevel: 'high', maxTokens: 9000, apiKey: '',
    async complete(_model, context, options) {
      assert.equal(options?.signal, controller.signal);
      assert.equal(options?.maxTokens, 8192);
      assert.equal(options?.reasoning, 'high');
      assert.equal(context.tools, undefined);
      assert.match(context.systemPrompt!, /cross-episode memory maintenance/);
      const response = await answer(JSON.parse(String(context.messages[0]?.content)));
      return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(response) }],
        usage: { input: 12, output: 4, totalTokens: 16 } };
    },
  } as CompactionTarget);
  return { signal: controller.signal, target, now, sources };
}

test('Dreaming skips empty queues, handles same-time batches, corrections and daily review across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-dream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new MemoryStore('owner', directory, now);
  const idle = options(() => assert.fail('Unexpected model invocation'));
  assert.equal((await dream(db, idle)).status, 'idle');
  enqueue(db, 'blank', '');
  enqueue(db, db.legacyMigrationEpisodeId);
  db.ensureEpisode('active');
  db.updateEpisodeSummary('active', 'Unfinished');
  for (let n = 0; n < 8; n++) enqueue(db, String(n), 'A'.repeat(8000));
  const first = await dream(db, options(({ episodes, currentTime }) => {
    assert.match(currentTime, /2026-12-12 23:59.*Asia\/Shanghai/);
    assert.deepEqual(episodes.map((e: { episode_id: string }) => e.episode_id), ['0', '1', '2', '3', '4', '5']);
    assert.equal(episodes[0].summary.length, 4000);
    return {};
  }));
  assert.equal(first.status, 'unchanged');
  assert.equal(first.usage?.totalTokens, 16);
  db.close();
  const next = fixture(t, directory);
  next.updateEpisodeSummary('1', 'Correction', now - 1);
  const second = await dream(next, options(({ episodes }) => {
    assert.deepEqual(episodes.map((e: { episode_id: string }) => e.episode_id), ['6', '7', '1']);
    return { workingMd: 'Keep the appointment open' };
  }));
  assert.equal(second.status, 'applied');
  assert.equal(next.state().workingMd, 'Keep the appointment open');
  assert.equal((await dream(next, idle)).status, 'idle');
  const tomorrow = { ...options(() => ({})), now: now + 60_000 };
  assert.equal((await dream(next, tomorrow)).status, 'unchanged');
  assert.equal((await dream(next, tomorrow)).status, 'idle');
});

test('An upgrade seeds only the latest six existing summaries once', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-dream-upgrade-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new DatabaseSync(join(directory, 'owner.sqlite3'));
  db.exec(`CREATE TABLE episodes (
    episode_id TEXT PRIMARY KEY, principal TEXT NOT NULL, started_at INTEGER NOT NULL,
    closed_at INTEGER, status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    turn_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  )`);
  const insert = db.prepare("INSERT INTO episodes VALUES (?, 'owner', ?, ?, 'closed', 'Closed summary', 3, ?)");
  for (let n = 0; n < 8; n++) insert.run(String(n), now + n, now + n, now + n);
  db.close();
  const first = new MemoryStore('owner', directory);
  await dream(first, options(({ episodes }) => {
    assert.deepEqual(episodes.map((e: { episode_id: string }) => e.episode_id), ['2', '3', '4', '5', '6', '7']);
    return {};
  }));
  first.close();
  const reopened = fixture(t, directory);
  assert.equal(reopened.dreamBatch().episodes.length, 0);
  assert.equal(reopened.episode('0')?.summary, 'Closed summary');
});

test('Interrupted model and stale snapshot do not advance Dreaming progress', async t => {
  const store = fixture(t);
  enqueue(store);
  const ac = new AbortController();
  const task = dream(store, options(() => {
    queueMicrotask(() => ac.abort());
    return new Promise(() => {});
  }, undefined, ac));
  await assert.rejects(task, { name: 'AbortError' });
  assert.equal(store.dreamBatch().episodes.length, 1);
  const changed = await dream(store, options(() => {
    store.documents.updateWorking('new work');
    store.documents.updateWorking('');
    return { workingMd: 'stale' };
  }));
  assert.equal(changed.status, 'stale');
  assert.equal(store.state().workingMd, '');
  const corrected = await dream(store, options(() => {
    store.updateEpisodeSummary('one', 'A new correction');
    return { workingMd: 'older data' };
  }));
  assert.equal(corrected.status, 'stale');
  assert.equal(store.dreamBatch().episodes[0]?.summary, 'A new correction');
});

test('Dreaming rejects invalid local proposals before note writes and never executes model-suggested tools', async t => {
  const store = fixture(t);
  enqueue(store);
  const workingMd = store.legacyMigrationEpisodeId;
  store.documents.updateWorking(workingMd);
  const memoryMd = renderMemory([['-[2026-12] ' + 'Keep this. '.repeat(60).trim()]]);
  store.documents.consolidateMemory(memoryMd);
  let writes = 0;
  const sources: MemorySources = { notes: {
    async search() { return { hits: [], truncated: false }; },
    async read() { return assert.fail('Unexpected note read'); },
    async write() { writes++; return assert.fail('Unexpected note write'); },
  } };
  for (const invalid of [{ memoryMd: emptyMemory }, { workingMd: 'lost' }, { workingMd: workingMd + '界'.repeat(2000) },
    { knowledge_mutate: { ops: [] } }, { memoryMd: 'wrong format' }]) {
    await assert.rejects(dream(store, options(() => ({ ...invalid, note: { path: 'travel.md', text: 'Hi' } }), sources)));
    assert.equal(store.dreamBatch().episodes.length, 1);
    assert.deepEqual(store.state(), { memoryMd, workingMd });
  }
  assert.equal(writes, 0);
});

test('Dreaming reads bounded notes and graph, verifies CAS writes and commits the local edits together', async t => {
  const store = fixture(t);
  enqueue(store);
  store.recordTranscript({ entry_id: 'photo', episode_id: 'one', timestamp: now, role: 'user', text: 'I prefer light lenses.' });
  const path = 'photo.md';
  let text = 'Camera details';
  const actions: string[] = [];
  const sources: MemorySources = {
    notes: {
      async search() { return { truncated: false, hits: [{ path, line: 1, text }] }; },
      async read() { actions.push('read'); return { path, text, revision: 'old' }; },
      async write(_path, content, expected) {
        assert.equal(expected, 'old');
        actions.push('write');
        text = content;
        return { path, revision: 'new' };
      },
    },
    async graph(op, input) {
      actions.push(op);
      if (op === 'query') assert.equal(input.expiring_before, '2026-12-19');
      else assert.deepEqual(input, { query: 'camera' });
      return { text: 'Device', truncated: false };
    },
  };
  const workingMd = 'Rental decision due tomorrow, see photo.md';
  const memoryMd = renderMemory([['-[2026-12] Photographer']]);
  const result = await dream(store, options(({ episodes, inspection }) => {
    if (!inspection) {
      assert.deepEqual(episodes[0].recentUserExcerpts, ['I prefer light lenses.']);
      return { inspect: { entity: 'camera', notePath: path } };
    }
    assert.equal(inspection.note.text, text);
    assert.equal(inspection.graph.text, 'Device');
    return { workingMd, memoryMd, note: { path, text: text + '\nLighter lenses for travel. (one)' } };
  }, sources));
  assert.deepEqual(actions, ['query', 'read', 'resolve', 'write', 'read']);
  assert.deepEqual(store.state(), { workingMd, memoryMd });
  assert.equal(result.usage?.totalTokens, 32);
  assert.equal(result.notes, 1);
  assert.equal(store.dreamBatch().pending, null);
});

test('A lost note response is verified on restart without replaying the model or the write', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'homeview-dream-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new MemoryStore('owner', directory, now);
  enqueue(db);
  const controller = new AbortController();
  let text = '';
  let writes = 0;
  const sources: MemorySources = { notes: {
    async search() { return { hits: [], truncated: false }; },
    async read(path) {
      if (!text) throw Object.assign(new Error('Missing'), { code: 'ENOENT' });
      return { text, path, revision: 'new' };
    },
    async write(path, content, expected) {
      assert.equal(expected, null);
      text = content;
      writes++;
      controller.abort();
      return { path, revision: 'new' };
    },
  } };
  const plan = { workingMd: 'see travel.md', note: { path: 'travel.md', text: 'Notes for next trip' } };
  await assert.rejects(dream(db, options(() => plan, sources, controller)), { name: 'AbortError' });
  assert.equal(db.state().workingMd, '');
  assert.ok(db.dreamBatch().pending);
  db.close();
  const next = fixture(t, directory);
  const recovered = await dream(next, options(() => assert.fail('Unexpected replay'), sources));
  assert.equal(recovered.status, 'applied');
  assert.equal(next.state().workingMd, plan.workingMd);
  assert.equal(next.dreamBatch().episodes.length, 0);
  assert.equal(writes, 1);
});

test('A partial note cannot be overwritten and a conflicting write preserves the original state', async t => {
  const store = fixture(t);
  enqueue(store);
  store.documents.updateWorking('keep this until verified');
  const path = 'photo.md';
  let truncated = true;
  let external = 'Old text';
  let writes = 0;
  const sources: MemorySources = { notes: {
    async search() { return { hits: [{ path, line: 1, text: external }], truncated }; },
    async read() { return { path, text: external, revision: 'v1', nextOffset: truncated ? 8 : undefined }; },
    async write() {
      writes++;
      external = 'A different update';
      throw Object.assign(new Error('Conflict'), { code: 'EEXIST' });
    },
  } };
  const propose = options(({ inspection }) => inspection ?
    { note: { path, text: 'Replace text' }, workingMd: '' } : { inspect: { notePath: path } }, sources);
  await assert.rejects(dream(store, propose), /Incomplete dreaming note/);
  assert.equal(writes, 0);
  truncated = false;
  await assert.rejects(dream(store, propose), /Conflict/);
  assert.equal(store.dreamBatch().episodes.length, 1);
  assert.equal(store.state().workingMd, 'keep this until verified');
  const resumed = await dream(store, options(({ recoveredNote }) => {
    assert.equal(recoveredNote.text, 'A different update');
    return {};
  }, sources));
  assert.equal(resumed.status, 'unchanged');
  assert.equal(writes, 1);
  assert.equal(store.state().workingMd, 'keep this until verified');
});

test('Local changes after a verified note write invalidate the dependent proposal', async t => {
  const store = fixture(t);
  enqueue(store);
  let text = 'Original';
  let writes = 0;
  const path = 'photo.md';
  const sources: MemorySources = { notes: {
    async search() { return { hits: [{ path, line: 1, text }], truncated: false }; },
    async read() { return { path, text, revision: 'v1' }; },
    async write(_path, updated) {
      writes++;
      text = updated;
      store.documents.updateWorking('newer instructions');
      return { path, revision: 'v2' };
    },
  } };
  const result = await dream(store, options(({ inspection }) => inspection ?
    { workingMd: 'stale proposal', note: { path, text: 'Verified external content' } } :
    { inspect: { notePath: path } }, sources));
  assert.equal(result.status, 'stale');
  const resumed = await dream(store, options(({ recoveredNote, workingMd }) => {
    assert.equal(recoveredNote.text, 'Verified external content');
    assert.equal(workingMd, 'newer instructions');
    return {};
  }, sources));
  assert.equal(resumed.status, 'unchanged');
  assert.equal(writes, 1);
  assert.equal(store.state().workingMd, 'newer instructions');
});
