import { randomUUID } from 'node:crypto';
import { A2UI_BASIC_CATALOG_ID, type A2uiAgentMessage } from './a2ui.js';
import type { Output, Runner } from './contract.js';
import { resolveOutput } from './output-formats.js';
import { resolvePrincipalId, resolveReplyModes } from './turn.js';

const airOverview: A2uiAgentMessage = {
  version: '1.0',
  createSurface: {
    surfaceId: 'agent_air',
    catalogId: A2UI_BASIC_CATALOG_ID,
    components: [
      { id: 'root', component: 'Column', children: ['title', 'reading', 'note'] },
      { id: 'title', component: 'Text', text: '## Living room air overview' },
      { id: 'reading', component: 'Text', text: { '@path': '/reading' } },
      { id: 'note', component: 'Text', variant: 'caption', text: 'Demo reading' },
    ],
  },
};

export const fixtureRunner: Runner = async (turn, signal, onEvent) => {
  signal.throwIfAborted();
  const visual = turn.request !== 'chat' && resolveOutput(turn).formats.includes('a2ui');
  const replyModes = resolveReplyModes(turn);
  const reading = turn.state['air.co2'];
  const ppm = typeof reading?.value === 'number' ? reading.value : 620;
  const output: Output = {
    version: 1, text: 'Fixture answer.',
    ...(visual && {
      a2ui: [{ ...airOverview, createSurface: { ...airOverview.createSurface, dataModel: { reading: `CO₂ · ${ppm} ppm` } } }],
      ...(replyModes.includes('speech') && { speech: 'Here are the living room air readings.' }),
    }),
  };
  onEvent?.({ type: 'meta', turnId: randomUUID(), principalId: resolvePrincipalId(turn),
    sessionId: turn.sessionId, replyModes });
  onEvent?.({ type: 'status', phase: 'thinking' });
  onEvent?.({ type: 'text_delta', delta: output.text });
  if (output.a2ui) onEvent?.({ type: 'a2ui', messages: output.a2ui });
  if (output.speech) onEvent?.({ type: 'speech_override', text: output.speech });
  return output;
};
