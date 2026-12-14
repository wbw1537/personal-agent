import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type RequestOptions } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createConnection, type Server, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { test, type TestContext } from 'node:test';
import { createEgressProxy, isBlockedHostname, isBlockedIp } from '../sandbox/egress-proxy/proxy.mjs';

async function listen(t: TestContext, server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); });
  const address = server.address();
  assert(address && typeof address !== 'string');
  return address.port;
}

function throughProxy(port: number, path: string, options: RequestOptions = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ ...options, host: '127.0.0.1', port, path }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', text => { body += text; });
      res.once('end', () => resolve({ status: res.statusCode!, body }));
      res.once('error', reject);
    });
    req.once('error', reject).end();
  });
}

function tunnel(port: number, path: string) {
  return new Promise<[IncomingMessage, Socket, Buffer]>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'CONNECT', path });
    req.once('connect', (res, socket, head) => resolve([res, socket, head]));
    req.once('error', reject).end();
  });
}

test('egress policy blocks private, special-purpose and mapped destinations', () => {
  for (const ip of ['0.0.0.1', '10.2.3.4', '172.16.0.1', '172.31.255.255', '192.168.0.1',
    '127.255.0.3', '169.254.169.254', '100.127.10.0', '192.0.0.8', '198.19.1.0', '239.1.0.30',
    '240.0.0.1', '255.255.255.255', '::', '::1', 'fc00::1', 'fd12::1', 'fe80::1', 'feaa::1',
    'ff02::1', '::ffff:127.0.0.1', '0:0:0:0:0:FFFF:a00:1', '::ffff:6440:2', '::ffff:a9fe:a9fe',
    '64:ff9b::a00:1', '2002:a00:1::1', 'not-an-address']) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ['1.1.1.1', '100.128.0.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
  for (const name of ['localhost', 'sub.LOCALHOST.', 'nuc.lan', 'printer.local', 'private.internal',
    'ha.home.arpa', 'home.arpa', 'agent-sandbox', '127.0.0.1', '[::1]']) {
    assert.equal(isBlockedHostname(name), true, name);
  }
  assert.equal(isBlockedHostname('example.com.'), false);
});

test('proxy rejects forbidden ports, aliases and mixed DNS before any upstream dial', async t => {
  const lookups: string[] = [];
  const proxy = createEgressProxy({
    lookup: async (name, options) => {
      assert.deepEqual(options, { all: true });
      lookups.push(name);
      return [{ address: '1.1.1.1', family: 4 }, { address: 'fd00::1', family: 6 }];
    },
    connect: () => assert.fail('Rejected targets must never be dialed'),
  });
  const port = await listen(t, proxy);
  assert.deepEqual(await throughProxy(port, '/healthz'), { status: 200, body: '{"status":"ready"}' });
  for (const target of ['http://127.1/healthz', 'http://0x7f000001/', 'http://[::ffff:192.168.0.1]/',
    'http://dev.lan/', 'http://printer.local/', 'http://single/', 'http://public.example:8080/',
    'http://mixed.example/healthz']) {
    assert.equal((await throughProxy(port, target)).status, 403, target);
  }
  for (const target of ['public.example:4183', '100.64.1.1:443', '[::ffff:7f00:1]:443', 'mixed.example:443']) {
    const [response, socket] = await tunnel(port, target);
    socket.destroy();
    assert.equal(response.statusCode, 403, target);
  }
  assert.deepEqual(lookups, ['mixed.example', 'mixed.example']);
});

test('proxy pins public HTTP and HTTPS CONNECT to the validated address', async t => {
  const plain = createServer((req, res) => {
    assert.equal(req.headers.host, 'public.example');
    assert.equal(req.headers['proxy-authorization'], undefined);
    assert.equal(req.headers['x-hop'], undefined);
    res.end('HTTP ' + req.url);
  });
  // TLS 1.2 PSK gives the local HTTPS fixture a handshake without a certificate or external tool.
  const psk = Buffer.alloc(32, 1);
  const tlsOptions = { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'PSK-AES128-GCM-SHA256' } as const;
  const tls = createHttpsServer({ ...tlsOptions, pskCallback: (_, identity) => identity === 'fixture' ? psk : null },
    (_req, res) => res.end('HTTPS fixture'));
  const httpPort = await listen(t, plain);
  const httpsPort = await listen(t, tls);
  const dialed: unknown[] = [];
  const proxy = createEgressProxy({
    lookup: async name => {
      assert.equal(name, 'public.example');
      return [{ address: '1.1.1.1', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
    },
    connect: address => {
      dialed.push(address);
      return createConnection({ host: '127.0.0.1', port: address.port === 443 ? httpsPort : httpPort });
    },
  });
  const port = await listen(t, proxy);
  assert.deepEqual(await throughProxy(port, 'http://public.example/a?q=1', { headers: {
    Host: 'proxy.example', 'Proxy-Authorization': 'Bearer proxy-only', Connection: 'X-Hop', 'X-Hop': 'remove',
  } }), { status: 200, body: 'HTTP /a?q=1' });
  const [response, socket, head] = await tunnel(port, 'public.example:443');
  t.after(() => socket.destroy());
  assert.equal(response.statusCode, 200);
  assert.equal(head.length, 0);
  const secure = connectTls({ ...tlsOptions, socket, servername: 'public.example', checkServerIdentity: () => undefined,
    pskCallback: () => ({ identity: 'fixture', psk }) });
  await once(secure, 'secureConnect');
  secure.write('GET / HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n');
  const chunks = [];
  for await (const chunk of secure) chunks.push(chunk);
  assert.match(Buffer.concat(chunks).toString(), /HTTP\/1\.1 200 OK[\s\S]+HTTPS fixture/);
  assert.deepEqual(dialed, [{ host: '1.1.1.1', family: 4, port: 80 }, { host: '1.1.1.1', family: 4, port: 443 }]);
});

test('optional router fake-IP mode permits resolved public hostnames in 198.18.0.0/15 while blocking literals and RFC1918', async t => {
  const plain = createServer((req, res) => res.end('FAKEIP ' + req.headers.host));
  const httpPort = await listen(t, plain);
  const proxy = createEgressProxy({
    allowFakeIp: true,
    lookup: async name => name === 'overseas.example'
      ? [{ address: '198.18.5.122', family: 4 }]
      : [{ address: '192.168.1.100', family: 4 }],
    connect: () => createConnection({ host: '127.0.0.1', port: httpPort }),
  });
  const port = await listen(t, proxy);
  assert.deepEqual(await throughProxy(port, 'http://overseas.example/'), { status: 200, body: 'FAKEIP overseas.example' });
  assert.equal((await throughProxy(port, 'http://198.18.5.122/')).status, 403);
  assert.equal((await throughProxy(port, 'http://lan-alias.example/')).status, 403);
  assert.equal((await throughProxy(port, 'http://ha.lan/')).status, 403);
});

test('proxy enforces configurable upstream timeout and returns 504 on stalled upstream', async t => {
  const slow = createServer((_req, _res) => { /* intentionally hang */ });
  const slowPort = await listen(t, slow);
  const proxy = createEgressProxy({
    timeoutMs: 150,
    lookup: async () => [{ address: '1.1.1.1', family: 4 }],
    connect: () => createConnection({ host: '127.0.0.1', port: slowPort }),
  });
  const port = await listen(t, proxy);
  const result = await throughProxy(port, 'http://slow.example/hang');
  assert.equal(result.status, 504);
});
