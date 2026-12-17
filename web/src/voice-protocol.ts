export const STT_MODEL = 'homeview-stt';
export const TTS_MODEL = 'homeview-tts';
export const TTS_VOICE = 'default';
export const TTS_FORMAT = 'mp3';
export const MAX_RECORDING_BYTES = 4 * 1024 * 1024;
export const MAX_RECORDING_MS = 19_000;
export const MAX_SPEECH_CHARS = 480;

export function buildTranscriptionForm(blob: Blob, extension: string): FormData {
  const form = new FormData();
  form.append('file', blob, 'recording.' + extension);
  form.append('model', STT_MODEL);
  form.append('response_format', 'json');
  return form;
}

export function buildSpeechPayload(input: string) {
  return {
    model: TTS_MODEL,
    voice: TTS_VOICE,
    response_format: TTS_FORMAT,
    input,
  };
}

export function sanitizeSpeechText(text: string): string {
  return text
    .replace(/^ {0,3}(`{3,}|~{3,})(?:svg|mermaid)\b[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))/gim, ' 图示 ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/[*_~>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitSpeechChunks(rawText: string, maxChars = MAX_SPEECH_CHARS): string[] {
  const clean = sanitizeSpeechText(rawText);
  if (!clean) return [];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = -1;
    for (const pattern of [/[。！？.!?\n]/g, /[，,；;：:]/g, /\s/g]) {
      for (const match of window.matchAll(pattern)) {
        if (match.index >= Math.floor(maxChars * 0.35)) cut = match.index + match[0].length;
      }
      if (cut > 0) break;
    }
    if (cut <= 0) cut = maxChars;
    const head = rest.slice(0, cut).trim();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
