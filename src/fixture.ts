import type { Runner } from './contract.js';

export const fixtureRunner: Runner = async (turn, signal) => {
  signal.throwIfAborted();
  if (turn.request === 'chat') return { version: 1, text: 'Fixture answer.' };
  return {
    version: 1, text: 'Fixture answer. The card uses live Surface bindings.',
    ...((!turn.replyModes || turn.replyModes.includes('speech')) && { speech: 'Here are the living room air readings.' }),
    scene: { xml: '<Scene id="agent_air" label="Living room air overview" tone="cyan" backdrop="ambient:study" mode="'
      + (turn.request === 'preview' ? 'pinned' : 'temporary')
      + '"><Stack gap="md"><Text role="title">Living room air overview</Text><Metric label="Carbon dioxide"'
      + ' value="$air.co2" unit="ppm"/><Text role="caption" bind="$air.updated_label"/></Stack></Scene>',
      ttlSeconds: 12 },
  };
};
