export const validFileName = (name: string) => name.length <= 255 && name.trim().length > 0
  && name !== '.' && name !== '..' && !/[\\/\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name);
export type FileRef = { id: string; name: string; size: number };
export type AttachmentReceipt = FileRef & { sandboxPath?: string; sandboxError?: 'unavailable' | 'conflict' };
