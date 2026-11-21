import type { Runner } from './contract.js';

export const fixtureRunner: Runner = async (turn, signal) => {
  signal.throwIfAborted();
  return {
    version: 1, text: 'Fixture answer. The card uses live Surface bindings.',
    speech: 'Here are the study air readings.',
    scene: { xml: '<Scene id="agent_air" label="Air overview" tone="cyan" backdrop="ambient:study" mode="'
      + (turn.request === 'preview' ? 'pinned' : 'temporary')
      + '"><Stack gap="md"><Text role="title">Air overview</Text><Metric label="Carbon dioxide"'
      + ' value="$air.co2" unit="ppm"/><Text role="caption" bind="$air.updated_label"/></Stack></Scene>',
      ttlSeconds: 12 },
  };
};
