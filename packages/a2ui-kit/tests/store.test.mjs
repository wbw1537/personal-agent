import assert from 'node:assert/strict';
import test from 'node:test';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import { A2uiStore } from '@homeview/a2ui-kit';

const surfaceId = 'fixture';
const create = { version: '1.0', createSurface: { surfaceId, catalogId: basicCatalog.id,
  dataModel: { status: 'Ready' }, components: [{ id: 'root', component: 'Text', text: { '@path': '/status' } }],
} };
const updateData = value => ({ version: '1.0', updateDataModel: { surfaceId, path: '/status', value } });
const updateText = { version: '1.0', updateComponents: { surfaceId,
  components: [{ id: 'root', component: 'Text', text: 'Updated' }],
} };
const remove = { version: '1.0', deleteSurface: { surfaceId } };
const assistant = (id, ...a2ui) => ({ id, role: 'assistant', a2ui });
const open = assistant('open', create);

function session(t, onAction = () => {}) {
  const store = new A2uiStore(onAction);
  t.after(() => store.dispose());
  return store;
}

test('creates an inline surface owned by the creating assistant message', t => {
  const store = session(t);
  const surfaces = store.sync([{ ...open, id: 'ignored', role: 'user' }, open]);
  assert.deepEqual([...surfaces.keys()], ['open']);
  const [surface] = surfaces.get('open');
  assert.equal(surface.id, surfaceId);
  assert.equal(surface.dataModel.get('/status'), 'Ready');
});

test('updates components and data in place without transferring ownership', t => {
  const store = session(t);
  const surfaces = store.sync([open]);
  const update = assistant('update', updateData('Running'), updateText);
  assert.strictEqual(store.sync([open, update]), surfaces);
  const [surface] = surfaces.get('open');
  assert.equal(surface.dataModel.get('/status'), 'Running');
  assert.equal(surface.componentsModel.get('root').properties.text, 'Updated');
  assert.equal(surfaces.has('update'), false);
});

test('applies only new streaming operations and deduplicates done and repeated replay', t => {
  const store = session(t);
  const surfaces = store.sync([open]);
  const running = updateData('Running');
  const complete = assistant('open', create, running);
  assert.strictEqual(store.sync([complete]), surfaces);
  const [surface] = surfaces.get('open');
  assert.equal(surface.dataModel.get('/status'), 'Running');
  surface.dataModel.set('/status', 'Local input');
  const done = structuredClone(complete);
  assert.strictEqual(store.sync([done, done]), surfaces);
  assert.equal(surface.dataModel.get('/status'), 'Local input');
  assert.strictEqual(store.sync([assistant('open', ...done.a2ui, updateText)]), surfaces);
  assert.equal(surface.dataModel.get('/status'), 'Local input');
  assert.equal(surface.componentsModel.get('root').properties.text, 'Updated');
});

test('removes a deleted surface and lets a later create take ownership', t => {
  const store = session(t);
  const initial = store.sync([open]).get('open')[0];
  const deletion = assistant('close', remove);
  assert.equal(store.sync([open, deletion]).size, 0);
  const surfaces = store.sync([open, deletion, assistant('reopen', create)]);
  assert.deepEqual([...surfaces.keys()], ['reopen']);
  assert.notStrictEqual(surfaces.get('reopen')[0], initial);
});

test('replays prepended episodes before newer updates and deletions', t => {
  const store = session(t);
  const update = assistant('newer', updateData('Newest'));
  const old = assistant('older', updateData('Older'));
  // The newest page has an update to a surface created outside the page.
  assert.equal(store.sync([update]).size, 0);
  const surfaces = store.sync([open, old, update]);
  assert.equal(surfaces.get('open')[0].dataModel.get('/status'), 'Newest');
  assert.strictEqual(store.sync(structuredClone([open, old, update])), surfaces);

  const deletion = assistant('latest', remove);
  store.sync([update, deletion]);
  assert.equal(store.sync([open, old, update, deletion]).size, 0);
});

test('skips corrupt payloads and accepts subsequent valid operations', t => {
  const store = session(t);
  const unsupported = { version: '1.0', callRendererFunction: { surfaceId } };
  const noCatalog = { version: '1.0', createSurface: { surfaceId, catalogId: 'unknown' } };
  const badComponent = { version: '1.0', updateComponents: { surfaceId,
    components: [{ id: 'root', component: 'MissingWidget' }],
  } };
  const surfaces = store.sync([
    { id: 'corrupt', role: 'assistant', a2ui: {} },
    assistant('invalid', null, { ...create, version: 'v0.9' }, unsupported, noCatalog),
    open,
    assistant('update', badComponent, updateData('Still working'),
      { version: '1.0', updateDataModel: { surfaceId, path: '/status' } }),
  ]);
  assert.deepEqual([...surfaces.keys()], ['open']);
  const [surface] = surfaces.get('open');
  assert.equal(surface.dataModel.get('/status'), 'Still working');
  assert.equal(surface.componentsModel.get('root').type, 'Text');
});

test('forwards official renderer actions in the v1.0 HomeView envelope', async t => {
  const received = [];
  const store = session(t, action => received.push(action));
  const [surface] = store.sync([open]).get('open');
  await surface.dispatchAction({ event: {
    name: 'refresh', context: { status: 'Ready' }, userMessage: 'Refresh status', catalogId: basicCatalog.id,
  } }, 'refresh_button');
  await surface.dispatchAction({ event: { name: 'clear' } }, 'clear_button');
  assert.equal(received.length, 2);
  const [{ action: { timestamp } }, { action: { timestamp: clearTime } }] = received;
  assert.equal(new Date(timestamp).toISOString(), timestamp);
  assert.deepEqual(received, [{ version: '1.0', action: {
    name: 'refresh', surfaceId, sourceComponentId: 'refresh_button', timestamp,
    context: { status: 'Ready' }, userMessage: 'Refresh status',
  } }, { version: '1.0', action: {
    name: 'clear', surfaceId, sourceComponentId: 'clear_button', timestamp: clearTime, context: {},
  } }]);
});

test('overlay keeps one mounted model through streaming, deletion, clearing, and replacement', t => {
  const store = session(t);
  const messages = [create];
  const first = store.applyOverlay(messages);
  assert.equal(first.dataModel.get('/status'), 'Ready');
  messages.push(updateData('On screen'));
  assert.strictEqual(store.applyOverlay(messages), first);
  assert.equal(first.dataModel.get('/status'), 'On screen');
  assert.equal(store.applyOverlay([...messages, remove]), null);
  assert.notStrictEqual(store.applyOverlay([create]), first);
  store.clearOverlay();
  assert.equal(store.applyOverlay([]), null);

  const reopened = store.applyOverlay([create]);
  const transcript = store.sync([open]);
  assert.notStrictEqual(transcript.get('open')[0], reopened);
  store.clearOverlay();
  assert.strictEqual(store.sync([open]), transcript);
});
