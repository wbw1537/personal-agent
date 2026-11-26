import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { credential } from './credentials.js';

const formats = {
  '/v1/audio/transcriptions': { request: 'multipart/form-data', bytes: 4_259_840, reply: ['application/json', 'text/plain'], maxReply: 32_768 },
  '/v1/audio/speech': { request: 'application/json', bytes: 16_384, reply: ['audio/mpeg', 'audio/wav'], maxReply: 4_194_304 },
};
const speechPath = '/v1/audio/speech';
type AudioPath = keyof typeof formats;
type Synthesize = (text: string, signal: AbortSignal, opts?: { voice?: string; format?: 'mp3' | 'wav' }) =>
  Promise<{ mime: 'audio/mpeg' | 'audio/wav'; data: Buffer }>;
export type AudioProxy = ((path: AudioPath, req: IncomingMessage, res: ServerResponse) => Promise<void>) & {
  synthesize?: Synthesize;
};

export function isAudioPath(path: string | undefined): path is AudioPath {
  return path === '/v1/audio/transcriptions' || path === '/v1/audio/speech';
}

export function audioError(res: ServerResponse, status: number, message: string) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } }));
}

const mediaType = (type: string) => type.split(';', 1)[0]!.trim().toLowerCase();

class AudioReplyError extends Error {}

async function* replyChunks(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value.length) continue;
      total += value.length;
      if (total > maxBytes) throw new AudioReplyError('Voice Gateway response is too large');
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (!total) throw new AudioReplyError('Voice Gateway response is empty');
}

async function collectReply(body: ReadableStream<Uint8Array>, maxBytes: number) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of replyChunks(body, maxBytes)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export async function audioFromEnv(env: NodeJS.ProcessEnv): Promise<(AudioProxy & { synthesize: Synthesize }) | undefined> {
  if (!env.HOMEVIEW_VOICE_GATEWAY_URL) return;
  const base = new URL(env.HOMEVIEW_VOICE_GATEWAY_URL);
  const internalHttp = base.protocol === 'http:' && ['127.0.0.1', 'voice-gateway'].includes(base.hostname);
  if ((!internalHttp && base.protocol !== 'https:') || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Invalid Voice Gateway origin');
  }
  const token = await credential(env, 'HOMEVIEW_VOICE_GATEWAY_TOKEN', 'homeview-voice-gateway-token');
  if (!token || token.length < 24 || !/^[!-~]+$/.test(token)) throw new Error('Missing dedicated Voice Gateway token');

  const post = (path: AudioPath, type: string, body: BodyInit, signal: AbortSignal) =>
    fetch(new URL(path, base), {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': type }, body,
    });

  const synthesize: Synthesize = async (text, signal, opts) => {
    const timed = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    try {
      const result = await post(speechPath, 'application/json', JSON.stringify({
        model: 'homeview-tts', voice: opts?.voice ?? 'default', response_format: opts?.format ?? 'mp3', input: text,
      }), timed);
      const mime = mediaType(result.headers.get('content-type') ?? '');
      if (!result.ok || !result.body || (mime !== 'audio/mpeg' && mime !== 'audio/wav')) {
        await result.body?.cancel();
        throw new Error('Voice Gateway returned an unsupported response');
      }
      return { mime, data: await collectReply(result.body, 2_097_152) };
    } catch {
      timed.throwIfAborted();
      throw new Error('Voice Gateway synthesis failed');
    }
  };

  let active = 0;
  const proxy: AudioProxy = async (path, req, res) => {
    const format = formats[path];
    const type = req.headers['content-type'] ?? '';
    if (mediaType(type) !== format.request) {
      return audioError(res, 415, 'Unsupported audio request type');
    }
    if (active >= 6) return audioError(res, 429, 'Audio service is busy');
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > format.bytes) {
      res.setHeader('Connection', 'close');
      return audioError(res, 413, 'Audio request is too large');
    }

    active++;
    const close = new AbortController();
    const timeout = AbortSignal.timeout(path === speechPath ? 25_000 : 17_000);
    const signal = AbortSignal.any([timeout, close.signal]);
    const abort = () => close.abort();
    res.once('close', abort);
    try {
      const parts: Buffer[] = [];
      let length = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > format.bytes) {
          res.setHeader('Connection', 'close');
          return audioError(res, 413, 'Audio request is too large');
        }
        parts.push(chunk);
      }
      if (!length) return audioError(res, 400, 'Audio request is empty');
      const result = await post(path, type, Buffer.concat(parts, length), signal);
      if (!result.ok) {
        await result.body?.cancel();
        const status = [400, 413, 415, 422, 429].includes(result.status) ? result.status : 502;
        return audioError(res, status, status >= 500 ? 'Voice Gateway unavailable' : 'Voice Gateway rejected the audio request');
      }

      const replyType = result.headers.get('content-type') ?? '';
      if (!result.body || !format.reply.includes(mediaType(replyType))) {
        await result.body?.cancel();
        return audioError(res, 502, 'Voice Gateway returned an unsupported response');
      }
      const headers = { 'Content-Type': replyType, 'Cache-Control': 'no-store' };
      if (path !== speechPath) {
        const reply = await collectReply(result.body, format.maxReply);
        if (!res.destroyed) res.writeHead(200, headers).end(reply);
        return;
      }
      for await (const chunk of replyChunks(result.body, format.maxReply)) {
        signal.throwIfAborted();
        if (!res.headersSent) res.writeHead(200, headers);
        if (!res.write(chunk)) await once(res, 'drain', { signal });
      }
      res.end();
    } catch (error) {
      if (res.headersSent) res.destroy();
      else audioError(res, timeout.aborted ? 504 : 502, timeout.aborted ? 'Voice Gateway timed out'
        : error instanceof AudioReplyError ? error.message : 'Voice Gateway unavailable');
    } finally {
      res.off('close', abort);
      active--;
    }
  };
  return Object.assign(proxy, { synthesize });
}
