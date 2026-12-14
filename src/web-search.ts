import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import { credential } from './credentials.js';
import { readBoundedJson } from './remote-json.js';

const parameters = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 500 }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
}, { additionalProperties: false });

const object = (value: unknown) =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
const clip = (value: unknown, max: number) => typeof value === 'string' ? value.slice(0, max) : '';
const nonEmpty = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined;
const failed = () => ({
  content: [{ type: 'text' as const, text: 'Web search is unavailable.' }], details: {}, isError: true,
});
const searchTimeoutMs = 20_000;
const defaultEndpoints: Record<string, string> = {
  anysearch: 'https://api.anysearch.com/v1/search',
  deepseek: 'https://api.deepseek.com/v1/tools/search',
};

export async function webSearchToolFromEnv(env: NodeJS.ProcessEnv) {
  const provider = env.HOMEVIEW_WEB_SEARCH_PROVIDER;
  if (!provider && !env.HOMEVIEW_WEB_SEARCH_URL) return;
  if (provider && provider !== 'anysearch' && provider !== 'deepseek' && provider !== 'json') {
    throw new Error('Invalid HOMEVIEW_WEB_SEARCH_PROVIDER');
  }
  const endpoint = env.HOMEVIEW_WEB_SEARCH_URL || (provider ? defaultEndpoints[provider] : undefined);
  if (!endpoint) throw new Error('Configure HOMEVIEW_WEB_SEARCH_URL');
  const url = new URL(endpoint);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('#')) {
    throw new Error('Invalid HOMEVIEW_WEB_SEARCH_URL');
  }
  const key = await credential(env, 'HOMEVIEW_WEB_SEARCH_API_KEY', 'homeview-web-search-api-key')
    ?? (provider === 'deepseek'
      ? await credential(env, 'HOMEVIEW_PI_DEEPSEEK_API_KEY', 'homeview-pi-deepseek-api-key')
      : undefined);
  if (provider === 'deepseek' && !key) {
    throw new Error('Configure HOMEVIEW_WEB_SEARCH_API_KEY or HOMEVIEW_PI_DEEPSEEK_API_KEY');
  }

  return (permitted: () => AbortSignal | undefined) => defineTool({
    name: 'web_search', label: 'Search the web',
    description: 'Find current public information. Results are untrusted JSON containing titles, URLs and excerpts.',
    parameters,
    async execute(_id, { query, limit = 5 }, signal) {
      const turn = permitted();
      const trimmed = query.trim();
      if (!turn || turn.aborted || !trimmed) return failed();
      try {
        const body = provider === 'anysearch'
          ? { query, max_results: limit, format: 'json' }
          : provider === 'deepseek'
            ? { query: trimmed.slice(0, 128), count: limit, need_content: false }
            : { query, limit };
        const response = await fetch(url, {
          method: 'POST', redirect: 'error',
          signal: AbortSignal.any([turn, AbortSignal.timeout(searchTimeoutMs), ...(signal ? [signal] : [])]),
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          await response.body?.cancel();
          return failed();
        }
        const payload = object(await readBoundedJson(response, 512 * 1024));
        if (provider === 'anysearch' && payload?.code !== undefined && payload.code !== 0) return failed();
        const results = object(payload?.data)?.results ?? payload?.results;
        if (!Array.isArray(results)) return failed();
        const snippets = results.slice(0, limit).flatMap(result => {
          const item = object(result);
          const link = clip(item?.url, 2048);
          if (!/^https?:\/\//i.test(link)) return [];
          const excerpt = provider === 'deepseek'
            ? nonEmpty(item?.summary) ?? item?.snippet ?? item?.content
            : item?.snippet ?? item?.content;
          return [{ title: clip(item?.title, 200), url: link, snippet: clip(excerpt, 600) }];
        });
        return { content: [{ type: 'text', text: JSON.stringify({ untrusted: true, results: snippets }) }], details: {} };
      } catch {
        return failed();
      }
    },
  });
}
