import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request, type Server } from 'node:http';
import { test } from 'node:test';
import { browserRequest } from '../src/browser.js';
import { createBrowserRelay } from '../src/browser-relay.js';
import { agentServer } from '../src/http.js';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert(addr && typeof addr !== 'string');
  return addr.port;
}

function upgrade(url: string, headers: Record<string, string> = {}) {
  const req = request(url, { headers: { Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version': '13', ...headers } });
  req.end();
  return req;
}

const switching = 'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
  'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n';

test('native desktop isolates credentials and pauses CDP and previews only while connected', { timeout: 10000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-browser-'));
  const socket = join(dir, 'console.sock');
  const chrome = createServer((_req, res) => res.end('[]'));
  chrome.on('upgrade', (_req, stream) => { stream.write(switching); stream.resume(); stream.on('end', () => stream.end()); });
  const basic = 'Basic ' + Buffer.from('desktop:fixture').toString('base64');
  const desktop = createServer((req, res) => {
    assert.equal(req.headers.authorization, basic);
    assert.equal(req.headers.cookie, undefined);
    if (req.url !== '/') return res.writeHead(401, { 'WWW-Authenticate': 'Basic' }).end();
    res.writeHead(200, { 'Content-Type': 'text/html', ETag: '"fixture"', 'Set-Cookie': 'private=test' }).end('native');
  });
  desktop.on('upgrade', (req, stream) => {
    assert.equal(req.headers.authorization, basic);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.url, '/api/websockets');
    stream.write(switching);
    stream.pipe(stream);
  });
  const { api, cdp } = createBrowserRelay(await listen(chrome), 'desktop:fixture', await listen(desktop));
  const origin = 'http://console.lan';
  const agent = agentServer(async () => ({ version: 1, text: '' }), 'test-browser-token-0123456', undefined, {
    allowedOrigins: origin, consoleAuthMode: 'trusted-lan', browserSocket: socket,
  });
  t.after(async () => {
    for (const server of [api, cdp, chrome, desktop, agent]) { server.closeAllConnections(); server.close(); }
    await rm(dir, { recursive:true, force:true });
  });
  api.listen(socket);
  await once(api, 'listening');
  const base = 'http://127.0.0.1:' + await listen(agent);
  const url = 'http://127.0.0.1:' + await listen(cdp);
  const auth = await fetch(base + '/v1/console/auth');
  const Cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { Cookie, Origin: origin };
  const index = await fetch(base + '/browser/', { headers });
  assert.equal(index.headers.get('set-cookie'), null);
  assert.equal(await index.text(), 'native');
  const probe = await fetch(base + '/browser/', { method: 'HEAD', headers });
  assert.equal(probe.status, 200);
  assert.equal(probe.headers.get('etag'), '"fixture"');
  assert.equal(await probe.text(), '');
  const asset = await fetch(base + '/browser/icon.png', { headers });
  assert.equal(asset.status, 502);
  assert.equal(asset.headers.get('www-authenticate'), null);
  assert.equal((await fetch(base + '/browser/json/version', { headers })).status, 404);
  assert.equal((await fetch(base + '/browser/icon.png')).status, 401);
  const ws = base + '/browser/api/websockets';
  for (const invalid of [{ Cookie }, { Origin: origin }, { Cookie, Origin: 'http://other.lan' }]) {
    const [reply] = await once(upgrade(ws, invalid), 'response');
    assert.equal(reply.statusCode, 403);
    reply.resume();
  }
  const [,client] = await once(upgrade(url + '/devtools/browser/test'), 'upgrade');
  client.resume();
  const disconnected = once(client, 'close');
  const [,stream] = await once(upgrade(ws, headers), 'upgrade');
  t.after(() => stream.destroy());
  await disconnected;
  const echo = once(stream, 'data');
  stream.write('input');
  assert.equal((await echo)[0].toString(), 'input');
  assert.equal((await fetch(url + '/json/list')).status, 423);
  assert.equal((await fetch(url + '/json/version')).status, 200);
  assert.deepEqual((await browserRequest(socket, { action: 'preview', since: 0 })).data, {});
  stream.destroy();
  for (let i = 0; i < 20 && (await fetch(url + '/json/list')).status !== 200; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await fetch(url + '/json/list')).status, 200);
});
