import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createBashToolDefinition, defineTool } from '@earendil-works/pi-coding-agent';
import type { BashOperations } from '@earendil-works/pi-coding-agent';
import { credential } from './credentials.js';
import { abortable } from './episodes.js';
import { readBoundedJson } from './remote-json.js';
import type { AttachmentReceipt, FileRef } from './turn-files.js';
import { maxImageBytes, maxImages } from './turn-images.js';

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

export async function sandboxEndpoint(env: NodeJS.ProcessEnv, endpoint: 'exec' | 'memory' | 'attachments') {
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

function workspaceName(name: string) {
  const safe = name.normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '_').replace(/^[.\p{M}-]+/u, '_');
  if (Buffer.byteLength(safe) <= 255) return safe;
  const extension = /\.[a-z0-9]{1,16}$/i.exec(safe)?.[0] ?? '';
  return [...safe.slice(0, safe.length - extension.length)].slice(0, 59).join('') + extension;
}

export type SandboxAttachment = (file: FileRef, bytes: Buffer, signal: AbortSignal) => Promise<AttachmentReceipt>;

export async function sandboxAttachmentsFromEnv(env: NodeJS.ProcessEnv): Promise<SandboxAttachment | undefined> {
  const endpoint = await sandboxEndpoint(env, 'attachments');
  if (!endpoint) return;
  // The daemon excludes shell commands and other writers during publication.
  // Serialize parallel downloads and include queueing in each request deadline.
  let tail = Promise.resolve();
  let pending = 0;
  return async ({ id, name, size }, bytes, signal) => {
    signal.throwIfAborted();
    const ref = { id, name, size };
    if (pending >= maxImages || size !== bytes.length || !size || size > maxImageBytes)
      return { ...ref, sandboxError: 'unavailable' };
    pending++;
    const bound = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const work = tail.then(async (): Promise<AttachmentReceipt> => {
      bound.throwIfAborted();
      const leaf = workspaceName(name);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const body = bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
      const upload = () => fetch(endpoint.url, {
        method: 'POST', redirect: 'error', signal: bound, body,
        headers: { Authorization: 'Bearer ' + endpoint.token, 'Content-Type': 'application/octet-stream',
          'X-Attachment-Id': id, 'X-Attachment-Name': encodeURIComponent(leaf), 'X-Attachment-SHA256': sha256 },
      });
      let response = await upload();
      // Only "busy" is rejected before the daemon starts writing. Give a
      // short running command time to finish without fetching the mail again.
      for (const ms of [150, 350, 750, 1500]) {
        if (response.status !== 429) break;
        await response.body?.cancel();
        await delay(ms, undefined, { signal: bound });
        response = await upload();
      }
      if (!response.ok) {
        await response.body?.cancel();
        return { ...ref, sandboxError: response.status === 409 ? 'conflict' : 'unavailable' };
      }
      const ack = await readBoundedJson(response, 2048) as Record<string, unknown> | null;
      if (ack?.id !== id || ack.name !== leaf || ack.size !== size || ack.sha256 !== sha256)
        throw Error('Invalid attachment receipt');
      return { ...ref, sandboxPath: '/workspace/attachments/' + id + '/' + leaf };
    });
    // A caller can leave immediately while queued. Release its slot only
    // when the queue drains past this item so repeated stops stay bounded.
    const release = () => { pending--; };
    tail = work.then(release, release);
    try { return await abortable(bound, () => work); }
    catch {
      signal.throwIfAborted();
      return { ...ref, sandboxError: 'unavailable' };
    }
  };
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
