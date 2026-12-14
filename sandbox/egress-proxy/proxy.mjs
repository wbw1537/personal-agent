import { lookup as resolveDns } from 'node:dns/promises';
import { createServer, request, STATUS_CODES } from 'node:http';
import { BlockList, createConnection, isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const fakeIpV4 = new BlockList();
fakeIpV4.addSubnet('198.18.0.0', 15, 'ipv4');

const blockedV4 = new BlockList();
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedV4.addSubnet(network, bits, 'ipv4');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new BlockList();
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedV6.addSubnet(network, bits, 'ipv6');
}

export function isBlockedIp(ip, { allowFakeIp = false } = {}) {
  if (typeof ip !== 'string' || ip.includes('%')) return true;
  const family = isIP(ip);
  if (family === 4) {
    if (allowFakeIp && fakeIpV4.check(ip, 'ipv4')) return false;
    return blockedV4.check(ip, 'ipv4');
  }
  if (family !== 6) return true;
  // WHATWG URL canonicalizes mapped addresses, including dotted and expanded spellings.
  const canonical = new URL('http://[' + ip + ']/').hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/.exec(canonical);
  if (mapped) {
    const [high, low] = mapped.slice(1).map(part => Number.parseInt(part, 16));
    return isBlockedIp([high >>> 8, high & 255, low >>> 8, low & 255].join('.'), { allowFakeIp });
  }
  return !globalV6.check(canonical, 'ipv6') || blockedV6.check(canonical, 'ipv6');
}

export function isBlockedHostname(host) {
  const name = host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (isIP(name)) return isBlockedIp(name);
  const labels = name.split('.');
  return name.length > 253 || labels.length < 2 || name === 'home.arpa'
    || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(name)
    || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

class ProxyError extends Error {
  constructor(status) {
    super(STATUS_CODES[status]);
    this.status = status;
  }
}

function destination(target, tunnel) {
  const authority = tunnel ? target : /^http:\/\/([^/?#\\]+)(?:[/?]|$)/i.exec(target)?.[1];
  if (!authority || !/^(?:\[[0-9a-f:.]+\]|[a-z0-9.\-\u0080-\u{10ffff}]+)(?::[0-9]{1,5})?$/iu.test(authority)
    || (tunnel && !/:\d+$/.test(authority)) || target.includes('#') || target.includes('\\')) {
    throw new ProxyError(400);
  }
  let url;
  try { url = new URL(tunnel ? 'http://' + target : target); }
  catch { throw new ProxyError(400); }
  return { hostname: url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, ''),
    host: url.host, port: Number(url.port || 80), path: url.pathname + url.search };
}

function forwardHeaders(headers) {
  const remove = new Set(['connection', 'proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding',
    'upgrade', 'proxy-authorization', 'proxy-authenticate',
    ...(headers.connection ?? '').split(',').map(name => name.trim().toLowerCase())]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !remove.has(name)));
}

function dnsDeadline(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new ProxyError(504)), timeoutMs); });
  timer.unref();
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createEgressProxy({
  lookup = resolveDns, allowedPorts = [80, 443], connect = createConnection, timeoutMs = 60_000, allowFakeIp = false,
} = {}) {
  const dnsTimeoutMs = Math.min(timeoutMs, 15_000);
  const ports = new Set(allowedPorts);
  async function resolveTarget(target) {
    if (!ports.has(target.port) || isBlockedHostname(target.hostname)) throw new ProxyError(403);
    const literalFamily = isIP(target.hostname);
    const addresses = literalFamily ? [{ address: target.hostname, family: literalFamily }]
      : await dnsDeadline(lookup(target.hostname, { all: true }), dnsTimeoutMs);
    if (!addresses.length) throw new ProxyError(502);
    // Only DNS-resolved public hostnames may use router fake-IP (198.18.0.0/15); numeric literals remain blocked.
    const ipPolicy = { allowFakeIp: allowFakeIp && !literalFamily };
    if (addresses.some(({ address, family }) => isIP(address) !== family || isBlockedIp(address, ipPolicy))) {
      throw new ProxyError(403);
    }
    const [{ address, family }] = addresses;
    // Only the validated numeric address reaches either dial path.
    return { host: address, family, port: target.port };
  }

  function fail(res, status) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { Connection: 'close', 'Content-Type': 'text/plain' }).end(STATUS_CODES[status]);
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ready"}');
    }
    try {
      const target = destination(req.url ?? '', false);
      const address = await resolveTarget(target);
      if (res.destroyed) return;
      const upstream = request({
        hostname: address.host, family: address.family, port: address.port, path: target.path,
        method: req.method, headers: { ...forwardHeaders(req.headers), host: target.host },
        createConnection: () => connect(address),
      }, incoming => {
        incoming.on('error', () => res.destroy());
        res.writeHead(incoming.statusCode ?? 502, forwardHeaders(incoming.headers));
        incoming.pipe(res);
      });
      upstream.setTimeout(timeoutMs, () => {
        fail(res, 504);
        upstream.destroy();
      });
      // A connect can stall before the request socket's inactivity timeout starts.
      const deadline = setTimeout(() => {
        fail(res, 504);
        upstream.destroy();
      }, timeoutMs);
      upstream.on('response', () => clearTimeout(deadline));
      upstream.on('error', () => fail(res, 502));
      upstream.on('upgrade', (_incoming, socket) => {
        socket.destroy();
        fail(res, 502);
      });
      req.on('error', () => upstream.destroy());
      res.once('close', () => {
        clearTimeout(deadline);
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    } catch (error) {
      fail(res, error instanceof ProxyError ? error.status : 502);
    }
  });
  server.setTimeout(timeoutMs + Math.min(timeoutMs, 5_000), socket => socket.destroy());
  server.maxConnections = 128;

  server.on('connect', async (req, downstream, head) => {
    downstream.pause();
    let upstream;
    function close() {
      upstream?.destroy();
      downstream.destroy();
    }
    downstream.setTimeout(timeoutMs, close);
    downstream.on('error', close);
    downstream.once('close', () => upstream?.destroy());
    function reject(status) {
      downstream.end('HTTP/1.1 ' + status + ' ' + STATUS_CODES[status] + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    try {
      const address = await resolveTarget(destination(req.url ?? '', true));
      if (downstream.destroyed) return;
      upstream = connect(address);
      let ready = false;
      upstream.setTimeout(timeoutMs, close);
      upstream.on('error', () => ready ? close() : reject(502));
      upstream.once('connect', () => {
        ready = true;
        downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(downstream);
        downstream.pipe(upstream);
      });
      upstream.once('close', () => { if (ready) downstream.end(); });
    } catch (error) {
      if (!downstream.destroyed) reject(error instanceof ProxyError ? error.status : 502);
    }
  });
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const host = process.env.EGRESS_PROXY_HOST || '0.0.0.0';
  const port = Number(process.env.EGRESS_PROXY_PORT || 3128);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid EGRESS_PROXY_PORT');
  const allowFakeIp = ['1', 'true', 'yes'].includes((process.env.EGRESS_PROXY_ALLOW_FAKE_IP || '').toLowerCase());
  const rawTimeout = process.env.EGRESS_PROXY_TIMEOUT_MS;
  const timeoutMs = rawTimeout === undefined || rawTimeout === '' ? 60_000 : Number(rawTimeout);
  if (rawTimeout !== undefined && rawTimeout !== ''
    && (!/^\d+$/.test(rawTimeout) || !Number.isInteger(timeoutMs) || timeoutMs < 5_000 || timeoutMs > 300_000)) {
    throw new Error('Invalid EGRESS_PROXY_TIMEOUT_MS, expected integer milliseconds from 5000 to 300000');
  }
  const server = createEgressProxy({ allowFakeIp, timeoutMs });
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeIdleConnections?.();
    // Upgraded CONNECT sockets must be closed explicitly.
    for (const socket of sockets) socket.destroy();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.listen(port, host);
}
