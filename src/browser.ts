import { request } from 'node:http';
import { z } from 'zod';

export const browserCommand = z.strictObject({ action: z.literal('preview'), since: z.number().int().nonnegative() });
export type BrowserCommand = z.infer<typeof browserCommand>;

// The only peer is the isolated relay. Never forward URLs, cookies, CDP or headers.
export function browserRequest(socketPath: string, command: BrowserCommand) {
  return relayRequest(socketPath, '/', command);
}

export function relayRequest(socketPath: string, path: '/' | '/computer-use', command: object, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(5500);
  return new Promise<{status: number; data: unknown}>((resolve, reject) => {
    const req = request({ socketPath, path, method: 'POST', signal: signal ? AbortSignal.any([signal, deadline]) : deadline }, res => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (chunk: Buffer) => {
        if ((bytes += chunk.length) > (path === '/' ? 4_000_000 : 12_000_000)) return res.destroy(new Error('Frame too large'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 503, data: JSON.parse(Buffer.concat(chunks).toString()) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(command));
  });
}
