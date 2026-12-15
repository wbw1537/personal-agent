import { readFile } from 'node:fs/promises';
import { getSupportedThinkingLevels, type Api, type Model, type ModelThinkingLevel } from '@earendil-works/pi-ai';
import type { ModelRouteRequest, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { modelAliasPattern, thinkingLevelInput, thinkingLevels, type Turn } from './contract.js';
import { credential } from './credentials.js';
import { ModelSelectionError, resolveReplyModes, splitTurnEnvelope } from './turn.js';

const flashContextWindow = 268_000;

const aliasSchema = z.string().regex(modelAliasPattern, 'Invalid model alias');
const physicalSpecSchema = z.strictObject({
  provider: z.string().trim().min(1).max(80),
  model: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(160).optional(),
  thinkingLevels: z.array(thinkingLevelInput).min(1).max(thinkingLevels.length).optional(),
  maxTokens: z.number().int().min(256).max(384_000).optional(),
  contextWindow: z.number().int().min(4096).max(4_000_000).optional(),
  baseUrl: z.string().trim().min(1).max(512).optional(),
  apiKeyEnv: z.string().trim().min(1).max(128).optional(),
  apiKeyFile: z.string().trim().min(1).max(128).optional(),
});
const modelSpecSchema = physicalSpecSchema.extend({
  thinkingLevel: thinkingLevelInput.default('off'),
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

const modelsContainerSchema = z.strictObject({
  contextWindow: z.number().int().min(4096).max(4_000_000).optional(),
  models: modelsMapSchema,
  routes: routesSchema.optional(),
  catalog: z.array(physicalSpecSchema).optional(),
});
const modelsFileSchema = z.union([modelsContainerSchema, modelsMapSchema.transform(models => ({ models }))]);

type PhysicalSpec = z.infer<typeof physicalSpecSchema>;
type ModelSpec = z.infer<typeof modelSpecSchema>;
export type ModelRoutes = { voice: string; text: string; trigger: string; subagent: string };
export type CatalogModel = {
  id: string; provider: string; model: string; label?: string; reasoning: boolean;
  thinkingLevels: ModelThinkingLevel[]; contextWindow: number; maxTokens: number;
};
export type ModelPreset = { alias: string; modelId: string; thinkingLevel: ModelThinkingLevel; fallback?: string };
export type PhysicalModel = { catalog: CatalogModel; model: Model<Api>; apiKey: string };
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

export type RouterState = { alias: string; thinkingLevel?: ModelThinkingLevel; tried?: string[] };

// A managed provider owns its catalog and credentials. The pool owns alias
// resolution, which principals may select a model, and automatic routing.
export interface ManagedProvider {
  id: string;
  configure(slugs: string[], contextWindow?: number): Promise<void>;
  discover(force?: boolean): Promise<PhysicalModel[]>;
  run<T>(id: string, task: () => T): T;
}

export interface ModelPool {
  restrictedId(selection?: string): string | undefined;
  runSelected<T>(selection: string, authorized: boolean, task: () => T): T;
  ownerCatalog(force?: boolean): Promise<{ models: CatalogModel[]; presets: ModelPreset[] }>;
  readonly virtualModel: Model<Api>;
  readonly backgroundModel: Model<Api>;
  readonly aliases: readonly string[];
  readonly catalog: readonly CatalogModel[];
  readonly presets: readonly ModelPreset[];
  readonly routes: Readonly<ModelRoutes>;
  readonly minContextWindow: number;
  hasAlias(alias: string): boolean;
  resolveAlias(alias: string): ResolvedModel;
  select(model: string, thinkingLevel?: ModelThinkingLevel): ResolvedModel;
  withThinkingLevel(target: ResolvedModel, thinkingLevel?: ModelThinkingLevel): ResolvedModel;
  routeForTurn(turn: Turn): ResolvedModel;
  routeForSubagent(options: { model?: string; isTrigger?: boolean }): ResolvedModel;
  resolveWorkingModel(hints?: {
    state?: RouterState;
    model?: { provider: string; id: string };
    messages?: readonly ModelRouteRequest['messages'][number][];
    turnModel?: ResolvedModel;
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

async function resolveProviderApiKey(env: NodeJS.ProcessEnv, spec: PhysicalSpec, allowLegacyFallback: boolean) {
  const specific = await credential(
    env,
    spec.apiKeyEnv ?? defaultKeyEnv(spec.provider),
    spec.apiKeyFile ?? defaultKeyFile(spec.provider),
  );
  if (specific) return specific;
  if (allowLegacyFallback) return credential(env, 'HOMEVIEW_PI_API_KEY', 'homeview-pi-api-key');
}

function parseOptionalInt(value: string | undefined, name: string, min: number, max: number) {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid ${name}, expected integer from ${min} to ${max}`);
  }
  return parsed;
}

function latestTurnMeta(messages: readonly ModelRouteRequest['messages'][number][]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    const text = typeof message.content === 'string'
      ? message.content
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
    if (text.startsWith('<turn_meta>\n')) return splitTurnEnvelope(text).meta;
  }
}

function defaultThinkingLevel(levels: readonly ModelThinkingLevel[], preferred: ModelThinkingLevel = 'off') {
  const index = thinkingLevels.indexOf(preferred);
  return thinkingLevels.slice(index).find(level => levels.includes(level)) ?? levels.at(-1) ?? 'off';
}

const physicalId = (spec: PhysicalSpec) => `${spec.provider}/${spec.model}`;

export async function loadModelPool(env: NodeJS.ProcessEnv, modelRuntime: ModelRuntime, providers: ManagedProvider[] = []): Promise<ModelPool> {
  let rawSpecs: Record<string, ModelSpec>;
  let rawCatalog: PhysicalSpec[] = [];
  let rawRoutes: z.infer<typeof routesSchema> = {};
  let fileContextWindow: number | undefined;
  const legacyMode = !env.HOMEVIEW_PI_MODELS && !env.HOMEVIEW_PI_MODELS_FILE;

  if (!legacyMode) {
    const source = env.HOMEVIEW_PI_MODELS || await readFile(env.HOMEVIEW_PI_MODELS_FILE!, 'utf8');
    let parsedJson: unknown;
    try { parsedJson = JSON.parse(source); }
    catch { throw new Error('Invalid HOMEVIEW_PI_MODELS JSON'); }
    const parsed = modelsFileSchema.parse(parsedJson);
    rawSpecs = parsed.models;
    if ('routes' in parsed) rawRoutes = parsed.routes ?? {};
    if ('catalog' in parsed) rawCatalog = parsed.catalog ?? [];
    if ('contextWindow' in parsed) fileContextWindow = parsed.contextWindow;
  } else {
    const provider = env.HOMEVIEW_PI_PROVIDER;
    const model = env.HOMEVIEW_PI_MODEL;
    if (!provider || !model) throw new Error('Configure the Pi provider, model and API key');
    rawSpecs = {
      default: {
        provider, model,
        thinkingLevel: thinkingLevelInput.parse(env.HOMEVIEW_PI_THINKING_LEVEL || 'off'),
        maxTokens: parseOptionalInt(env.HOMEVIEW_PI_MAX_TOKENS, 'HOMEVIEW_PI_MAX_TOKENS', 256, 384_000),
        baseUrl: env.HOMEVIEW_PI_BASE_URL || undefined,
        apiKeyEnv: 'HOMEVIEW_PI_API_KEY',
        apiKeyFile: 'homeview-pi-api-key',
      },
    };
  }

  if (env.HOMEVIEW_PI_ROUTES) {
    let parsedRoutes: unknown;
    try { parsedRoutes = JSON.parse(env.HOMEVIEW_PI_ROUTES); }
    catch { throw new Error('Invalid HOMEVIEW_PI_ROUTES JSON'); }
    rawRoutes = { ...rawRoutes, ...routesSchema.parse(parsedRoutes) };
  }

  const globalWindow = parseOptionalInt(env.HOMEVIEW_PI_CONTEXT_WINDOW, 'HOMEVIEW_PI_CONTEXT_WINDOW', 4096, 4_000_000)
    ?? fileContextWindow;
  const groups = new Map<string, { catalog?: PhysicalSpec; presets: ModelSpec[] }>();
  for (const spec of rawCatalog) {
    const id = physicalId(spec);
    const group = groups.get(id);
    groups.set(id, { catalog: { ...group?.catalog, ...spec }, presets: [] });
  }
  for (const spec of Object.values(rawSpecs)) {
    const id = physicalId(spec);
    const group = groups.get(id) ?? { presets: [] };
    group.presets.push(spec);
    groups.set(id, group);
  }

  const managedProviders = new Map(providers.map(provider => [provider.id, provider]));
  const managed = (spec: PhysicalSpec) => managedProviders.has(spec.provider);
  for (const provider of providers) {
    const slugs: string[] = [];
    for (const { catalog, presets } of groups.values()) {
      const spec = (catalog ?? presets[0])!;
      if (spec.provider !== provider.id) continue;
      for (const item of [...(catalog ? [catalog] : []), ...presets]) {
        if (item.baseUrl || item.apiKeyFile || item.apiKeyEnv || item.maxTokens || item.contextWindow) {
          throw Error(provider.id + ' manages its own endpoint, credentials and model limits');
        }
      }
      slugs.push(spec.model);
    }
    await provider.configure(slugs, globalWindow);
  }
  const endpoints = new Map<string, string>();
  for (const spec of [...rawCatalog, ...Object.values(rawSpecs)]) {
    if (!spec.baseUrl) continue;
    const address = validateBaseUrl(spec.baseUrl, spec.provider, legacyMode);
    if (endpoints.has(spec.provider) && endpoints.get(spec.provider) !== address) {
      throw new Error(`Provider "${spec.provider}" has conflicting baseUrl definitions`);
    }
    endpoints.set(spec.provider, address);
  }

  const configurations = new Map<string, {
    spec: PhysicalSpec; levels?: ModelThinkingLevel[]; label?: string;
  }>();
  const providerModels = new Map<string, Array<Omit<Model<Api>, 'headers' | 'provider' | 'baseUrl'>>>();
  const providersNeedingRegistration = new Set<string>();
  for (const [id, { catalog, presets }] of groups) {
    const spec = (catalog ?? presets[0])!;
    if (managed(spec)) {
      configurations.set(id, { spec, label: spec.label, levels: spec.thinkingLevels });
      continue;
    }
    const fallbackWindow = globalWindow ?? (id === 'deepseek/deepseek-flash' ? flashContextWindow : undefined);
    const existing = modelRuntime.getPhysicalModel(spec.provider, spec.model);
    const custom = Boolean(catalog?.baseUrl || presets.some(preset => preset.baseUrl) || !existing && endpoints.has(spec.provider));
    if (!custom && !existing) {
      throw new Error(legacyMode ? 'Configured Pi model is unavailable' : `Configured Pi model "${id}" is unavailable`);
    }
    const requestedLevels = catalog?.thinkingLevels ?? presets.find(preset => preset.thinkingLevels)?.thinkingLevels;
    const label = catalog?.label ?? presets.find(preset => preset.label)?.label;
    const baseWindow = custom ? 32_768 : existing!.contextWindow;
    const defaultWindow = fallbackWindow ?? baseWindow;
    const cap = catalog?.contextWindow ?? (presets.length
      ? Math.min(...presets.map(preset => preset.contextWindow ?? defaultWindow)) : defaultWindow);
    const baseMaxTokens = custom ? 16_384 : existing!.maxTokens;
    const maxTokens = catalog?.maxTokens ?? (presets.length
      ? Math.max(...presets.map(preset => preset.maxTokens ?? baseMaxTokens)) : baseMaxTokens);
    configurations.set(id, { spec, levels: requestedLevels, label });
    let model: Omit<Model<Api>, 'headers' | 'provider' | 'baseUrl'>;
    if (custom) {
      const reasoning = Boolean(requestedLevels?.some(level => level !== 'off')
        || presets.some(preset => preset.thinkingLevel !== 'off'));
      model = {
        api: 'openai-completions',
        id: spec.model, name: label ?? spec.model, input: ['text'], reasoning, contextWindow: cap, maxTokens,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        thinkingLevelMap: {
          ...(requestedLevels?.includes('xhigh') && { xhigh: 'xhigh' }),
          ...(requestedLevels?.includes('max') && { max: 'max' }),
        },
      };
      providersNeedingRegistration.add(spec.provider);
    } else {
      const { headers: _headers, ...builtin } = existing!;
      model = { ...builtin, contextWindow: Math.min(baseWindow, cap), maxTokens };
      if (model.contextWindow !== baseWindow || maxTokens !== existing!.maxTokens) providersNeedingRegistration.add(spec.provider);
    }
    const models = providerModels.get(spec.provider) ?? [];
    models.push(model);
    providerModels.set(spec.provider, models);
  }
  for (const provider of providersNeedingRegistration) {
    const baseUrl = endpoints.get(provider);
    modelRuntime.registerProvider(provider, {
      ...(baseUrl && { baseUrl, api: 'openai-completions' }),
      models: providerModels.get(provider)!,
    });
  }

  const physical = new Map<string, PhysicalModel>();
  const providerKeys = new Map<string, string>();
  const keys = new Map<PhysicalSpec, string>();
  for (const spec of [...Object.values(rawSpecs), ...rawCatalog]) {
    if (managed(spec)) continue;
    const allowLegacy = legacyMode || providerModels.size === 1 || spec.provider === env.HOMEVIEW_PI_PROVIDER;
    const key = await resolveProviderApiKey(env, spec, allowLegacy);
    if (!key) continue;
    keys.set(spec, key);
    if (!providerKeys.has(spec.provider)) {
      await modelRuntime.setRuntimeApiKey(spec.provider, key);
      providerKeys.set(spec.provider, key);
    }
  }
  const catalogKeys = new Map<string, string>();
  for (const spec of rawCatalog) {
    const key = keys.get(spec);
    if (key) catalogKeys.set(physicalId(spec), key);
  }
  for (const [id, { spec, levels, label }] of configurations) {
    const { provider, model: modelId } = spec;
    const apiKey = managed(spec) ? '' : catalogKeys.get(id) ?? keys.get(spec) ?? providerKeys.get(provider);
    if (apiKey === undefined) throw new Error(legacyMode ? 'Configure the Pi provider, model and API key' : `Missing API key for Pi model "${id}"`);
    const model = modelRuntime.getPhysicalModel(provider, modelId)!;
    if (!model) throw Error('Provider did not register configured model ' + id);
    const supported = getSupportedThinkingLevels(model);
    const allowed = model.reasoning && levels ? supported.filter(level => levels.includes(level)) : supported;
    if (!allowed.length || model.reasoning && levels?.some(level => !supported.includes(level))) {
      throw new Error(`Unsupported configured thinking level for Pi model "${id}"`);
    }
    physical.set(id, { model, apiKey, catalog: {
      id, provider, model: modelId, ...(label && { label }), reasoning: model.reasoning, thinkingLevels: allowed,
      contextWindow: model.contextWindow, maxTokens: model.maxTokens,
    } });
  }

  const entries = new Map<string, ResolvedModel>();
  const presets: ModelPreset[] = [];
  for (const [alias, spec] of Object.entries(rawSpecs)) {
    const id = physicalId(spec);
    const target = physical.get(id)!;
    const thinkingLevel = defaultThinkingLevel(target.catalog.thinkingLevels, spec.thinkingLevel);
    const fallback = spec.fallback;
    if (fallback === alias) throw new Error(`Model alias "${alias}" cannot fall back to itself`);
    if (fallback && !Object.hasOwn(rawSpecs, fallback)) throw new Error(`Model alias "${alias}" references unknown fallback "${fallback}"`);
    presets.push({ alias, modelId: id, thinkingLevel, ...(fallback && { fallback }) });
    entries.set(alias, {
      alias, model: target.model, provider: spec.provider, modelId: spec.model, thinkingLevel,
      maxTokens: spec.maxTokens ?? target.model.maxTokens, fallback,
      apiKey: keys.get(spec) ?? target.apiKey,
    });
  }

  // Resolve policy on the physical identity, including aliases and role defaults.
  const restrictedId = (selection?: string) => {
    if (!selection) return;
    const target = entries.get(selection);
    const id = target ? target.provider + '/' + target.modelId : selection;
    const slash = id.indexOf('/');
    return slash > 0 && managedProviders.has(id.slice(0, slash)) ? id : undefined;
  };
  for (const entry of entries.values()) {
    if (entry.fallback && (restrictedId(entry.alias) || restrictedId(entry.fallback))) {
      throw Error('Subscription models require explicit selection and cannot use fallback');
    }
  }
  const aliases = [...entries.keys()];
  const defaultAlias = entries.has('default') ? 'default' : aliases[0]!;
  const pickRoute = (configured: string | undefined, preferred: string, fallback: string) => {
    const target = configured ?? (entries.has(preferred) ? preferred : fallback);
    if (!entries.has(target)) throw new Error(`Configured model route references unknown alias "${target}"`);
    return target;
  };
  const textAlias = pickRoute(rawRoutes.text, 'text', defaultAlias);
  const routes: ModelRoutes = {
    voice: pickRoute(rawRoutes.voice, 'voice', textAlias),
    text: textAlias,
    trigger: pickRoute(rawRoutes.trigger, 'trigger', textAlias),
    subagent: pickRoute(rawRoutes.subagent, 'subagent', textAlias),
  };
  for (const name of ['text', 'trigger', 'subagent'] as const) {
    if (routes[name] === 'heavy') throw new Error(`The heavy model cannot be the default ${name} route`);
  }

  if (Object.values(routes).some(route => restrictedId(route))) {
    throw Error('Subscription models cannot be automatic routes');
  }
  const resolveAlias = (alias: string) => {
    const resolved = entries.get(alias);
    if (!resolved) throw new ModelSelectionError('Unknown model');
    return resolved;
  };
  const textModel = resolveAlias(routes.text);
  const fromPhysical = (target: PhysicalModel): ResolvedModel => ({
    alias: target.catalog.id, provider: target.catalog.provider, modelId: target.catalog.model,
    model: target.model, thinkingLevel: defaultThinkingLevel(target.catalog.thinkingLevels),
    maxTokens: target.model.maxTokens, apiKey: target.apiKey,
  });
  const lookup = (selection: string | undefined) => {
    if (!selection) return;
    const target = physical.get(selection);
    return target ? fromPhysical(target) : entries.get(selection);
  };
  const withThinkingLevel = (target: ResolvedModel, level?: ModelThinkingLevel) => {
    if (level === undefined || level === target.thinkingLevel) return target;
    const supported = physical.get(`${target.provider}/${target.modelId}`)!.catalog.thinkingLevels;
    if (!supported.includes(level)) throw new ModelSelectionError('Unsupported thinking level for model');
    return { ...target, thinkingLevel: level };
  };
  const select = (selection: string, level?: ModelThinkingLevel) => {
    const target = lookup(selection);
    if (!target) throw new ModelSelectionError('Unknown model');
    return withThinkingLevel(target, level);
  };
  const fromMeta = (meta: Record<string, string> | undefined) => {
    if (!meta) return;
    const defaults = meta.kind === 'trigger' ? routes.trigger : meta.kind === 'subagent' ? routes.subagent
      : meta.input_mode === 'speech' || meta.reply_modes?.split(',').includes('speech') ? routes.voice : routes.text;
    const selection = meta.model_id ?? meta.model_alias;
    const target = restrictedId(selection) ? select(selection!) : lookup(selection) ?? resolveAlias(defaults);
    const level = thinkingLevelInput.safeParse(meta.thinking_level);
    if (level.success && physical.get(`${target.provider}/${target.modelId}`)!.catalog.thinkingLevels.includes(level.data)) {
      return withThinkingLevel(target, level.data);
    }
    return target;
  };
  const fromState = (state?: RouterState) => {
    const target = lookup(state?.alias);
    if (!target) return;
    const level = state?.thinkingLevel;
    return level && physical.get(`${target.provider}/${target.modelId}`)!.catalog.thinkingLevels.includes(level)
      ? withThinkingLevel(target, level) : target;
  };
  const findByModel = (model?: { provider: string; id: string }) => {
    if (!model) return;
    const matches = [...entries.values()].filter(entry => entry.provider === model.provider && entry.modelId === model.id);
    if (matches.length === 1) return matches[0];
    if (!matches.length) return lookup(`${model.provider}/${model.id}`);
  };
  const resolveWorkingModel: ModelPool['resolveWorkingModel'] = hints => fromState(hints?.state)
    ?? fromMeta(hints?.messages && latestTurnMeta(hints.messages))
    ?? hints?.turnModel ?? findByModel(hints?.model) ?? textModel;

  const autoAliases = new Set([routes.text, routes.voice, routes.trigger]);
  const autoModels = [...entries.values()].filter(entry => autoAliases.has(entry.alias)
    || !restrictedId(entry.alias) && entry.alias !== 'heavy' && entry.provider === textModel.provider);
  const allModels = [...physical.values()].map(fromPhysical);
  const contextWindow = (models: readonly ResolvedModel[]) => Math.min(...models.map(entry => entry.model.contextWindow));
  const minContextWindow = contextWindow(autoModels);
  function registerRouter(id: string, foreground: boolean) {
    const provider = 'homeview-router';
    modelRuntime.registerVirtualModel({
      provider, id, name: 'HomeView Model Router', thinkingLevels,
      contextWindow: foreground ? minContextWindow : contextWindow(allModels),
      maxTokens: Math.max(...allModels.map(entry => entry.maxTokens)),
      input: ['text'],
      route(request: ModelRouteRequest<RouterState>) {
        const meta = latestTurnMeta(request.messages);
        const active = request.reason === 'user' ? fromMeta(meta) ?? textModel : resolveWorkingModel({
          state: request.state, model: request.failed?.model ?? request.previous?.model, messages: request.messages,
        });
        const tried = new Set(request.reason === 'user' ? undefined : request.state?.tried);
        let next = active;
        if (request.reason === 'retry') {
          tried.add(active.alias);
          const visited = new Set<string>();
          let fallback = active.fallback;
          while (fallback && !visited.has(fallback)) {
            visited.add(fallback);
            const candidate = resolveAlias(fallback);
            if (!tried.has(fallback) && (fallback !== 'heavy' || meta?.model_alias === 'heavy')
              && (!foreground || candidate.provider === active.provider)) {
              next = candidate;
              break;
            }
            fallback = candidate.fallback;
          }
        }
        return {
          model: next.model, thinkingLevel: next.thinkingLevel,
          state: request.reason === 'direct' ? request.state : { alias: next.alias, thinkingLevel: next.thinkingLevel, tried: [...tried] },
        };
      },
    });
    const model = modelRuntime.getModel(provider, id);
    if (!model) throw new Error('Failed to register virtual model router');
    return model;
  }

  const catalog = [...physical.values()].map(target => target.catalog).filter(item => !restrictedId(item.id));
  const visiblePresets = (models: CatalogModel[]) => {
    const visible = new Set(models.map(item => item.id));
    return presets.filter(preset => visible.has(preset.modelId));
  };
  return {
    restrictedId,
    runSelected(selection, authorized, task) {
      const id = restrictedId(selection);
      if (!id) return task();
      if (!authorized) throw new ModelSelectionError('Unknown model');
      return managedProviders.get(id.split('/')[0]!)!.run(id, task);
    },
    async ownerCatalog(force) {
      const models = [...catalog];
      for (const provider of providers) {
        const discovered = await provider.discover(force);
        for (const [id, item] of physical) {
          if (item.catalog.provider === provider.id && !groups.has(id)) physical.delete(id);
        }
        for (const item of discovered) {
          const id = item.catalog.id;
          if (!groups.has(id)) physical.set(id, item);
          models.push(physical.get(id)!.catalog);
        }
      }
      return { models, presets: visiblePresets(models) };
    },
    virtualModel: registerRouter('auto', true), backgroundModel: registerRouter('background', false),
    aliases, presets: visiblePresets(catalog), catalog, routes, minContextWindow,
    hasAlias: alias => entries.has(alias),
    resolveAlias, select, withThinkingLevel, resolveWorkingModel,
    routeForTurn(turn: Turn) {
      const defaultRoute = turn.trigger ? routes.trigger
        : turn.inputMode === 'speech' || resolveReplyModes(turn).includes('speech') ? routes.voice : routes.text;
      return select(turn.model ?? turn.trigger?.model ?? defaultRoute, turn.thinkingLevel);
    },
    routeForSubagent({ model, isTrigger }) {
      return (model && entries.get(model)) || resolveAlias(isTrigger ? routes.trigger : routes.subagent);
    },
  };
}
