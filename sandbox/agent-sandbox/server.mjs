import { spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { memoryRequest } from './memory.mjs';
import { importAttachment } from './attachments.mjs';

const maxBodyBytes = 128 * 1024;
const maxOutputBytes = 64 * 1024;
const digest = value => createHash('sha256').update(value).digest();

function send(res, status, data) {
  if (!res.destroyed) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }
}

async function readInput(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function execInput({ command, cwd, timeoutSeconds = 30 }) {
  if (typeof command !== 'string' || !command.length || command.length > 16_384 || command.includes('\0')
    || (cwd !== undefined && (typeof cwd !== 'string' || !cwd.length || cwd.length > 4096 || cwd.includes('\0')))
    || !Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 180) {
    throw new Error('Invalid exec request');
  }
  return { command, cwd, timeoutSeconds };
}

async function workspaceCwd(workspace, cwd) {
  const directory = await open(resolve(workspace, cwd ?? '.'), constants.O_RDONLY | constants.O_DIRECTORY);
  // Pin the verified directory so a concurrent command cannot replace it with a symlink before spawn.
  const path = '/proc/' + process.pid + '/fd/' + directory.fd;
  try {
    const within = relative(workspace, await realpath(path));
    if (isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) {
      throw new Error('Invalid working directory');
    }
    return { path, directory };
  } catch (error) {
    await directory.close();
    throw error;
  }
}

function execute({ command, cwd, timeoutSeconds, env, signal }) {
  const started = performance.now();
  return new Promise((resolveExec, reject) => {
    const child = spawn('/bin/bash', ['-lc', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    let truncated = false;
    let size = 0;
    const chunks = [];
    function killGroup() {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
    }
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutSeconds * 1000);
    signal.addEventListener('abort', killGroup, { once: true });
    if (signal.aborted) killGroup();
    function collect(chunk) {
      const length = Math.min(maxOutputBytes - size, chunk.length);
      if (length) {
        chunks.push(chunk.subarray(0, length));
        size += length;
      }
      truncated ||= length < chunk.length;
    }
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', (exitCode, termSignal) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', killGroup);
      killGroup(); // Reap the rest of the group even if a command backgrounded a job and closed its pipes.
      const output = Buffer.from(Buffer.concat(chunks).toString('utf8'));
      resolveExec({ exitCode: exitCode ?? (termSignal === 'SIGKILL' ? 137 : null),
        output: new TextDecoder('utf-8', { ignoreBOM: true }).decode(output.subarray(0, maxOutputBytes), { stream: true }),
        truncated: truncated || output.length > maxOutputBytes,
        timedOut, durationMs: Math.round(performance.now() - started) });
    });
  });
}

export async function createSandboxServer({
  workspace = '/workspace', token, concurrency = 4, env = process.env,
} = {}) {
  if (typeof token !== 'string' || !/^[\x20-\x7e]{24,}$/.test(token)) throw new Error('Configure the Sandbox exec token');
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error('Invalid Sandbox concurrency');
  workspace = await realpath(workspace);
  if (!(await stat(workspace)).isDirectory()) throw new Error('Sandbox workspace must be a directory');
  const expected = digest('Bearer ' + token);
  // Only these fields reach commands. The command environment never inherits daemon credentials.
  const childEnv = { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: workspace, TMPDIR: '/tmp' };
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']) {
    if (env[name]) childEnv[name] = childEnv[name.toLowerCase()] = env[name];
  }
  let running = 0;
  let writingWorkspace = false;

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { status: 'ready' });
    const notes = req.url === '/v1/memory';
    const attachment = req.url === '/v1/attachments';
    if (req.method !== 'POST' || (!notes && !attachment && req.url !== '/v1/exec')) return send(res, 404, { error: 'Not found' });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return send(res, 401, { error: 'Unauthorized' });
    }
    if (writingWorkspace || running >= concurrency || (attachment && running)) return send(res, 429, { error: 'Sandbox busy' });

    running++;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    let cwd;
    let writing = false;
    try {
      if (attachment) {
        writing = writingWorkspace = true;
        try {
          return send(res, 200, await importAttachment(workspace, req, controller.signal));
        } catch (error) {
          res.setHeader('Connection', 'close');
          return send(res, error.code === 'EEXIST' ? 409 : 400, { error: 'Attachment import failed' });
        }
      }
      let input;
      try {
        input = await readInput(req);
        if (!notes) {
          input = execInput(input);
          cwd = await workspaceCwd(workspace, input.cwd);
        }
      } catch {
        res.setHeader('Connection', 'close');
        return send(res, 400, { error: 'Invalid request or working directory' });
      }
      if (controller.signal.aborted) return;
      if (notes) {
        // Do not race shell commands or another writer between revision check and rename.
        if (input?.op === 'write') {
          if (running > 1) return send(res, 429, { error: 'Sandbox busy' });
          writing = writingWorkspace = true;
        }
        try {
          return send(res, 200, await memoryRequest(workspace, input, controller.signal));
        } catch (error) {
          if (input?.op === 'read' && error.code === 'ENOENT') return send(res, 404, { error: 'ENOENT' });
          return send(res, error.code === 'EEXIST' ? 409 : 400, { error: 'Note request failed' });
        }
      }
      const result = await execute({ ...input, cwd: cwd.path, env: childEnv, signal: controller.signal });
      send(res, 200, result);
    } catch {
      send(res, 500, { error: 'Sandbox execution failed' });
    } finally {
      if (writing) writingWorkspace = false;
      running--;
      await cwd?.directory.close().catch(() => {});
    }
  });
  server.maxConnections = 32;
  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const token = process.env.SANDBOX_EXEC_TOKEN
    || (await readFile('/run/sandbox-secrets/sandbox-exec-token', 'utf8')).trim();
  const server = await createSandboxServer({ token, workspace: process.env.SANDBOX_WORKSPACE });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeIdleConnections?.();
    // Closing active responses aborts their exec requests and kills the process groups.
    server.closeAllConnections();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  server.listen(4183, '0.0.0.0');
}
