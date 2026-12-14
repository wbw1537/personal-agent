import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { ToolResultEvent } from '@earendil-works/pi-coding-agent';
import { pruneExpiredSpills, resolveSpillDirectory, spillToolResult, toolTextLimit } from '../src/spill.js';

const event = (text: string): ToolResultEvent => ({
  type: 'tool_result',
  toolName: 'fixture',
  toolCallId: 'call-1',
  input: {},
  content: [{ type: 'text', text }],
  structuredContent: { text },
  details: { raw: text },
  isError: false,
});

test('spill resolution uses an explicit override, the private session directory, then the service default', () => {
  assert.equal(resolveSpillDirectory({ HOMEVIEW_SPILL_DIR: '/tmp/explicit' }, '/tmp/sessions'), '/tmp/explicit');
  assert.equal(resolveSpillDirectory({}, '/tmp/sessions'), '/tmp/sessions/spill');
  assert.equal(resolveSpillDirectory({}), '/var/lib/homeview-agent/spill');
});

test('spill is byte-bounded, UTF-8 safe, private, and collision-safe for reused call IDs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'homeview-spill-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const override = resolveSpillDirectory({ HOMEVIEW_SPILL_DIR: root }, join(root, 'unused'));
  assert.equal(await spillToolResult(event('x'.repeat(toolTextLimit)), override, 'episode'), undefined);
  const raw = 'a' + '🪴'.repeat(2200) + 'hidden middle sentinel' + '界'.repeat(3000) + 'zz';
  const args = event(raw);
  args.content = [{ type: 'text', text: raw.slice(0, 4001) }, { type: 'image', data: 'AA==', mimeType: 'image/png' },
    { type: 'text', text: raw.slice(4001) }];
  const result = (await spillToolResult(args, override, 'episode'))!;
  const file = join(root, 'episode', 'call-1.txt');
  assert.equal(await readFile(file, 'utf8'), raw);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(root, 'episode'))).mode & 0o777, 0o700);
  const content = result.content!;
  assert.equal(content[1]?.type, 'image');
  assert.equal(result.structuredContent, undefined);
  const text = content[0]!.type === 'text' ? content[0]!.text : '';
  const [head, marker, tail] = text.split('\n\n');
  assert.equal(head, raw.slice(0, head!.length));
  assert.equal(tail, raw.slice(-tail!.length));
  assert.equal(Buffer.byteLength(head!), 6141);
  assert.equal(Buffer.byteLength(tail!), 4094);
  assert.doesNotMatch(text, /hidden middle sentinel|\uFFFD/);
  assert.equal(marker, '[Tool output truncated. Original: ' + Buffer.byteLength(raw) + ' UTF-8 bytes. Full output: ' + file + ']');

  const repeated = (await spillToolResult(event(raw + '!'), root, 'episode'))!;
  const repeatedPath = (repeated.details as { spillPath: string }).spillPath;
  assert.notEqual(repeatedPath, file);
  assert.equal(await readFile(file, 'utf8'), raw);
  assert.equal(await readFile(repeatedPath, 'utf8'), raw + '!');
  const unsafe = (await spillToolResult({ ...event(raw), toolCallId: '../../other' }, root, '../outside'))!;
  assert.match((unsafe.details as { spillPath: string }).spillPath.slice(root.length), /^\/id-[0-9a-f]{64}\/id-[0-9a-f]{64}\.txt$/);
});

test('the guard still bounds the result when the configured spill path is unavailable', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const result = (await spillToolResult(event('x'.repeat(toolTextLimit + 1)), 'relative-spill', 'episode'))!;
  const block = result.content?.[0];
  assert.ok(block?.type === 'text');
  assert.match(block.text, /Spill storage unavailable/);
  assert.ok(Buffer.byteLength(block.text) < toolTextLimit);
  assert.equal(warning.mock.callCount(), 1);
});

test('pruneExpiredSpills deletes expired spill files and empty dirs while retaining recent ones', async t => {
  const root = await mkdtemp(join(tmpdir(), 'homeview-spill-prune-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const raw = 'z'.repeat(toolTextLimit + 100);
  await spillToolResult(event(raw), root, 'ep-old');
  await spillToolResult(event(raw), root, 'ep-new');
  const oldFile = join(root, 'ep-old', 'call-1.txt');
  const newFile = join(root, 'ep-new', 'call-1.txt');
  const now = Date.now();
  const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
  await utimes(oldFile, tenDaysAgo, tenDaysAgo);
  const removed = await pruneExpiredSpills(root, 7 * 24 * 60 * 60 * 1000, now);
  assert.equal(removed, 1);
  await assert.rejects(stat(oldFile));
  await assert.rejects(stat(join(root, 'ep-old')));
  assert.equal((await stat(newFile)).isFile(), true);
});

test('nested tool calls with parentToolCallId bypass spill truncation so codemode scripts receive full JSON', async t => {
  const root = await mkdtemp(join(tmpdir(), 'homeview-spill-nested-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested: ToolResultEvent = {
    ...event(JSON.stringify({ id: 'task-1', finalText: 'x'.repeat(toolTextLimit + 1024) })),
    toolName: 'mcp__codex__worker_task',
    parentToolCallId: 'call-codemode-1',
  };
  assert.equal(await spillToolResult(nested, root, 'ep-nested'), undefined);
  await assert.rejects(stat(join(root, 'ep-nested')));
});
