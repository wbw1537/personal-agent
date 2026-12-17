// Runs beside Chrome, never in the Agent process. Two separate listeners:
// private filesystem socket for Console operations, gated CDP for Playwright.
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';
import { chmodSync, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { browserCommand, type BrowserCommand } from './browser.js';

type Page = { id: string; type: string; url: string };
const host = '127.0.0.1';
const validId = /^[A-Za-z0-9_-]{1,80}$/;
const inputKeys = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8 };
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
  'Input.insertText': unknown;
  'Input.dispatchKeyEvent': unknown;
  'Input.dispatchMouseEvent': unknown;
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

export function createBrowserRelay(port = 9222) {
  const clients = new Set<Duplex>();
  let control: { owner: string; until: number } | undefined;
  let activity = 0;
  let generation = 0;
  const locked = () => Boolean(control && control.until > Date.now());
  const cdp = createServer((req, res) => {
    const path = req.url ?? '';
    if (!/^\/json(?:[/?]|$)/.test(path) || !['GET','PUT'].includes(req.method ?? '')) return res.writeHead(404).end();
    if (locked() && path !== '/json/version') return res.writeHead(423).end();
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
    if (locked() || !/^\/devtools\/(browser|page)\/[\w-]+$/.test(req.url ?? '') || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      return socket.destroy();
    }
    // Only headless automation clients inside the sandbox network use this port.
    if (req.headers.origin || !req.headers['sec-websocket-key']) return socket.destroy();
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

  async function perform(owner: string, command: BrowserCommand) {
    if (locked() && control?.owner !== owner) return { busy: true };
    if (command.action === 'take') {
      generation++;
      control = { owner, until: Date.now() + 60_000 };
      for (const client of clients) client.destroy();
      activity = 0;
      return { controlling: true };
    }
    if (command.action === 'release') {
      generation++;
      control = undefined;
      return { controlling: false };
    }
    const stamp = generation;
    const controlling = locked() && control?.owner === owner;
    const preview = command.action === 'preview';
    if (preview && (controlling || !activity || activity < command.since || Date.now() - activity > 120_000)) return {};
    if (controlling && control) control.until = Date.now() + 60_000;
    if (!controlling && !preview && command.action !== 'view') return { busy: true };
    const res = await fetch('http://' + host + ':' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
    const pages = (await res.json() as Page[]).filter(p => p.type === 'page' && validId.test(p.id)
      && /^https?:\/\//.test(p.url)).slice(0,32).map(p => ({ id: p.id, host: new URL(p.url).hostname }));
    const target = 'target' in command && command.target;
    const page = target ? pages.find(p => p.id === target) : pages[0];
    if (!page) return { missing: true, controlling };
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
      if (command.action === 'view' || preview) {
        if (preview && info.sensitive) return { hidden: true };
        const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: preview ? 50 : 72,
          captureBeyondViewport: false, clip: { x: 0, y: 0, width: info.width, height: info.height,
            scale: Math.min(1, (preview ? 560 : 1440) / info.width) } });
        if (preview && (await metrics())?.sensitive !== false) return { hidden: true };
        return preview ? { image: data, host: page.host } : { image: data, target: page.id, pages, controlling };
      }
      if (!locked()) return { busy: true };
      if (command.action === 'text') await send('Input.insertText', { text: command.text });
      else if (command.action === 'key') {
        for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', {
          type, key: command.key, windowsVirtualKeyCode: inputKeys[command.key], code: command.key,
          ...(type === 'keyDown' && command.key === 'Enter' && { text: '\r' }),
        });
      } else {
        const point = { x: command.x * info.width, y: command.y * info.height };
        if (command.action === 'scroll') await send('Input.dispatchMouseEvent', {
          ...point, type: 'mouseWheel', deltaY: command.dy, deltaX: 0 });
        else for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', {
          ...point, type, button: 'left', clickCount: 1 });
      }
      return { controlling };
    });
    return stamp === generation ? result : {};
  }

  let frames = 0;
  const api = createServer(async (req, res) => {
    let frameRequest = false;
    try {
      let body = '';
      req.setEncoding('utf8');
      for await (const part of req) {
        body += part;
        if (body.length > 16_384) throw new Error();
      }
      const { command, owner } = JSON.parse(body);
      if (typeof owner !== 'string' || !owner) throw new Error();
      const parsed = browserCommand.parse(command);
      if (parsed.action === 'view' || parsed.action === 'preview') {
        if (frames >= 3) return res.writeHead(429).end('{}');
        frames++;
        frameRequest = true;
      }
      res.end(JSON.stringify(await perform(owner, parsed)));
    } catch { res.writeHead(503).end('{}'); }
    finally { if (frameRequest) frames--; }
  });
  return { cdp, api };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = '/run/browser/console.sock';
  if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path);
  const { api, cdp } = createBrowserRelay();
  api.listen(path, () => chmodSync(path, 0o600));
  cdp.listen(9223, '0.0.0.0');
}
