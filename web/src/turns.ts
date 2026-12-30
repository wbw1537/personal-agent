import { HttpError, json, request } from './api.ts';
import { readTurnEvents, type TurnEvent } from './sse.ts';

type Result = Extract<TurnEvent, { type: 'done' | 'error' }>;
const path = (id: string) => '/v1/console/turns/' + id;

export function turnFailure(event: Extract<TurnEvent, { type: 'error' }>) {
  if (event.message === 'attachment_unavailable') return '附件保存失败，请稍后重新发送';
  if (event.message === 'chatgpt_limit') return 'ChatGPT 额度受限，请查看用量或选择其他模型';
  if (event.category === 'capacity') return '助手正忙，请稍后重试';
  if (event.category === 'aborted') return '已停止';
  if (event.category === 'timeout') return '回复超时';
  return '回复失败';
}

export function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function stopTurn(id: string) {
  // A tap can race the initial POST while the server validates the model.
  for (const delay of [200, 500, 1000, 0]) {
    try {
      await request(path(id), { method: 'DELETE' });
      return;
    } catch (error) {
      if (!delay || !(error instanceof HttpError && error.status === 404)) throw error;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// Query only the receipt after a transport failure. Reposting the prompt could
// execute the same tool twice. A suspended tab may resume with a half-open SSE.
export async function followTurn(id: string, signal: AbortSignal, onEvent: (event: TurnEvent) => void,
  payload?: RequestInit) {
  const transport = new AbortController();
  const combined = AbortSignal.any([signal, transport.signal]);
  let timer: number | undefined;
  let checking = false;
  let misses = 0;
  let lost = !payload;
  let resolve!: (result: Result) => void;
  let reject!: (reason: unknown) => void;
  const terminal = new Promise<Result>((ok, fail) => { resolve = ok; reject = fail; });
  function schedule(delay: number) {
    clearTimeout(timer);
    timer = window.setTimeout(check, delay);
  }
  async function check() {
    if (combined.aborted || checking) return;
    checking = true;
    try {
      const result = await json<Result | { type: 'pending' }>(path(id), {
        signal: AbortSignal.any([combined, AbortSignal.timeout(8000)]),
      });
      if (result.type !== 'pending') return resolve(result);
      misses = 0;
    } catch (error) {
      if (combined.aborted) return;
      if (error instanceof HttpError && (error.status === 401 || (error.status === 404 && ++misses >= 3))) {
        reject(error);
        return;
      }
    } finally { checking = false; }
    schedule(lost ? 2000 : 15_000);
  }
  function resume() { if (!document.hidden) void check(); }
  function abort() { reject(signal.reason); }

  async function stream(init: RequestInit) {
    try {
      const response = await request('/v1/turn', {
        ...init, headers: { ...init.headers, Accept: 'text/event-stream', 'X-Console-Request-Id': id }, signal: combined,
      });
      if (!response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) throw new Error();
      for await (const event of readTurnEvents(response.body)) {
        if (combined.aborted) return;
        if (event.type === 'done' || event.type === 'error') return resolve(event);
        misses = 0;
        onEvent(event);
        schedule(30_000);
      }
    } catch (error) {
      if (combined.aborted) return;
      if (error instanceof HttpError && (error.status < 500 || error.status === 503)) {
        reject(error);
        return;
      }
    }
    lost = true;
    void check();
  }

  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('online', resume);
  window.addEventListener('pageshow', resume);
  try {
    if (payload) {
      schedule(30_000);
      void stream(payload);
    } else void check();
    const result = await terminal;
    if (!signal.aborted) onEvent(result);
  } finally {
    transport.abort();
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    document.removeEventListener('visibilitychange', resume);
    window.removeEventListener('online', resume);
    window.removeEventListener('pageshow', resume);
  }
}
