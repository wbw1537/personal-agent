export type Status = {
  type: 'status';
  phase: 'queued' | 'thinking' | 'tool_start' | 'tool_end';
  tool?: string;
  summary?: string;
  durationMs?: number;
  isError?: boolean;
};

export type TurnEvent =
  | { type: 'meta'; turnId: string }
  | Status
  | { type: 'text_delta'; delta: string }
  | { type: 'done'; turnId: string; text: string; superseded?: boolean }
  | { type: 'error'; category: string; message: string };

type Frame = { event: string; data: string };

export async function* sseFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let skipLf = false;
  let event = '';
  let data: string[] = [];
  let ended = false;

  function* parse(chunk: string): Generator<Frame> {
    for (const part of chunk.matchAll(/[^\r\n]+|\r|\n/g)) {
      const value = part[0];
      if (skipLf) {
        skipLf = false;
        if (value === '\n') continue;
      }
      if (value !== '\n' && value !== '\r') {
        line += value;
        continue;
      }
      skipLf = value === '\r';
      if (!line) {
        const frame = data.length ? { event: event || 'message', data: data.join('\n') } : undefined;
        event = '';
        data = [];
        if (frame) yield frame;
      } else if (!line.startsWith(':')) {
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        if (field === 'data') data.push(value);
      }
      line = '';
    }
  }

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        ended = true;
        yield* parse(decoder.decode());
        break;
      }
      yield* parse(decoder.decode(chunk.value, { stream: true }));
    }
  } finally {
    if (!ended) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const turnEvents = new Set(['meta', 'status', 'text_delta', 'done', 'error']);

export async function* readTurnEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<TurnEvent> {
  for await (const { event, data } of sseFrames(stream)) {
    if (!turnEvents.has(event)) continue;
    const payload = JSON.parse(data);
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid turn event');
    yield { ...payload, type: event } as TurnEvent;
  }
}
