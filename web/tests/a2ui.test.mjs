import assert from 'node:assert/strict';
import test from 'node:test';
import { A2uiStore } from '../../packages/a2ui-kit/src/index.ts';
import { readTurnEvents } from '../src/sse.ts';

const surfaceId = 'console-fixture';
const create = { version: '1.0', createSurface: { surfaceId,
  catalogId: 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json',
  dataModel: { status: 'Ready' },
  components: [{ id: 'root', component: 'Text', text: { '@path': '/status' } }],
} };
const update = { version: '1.0', updateDataModel: { surfaceId, path: '/status', value: 'Running' } };
const frame = (event, data) => 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';

test('Console SSE feeds the shared store without overwriting local edits at done', async t => {
  const store = new A2uiStore(() => {});
  t.after(() => store.dispose());
  const stream = new Response(
    frame('a2ui', { messages: [create] }) + 'event: a2ui\ndata: invalid json\n\n'
    + frame('a2ui', { messages: [update] }) + frame('done', { turnId: 'turn', text: '', a2ui: [create, update] }),
  ).body;
  let messages = [];
  let mounted;
  const events = [];
  for await (const event of readTurnEvents(stream)) {
    events.push(event.type);
    messages = event.type === 'done' ? event.a2ui : [...messages, ...event.messages];
    const [surface] = store.sync([{ id: 'turn', role: 'assistant', a2ui: messages }]).get('turn');
    mounted ??= surface;
    assert.strictEqual(surface, mounted);
    if (events.length === 1) assert.equal(surface.dataModel.get('/status'), 'Ready');
    if (events.length === 2) {
      assert.equal(surface.dataModel.get('/status'), 'Running');
      surface.dataModel.set('/status', 'Local edit');
    }
  }
  assert.deepEqual(events, ['a2ui', 'a2ui', 'done']);
  assert.equal(mounted.dataModel.get('/status'), 'Local edit');
});
