export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = typeof thinkingLevels[number];

export type Catalog = {
  models: { id: string; model: string; label?: string; thinkingLevels: ThinkingLevel[] }[];
  presets: { alias: string; modelId: string; thinkingLevel: ThinkingLevel }[];
};

export type Bootstrap = Catalog & {
  principalId: string;
  browser?: boolean; runtimeAccess?: boolean;
  chatgpt?: 'connected' | 'unavailable';
  timezone: string;
  audioEnabled: boolean;
  a2ui?: { version: '1.0'; catalogId: string };
};

export function usesPlan(catalog: Catalog | null | undefined, selection: string) {
  const id = catalog?.presets.find(preset => preset.alias === selection)?.modelId ?? selection;
  return id.startsWith('chatgpt/');
}

export function levelsFor(catalog: Catalog, selection: string): ThinkingLevel[] {
  const id = catalog.presets.find(preset => preset.alias === selection)?.modelId ?? selection;
  const supported = id
    ? catalog.models.find(model => model.id === id)?.thinkingLevels ?? []
    : catalog.models.flatMap(model => model.thinkingLevels);
  return thinkingLevels.filter(level => supported.includes(level));
}

export function retainThinking(catalog: Catalog, selection: string, thinking: ThinkingLevel | '') {
  return thinking && levelsFor(catalog, selection).includes(thinking) ? thinking : '';
}

export function turnSelection(catalog: Catalog, selection: string, thinking: ThinkingLevel | '') {
  const model = catalog.presets.some(preset => preset.alias === selection)
    || catalog.models.some(model => model.id === selection) ? selection : '';
  const thinkingLevel = retainThinking(catalog, model, thinking);
  return { ...(model && { model }), ...(thinkingLevel && { thinkingLevel }) };
}
