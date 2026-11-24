import { z } from 'zod';

export const principalPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;

export const turnInput = z.strictObject({
  version: z.literal(1), sessionId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  principalId: z.string().regex(principalPattern).optional(),
  interrupt: z.boolean().optional(),
  timezone: z.string().min(1).max(64).optional(),
  text: z.string().trim().min(1).max(2000),
  request: z.enum(['chat', 'temporary', 'preview']),
  originSurfaceId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
  inputMode: z.enum(['text', 'speech']).optional(),
  replyModes: z.array(z.enum(['text', 'speech'])).min(1).max(2)
    .refine(modes => new Set(modes).size === modes.length).optional(),
  state: z.record(z.string().regex(/^(?:air|media)\.[a-z_0-9]+$/).max(60),
    z.strictObject({
      value: z.union([z.number(), z.string().max(400), z.array(z.number()).max(120)]),
      source: z.enum(['mock', 'navidrome', 'homeassistant']), observedAt: z.number().int(),
      expiresAt: z.number().int().optional(),
    })).refine(state => Object.keys(state).length <= 32).default({}),
});
export type Turn = z.infer<typeof turnInput>;
export type TurnUsage = { input: number; output: number; cacheRead: number };
export type Output = {
  version: 1; text: string; speech?: string; scene?: { xml: string; ttlSeconds?: number };
  usage?: TurnUsage; superseded?: true;
};
export type TurnStreamEvent =
  | { type: 'meta'; turnId: string; principalId: string; sessionId: string; replyModes: string[] }
  | { type: 'status'; phase: 'queued' | 'thinking' | 'tool_start' | 'tool_end'; tool?: string; isError?: boolean }
  | { type: 'text_delta'; delta: string }
  | { type: 'scene'; xml: string; ttlSeconds?: number }
  | { type: 'speech_override'; text: string }
  // Internal delivery notifications, consumed by the HTTP stream.
  | { type: 'speech_cancel' }
  | { type: 'superseded'; output: Output };
export type TurnEventListener = (event: TurnStreamEvent) => void;
export type Runner = ((turn: Turn, signal: AbortSignal, onEvent?: TurnEventListener) => Promise<Output>) & {
  principalId?: (turn: Turn) => string;
  steer?: (turn: Turn, signal: AbortSignal, onEvent?: TurnEventListener) => Promise<Output> | undefined;
  close?: () => Promise<void>;
};
