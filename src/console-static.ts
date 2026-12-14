import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.ico', 'image/x-icon'],
  ['.json', 'application/json'],
  ['.woff2', 'font/woff2'],
]);

const documentHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
    + "media-src 'self' blob:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function withinRoot(root: string, path: string) {
  const name = relative(root, path);
  return !isAbsolute(name) && name.split(sep).every(part => !part.startsWith('.'));
}

async function canonicalPath(path: string) {
  try { return await realpath(path); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

function isReserved(path: string) {
  return path === '/healthz' || /^\/(?:v1|internal)(?:\/|$)/.test(path);
}

export function consoleStatic(directory = resolve(process.cwd(), 'dist', 'web')) {
  const root = resolve(directory);
  return async (req: IncomingMessage, res: ServerResponse, rawPath: string) => {
    if (req.method !== 'GET' && req.method !== 'HEAD' || !rawPath.startsWith('/')) return false;
    let path: string;
    try { path = decodeURIComponent(rawPath); }
    catch { return false; }
    if (isReserved(path) || path.startsWith('//') || /[\\\p{Cc}]/u.test(path)
      || path.split('/').some(part => part.startsWith('.'))) return false;

    const base = await canonicalPath(root);
    if (!base) return false;
    const requested = resolve(base, '.' + path);
    if (!withinRoot(base, requested)) return false;
    const asset = path.startsWith('/assets/');
    const extension = extname(path);
    const file = await canonicalPath(requested);
    if (file && !withinRoot(base, file)) return false;
    if (file && extension && await send(file, extension, asset, req, res)) return true;
    if (asset || extension || path === '/assets') return false;
    const index = await canonicalPath(resolve(base, 'index.html'));
    return index && withinRoot(base, index) ? send(index, '.html', false, req, res) : false;
  };
}

async function send(path: string, extension: string, asset: boolean, req: IncomingMessage, res: ServerResponse) {
  const mime = mimeTypes.get(extension);
  if (!mime) return false;
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || res.destroyed) return false;
    res.writeHead(200, {
      'Content-Type': mime, 'Content-Length': info.size,
      'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-store',
      ...(extension === '.html' ? documentHeaders : { 'X-Content-Type-Options': 'nosniff' }),
    });
    if (req.method === 'HEAD') res.end();
    else await pipeline(file.createReadStream({ autoClose: false }), res);
    return true;
  } finally { await file.close(); }
}
