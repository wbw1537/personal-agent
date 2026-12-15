import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';

const [action = 'login', option] = process.argv.slice(2);
const consoleOrigin = 'https://debian-notification.lan:4443';
const remote = (action, args = {}) => JSON.parse(execFileSync('ssh', [
  '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
  'wbw1537@debian-notification.lan', 'sudo', '-n', 'docker', 'exec', '-i',
  'homeview-agent-personal-agent-1', 'node', 'dist/chatgpt-admin.js',
], { input: JSON.stringify({ action, ...args }), timeout: 90000, stdio: ['pipe', 'pipe', 'ignore'] }));

function pairingPage(proof) {
  if (!/^[\w-]{43}$/.test(proof)) throw Error();
  return `<!doctype html><meta charset="utf-8"><title>Personal Agent</title>
    <main lang="zh"><h1>连接 Personal Agent</h1>
    <p>仅在自己的浏览器上继续。使用 ChatGPT 模型（包括指定该模型的子任务和自动化）时，对话上下文会发送到 OpenAI 并使用你的订阅额度。</p>
    <button>绑定此浏览器并打开控制台</button><p id="status"></p></main>
    <script>
      history.replaceState(null, '', '/');
      const button = document.querySelector('button');
      const statusText = document.querySelector('#status');
      button.onclick = () => {
        const origin = '${consoleOrigin}';
        const target = window.open(origin, '_blank');
        if (!target) { statusText.textContent = '请允许打开控制台窗口。'; return; }
        button.disabled = true;
        const send = setInterval(() => target.postMessage({ type: 'pa-pair', proof: '${proof}' }, origin), 500);
        const stop = () => { clearInterval(send); window.removeEventListener('message', done); };
        function done(e) {
          if (e.source !== target || e.origin !== origin || e.data !== 'pa-paired') return;
          clearTimeout(timeout); stop(); statusText.textContent = '已绑定，可关闭此页面。';
        }
        const timeout = setTimeout(() => { stop(); statusText.textContent = '绑定超时，请重新运行 pair。'; }, 90000);
        window.addEventListener('message', done);
      };
    </script>`;
}

async function main() {
  if (['status', 'test', 'test-background', 'logout'].includes(action)) {
    const { connected, models, astra, inference, remoteRevoked } = remote(action);
    console.log(JSON.stringify({ connected, models, astra, inference, remoteRevoked }));
    if (remoteRevoked === false || action.startsWith('test') && !inference) process.exitCode = 1;
    return;
  }
  if (!['login', 'pair'].includes(action)) throw Error();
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
        if (action === 'login') {
          const { url } = remote('login', { port: Number(local.port) });
          pending = false;
          return res.writeHead(302, { Location: url }).end();
        }
        pending = false;
        res.end(pairingPage(remote('pair').proof));
      } else if (action === 'login' && !pending && url.pathname === '/auth/callback') {
        res.end(pairingPage(remote('finish', { query: url.search }).proof));
      } else return res.writeHead(404).end();
      console.log('Complete pairing in the browser.');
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
