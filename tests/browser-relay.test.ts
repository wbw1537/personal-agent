import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { browserRequest } from '../src/browser.js';
import { createBrowserRelay } from '../src/browser-relay.js';

test('human control closes existing automation sockets and blocks new attachments and previews until release', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-browser-'));
  const socket = join(dir, 'console.sock');
  const chrome = createServer((_req,res) => res.end('[]'));
  chrome.on('upgrade', (_req, stream) => {
    stream.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    stream.resume();
  });
  chrome.listen(0,'127.0.0.1');
  await once(chrome,'listening');
  const address = chrome.address();
  assert(address && typeof address !== 'string');
  const { api, cdp } = createBrowserRelay(address.port);
  t.after(async () => {
    for (const server of [api, cdp, chrome]) { server.closeAllConnections(); server.close(); }
    await rm(dir, { recursive:true, force:true });
  });
  api.listen(socket);
  cdp.listen(0, '127.0.0.1');
  await once(cdp,'listening');
  const target = cdp.address();
  assert(target && typeof target !== 'string');
  const url = 'http://127.0.0.1:' + target.port;
  const { request } = await import('node:http');
  const req = request(url + '/devtools/browser/test', { headers: { Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
  req.end();
  const [,client] = await once(req, 'upgrade');
  client.resume();
  const disconnected = once(client, 'close');
  const send = (owner: string, action: 'take' | 'release' | 'view') => browserRequest(socket, owner, { action });
  assert.deepEqual((await send('first', 'take')).data, { controlling:true });
  await disconnected;
  assert.equal((await fetch(url + '/json/list')).status, 423);
  assert.equal((await fetch(url + '/json/version')).status, 200);
  for (const action of ['take','release','view'] as const) assert.deepEqual((await send('second',action)).data, { busy:true });
  assert.deepEqual((await browserRequest(socket,'first',{ action:'preview', since:0 })).data, {});
  assert.deepEqual((await send('first', 'release')).data, { controlling:false });
  assert.equal((await fetch(url + '/json/list')).status, 200);
});
