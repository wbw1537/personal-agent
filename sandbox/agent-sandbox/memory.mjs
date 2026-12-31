import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, mkdir, open, opendir, rename, unlink } from 'node:fs/promises';

const directory = constants.O_DIRECTORY | constants.O_RDONLY | constants.O_NOFOLLOW;
const regular = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const pageBytes = 16 * 1024;
const fileBytes = 256 * 1024;
const digest = data => createHash('sha256').update(data).digest('hex');
const decode = data => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
const child = (dir, name) => '/proc/self/fd/' + dir.fd + '/' + name;
const valid = name => !!name && Buffer.byteLength(name) <= 255 && !name.startsWith('.') && !/[\\\p{Cc}\p{Cs}]/u.test(name);
const markdown = name => /\.md$/i.test(name);

async function contents(path) {
  const file = await open(path, regular);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > fileBytes) throw Error('Unsupported note');
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== stat.size) throw Error('Note changed');
    return data.subarray(0, bytesRead);
  } finally { await file.close(); }
}

async function search(root, query, signal) {
  const needle = query.trim().toLowerCase();
  const hits = [];
  const later = [];
  let truncated = false;
  let entries = 2048;
  let budget = 8 * 1024 * 1024;
  async function visit(dir, prefix, depth) {
    // Limit enumeration before sorting, even if a directory is unexpectedly large.
    const names = [];
    for await (const item of await opendir(child(dir, '.'))) {
      signal.throwIfAborted();
      if (--entries < 0) { truncated = true; break; }
      if (valid(item.name) && (item.isDirectory() || (item.isFile() && markdown(item.name)))) names.push(item);
    }
    names.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    for (const item of names) {
      signal.throwIfAborted();
      if (hits.length >= 20 || budget <= 0) { truncated = true; break; }
      const path = prefix + item.name;
      if (path.length > 240 || (item.isDirectory() && depth >= 7)) { truncated = true; continue; }
      const filename = child(dir, item.name);
      try {
        if (item.isDirectory()) {
          const nested = await open(filename, directory);
          try { await visit(nested, path + '/', depth + 1); }
          finally { await nested.close(); }
          continue;
        }
        const data = await contents(filename);
        budget -= data.length;
        const text = decode(data);
        // Keep a primary hit per file ahead of additional, non-overlapping
        // windows. An empty query is Dreaming's catalogue and stays one per file.
        const lower = text.toLowerCase();
        const first = path.toLowerCase().includes(needle) ? 0 : lower.indexOf(needle);
        if (first < 0) continue;
        const excerpt = index => ({
          path, line: text.slice(0, index).split('\n').length,
          text: text.slice(Math.max(0, index - 80), index + 320)
            .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, ''),
        });
        hits.push(excerpt(first));
        if (needle) {
          const last = lower.lastIndexOf(needle);
          if (last >= first + 320) {
            if (later.length < 20) later.push(excerpt(last));
            else truncated = true;
            if (lower.indexOf(needle, first + 320) < last - 80) truncated = true;
          }
        }
      } catch {
        signal.throwIfAborted();
        truncated = true;
      }
    }
  }
  await visit(root, '', 0);
  if (hits.length + later.length > 20) truncated = true;
  return { hits: hits.concat(later.slice(0, 20 - hits.length)), truncated };
}

async function replace(dir, filename, text, expected, signal) {
  if (typeof text !== 'string' || !text.isWellFormed() || !text.trim() || text.includes('\0')
    || Buffer.byteLength(text) > pageBytes || (expected !== null && !/^[0-9a-f]{64}$/.test(expected))) {
    throw Error('Invalid note replacement');
  }
  const temp = child(dir, '.' + randomUUID());
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(text, { signal });
      await file.sync();
    } finally { await file.close(); }
    if (expected === null) {
      signal.throwIfAborted();
      await link(temp, filename); // Exclusive create without publishing partial content.
      await unlink(temp);
    } else {
      const current = await contents(filename);
      if (current.length > pageBytes || digest(current) !== expected) {
        throw Object.assign(Error('Stale or incomplete note'), { code: 'EEXIST' });
      }
      signal.throwIfAborted();
      await rename(temp, filename);
    }
    await dir.sync();
    const revision = digest(await contents(filename));
    if (revision !== digest(text)) throw Error('Unverified note');
    return revision;
  } finally { await unlink(temp).catch(() => {}); }
}

export async function memoryRequest(workspace, input, signal) {
  const { op, path, query, offset = 0 } = input;
  if (op === 'search') {
    if (typeof query !== 'string' || query.length > 300) throw Error('Invalid search');
  } else if (!['read', 'write'].includes(op) || typeof path !== 'string' || path.length > 240
    || !markdown(path) || path.split('/').length > 8 || !path.split('/').every(valid)) {
    throw Error('Invalid note path');
  }
  const root = workspace + '/memory';
  if (op === 'write') await mkdir(root, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  let dir;
  try {
    // Pin each directory separately. No shell, dotfiles or symlink traversal.
    try { dir = await open(root, directory); }
    catch (error) {
      if (op === 'search' && error.code === 'ENOENT') return { hits: [], truncated: false };
      throw error;
    }
    if (op === 'search') return await search(dir, query, signal);
    const parts = path.split('/');
    const name = parts.pop();
    for (const part of parts) {
      const nested = await open(child(dir, part), directory);
      await dir.close();
      dir = nested;
    }
    const filename = child(dir, name);
    if (op === 'write') {
      const revision = await replace(dir, filename, input.text, input.expectedRevision, signal);
      return { path, revision };
    }
    const data = await contents(filename);
    if (!Number.isInteger(offset) || offset < 0 || offset > data.length) throw Error('Invalid page');
    let end = Math.min(offset + pageBytes, data.length);
    while (end < data.length && (data[end] & 0xc0) === 0x80) end--;
    return { path, text: decode(data.subarray(offset, end)), revision: digest(data),
      ...(end < data.length && { nextOffset: end }) };
  } finally { await dir?.close(); }
}
