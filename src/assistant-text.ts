import type { TextSignatureV1 } from '@earendil-works/pi-ai';

export const maxOutputTextChars = 64_000;

// Responses can put both phases into one assistant message. Other providers
// use opaque signatures or no signature at all.
export function textPhase(signature: unknown): TextSignatureV1['phase'] {
  if (typeof signature !== 'string' || !signature.startsWith('{')) return;
  try {
    const parsed = JSON.parse(signature);
    if (parsed.v === 1 && typeof parsed.id === 'string'
        && (parsed.phase === 'commentary' || parsed.phase === 'final_answer')) return parsed.phase;
  } catch { /* Opaque signature. */ }
}

// The same projection is used at delivery and when reading an active or
// archived Pi branch. Progress can stream, but is never a completed answer.
export function consoleAnswer(content: unknown, stopReason: unknown): string {
  if (stopReason === 'toolUse' || stopReason === 'aborted' || stopReason === 'error' || stopReason === 'length') return '';
  if (typeof content === 'string') return content.trim().slice(0, maxOutputTextChars);
  if (!Array.isArray(content)) return '';
  const final: string[] = [];
  const unphased: string[] = [];
  for (const block of content) {
    if (block?.type === 'toolCall') return '';
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    const phase = textPhase(block.textSignature);
    if (phase === 'final_answer') final.push(block.text);
    if (!phase) unphased.push(block.text);
  }
  return (final.length ? final : unphased).join('').trim().slice(0, maxOutputTextChars);
}
