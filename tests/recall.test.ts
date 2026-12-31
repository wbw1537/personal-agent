import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { MemoryStore } from '../src/memory.js';
import type { ResolvedModel } from '../src/models.js';
import { Recall, research } from '../src/recall.js';
import { redactSubagentText } from '../src/subagent-tools.js';

function setup(t: TestContext, respond: (input: any) => object) {
  const store = new MemoryStore('owner');
  t.after(() => store.close());
  const target = {
    modelId: 'fixture', model: { maxTokens: 8192 }, maxTokens: 8192, thinkingLevel: 'high',
    async complete(_model, context, options) {
      assert.equal(options?.reasoning, 'high');
      assert.equal(context.tools, undefined);
      const data = await respond(JSON.parse(String(context.messages[0]?.content)));
      return { stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify(data) }] };
    },
  } as ResolvedModel;
  return { store, target, signal: AbortSignal.timeout(3000), sources: {}, redact: (text: string) => redactSubagentText(text, []) };
}

test('Recall refines graph and note hits, returning only selected, bounded evidence with provenance', async t => {
  const reads: string[] = [];
  const base = setup(t, ({ attempted, evidence, finalRound }) => {
    assert.doesNotMatch(JSON.stringify(evidence), /sensitive_value/);
    if (!attempted.length) return { searches: [
      { source: 'notes', query: '摄影' }, { source: 'resolve', query: '相机' },
    ] };
    if (!finalRound) {
      assert.match(JSON.stringify(evidence), /photography.md:8/);
      assert.match(JSON.stringify(evidence), /device:camera/);
      return { searches: [
        { source: 'note', path: 'photography.md' },
        { source: 'traverse', domain: 'personal', entity_id: 'device:camera' },
      ] };
    }
    const items = evidence.filter((e: {ref: string}) => e.ref.includes('offset=') || e.ref.includes('traverse'));
    assert.equal(items.length, 2);
    assert.match(items[0].ref, /nextOffset=12000/);
    return { summary: 'Prefers light equipment', evidence: items.map((e: {id: number}) => e.id) };
  });
  const result = await research('What photography gear?', { ...base, sources: {
    notes: {
      async search(query) {
        reads.push(query);
        return { hits: [{ path: 'photography.md', line: 8, text: 'password=sensitive_value' }], truncated: true };
      },
      async read(path) { reads.push(path); return { path, text: '轻'.repeat(5000), revision: 'r' }; },
      async write() { assert.fail('Read-only task tried to write'); },
    },
    async graph(op) {
      reads.push(op);
      return { text: op === 'resolve' ? 'device:camera' : 'lens', truncated: false };
    },
  } });
  assert.equal(result.status, 'found');
  assert.equal(result.evidence.length, 2);
  assert.ok(result.evidence.every(item => item.text.length <= 500));
  assert.deepEqual(result.partial, ['notes']);
  assert.deepEqual(reads, ['摄影', 'resolve', 'photography.md', 'traverse']);
});

test('Recall rejects fabricated citations and write actions and distinguishes outages from no matches', async t => {
  let final: object = { summary: 'unsupported', evidence: [] };
  let action: object = { source: 'resolve', query: 'unavailable' };
  const options = setup(t, ({ attempted }) => !attempted.length ? { searches: [action] } : final);
  const unavailable = await research('test', options);
  assert.equal(unavailable.status, 'incomplete');
  assert.equal(unavailable.summary, '');
  assert.deepEqual(unavailable.unavailable, ['notes', 'graph']);
  action = { source: 'mutate' };
  await assert.rejects(research('test', options));
  action = { source: 'note', path: '../sensitive.md' };
  await assert.rejects(research('test', options));
  action = { source: 'history', query: 'not-present' };
  final = { summary: 'made up', evidence: [888] };
  await assert.rejects(research('test', options), /Unknown evidence/);
});

test('Recall delivers ready evidence at the next tool boundary without polling, deduplicates and isolates turns', async t => {
  let calls = 0;
  const options = setup(t, ({ attempted }) => {
    calls++;
    return attempted.length ? { summary: 'Pending decision', evidence: [1] }
      : { searches: [{ source: 'history', query: 'camera' }] };
  });
  options.store.documents.updateWorking('Decide whether to rent');
  const recall = new Recall(options);
  const id = recall.start('lens');
  assert.equal(recall.start('lens'), id);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  const tool = { role: 'toolResult', timestamp: 100, toolCallId: 'independent' };
  const messages = [tool];
  recall.inject(messages as never);
  assert.match(JSON.stringify(messages), /Pending decision/);
  const next = [tool, { ...tool, timestamp: 110, toolCallId: 'later' }];
  recall.inject(next as never);
  assert.deepEqual(next.slice(0, 2), messages);
  const other = new Recall(options);
  await assert.rejects(other.wait(id), /Unknown recall/);
  recall.close();
  const after = [tool];
  recall.inject(after as never);
  assert.deepEqual(after, [tool]);
});

test('Recall keeps later user corrections despite saturated summaries, bilingual terms and suggestions', async t => {
  const options = setup(t, ({ attempted, evidence }) => {
    if (!attempted.length) return { searches: [
      { source: 'history', query: '咖啡', aliases: ['coffee'] },
      { source: 'history', query: '咖啡' },
    ] };
    const entries = evidence.filter((e: any) => e.ref.includes(' user '));
    assert.equal(entries.length, 1);
    assert.match(entries[0].text, /只喝低因/);
    assert.doesNotMatch(JSON.stringify(evidence), /private marker/);
    return { summary: '改喝低因', evidence: [entries[0].id] };
  });
  const { store } = options;
  for (let n = 0; n < 12; n++) {
    store.ensureEpisode('e' + n, n);
    store.recordTranscript({ entry_id: 'a' + n, episode_id: 'e' + n, timestamp: n, role: 'assistant', text: '咖啡选美式' });
    store.finishEpisode('e' + n, '咖啡交流', n);
  }
  store.recordTranscript({ entry_id: 'change', timestamp: 30, role: 'user', text: 'coffee 我现在只喝低因' });
  store.recordTranscript({ entry_id: 'subagent:test', timestamp: 31, role: 'assistant', text: 'coffee private marker' });
  const result = await research('我喝什么？', options);
  assert.equal(result.status, 'found');
  assert.ok(result.partial.includes('history'));
});

test('Local dates include midnight, exclude next midnight and respect DST', async t => {
  const options = setup(t, ({ attempted, evidence }) => {
    if (!attempted.length) return { searches: [
      { source: 'history', query: '记录', from: '2026-03-08', to: '2026-03-09' },
    ] };
    const messages = evidence.filter((e: any) => e.ref.includes(' user '));
    assert.deepEqual(messages.map((e: any) => e.text), ['记录2', '记录1']);
    return { summary: 'ok', evidence: [messages[0].id] };
  });
  const start = Date.parse('2026-03-08T05:00:00Z');
  const end = Date.parse('2026-03-09T04:00:00Z');
  [start - 1, start, end - 1, end].forEach((timestamp, i) => options.store.recordTranscript({
    entry_id: String(i), timestamp, role: 'user', text: '记录' + i,
  }));
  await research('当日', { ...options, timezone: 'America/New_York' });
});

test('Expand uses only visible message anchors, with bounded same-episode context at equal timestamps', async t => {
  const options = setup(t, ({ attempted, evidence, finalRound }) => {
    if (!attempted.length) return { searches: [{ source: 'history', query: '搁置' }] };
    assert.doesNotMatch(JSON.stringify(evidence), /outside|private|anchor"/);
    const hit = evidence.find((e: any) => e.text.includes('搁置'));
    if (!finalRound) return { searches: [{ source: 'expand', evidence: hit.id }] };
    const why = evidence.find((e: any) => e.text.includes('预算有限'));
    assert.ok(why);
    return { summary: '预算有限', evidence: [hit.id, why.id] };
  });
  const { store } = options;
  store.ensureEpisode('one', 0);
  store.ensureEpisode('two', 0);
  ['outside', 'A', 'B', 'C', '先搁置', 'private', '为什么', '预算有限', '收到', 'outside'].forEach((text, i) =>
    store.recordTranscript({ entry_id: i === 5 ? 'subagent:secret' : 'm' + i,
      role: i === 5 ? 'assistant' : 'user', episode_id: 'one', timestamp: 42, text }));
  store.recordTranscript({ entry_id: 'elsewhere', role: 'user', episode_id: 'two', timestamp: 42, text: 'outside' });
  assert.deepEqual(store.recallContext('subagent:secret'), []);
  assert.equal(store.recallContext('m4').length, 6);
  assert.equal((await research('原因', options)).evidence.length, 2);
});

test('Recall retains distinct match windows from a long entry and rejects arbitrary expansion', async t => {
  const options = setup(t, ({ attempted, evidence }) => {
    if (!attempted.length) return { searches: [{ source: 'history', query: '苹果' }, { source: 'history', query: '梨子' }] };
    const hits = evidence.filter((e: any) => e.ref.includes(' user '));
    assert.equal(hits.length, 2);
    return { summary: 'ok', evidence: hits.map((e: any) => e.id) };
  });
  options.store.recordTranscript({ entry_id: 'fruit', role: 'user', text: '苹果' + '。'.repeat(4300) + '梨子', timestamp: 1 });
  const answer = await research('fruit', options);
  assert.match(answer.evidence[0]!.text, /苹果/);
  assert.match(answer.evidence[1]!.text, /梨子/);
  const bad = setup(t, () => ({ searches: [{ source: 'expand', entry: 'fruit' }] }));
  await assert.rejects(research('fruit', bad));
});

test('Extra proposals never expand read authority or turn incomplete coverage into no_match', async t => {
  const calls: unknown[] = [];
  const options = setup(t, ({ attempted }) => !attempted.length ? { rationale: 'irrelevant', searches: [
    { source: 'mutate' }, { source: 'resolve', query: 'bad', write: true },
    ...Array.from({ length: 5 }, (_, i) => ({ source: 'resolve', query: String(i) })),
  ] } : { summary: '', evidence: [] });
  const result = await research('test', { ...options, sources: {
    graph: async (op, args) => { calls.push([op, args.query]); return { text: '[]', truncated: false }; },
  } });
  assert.deepEqual(calls, ['0','1','2','3'].map(id => ['resolve', id]));
  assert.equal(result.status, 'incomplete');
  assert.deepEqual(result.partial, ['plan']);
});

test('Six matching summaries cannot hide a weaker single-term correction', async t => {
  const options = setup(t, ({ attempted, evidence }) => {
    if (!attempted.length) return { searches: [{ source: 'history', query: '咖啡 低因' }] };
    const correction = evidence.find((e: any) => e.text.includes('更正'));
    assert.ok(correction && correction.id <= 6);
    return { summary: '不含咖啡因', evidence: [correction.id] };
  });
  const { store } = options;
  for (let i = 0; i < 6; i++) {
    store.ensureEpisode('old' + i, i);
    store.finishEpisode('old' + i, '咖啡 低因 选品讨论', 20 + i);
  }
  store.ensureEpisode('latest', 30);
  store.recordTranscript({ episode_id: 'latest', entry_id: 'correction', role: 'user',
    timestamp: 31, text: '更正一下，咖啡我现在换成不含咖啡因的了。' });
  assert.equal((await research('咖啡', options)).status, 'found');
});

test('Oversized synonym lists keep the main query without searching excess aliases', async t => {
  const options = setup(t, ({ attempted, evidence }) => {
    if (!attempted.length) return { searches: [{ source: 'history', query: '文件同步',
      aliases: ['云盘', '资料', '副本', '复制', '同步', '额外词'] }] };
    assert.equal(attempted[0].aliases.length, 5);
    assert.doesNotMatch(JSON.stringify(evidence), /额外词/);
    const match = evidence.find((e: any) => e.text.includes('云盘'));
    return { summary: '云盘', evidence: [match.id] };
  });
  options.store.recordTranscript({ entry_id: 'a', timestamp: 1, role: 'user', text: '云盘' });
  options.store.recordTranscript({ entry_id: 'b', timestamp: 2, role: 'user', text: '额外词' });
  assert.deepEqual((await research('文件同步', options)).partial, ['history']);
});

test('Malformed JSON consumes a round and never executes a partial search', async t => {
  let calls = 0;
  const options = setup(t, ({ error, attempted, finalRound, evidence }) => {
    calls++;
    if (calls === 2) {
      assert.match(error, /Invalid JSON/);
      assert.equal(attempted.length, 0);
      return { searches: [{ source: 'history', query: 'camera' }] };
    }
    assert.ok(finalRound);
    return { summary: 'camera', evidence: [evidence.find((e: any) => e.text === 'camera').id] };
  });
  const reply = options.target.complete;
  options.target.complete = (async (...args: Parameters<typeof reply>) => {
    if (calls === 0) {
      calls++;
      return { stopReason: 'stop', content: [{ type: 'text', text: '{"searches":[{"source":"mutate"}' }] };
    }
    return reply(...args);
  }) as typeof reply;
  options.store.recordTranscript({ entry_id: 'photo', timestamp: 1, role: 'user', text: 'camera' });
  assert.equal((await research('camera', options)).status, 'found');
  assert.equal(calls, 3);
});
