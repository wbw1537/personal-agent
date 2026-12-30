import { HttpError, json, type Auth, type Proactive } from './api.ts';

type ConsoleEvents = {
  authPath: string;
  locked: () => void;
  history: (version: string) => void;
  proactive: (event: Proactive) => void;
};

// EventSource retries interrupted streams with Last-Event-ID. An HTTP error
// such as a 502 during a restart can leave it CLOSED permanently, though.
export function watchConsoleEvents(signal: AbortSignal, events: ConsoleEvents) {
  let source: EventSource | undefined;
  let timer: number | undefined;
  let delay = 1000;
  let cursor = 0;
  let expired = false;

  function close() {
    clearTimeout(timer);
    source?.close();
    source = undefined;
  }

  function connect() {
    if (signal.aborted || expired) return;
    close();
    const stream = new EventSource('/v1/events/stream?after=' + cursor + '&history=1');
    source = stream;
    // A suspended tab can also lose a connection before the first response.
    timer = window.setTimeout(connect, 30_000);
    stream.onopen = () => {
      if (source !== stream) return;
      clearTimeout(timer);
      delay = 1000;
    };
    stream.addEventListener('history', (message: MessageEvent<string>) => {
      if (source === stream) events.history(message.data);
    });
    stream.addEventListener('proactive', (message: MessageEvent<string>) => {
      if (source !== stream) return;
      let payload: Proactive;
      try { payload = JSON.parse(message.data); }
      catch { return; }
      if (typeof payload?.id !== 'string' || typeof payload.text !== 'string') return;
      const { id, urgency, title, text, createdAt } = payload;
      events.proactive({ id, urgency, title, text, createdAt });
      const seq = Number(message.lastEventId);
      if (Number.isSafeInteger(seq) && seq > cursor) cursor = seq;
    });
    stream.onerror = async () => {
      if (source !== stream) return;
      clearTimeout(timer);
      if (stream.readyState !== EventSource.CLOSED) {
        timer = window.setTimeout(connect, 30_000);
        return;
      }
      stream.onerror = null;
      let loggedOut = false;
      try {
        const status = await json<Auth>(events.authPath, { signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
        loggedOut = status.authenticated === false;
      } catch (error) {
        // The auth endpoint may be down for the same reason as the stream.
        loggedOut = error instanceof HttpError && error.status === 401;
      }
      if (source !== stream) return;
      if (loggedOut) {
        expired = true;
        close();
        events.locked();
        return;
      }
      timer = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30_000);
    };
  }

  // A tab restored with a half-open connection may never see an error.
  function resume() {
    if (!document.hidden && source?.readyState !== EventSource.CONNECTING) connect();
  }
  signal.addEventListener('abort', close, { once: true });
  document.addEventListener('visibilitychange', resume, { signal });
  window.addEventListener('online', resume, { signal });
  window.addEventListener('pageshow', event => { if (event.persisted) resume(); }, { signal });
  connect();
}
