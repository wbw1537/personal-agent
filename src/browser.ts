import { request } from 'node:http';
import { z } from 'zod';

const point = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
const target = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const browserCommand = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('preview'), since: z.number().int().nonnegative() }),
  z.strictObject({ action: z.literal('view'), target: target.optional() }),
  z.strictObject({ action: z.literal('take') }),
  z.strictObject({ action: z.literal('release') }),
  z.strictObject({ action: z.literal('click'), target, ...point }),
  z.strictObject({ action: z.literal('scroll'), target, ...point, dy: z.number().min(-2000).max(2000) }),
  z.strictObject({ action: z.literal('text'), target, text: z.string().min(1).max(1024) }),
  z.strictObject({ action: z.literal('key'), target, key: z.enum(['Enter', 'Backspace', 'Tab', 'Escape']) }),
]);
export type BrowserCommand = z.infer<typeof browserCommand>;

// The only peer is the isolated relay. Never forward URLs, cookies, CDP or headers.
export function browserRequest(socketPath: string, owner: string, command: BrowserCommand) {
  return new Promise<{status: number; data: unknown}>((resolve, reject) => {
    const req = request({ socketPath, path: '/', method: 'POST', signal: AbortSignal.timeout(5500) }, res => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        if ((bytes += chunk.length) > 4_000_000) return res.destroy(new Error('Frame too large'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 503, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify({ owner, command }));
  });
}
