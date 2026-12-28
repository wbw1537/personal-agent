import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, lstat, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { privateMemoryDirectory } from './private-storage.js';

const hashedName = /^[0-9a-f]{64}\.jsonl$/;
const flatName = /^(?:[a-z0-9][a-z0-9_-]{0,79}|[a-z0-9-]{1,80})\.jsonl$/;

async function fileExists(path: string) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error('Invalid private session file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function archiveMatching(directory: string, archive: string, markerName: string, pattern: RegExp) {
  const marker = join(archive, markerName);
  if (await fileExists(marker)) return;
  for (const file of await readdir(directory, { withFileTypes: true })) {
    if (!file.isFile() || !pattern.test(file.name)) continue;
    const source = join(directory, file.name);
    const archiveName = markerName === '.episode-migrated' && hashedName.test(file.name) ? 'flat-' + file.name : file.name;
    const target = join(archive, archiveName);
    const destination = await fileExists(target) ? join(archive, archiveName.slice(0, -6) + '-' + randomUUID() + '.jsonl') : target;
    await chmod(source, 0o600);
    await rename(source, destination);
  }
  await writeFile(marker, '', { mode: 0o600, flag: 'wx' });
}

export async function archiveLegacySessions(directory: string, episodes: boolean) {
  const archive = await privateMemoryDirectory(join(directory, '.legacy-sessions'));
  await archiveMatching(directory, archive, '.ready', hashedName);
  if (episodes) await archiveMatching(directory, archive, '.episode-migrated', flatName);
  return archive;
}

export async function archivedSession(archive: string, principal: string) {
  const name = principal + '.jsonl';
  const hash = createHash('sha256').update(principal).digest('hex') + '.jsonl';
  for (const candidate of hashedName.test(name) ? ['flat-' + name, hash] : [name, hash]) {
    const path = join(archive, candidate);
    if (await fileExists(path)) return path;
  }
}

export async function openTimeline(cwd: string, principal: string, directory?: string, archive?: string) {
  if (!directory || !archive) return SessionManager.inMemory(cwd);
  const target = join(directory, principal + '.jsonl');
  if (!(await fileExists(target))) {
    const source = await archivedSession(archive, principal);
    if (source) {
      const temp = join(directory, '.restore-' + randomUUID());
      try {
        await copyFile(source, temp, constants.COPYFILE_EXCL);
        await chmod(temp, 0o600);
        await link(temp, target);
      } finally { await rm(temp, { force: true }); }
    }
  }
  return SessionManager.open(target, directory, cwd);
}

export async function episodePath(directory: string, principal: string, id: string) {
  if (!flatName.test(principal + '.jsonl') || !/^[a-z0-9-]{1,100}$/i.test(id)) throw new Error('Invalid episode path');
  const root = await privateMemoryDirectory(join(directory, 'episodes'));
  const folder = await privateMemoryDirectory(join(root, principal));
  return join(folder, id + '.jsonl');
}

export async function createEpisodeSession(cwd: string, path?: string, id = randomUUID()) {
  const session = SessionManager.inMemory(cwd, { id });
  if (!path) return session;
  await writeFile(path, JSON.stringify(session.getHeader()) + '\n', { mode: 0o600, flag: 'wx' });
  return SessionManager.open(path, undefined, cwd);
}

export async function reopenEpisode(cwd: string, path: string, id: string) {
  if (!(await fileExists(path))) return;
  await chmod(path, 0o600);
  const session = SessionManager.open(path, undefined, cwd);
  if (session.getSessionId() !== id) throw new Error('Episode identifier does not match the session header');
  return session;
}

export async function lastJsonlEntries(path: string, episodeId?: string, limit = 2 * 1024 * 1024): Promise<unknown[]> {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error('Invalid episode transcript');
    if (episodeId) {
      const header = Buffer.alloc(16 * 1024);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      try {
        const parsed = JSON.parse(header.toString('utf8', 0, bytesRead).split('\n', 1)[0] ?? '');
        if (parsed?.type !== 'session' || parsed.id !== episodeId) return [];
      } catch { return []; }
    }
    const size = Math.min(info.size, limit);
    const bytes = Buffer.alloc(size);
    const { bytesRead } = await file.read(bytes, 0, size, info.size - size);
    const lines = bytes.toString('utf8', 0, bytesRead).split('\n');
    if (size < info.size) lines.shift();
    return lines.flatMap(line => {
      try { return [JSON.parse(line) as unknown]; }
      catch { return []; }
    });
  } finally { await file.close(); }
}
