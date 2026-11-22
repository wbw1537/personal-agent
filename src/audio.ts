import type { IncomingMessage, ServerResponse } from 'node:http';
import { credential } from './credentials.js';

const formats = {
  '/v1/audio/transcriptions': { request: 'multipart/form-data', bytes: 4_259_840, reply: ['application/json', 'text/plain'], maxReply: 32_768 },
  '/v1/audio/speech': { request: 'application/json', bytes: 16_384, reply: ['audio/mpeg', 'audio/wav'], maxReply: 2_097_152 },
};
type AudioPath = keyof typeof formats;
export type AudioProxy = (path: AudioPath, req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function isAudioPath(path: string | undefined): path is AudioPath {
  return path === '/v1/audio/transcriptions' || path === '/v1/audio/speech';
}

export function audioError(res: ServerResponse, status: number, message: string) {
  if (res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    .end(JSON.stringify({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } }));
}

export async function audioFromEnv(env: NodeJS.ProcessEnv): Promise<AudioProxy | undefined> {
  if (!env.HOMEVIEW_VOICE_GATEWAY_URL) return;
  const base = new URL(env.HOMEVIEW_VOICE_GATEWAY_URL);
  const internalHttp = base.protocol === 'http:' && ['127.0.0.1', 'voice-gateway'].includes(base.hostname);
  if ((!internalHttp && base.protocol !== 'https:') || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('Invalid Voice Gateway origin');
  }
  const token = await credential(env, 'HOMEVIEW_VOICE_GATEWAY_TOKEN', 'homeview-voice-gateway-token');
  if (!token || token.length < 24 || !/^[!-~]+$/.test(token)) throw new Error('Missing dedicated Voice Gateway token');

  let active = 0;
  return async (path, req, res) => {
    const format = formats[path];
    const type = req.headers['content-type'] ?? '';
    if (type.split(';', 1)[0]?.trim().toLowerCase() !== format.request) {
      return audioError(res, 415, 'Unsupported audio request type');
    }
    if (active >= 2) return audioError(res, 429, 'Audio service is busy');
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > format.bytes) {
      res.setHeader('Connection', 'close');
      return audioError(res, 413, 'Audio request is too large');
    }

    active++;
    const close = new AbortController();
    const timeout = AbortSignal.timeout(17_000);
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
      const result = await fetch(new URL(path, base), {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([timeout, close.signal]),
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': type }, body: Buffer.concat(parts, length),
      });
      if (!result.ok) {
        await result.body?.cancel();
        const status = [400, 413, 415, 422, 429].includes(result.status) ? result.status : 502;
        return audioError(res, status, status >= 500 ? 'Voice Gateway unavailable' : 'Voice Gateway rejected the audio request');
      }

      const replyType = result.headers.get('content-type') ?? '';
      if (!result.body || !format.reply.includes(replyType.split(';', 1)[0]?.trim().toLowerCase() ?? '')) {
        await result.body?.cancel();
        return audioError(res, 502, 'Voice Gateway returned an unsupported response');
      }
      const reader = result.body.getReader();
      const reply: Uint8Array[] = [];
      let replyBytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          replyBytes += value.length;
          if (replyBytes > format.maxReply) return audioError(res, 502, 'Voice Gateway response is too large');
          reply.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!replyBytes) return audioError(res, 502, 'Voice Gateway response is empty');
      if (!res.destroyed) res.writeHead(200, { 'Content-Type': replyType, 'Cache-Control': 'no-store' })
        .end(Buffer.concat(reply, replyBytes));
    } catch {
      audioError(res, timeout.aborted ? 504 : 502, timeout.aborted ? 'Voice Gateway timed out' : 'Voice Gateway unavailable');
    } finally {
      res.off('close', abort);
      active--;
    }
  };
}
