import { randomUUID } from 'node:crypto';
import { desktopFile, desktopStream } from './browser-desktop.js';
import { browserCommand, browserRequest } from './browser.js';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { compactInput, defaultAgentPrincipal, maxTurnBodyBytes, principalPattern, triggerInput, turnInput,
  type ConsoleBootstrap, type Output, type Runner, type Turn, type TurnEventListener } from './contract.js';
import { credential } from './credentials.js';
import { audioError, audioFromEnv, isAudioPath, type AudioProxy } from './audio.js';
import { AutomationStore } from './automation.js';
import { bearerMatches, consoleCookie, ConsoleSessionStore, hash, parseAllowedOrigins, parseConsoleAuthMode,
  type ConsoleAuthMode } from './console-auth.js';
import { ConsolePush, pushSubscription } from './console-push.js';
import { ConsoleTurns, type ConsoleResult } from './console-turns.js';
import { consoleStatic } from './console-static.js';
import { PrincipalMailbox } from './mailbox.js';
import { privateMemoryDirectory } from './private-storage.js';
import { OrderedSpeechPipeline } from './speech-pipeline.js';
import { defaultSubagentStallTimeoutMs, stallWatchdog } from './stall-watchdog.js';
import { startWorkerReturns, workerEvent, workerTicket } from './worker-events.js';
import { normalizeTrigger, startTriggers } from './triggers.js';
import { abortError, AgentTurnError, AttachmentStorageError, ModelSelectionError, resolveReplyModes } from './turn.js';

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data));
}
const mutatingMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const maxBodyBytes = 131_072;
async function body(req: IncomingMessage, allowChunked = false, limit = maxBodyBytes) {
  if (!allowChunked || req.headers['content-length'] !== undefined) {
    const length = Number(req.headers['content-length']);
    if (!Number.isSafeInteger(length) || length <= 0 || length > limit) throw new Error('Invalid body size');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of allowChunked ? req.iterator({ destroyOnReturn: false }) : req) {
    total += chunk.length;
    if (total > limit) throw new Error('Invalid body size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

async function deliverTurn(res: ServerResponse, mailbox: PrincipalMailbox, turn: Turn, controller: AbortController,
  timeoutMs: number, stream: boolean, audio?: AudioProxy): Promise<ConsoleResult> {
  const started = performance.now();
  const { signal } = controller;
  const speechStop = new AbortController();
  // Closing a transport retires its speech and writes only. The mailbox
  // still needs activity events, supersession and the final result.
  const disconnect = () => speechStop.abort();
  const watchdog = stallWatchdog(controller, timeoutMs);
  let keepalive: NodeJS.Timeout | undefined;
  if (stream && !res.destroyed) {
    res.once('close', disconnect);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
    }, 15_000);
  }
  const send = (name: string, data: unknown) => {
    if (stream && !res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const modes = resolveReplyModes(turn);
  const speech = stream && !res.destroyed && modes.includes('speech') && audio?.synthesize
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
      if (signal.aborted) return;
      const { type } = event;
      if (type === 'speech_cancel' || type === 'superseded') {
        speechStop.abort();
        if (type === 'superseded') completeSuperseded({ ...event.output, superseded: true });
        return;
      }
      if (type === 'status' && event.phase === 'queued') watchdog.stop();
      else watchdog.progress(type === 'activity' ? event.waitMs : 0);
      if (type === 'activity') return;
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
    const pending = mailbox.submit(turn, signal, 'interactive', onEvent, watchdog.progress);
    const output = await (stream ? Promise.race([pending, superseded]) : pending);
    if (output.superseded) speechStop.abort();
    if (speech) await speech.finish(15_000, speechOverride ?? output.speech);
    if (signal.aborted) throw abortError(signal);
    const { version, text, speech: spoken, a2ui, superseded: wasSuperseded, usage } = output;
    const done = { version, turnId: ensureMeta(), text, speech: spoken, ...(a2ui?.length && { a2ui }),
      superseded: wasSuperseded, usage };
    if (stream) send('done', done);
    else if (!res.destroyed) json(res, 200, { version, text, speech: spoken, a2ui });
    return { type: 'done', ...done };
  } catch (error) {
    speechStop.abort();
    const category = error instanceof AgentTurnError ? error.category : signal.aborted ? abortError(signal).category : 'model_error';
    const status = category === 'capacity' ? 429 : category === 'timeout' ? 504 : category === 'aborted' ? 499 : 502;
    console.error(JSON.stringify({ event: 'turn_error', category, status, durationMs: Math.round(performance.now() - started),
      principalId: mailbox.principalId(turn), ...(stream && { stream }) }));
    const limited = error instanceof AgentTurnError && error.detail === 'chatgpt_limit';
    const message = error instanceof AttachmentStorageError ? 'attachment_unavailable'
      : category === 'capacity' ? 'Agent busy' : 'Agent model unavailable';
    const failure = { category, message: limited ? 'chatgpt_limit' : message };
    if (stream) send('error', failure);
    else if (!res.destroyed) json(res, status, { error: message });
    return { type: 'error', ...failure };
  } finally {
    clearInterval(keepalive);
    watchdog.stop();
    res.off('close', disconnect);
    if (!res.destroyed && !res.writableEnded) res.end();
  }
}

function outboxStream(store: AutomationStore, defaultPrincipal: string) {
  // A Console can miss turns on another adapter while disconnected. Keep
  // this invalidation token separate from the durable notification cursor.
  let historyVersion = randomUUID();
  const clients = new Map<ServerResponse, { principal: string; send: () => void; authorized?: () => boolean }>();
  const unsubscribe = store.onOutbox((event, inHistory) => {
    if (inHistory && event.principalId === defaultPrincipal) historyVersion = randomUUID();
    for (const client of clients.values()) {
      if (client.principal === event.principalId) client.send();
    }
  });
  const timer = setInterval(() => {
    for (const [res, client] of clients) {
      if (client.authorized && !client.authorized()) { res.end(); continue; }
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write(': keepalive\n\n');
    }
  }, 20_000).unref();

  function open(req: IncomingMessage, res: ServerResponse, params: URLSearchParams, principal: string, watchHistory: boolean,
    authorized?: () => boolean, latestReply?: () => { id: string; at: number } | undefined) {
    const after = req.headers['last-event-id'] ?? params.get('after') ?? undefined;
    if (!principalPattern.test(principal) || (after !== undefined &&
      (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))))) {
      return json(res, 400, { error: 'Invalid event stream cursor or principal' });
    }
    const channels = new Set([...params.getAll('channel'), ...params.getAll('channels').flatMap(value => value.split(','))]);
    for (const channel of channels) {
      if (!/^[a-z0-9_-]{1,32}$/.test(channel)) return json(res, 400, { error: 'Invalid event stream channel' });
    }
    if (clients.size >= 16) return json(res, 429, { error: 'Too many event stream subscribers' });
    const latest = store.latestOutboxSeq(principal);
    let cursor = after === undefined ? latest : Number(after);
    let sentReply: string | undefined;
    let sentVersion: string | undefined;
    const send = () => {
      try {
        if (authorized && !authorized()) { res.end(); return; }
        while (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
          const reply = latestReply?.();
          if (reply && sentReply !== reply.id) {
            sentReply = reply.id;
            if (!res.write(`event: reply\ndata: ${JSON.stringify(reply)}\n\n`)) return;
          }
          if (watchHistory && sentVersion !== historyVersion) {
            sentVersion = historyVersion;
            if (!res.write(`event: history\ndata: ${sentVersion}\n\n`)) return;
          }
          // A Console following history reads published replies as assistant
          // messages. Channel subscribers still receive the original push.
          const event = store.nextOutboxEvent(principal, cursor, watchHistory && !channels.size);
          if (!event) return;
          cursor = event.seq;
          if (channels.size && !event.channels.some(channel => channels.has(channel))) continue;
          if (!res.write(`id: ${event.seq}\nevent: proactive\ndata: ${JSON.stringify(store.forStreamDelivery(event))}\n\n`)) return;
        }
      } catch {
        res.destroy();
      }
    };
    clients.set(res, { principal, send, authorized });
    res.once('close', () => clients.delete(res));
    res.on('drain', send);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      'X-PA-Latest-Seq': String(latest),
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

  return {
    open, close,
    get historyVersion() { return historyVersion; },
    replyCompleted(principal: string) {
      for (const client of clients.values()) if (client.principal === principal) client.send();
    },
    historyChanged(principal: string) {
      historyVersion = randomUUID();
      for (const client of clients.values()) {
        if (client.principal === principal) client.send();
      }
    },
  };
}

type AutomationOptions = {
  triggerToken?: string; defaultPrincipal?: string; schedulerTickMs?: number; automation?: AutomationStore;
  sseTurnTimeoutMs?: number; jsonTurnTimeoutMs?: number; subagentTimeoutMs?: number;
  push?: ConsolePush; browserSocket?: string; allowedOrigins?: string; consoleDir?: string; consoleAuthMode?: ConsoleAuthMode;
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

export function parseSubagentTimeoutMs(value: string | number = defaultSubagentStallTimeoutMs) {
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
  const defaultPrincipal = options.defaultPrincipal?.trim() || run.console?.defaultPrincipal || defaultAgentPrincipal;
  if (!principalPattern.test(defaultPrincipal)) throw new Error('Invalid default Agent principal');
  if (!Number.isSafeInteger(schedulerTickMs) || schedulerTickMs <= 0 || schedulerTickMs > 2_147_483_647) {
    throw new Error('Invalid scheduler tick interval');
  }
  const sseTurnTimeoutMs = parseSseTurnTimeoutMs(options.sseTurnTimeoutMs);
  const jsonTurnTimeoutMs = parseJsonTurnTimeoutMs(options.jsonTurnTimeoutMs);
  const subagentTimeoutMs = options.subagentTimeoutMs === undefined ? undefined : parseSubagentTimeoutMs(options.subagentTimeoutMs);
  const allowedOrigins = parseAllowedOrigins(options.allowedOrigins ?? process.env.HOMEVIEW_ALLOWED_ORIGINS);
  const consoleAuthMode = parseConsoleAuthMode(options.consoleAuthMode ?? process.env.HOMEVIEW_CONSOLE_AUTH_MODE, allowedOrigins);
  const httpsOrigin = [...allowedOrigins].some(origin => origin.startsWith('https:'));
  const sessions = new ConsoleSessionStore(defaultPrincipal);
  const turns = new ConsoleTurns();
  const browserSocket = options.browserSocket ?? process.env.HOMEVIEW_BROWSER_SOCKET;
  const serveConsole = consoleStatic(options.consoleDir ?? (process.env.HOMEVIEW_CONSOLE_DIR || undefined));
  const store = run.automation ?? options.automation ?? new AutomationStore();
  const push = options.push ?? new ConsolePush(store.directory);
  const events = outboxStream(store, defaultPrincipal);
  if (audio?.synthesize) store.setSynthesizer(audio.synthesize.bind(audio));
  const mailbox = new PrincipalMailbox(run);
  run.bindMailbox?.(mailbox);
  const workers = new AbortController();
  let receiveWorker: ReturnType<typeof startWorkerReturns> | undefined;
  let triggers: ReturnType<typeof startTriggers> | undefined;
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 5000 }, async (req, res) => {
    const address = server.address();
    const host = address && typeof address !== 'string' ? '127.0.0.1:' + address.port : undefined;
    const [path = '', query] = req.url?.split(/\?(.*)/s, 2) ?? [];
    const workerPath = path === '/internal/v1/worker-events';
    const internalPath = workerPath || path === '/internal/v1/triggers';
    const isCallback = req.method === 'POST' && internalPath && req.url === path;
    const internalHost = isCallback && address && typeof address !== 'string' && req.headers.host === 'personal-agent:' + address.port;
    const origin = req.headers.origin;
    if (!host || (req.headers.host !== host && !internalHost)
      || origin !== undefined && (internalPath || !allowedOrigins.has(origin))) return json(res, 403, { error: 'Forbidden' });
    if (req.method === 'GET' && req.url === '/healthz') {
      if (run.ready?.() === false) return json(res, 503, { status: 'unavailable' });
      return json(res, 200, { status: 'ready' });
    }
    if (req.method === 'POST' && req.url === '/internal/v1/quiesce') {
      if (origin || req.socket.remoteAddress !== '127.0.0.1' || !bearerMatches(req.headers.authorization, bearer)) {
        return json(res, 403, { error: 'Forbidden' });
      }
      return mailbox.pauseIfIdle() ? json(res, 200, { status: 'paused' }) : json(res, 409, { error: 'Agent busy' });
    }
    if (mailbox.paused) return json(res, 503, { error: 'Maintenance' });
    if (isCallback) {
      if (!triggerBearer || store.signal.aborted) return json(res, 503, { error: 'Trigger ingress unavailable' });
      if (!bearerMatches(req.headers.authorization, triggerBearer)) return json(res, 401, { error: 'Unauthorized' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      let input: ReturnType<typeof triggerInput.parse>;
      try { input = triggerInput.parse(await body(req, true)); }
      catch { return json(res, 400, { error: 'Invalid trigger' }); }
      try {
        // Older orchestrators post to /triggers. Both URLs share one worker
        // queue and receipt identity, before any automation rule is consulted.
        const kind = input.kind ?? input.eventType!;
        if (workerPath || workerTicket(input.source, kind)) {
          const actor = input.principal ?? input.principalId;
          const parsed = workerEvent.safeParse({ ...input, kind, principal: actor?.split(':').at(-1) ?? defaultPrincipal });
          if (!parsed.success) return json(res, 400, { error: 'Invalid worker event' });
          if (!receiveWorker) return json(res, 503, { error: 'Worker queue unavailable' });
          return json(res, 200, receiveWorker(parsed.data));
        }
        if (!triggers) return json(res, 503, { error: 'Trigger ingress unavailable' });
        const { response, job } = store.admit(normalizeTrigger(input, defaultPrincipal));
        json(res, 200, response);
        if (job) setImmediate(() => triggers?.enqueue(job));
      } catch {
        json(res, 503, { error: 'Trigger ingress unavailable' });
      }
      return;
    }
    const isOutbox = req.method === 'GET' && path === '/v1/events/stream';
    const outboxAudioId = req.method === 'GET' ? /^\/v1\/events\/([a-f0-9-]{1,80})\/audio$/.exec(path)?.[1] : undefined;
    const isCompact = req.method === 'POST' && path === '/v1/compact';
    const isTurn = req.method === 'POST' && req.url === '/v1/turn';
    if (path.startsWith('/browser/')) {
      if (!browserSocket || (req.method !== 'GET' && req.method !== 'HEAD')) return json(res, 404, { error: 'Unavailable' });
      const site = req.headers['sec-fetch-site'];
      if (site === 'cross-site' || site === 'same-site' || req.headers.authorization !== undefined)
        return json(res, 403, { error: 'Forbidden' });
      if (!sessions.authenticate(consoleCookie(req.headers, httpsOrigin).id)) {
        if (path === '/browser/') return res.writeHead(302, { Location: '/browser', 'Cache-Control': 'no-store' }).end();
        return json(res, 401, { error: 'Console session required' });
      }
      return desktopFile(req, res, { socketPath: browserSocket });
    }
    const isPush = path === '/v1/console/push' && ['GET', 'POST', 'DELETE'].includes(req.method ?? '');
    const isConsoleAuth = path === '/v1/console/auth';
    const isCredential = path === '/v1/console/mcp-credentials' && req.method === 'POST';
    const isBrowser = req.method === 'POST' && req.url === '/v1/console/browser';
    const consoleTurn = /^\/v1\/console\/turns\/([a-f0-9]{32})$/.exec(path)?.[1];
    const isConsoleTurn = consoleTurn && (req.method === 'GET' || req.method === 'DELETE');
    const dismissInput = req.method === 'DELETE' && /^\/v1\/console\/interrupted\/([a-f0-9]{32})$/.exec(path)?.[1];
    const isBootstrap = req.method === 'GET' && path === '/v1/console/bootstrap';
    const file = req.method === 'GET' && /^\/v1\/console\/files\/([a-z0-9-]{1,100})\/([0-9a-f-]{36})$/i.exec(path);
    const picture = req.method === 'GET' && /^\/v1\/console\/images\/([a-z0-9-]{1,100})\/([a-z0-9_-]{1,100})\/(\d)$/i.exec(path);
    const isEpisodes = req.method === 'GET' && path === '/v1/console/episodes';
    const audioPath = isAudioPath(req.url) ? req.url : undefined;
    if (!isPush && !isConsoleTurn && !dismissInput && !isBrowser && !isOutbox && !outboxAudioId && !isCompact
      && !isTurn && !isConsoleAuth && !isCredential && !isBootstrap && !isEpisodes && !picture && !file
      && !(audioPath && req.method === 'POST')) {
      try {
        if (await serveConsole(req, res, path)) return;
      } catch {
        if (!res.headersSent && !res.destroyed) return json(res, 500, { error: 'Console unavailable' });
        res.destroy();
        return;
      }
      return json(res, 404, { error: 'Unavailable' });
    }
    const authorized = bearerMatches(req.headers.authorization, bearer);
    // A failed bearer request must never fall through to trusted LAN access.
    if (req.headers.authorization !== undefined && !authorized) {
      if (audioPath) return audioError(res, 401, 'Unauthorized');
      return json(res, 401, { error: 'Unauthorized' });
    }
    const cookie = consoleCookie(req.headers, httpsOrigin);
    const fetchSite = req.headers['sec-fetch-site'];
    const crossSite = fetchSite === 'cross-site' || fetchSite === 'same-site';
    const isMutating = mutatingMethods.has(req.method ?? '');
    const cookieForbidden = crossSite || isMutating && origin === undefined;
    const trustedLan = consoleAuthMode === 'trusted-lan';
    if (isConsoleAuth) {
      if (!authorized && (crossSite || (cookieForbidden && req.method !== 'POST'))) return json(res, 403, { error: 'Forbidden' });
      if (req.method === 'POST') {
        let verified = authorized;
        if (!verified && req.headers['content-type']?.split(';')[0] === 'application/json') {
          try {
            const input = await body(req, true) as { token?: unknown } | null;
            if (typeof input?.token === 'string') {
              const presented = 'Bearer ' + input.token;
              verified = bearerMatches(presented, bearer);
            }
          } catch { /* Invalid JSON cannot verify a token. */ }
        }
        if (!verified) return json(res, 401, { error: 'Unauthorized' });
        sessions.revoke(cookie.id);
        const session = sessions.issue();
        res.setHeader('Set-Cookie', cookie.set(session.id));
        return json(res, 200, session.status);
      }
      if (req.method === 'GET' || req.method === 'DELETE') {
        const session = sessions.authenticate(cookie.id, !cookieForbidden && req.method === 'GET');
        if (trustedLan && req.method === 'GET') {
          if (!authorized && !session) res.setHeader('Set-Cookie', cookie.set(sessions.issue().id));
          return json(res, 200, { authenticated: true, principalId: defaultPrincipal, authMode: 'trusted-lan' });
        }
        if (req.method === 'GET') return json(res, 200, session ?? { authenticated: false });
        sessions.revoke(cookie.id);
        res.setHeader('Set-Cookie', cookie.set(''));
        return json(res, 200, { authenticated: false });
      }
      return json(res, 404, { error: 'Unavailable' });
    }
    const cookieSession = authorized ? undefined : sessions.authenticate(cookie.id, !cookieForbidden);
    const trustedLanAuth = !authorized && trustedLan && !crossSite
      && (isMutating ? origin !== undefined : (fetchSite === 'same-origin' || origin !== undefined || Boolean(cookieSession)));
    const defaultPrincipalAuth = Boolean(cookieSession || trustedLanAuth);
    if (!authorized && !defaultPrincipalAuth) {
      if (!authorized && trustedLan && crossSite) {
        if (audioPath) return audioError(res, 403, 'Forbidden');
        return json(res, 403, { error: 'Forbidden' });
      }
      if (audioPath) return audioError(res, 401, 'Unauthorized');
      return json(res, 401, { error: 'Unauthorized' });
    }
    if (defaultPrincipalAuth && cookieForbidden) return json(res, 403, { error: 'Forbidden' });
    const plan = run.subscription;
    // The trusted LAN admits both the Console and sender-checked QQ turns.
    // Identity comes from the ingress, never from a client-supplied principal or surface.
    const runtimeAccess = Boolean(run.resources && trustedLanAuth);
    if (isPush) {
      if (!cookieSession || !cookie.id) return json(res, 403, { error: 'Console session required' });
      if (req.method === 'GET') {
        try { return json(res, 200, { publicKey: push.publicKey() }); }
        catch { return json(res, 503, { error: 'Notifications unavailable' }); }
      }
      if (req.method === 'DELETE') {
        sessions.setPush(cookie.id);
        return json(res, 200, { enabled: false });
      }
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      const subscription = pushSubscription.safeParse(await body(req, true, 4096).catch(() => null));
      if (!subscription.success) return json(res, 400, { error: 'Invalid push subscription' });
      sessions.setPush(cookie.id, subscription.data);
      return json(res, 200, { enabled: true });
    }
    if (dismissInput) {
      if (!defaultPrincipalAuth) return json(res, 403, { error: 'Console required' });
      try {
        if (store.forgetInput(defaultPrincipal, dismissInput, false)) events.historyChanged(defaultPrincipal);
        return json(res, 200, { dismissed: true });
      } catch { return json(res, 503, { error: 'Recovery unavailable' }); }
    }
    if (isConsoleTurn) {
      if (!defaultPrincipalAuth) return json(res, 403, { error: 'Console required' });
      const state = turns.status(consoleTurn);
      if (!state) return json(res, 404, { error: 'Unknown turn' });
      if (req.method === 'DELETE') turns.stop(consoleTurn);
      return json(res, 200, state);
    }
    if (isBrowser) {
      if (!browserSocket) return json(res, 404, { error: 'Unavailable' });
      if (!cookieSession || !origin || !cookie.id || fetchSite !== 'same-origin') return json(res, 403, { error: 'Console session required' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      const command = browserCommand.safeParse(await body(req, true, 8192).catch(() => null));
      if (!command.success) return json(res, 400, { error: 'Invalid browser action' });
      try {
        const result = await browserRequest(browserSocket, command.data);
        return json(res, result.status, result.data);
      } catch { return json(res, 503, { error: 'Browser unavailable' }); }
    }
    if (isCredential) {
      if (!runtimeAccess || !run.resources || !origin) return json(res, 403, { error: 'Trusted LAN required' });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'JSON required' });
      try {
        run.resources.mcp.setCredential(await body(req, true));
        return json(res, 200, { saved: true });
      } catch {
        return json(res, 400, { error: 'Invalid credential binding' });
      }
    }
    if (isBootstrap) {
      if (!run.console) return json(res, 503, { error: 'Console unavailable' });
      const { timezone, lifecycle, models, presets, routes, a2ui } = run.console.bootstrap;
      const bootstrap: ConsoleBootstrap = {
        ...(runtimeAccess && { runtimeAccess: true }), ...(browserSocket && defaultPrincipalAuth && { browser: true }),
        principalId: defaultPrincipal, timezone, lifecycle,
        audioEnabled: Boolean(audio), models, presets, routes, a2ui };
      if (plan) {
        try {
          const catalog = await plan.catalog(new URLSearchParams(query).get('refresh') === '1');
          return json(res, 200, { ...bootstrap, ...catalog, chatgpt: 'connected' });
        } catch { return json(res, 200, { ...bootstrap, chatgpt: 'unavailable' }); }
      }
      return json(res, 200, bootstrap);
    }
    if (file) {
      if (!defaultPrincipalAuth) return json(res, 403, { error: 'Console session required' });
      try {
        const found = await run.console?.file?.(defaultPrincipal, file[1]!, file[2]!);
        if (!found) return json(res, 404, { error: 'File unavailable' });
        const name = encodeURIComponent(found.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'private, no-store',
          'Content-Disposition': "attachment; filename*=UTF-8''" + name, 'Content-Length': found.bytes.length,
          'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
        res.end(found.bytes);
        return;
      } catch { return json(res, 404, { error: 'File unavailable' }); }
    }
    if (picture) {
      try {
        const image = await run.console?.image?.(defaultPrincipal, picture[1]!, picture[2]!, Number(picture[3]));
        if (!image) return json(res, 404, { error: 'Image unavailable' });
        res.writeHead(200, { 'Content-Type': image.mimeType, 'Cache-Control': 'private, no-store',
          'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff' });
        res.end(Buffer.from(image.data, 'base64'));
        return;
      } catch { return json(res, 500, { error: 'Image unavailable' }); }
    }
    if (isEpisodes) {
      if (!run.console) return json(res, 503, { error: 'Console unavailable' });
      const params = new URLSearchParams(query);
      const rawLimit = params.get('limit') ?? '4';
      const before = params.get('before');
      if (!/^(?:[1-9]|10)$/.test(rawLimit) || before !== null && !/^[a-z0-9-]{1,100}$/i.test(before)) {
        return json(res, 400, { error: 'Invalid episode cursor or limit' });
      }
      const pending = defaultPrincipalAuth && !before ? turns.pending() : [];
      const historyVersion = defaultPrincipalAuth && !before ? events.historyVersion : undefined;
      try {
        const page = await run.console.episodes(defaultPrincipal, Number(rawLimit), before);
        const interrupted = defaultPrincipalAuth && !before ? store.interruptedInputs(defaultPrincipal) : [];
        return json(res, 200, { ...page, historyVersion, ...(pending.length && { pending }),
          ...(interrupted.length && { interrupted }) });
      } catch { return json(res, 500, { error: 'Episode history unavailable' }); }
    }
    if (isOutbox || outboxAudioId) {
      const params = new URLSearchParams(query);
      const principal = params.get('principal') ?? defaultPrincipal;
      if (defaultPrincipalAuth && principal !== defaultPrincipal) return json(res, 403, { error: 'Forbidden' });
      if (outboxAudioId) {
        const notificationAudio = !store.signal.aborted && store.outboxAudio(principal, outboxAudioId);
        return notificationAudio ? json(res, 200, notificationAudio) : json(res, 404, { error: 'Notification audio unavailable' });
      }
      if (!triggers || store.signal.aborted) return json(res, 503, { error: 'Event stream unavailable' });
      const sessionId = cookieSession && cookie.id;
      return events.open(req, res, params, principal, defaultPrincipalAuth && params.get('history') === '1',
        sessionId && !trustedLanAuth ? () => Boolean(sessions.authenticate(sessionId, false)) : undefined,
        sessionId && params.get('replies') === '1' ? () => sessions.latestReply(sessionId) : undefined);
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
      if (defaultPrincipalAuth && input.principalId && input.principalId !== defaultPrincipal) return json(res, 403, { error: 'Forbidden' });
      const principalId = defaultPrincipalAuth ? defaultPrincipal : input.principalId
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
          thinkingLevel: input.thinkingLevel,
          keepRecentTokens: input.keepRecentTokens,
        }, signal));
        if (!res.destroyed) json(res, 200, result);
      } catch (error) {
        if (error instanceof ModelSelectionError) {
          if (!res.destroyed) json(res, 400, { error: error.message });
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
    let turn: Turn;
    try {
      turn = turnInput.parse(await body(req, false, maxTurnBodyBytes));
      if (!turn.images && !turn.files && Number(req.headers['content-length']) > maxBodyBytes) throw new Error('Invalid body size');
    }
    catch { return json(res, 400, { error: 'Invalid turn' }); }
    if (turn.files && (!defaultPrincipalAuth || !run.console?.file)) return json(res, 403, { error: 'Authenticated upload required' });
    if (defaultPrincipalAuth) {
      if (turn.principalId && turn.principalId !== defaultPrincipal) return json(res, 403, { error: 'Forbidden' });
      turn.principalId = defaultPrincipal;
      if (turn.request === 'chat') turn.attachmentAccess = true;
      if (turn.sessionId === 'web-console') turn.consoleAccess = true;
    }
    if (runtimeAccess) turn.runtimeAccess = true;
    try { await run.validateTurn?.(turn); }
    catch (error) {
      if (error instanceof ModelSelectionError) return json(res, 400, { error: error.message });
      if (error instanceof AgentTurnError && error.detail === 'chatgpt_unavailable') return json(res, 503, { error: 'ChatGPT unavailable' });
      return json(res, 500, { error: 'Agent model unavailable' });
    }
    const stream = !!req.headers.accept?.split(',').some(value => value.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream');
    const id = req.headers['x-console-request-id'];
    const controller = new AbortController();
    if (id !== undefined) {
      if (!defaultPrincipalAuth || turn.sessionId !== 'web-console' || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) {
        return json(res, 400, { error: 'Invalid Console request' });
      }
      if (turns.status(id)) return json(res, 409, { error: 'Duplicate request' });
    }
    const inputId = defaultPrincipalAuth && turn.request === 'chat' && !turn.a2uiAction
      ? id ?? randomUUID().replaceAll('-', '') : undefined;
    if (inputId) {
      try {
        if (!store.rememberInput(defaultPrincipal, inputId, turn.text, (turn.files?.length ?? 0) + (turn.images?.length ?? 0))) {
          return json(res, 409, { error: 'Duplicate request' });
        }
      } catch { return json(res, 503, { error: 'Recovery unavailable' }); }
    }
    if (id) turns.start(id, controller);
    const result = await deliverTurn(res, mailbox, turn, controller, stream ? sseTurnTimeoutMs : jsonTurnTimeoutMs, stream, audio);
    if (inputId) {
      try { store.forgetInput(defaultPrincipal, inputId, true); }
      catch { console.warn(JSON.stringify({ event: 'input_cleanup_failed' })); }
    }
    if (!id && (result.type === 'error' || !result.superseded) && mailbox.principalId(turn) === defaultPrincipal) {
      events.historyChanged(defaultPrincipal);
    }
    if (id) {
      turns.finish(id, result);
      if (result.type === 'done' && !result.superseded && cookieSession && cookie.id && origin) {
        sessions.completed(cookie.id, id);
        events.replyCompleted(defaultPrincipal);
        const subscription = sessions.push(cookie.id);
        if (subscription) void push.completed(subscription, origin, id).catch(() => {
          console.warn(JSON.stringify({ event: 'console_push_failed' }));
        });
      }
    }
  });
  if (browserSocket) server.on('upgrade', (req, socket, head) => {
    const address = server.address();
    const id = consoleCookie(req.headers, httpsOrigin).id;
    if (!address || typeof address === 'string' || req.headers.host !== '127.0.0.1:' + address.port ||
        !req.headers.origin || !allowedOrigins.has(req.headers.origin) || req.headers.authorization !== undefined ||
        !sessions.authenticate(id)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const check = setInterval(() => { if (!sessions.authenticate(id, false)) socket.destroy(); }, 15_000);
    socket.once('close', () => clearInterval(check));
    req.socket.setTimeout(60_000, () => socket.destroy());
    desktopStream(req, socket, head, { socketPath: browserSocket });
  });
  server.once('listening', () => {
    if (!store.signal.aborted) {
      receiveWorker = startWorkerReturns(store.workers, mailbox, AbortSignal.any([workers.signal, store.signal]), jsonTurnTimeoutMs);
      triggers = startTriggers(store, mailbox, schedulerTickMs, run.runSubagent, subagentTimeoutMs,
        run.runExtension, run.recordExtensionOutcome);
    }
  });
  const stopAutomationTransport = () => {
    workers.abort();
    receiveWorker = undefined;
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
