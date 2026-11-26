import { randomUUID } from 'node:crypto';
import type { Output, Runner } from './contract.js';
import { resolvePrincipalId, resolveReplyModes } from './turn.js';

export const fixtureRunner: Runner = async (turn, signal, onEvent) => {
  signal.throwIfAborted();
  const output: Output = turn.request === 'chat' ? { version: 1, text: 'Fixture answer.' } : {
    version: 1, text: 'Fixture answer. The card uses live Surface bindings.',
    ...((!turn.replyModes || turn.replyModes.includes('speech')) && { speech: 'Here are the living room air readings.' }),
    scene: { xml: '<Scene id="agent_air" label="Living room air overview" tone="cyan" backdrop="ambient:study" mode="'
      + (turn.request === 'preview' ? 'pinned' : 'temporary')
      + '"><Stack gap="md"><Text role="title">Living room air overview</Text><Metric label="Carbon dioxide"'
      + ' value="$air.co2" unit="ppm"/><Text role="caption" bind="$air.updated_label"/></Stack></Scene>',
      ttlSeconds: 12 },
  };
  onEvent?.({ type: 'meta', turnId: randomUUID(), principalId: resolvePrincipalId(turn),
    sessionId: turn.sessionId, replyModes: resolveReplyModes(turn) });
  onEvent?.({ type: 'status', phase: 'thinking' });
  onEvent?.({ type: 'text_delta', delta: output.text });
  if (output.scene) onEvent?.({ type: 'scene', ...output.scene });
  if (output.speech) onEvent?.({ type: 'speech_override', text: output.speech });
  return output;
};
