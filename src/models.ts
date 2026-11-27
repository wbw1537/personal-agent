import { readFile } from 'node:fs/promises';
import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { ModelRouteRequest, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { modelAliasPattern, type Turn } from './contract.js';
import { credential } from './credentials.js';
import { parseTurnMeta, resolveReplyModes } from './turn.js';

export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const thinkingLevelSchema = z.enum(thinkingLevels);
const aliasSchema = z.string().regex(modelAliasPattern, 'Invalid model alias');

const modelSpecSchema = z.strictObject({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(160),
  thinkingLevel: thinkingLevelSchema.default('off'),
  maxTokens: z.number().int().min(256).max(384_000).optional(),
  contextWindow: z.number().int().min(4096).max(4_000_000).optional(),
  baseUrl: z.string().trim().min(1).max(512).optional(),
  apiKeyEnv: z.string().trim().min(1).max(128).optional(),
  apiKeyFile: z.string().trim().min(1).max(128).optional(),
  fallback: aliasSchema.optional(),
});

const routesSchema = z.strictObject({
  voice: aliasSchema.optional(),
  text: aliasSchema.optional(),
  trigger: aliasSchema.optional(),
  subagent: aliasSchema.optional(),
});

const modelsMapSchema = z.record(aliasSchema, modelSpecSchema).refine(
  map => Object.keys(map).length > 0 && Object.keys(map).length <= 32,
  'Configure between 1 and 32 model aliases',
);

const modelsFileSchema = z.union([
  z.strictObject({
    contextWindow: z.number().int().min(4096).max(4_000_000).optional(),
    models: modelsMapSchema,
    routes: routesSchema.optional(),
  }),
  modelsMapSchema,
]);

export type ModelSpec = z.infer<typeof modelSpecSchema>;
export type ModelRoutes = {
  voice: string;
  text: string;
  trigger: string;
  subagent: string;
};
export type ResolvedModel = {
  alias: string;
  provider: string;
  modelId: string;
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
  maxTokens: number;
  apiKey: string;
  fallback?: string;
};

type RouterState = {
  alias: string;
  tried?: string[];
};

export interface ModelPool {
  readonly virtualModel: Model<Api>;
  readonly aliases: readonly string[];
  readonly routes: Readonly<ModelRoutes>;
  readonly minContextWindow: number;
  hasAlias(alias: string): boolean;
  resolveAlias(alias: string): ResolvedModel;
  routeForTurn(turn: Turn): ResolvedModel;
  routeForSubagent(options: { model?: string; isTrigger?: boolean }): ResolvedModel;
  resolveWorkingModel(hints?: {
    alias?: string;
    model?: { provider: string; id: string };
    messages?: readonly ModelRouteRequest['messages'][number][];
  }): ResolvedModel;
}

function validateBaseUrl(raw: string, provider: string, requireCompatProvider: boolean) {
  const address = new URL(raw);
  if ((requireCompatProvider && provider !== 'homeview-compatible')
    || address.username || address.password || address.search || address.hash
    || (address.protocol !== 'https:' && !(address.protocol === 'http:' && address.hostname === '127.0.0.1'))) {
    throw new Error('Invalid OpenAI-compatible Pi endpoint');
  }
  return address.href.replace(/\/$/, '');
}

function defaultKeyEnv(provider: string) {
  return 'HOMEVIEW_PI_' + provider.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY';
}

function defaultKeyFile(provider: string) {
  return 'homeview-pi-' + provider.toLowerCase().replace(/[^a-z0-9-]+/g, '-') + '-api-key';
}

async function resolveProviderApiKey(
  env: NodeJS.ProcessEnv,
  spec: ModelSpec,
  allowLegacyFallback: boolean,
) {
  const specific = await credential(
    env,
    spec.apiKeyEnv ?? defaultKeyEnv(spec.provider),
    spec.apiKeyFile ?? defaultKeyFile(spec.provider),
  );
  if (specific) return specific;
  if (allowLegacyFallback) {
    return credential(env, 'HOMEVIEW_PI_API_KEY', 'homeview-pi-api-key');
  }
}

function parseOptionalInt(value: string | undefined, name: string, min: number, max: number) {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}, expected integer from ${min} to ${max}`);
  }
  return parsed;
}

function checkFallbacks(entries: Map<string, ResolvedModel>) {
  for (const [alias, entry] of entries) {
    if (!entry.fallback) continue;
    if (entry.fallback === alias) throw new Error(`Model alias "${alias}" cannot fall back to itself`);
    if (!entries.has(entry.fallback)) throw new Error(`Model alias "${alias}" references unknown fallback "${entry.fallback}"`);
  }
}

function latestTurnMetaText(messages: readonly ModelRouteRequest['messages'][number][]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = typeof message.content === 'string'
      ? message.content
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
    if (text.startsWith('<turn_meta>\n')) return text;
  }
  return '';
}

function routeAliasFromMeta(text: string, entries: Map<string, ResolvedModel>, routes: ModelRoutes) {
  const meta = parseTurnMeta(text);
  if (meta.model_alias && entries.has(meta.model_alias)) return meta.model_alias;
  if (meta.kind === 'trigger') return routes.trigger;
  if (meta.kind === 'subagent') return routes.subagent;
  const replyModes = meta.reply_modes?.split(',').map(mode => mode.trim()) ?? [];
  if (meta.input_mode === 'speech' || replyModes.includes('speech')) return routes.voice;
  return routes.text;
}

export async function loadModelPool(env: NodeJS.ProcessEnv, modelRuntime: ModelRuntime): Promise<ModelPool> {
  let rawSpecs: Record<string, ModelSpec>;
  let rawRoutes: z.infer<typeof routesSchema> = {};
  let fileContextWindow: number | undefined;
  let legacyMode = false;

  if (env.HOMEVIEW_PI_MODELS || env.HOMEVIEW_PI_MODELS_FILE) {
    const source = env.HOMEVIEW_PI_MODELS
      ? env.HOMEVIEW_PI_MODELS
      : await readFile(env.HOMEVIEW_PI_MODELS_FILE!, 'utf8');
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(source); }
    catch { throw new Error('Invalid HOMEVIEW_PI_MODELS JSON'); }
    const parsed = modelsFileSchema.parse(parsedJson);
    if ('models' in parsed && typeof parsed.models === 'object' && parsed.models !== null
      && !('provider' in parsed.models)) {
      const container = parsed as { contextWindow?: number; models: Record<string, ModelSpec>; routes?: z.infer<typeof routesSchema> };
      rawSpecs = container.models;
      rawRoutes = container.routes ?? {};
      fileContextWindow = container.contextWindow;
    } else {
      rawSpecs = parsed as Record<string, ModelSpec>;
    }
  } else {
    legacyMode = true;
    const provider = env.HOMEVIEW_PI_PROVIDER;
    const modelId = env.HOMEVIEW_PI_MODEL;
    if (!provider || !modelId) throw new Error('Configure the Pi provider, model and API key');
    const thinkingLevel = env.HOMEVIEW_PI_THINKING_LEVEL
      ? thinkingLevelSchema.parse(env.HOMEVIEW_PI_THINKING_LEVEL)
      : 'off';
    const maxTokens = parseOptionalInt(env.HOMEVIEW_PI_MAX_TOKENS, 'HOMEVIEW_PI_MAX_TOKENS', 256, 384_000);
    rawSpecs = {
      default: {
        provider,
        model: modelId,
        thinkingLevel,
        ...(maxTokens !== undefined && { maxTokens }),
        ...(env.HOMEVIEW_PI_BASE_URL && { baseUrl: env.HOMEVIEW_PI_BASE_URL }),
        apiKeyEnv: 'HOMEVIEW_PI_API_KEY',
        apiKeyFile: 'homeview-pi-api-key',
      },
    };
  }

  const envContextWindow = parseOptionalInt(env.HOMEVIEW_PI_CONTEXT_WINDOW, 'HOMEVIEW_PI_CONTEXT_WINDOW', 4096, 4_000_000);
  const globalContextWindow = envContextWindow ?? fileContextWindow;

  if (env.HOMEVIEW_PI_ROUTES) {
    let parsedRoutes: unknown;
    try { parsedRoutes = JSON.parse(env.HOMEVIEW_PI_ROUTES); }
    catch { throw new Error('Invalid HOMEVIEW_PI_ROUTES JSON'); }
    rawRoutes = { ...rawRoutes, ...routesSchema.parse(parsedRoutes) };
  }

  const providerGroups = new Map<string, { baseUrl: string; models: ModelSpec[] }>();
  for (const spec of Object.values(rawSpecs)) {
    if (!spec.baseUrl) continue;
    const normalized = validateBaseUrl(spec.baseUrl, spec.provider, legacyMode);
    const group = providerGroups.get(spec.provider);
    if (group && group.baseUrl !== normalized) {
      throw new Error(`Provider "${spec.provider}" has conflicting baseUrl definitions`);
    }
    if (group) group.models.push(spec);
    else providerGroups.set(spec.provider, { baseUrl: normalized, models: [spec] });
  }

  for (const [providerId, group] of providerGroups) {
    const unique = new Map<string, ModelSpec>();
    for (const spec of group.models) unique.set(spec.model, spec);
    modelRuntime.registerProvider(providerId, {
      baseUrl: group.baseUrl,
      api: 'openai-completions',
      models: [...unique.values()].map(spec => ({
        id: spec.model,
        name: spec.model,
        input: ['text'],
        reasoning: spec.thinkingLevel !== 'off',
        contextWindow: spec.contextWindow ?? globalContextWindow ?? 32_768,
        maxTokens: spec.maxTokens ?? 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    });
  }

  // Apply configured contextWindow caps to built-in providers so Pi's auto-compaction
  // threshold and getContextUsage() enforce the pool limit across all routed models.
  const builtinProviderModels = new Map<string, Map<string, Model<Api>>>();
  const providersNeedingWindowOverride = new Set<string>();
  for (const spec of Object.values(rawSpecs)) {
    if (spec.baseUrl) continue;
    const physical = modelRuntime.getPhysicalModel(spec.provider, spec.model);
    if (!physical) continue;
    const cap = spec.contextWindow ?? globalContextWindow;
    const effectiveWindow = cap !== undefined ? Math.min(physical.contextWindow, cap) : physical.contextWindow;
    if (effectiveWindow < physical.contextWindow) providersNeedingWindowOverride.add(spec.provider);
    let group = builtinProviderModels.get(spec.provider);
    if (!group) {
      group = new Map();
      builtinProviderModels.set(spec.provider, group);
    }
    const existing = group.get(spec.model);
    const mergedWindow = existing ? Math.min(existing.contextWindow, effectiveWindow) : effectiveWindow;
    group.set(spec.model, { ...physical, contextWindow: mergedWindow });
  }
  for (const providerId of providersNeedingWindowOverride) {
    const models = [...(builtinProviderModels.get(providerId)?.values() ?? [])];
    if (!models.length) continue;
    modelRuntime.registerProvider(providerId, {
      models: models.map(({ headers: _headers, ...rest }) => rest),
    });
  }

  const distinctProviders = new Set(Object.values(rawSpecs).map(spec => spec.provider));
  const entries = new Map<string, ResolvedModel>();
  const providerKeys = new Map<string, string>();

  for (const [alias, spec] of Object.entries(rawSpecs)) {
    const allowLegacy = legacyMode || distinctProviders.size === 1 || spec.provider === env.HOMEVIEW_PI_PROVIDER;
    const key = await resolveProviderApiKey(env, spec, allowLegacy) ?? providerKeys.get(spec.provider);
    if (!key) {
      throw new Error(legacyMode
        ? 'Configure the Pi provider, model and API key'
        : `Missing API key for Pi model alias "${alias}" (${spec.provider})`);
    }
    if (!providerKeys.has(spec.provider)) {
      await modelRuntime.setRuntimeApiKey(spec.provider, key);
      providerKeys.set(spec.provider, key);
    }
    const physical = modelRuntime.getPhysicalModel(spec.provider, spec.model);
    if (!physical) {
      throw new Error(legacyMode
        ? 'Configured Pi model is unavailable'
        : `Configured Pi model "${spec.provider}/${spec.model}" for alias "${alias}" is unavailable`);
    }
    const maxTokens = spec.maxTokens ?? physical.maxTokens;
    entries.set(alias, {
      alias,
      provider: spec.provider,
      modelId: spec.model,
      model: physical,
      thinkingLevel: spec.thinkingLevel,
      maxTokens,
      apiKey: key,
      fallback: spec.fallback,
    });
  }

  checkFallbacks(entries);

  const aliases = [...entries.keys()];
  const defaultAlias = entries.has('default') ? 'default' : aliases[0]!;
  const pickRoute = (configured: string | undefined, preferred: string, fallback: string) => {
    const target = configured ?? (entries.has(preferred) ? preferred : fallback);
    if (!entries.has(target)) throw new Error(`Configured model route references unknown alias "${target}"`);
    return target;
  };
  const textAlias = pickRoute(rawRoutes.text, 'text', defaultAlias);
  const voiceAlias = pickRoute(rawRoutes.voice, 'voice', defaultAlias);
  const routes: ModelRoutes = {
    voice: voiceAlias,
    text: textAlias,
    trigger: pickRoute(rawRoutes.trigger, 'trigger', textAlias),
    subagent: pickRoute(rawRoutes.subagent, 'subagent', textAlias),
  };

  const minContextWindow = Math.min(...[...entries.values()].map(entry => entry.model.contextWindow || 32_768));
  const maxOutputTokens = Math.max(...[...entries.values()].map(entry => entry.maxTokens || 16_384));

  const findByModel = (model?: { provider: string; id: string }) =>
    model && [...entries.values()].find(entry => entry.provider === model.provider && entry.modelId === model.id);

  const resolveWorkingModel: ModelPool['resolveWorkingModel'] = hints => {
    if (hints?.alias && entries.has(hints.alias)) return entries.get(hints.alias)!;
    const matched = findByModel(hints?.model);
    if (matched) return matched;
    if (hints?.messages?.length) {
      const userText = latestTurnMetaText(hints.messages);
      if (userText) {
        const routedAlias = routeAliasFromMeta(userText, entries, routes);
        if (entries.has(routedAlias)) return entries.get(routedAlias)!;
      }
    }
    return entries.get(routes.text)!;
  };

  modelRuntime.registerVirtualModel({
    provider: 'homeview-router',
    id: 'auto',
    name: 'HomeView Model Router',
    thinkingLevels,
    contextWindow: minContextWindow,
    maxTokens: maxOutputTokens,
    input: ['text'],
    route(request: ModelRouteRequest<RouterState>) {
      const currentState = request.state;
      if (request.reason === 'direct') {
        const active = resolveWorkingModel({
          alias: currentState?.alias,
          model: request.previous?.model,
          messages: request.messages,
        });
        return { model: active.model, thinkingLevel: active.thinkingLevel, state: currentState };
      }
      if (request.reason === 'retry') {
        const failedAlias = currentState?.alias ?? findByModel(request.failed?.model)?.alias ?? defaultAlias;
        const tried = new Set<string>(currentState?.tried ?? []);
        tried.add(failedAlias);
        let candidate = entries.get(failedAlias)?.fallback;
        while (candidate && tried.has(candidate)) candidate = entries.get(candidate)?.fallback;
        const next = (candidate && entries.get(candidate)) || entries.get(failedAlias) || entries.get(defaultAlias)!;
        return {
          model: next.model,
          thinkingLevel: next.thinkingLevel,
          state: { alias: next.alias, tried: [...tried] },
        };
      }
      if (request.reason === 'continuation') {
        const sticky = (currentState?.alias && entries.get(currentState.alias))
          || findByModel(request.previous?.model)
          || entries.get(defaultAlias)!;
        return {
          model: sticky.model,
          thinkingLevel: sticky.thinkingLevel,
          state: { alias: sticky.alias, tried: currentState?.tried ?? [] },
        };
      }
      const userText = latestTurnMetaText(request.messages);
      const targetAlias = routeAliasFromMeta(userText, entries, routes);
      const target = entries.get(targetAlias) ?? entries.get(defaultAlias)!;
      return {
        model: target.model,
        thinkingLevel: target.thinkingLevel,
        state: { alias: target.alias, tried: [] },
      };
    },
  });

  const virtualModel = modelRuntime.getModel('homeview-router', 'auto');
  if (!virtualModel) throw new Error('Failed to register virtual model router');

  const resolveAlias = (alias: string) => {
    const resolved = entries.get(alias);
    if (!resolved) throw new Error(`Unknown model alias "${alias}"`);
    return resolved;
  };

  return {
    virtualModel,
    aliases,
    routes,
    minContextWindow,
    hasAlias: alias => entries.has(alias),
    resolveAlias,
    routeForTurn(turn: Turn) {
      const requested = turn.model ?? turn.trigger?.model;
      if (requested && entries.has(requested)) return entries.get(requested)!;
      if (turn.trigger) return entries.get(routes.trigger)!;
      const modes = resolveReplyModes(turn);
      if (turn.inputMode === 'speech' || modes.includes('speech')) return entries.get(routes.voice)!;
      return entries.get(routes.text)!;
    },
    routeForSubagent({ model, isTrigger }) {
      if (model && entries.has(model)) return entries.get(model)!;
      return entries.get(isTrigger ? routes.trigger : routes.subagent)!;
    },
    resolveWorkingModel,
  };
}
