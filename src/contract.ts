import { z } from 'zod';

export const turnInput = z.strictObject({
  version: z.literal(1), sessionId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  text: z.string().trim().min(1).max(2000),
  request: z.enum(['chat', 'temporary', 'preview']),
  state: z.record(z.string().regex(/^(?:air|media)\.[a-z_0-9]+$/).max(60),
    z.strictObject({
      value: z.union([z.number(), z.string().max(400), z.array(z.number()).max(120)]),
      source: z.enum(['mock', 'navidrome', 'homeassistant']), observedAt: z.number().int(),
      expiresAt: z.number().int().optional(),
    })).refine(state => Object.keys(state).length <= 32).default({}),
});
export type Turn = z.infer<typeof turnInput>;
export type Output = { version: 1; text: string; speech?: string; scene?: { xml: string; ttlSeconds?: number } };
export type Runner = (turn: Turn, signal: AbortSignal) => Promise<Output>;
