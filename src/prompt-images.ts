import type { ImageContent } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { fitImage } from '@earendil-works/pi-durable/images/fit';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import { imageLimits } from '@earendil-works/pi-durable/tools';
import type { Turn } from './contract.js';
import type { ResolvedModel } from './models.js';
import { AgentTurnError } from './turn.js';

// One lazy worker reuses its decoder for a batch and releases WASM memory when idle.
const processor = createNodePiImages({ idleMs: 1000 });

export async function preparePromptImages(input: NonNullable<Turn['images']>, model: ResolvedModel['model'],
  signal: AbortSignal) {
  const limits = imageLimits(model);
  const images: ImageContent[] = [];
  const notes: string[] = [];
  for (const { bytes, mimeType } of input) {
    signal.throwIfAborted();
    const result = await fitImage(bytes, mimeType, limits, await processor);
    signal.throwIfAborted();
    if (result.kind === 'omitted') throw new AgentTurnError('model_error', 'Invalid image attachment');
    images.push(result.image);
    if (result.notes.length) notes.push(`Image ${images.length}: ${result.notes.join(' ')}`);
  }
  return { images, notes };
}

// Pi's auto-resize setting also covers tool results. Skip its full-resolution
// decoder only during prompt preparation, restoring it before inference starts.
export async function promptWithImages(session: Pick<AgentSession, 'settingsManager' | 'prompt'>, text: string, images: ImageContent[],
  onPrepared: () => void) {
  const settings = session.settingsManager;
  const autoResize = settings.getImageAutoResize();
  let restored = false;
  const restore = () => {
    if (!restored) settings.applyOverrides({ images: { autoResize } });
    restored = true;
  };
  settings.applyOverrides({ images: { autoResize: false } });
  try {
    await session.prompt(text, {
      images, expandPromptTemplates: false,
      preflightResult() {
        restore();
        onPrepared();
      },
    });
  } finally {
    restore();
  }
}
