import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// The Agent can only reach the relay socket. Only the relay knows the
// upstream password, and it can only use it on the local Selkies listener.
type Desktop = { socketPath: string } | { host: '127.0.0.1'; port: number; auth: string };

function route(req: IncomingMessage, desktop: Desktop) {
  const url = req.url ?? '';
  if (req.method !== 'GET' && req.method !== 'HEAD' || url.length > 2048 || !url.startsWith('/browser/')) return;
  return 'socketPath' in desktop ? url : url.slice('/browser'.length);
}

export function desktopFile(req: IncomingMessage, res: ServerResponse, desktop: Desktop) {
  const path = route(req, desktop);
  const name = req.url?.split('?')[0]?.slice('/browser/'.length);
  if (!path || name === undefined || !/^(?:(?:assets|codecs|jsdb)\/(?:[\w.-]+\/)*[\w.-]+|index\.html|icon(?:-512)?\.png|favicon\.ico|manifest\.json|selkies(?:-core\.js|\.svg)|api\/(?:status|turn|websockets))?$/.test(name)
      || name.includes('..')) return res.writeHead(404).end();

  const upstream = request({ ...desktop, path, method: req.method, timeout: 10000 }, reply => {
    const code = reply.statusCode ?? 502;
    // Never challenge the end user for the upstream Basic password.
    if (code !== 200) {
      reply.resume();
      res.writeHead(code === 404 || code === 409 ? code : 502).end();
      return;
    }
    res.writeHead(200, {
      // The native client probes its build on reconnect using HEAD.
      ...(reply.headers.etag && { ETag: reply.headers.etag }),
      ...(reply.headers['last-modified'] && { 'Last-Modified': reply.headers['last-modified'] }),
      'Content-Type': reply.headers['content-type'] ?? 'application/octet-stream',
      'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin', 'X-Content-Type-Options': 'nosniff',
    });
    void pipeline(reply, res).catch(() => res.destroy());
  });
  res.on('close', () => upstream.destroy());
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
  upstream.end();
}

export function desktopStream(req: IncomingMessage, client: Duplex, head: Buffer, desktop: Desktop,
  connected?: () => void) {
  const path = route(req, desktop);
  const key = req.headers['sec-websocket-key'];
  if (!path || req.method !== 'GET' || req.url?.split('?')[0] !== '/browser/api/websockets' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    client.destroy();
    return;
  }
  const protocol = req.headers['sec-websocket-protocol'];
  const upstream = request({ ...desktop, path, headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13',
    ...(protocol && { 'Sec-WebSocket-Protocol': protocol }),
  } });
  const timeout = setTimeout(() => upstream.destroy(), 10000);
  const stop = () => { clearTimeout(timeout); upstream.destroy(); client.destroy(); };
  client.on('error', stop);
  client.on('close', stop);
  upstream.on('error', stop);
  upstream.on('response', stop);
  upstream.on('upgrade', (reply, peer, initial) => {
    clearTimeout(timeout);
    const accept = reply.headers['sec-websocket-accept'];
    if (client.destroyed || reply.statusCode !== 101 || !accept) { peer.destroy(); stop(); return; }
    peer.on('error', stop);
    peer.on('close', stop);
    client.on('close', () => peer.destroy());
    connected?.();
    const selected = reply.headers['sec-websocket-protocol'];
    client.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n' + (selected ? 'Sec-WebSocket-Protocol: ' + selected + '\r\n' : '') + '\r\n');
    if (initial.length) client.write(initial);
    if (head.length) peer.write(head);
    client.pipe(peer).pipe(client);
  });
  upstream.end();
}
