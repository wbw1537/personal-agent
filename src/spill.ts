import { createHash, randomUUID } from 'node:crypto';
import { link, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ExtensionFactory, ToolResultEvent, ToolResultEventResult } from '@earendil-works/pi-coding-agent';
import { privateMemoryDirectory } from './private-storage.js';

export const toolTextLimit = 16_384;
const headBytes = 6144;
const tailBytes = 4096;

export function resolveSpillDirectory(env: NodeJS.ProcessEnv, sessionDirectory?: string) {
  return env.HOMEVIEW_SPILL_DIR || (sessionDirectory ? join(sessionDirectory, 'spill') : '/var/lib/homeview-agent/spill');
}

function pathComponent(id: string) {
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : 'id-' + createHash('sha256').update(id).digest('hex');
}

function continuationByte(byte: number | undefined) {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function preview(buffer: Buffer, path?: string) {
  let end = headBytes;
  while (continuationByte(buffer[end])) end--;
  let start = buffer.length - tailBytes;
  while (continuationByte(buffer[start])) start++;
  const marker = path ? 'Full output: ' + path : 'Spill storage unavailable';
  return buffer.toString('utf8', 0, end) + '\n\n[Tool output truncated. Original: ' + buffer.length
    + ' UTF-8 bytes. ' + marker + ']\n\n' + buffer.toString('utf8', start);
}

async function writeSpill(directory: string, call: string, buffer: Buffer) {
  const temp = join(directory, '.spill-' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(buffer);
      await file.sync();
    } finally { await file.close(); }
    let path = join(directory, call + '.txt');
    try { await link(temp, path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Compatible providers can reuse an ID on later turns. Keep the earlier artifact intact.
      path = join(directory, call + '-' + randomUUID() + '.txt');
      await link(temp, path);
    }
    return path;
  } finally { await rm(temp, { force: true }); }
}

export async function spillToolResult(event: ToolResultEvent, root: string, episodeId: string): Promise<ToolResultEventResult | undefined> {
  // The model needs the full validation diagnostic to repair an A2UI batch in the same turn.
  if (event.toolName === 'render_a2ui' && event.isError) return;
  const text = event.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
  if (Buffer.byteLength(text) <= toolTextLimit) return;
  const buffer = Buffer.from(text);
  let path: string | undefined;
  try {
    await privateMemoryDirectory(root);
    const directory = await privateMemoryDirectory(join(root, pathComponent(episodeId)));
    path = await writeSpill(directory, pathComponent(event.toolCallId), buffer);
  } catch {
    console.warn(JSON.stringify({ event: 'tool_result_spill_failed', originalBytes: buffer.length }));
  }
  const shortened = { type: 'text' as const, text: preview(buffer, path) };
  const content: ToolResultEvent['content'] = [];
  let replaced = false;
  for (const block of event.content) {
    if (block.type === 'image') content.push(block);
    else if (!replaced) {
      content.push(shortened);
      replaced = true;
    }
  }
  return { content, details: { spillPath: path, originalBytes: buffer.length } };
}

export function toolResultSpillExtension(root: string): ExtensionFactory {
  return pi => {
    pi.on('tool_result', (event, ctx) => spillToolResult(event, root, ctx.sessionManager.getSessionId()));
  };
}
