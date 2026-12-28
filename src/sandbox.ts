import { isIP } from 'node:net';
import { createBashToolDefinition, defineTool } from '@earendil-works/pi-coding-agent';
import type { BashOperations } from '@earendil-works/pi-coding-agent';
import { credential } from './credentials.js';
import { readBoundedJson } from './remote-json.js';

type SandboxResult = { output: string; exitCode: number | null; truncated: boolean; timedOut: boolean };

function internalHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) === 4) {
    const [first, second = 0] = host.split('.').map(Number);
    return first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127);
  }
  if (isIP(host) === 6) return host === '::1' || /^f[cd]/.test(host);
  return /^[a-z0-9-]+$/.test(host) || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host);
}

const defaultSandboxTimeoutSeconds = 30;
const maxSandboxTimeoutSeconds = 180;

export function sandboxBashOperations(url: URL, token: string): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout }) {
      if (!command.length || command.length > 16_384 || command.includes('\0')
        || (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1 || timeout > maxSandboxTimeoutSeconds))) {
        throw new Error(`Sandbox requires a command of 1–16384 characters and an integer timeout of 1–${maxSandboxTimeoutSeconds} seconds.`);
      }
      const effectiveTimeout = timeout ?? defaultSandboxTimeoutSeconds;
      const deadline = AbortSignal.timeout((effectiveTimeout + 5) * 1000);
      let result: Partial<SandboxResult>;
      try {
        const response = await fetch(url, {
          method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ command, cwd, timeoutSeconds: timeout }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('Sandbox request failed');
        }
        // JSON escaping can expand the bounded daemon output by up to six times.
        const payload = await readBoundedJson(response, 400_000) as Partial<SandboxResult> | null;
        if (typeof payload?.output !== 'string' || Buffer.byteLength(payload.output) > 65_536
          || !(payload.exitCode === null || Number.isInteger(payload.exitCode))
          || typeof payload.truncated !== 'boolean' || typeof payload.timedOut !== 'boolean') {
          throw new Error('Invalid sandbox response');
        }
        result = payload;
        onData(Buffer.from(payload.output));
      } catch {
        if (signal?.aborted) throw new Error('aborted');
        if (deadline.aborted) throw new Error('Sandbox request timed out');
        throw new Error('Sandbox unavailable or returned an invalid response');
      }
      if (result.truncated) onData(Buffer.from('\n[Sandbox output truncated]\n'));
      if (result.timedOut) throw new Error(`timeout:${effectiveTimeout}`);
      return { exitCode: result.exitCode ?? null };
    },
  };
}

export async function sandboxEndpoint(env: NodeJS.ProcessEnv, endpoint: 'exec' | 'memory') {
  if (!env.HOMEVIEW_SANDBOX_URL) return;
  const url = new URL(env.HOMEVIEW_SANDBOX_URL);
  if (url.username || url.password || /[?#]/.test(url.href)
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && internalHost(url.hostname)))) {
    throw new Error('Invalid HOMEVIEW_SANDBOX_URL');
  }
  const token = await credential(env, 'HOMEVIEW_SANDBOX_TOKEN', 'homeview-sandbox-token');
  if (!token || !/^[\x20-\x7e]{24,}$/.test(token)) throw new Error('Configure the Sandbox bearer token');
  url.pathname = url.pathname.replace(/\/$/, '') + '/v1/' + endpoint;
  return { url, token };
}

export async function sandboxToolFromEnv(env: NodeJS.ProcessEnv) {
  const endpoint = await sandboxEndpoint(env, 'exec');
  if (!endpoint) return;
  const { url, token } = endpoint;
  const tool = createBashToolDefinition('/workspace', {
    operations: sandboxBashOperations(url, token), exposeSessionEnvironment: false,
    spawnHook: context => ({ ...context, cwd: '/workspace', env: {} }),
  });
  return (permitted: () => AbortSignal | undefined) => defineTool({ ...tool,
    description: `Run Bash inside the isolated sandbox workspace. Commands have a ${defaultSandboxTimeoutSeconds}-second default timeout and a ${maxSandboxTimeoutSeconds}-second maximum.`,
    promptSnippet: 'Run Bash in the isolated sandbox workspace',
    promptGuidelines: [],
    execute: (...args: Parameters<typeof tool.execute>) => {
      const turn = permitted();
      if (!turn || turn.aborted) throw new Error('Sandbox unavailable for this turn');
      args[2] = args[2] ? AbortSignal.any([args[2], turn]) : turn;
      return tool.execute(...args);
    },
  });
}
