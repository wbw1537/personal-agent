import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { attachmentExcerpt } from '../src/attachments.js';
import { turnInput } from '../src/contract.js';
import { formatTurnEnvelope, splitTurnEnvelope } from '../src/turn.js';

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
