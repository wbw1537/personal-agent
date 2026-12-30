import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateMemoryDirectory, readPrivateDocument } from './private-storage.js';
import { attachmentId, fileRefs, type Turn } from './contract.js';
import type { SandboxAttachment } from './sandbox.js';
import { AttachmentStorageError } from './turn.js';
import type { AttachmentReceipt, FileRef } from './turn-files.js';
import { maxImageBytes } from './turn-images.js';

export type ImportAttachment = (name: string, bytes: Buffer, signal: AbortSignal) => Promise<AttachmentReceipt>;

export function recordedFiles(value?: string) {
  if (!value) return;
  try { return fileRefs.safeParse(JSON.parse(value)).data; }
  catch { return; }
}

export class Attachments {
  private temporary?: Promise<string>;
  constructor(private directory?: string, private sandbox?: SandboxAttachment) {}

  private async root(principal: string) {
    if (!/^[a-z0-9_-]{1,80}$/.test(principal)) throw Error('Invalid principal');
    const root = this.directory
      ? await privateMemoryDirectory(join(this.directory, '.attachments'))
      : await (this.temporary ??= mkdtemp(join(tmpdir(), 'agent-attachments-')));
    return privateMemoryDirectory(join(root, principal));
  }

  async save(principal: string, files: readonly (FileRef & { bytes: Buffer })[],
    signal = new AbortController().signal, standalone = false) {
    signal.throwIfAborted();
    const refs = fileRefs.parse(files.map(({ id, name, size }) => ({ id, name, size })));
    if (files.some(file => !Buffer.isBuffer(file.bytes) || file.size !== file.bytes.length)
      || files.reduce((total, file) => total + file.size, 0) > maxImageBytes) throw Error('Invalid attachment size');
    const created: string[] = [];
    async function create(path: string, data: string | Buffer) {
      const handle = await open(path, 'wx', 0o600);
      created.push(path);
      try {
        await handle.writeFile(data, { signal });
        await handle.sync();
      } finally { await handle.close(); }
    }
    try {
      const root = await this.root(principal);
      for (const { id, name, size, bytes } of files) {
        await create(join(root, id), bytes);
        // Downloads have no user message. Only these get a private lookup by ID.
        // Uploaded files still require a matching visible branch entry.
        if (standalone) await create(join(root, id + '.json'), JSON.stringify([{ id, name, size }]));
      }
      const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try { await directory.sync(); } finally { await directory.close(); }
    } catch {
      await Promise.allSettled(created.map(path => rm(path)));
      signal.throwIfAborted();
      throw new AttachmentStorageError();
    }
    // Keep originals when publishing a workspace copy fails or is interrupted.
    return Promise.all(refs.map((ref, i) => this.publish(ref, files[i]!.bytes, signal)));
  }

  saveTurn(principal: string, turn: Turn, signal: AbortSignal) {
    const images = (turn.images ?? []).map(({ name, mimeType, data }, i) => {
      const bytes = Buffer.from(data, 'base64');
      const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6);
      return { id: randomUUID(), name: name ?? 'image-' + (i + 1) + '.' + ext, size: bytes.length, bytes };
    });
    return this.save(principal, [...(turn.files ?? []), ...images], signal);
  }

  importer(principal: string): ImportAttachment {
    return async (name, bytes, signal) => {
      const saved = await this.save(principal, [{ id: randomUUID(), name, bytes, size: bytes.length }], signal, true);
      return saved[0]!;
    };
  }

  async imported(principal: string, id: string) {
    if (!attachmentId.safeParse(id).success) return;
    const data = readPrivateDocument(join(await this.root(principal), id + '.json'), 2048);
    const ref = recordedFiles(data)?.[0];
    if (ref?.id === id) return ref;
  }

  async publish({ id, name, size }: FileRef, bytes: Buffer, signal: AbortSignal): Promise<AttachmentReceipt> {
    signal.throwIfAborted();
    if (!this.sandbox) return { id, name, size, sandboxError: 'unavailable' };
    return this.sandbox({ id, name, size }, bytes, signal);
  }

  async read(principal: string, { id, name, size }: FileRef) {
    fileRefs.parse([{ id, name, size }]);
    const path = join(await this.root(principal), id);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.size !== size
        || (info.mode & 0o7777) !== 0o600) throw Error('Invalid attachment');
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
