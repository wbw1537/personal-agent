import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { turnInput, type Runner } from './contract.js';
import { credential } from './credentials.js';
import { audioError, audioFromEnv, isAudioPath, type AudioProxy } from './audio.js';

const hash = (value: string) => createHash('sha256').update(value).digest();
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
}
async function body(req: IncomingMessage) {
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > 24_576) throw new Error('Invalid body size');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 24_576) throw new Error('Invalid body size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export function agentServer(run: Runner, token: string, audio?: AudioProxy) {
  if (token.length < 24 || !/^[!-~]+$/.test(token)) throw new Error('A dedicated Agent token of at least 24 characters is required');
  const bearer = hash('Bearer ' + token);
  const active = new Set<string>();
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    const address = server.address();
    const host = address && typeof address !== 'string' ? '127.0.0.1:' + address.port : undefined;
    if (!host || req.headers.host !== host || req.headers.origin) return json(res, 403, { error: 'Forbidden' });
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { status: 'ready' });
    const audioPath = isAudioPath(req.url) ? req.url : undefined;
    if ((!audioPath && req.url !== '/v1/turn') || req.method !== 'POST') return json(res, 404, { error: 'Unavailable' });
    if (!timingSafeEqual(hash(req.headers.authorization ?? ''), bearer)) {
      if (audioPath) return audioError(res, 401, 'Unauthorized');
      return json(res, 401, { error: 'Unauthorized' });
    }
    if (audioPath) {
      if (!audio) return audioError(res, 503, 'Voice Gateway unavailable');
      return audio(audioPath, req, res);
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
    let turn: ReturnType<typeof turnInput.parse>;
    try { turn = turnInput.parse(await body(req)); }
    catch { return json(res, 400, { error: 'Invalid turn' }); }
    if (active.has(turn.sessionId) || active.size >= 4) return json(res, 429, { error: 'Agent busy' });
    active.add(turn.sessionId);
    const controller = new AbortController();
    const timed = AbortSignal.timeout(23_000);
    const signal = AbortSignal.any([controller.signal, timed]);
    res.once('close', () => controller.abort());
    try {
      const output = await run(turn, signal);
      if (!res.destroyed) json(res, 200, output);
    } catch {
      if (!res.destroyed) json(res, timed.aborted ? 504 : 502, { error: 'Agent model unavailable' });
    } finally {
      active.delete(turn.sessionId);
    }
  });
  return server;
}


export async function startAgent(run: Runner, mode: string) {
  const port = Number(process.env.HOMEVIEW_AGENT_PORT ?? 4180);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Agent port');
  const bind = process.env.HOMEVIEW_AGENT_BIND ?? '127.0.0.1';
  if (bind !== '127.0.0.1' && bind !== '0.0.0.0') throw new Error('Invalid Agent bind address');
  const token = await credential(process.env, 'HOMEVIEW_AGENT_TOKEN', 'homeview-agent-token');
  if (!token) throw new Error('Configure the dedicated Agent token');
  const audio = await audioFromEnv(process.env).catch(() => {
    console.warn('Voice Gateway unavailable. Check the private endpoint and service credential.');
    return undefined;
  });
  const server = agentServer(run, token, audio);
  server.listen(port, bind, () => console.log('HomeView Agent ready (' + mode + ')'));
}
