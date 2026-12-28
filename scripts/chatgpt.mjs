import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';

const [action = 'login', option] = process.argv.slice(2);
const container = process.env.PERSONAL_AGENT_CONTAINER ?? 'homeview-agent-personal-agent-1';
if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) throw Error('Invalid container name');
const target = process.env.PERSONAL_AGENT_LOCAL === '1' ? ['docker'] : [
  'ssh', '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
  'wbw1537@debian-notification.lan', 'sudo', '-n', 'docker',
];
const remote = (action, args = {}) => JSON.parse(execFileSync(target[0], [
  ...target.slice(1), 'exec', '-i', container, 'node', 'dist/chatgpt-admin.js',
], { input: JSON.stringify({ action, ...args }), timeout: 90000, stdio: ['pipe', 'pipe', 'ignore'] }));

async function main() {
  if (['status', 'test', 'test-background', 'logout'].includes(action)) {
    const { connected, models, astra, inference, remoteRevoked } = remote(action);
    console.log(JSON.stringify({ connected, models, astra, inference, remoteRevoked }));
    if (remoteRevoked === false || action.startsWith('test') && !inference) process.exitCode = 1;
    return;
  }
  if (action !== 'login') throw Error();
  let pending = true;
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const url = URL.parse(req.url, local);
    if (!url || req.headers.host !== local.host || url.origin !== local.origin || req.method !== 'GET'
      || req.headers.origin || req.headers['sec-fetch-dest'] && req.headers['sec-fetch-dest'] !== 'document') {
      return res.writeHead(403).end();
    }
    try {
      if (url.pathname === '/' && pending) {
        if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'none') return res.writeHead(403).end();
        const auth = remote('login', { port: Number(local.port) });
        pending = false;
        return res.writeHead(302, { Location: auth.url }).end();
      } else if (!pending && url.pathname === '/auth/callback') {
        remote('finish', { query: url.search });
        res.end('<meta charset="utf-8"><script>history.replaceState(null,"","/")</script>ChatGPT 已连接，可以关闭此页面。');
      } else return res.writeHead(404).end();
      console.log('ChatGPT connected.');
    } catch {
      res.writeHead(400).end('Authorization failed. Close this tab and retry from the terminal.');
      process.exitCode = 1;
    }
    clearTimeout(timer);
    server.close();
  });
  const port = option === '--headless' ? 14753 : 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const local = new URL('http://127.0.0.1:' + server.address().port);
  const timer = setTimeout(() => { server.close(); process.exitCode = 1; }, 600000);
  console.log('Open ' + local.origin + ' in your browser within 10 minutes.');
  if (option !== '--headless') spawn('xdg-open', [local.origin], { stdio: 'ignore' }).on('error', () => {});
}
main().catch(() => { console.error('ChatGPT operation failed. Check SSH, service status and connection.'); process.exitCode = 1; });
