import { ComponentModel, DataModel, MessageProcessor, STRICT_VALIDATION, SurfaceModel } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import type { CreateSurfaceMessage, DeleteSurfaceMessage, UpdateComponentsMessage, UpdateDataModelMessage } from '@a2ui/web_core/v1_0';

export const A2UI_PROTOCOL_VERSION = '1.0';
export const A2UI_BASIC_CATALOG_ID = basicCatalog.id;
export type A2uiAgentMessage = CreateSurfaceMessage | UpdateComponentsMessage | UpdateDataModelMessage | DeleteSurfaceMessage;

const operations = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'] as const;
const maxMessages = 16;
const maxMessageBytes = 65_536;
const maxMessageDepth = 12;
const maxComponents = 128;
const maxSurfaces = 16;
const maxPrincipals = 16;
// Bound accumulated state too, including data created through JSON Pointer updates.
const maxSurfaceBytes = 4 * maxMessageBytes;
const maxDataPathDepth = 38;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype || prototype === null) return value as Record<string, unknown>;
}

// Count serialized bytes as we walk so neither a deep tree nor a large collection reaches Zod.
function jsonBoundsError(value: unknown, maxBytes: number, maxDepth: number): string | undefined {
  let remaining = maxBytes;
  const tooLarge = `JSON must fit within ${maxBytes} UTF-8 bytes`;
  function charge(bytes: number) {
    remaining -= bytes;
    return remaining < 0 ? tooLarge : undefined;
  }
  function visit(item: unknown, depth: number): string | undefined {
    if (typeof item === 'string') {
      return item.length > remaining ? tooLarge : charge(Buffer.byteLength(JSON.stringify(item)));
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) {
      return charge(JSON.stringify(item).length);
    }
    const fields = record(item);
    if (!fields && !Array.isArray(item)) return 'Expected a JSON value';
    if (depth > maxDepth) return `JSON nesting depth must be at most ${maxDepth}`;
    const error = charge(2);
    if (error) return error;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        const error = charge(i === 0 ? 0 : 1) ?? visit(item[i] ?? null, depth + 1);
        if (error) return error;
      }
    } else if (fields) {
      let separator = 1;
      for (const key in fields) {
        if (!Object.hasOwn(fields, key)) continue;
        const error = charge(separator) ?? visit(key, depth + 1) ?? visit(fields[key], depth + 1);
        if (error) return error;
        separator = 2;
      }
    }
  }
  return visit(value, 1);
}

function operationOf(message: unknown) {
  const envelope = record(message);
  if (!envelope || envelope.version !== A2UI_PROTOCOL_VERSION || Object.keys(envelope).length !== 2) return;
  return operations.find(operation => Object.hasOwn(envelope, operation));
}

type ValidationFailure = { ok: false; errors: string[] };
type ValidationSuccess = { ok: true; messages: A2uiAgentMessage[]; surfaceIds: string[] };
const invalid = (error: string): ValidationFailure => ({ ok: false, errors: [error] });

function prepareMessages(input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > maxMessages) {
    return invalid(`/messages: Expected 1–${maxMessages} messages`);
  }
  const boundsError = jsonBoundsError(input, maxMessageBytes, maxMessageDepth);
  if (boundsError) return invalid(`/messages: ${boundsError}`);

  const messages = JSON.parse(JSON.stringify(input)) as Record<string, unknown>[];
  let defaultedCatalog = false;
  for (const [i, message] of messages.entries()) {
    const path = `/messages/${i}`;
    const operation = operationOf(message);
    if (!operation) return invalid(`${path}: Expected version "1.0" and exactly one of ${operations.join(', ')}`);
    const payload = record(message[operation]);
    if (!payload) continue; // The official schema supplies the error for a malformed operation payload.
    if (payload.surfaceId === '') return invalid(`${path}/${operation}/surfaceId: Expected a non-empty surface ID`);
    if (operation === 'createSurface') {
      if (!Object.hasOwn(payload, 'catalogId')) {
        payload.catalogId = A2UI_BASIC_CATALOG_ID;
        defaultedCatalog = true;
      } else if (payload.catalogId !== A2UI_BASIC_CATALOG_ID) {
        return invalid(`${path}/createSurface/catalogId: Expected ${A2UI_BASIC_CATALOG_ID}`);
      }
    }
    if ((operation === 'createSurface' || operation === 'updateComponents') &&
      Array.isArray(payload.components) && payload.components.length > maxComponents) {
      return invalid(`${path}/${operation}/components: Expected at most ${maxComponents} components`);
    }
    if (operation === 'updateDataModel') {
      if (!Object.hasOwn(payload, 'value')) return invalid(`${path}/updateDataModel/value: Required (use null to delete)`);
      if (typeof payload.path === 'string' && payload.path.split('/').filter(Boolean).length > maxDataPathDepth) {
        return invalid(`${path}/updateDataModel/path: Expected at most ${maxDataPathDepth} path segments`);
      }
    }
  }
  if (defaultedCatalog && Buffer.byteLength(JSON.stringify(messages)) > maxMessageBytes) {
    return invalid(`/messages: JSON must fit within ${maxMessageBytes} UTF-8 bytes with the default catalog ID`);
  }
  return { ok: true, messages } as const;
}

function cloneSurface(surface: SurfaceModel) {
  const copy = new SurfaceModel(surface.id, surface.defaultCatalog, surface.availableCatalogs, surface.theme,
    surface.sendDataModel, new DataModel(surface.dataModel.get('/')), surface.rootId, surface.metadata, surface.protocolVersion);
  for (const component of surface.componentsModel.values) {
    copy.componentsModel.addComponent(new ComponentModel(component.id, component.type, structuredClone(component.properties),
      component.catalog, component.metadata));
  }
  return copy;
}

type PrincipalState = { processor: MessageProcessor; surfaces: Set<string> };

export class A2uiSessionValidator {
  private readonly principals = new Map<string, PrincipalState>();

  validate(principal: string, input: unknown): ValidationFailure | ValidationSuccess {
    const prepared = prepareMessages(input);
    if (!prepared.ok) return prepared;
    const { messages } = prepared;
    const previous = this.principals.get(principal);
    const processor: MessageProcessor = new MessageProcessor([basicCatalog], undefined, {
      version: A2UI_PROTOCOL_VERSION, validationConfig: STRICT_VALIDATION,
    });
    try {
      // Stage a bounded copy of the official model, including data values and component order.
      for (const surface of previous?.processor.getSurfaces().values() ?? []) processor.model.addSurface(cloneSurface(surface));
      const surfaces = new Set(previous?.surfaces);
      const surfaceIds = new Set<string>();
      const errors: string[] = [];
      for (const message of structuredClone(messages)) {
        const operation = operationOf(message)!;
        const surfaceId = record(message[operation])?.surfaceId;
        if (operation === 'deleteSurface' && typeof surfaceId === 'string' && !processor.getSurface(surfaceId)) {
          errors.push(`INTEGRITY_ERROR /surfaceId: Surface not found for message: ${surfaceId}`);
        }
        const diagnostics = processor.processMessagesWithErrors([message]);
        errors.push(...diagnostics.map(({ error }) => `${error.code}${error.path ? ' ' + error.path : ''}: ${error.message}`));
        if (diagnostics.length || typeof surfaceId !== 'string') continue;
        surfaceIds.add(surfaceId);
        surfaces.delete(surfaceId);
        if (processor.getSurface(surfaceId)) surfaces.add(surfaceId);
      }
      if (errors.length) return { ok: false, errors };
      while (surfaces.size > maxSurfaces) {
        const oldest = surfaces.values().next().value!;
        surfaces.delete(oldest);
        processor.model.deleteSurface(oldest);
      }
      for (const surfaceId of surfaceIds) {
        const surface = processor.getSurface(surfaceId);
        if (!surface) continue;
        const state = [surface.id, surface.dataModel.get('/'), surface.metadata ?? null,
          Array.from(surface.componentsModel.values, component => component.componentTree)];
        const error = jsonBoundsError(state, maxSurfaceBytes, maxDataPathDepth + maxMessageDepth + 1);
        if (error) return invalid(`/surfaceId: State for ${surfaceId} exceeds its limits. ${error}`);
      }
      this.principals.delete(principal);
      previous?.processor.dispose();
      if (surfaces.size) this.principals.set(principal, { processor, surfaces });
      if (this.principals.size > maxPrincipals) {
        const oldest = this.principals.keys().next().value!;
        this.principals.get(oldest)?.processor.dispose();
        this.principals.delete(oldest);
      }
      return { ok: true, messages: messages as A2uiAgentMessage[], surfaceIds: [...surfaceIds] };
    } finally {
      if (this.principals.get(principal)?.processor !== processor) processor.dispose();
    }
  }

  clear() {
    for (const { processor } of this.principals.values()) processor.dispose();
    this.principals.clear();
  }
}

export function readA2uiMessages(input: unknown): A2uiAgentMessage[] | undefined {
  const prepared = prepareMessages(input);
  if (!prepared.ok) return;
  // Persisted tool results already passed catalog validation. Replay can start with an update.
  for (const message of prepared.messages) {
    const operation = operationOf(message)!;
    const payload = record(message[operation]);
    if (typeof payload?.surfaceId !== 'string' || operation === 'updateComponents' && !Array.isArray(payload.components)) return;
  }
  return prepared.messages as A2uiAgentMessage[];
}

export function summarizeA2uiToolArgs(input: unknown): string | undefined {
  const messages = record(input)?.messages;
  if (!Array.isArray(messages) || !messages.length) return;
  const first = messages[0];
  const operation = operationOf(first);
  if (!operation) return;
  const surfaceId = record(record(first)?.[operation])?.surfaceId;
  const label = typeof surfaceId === 'string' && /^[a-z][a-z0-9_-]{0,79}$/.test(surfaceId) ? ` ${surfaceId}` : '';
  return `${operation}${label}${messages.length > 1 ? ` (+${messages.length - 1})` : ''}`;
}
