import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { compactInput, principalPattern, triggerInput, turnInput, type Output, type Runner, type Turn, type TurnEventListener } from './contract.js';
import { credential } from './credentials.js';
import { audioError, audioFromEnv, isAudioPath, type AudioProxy } from './audio.js';
import { AutomationStore } from './automation.js';
import { PrincipalMailbox } from './mailbox.js';
import { privateMemoryDirectory } from './private-storage.js';
import { OrderedSpeechPipeline } from './speech-pipeline.js';
import { normalizeTrigger, startTriggers } from './triggers.js';
import { abortError, AgentTurnError, resolveReplyModes } from './turn.js';

const hash = (value: string) => createHash('sha256').update(value).digest();
const isolatedModelMessage = 'Model alias requires an isolated subagent. Use spawn_subagent.';
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
}
const maxBodyBytes = 131_072;
async function body(req: IncomingMessage, allowChunked = false) {
  if (!allowChunked || req.headers['content-length'] !== undefined) {
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0 || length > maxBodyBytes) throw new Error('Invalid body size');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of allowChunked ? req.iterator({ destroyOnReturn: false }) : req) {
    total += chunk.length;
    if (total > maxBodyBytes) throw new Error('Invalid body size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function streamTurn(res: ServerResponse, mailbox: PrincipalMailbox, turn: Turn, timeoutMs: number, audio?: AudioProxy) {
  if (res.destroyed) return;
  const started = performance.now();
  const controller = new AbortController();
  const { signal } = controller;
  const speechStop = new AbortController();
  const disconnect = () => controller.abort();
  res.once('close', disconnect);
  const deadline = setTimeout(() => controller.abort(new DOMException('Turn timed out', 'TimeoutError')), timeoutMs);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
    Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const keepalive = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
  }, 15_000);
  const send = (name: string, data: unknown) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const modes = resolveReplyModes(turn);
  const speech = modes.includes('speech') && audio?.synthesize
    ? new OrderedSpeechPipeline(audio.synthesize.bind(audio), chunk => send('audio_chunk', chunk),
      AbortSignal.any([signal, speechStop.signal])) : undefined;
  let speechOverride: string | undefined;
  let turnId: string | undefined;
  const ensureMeta = () => {
    if (!turnId) {
      turnId = randomUUID();
      send('meta', { turnId, principalId: mailbox.principalId(turn), sessionId: turn.sessionId, replyModes: modes });
    }
    return turnId;
  };
  let completeSuperseded!: (output: Output) => void;
  const superseded = new Promise<Output>(resolve => { completeSuperseded = resolve; });
  try {
    const onEvent: TurnEventListener = event => {
      if (signal.aborted || res.writableEnded || res.destroyed) return;
      const { type } = event;
      if (type === 'speech_cancel' || type === 'superseded') {
        speechStop.abort();
        if (type === 'superseded') completeSuperseded({ ...event.output, superseded: true });
        return;
      }
      if (type === 'meta') {
        if (turnId) return;
        turnId = event.turnId;
      } else if (type !== 'status' || event.phase !== 'queued') {
        ensureMeta();
      }
      const { type: _type, ...data } = event;
      send(type, data);
      if (type === 'text_delta') speech?.push(event.delta);
      if (type === 'speech_override') speechOverride = event.text;
    };
    const pending = mailbox.submit(turn, signal, 'interactive', onEvent);
    void pending.catch(() => {});
    const output = await Promise.race([pending, superseded]);
    if (output.superseded) speechStop.abort();
    if (speech) await speech.finish(15_000, speechOverride ?? output.speech);
    if (signal.aborted) throw abortError(signal);
    const { version, text, speech: spoken, scene, superseded: wasSuperseded, usage } = output;
    send('done', { version, turnId: ensureMeta(), text, speech: spoken, scene, superseded: wasSuperseded, usage });
  } catch (error) {
    speechStop.abort();
    const category = error instanceof AgentTurnError ? error.category : signal.aborted ? abortError(signal).category : 'model_error';
    const status = category === 'capacity' ? 429 : category === 'timeout' ? 504 : category === 'aborted' ? 499 : 502;
    console.error(JSON.stringify({ event: 'turn_error', category, status, durationMs: Math.round(performance.now() - started),
      principalId: mailbox.principalId(turn), stream: true }));
    send('error', { category, message: category === 'capacity' ? 'Agent busy' : 'Agent model unavailable' });
  } finally {
    clearInterval(keepalive);
    clearTimeout(deadline);
    res.off('close', disconnect);
    if (!res.destroyed) res.end();
  }
}

function outboxStream(store: AutomationStore, defaultPrincipal: string) {
  const clients = new Map<ServerResponse, { principal: string; send: () => void }>();
  const unsubscribe = store.onOutbox(event => {
    for (const client of clients.values()) {
      if (client.principal === event.principalId) client.send();
    }
  });
  const timer = setInterval(() => {
    for (const res of clients.keys()) {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(': keepalive\n\n');
    }
  }, 20_000).unref();

  function open(req: IncomingMessage, res: ServerResponse, query: string | undefined) {
    const params = new URLSearchParams(query);
    const principal = params.get('principal') ?? defaultPrincipal;
    const after = req.headers['last-event-id'] ?? params.get('after') ?? undefined;
    if (!principalPattern.test(principal) || (after !== undefined &&
      (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))))) {
      return json(res, 400, { error: 'Invalid event stream cursor or principal' });
    }
    if (clients.size >= 16) return json(res, 429, { error: 'Too many event stream subscribers' });
    let cursor = after === undefined ? store.latestOutboxSeq(principal) : Number(after);
    const send = () => {
      try {
        while (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
          const event = store.nextOutboxEvent(principal, cursor);
          if (!event) return;
          cursor = event.seq;
          if (!res.write(`id: ${event.seq}\nevent: proactive\ndata: ${JSON.stringify(store.forDelivery(event))}\n\n`)) return;
        }
      } catch {
        res.destroy();
      }
    };
    clients.set(res, { principal, send });
    res.once('close', () => clients.delete(res));
    res.on('drain', send);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    send();
  }

  function close() {
    clearInterval(timer);
    unsubscribe();
    for (const res of clients.keys()) {
      if (res.writableNeedDrain) res.destroy();
      else {
        res.end();
        res.socket?.end();
      }
    }
    clients.clear();
  }

  return { open, close };
}

type AutomationOptions = {
  triggerToken?: string; defaultPrincipal?: string; schedulerTickMs?: number; automation?: AutomationStore;
  sseTurnTimeoutMs?: number; jsonTurnTimeoutMs?: number; subagentTimeoutMs?: number;
};

export function parseSseTurnTimeoutMs(value: string | number = 90_000) {
  const timeoutMs = Number(value);
  if ((typeof value === 'string' && !/^\d+$/.test(value)) || !Number.isInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 300_000) {
    throw new Error('Invalid HOMEVIEW_SSE_TURN_TIMEOUT_MS, expected integer milliseconds from 10000 to 300000');
  }
  return timeoutMs;
}

export function parseJsonTurnTimeoutMs(value: string | number = 120_000) {
  const timeoutMs = Number(value);
  if ((typeof value === 'string' && !/^\d+$/.test(value)) || !Number.isInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 300_000) {
    throw new Error('Invalid HOMEVIEW_JSON_TURN_TIMEOUT_MS, expected integer milliseconds from 10000 to 300000');
  }
  return timeoutMs;
}

export function parseSubagentTimeoutMs(value: string | number = 180_000) {
  const timeoutMs = Number(value);
  if ((typeof value === 'string' && !/^\d+$/.test(value)) || !Number.isInteger(timeoutMs) || timeoutMs < 10_000 || timeoutMs > 600_000) {
    throw new Error('Invalid HOMEVIEW_SUBAGENT_TIMEOUT_MS, expected integer milliseconds from 10000 to 600000');
  }
  return timeoutMs;
}

export function agentServer(run: Runner, token: string, audio?: AudioProxy, options: AutomationOptions = {}) {
  if (token.length < 24 || !/^[!-~]+$/.test(token)) throw new Error('A dedicated Agent token of at least 24 characters is required');
  const bearer = hash('Bearer ' + token);
  const { triggerToken, schedulerTickMs = 10_000 } = options;
  if (triggerToken !== undefined && (triggerToken.length < 24 || !/^[!-~]+$/.test(triggerToken))) {
    throw new Error('A dedicated Trigger token of at least 24 characters is required');
  }
  const triggerBearer = triggerToken && hash('Bearer ' + triggerToken);
  const defaultPrincipal = options.defaultPrincipal?.trim() || 'wbw1537';
  if (!principalPattern.test(defaultPrincipal)) throw new Error('Invalid default Agent principal');
  if (!Number.isSafeInteger(schedulerTickMs) || schedulerTickMs <= 0 || schedulerTickMs > 2_147_483_647) {
    throw new Error('Invalid scheduler tick interval');
  }
  const sseTurnTimeoutMs = parseSseTurnTimeoutMs(options.sseTurnTimeoutMs);
  const jsonTurnTimeoutMs = parseJsonTurnTimeoutMs(options.jsonTurnTimeoutMs);
  const subagentTimeoutMs = parseSubagentTimeoutMs(options.subagentTimeoutMs);
  const store = run.automation ?? options.automation ?? new AutomationStore();
  const events = outboxStream(store, defaultPrincipal);
  if (audio?.synthesize) store.setSynthesizer(audio.synthesize.bind(audio));
  const mailbox = new PrincipalMailbox(run);
  run.bindMailbox?.(mailbox);
  let triggers: ReturnType<typeof startTriggers> | undefined;
  const server = createServer({ requestTimeout: 8000, headersTimeout: 5000 }, async (req, res) => {
    const address = server.address();
    const host = address && typeof address !== 'string' ? '127.0.0.1:' + address.port : undefined;
    const isTrigger = req.method === 'POST' && req.url === '/internal/v1/triggers';
    const internalHost = isTrigger && address && typeof address !== 'string' && req.headers.host === 'personal-agent:' + address.port;
    if (!host || (req.headers.host !== host && !internalHost) || req.headers.origin) return json(res, 403, { error: 'Forbidden' });
    if (req.method === 'GET' && req.url === '/healthz') return json(res, 200, { status: 'ready' });
    if (isTrigger) {
      if (!triggerBearer || !triggers || store.signal.aborted) return json(res, 503, { error: 'Trigger ingress unavailable' });
      if (!timingSafeEqual(hash(req.headers.authorization ?? ''), triggerBearer)) return json(res, 401, { error: 'Unauthorized' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      let input: ReturnType<typeof triggerInput.parse>;
      try { input = triggerInput.parse(await body(req, true)); }
      catch { return json(res, 400, { error: 'Invalid trigger' }); }
      try {
        const { response, job } = store.admit(normalizeTrigger(input, defaultPrincipal));
        json(res, 200, response);
        if (job) setImmediate(() => triggers?.enqueue(job));
      } catch {
        json(res, 503, { error: 'Trigger ingress unavailable' });
      }
      return;
    }
    const [path, query] = req.url?.split(/\?(.*)/s, 2) ?? [];
    const isOutbox = req.method === 'GET' && path === '/v1/events/stream';
    const isCompact = req.method === 'POST' && path === '/v1/compact';
    const audioPath = isAudioPath(req.url) ? req.url : undefined;
    if (!isOutbox && !isCompact && ((!audioPath && req.url !== '/v1/turn') || req.method !== 'POST')) {
      return json(res, 404, { error: 'Unavailable' });
    }
    if (!timingSafeEqual(hash(req.headers.authorization ?? ''), bearer)) {
      if (audioPath) return audioError(res, 401, 'Unauthorized');
      return json(res, 401, { error: 'Unauthorized' });
    }
    if (isOutbox) {
      if (!triggers || store.signal.aborted) return json(res, 503, { error: 'Event stream unavailable' });
      return events.open(req, res, query);
    }
    if (audioPath) {
      if (!audio) return audioError(res, 503, 'Voice Gateway unavailable');
      return audio(audioPath, req, res);
    }
    if (isCompact) {
      if (!run.compact) return json(res, 503, { error: 'Compaction unavailable' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      let input: ReturnType<typeof compactInput.parse>;
      try {
        const raw = req.headers['content-length'] === '0' ? {} : await body(req, true);
        input = compactInput.parse(raw);
      } catch {
        return json(res, 400, { error: 'Invalid compact request' });
      }
      if (input.model && run.hasModelAlias && !run.hasModelAlias(input.model)) {
        return json(res, 400, { error: 'Unknown model alias' });
      }
      const principalId = input.principalId
        ?? (input.sessionId
          ? mailbox.principalId({ version: 1, sessionId: input.sessionId, text: 'compact', request: 'chat', state: {} })
          : defaultPrincipal);
      const started = performance.now();
      const controller = new AbortController();
      const timed = AbortSignal.timeout(jsonTurnTimeoutMs);
      const signal = AbortSignal.any([controller.signal, timed]);
      const disconnect = () => controller.abort();
      res.once('close', disconnect);
      if (res.destroyed) disconnect();
      try {
        const result = await mailbox.runExclusive(principalId, signal, () => run.compact!({
          principalId,
          instructions: input.instructions,
          model: input.model,
          keepRecentTokens: input.keepRecentTokens,
        }, signal));
        if (!res.destroyed) json(res, 200, result);
      } catch (error) {
        if (error instanceof AgentTurnError && error.category === 'isolated_model') {
          if (!res.destroyed) json(res, 400, { error: isolatedModelMessage });
          return;
        }
        const category = error instanceof AgentTurnError ? error.category : signal.aborted ? abortError(signal).category : 'model_error';
        const status = category === 'capacity' ? 429 : category === 'timeout' ? 504 : category === 'aborted' ? 499 : 502;
        console.error(JSON.stringify({ event: 'compact_error', category, status, durationMs: Math.round(performance.now() - started),
          principalId }));
        if (!res.destroyed) json(res, status, { error: category === 'capacity' ? 'Agent busy' : 'Compaction unavailable' });
      } finally {
        res.off('close', disconnect);
      }
      return;
    }
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
    let turn: ReturnType<typeof turnInput.parse>;
    try { turn = turnInput.parse(await body(req)); }
    catch { return json(res, 400, { error: 'Invalid turn' }); }
    if (turn.model && run.hasModelAlias && !run.hasModelAlias(turn.model)) {
      return json(res, 400, { error: 'Unknown model alias' });
    }
    try { run.validateTurn?.(turn); }
    catch (error) {
      if (error instanceof AgentTurnError && error.category === 'isolated_model') {
        return json(res, 400, { error: isolatedModelMessage });
      }
      throw error;
    }
    if (req.headers.accept?.split(',').some(value => value.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream')) {
      return streamTurn(res, mailbox, turn, sseTurnTimeoutMs, audio);
    }
    const started = performance.now();
    const controller = new AbortController();
    const timed = AbortSignal.timeout(jsonTurnTimeoutMs);
    const signal = AbortSignal.any([controller.signal, timed]);
    const disconnect = () => controller.abort();
    res.once('close', disconnect);
    if (res.destroyed) disconnect();
    try {
      const { usage: _usage, superseded: _superseded, ...output } = await mailbox.submit(turn, signal);
      if (!res.destroyed) json(res, 200, output);
    } catch (error) {
      const category = error instanceof AgentTurnError ? error.category : signal.aborted ? abortError(signal).category : 'model_error';
      const status = category === 'capacity' ? 429 : category === 'timeout' ? 504 : category === 'aborted' ? 499 : 502;
      console.error(JSON.stringify({ event: 'turn_error', category, status, durationMs: Math.round(performance.now() - started),
        principalId: mailbox.principalId(turn) }));
      if (!res.destroyed) json(res, status, { error: category === 'capacity' ? 'Agent busy' : 'Agent model unavailable' });
    } finally {
      res.off('close', disconnect);
    }
  });
  server.once('listening', () => {
    if (!store.signal.aborted) triggers = startTriggers(store, mailbox, schedulerTickMs, run.runSubagent, subagentTimeoutMs);
  });
  const stopAutomationTransport = () => {
    triggers?.stop();
    triggers = undefined;
    events.close();
  };
  store.signal.addEventListener('abort', stopAutomationTransport, { once: true });
  const close = server.close.bind(server);
  server.close = callback => {
    stopAutomationTransport();
    return close(callback);
  };
  server.once('close', () => {
    store.signal.removeEventListener('abort', stopAutomationTransport);
    store.close();
    void run.close?.().catch(() => console.error(JSON.stringify({ event: 'runner_close_error' })));
  });
  return server;
}


export async function startAgent(run: Runner, mode: string) {
  const port = Number(process.env.HOMEVIEW_AGENT_PORT ?? 4180);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid Agent port');
  const bind = process.env.HOMEVIEW_AGENT_BIND ?? '127.0.0.1';
  if (bind !== '127.0.0.1' && bind !== '0.0.0.0') throw new Error('Invalid Agent bind address');
  const sseTurnTimeoutMs = parseSseTurnTimeoutMs(process.env.HOMEVIEW_SSE_TURN_TIMEOUT_MS);
  const jsonTurnTimeoutMs = parseJsonTurnTimeoutMs(process.env.HOMEVIEW_JSON_TURN_TIMEOUT_MS);
  const subagentTimeoutMs = parseSubagentTimeoutMs(process.env.HOMEVIEW_SUBAGENT_TIMEOUT_MS);
  const token = await credential(process.env, 'HOMEVIEW_AGENT_TOKEN', 'homeview-agent-token');
  if (!token) throw new Error('Configure the dedicated Agent token');
  const audio = await audioFromEnv(process.env).catch(() => {
    console.warn('Voice Gateway unavailable. Check the private endpoint and service credential.');
    return undefined;
  });
  const triggerToken = await credential(process.env, 'HOMEVIEW_TRIGGER_TOKEN', 'homeview-trigger-token');
  const memoryDir = process.env.HOMEVIEW_MEMORY_DIR;
  const automation = !run.automation && memoryDir ? new AutomationStore(await privateMemoryDirectory(memoryDir)) : undefined;
  const server = agentServer(run, token, audio, {
    triggerToken, automation, defaultPrincipal: process.env.HOMEVIEW_DEFAULT_PRINCIPAL,
    sseTurnTimeoutMs, jsonTurnTimeoutMs, subagentTimeoutMs,
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeIdleConnections?.();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.once('close', () => {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
  });
  server.listen(port, bind, () => console.log('HomeView Agent ready (' + mode + ')'));
}
