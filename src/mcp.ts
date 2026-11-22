import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import { credential } from './credentials.js';

type Endpoint = { url: URL; token: string; name: string; args: Record<string, string> };

function endpoint(url: string, token: string, name: string, args: Record<string, string>): Endpoint {
  const address = new URL(url);
  if (!['https:', 'http:'].includes(address.protocol) || address.username || address.password || address.search || address.hash) {
    throw new Error('Invalid MCP URL');
  }
  return { url: address, token, name, args };
}
async function readTool(target: Endpoint, signal?: AbortSignal) {
  const expected = new AbortController();
  const active = AbortSignal.any([expected.signal, AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
  const client = new Client({ name: 'homeview-agent', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(target.url, {
    requestInit: { headers: { Authorization: 'Bearer ' + target.token }, signal: active, redirect: 'error' },
  });
  try {
    await client.connect(transport, { timeout: 5000 });
    const list = await client.listTools({}, { signal: active, timeout: 5000 });
    if (!list.tools.some(tool => tool.name === target.name)) throw new Error('Read tool unavailable');
    const result = await client.callTool({ name: target.name, arguments: target.args },
      undefined, { signal: active, timeout: 5000 });
    if (result.isError) throw new Error('Read tool failed');
    const content = Array.isArray(result.content) ? result.content : [];
    return content.filter(part => part.type === 'text').map(part => String(part.text).slice(0, 4000))
      .join('\n').slice(0, 4000) || 'No text data returned.';
  } finally {
    expected.abort();
    await client.close().catch(() => {});
  }
}

export async function mcpTools(env: NodeJS.ProcessEnv) {
  const entries: { name: string; description: string; target: Endpoint }[] = [];
  const windmillToken = env.HOMEVIEW_MCP_WINDMILL_URL
    && await credential(env, 'HOMEVIEW_MCP_WINDMILL_TOKEN', 'homeview-mcp-windmill-token');
  if (env.HOMEVIEW_MCP_WINDMILL_URL && windmillToken) {
    entries.push({ name: 'read_navidrome_health', description: 'Read the fixed Navidrome HTTP health observation.',
      target: endpoint(env.HOMEVIEW_MCP_WINDMILL_URL, windmillToken,
        'probe_http_target', { target: 'navidrome' }) });
  }
  const haToken = env.HOMEVIEW_MCP_HA_URL && env.HOMEVIEW_MCP_HA_AREA
    && await credential(env, 'HOMEVIEW_MCP_HA_TOKEN', 'homeview-mcp-ha-token');
  if (env.HOMEVIEW_MCP_HA_URL && haToken && env.HOMEVIEW_MCP_HA_AREA) {
    entries.push({ name: 'read_approved_ha_area', description: 'Read live context for the operator-approved Home Assistant area.',
      target: endpoint(env.HOMEVIEW_MCP_HA_URL, haToken,
        'GetLiveContext', { area: env.HOMEVIEW_MCP_HA_AREA }) });
  }
  return entries.map(({ name, description, target }) => defineTool({
    name, label: name, description, parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _params, signal) {
      try {
        return { content: [{ type: 'text', text: await readTool(target, signal) }], details: {} };
      } catch {
        return { content: [{ type: 'text', text: 'The configured read tool is unavailable.' }], details: {}, isError: true };
      }
    },
  }));
}
