import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';

const limit = 20 * 1024 * 1024;
const child = (dir, name) => '/proc/self/fd/' + dir.fd + '/' + name;

async function privateDir(path) {
  await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const info = await dir.stat();
    if (info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o700) throw Error('Invalid attachment directory');
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function verify(path, size, digest, signal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600 ||
      info.nlink !== 1 || info.size !== size) return false;
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(65536);
    let total = 0;
    while (total < size) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer);
      if (!bytesRead) return false;
      total += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return total === size && hash.digest('hex') === digest;
  } finally { await file.close(); }
}

// Accept exactly one original. Only the Agent supplies the UUID and safe leaf.
export async function importAttachment(workspace, req, signal) {
  const id = req.headers['x-attachment-id'];
  const name = decodeURIComponent(req.headers['x-attachment-name'] ?? '');
  const sha256 = req.headers['x-attachment-sha256'];
  const size = Number(req.headers['content-length']);
  if (req.headers['content-type'] !== 'application/octet-stream' || !Number.isInteger(size) || size < 1 || size > limit
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
    || !/^[0-9a-f]{64}$/.test(sha256) || Buffer.byteLength(name) > 255
    || !/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]*$/u.test(name)) throw Error('Invalid attachment');

  const root = await privateDir(workspace + '/attachments');
  const temp = child(root, '.' + randomUUID());
  let staged = false;
  try {
    const file = await open(temp, 'wx', 0o600);
    staged = true;
    try {
      const hash = createHash('sha256');
      let total = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        signal.throwIfAborted();
        total += chunk.length;
        if (total > size) throw Error('Invalid size');
        hash.update(chunk);
        await file.writeFile(chunk, { signal });
      }
      if (total !== size || hash.digest('hex') !== sha256) throw Error('Invalid attachment body');
      await file.sync();
    } finally { await file.close(); }
    const folder = await privateDir(child(root, id));
    try {
      const target = child(folder, name);
      signal.throwIfAborted();
      // Exclusive publication. A lost acknowledgement can be recovered only
      // when the existing file is still an identical, private regular file.
      await link(temp, target).catch(error => {
        if (error.code !== 'EEXIST') throw error;
      });
      await unlink(temp);
      staged = false;
      await folder.sync();
      await root.sync();
      if (!await verify(target, size, sha256, signal))
        throw Object.assign(Error('Attachment changed'), { code: 'EEXIST' });
      return { id, name, size, sha256 };
    } finally { await folder.close(); }
  } finally {
    if (staged) await unlink(temp).catch(() => {});
    await root.close();
  }
}
