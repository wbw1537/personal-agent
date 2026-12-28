// Runs beside Chrome, never in the Agent process. Two separate listeners:
// private filesystem socket for Console operations, gated CDP for Playwright.
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { desktopFile, desktopStream } from './browser-desktop.js';
import { browserCommand, type BrowserCommand } from './browser.js';
import { computerBackend, desktopInput, type ComputerBackend } from './computer-use.js';

type Page = { id: string; type: string; url: string };
const host = '127.0.0.1';
const validId = /^[A-Za-z0-9_-]{1,80}$/;
const privacyCheck = `(() => ({
  width: innerWidth, height: innerHeight,
  sensitive: !!document.querySelector('input[type=password],input[autocomplete=one-time-code],input[autocomplete^=cc-],iframe')
    || /login|sign.?in|auth|verify|payment|checkout|captcha/i.test(location.href)
    || /扫码|验证码|密码登录|two.factor|verification code|scan.{0,8}qr/i.test(document.body?.innerText.slice(0,5000) || '')
}))()`;

type CdpReplies = {
  'Page.getFrameTree': { frameTree: { frame: { id: string } } };
  'Page.createIsolatedWorld': { executionContextId: number };
  'Runtime.evaluate': { result: { value?: { width: number; height: number; sensitive: boolean } } };
  'Page.captureScreenshot': { data: string };
};
type Send = <K extends keyof CdpReplies>(method: K, params?: object) => Promise<CdpReplies[K]>;

async function withPage<T>(port: number, id: string, action: (send: Send) => Promise<T>) {
  const ws = new WebSocket('ws://' + host + ':' + port + '/devtools/page/' + id);
  let next = 0;
  const timer = setTimeout(() => ws.close(), 4000);
  try {
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = ws.onclose = () => reject(new Error('Browser unavailable'));
    });
    return await action((method, params = {}) => new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) return reject(new Error('Disconnected'));
      ws.onerror = ws.onclose = () => reject(new Error('Disconnected'));
      ws.onmessage = event => {
        try {
          const message = JSON.parse(String(event.data));
          if (message.id === next) message.error ? reject(new Error('Command failed')) : resolve(message.result);
        } catch (error) { reject(error); }
      };
      ws.send(JSON.stringify({ method, params, id: ++next }));
    }));
  } finally { clearTimeout(timer); ws.close(); }
}

export function createBrowserRelay(port = 9222, auth?: string, desktopPort = 3000, backend?: ComputerBackend) {
  const computer = backend && desktopInput(backend);
  let pendingCdp = 0;
  const clients = new Set<Duplex>();
  const desktop = auth ? { host: '127.0.0.1' as const, auth, port: desktopPort } : undefined;
  let control: Duplex | undefined;
  let activity = 0;
  let generation = 0;
  const locked = () => !!control;
  const cdp = createServer((req, res) => {
    const path = req.url ?? '';
    if (!/^\/json(?:[/?]|$)/.test(path) || !['GET','PUT'].includes(req.method ?? '')) return res.writeHead(404).end();
    if (locked() && path !== '/json/version') return res.writeHead(423).end();
    if (computer?.busy && path !== '/json/version') return res.writeHead(409).end();
    if (computer && path !== '/json/version') {
      pendingCdp++;
      res.once('close', () => { pendingCdp--; });
      if (!['/json', '/json/list'].includes(path) || req.method !== 'GET') computer.invalidate();
    }
    if (path !== '/json/version') activity = Date.now();
    const upstream = request({ host, port, path, method: req.method }, reply => {
      let data = '';
      reply.setEncoding('utf8');
      reply.on('data', chunk => { data += chunk; if (data.length > 4_000_000) reply.destroy(); });
      reply.on('error', () => res.destroy());
      reply.on('end', () => {
        res.writeHead(reply.statusCode ?? 502, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(data.replaceAll('ws://' + host + ':' + port + '/', 'ws://agent-browser:9223/'));
      });
    });
    upstream.on('error', () => res.writeHead(502).end());
    upstream.setTimeout(4000, () => upstream.destroy());
    upstream.end();
  });
  cdp.on('upgrade', (req, socket, head) => {
    if (locked() || computer?.busy || !/^\/devtools\/(browser|page)\/[\w-]+$/.test(req.url ?? '') || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return socket.destroy();
    }
    // Only headless automation clients inside the sandbox network use this port.
    if (req.headers.origin || !req.headers['sec-websocket-key']) return socket.destroy();
    computer?.invalidate();
    const client = socket;
    clients.add(client);
    activity = Date.now();
    const peer = connect(port, host, () => {
      if (client.destroyed || locked()) return peer.destroy();
      peer.write('GET ' + req.url + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
        '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' +
        req.headers['sec-websocket-key'] + '\r\n\r\n');
      if (head.length) peer.write(head);
      client.on('data', () => { activity = Date.now(); });
      client.pipe(peer).pipe(client);
    });
    client.on('close', () => { clients.delete(client); peer.destroy(); });
    client.on('error', () => peer.destroy());
    peer.on('error', () => client.destroy());
    peer.on('close', () => client.destroy());
  });

  async function preview(command: BrowserCommand) {
    if (locked() || !activity || activity < command.since || Date.now() - activity > 120_000) return {};
    const stamp = generation;
    const res = await fetch('http://' + host + ':' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
    const pages = (await res.json() as Page[]).filter(p => p.type === 'page' && validId.test(p.id)
      && /^https?:\/\//.test(p.url)).slice(0,32).map(p => ({ id: p.id, host: new URL(p.url).hostname }));
    const page = pages[0];
    if (!page || stamp !== generation) return {};
    const result = await withPage(port, page.id, async send => {
      // Isolated world keeps this fixed privacy check independent of site JS.
      const { frameTree } = await send('Page.getFrameTree');
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'console' });
      const metrics = async () => (await send('Runtime.evaluate', {
        expression: privacyCheck, contextId: executionContextId, returnByValue: true,
      })).result.value;
      const info = await metrics();
      if (!info || stamp !== generation) return {};
      if (info.width <= 0 || info.height <= 0 || info.width * info.height > 16_777_216) throw new Error('Invalid viewport');
      if (info.sensitive) return { hidden: true };
      const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 50,
        captureBeyondViewport: false, clip: { x: 0, y: 0, width: info.width, height: info.height,
          scale: Math.min(1, 560 / info.width) } });
      if ((await metrics())?.sensitive !== false) return { hidden: true };
      return { image: data, host: page.host };
    });
    return stamp === generation ? result : {};
  }

  let frames = 0;
  const api = createServer(async (req, res) => {
    if (desktop && (req.method === 'GET' || req.method === 'HEAD')) return desktopFile(req, res, desktop);
    const input = req.url === '/computer-use' && computer;
    if (req.method !== 'POST' || (req.url !== '/' && !input)) return res.writeHead(404).end('{}');
    if (frames >= 3) return res.writeHead(429).end('{}');
    frames++;
    const stamp = generation;
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        if (body.length > 16_384) throw new Error();
      }
      if (input) {
        if (locked() || stamp !== generation) return res.writeHead(423).end('{}');
        if (clients.size || pendingCdp) return res.writeHead(409).end('{}');
        const abort = new AbortController();
        res.once('close', () => abort.abort());
        if (res.destroyed) return;
        const reply = await input.send(JSON.parse(body), abort.signal);
        if (stamp !== generation) return res.writeHead(423).end('{}');
        res.writeHead(reply.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify(reply.data ?? {}));
      } else res.end(JSON.stringify(await preview(browserCommand.parse(JSON.parse(body)))));
    } catch { res.writeHead(503).end('{}'); }
    finally { frames--; }
  });
  api.on('upgrade', (req, socket, head) => {
    if (!desktop || control) return socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
    control = socket;
    computer?.invalidate();
    generation++;
    socket.once('close', () => { control = undefined; generation++; });
    desktopStream(req, socket, head, desktop, () => {
      activity = 0;
      for (const client of clients) client.destroy();
    });
  });
  return { cdp, api };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = '/run/browser/console.sock';
  if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
  const { CUSTOM_USER, PASSWORD } = process.env;
  const { api, cdp } = createBrowserRelay(9222, CUSTOM_USER && PASSWORD ? CUSTOM_USER + ':' + PASSWORD : undefined,
    3000, computerBackend(process.env));
  api.listen(path, () => chmodSync(path, 0o600));
  cdp.listen(9223, '0.0.0.0');
}
