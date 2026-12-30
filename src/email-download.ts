import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { ImportAttachment } from './attachments.js';
import { validFileName } from './turn-files.js';
import { maxImageBytes } from './turn-images.js';

// @n24q02m/email sends a JSON string inside content[].text as well as a
// structuredContent object. Each includes content_base64 and file.blob.
// Remove all copies before either SDK buffers the JSON/SSE frame. Only
// structuredContent.content_base64 supplies bytes. The SDK
// still validates and correlates the real response before anything is saved.
const current = new AsyncLocalStorage<Transfer>();
const maxEncoded = 4 * Math.ceil(maxImageBytes / 3);
const maxEnvelope = 1_000_000;
const bad = 'Invalid email attachment. No file imported.';
const large = 'Email attachment exceeds the 20 MiB file limit. No file imported.';

export const isEmailDownload = (name: string, args: Record<string, unknown>) =>
  name === 'mcp__email__attachments' && args.action === 'download';

class Transfer {
  readonly marker = randomUUID();
  readonly chunks: Buffer[] = [];
  error?: string;
  bytes = 0;
  captured = false;
  sent = false;
  readonly signal: AbortSignal;
  private readonly stop = new AbortController();
  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, this.stop.signal]);
  }

  private rejectStream(reason: string): never {
    // The headless SDK reports SSE disconnects on the transport only. Also
    // cancel this RPC so one bad response cannot hold the mailbox queue.
    this.error = reason;
    this.stop.abort();
    throw Error(reason);
  }

  // Invalid and oversized files are local failures. Discard the rest of the
  // value without retaining it or treating the connection as broken.
  append(encoded: string) {
    if (!encoded || this.error) return;
    const chunk = Buffer.from(encoded, 'base64');
    this.bytes += chunk.length;
    if (this.bytes > maxImageBytes) this.error = large;
    else if (chunk.toString('base64') !== encoded) this.error = bad;
    else this.chunks.push(chunk);
  }

  filter() {
    // Both serializers use double quotes. Keep enough lookbehind for a key,
    // bounded JSON whitespace and the opening quote across a chunk boundary.
    const key = /(\\"|")(content_base64|blob)\1[ \t]{0,16}:[ \t]{0,16}\1/;
    const lookbehind = 64;
    let tail = '', partial = '', field: 'body' | 'mirror' | undefined;
    let wireBytes = 0, envelope = 0;
    const emit = (out: TransformStreamDefaultController<Uint8Array>, text: string) => {
      envelope += text.length;
      if (envelope > maxEnvelope) this.rejectStream(bad);
      out.enqueue(Buffer.from(text, 'latin1'));
    };
    const consume = (input: string, out: TransformStreamDefaultController<Uint8Array>, eof: boolean) => {
      let value = tail + input;
      tail = '';
      while (value.length) {
        if (field) {
          const end = value.search(/[^A-Za-z0-9+/=]/);
          if (field === 'body') {
            const block = partial + (end === -1 ? value : value.slice(0, end));
            // Hold the final quartet until the delimiter so padding can
            // only occur at the very end, even on one-byte network reads.
            const n = end === -1 ? Math.max(0, Math.floor((block.length - 4) / 65536) * 65536) : block.length;
            if (n > 0) {
              const encoded = block.slice(0, n);
              if (end === -1 && encoded.includes('=')) this.error = bad;
              this.append(encoded);
            }
            partial = block.slice(n);
          }
          if (end === -1) return;
          value = value.slice(end);
          field = undefined;
          continue;
        }
        const match = key.exec(value);
        if (!match) {
          // A complete SSE event must be delivered even if the server keeps
          // the response open. A field opener cannot straddle a line break.
          const n = eof ? value.length : Math.max(value.lastIndexOf('\n') + 1,
            value.lastIndexOf('\r') + 1, value.length - lookbehind);
          if (n) emit(out, value.slice(0, n));
          tail = value.slice(n);
          return;
        }
        const n = match.index + match[0].length;
        field = match[1] === '"' && match[2] === 'content_base64' ? 'body' : 'mirror';
        if (field === 'body') {
          if (this.captured) this.error = bad;
          this.captured = true;
        }
        emit(out, value.slice(0, n) + this.marker);
        value = value.slice(n);
      }
    };
    return new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, out) => {
        wireBytes += chunk.byteLength;
        if (wireBytes > 4 * maxEncoded + maxEnvelope) this.rejectStream(large);
        // latin1 is a byte-preserving view, including split UTF-8 filenames.
        consume(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1'), out, false);
      },
      flush: out => consume('', out, true),
    });
  }
}

// The SDK may wrap an error from a response stream in a protocol error.
// Check the local transfer, never an error message supplied by a server.
export const emailTransferError = () => current.getStore()?.error;

export async function emailFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const transfer = current.getStore();
  const rpc = transfer && init?.method === 'POST' && typeof init.body === 'string' && JSON.parse(init.body);
  if (!transfer || rpc?.method !== 'tools/call' || rpc.params?.name !== 'attachments'
    || rpc.params.arguments?.action !== 'download') return fetch(url, { ...init, redirect: 'error' });
  if (transfer.sent) throw Error('Email download replay blocked.');
  transfer.sent = true;
  const signal = init?.signal ? AbortSignal.any([init.signal, transfer.signal]) : transfer.signal;
  const response = await fetch(url, { ...init, signal, redirect: 'error' });
  if (!response.ok || !response.body) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(response.body.pipeThrough(transfer.filter(), { signal }), { status: response.status, headers });
}

export async function downloadEmailAttachment(args: Record<string, unknown>, save: ImportAttachment | null | undefined,
  signal: AbortSignal, invoke: (signal: AbortSignal) => Promise<unknown>) {
  if (!save) throw Error('Email attachment import is unavailable for this principal.');
  if (typeof args.filename !== 'string' || !validFileName(args.filename)) throw Error('Invalid attachment filename.');
  signal.throwIfAborted();
  const transfer = new Transfer(signal);
  let bytes: Buffer;
  try {
    const reply = await current.run(transfer, invoke, transfer.signal) as { isError?: boolean; structuredContent?: Record<string, unknown> };
    signal.throwIfAborted();
    if (transfer.error) throw Error(transfer.error);
    if (reply?.isError) throw Error('Email download failed. Check the message, folder and attachment name.');
    const payload = reply?.structuredContent;
    if (!transfer.captured || payload?.content_base64 !== transfer.marker || payload.filename !== args.filename
      || (payload.uid !== undefined && String(payload.uid) !== String(args.uid))
      || (payload.folder !== undefined && args.folder !== undefined && payload.folder !== args.folder)
      || !transfer.bytes || transfer.bytes !== payload.size) throw Error(bad);
    bytes = Buffer.concat(transfer.chunks, transfer.bytes);
  } finally {
    // A cached client's background operations can outlive the call context.
    transfer.chunks.length = 0;
  }
  const receipt = await save(args.filename, bytes, signal).catch(() => {
    signal.throwIfAborted();
    throw Error('Email attachment storage unavailable.');
  });
  const structuredContent = { ...receipt, _untrusted_source: 'email' };
  return { content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }], structuredContent };
}
