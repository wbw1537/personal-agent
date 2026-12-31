import assert from 'node:assert/strict';
import { test } from 'node:test';
import { turnInput, type Turn } from '../src/contract.js';
import { fixtureRunner } from '../src/fixture.js';
import { diagramGuidance, formatSettings, resolveOutput } from '../src/output-formats.js';
import { formatTurnEnvelope, splitTurnEnvelope } from '../src/turn.js';

const qq = turnInput.parse({ version: 1, sessionId: 'astrbot-' + 'a'.repeat(64), originSurfaceId: 'astrbot-qq-official',
  text: 'continue', inputMode: 'speech', replyModes: ['text'], request: 'chat' });
const consoleTurn = { ...qq, sessionId: 'web-console', originSurfaceId: 'web-console' };
const homeview: Turn = { ...consoleTurn, request: 'temporary', sessionId: 'desk', originSurfaceId: 'living-room' };

test('the delivery mode, adapter and published preference jointly select reply formats', () => {
  assert.deepEqual(resolveOutput(qq), { channel: 'qq', formats: ['text', 'markdown'] });
  assert.deepEqual(resolveOutput(consoleTurn), { channel: 'console', formats: ['text', 'markdown', 'a2ui', 'svg', 'mermaid'] });
  assert.deepEqual(resolveOutput({ ...consoleTurn, replyModes: ['speech'] }).formats, ['text']);
  assert.deepEqual(resolveOutput({ ...homeview, replyModes: ['text', 'speech'] }).formats, ['text', 'a2ui']);
  assert.deepEqual(resolveOutput({ ...consoleTurn, trigger: { source: 'ha', kind: 'test', quietHours: false } }).formats, ['text']);
  for (const originSurfaceId of ['astrbot-telegram', 'unknown-chat']) {
    assert.deepEqual(resolveOutput({ ...qq, originSurfaceId }).formats, ['text']);
  }
  const settings = formatSettings.parse({ default: ['a2ui'], overrides: { console: [], qq: ['a2ui', 'text'] } });
  assert.deepEqual(resolveOutput(consoleTurn, settings).formats, ['text']);
  assert.deepEqual(resolveOutput(qq, settings).formats, ['text']);
  assert.deepEqual(resolveOutput(homeview, settings).formats, ['text', 'a2ui']);
  const { meta, text } = splitTurnEnvelope(formatTurnEnvelope(qq, 'owner'));
  assert.equal(text, 'continue');
  assert.equal(meta.channel, 'qq');
  assert.equal(meta.output_formats, 'text,markdown');
  assert.match(meta.output_guidance!, /Markdown/);
  assert.equal(turnInput.safeParse({ ...qq, outputFormats: ['a2ui'] }).success, false);
});

test('fixture delivery respects the QQ cap even with a visual request and action', async () => {
  const action = { version: '1.0', action: { surfaceId: 'card', name: 'refresh', sourceComponentId: 'button',
    timestamp: new Date().toISOString() } };
  const signal = AbortSignal.timeout(1000);
  const result = await fixtureRunner(turnInput.parse({ ...qq, request: 'preview', a2uiAction: action }), signal);
  assert.equal(result.a2ui, undefined);
  assert.ok((await fixtureRunner(homeview, signal)).a2ui?.length);
});

test('image-only and captioned QQ turns use bounded inline images without URLs in metadata', () => {
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=' };
  const raw = { ...qq, text: '', images: [image] };
  const parsed = turnInput.parse(raw);
  assert.deepEqual(parsed.images, [{ mimeType: image.mimeType, bytes: Buffer.from(image.data, 'base64') }]);
  const envelope = formatTurnEnvelope(parsed, 'owner');
  assert.equal(parsed.text, '[图片]');
  assert.equal(splitTurnEnvelope(envelope).meta.image_count, '1');
  assert.match(envelope, /commentary/);
  assert.ok(!envelope.includes(image.data));
  assert.equal(turnInput.parse({ ...raw, text: '看看', images: [image, image] }).text, '看看');
  for (const images of [[], Array(10).fill(image), [{ ...image, data: image.data + '!' }],
    [{ ...image, mimeType: 'image/jpeg' }], [{ url: 'https://example.invalid/1' }]]) {
    assert.ok(!turnInput.safeParse({ ...raw, images }).success);
  }
  const sized = (bytes: number) => {
    const data = Buffer.alloc(bytes);
    Buffer.from(image.data, 'base64').copy(data);
    return { ...image, data: data.toString('base64') };
  };
  const first = Array(8).fill(sized(2 * 1024 * 1024));
  assert.equal(turnInput.parse({ ...raw, images: [...first, sized(4 * 1024 * 1024)] }).images?.length, 9);
  assert.ok(!turnInput.safeParse({ ...raw, images: [...first, sized(4 * 1024 * 1024 + 1)] }).success);
});

test('diagram guidance follows delivery, including literal source and type-specific overrides', () => {
  const output = resolveOutput(consoleTurn, { default: ['svg', 'mermaid'], overrides: { console: ['svg'] } });
  const prompt = formatTurnEnvelope(consoleTurn, 'owner', undefined, new Date(), undefined, output, true);
  assert.doesNotMatch(prompt, /fenced svg/);
  const guide = diagramGuidance(output.formats);
  assert.match(guide, /fenced svg/);
  assert.match(guide, /literal source/);
  assert.match(prompt, /远程浏览器/);
  assert.doesNotMatch(guide, /mermaid/);
  for (const turn of [qq, homeview, { ...consoleTurn, replyModes: ['text','speech'] as Turn['replyModes'] }]) {
    assert.equal(diagramGuidance(resolveOutput(turn).formats), '');
    assert.doesNotMatch(formatTurnEnvelope(turn, 'owner'), /fenced svg|mermaid|远程浏览器/);
  }
});
