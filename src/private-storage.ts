import { closeSync, constants, fchmodSync, fstatSync, openSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export async function privateMemoryDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error('Memory directory must be an absolute path');
  await mkdir(path, { mode: 0o700, recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error('Memory directory must have mode 0700 and be owned by the service');
  }
  return path;
}

export function initializeFile(path: string) {
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1) throw new Error('Invalid memory file');
    if ((info.mode & 0o7777) !== 0o600) fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
}
