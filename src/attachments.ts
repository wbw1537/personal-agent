import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateMemoryDirectory } from './private-storage.js';
import { fileRefs, type Turn } from './contract.js';
import type { FileRef } from './turn-files.js';

export function recordedFiles(value?: string) {
  if (!value) return;
  try { return fileRefs.safeParse(JSON.parse(value)).data; }
  catch { return; }
}

export class Attachments {
  private temporary?: Promise<string>;
  constructor(private directory?: string) {}

  private async root(principal: string) {
    if (!/^[a-z0-9_-]{1,80}$/.test(principal)) throw Error('Invalid principal');
    const root = this.directory
      ? await privateMemoryDirectory(join(this.directory, '.attachments'))
      : await (this.temporary ??= mkdtemp(join(tmpdir(), 'agent-attachments-')));
    return privateMemoryDirectory(join(root, principal));
  }

  async save(principal: string, files: NonNullable<Turn['files']>) {
    fileRefs.parse(files.map(({ id, name, size }) => ({ id, name, size })));
    const root = await this.root(principal);
    const created: string[] = [];
    try {
      for (const file of files) {
        const path = join(root, file.id);
        const handle = await open(path, 'wx', 0o600);
        created.push(path);
        try { await handle.writeFile(file.bytes); }
        finally { await handle.close(); }
      }
    } catch (error) {
      await Promise.allSettled(created.map(path => rm(path)));
      throw error;
    }
  }

  async read(principal: string, file: FileRef) {
    fileRefs.parse([file]);
    const path = join(await this.root(principal), file.id);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.size !== file.size
        || (info.mode & 0o777) !== 0o600) throw Error('Invalid attachment');
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  async close() {
    if (this.temporary) await rm(await this.temporary, { recursive: true, force: true });
  }
}

// Keep parsers for compressed documents off the Agent event loop. They receive
// bytes over stdin, never a caller-controlled path or credentials.
function documentText(bytes: Buffer, format: string, signal: AbortSignal) {
  const dev = import.meta.url.endsWith('.ts');
  const script = fileURLToPath(new URL(dev ? './attachment-document.ts' : './attachment-document.js', import.meta.url));
  return new Promise<string>((resolve, reject) => {
    const child = execFile(process.execPath, ['--max-old-space-size=192', ...(dev ? ['--import', 'tsx'] : []), script, format],
      { env: {}, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, signal },
      (error, stdout) => error ? reject(Error('Document unavailable')) : resolve(stdout));
    child.stdin!.on('error', () => {}).end(bytes);
  });
}

export async function attachmentExcerpt(file: FileRef, bytes: Buffer, offset: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const format = extname(file.name).slice(1).toLowerCase();
  const document = ['pdf', 'docx', 'pptx', 'xlsx'].includes(format);
  let text: string;
  try {
    text = document ? await documentText(bytes, format, signal) : new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0') || !text.trim()) throw Error();
  } catch {
    signal.throwIfAborted();
    return 'No readable text. Supported inputs include UTF-8 text, text PDFs and unencrypted DOCX, PPTX and XLSX. Scans require OCR.';
  }
  const chunk = text.slice(offset, offset + 16000).replace(/[\uD800-\uDBFF]$/, '');
  return JSON.stringify({ untrustedFileContent: chunk, totalCharacters: text.length,
    ...(offset + chunk.length < text.length && { nextOffset: offset + chunk.length }) });
}
