import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, LoadedMcpConfig } from '@earendil-works/pi-coding-agent';
import { credential } from './credentials.js';

const servers = [
  { name: 'ha', url: 'HOMEVIEW_MCP_HA_URL', token: 'HOMEVIEW_MCP_HA_TOKEN', file: 'homeview-mcp-ha-token' },
  { name: 'windmill', url: 'HOMEVIEW_MCP_WINDMILL_URL', token: 'HOMEVIEW_MCP_WINDMILL_TOKEN', file: 'homeview-mcp-windmill-token' },
  { name: 'codex', url: 'HOMEVIEW_MCP_CODEX_URL', token: 'HOMEVIEW_MCP_CODEX_TOKEN', file: 'homeview-mcp-codex-token' },
] as const;

const startupWaitMs = 4000;

export async function loadMcpConfigFromEnv(env: NodeJS.ProcessEnv): Promise<{ config: LoadedMcpConfig; exposure: 'direct' | 'codemode' }> {
  const exposure = env.HOMEVIEW_MCP_EXPOSURE || 'direct';
  if (exposure !== 'direct' && exposure !== 'codemode') throw new Error('Invalid HOMEVIEW_MCP_EXPOSURE');
  const config: LoadedMcpConfig = { servers: [], errors: [] };
  for (const server of servers) {
    const value = env[server.url];
    if (!value) continue;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error('Invalid ' + server.url);
    }
    const token = await credential(env, server.token, server.file);
    if (!token) continue;
    // Pi expands dollar references in configured headers. Double them to pass a literal bearer value.
    config.servers.push({ name: server.name, scope: 'extension', source: server.url,
      config: { type: 'http', url: url.href, exposure, timeout: 10,
        headers: { Authorization: 'Bearer ' + token.replaceAll('$', () => '$$') } } });
  }
  return { config, exposure };
}

export function homeviewMcpExtension(
  config: LoadedMcpConfig, exposure: 'direct' | 'codemode', activeSignal: () => AbortSignal | undefined,
): ExtensionFactory {
  const extension = createMcpExtension({ loadConfig: () => config, startupWaitMs, logPath: '/dev/null' });
  return async pi => {
    const pending = new Map<string, () => void>();
    const prefixes = config.servers.map(server => 'mcp__' + server.name + '__');
    let frozen = false;
    await extension({
      ...pi,
      registerTool(tool) {
        if (!prefixes.some(prefix => tool.name.startsWith(prefix))) return;
        const guarded = { ...tool, execute: (...args: Parameters<typeof tool.execute>) => {
          const turn = activeSignal();
          if (!turn || turn.aborted) throw new Error('Tool unavailable for this turn');
          args[2] = args[2] ? AbortSignal.any([args[2], turn]) : turn;
          return tool.execute(...args);
        } };
        if (exposure === 'codemode') pi.registerTool(guarded);
        else if (!frozen) pending.set(tool.name, () => pi.registerTool(guarded));
      },
    });
    pi.on('before_agent_start', event => {
      // The native handler runs first and waits for direct discovery. Keep that loadout
      // for the session, including during late connections and tools/list_changed.
      delete event.systemPromptOptions.sections.mcp_servers;
      if (exposure !== 'direct' || frozen) return;
      frozen = true;
      for (const name of [...pending.keys()].sort()) pending.get(name)?.();
      pending.clear();
    });
  };
}
