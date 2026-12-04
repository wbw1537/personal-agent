import { randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, lstatSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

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

export function privateDocumentDirectory(path: string) {
  mkdirSync(path, { mode: 0o700, recursive: true });
  const info = lstatSync(path);
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700 || info.uid !== process.getuid?.()) {
    throw new Error('State directory must have mode 0700 and be owned by the service');
  }
}

export function readPrivateDocument(path: string, maxBytes: number, legacy = false) {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1 || info.size > maxBytes
      || (!legacy && (info.mode & 0o7777) !== 0o600)) throw new Error('Invalid state document');
    return readFileSync(fd, 'utf8');
  } finally { closeSync(fd); }
}

export function writePrivateDocument(path: string, content: string) {
  const directory = dirname(path);
  const temp = join(directory, '.document-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content, 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    const dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dir); } finally { closeSync(dir); }
  } finally { rmSync(temp, { force: true }); }
}
