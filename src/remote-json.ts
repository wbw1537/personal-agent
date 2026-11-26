export async function readBoundedJson(response: Response, maxBytes: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing JSON response body');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      size += value.length;
      if (size > maxBytes) throw new Error('JSON response exceeds the limit');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
