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
