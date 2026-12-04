import { MessageProcessor, STRICT_VALIDATION, type ActionPayload, type SurfaceModel } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import type { WebComponentImplementation } from '@a2ui/web_core/universal';
import type { A2uiActionMessage, Message } from './api.ts';

const operations = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function sameMessage(previous: unknown, next: unknown) {
  if (previous === next) return true;
  // The terminal event may contain independently parsed copies of the live messages.
  try { return JSON.stringify(previous) === JSON.stringify(next); }
  catch { return false; }
}

function actionEnvelope({ name, surfaceId, sourceComponentId, timestamp, context, userMessage }: ActionPayload): A2uiActionMessage {
  return { version: '1.0', action: { name, surfaceId, sourceComponentId, timestamp, context,
    ...(userMessage !== undefined && { userMessage }) } };
}

type TranscriptMessage = Pick<Message, 'id' | 'role'> & { a2ui?: unknown };
type Batch = { id: string; messages: readonly unknown[] };
export type A2uiSurfaceModel = SurfaceModel<WebComponentImplementation>;
export type A2uiSurfaces = ReadonlyMap<string, readonly A2uiSurfaceModel[]>;

export class A2uiStore {
  private readonly processor;
  private readonly owners = new Map<string, string>();
  private applied: Batch[] = [];
  private surfaces: A2uiSurfaces = new Map();

  constructor(onAction: (action: A2uiActionMessage) => void) {
    this.processor = new MessageProcessor([basicCatalog], action => onAction(actionEnvelope(action)), {
      version: '1.0', validationConfig: STRICT_VALIDATION, reportErrorsOnly: true,
    });
  }

  sync(transcript: readonly TranscriptMessage[]): A2uiSurfaces {
    const batches: Batch[] = [];
    const seen = new Set<string>();
    for (const { id, role, a2ui } of transcript) {
      if (role !== 'assistant' || !Array.isArray(a2ui) || !a2ui.length || seen.has(id)) continue;
      seen.add(id);
      batches.push({ id, messages: a2ui });
    }

    const extendsLog = this.applied.every(({ id, messages }, index) => {
      const next = batches[index];
      if (next?.id !== id) return false;
      if (next.messages === messages) return true;
      const canGrow = index === this.applied.length - 1;
      return (canGrow ? messages.length <= next.messages.length : messages.length === next.messages.length)
        && messages.every((message, offset) => sameMessage(message, next.messages[offset]));
    });

    let changed = false;
    if (!extendsLog) {
      // Pagination can supply a create that predates updates we have already received.
      changed = this.owners.size > 0;
      for (const id of this.owners.keys()) this.processor.model.deleteSurface(id);
      this.owners.clear();
      this.applied = [];
    }

    for (let index = Math.max(0, this.applied.length - 1); index < batches.length; index++) {
      const { id, messages } = batches[index];
      const start = this.applied[index]?.messages.length ?? 0;
      for (let offset = start; offset < messages.length; offset++) {
        changed = this.apply(id, messages[offset]) || changed;
      }
    }
    this.applied = batches;

    if (changed) {
      const surfaces = new Map<string, A2uiSurfaceModel[]>();
      for (const [id, owner] of this.owners) {
        const surface = this.processor.getSurface(id);
        if (!surface) continue;
        const owned = surfaces.get(owner);
        if (owned) owned.push(surface);
        else surfaces.set(owner, [surface]);
      }
      this.surfaces = surfaces;
    }
    return this.surfaces;
  }

  private apply(owner: string, message: unknown) {
    const envelope = record(message);
    if (envelope?.version !== '1.0' || Object.keys(envelope).length !== 2) return false;
    const operation = operations.find(key => Object.hasOwn(envelope, key));
    const payload = operation ? record(envelope[operation]) : undefined;
    if (!payload || (operation === 'updateDataModel' && !Object.hasOwn(payload, 'value'))) return false;
    const id = payload.surfaceId;
    if (typeof id !== 'string' || !id) return false;
    const before = this.processor.getSurface(id);
    try {
      // Bindings can mutate model data. Keep replay inputs independent of the live model.
      this.processor.processMessagesWithErrors([structuredClone(message)]);
    } catch { /* Discard an unreadable message and continue the conversation. */ }
    const after = this.processor.getSurface(id);
    if (after === before) return false;
    if (after) this.owners.set(id, owner);
    else this.owners.delete(id);
    return true;
  }

  dispose() {
    this.processor.dispose();
    this.applied = [];
    this.owners.clear();
    this.surfaces = new Map();
  }
}
