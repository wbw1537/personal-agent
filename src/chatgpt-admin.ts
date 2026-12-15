import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { Runner } from './contract.js';

type Subscription = NonNullable<Runner['subscription']>;
// Linux abstract sockets disappear on process exit, including SIGKILL.
// The container has a private network namespace.
const socketPath = () => '\0personal-agent-' + createHash('sha256')
  .update(process.env.HOMEVIEW_CHATGPT_DIR!).digest('hex');

async function execute(plan: Subscription, command: { action: string; port: number; query: string }) {
  const account = plan.account;
  switch (command.action) {
    case 'login': return { url: account.start(command.port) };
    case 'finish': return { proof: await account.finish(command.query) };
    case 'pair': return { proof: account.pair() };
    case 'logout': return { remoteRevoked: await account.logout() };
    case 'status':
    case 'test-background':
    case 'test': {
      if (!account.connected) return { connected: false };
      const { models: catalog } = await plan.catalog(true);
      const models = catalog.filter(item => item.provider === 'chatgpt');
      const astra = models.some(model => model.id === 'chatgpt/gpt-6.3-astra');
      return { connected: true, models: models.length, astra,
        ...(command.action !== 'status' && astra && { inference: await plan.probe(command.action === 'test-background') }) };
    }
    default: throw Error('Unknown action');
  }
}

// Only the service container and its docker exec client share this namespace.
// No login, logout, pairing issuance or probe endpoint is exposed over LAN HTTP.
export async function listenAdmin(plan: Subscription) {
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/') throw Error();
      let raw = '';
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 16384) throw Error();
      }
      res.end(JSON.stringify(await execute(plan, JSON.parse(raw))));
    } catch { res.writeHead(400).end('{}'); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath(), resolve);
  });
  return server;
}

// SSH helper protocol. Keep stdout connected to the local helper's private pipe.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (process.stdout.isTTY || process.stdin.isTTY) throw Error();
    const call = request({ socketPath: socketPath(), method: 'POST', path: '/' }, res => {
      if (res.statusCode !== 200) process.exitCode = 1;
      else res.pipe(process.stdout);
    });
    call.on('error', () => { process.exitCode = 1; });
    process.stdin.pipe(call);
  } catch { process.exitCode = 1; }
}
