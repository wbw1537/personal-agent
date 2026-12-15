import assert from 'node:assert/strict';
import test from 'node:test';
import { usesPlan, levelsFor, retainThinking, turnSelection } from '../src/models.ts';

const catalog = {
  models: [
    { id: 'deepseek/flash', model: 'flash', thinkingLevels: ['off', 'low'] },
    { id: 'google/hydrogen', model: 'hydrogen', thinkingLevels: ['high', 'minimal', 'max'] },
  ],
  presets: [
    { alias: 'text', modelId: 'deepseek/flash', thinkingLevel: 'low' },
    { alias: 'heavy', modelId: 'google/hydrogen', thinkingLevel: 'high' },
  ],
};

test('automatic selection uses the ordered union and omits implicit fields', () => {
  assert.deepEqual(levelsFor(catalog, ''), ['off', 'minimal', 'low', 'high', 'max']);
  assert.deepEqual(turnSelection(catalog, '', ''), {});
  assert.deepEqual(turnSelection(catalog, '', 'max'), { thinkingLevel: 'max' });
});

test('preset alias and physical ID stay distinct in the request', () => {
  assert.deepEqual(levelsFor(catalog, 'heavy'), levelsFor(catalog, 'google/hydrogen'));
  assert.deepEqual(turnSelection(catalog, 'heavy', ''), { model: 'heavy' });
  assert.deepEqual(turnSelection(catalog, 'google/hydrogen', 'minimal'),
    { model: 'google/hydrogen', thinkingLevel: 'minimal' });
});

test('switching models retains compatible levels and resets other levels to default', () => {
  assert.equal(retainThinking(catalog, 'google/hydrogen', 'high'), 'high');
  assert.equal(retainThinking(catalog, 'text', 'high'), '');
  assert.equal(retainThinking(catalog, 'deepseek/flash', 'off'), 'off');
  assert.deepEqual(turnSelection(catalog, 'text', 'high'), { model: 'text' });
});

test('subscription notice follows aliases without labelling an API-key model', () => {
  const menu = { models: [], presets: [{ alias: 'heavy', modelId: 'chatgpt/gpt-6.3-astra', thinkingLevel: 'high' }] };
  assert.equal(usesPlan(menu, 'heavy'), true);
  assert.equal(usesPlan(menu, 'chatgpt/gpt-6.3-astra'), true);
  assert.equal(usesPlan(menu, 'openai/gpt-6.3-astra'), false);
  assert.equal(usesPlan(menu, ''), false);
});
