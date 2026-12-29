import { randomBytes } from 'node:crypto';
import type { ContextEvent, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { createMcpToolName, normalizeMcpInputSchema, type Tool } from '@earendil-works/pi-mcp';
import { scopeEmailTool } from './email-mcp.js';
import { DiscoveryFailure, type scan } from './mcp-discovery.js';

const opaque = () => randomBytes(12).toString('base64url');
const encode = (value: object) => JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
const identifier = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const sensitiveField = /^(?:__proto__|constructor|prototype|instructions|auth)$|authorization|bearer|pass(?:word|wd|phrase)|secret|cookie|(?:api|access|private)[-_.]?key|token|credential/i;
const sensitive = /(?:-----BEGIN |\b[a-z]+:\/\/|(?:authorization|bearer|pass(?:word|wd|phrase)|secret|cookie|api[-_]?key|token|credentials?|private[-_]?key)["']?(?:\s*[=:]|\s+\S)|\b(?:sk-[\w-]{8,}|gh[pousr]_\w{8,}|github_pat_\w+|xox[baprs]-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\da-f]{32,})\b)/i;
const unsafe = /(?:<[^>]*>|ignore\s+(?:all\s+|any\s+)?(?:prior|previous|above)|system\s+prompt|(?:developer|system)\s+(?:message|instructions)|忽略.{0,8}(?:指令|提示))/i;
const schemaKeys = new Set(['type', 'title', 'description', 'properties', 'required', 'items', 'additionalProperties',
  'enum', 'const', 'anyOf', 'oneOf', 'allOf', 'not', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'uniqueItems', 'multipleOf', 'format', 'pattern', '$defs', '$ref']);

type Contract = { name: string; siteAllowed: boolean; description?: string; inputSchema?: unknown; outputSchema?: unknown; partial: boolean };
type Projection = { tools: Contract[]; omitted: number };
export type CaptureOffered = (projection: Projection) => void;

// Neither the normal connection nor a retained generation owns a diagnostic copy.
export async function captureOffered(capture: CaptureOffered, result: Awaited<ReturnType<typeof scan>>,
  server: string, secrets: string[], site?: string[]) {
  try { capture(projectOffered(server, result.offered, secrets, site)); }
  catch {
    await result.client.close().catch(() => {});
    throw new DiscoveryFailure('catalog', 'invalid_projection');
  }
}

// Project before the site filter. Never pass raw tools, auth or upstream cursors to the turn.
function projectOffered(server: string, offered: readonly Tool[], secrets: string[], site?: string[]): Projection {
  const tools: Contract[] = [];
  const secret = (value: string) => secrets.some(s => s && value.includes(s)) || sensitive.test(value);
  const field = (value: string) => identifier.test(value) && !sensitiveField.test(value) && !secret(value);
  let remaining = 2 * 1024 * 1024;
  for (const raw of offered) {
    const { name } = raw;
    if (!identifier.test(name) || secret(name)) continue;
    const item: Contract = { name, siteAllowed: !site || site.includes(name), partial: false };
    const omit = () => { item.partial = true; return undefined; };
    let nodes = 512;
    function project(value: unknown, depth = 0, keyword?: string): unknown {
      if (--nodes < 0 || depth > 12) return omit();
      if (typeof value === 'string') {
        if (value.length > 2000 || keyword === 'required' && !field(value)) return omit();
        const text = value.replace(controls, ' ');
        if (secret(text) || unsafe.test(text)) return omit();
        if (text !== value) {
          item.partial = true;
          const compact = value.replace(controls, '');
          if (secret(compact) || unsafe.test(compact)) return omit();
        }
        return text;
      }
      if (!value || typeof value !== 'object') return value;
      if (Array.isArray(value)) {
        if (value.length > 80) omit();
        return value.slice(0, 80).map(entry => project(entry, depth + 1, keyword)).filter(entry => entry !== undefined);
      }
      const result: Record<string, unknown> = Object.create(null);
      const keys = keyword === 'properties' || keyword === '$defs';
      for (const [k, v] of Object.entries(value)) {
        if (nodes <= 0) { omit(); break; }
        if (keys ? !field(k)
          : !schemaKeys.has(k) || (k === '$ref' && !(typeof v === 'string' && v.startsWith('#/')))) {
          omit();
          continue;
        }
        result[k] = project(v, depth + 1, keys ? undefined : k);
      }
      return result;
    }
    let description = raw.description;
    let input: unknown = raw.inputSchema;
    if (server === 'email') {
      const scoped = scopeEmailTool({ name: createMcpToolName(server, name), description: description ?? '',
        parameters: normalizeMcpInputSchema(raw.inputSchema) as ToolDefinition['parameters'] });
      if (!scoped) continue;
      description = scoped.description;
      input = scoped.parameters;
    }
    if (remaining > 0) {
      item.description = project(description) as string | undefined;
      item.inputSchema = project(input);
      item.outputSchema = project(raw.outputSchema);
      const size = Buffer.byteLength(encode(item));
      if (size <= Math.min(16384, remaining)) {
        remaining -= size;
        tools.push(item);
        continue;
      }
    }
    tools.push({ name, siteAllowed: item.siteAllowed, partial: true });
  }
  return { tools, omitted: offered.length - tools.length };
}

type Access = {
  configured?: string[]; missing: string[]; changed: string[]; allowed: string[]; loaded: string[]; callable: string[];
  baseline: boolean; current: () => boolean;
};

export function offeredSnapshot(projection: Projection, access: Access) {
  const details = new Map<string, Contract>();
  const items = projection.tools.map(tool => {
    const { name, siteAllowed, partial } = tool;
    const id = opaque();
    details.set(id, tool);
    const runtimeAllowed = !access.configured || access.configured.includes(name);
    const loaded = access.loaded.includes(name);
    const blockedBy = !siteAllowed ? 'site' : !runtimeAllowed ? 'runtime' : !access.baseline ? 'no_baseline'
      : access.changed.includes(name) ? 'contract_changed' : !access.allowed.includes(name) ? 'unapproved'
      : !loaded ? 'not_loaded' : !access.callable.includes(name) ? 'inactive' : undefined;
    return { id, name, siteAllowed, runtimeAllowed, loaded, callable: !blockedBy, blockedBy, partial };
  });
  const pageSize = 32;
  const pages = [''];
  for (let i = pageSize; i < Math.max(items.length, access.missing.length); i += pageSize) pages.push(opaque());
  const partial = Boolean(projection.omitted || items.some(i => i.partial));
  return {
    current: access.current,
    read(tool?: string, cursor?: string) {
      if (!access.current()) return;
      if (tool !== undefined) return details.get(tool);
      const index = cursor === undefined ? 0 : pages.indexOf(cursor, 1);
      if (index < 0) return;
      const offset = index * pageSize;
      return { items: items.slice(offset, offset + pageSize), nextCursor: pages[index + 1], total: items.length,
        missing: access.missing.slice(offset, offset + pageSize), omitted: projection.omitted, partial };
    },
  };
}

type Snapshot = ReturnType<typeof offeredSnapshot>;
type Receipt = { call: string; snapshot: Snapshot; text: string; bytes: number; shown: boolean };

// One foreground delivery owns this cache. Pi saves only a receipt. Resolve that
// exact receipt on the cloned model context, never in tool details or history.
export class OfferedView {
  private snapshots = new Map<string, Snapshot>();
  private receipts = new Map<string, Receipt>();
  private remaining = 96 * 1024;

  private forget(key: string, receipt: Receipt) {
    this.receipts.delete(key);
    this.remaining += receipt.bytes;
  }

  async read(call: string, server: string, tool: string | undefined, cursor: string | undefined,
    probe: () => Promise<Snapshot>) {
    if (tool !== undefined && cursor !== undefined) throw new DiscoveryFailure('catalog', 'invalid_selector');
    if (tool === undefined && cursor === undefined) {
      const previous = this.snapshots.get(server);
      for (const [key, r] of this.receipts) if (r.snapshot === previous) this.forget(key, r);
      this.snapshots.delete(server);
      this.snapshots.set(server, await probe());
    }
    const snapshot = this.snapshots.get(server);
    const data = snapshot?.read(tool, cursor);
    if (!snapshot || !data) throw new DiscoveryFailure('catalog', 'unknown_or_expired');
    const text = encode({ untrusted: true, server, ...data });
    const bytes = Buffer.byteLength(text);
    // Keep a bounded window. The oldest pages can fall back to their receipts
    // after inference, but never drop a result the model has yet to see.
    for (const [key, old] of this.receipts) {
      if (bytes <= this.remaining) break;
      if (old.shown) this.forget(key, old);
    }
    if (bytes > this.remaining) throw new DiscoveryFailure('catalog', 'turn_byte_limit');
    this.remaining -= bytes;
    const receipt = { server, view: 'offered', receipt: opaque(), ephemeral: true };
    this.receipts.set(JSON.stringify(receipt), { call, snapshot, text, bytes, shown: false });
    return receipt;
  }

  inject(messages: ContextEvent['messages']) {
    const valid = new Map<Snapshot, boolean>();
    for (const msg of messages) {
      if (msg.role !== 'toolResult' || msg.toolName !== 'runtime') continue;
      for (const part of msg.content) {
        if (part.type !== 'text') continue;
        const r = this.receipts.get(part.text);
        if (!r || r.call !== msg.toolCallId) continue;
        if (!valid.has(r.snapshot)) valid.set(r.snapshot, r.snapshot.current());
        if (valid.get(r.snapshot)) {
          part.text = r.text;
          r.shown = true;
        }
      }
    }
  }
}
