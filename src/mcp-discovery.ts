import { AsyncLocalStorage } from 'node:async_hooks';
import {
  McpClient, McpError, McpHttpError, McpTimeoutError, StreamableHttpTransport,
  type JsonRpcMessage, type McpTransportSendOptions, type StreamableHttpTransportOptions,
} from '@earendil-works/pi-mcp';

export class DiscoveryFailure extends Error {
  constructor(readonly phase: 'binding' | 'connect' | 'list' | 'catalog' | 'call', readonly code: string) {
    super(code);
  }
}

export function failure(phase: DiscoveryFailure['phase'], error: unknown) {
  if (error instanceof DiscoveryFailure) return error;
  const code = error instanceof McpHttpError ? (error.status === 401 || error.status === 403 ? 'authorization' : 'http')
    : error instanceof McpTimeoutError || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout'
    : error instanceof McpError ? 'protocol' : phase === 'list' ? 'invalid_or_incomplete_list' : 'unavailable';
  return new DiscoveryFailure(phase, code);
}

// The stateless SDK may otherwise re-list and replay a call on a header mismatch.
// Keep the guard per invocation, even when several calls share one connection.
const dispatch = new AsyncLocalStorage<{ sent: boolean }>();
class ManagedTransport extends StreamableHttpTransport {
  private pages = 0;
  override async send(message: JsonRpcMessage, options?: McpTransportSendOptions) {
    if ('method' in message) {
      if (message.method === 'tools/list' && (++this.pages > 64 || dispatch.getStore())) {
        throw new DiscoveryFailure('list', 'page_limit');
      }
      if (message.method === 'tools/call') {
        const call = dispatch.getStore();
        if (!call || call.sent) throw new DiscoveryFailure('call', 'replay_blocked');
        call.sent = true;
      }
    }
    return super.send(message, options);
  }
}

export function callOnce(client: McpClient, name: string, args: Record<string, unknown>, signal?: AbortSignal) {
  return dispatch.run({ sent: false }, () => client.callTool(name, args, { signal }));
}

// One candidate connection per scan. Pi validates each page and detects repeated
// cursors. Bound the total time, page count, message size and final inventory too.
export async function scan(options: StreamableHttpTransportOptions, timeoutMs: number, signal?: AbortSignal) {
  const client = new McpClient({ name: 'personal-agent', version: '1', connectTimeoutMs: 6000, requestTimeoutMs: timeoutMs });
  let phase: 'connect' | 'list' = 'connect';
  let stale = false;
  client.onNotification('notifications/tools/list_changed', () => { stale = true; });
  try {
    signal?.throwIfAborted();
    const connectDeadline = AbortSignal.timeout(6000);
    const initial = signal ? AbortSignal.any([signal, connectDeadline]) : connectDeadline;
    const send = options.fetch ?? fetch;
    await client.connect(new ManagedTransport({
      ...options, maxMessageBytes: 1_000_000,
      fetch: (input, init) => {
        // The initialized notification has no JSON-RPC response timeout.
        const bound = phase === 'connect' && init?.method === 'POST'
          ? AbortSignal.any([initial, ...(init.signal ? [init.signal] : [])]) : init?.signal;
        return send(input, { ...init, signal: bound, redirect: 'error' });
      },
    })).catch(error => { throw connectDeadline.aborted ? connectDeadline.reason : error; });
    phase = 'list';
    const deadline = AbortSignal.timeout(6000);
    const offered = await client.listTools({ timeoutMs: 6000, signal: signal ? AbortSignal.any([deadline, signal]) : deadline })
      .catch(error => { throw deadline.aborted ? deadline.reason : error; });
    if (offered.length > 1024 || new Set(offered.map(tool => tool.name)).size !== offered.length)
      throw new DiscoveryFailure('list', 'invalid_inventory');
    if (stale) throw new DiscoveryFailure('list', 'changed_during_scan');
    return { client, offered, stale: () => stale };
  } catch (error) {
    await client.close().catch(() => {});
    throw failure(phase, error);
  }
}
