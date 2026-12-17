import { z } from 'zod';
import type { Turn } from './contract.js';

export const outputFormat = z.enum(['text', 'markdown', 'a2ui', 'svg', 'mermaid']);
export type OutputFormat = z.infer<typeof outputFormat>;

export const supportedFormats = {
  qq: ['text', 'markdown'],
  console: ['text', 'markdown', 'a2ui', 'svg', 'mermaid'],
  homeview: ['text', 'a2ui'],
} satisfies Record<string, OutputFormat[]>;

const list = z.array(outputFormat).max(outputFormat.options.length)
  .refine(items => new Set(items).size === items.length, 'Duplicate format');
export const formatSettings = z.strictObject({
  default: list,
  overrides: z.partialRecord(z.enum(Object.keys(supportedFormats) as (keyof typeof supportedFormats)[]), list).optional(),
});
export type FormatSettings = z.infer<typeof formatSettings>;
export const defaultFormats: FormatSettings = { default: ['markdown', 'a2ui', 'svg', 'mermaid'] };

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
    if (format !== 'a2ui' && modes.includes('speech')) continue;
    formats.push(format);
  }
  return { channel, formats };
}

export function resolveReplyModes(turn: Turn) {
  return turn.replyModes ?? ['text', 'speech'];
}

// Like the A2UI catalog, these instructions belong only in the current model input.
export function diagramGuidance(formats: readonly OutputFormat[]) {
  const svg = formats.includes('svg');
  const mermaid = formats.includes('mermaid');
  if (!svg && !mermaid) return '';
  return [
    'Prefer simple prose. Draw only to clarify a relationship or process. One idea per diagram, direct short labels and a brief accessible takeaway. For literal source use xml or text fences.',
    svg && 'For custom diagrams stream a fenced svg. Start with <svg viewBox="0 0 340 240"><title>…</title> (adjust height). Draw main shapes early, then connections, labels and optional detail.',
    svg && 'Use small complete rect, circle, ellipse, line, path, polygon, polyline, g and text elements. Use fill/stroke tokens ink, muted, line, surface, accent, soft, success, warning, none.',
    svg && 'Use 14px labels, 12px notes, 1.5px strokes, 8px corners and one accent. Reserve space for labels. No CSS, URLs, defs, scripts or decoration.',
    mermaid && 'For structured flows use fenced mermaid (flowchart TD, sequenceDiagram, stateDiagram-v2, classDiagram or erDiagram). Prefer vertical layouts. No directives, HTML, links or custom styling.',
  ].filter(Boolean).join(' ');
}
