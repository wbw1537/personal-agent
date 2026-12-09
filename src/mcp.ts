import { setTimeout as delay } from 'node:timers/promises';
import { createCodemodeExtension, createMcpExtension } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, LoadedMcpConfig, ToolDefinition, ToolLoadout, ToolLoadoutChanges } from '@earendil-works/pi-coding-agent';
import { credential } from './credentials.js';

const servers: readonly {
  name: string; url: string; token: string; file: string; timeoutEnv: string; defaultTimeout: number;
}[] = [
  { name: 'ha', url: 'HOMEVIEW_MCP_HA_URL', token: 'HOMEVIEW_MCP_HA_TOKEN', file: 'homeview-mcp-ha-token',
    timeoutEnv: 'HOMEVIEW_MCP_HA_TIMEOUT_SECONDS', defaultTimeout: 30 },
  { name: 'windmill', url: 'HOMEVIEW_MCP_WINDMILL_URL', token: 'HOMEVIEW_MCP_WINDMILL_TOKEN', file: 'homeview-mcp-windmill-token',
    timeoutEnv: 'HOMEVIEW_MCP_WINDMILL_TIMEOUT_SECONDS', defaultTimeout: 60 },
  { name: 'codex', url: 'HOMEVIEW_MCP_CODEX_URL', token: 'HOMEVIEW_MCP_CODEX_TOKEN', file: 'homeview-mcp-codex-token',
    timeoutEnv: 'HOMEVIEW_MCP_CODEX_TIMEOUT_SECONDS', defaultTimeout: 60 },
  { name: 'colab', url: 'HOMEVIEW_MCP_COLAB_URL', token: 'HOMEVIEW_MCP_COLAB_TOKEN', file: 'homeview-mcp-colab-token',
    timeoutEnv: 'HOMEVIEW_MCP_COLAB_TIMEOUT_SECONDS', defaultTimeout: 120 },
  { name: 'knowledge', url: 'HOMEVIEW_MCP_KNOWLEDGE_URL', token: 'HOMEVIEW_MCP_KNOWLEDGE_TOKEN', file: 'homeview-mcp-knowledge-token',
    timeoutEnv: 'HOMEVIEW_MCP_KNOWLEDGE_TIMEOUT_SECONDS', defaultTimeout: 30 },
  { name: 'email', url: 'HOMEVIEW_MCP_EMAIL_URL', token: 'HOMEVIEW_MCP_EMAIL_TOKEN', file: 'homeview-mcp-email-token',
    timeoutEnv: 'HOMEVIEW_MCP_EMAIL_TIMEOUT_SECONDS', defaultTimeout: 30 },
];

const startupWaitMs = 4000;

type Exposure = 'hybrid' | 'direct' | 'codemode';

export async function loadMcpConfigFromEnv(env: NodeJS.ProcessEnv): Promise<{ config: LoadedMcpConfig; exposure: Exposure }> {
  const exposure = env.HOMEVIEW_MCP_EXPOSURE || 'hybrid';
  if (exposure !== 'hybrid' && exposure !== 'direct' && exposure !== 'codemode') throw new Error('Invalid HOMEVIEW_MCP_EXPOSURE');
  const config: LoadedMcpConfig = { servers: [], errors: [] };
  for (const server of servers) {
    const value = env[server.url];
    if (!value) continue;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
      throw new Error('Invalid ' + server.url);
    }
    const timeoutValue = env[server.timeoutEnv];
    const timeout = timeoutValue === undefined ? server.defaultTimeout : Number(timeoutValue);
    if (timeoutValue !== undefined && (!/^\d+$/.test(timeoutValue) || timeout < 5 || timeout > 300)) {
      throw new Error('Invalid ' + server.timeoutEnv + ', expected integer seconds from 5 to 300');
    }
    const token = await credential(env, server.token, server.file);
    if (!token) continue;
    // Pi expands dollar references in configured headers. Double them to pass a literal bearer value.
    const serverExposure = exposure === 'hybrid' ? (server.name === 'ha' ? 'direct' : 'codemode') : exposure;
    config.servers.push({ name: server.name, scope: 'extension', source: server.url,
      config: { type: 'http', url: url.href, exposure: serverExposure, timeout,
        headers: { Authorization: 'Bearer ' + token.replaceAll('$', () => '$$') } } });
  }
  return { config, exposure };
}

type ToolMetadata = Omit<ToolDefinition, 'execute'>;

function formatServerInstructions(tools: readonly ToolMetadata[]): string | undefined {
  const byServer = new Map<string, string>();
  for (const tool of tools) {
    const ns = tool.namespace;
    if (!ns) continue;
    const text = ns.instructions?.trim();
    if (!text) continue;
    const serverName = ns.aliases?.[0] ?? ns.name;
    if (!byServer.has(serverName)) byServer.set(serverName, text);
  }
  if (!byServer.size) return undefined;
  return [...byServer.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, text]) => `[${name}]\n${text}`)
    .join('\n\n');
}

function freezeCodemodeCatalog(
  prepareLoadout: NonNullable<ToolDefinition['prepareLoadout']>,
  catalog: readonly ToolMetadata[],
): ToolLoadoutChanges | undefined {
  const definitions = new Map(catalog.map(tool => [tool.name, tool]));
  const callable: ToolLoadout['callable'] = catalog.map(tool => ({
    ...tool,
    async execute() { throw new Error('MCP catalog entry is not executable'); },
  }));
  // Pi invokes createCodemodeDescription through this public hook. Its live executor
  // still sees the current registry, including tools discovered after startup.
  return prepareLoadout({
    declared: [], callable, registered: callable,
    getExposure: () => 'codemode',
    getNamespace: name => definitions.get(name)?.namespace,
    getPromptGuidelines: name => definitions.get(name)?.promptGuidelines ?? [],
  });
}

export function homeviewMcpExtension(config: LoadedMcpConfig, codemode: boolean) {
  const allowed = config.servers.map(server => ({
    prefix: 'mcp__' + server.name + '__', exposure: server.config.exposure,
  }));
  let startupTools: Map<string, ToolMetadata> | undefined = new Map();
  let startup: Promise<void> | undefined;
  let directCatalog: ToolMetadata[] = [];
  let directInstructions: string | undefined;
  let codemodeLoadout: ToolLoadoutChanges | undefined;
  let codemodeServerSection: string | null | undefined;
  return (activeSignal: () => AbortSignal | undefined): ExtensionFactory => async pi => {
    let prepareCodemode: ToolDefinition['prepareLoadout'];
    if (codemode) {
      await createCodemodeExtension({ mode: 'on', models: false, inlineBudget: 2400 })({
        ...pi,
        registerTool(tool) {
          prepareCodemode = tool.prepareLoadout;
          pi.registerTool({ ...tool, prepareLoadout: () => codemodeLoadout });
        },
      });
    }
    function freezeCatalog() {
      if (!startupTools) return;
      const catalog = [...startupTools.values()].sort((a, b) => a.name.localeCompare(b.name));
      startupTools = undefined;
      directCatalog = catalog.filter(tool => tool.exposure === 'direct');
      directInstructions = formatServerInstructions(directCatalog);
      if (prepareCodemode) {
        codemodeLoadout = freezeCodemodeCatalog(prepareCodemode, catalog.filter(tool => tool.exposure === 'codemode'));
      }
    }
    // Pi's startup wait covers direct servers. Extend discovery to the codemode servers
    // with a single window shared by all sessions in the runner.
    if (codemode && allowed.length) {
      pi.on('session_start', () => {
        startup ??= delay(startupWaitMs, undefined, { ref: false }).then(freezeCatalog);
      });
      pi.on('before_agent_start', async () => { await startup; });
    } else if (codemode) {
      freezeCatalog();
    }

    const nativeWaitMs = codemode && startupTools ? 0 : startupWaitMs;
    const native = createMcpExtension({ loadConfig: () => config, startupWaitMs: nativeWaitMs,
      logPath: '/dev/null' });
    const direct = new Map<string, ToolDefinition>();
    let registered = false;
    await native({
      ...pi,
      registerTool(tool) {
        const server = allowed.find(server => tool.name.startsWith(server.prefix));
        if (!server) return;
        // Erase SDK generics at the registry boundary. Pi validates against the declared schema.
        const { execute, ...metadata } = tool as ToolDefinition;
        if (tool.exposure === 'hidden') startupTools?.delete(tool.name);
        // Pi exposes native codemode MCP tools as deferred so it never inlines them on its own.
        else startupTools?.set(tool.name, { ...metadata, exposure: server.exposure });
        const guarded: ToolDefinition = { ...metadata, execute: (...args) => {
          const turn = activeSignal();
          if (!turn || turn.aborted) throw new Error('Tool unavailable for this turn');
          args[2] = args[2] ? AbortSignal.any([args[2], turn]) : turn;
          return execute(...args);
        } };
        if (server.exposure === 'codemode') pi.registerTool(guarded);
        else if (tool.exposure === 'direct') direct.set(tool.name, guarded);
        else direct.delete(tool.name);
      },
    });
    pi.on('before_agent_start', event => {
      if (!codemode) freezeCatalog();
      if (!registered) {
        registered = true;
        for (const definition of directCatalog) pi.registerTool({
          ...definition,
          async execute(...args) {
            const live = direct.get(definition.name);
            if (!live || live.label !== definition.label) throw new Error('MCP tool unavailable');
            return live.execute(...args);
          },
        });
      }
      const sections = event.systemPromptOptions.sections;
      if (directInstructions) sections.mcp_instructions = directInstructions;
      codemodeServerSection ??= sections.mcp_servers ?? null;
      if (codemodeServerSection !== null) sections.mcp_servers = codemodeServerSection;
      else delete sections.mcp_servers;
    });
  };
}
