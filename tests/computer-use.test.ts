import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { browserCommand, relayRequest } from '../src/browser.js';
import { createBrowserRelay } from '../src/browser-relay.js';
import { computerBackend, computerCommand } from '../src/computer-use.js';
import { attachScreen, computerTool, type ComputerTurn } from '../src/computer-tool.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=';
const token = 'fixture-desktop-access-only';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function setup(t: TestContext) {
  const commands: any[] = [];
  const dir = await mkdtemp(join(tmpdir(), 'computer-fixture-'));
  const socket = join(dir, 'browser.sock');
  const entered = Promise.withResolvers<void>();
  let block = false;
  const backend = createServer(async (req, res) => {
    assert.equal(req.url, '/computer-use');
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    let body = '';
    for await (const part of req) body += part;
    const command = JSON.parse(body);
    commands.push(command);
    if (block) return entered.resolve();
    if (command.action === 'type') return res.writeHead(500).end(token);
    res.end(JSON.stringify(command.action === 'screenshot' ? { data: png } : { result: 'ok' }));
  });
  const desktop = createServer((_req, res) => res.end('[]'));
  desktop.on('upgrade', (_req, peer) => {
    peer.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
      + 'Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n');
    peer.pipe(peer);
  });
  const port = await listen(desktop);
  const { api, cdp } = createBrowserRelay(port, 'test:pass', port, { port: await listen(backend), token });
  api.listen(socket);
  await once(api, 'listening');
  const cdpPort = await listen(cdp);
  t.after(async () => {
    for (const server of [api, cdp, backend, desktop]) { server.closeAllConnections(); server.close(); }
    await rm(dir, { recursive: true, force: true });
  });
  const send = (input: object) => relayRequest(socket, '/computer-use', input);
  const connect = async (human: boolean) => {
    const req = request({ ...(human ? { socketPath: socket, path: '/browser/api/websockets' }
      : { host: '127.0.0.1', port: cdpPort, path: '/devtools/page/test' }),
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13' } });
    req.end();
    const [, stream] = await once(req, 'upgrade');
    t.after(() => stream.destroy());
    return stream;
  };
  return { send, socket, commands, connect, entered: entered.promise, block() { block = true; } };
}

test('loopback backend is opt-in and Console previews cannot submit computer actions', () => {
  assert.equal(computerBackend({}), undefined);
  const env = { SELKIES_COMPUTER_USE_BIND: '5000', SELKIES_COMPUTER_USE_TOKEN: token };
  assert.deepEqual(computerBackend(env), { port: 5000, token });
  assert.throws(() => computerBackend({ ...env, SELKIES_COMPUTER_USE_BIND: '0.0.0.0:5000' }));
  assert.throws(() => computerBackend({ ...env, SELKIES_COMPUTER_USE_TOKEN: '' }));
  assert.equal(browserCommand.safeParse({ action: 'screenshot' }).success, false);
  for (const args of [{ action: 'shell' }, { action: 'screenshot', url: 'https://example.org' },
    { action: 'left_click', coordinate: [0, 1] }, { action: 'type', text: 'a\nb', frame: crypto.randomUUID() }]) {
    assert.equal(computerCommand.safeParse(args).success, false);
  }
});

test('one observation authorizes one bounded input, never forwards frame IDs or upstream errors', async t => {
  const { send, commands } = await setup(t);
  const shot = await send({ action: 'screenshot' });
  assert.equal(shot.status, 200);
  const click = { action: 'left_click', coordinate: [0, 1] };
  const frame = (shot.data as any).frame;
  assert.equal((await send({ ...click, frame, coordinate: [0, 2] })).status, 400);
  assert.equal((await send({ ...click, frame })).status, 200);
  assert.equal((await send({ ...click, frame })).status, 412);
  assert.deepEqual(commands, [{ action: 'screenshot' }, click]);
  const next = await send({ action: 'screenshot' });
  const type = { action: 'type', text: 'example', frame: (next.data as any).frame };
  assert.deepEqual(await send(type), { status: 502, data: {} });
  assert.equal((await send(type)).status, 412);
  assert.equal(commands.length, 4);
});

test('CDP invalidates the last observation and takeover cancels a pending screenshot', { timeout: 5000 }, async t => {
  const { send, connect, block, entered } = await setup(t);
  const shot = await send({ action: 'screenshot' });
  const client = await connect(false);
  assert.equal((await send({ action: 'screenshot' })).status, 409);
  client.destroy();
  const click = { action: 'left_click', coordinate: [0, 0], frame: (shot.data as any).frame };
  for (let i = 0; i < 20 && (await send(click)).status === 409; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal((await send(click)).status, 412);
  block();
  const pending = send({ action: 'screenshot' });
  await entered;
  assert.equal((await send({ action: 'screenshot' })).status, 409);
  await connect(true);
  assert.deepEqual(await pending, { status: 423, data: {} });
  assert.equal((await send({ action: 'screenshot' })).status, 423);
});

test('Pi passes the latest screenshot only to inference and refuses input across turns', async t => {
  const { socket, commands } = await setup(t);
  let current: ComputerTurn | undefined;
  const tool = computerTool(socket, () => current);
  assert.match(tool.description, /Prefer Playwright.*mainland China.*computer_use/);
  const execute = (args: any) => tool.execute('fixture', args, undefined, undefined, {} as any);
  assert.ok((await execute({ action: 'screenshot' })).isError);
  current = { signal: AbortSignal.timeout(5000) };
  const receipt = await execute({ action: 'screenshot' });
  assert.equal(receipt.isError, false);
  assert.doesNotMatch(JSON.stringify(receipt), /iVBOR|fixture-desktop/);
  const msg = { role: 'toolResult', ...receipt, toolCallId: 'fixture', toolName: 'computer_use', timestamp: 1 } as const;
  const messages = [msg] as any[];
  attachScreen(messages, current);
  assert.equal(messages[0].content[1].data, png);
  assert.equal(msg.content.length, 1);
  assert.equal(attachScreen([msg, { role: 'user', content: 'next', timestamp: 2 }], current), undefined);
  const click = { action: 'double_click', coordinate: [1, 1] };
  assert.equal((await execute(click)).isError, false);
  assert.ok((await execute(click)).isError);
  await execute({ action: 'screenshot' });
  current = { signal: AbortSignal.timeout(5000) };
  assert.ok((await execute(click)).isError);
  assert.deepEqual(commands, [{ action: 'screenshot' }, click, { action: 'screenshot' }]);
});
