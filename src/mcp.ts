import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, LoadedMcpConfig, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { credential } from './credentials.js';

const servers: readonly {
  name: string; url: string; token: string; file: string; timeoutEnv?: string; defaultTimeout?: number;
}[] = [
  { name: 'ha', url: 'HOMEVIEW_MCP_HA_URL', token: 'HOMEVIEW_MCP_HA_TOKEN', file: 'homeview-mcp-ha-token' },
  { name: 'windmill', url: 'HOMEVIEW_MCP_WINDMILL_URL', token: 'HOMEVIEW_MCP_WINDMILL_TOKEN', file: 'homeview-mcp-windmill-token' },
  { name: 'codex', url: 'HOMEVIEW_MCP_CODEX_URL', token: 'HOMEVIEW_MCP_CODEX_TOKEN', file: 'homeview-mcp-codex-token' },
  { name: 'colab', url: 'HOMEVIEW_MCP_COLAB_URL', token: 'HOMEVIEW_MCP_COLAB_TOKEN', file: 'homeview-mcp-colab-token',
    timeoutEnv: 'HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS', defaultTimeout: 120 },
];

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
    const timeoutValue = server.timeoutEnv === undefined ? undefined : env[server.timeoutEnv];
    const timeout = timeoutValue === undefined ? server.defaultTimeout ?? 10 : Number(timeoutValue);
    if (timeoutValue !== undefined && (!/^\d+$/.test(timeoutValue) || timeout < 5 || timeout > 300)) {
      throw new Error('Invalid ' + server.timeoutEnv + ', expected integer seconds from 5 to 300');
    }
    const token = await credential(env, server.token, server.file);
    if (!token) continue;
    // Pi expands dollar references in configured headers. Double them to pass a literal bearer value.
    config.servers.push({ name: server.name, scope: 'extension', source: server.url,
      config: { type: 'http', url: url.href, exposure, timeout,
        headers: { Authorization: 'Bearer ' + token.replaceAll('$', () => '$$') } } });
  }
  return { config, exposure };
}

export function homeviewMcpExtension(config: LoadedMcpConfig, exposure: 'direct' | 'codemode') {
  const prefixes = config.servers.map(server => 'mcp__' + server.name + '__');
  let catalog: Omit<ToolDefinition, 'execute'>[] | undefined;
  return (activeSignal: () => AbortSignal | undefined): ExtensionFactory => async pi => {
    const native = createMcpExtension({ loadConfig: () => config, startupWaitMs, logPath: '/dev/null' });
    const discovered = new Map<string, ToolDefinition>();
    let registered = false;
    await native({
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
        else if (tool.exposure === 'hidden') discovered.delete(tool.name);
        // Erase SDK generics at the registry boundary. Pi checks calls against the declared schema.
        else discovered.set(tool.name, guarded as ToolDefinition);
      },
    });
    pi.on('before_agent_start', event => {
      // The native handler waits for discovery first. All sessions declare the same
      // catalog, while tool execution uses the current session's connection.
      delete event.systemPromptOptions.sections.mcp_servers;
      if (exposure !== 'direct' || registered) return;
      registered = true;
      catalog ??= [...discovered.keys()].sort().map(name => {
        const { execute: _execute, ...definition } = discovered.get(name)!;
        return definition;
      });
      for (const definition of catalog) pi.registerTool({
        ...definition,
        async execute(...args) {
          const live = discovered.get(definition.name);
          if (!live || live.label !== definition.label) throw new Error('MCP tool unavailable');
          return live.execute(...args);
        },
      });
    });
  };
}
