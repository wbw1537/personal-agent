import { z } from 'zod';
import type { Turn } from './contract.js';

export const outputFormat = z.enum(['text', 'markdown', 'a2ui']);
export type OutputFormat = z.infer<typeof outputFormat>;

export const supportedFormats = {
  qq: ['text', 'markdown'],
  console: ['text', 'markdown', 'a2ui'],
  homeview: ['text', 'a2ui'],
} satisfies Record<string, OutputFormat[]>;

const list = z.array(outputFormat).max(outputFormat.options.length)
  .refine(items => new Set(items).size === items.length, 'Duplicate format');
export const formatSettings = z.strictObject({
  default: list,
  overrides: z.partialRecord(z.enum(Object.keys(supportedFormats) as (keyof typeof supportedFormats)[]), list).optional(),
});
export type FormatSettings = z.infer<typeof formatSettings>;
export const defaultFormats: FormatSettings = { default: ['markdown', 'a2ui'] };

// v1 adapter identifiers describe delivery only. They never authorize a tool or select a principal.
function channelFor(turn: Turn) {
  if (turn.trigger) return 'trigger';
  const surface = turn.originSurfaceId;
  const source = surface ?? turn.sessionId;
  if (source === 'astrbot-qq-official' || source === 'astrbot-qq') return 'qq';
  if (source === 'astrbot' || source.startsWith('astrbot-')) return 'other';
  if (source === 'web-console') return 'console';
  // HomeView uses arbitrary group IDs on temporary/preview turns. Older action
  // requests may omit the originating surface altogether.
  if (surface === 'desk-main' || surface === 'dev-preview' ||
    (surface && turn.request !== 'chat') || (!surface && turn.a2uiAction)) return 'homeview';
  return 'other';
}

export function resolveOutput(turn: Turn, settings = defaultFormats) {
  const channel = channelFor(turn);
  const modes = resolveReplyModes(turn);
  const formats: OutputFormat[] = ['text'];
  if (channel === 'trigger' || channel === 'other' || !modes.includes('text')) return { channel, formats };
  const enabled = settings.overrides?.[channel] ?? settings.default;
  for (const format of supportedFormats[channel]) {
    if (format === 'text' || !enabled.includes(format)) continue;
    if (format === 'markdown' && modes.includes('speech')) continue;
    formats.push(format);
  }
  return { channel, formats };
}

export function resolveReplyModes(turn: Turn) {
  return turn.replyModes ?? ['text', 'speech'];
}
