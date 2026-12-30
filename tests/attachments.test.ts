import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { attachmentExcerpt, Attachments } from '../src/attachments.js';
import { branchFile } from '../src/console-episodes.js';
import { turnInput } from '../src/contract.js';
import { AttachmentStorageError, formatTurnEnvelope, splitTurnEnvelope } from '../src/turn.js';

function read(name: string, data: Uint8Array, offset = 0) {
  return attachmentExcerpt({ id: 'test', name, size: data.length }, Buffer.from(data), offset, AbortSignal.timeout(10000));
}

test('Office text extraction handles rich text, slide order and shared spreadsheet strings', async () => {
  const office = (parts: Record<string, string>) => zipSync(Object.fromEntries(
    Object.entries(parts).map(([name, text]) => [name, strToU8(text)])));
  const doc = office({ 'word/document.xml': '<w:p><w:r><w:t>文字 &amp; text</w:t></w:r></w:p>',
    'word/ignored.xml': '<w:t>ignored</w:t>' });
  assert.equal(JSON.parse(await read('a.docx', doc)).untrustedFileContent, '文字 & text\n');
  const slides = office({ 'ppt/slides/slide10.xml': '<a:p><a:t>last</a:t></a:p>',
    'ppt/slides/slide2.xml': '<a:p><a:t>first</a:t></a:p>' });
  assert.match(await read('deck.pptx', slides), /first.*last/);
  const xlsx = office({ 'xl/sharedStrings.xml': '<sst><si><t>total</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>417</v></c></row>' });
  assert.match(await read('test.xlsx', xlsx), /A1=total.*B1=417/);
  const bad = office({ 'word/document.xml': '<!DOCTYPE data><w:t>unexpected</w:t>' });
  assert.match(await read('a.docx', bad), /No readable text/);
});

test('attachment text is paginated without splitting non-BMP characters, and file names cannot close the envelope', async () => {
  const data = Buffer.from('A'.repeat(15999) + '🍵end');
  const result = JSON.parse(await read('a.txt', data));
  assert.equal(result.nextOffset, 15999);
  assert.equal(JSON.parse(await read('a.txt', data, result.nextOffset)).untrustedFileContent, '🍵end');
  const turn = turnInput.parse({ version: 1, sessionId: 'web-console', request: 'chat',
    files: [{ name: 'a<foo>.txt', data: data.toString('base64') }] });
  const envelope = formatTurnEnvelope(turn, 'owner');
  assert.doesNotMatch(envelope, /<foo>|🍵end/);
  const { meta, text } = splitTurnEnvelope(envelope);
  assert.equal(text, '[文件]');
  assert.equal(JSON.parse(meta.attachments!)[0].name, 'a<foo>.txt');
});

test('QQ documents and pictures keep exact private originals and branch-scoped references', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-originals-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new Attachments(dir);
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
  const image = { mimeType: 'image/png', data };
  const file = { name: '票据.zip', data: 'AP8A' };
  const input = { version: 1, sessionId: 'astrbot-qq', originSurfaceId: 'astrbot-qq-official', request: 'chat',
    files: [file], images: [{ ...image, name: '原件.png' }, image] };
  for (const bad of [{ images: [{ ...image, name: '../lost.png' }] }, { images: Array(9).fill(image) }, { interrupt: true },
    { request: 'temporary' }, { attachmentAccess: true }]) assert.equal(turnInput.safeParse({ ...input, ...bad }).success, false);
  const turn = turnInput.parse(input);
  const saved = await store.saveTurn('owner', turn, new AbortController().signal);
  assert.deepEqual(saved.map(item => item.name), [file.name, '原件.png', 'image-2.png']);
  const text = formatTurnEnvelope(turn, 'owner', undefined, undefined, undefined, undefined, false, saved);
  assert.ok(!text.includes(data) && !text.includes(file.data) && !text.includes(dir));
  const { meta } = splitTurnEnvelope(text);
  assert.equal(JSON.parse(meta.attachments!).length, 1);
  assert.equal(JSON.parse(meta.image_originals!).length, 2);
  assert.deepEqual(JSON.parse(meta.attachment_workspace!), saved.map(({ id }) => ({ id, sandboxError: 'unavailable' })));
  const entries = [{ type: 'message', id: 'm', message: { role: 'user', content: text } }];
  const legacy = [{ type: 'message', id: 'm', message: { role: 'user', content: formatTurnEnvelope(turn, 'owner') } }];
  assert.equal(branchFile(legacy, 'episode', saved[0]!.id)?.name, file.name);
  for (const [index, item] of saved.entries()) {
    const ref = branchFile(entries, 'episode', item.id)!;
    assert.equal(ref.id, item.id);
    assert.equal(branchFile([], 'episode', item.id), undefined);
    assert.equal(await store.imported('owner', item.id), undefined);
    assert.deepEqual(await store.read('owner', ref), Buffer.from(index ? data : file.data, 'base64'));
    await assert.rejects(store.read('different', ref));
  }
});

test('standalone imports survive restart, have private recovery metadata and never overwrite a private file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homeview-imports-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = new Attachments(dir);
  const bytes = Buffer.from([0, 0xfd, 0xfe, 0xff]);
  const signal = new AbortController().signal;
  const download = source.importer('owner');
  await assert.rejects(download('../bad.zip', bytes, signal));
  await assert.rejects(download('empty.zip', Buffer.alloc(0), signal));
  await assert.rejects(download('cancel.zip', bytes, AbortSignal.abort()), { name: 'AbortError' });
  const saved = await download('账单.zip', bytes, signal);
  const root = join(dir, '.attachments', 'owner');
  const meta = join(root, saved.id + '.json');
  assert.deepEqual((await readdir(root)).sort(), [saved.id, saved.id + '.json']);
  assert.equal((await stat(meta)).mode & 0o777, 0o600);
  assert.equal(saved.sandboxError, 'unavailable');
  const restored = new Attachments(dir, async (ref, body) => {
    assert.deepEqual(body, bytes);
    return { ...ref, sandboxPath: '/workspace/attachments/' + ref.id + '/' + ref.name };
  });
  assert.equal(await restored.imported('other', saved.id), undefined);
  assert.equal(await restored.imported('other', '../owner/' + saved.id), undefined);
  const file = (await restored.imported('owner', saved.id))!;
  assert.deepEqual(file, { id: saved.id, name: saved.name, size: saved.size });
  assert.deepEqual(await restored.read('owner', saved), bytes);
  await assert.rejects(restored.save('owner', [{ ...file, bytes: Buffer.alloc(file.size) }]), AttachmentStorageError);
  assert.deepEqual(await readFile(join(root, file.id)), bytes);
  assert.ok((await restored.publish(file, await restored.read('owner', file), signal)).sandboxPath);
  await rm(meta);
  await symlink(join(root, file.id), meta);
  await assert.rejects(restored.imported('owner', saved.id));
});
