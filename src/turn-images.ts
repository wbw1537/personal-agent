// Shared by the HTTP schema and the browser before reading files into memory.
export const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const maxImages = 9;
export const maxImageBytes = 20 * 1024 * 1024;
