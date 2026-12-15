import { AsyncLocalStorage } from 'node:async_hooks';
import { getSupportedThinkingLevels, type Api, type Model } from '@earendil-works/pi-ai';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { ChatGPT } from './chatgpt.js';
import type { ManagedProvider, PhysicalModel } from './models.js';

const base = 'https://api.openai.com/v1';
const provider = openaiProvider();
const known = new Map(provider.getModels().map(model => [model.id, model]));
const astra = known.get('gpt-6.3-astra')!;

// The OAuth account owns discovery and token rotation. Keep it distinct from the
// SDK's openai API-key provider, even when both offer the same model slug.
export function chatGPTProvider(connection: ChatGPT, runtime: ModelRuntime): ManagedProvider {
  let window = 268_000;
  const selected = new AsyncLocalStorage<string>();
  function describe(slug: string, name: string): Model<Api> {
    const template = known.get(slug) ?? {
      ...astra, input: ['text'] as ('text' | 'image')[], reasoning: false, thinkingLevelMap: undefined,
    };
    return { ...template, provider: 'chatgpt', id: slug, name, baseUrl: base, api: 'openai-responses',
      contextWindow: Math.min(window, template.contextWindow),
      compat: { ...template.compat, supportsAdditionalTools: true, supportsMidConvoSystemMessages: true,
        supportsToolSearch: false } };
  }

  // Configured presets must survive a cold start, logout or catalog outage.
  // Metadata is not an entitlement. authorize() verifies visibility on each call.
  const configured = new Map<string, Model<Api>>();
  let previous: unknown;
  let discovered: PhysicalModel[] = [];
  async function register(models: Model<Api>[]) {
    if (!models.length) return;
    runtime.registerProvider('chatgpt', {
      baseUrl: base, api: 'openai-responses', apiKey: 'subscription-session', models,
      streamSimple(model, context, options) {
        const slug = model.id;
        if (selected.getStore() !== 'chatgpt/' + slug) throw Error('Explicit subscription selection required');
        // Pi 1.10 enables the subscription wire format only for its native OpenAI ID.
        return provider.streamSimple({ ...model, provider: 'openai', api: 'openai-responses', baseUrl: base }, context, {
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
  return {
    id: 'chatgpt',
    async configure(slugs, contextWindow) {
      window = contextWindow ?? window;
      for (const slug of slugs) configured.set(slug, describe(slug, known.get(slug)?.name ?? slug));
      await register([...configured.values()]);
    },
    run<T>(id: string, task: () => T) { return selected.run(id, task); },
    async discover(force = false) {
      const items = await connection.models(force);
      if (items === previous) return discovered;
      const models = new Map(configured);
      const next = items.map(({ slug, name }) => {
        const model = configured.get(slug) ?? describe(slug, name);
        models.set(slug, model);
        const catalog = { id: 'chatgpt/' + slug, provider: 'chatgpt', model: slug, label: name,
          reasoning: model.reasoning, thinkingLevels: getSupportedThinkingLevels(model),
          maxTokens: model.maxTokens, contextWindow: model.contextWindow };
        return { catalog, model, apiKey: '' };
      });
      await register([...models.values()]);
      previous = items;
      discovered = next;
      return next;
    },
  };
}
