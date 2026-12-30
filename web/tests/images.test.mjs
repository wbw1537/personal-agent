import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPhotos, turnPhotos } from '../src/images.ts';

const first = { mimeType: 'image/png', data: 'iVBORw0KGgo=', size: 8, preview: 'local preview' };
const second = { mimeType: 'image/jpeg', data: '/9j/', size: 3 };

test('picker, paste and drop enforce limits across batches before reading files', () => {
  const full = { type: 'image/webp', size: 20 * 1024 * 1024 - first.size };
  assert.equal(checkPhotos([first], [full]), undefined);
  assert.match(checkPhotos([first], [{ ...full, size: full.size + 1 }]), /20 MiB/);
  const files = Array(8).fill({ type: 'image/gif', size: 10 });
  assert.equal(checkPhotos([first], files), undefined);
  assert.match(checkPhotos([first, second], files), /9 张/);
  assert.match(checkPhotos([], [{ type: 'image/svg+xml', size: 100 }]), /PNG/);
  assert.match(checkPhotos([], [{ type: 'image/jpeg', size: 0 }]), /为空/);
});

test('ordered image bytes, MIME types and optional original names go on the wire', () => {
  assert.deepEqual(turnPhotos([]), {});
  assert.deepEqual(turnPhotos([first, second]), {
    images: [{ mimeType: 'image/png', data: first.data }, { mimeType: 'image/jpeg', data: second.data }],
  });
  assert.deepEqual(turnPhotos([{ ...first, name: '照片.png' }]), {
    images: [{ mimeType: 'image/png', data: first.data, name: '照片.png' }],
  });
});

import { checkAttachments, pastedFile, turnAttachments } from '../src/images.ts';
test('large pastes and pastes that would truncate become intact, uniquely named text files', async () => {
  assert.equal(pastedFile('短句'.repeat(999), [], 32000), undefined);
  const source = '短句'.repeat(1000) + '\n   ';
  const pasted = pastedFile(source, [], 32000);
  assert.equal(await pasted.text(), source);
  assert.equal(pasted.name, '粘贴的文本.txt');
  assert.equal(pastedFile('ab', [], 1).name, pasted.name);
  assert.equal(pastedFile('abc\n'.repeat(49), [pasted], 32000).name, '粘贴的文本 (2).txt');
  assert.equal(pastedFile('abc\n'.repeat(48), [], 32000), undefined);
});
test('mixed attachments share one budget and keep local previews off the wire', () => {
  const local = new File(['abc'], 'notes.txt');
  const doc = { local, name: local.name, data: 'YWJj', size: 3 };
  assert.equal(checkAttachments([first], [local]), undefined);
  assert.match(checkAttachments([first], Array(9).fill(local)), /9/);
  assert.match(checkAttachments([first], [{ ...doc, size: 20 * 1024 * 1024 }]), /20 MiB/);
  assert.deepEqual(turnAttachments([doc, first]), { files: [{ name: 'notes.txt', data: 'YWJj' }], ...turnPhotos([first]) });
});
