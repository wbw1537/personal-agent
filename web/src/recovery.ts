import type { InterruptedInput } from './api.ts';

// Only cover the upload gap. Never serialize media, actions or the request body.
const prefix = (principal: string) => 'console-sending:' + principal + ':';

export function saveSending(principal: string, input: InterruptedInput) {
  try { sessionStorage.setItem(prefix(principal) + input.id, JSON.stringify(input)); }
  catch { /* The live tab still holds the input and the server saves accepted messages. */ }
}

export function forgetSending(principal: string, id: string) {
  try { sessionStorage.removeItem(prefix(principal) + id); } catch { /* Storage disabled. */ }
}

export function readSending(principal: string): InterruptedInput[] {
  const found: InterruptedInput[] = [];
  try {
    const start = prefix(principal);
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(start)) continue;
      try {
        const row = JSON.parse(sessionStorage.getItem(key) ?? 'null');
        if (row && typeof row.id === 'string' && /^[a-f0-9]{32}$/.test(row.id) && key === start + row.id
          && typeof row.text === 'string' && Number.isSafeInteger(row.attachments)
          && Number.isSafeInteger(row.timestamp)) found.push(row);
      } catch { /* Ignore a corrupt record without losing others. */ }
    }
  } catch { /* Storage disabled. */ }
  return found;
}
