import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSpeechPayload, buildTranscriptionForm, MAX_SPEECH_CHARS, splitSpeechChunks, STT_MODEL, TTS_FORMAT, TTS_MODEL, TTS_VOICE,
} from '../src/voice-protocol.ts';

test('transcription form includes required Voice Gateway model and file fields', () => {
  const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' });
  const form = buildTranscriptionForm(blob, 'webm');
  assert.equal(form.get('model'), STT_MODEL);
  assert.equal(form.get('response_format'), 'json');
  const file = form.get('file');
  assert.ok(file instanceof File);
  assert.equal(file.name, 'recording.webm');
});

test('speech payload includes required Voice Gateway fields', () => {
  assert.deepEqual(buildSpeechPayload('你好世界'), {
    model: TTS_MODEL,
    voice: TTS_VOICE,
    response_format: TTS_FORMAT,
    input: '你好世界',
  });
});

test('splitSpeechChunks sanitizes markdown and bounds each chunk within 500 chars', () => {
  const text = '# 标题\n\n请看 [文档](https://example.com) 和 `code`。\n```js\nconsole.log(1)\n```\n' + '这是一段较长的测试句子。'.repeat(60);
  const chunks = splitSpeechChunks(text);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= MAX_SPEECH_CHARS);
    assert.ok(!chunk.includes('https://'));
    assert.ok(!chunk.includes('console.log'));
  }
});
