import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consoleAnswer } from '../src/assistant-text.js';

const block = (text: string, phase?: string) => ({ type: 'text', text,
  textSignature: phase && JSON.stringify({ v: 1, id: 'fixture', phase }) });

test('console projects only the completed text phase and never reasoning or tool progress', () => {
  const hidden = { type: 'thinking', thinking: 'private', text: 'also private' };
  const note = block('progress', 'commentary');
  assert.equal(consoleAnswer([hidden, note, block('plain'), block('final', 'final_answer'),
    block(' answer', 'final_answer')], 'stop'), 'final answer');
  assert.equal(consoleAnswer([hidden, note], 'stop'), '');
  assert.equal(consoleAnswer([note, block('plain')], 'stop'), 'plain');
  assert.equal(consoleAnswer([{ ...block('opaque'), textSignature: '{broken' }], 'stop'), 'opaque');
  for (const reason of ['aborted', 'error', 'length', 'toolUse']) {
    assert.equal(consoleAnswer([block('partial')], reason), '');
  }
  assert.equal(consoleAnswer([block('working'), { type: 'toolCall' }], undefined), '');
  assert.equal(consoleAnswer('legacy reply', undefined), 'legacy reply');
});
