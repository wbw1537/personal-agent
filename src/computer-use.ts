import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readBoundedJson } from './remote-json.js';

// Pixelflux 2.2.x. Never proxy arbitrary paths, headers or actions.
const coordinate = z.tuple([z.int().nonnegative(), z.int().nonnegative()]);
const frame = z.uuid();
export const computerCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('screenshot') }),
  z.strictObject({ action: z.enum(['mouse_move', 'left_click', 'right_click', 'double_click']), coordinate, frame }),
  z.strictObject({ action: z.literal('scroll'), coordinate, scroll_direction: z.enum(['up', 'down', 'left', 'right']),
    scroll_amount: z.int().min(1).max(20), frame }),
  z.strictObject({ action: z.literal('type'), text: z.string().min(1).max(1024).regex(/^[^\p{Cc}]+$/u), frame }),
  z.strictObject({ action: z.literal('key'), text: z.string().regex(/^[a-zA-Z0-9_+.-]{1,48}$/), frame }),
]);
export type ComputerBackend = { port: number; token: string };

export function computerBackend(env: NodeJS.ProcessEnv): ComputerBackend | undefined {
  const bind = env.SELKIES_COMPUTER_USE_BIND;
  const token = env.SELKIES_COMPUTER_USE_TOKEN;
  if (!bind && !token) return;
  const port = Number(/^(?:127\.0\.0\.1:)?(\d{1,5})$/.exec(bind ?? '')?.[1]);
  if (!port || port > 65535 || !token || !/^[!-~]{24,}$/.test(token)) {
    throw new Error('Computer Use requires a loopback port and a private token of at least 24 characters');
  }
  return { port, token };
}

export const screenshot = z.object({ data: z.string(), frame, width: z.int().positive(), height: z.int().positive() });
type Observation = Omit<z.infer<typeof screenshot>, 'data'> & { time: number };

export function desktopInput(backend: ComputerBackend) {
  let last: Observation | undefined;
  let active: AbortController | undefined;
  return {
    get busy() { return !!active; },
    invalidate() {
      last = undefined;
      active?.abort();
    },
    async send(body: unknown, signal: AbortSignal) {
      if (active) return { status: 409 };
      const parsed = computerCommand.safeParse(body);
      if (!parsed.success) return { status: 400 };
      const command = parsed.data;
      if (command.action !== 'screenshot') {
        if (!last || command.frame !== last.frame || performance.now() - last.time > 60_000) return { status: 412 };
        if ('coordinate' in command && (command.coordinate[0] >= last.width || command.coordinate[1] >= last.height)) {
          return { status: 400 };
        }
      }
      // Consume before dispatch. A timeout does not imply a failed click.
      last = undefined;
      active = new AbortController();
      const stop = AbortSignal.any([signal, active.signal, AbortSignal.timeout(4500)]);
      try {
        const response = await fetch('http://127.0.0.1:' + backend.port + '/computer-use', {
          method: 'POST', redirect: 'error', signal: stop,
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + backend.token },
          body: JSON.stringify({ ...command, frame: undefined }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return { status: 502 };
        }
        const result = await readBoundedJson(response, command.action === 'screenshot' ? 12_000_000 : 4096);
        stop.throwIfAborted();
        if (command.action !== 'screenshot') {
          return { status: z.object({ result: z.literal('ok') }).safeParse(result).success ? 200 : 502 };
        }
        const { data } = z.object({ data: z.base64() }).parse(result);
        const png = Buffer.from(data.slice(0, 32), 'base64');
        if (png.length < 24 || png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') return { status: 502 };
        const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
        if (!width || !height || width * height > 16_777_216) return { status: 502 };
        last = { width, height, frame: randomUUID(), time: performance.now() };
        return { status: 200, data: { width, height, frame: last.frame, data } };
      } catch {
        return { status: 502 };
      } finally { active = undefined; }
    },
  };
}
