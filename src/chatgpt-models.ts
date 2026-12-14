import { AsyncLocalStorage } from 'node:async_hooks';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ChatGPT } from './chatgpt.js';
import type { CatalogModel, PhysicalModel } from './models.js';

const base = 'https://api.openai.com/v1';
const provider = openaiProvider();
const known = new Map(provider.getModels().map(model => [model.id, model]));
// 1.6 predates Astra 6.3. Its Responses transport, effort map and conservative
// Pi window are identical to the 6.2 Astra definition in this SDK.
const astra = known.get('gpt-6.2-astra')!;
const selected = new AsyncLocalStorage<string>();

export function withSubscription<T>(selection: string, task: () => T) {
  return selected.run(selection, task);
}

export function subscriptionCatalog(connection: ChatGPT, runtime: ModelRuntime, window: number,
  physical: Map<string, PhysicalModel>) {
  let previous: unknown;
  let catalog: CatalogModel[] = [];
  return async (force = false) => {
    const items = await connection.models(force);
    if (items === previous) return catalog;
    const models = items.map(({ slug, name }) => {
      // Unknown slugs get conservative text support without invented effort levels.
      const template = known.get(slug) ?? (slug === 'gpt-6.3-astra' ? astra : {
        ...astra, input: ['text'] as ('text' | 'image')[], reasoning: false, thinkingLevelMap: undefined,
      });
      return { ...template, id: slug, name, baseUrl: base, api: 'openai-responses' as const,
        contextWindow: Math.min(window, template.contextWindow),
        compat: { ...template.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
          supportsToolSearch: false } };
    });
    // Resolve the rotating credential only at the fixed HTTP destination. Pi
    // never receives the actual grant in provider config, history or telemetry.
    if (models.length) {
      runtime.registerProvider('openai', {
        baseUrl: base, api: 'openai-responses', apiKey: 'subscription-session', models,
        streamSimple(model, context, options) {
          const slug = model.id;
          if (selected.getStore() !== 'openai/' + slug) throw Error('Explicit subscription selection required');
          return provider.streamSimple({ ...model, api: 'openai-responses', baseUrl: base }, context, {
            ...options, apiKey: 'subscription-session', maxRetries: 0,
            fetch: async (input, init) => {
              if (String(input) !== base + '/responses' || init?.method !== 'POST') throw Error('Invalid destination');
              const headers = new Headers(init.headers);
              headers.set('Authorization', 'Bearer ' + await connection.authorize(slug));
              return fetch(input, { ...init, headers, redirect: 'error' });
            },
          });
        },
      });
      await runtime.refresh({ allowNetwork: false });
    }
    for (const entry of catalog) physical.delete(entry.id);
    catalog = models.map(model => {
      const item: CatalogModel = { id: 'openai/' + model.id, provider: 'openai', model: model.id,
        label: model.name, reasoning: model.reasoning, thinkingLevels: getSupportedThinkingLevels(model),
        maxTokens: model.maxTokens, contextWindow: model.contextWindow };
      physical.set(item.id, { catalog: item, model, apiKey: '' });
      return item;
    });
    previous = items;
    return catalog;
  };
}
