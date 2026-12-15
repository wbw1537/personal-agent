import { addAbortListener } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import type { CodemodeTool } from '@earendil-works/pi-codemode';
import { z } from 'zod';
import { modelAliasPattern, proactiveChannels, urgencies, type ExtensionHandlerDecision,
  type ExtensionHandlerJob } from './contract.js';
import { initializeFile } from './private-storage.js';

export const extensionIdPattern = /^[a-z][a-z0-9_-]{0,63}$/;
export const exactToolNamePattern = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/;
export const toolPatternRegex = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}\*?$/;
export const extensionKinds = ['tool', 'handler'] as const;
export type ExtensionKind = typeof extensionKinds[number];

export const EXTENSION_MEMORY_LIMIT_BYTES = 48 * 1024 * 1024;
export const DEFAULT_EXTENSION_TIMEOUT_MS = 15_000;
export const MAX_EXTENSION_TIMEOUT_MS = 60_000;
export const MIN_EXTENSION_TIMEOUT_MS = 1_000;
export const MAX_CONCURRENT_EXTENSIONS = 2;
export const MAX_EXTENSION_CODE_BYTES = 65_536;
export const MAX_EXTENSION_KV_VALUE_BYTES = 65_536;
export const MAX_EXTENSION_KV_KEYS_PER_NS = 512;
export const MAX_EXTENSION_KV_BYTES_PER_NS = 2 * 1024 * 1024;
export const MAX_EXTENSIONS_PER_PRINCIPAL = 64;
export const CIRCUIT_BREAKER_THRESHOLD = 3;
export const MAX_EXTENSION_CALL_DEPTH = 2;

export class ExtensionInputError extends Error {}

export function extensionError(error: unknown) {
  return error instanceof ExtensionInputError ? error.message : 'Extension operation failed.';
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ExtensionInputError(message);
}

export const forbiddenExtensionTools = new Set([
  'runtime', 'extension_manage', 'compact_context', 'render_a2ui', 'speak', 'update_state', 'spawn_subagent', 'codemode',
]);

const safeBuiltinExtensionTools = new Set([
  'history_search', 'web_search', 'get_surface_state',
  'schedule_list', 'trigger_rule_list', 'trigger_history_list', 'attention_policy_get',
  'notify_user', 'extension_call',
]);

const safeMcpToolPattern = /^mcp__[a-z0-9_-]+__(?:query_|probe_|list_|get_|read_|search_|fetch_|GetLiveContext$|knowledge_(?:overview|resolve|traverse|query)$|worker_(?:environments|task|sessions)$)/;

export function isPrivilegedTool(toolName: string): boolean {
  if (safeBuiltinExtensionTools.has(toolName)) return false;
  if (safeMcpToolPattern.test(toolName)) return false;
  return true;
}

export function isToolAllowed(toolName: string, allowlist: readonly string[]): boolean {
  for (const pattern of allowlist) {
    if (pattern.endsWith('*')) {
      if (toolName.startsWith(pattern.slice(0, -1))) return true;
    } else if (pattern === toolName) {
      return true;
    }
  }
  return false;
}

export function intersectAllowedTools(
  outer?: readonly string[],
  inner?: readonly string[],
): string[] | undefined {
  if (!outer && !inner) return undefined;
  if (!outer) return [...new Set(inner)];
  if (!inner) return [...new Set(outer)];
  return [...new Set(inner.filter(tool => {
    if (tool.endsWith('*')) {
      const prefix = tool.slice(0, -1);
      return outer.some(o => o.endsWith('*') && prefix.startsWith(o.slice(0, -1)));
    }
    return isToolAllowed(tool, outer);
  }))];
}

export const extensionManifestSchema = z.strictObject({
  description: z.string().trim().min(1).max(500),
  kind: z.enum(extensionKinds),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  allowedTools: z.array(z.string().regex(exactToolNamePattern, 'allowedTools entries must be exact tool names')).max(32),
  timeoutMs: z.number().int().min(MIN_EXTENSION_TIMEOUT_MS).max(MAX_EXTENSION_TIMEOUT_MS).optional(),
  autoRollback: z.boolean().optional(),
});
export type ExtensionManifest = z.infer<typeof extensionManifestSchema>;

const handlerReturnSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('noop'),
    summary: z.string().max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('complete'),
    summary: z.string().max(1000).optional(),
    inbox: z.boolean().optional(),
  }),
  z.strictObject({
    action: z.literal('notify'),
    urgency: z.enum(urgencies).optional(),
    title: z.string().min(1).max(160).optional(),
    text: z.string().min(1).max(3000),
    speakText: z.string().max(500).optional(),
    channels: z.array(z.enum(proactiveChannels)).min(1).max(2).optional(),
    dedupeKey: z.string().min(1).max(160).optional(),
    dedupeWindowSeconds: z.number().int().min(0).max(86400).optional(),
    inbox: z.boolean().optional(),
    summary: z.string().max(500).optional(),
  }),
  z.strictObject({
    action: z.literal('escalate'),
    context: z.unknown(),
    instruction: z.string().min(1).max(1000).optional(),
    model: z.string().regex(modelAliasPattern).optional(),
    allowedTools: z.array(z.string().regex(toolPatternRegex)).max(32).optional(),
  }),
]);

type ExtensionRow = {
  principal: string;
  id: string;
  active_version: number | null;
  previous_active_version: number | null;
  enabled: number;
  consecutive_failures: number;
  circuit_open: number;
  last_error: string | null;
  last_run_at_ms: number | null;
  run_count: number;
  success_count: number;
  failure_count: number;
  created_at_ms: number;
  updated_at_ms: number;
};

type VersionRow = {
  principal: string;
  extension_id: string;
  version: number;
  code: string;
  manifest_json: string;
  changelog: string;
  tested_at_ms: number | null;
  privileged: number;
  created_at_ms: number;
};

type RunRow = {
  id: number;
  principal: string;
  extension_id: string;
  version: number;
  caller: string;
  dry_run: number;
  status: 'ok' | 'error' | 'timeout' | 'aborted' | 'circuit_open';
  action: string | null;
  duration_ms: number;
  calls_count: number;
  error: string | null;
  output_preview: string | null;
  created_at_ms: number;
};

type KvRow = {
  key: string;
  value_json: string;
  version: number;
  expires_at_ms: number | null;
  updated_at_ms: number;
};

export type ExtensionVersionInfo = {
  version: number;
  manifest: ExtensionManifest;
  privileged: boolean;
  changelog: string;
  testedAt?: string;
  createdAt: string;
  code?: string;
};

export type ExtensionSummary = {
  id: string;
  enabled: boolean;
  activeVersion: number | null;
  previousActiveVersion: number | null;
  latestVersion: number;
  circuitOpen: boolean;
  consecutiveFailures: number;
  lastError?: string;
  lastRunAt?: string;
  runCount: number;
  successCount: number;
  failureCount: number;
  activeManifest?: ExtensionManifest;
  updatedAt: string;
};

export type ExtensionRunView = {
  id: number;
  extensionId: string;
  version: number;
  caller: string;
  dryRun: boolean;
  status: RunRow['status'];
  action?: string;
  durationMs: number;
  callsCount: number;
  error?: string;
  outputPreview?: string;
  createdAt: string;
};

export type KvEntry = { value: unknown; version: number; expiresAt?: string };

const iso = (ms: number) => new Date(ms).toISOString();
const sanitizePreview = (value: unknown, maxChars = 1000) => {
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return raw ? raw.replace(/\s+/gu, ' ').trim().slice(0, maxChars) : '';
};

function validateManifest(raw: ExtensionManifest): { manifest: ExtensionManifest; privilegedTools: string[] } {
  const parsed = extensionManifestSchema.safeParse(raw);
  check(parsed.success, parsed.success ? '' : 'Invalid extension manifest: ' + parsed.error.issues[0]?.message);
  const manifest = parsed.data;
  const deduped = [...new Set(manifest.allowedTools)];
  for (const tool of deduped) {
    check(!forbiddenExtensionTools.has(tool), `Tool "${tool}" is forbidden inside extensions.`);
  }
  const normalized: ExtensionManifest = { ...manifest, allowedTools: deduped };
  const privilegedTools = deduped.filter(isPrivilegedTool);
  return { manifest: normalized, privilegedTools };
}

export class ExtensionStore {
  readonly db: DatabaseSync;
  private closed = false;

  constructor(directory?: string, readonly now: () => number = Date.now) {
    const path = directory ? join(directory, 'extensions.sqlite3') : ':memory:';
    if (directory) initializeFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS extensions (
          principal TEXT NOT NULL,
          id TEXT NOT NULL,
          active_version INTEGER,
          previous_active_version INTEGER,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          circuit_open INTEGER NOT NULL DEFAULT 0 CHECK(circuit_open IN (0,1)),
          last_error TEXT,
          last_run_at_ms INTEGER,
          run_count INTEGER NOT NULL DEFAULT 0,
          success_count INTEGER NOT NULL DEFAULT 0,
          failure_count INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (principal, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS extension_versions (
          principal TEXT NOT NULL,
          extension_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          code TEXT NOT NULL CHECK(length(code) <= ${MAX_EXTENSION_CODE_BYTES}),
          manifest_json TEXT NOT NULL,
          changelog TEXT NOT NULL DEFAULT '',
          tested_at_ms INTEGER,
          privileged INTEGER NOT NULL DEFAULT 0 CHECK(privileged IN (0,1)),
          created_at_ms INTEGER NOT NULL,
          PRIMARY KEY (principal, extension_id, version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS extension_kv (
          principal TEXT NOT NULL,
          namespace TEXT NOT NULL,
          key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          expires_at_ms INTEGER,
          updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY (principal, namespace, key)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ext_kv_expiry ON extension_kv (expires_at_ms) WHERE expires_at_ms IS NOT NULL;
        CREATE TABLE IF NOT EXISTS extension_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          principal TEXT NOT NULL,
          extension_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          caller TEXT NOT NULL,
          dry_run INTEGER NOT NULL DEFAULT 0 CHECK(dry_run IN (0,1)),
          status TEXT NOT NULL CHECK(status IN ('ok','error','timeout','aborted','circuit_open')),
          action TEXT,
          duration_ms INTEGER NOT NULL,
          calls_count INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          output_preview TEXT,
          created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ext_runs_principal ON extension_runs (principal, id DESC);
        CREATE INDEX IF NOT EXISTS ext_runs_ext ON extension_runs (principal, extension_id, id DESC);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private parseManifest(json: string): ExtensionManifest {
    return JSON.parse(json) as ExtensionManifest;
  }

  saveVersion(principal: string, input: {
    id: string; code: string; manifest: ExtensionManifest; changelog?: string;
  }) {
    check(extensionIdPattern.test(input.id), 'Extension ID must match ^[a-z][a-z0-9_-]{0,63}$.');
    check(typeof input.code === 'string' && input.code.trim().length > 0 && Buffer.byteLength(input.code) <= MAX_EXTENSION_CODE_BYTES,
      `Extension code must be 1 to ${MAX_EXTENSION_CODE_BYTES} UTF-8 bytes.`);
    const { manifest, privilegedTools } = validateManifest(input.manifest);
    const changelog = (input.changelog ?? '').trim().slice(0, 500);

    return this.transaction(() => {
      const now = this.now();
      const existing = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?').get(principal, input.id) as ExtensionRow | undefined;
      if (!existing) {
        const count = (this.db.prepare('SELECT count(*) AS n FROM extensions WHERE principal=?').get(principal) as { n: number }).n;
        check(count < MAX_EXTENSIONS_PER_PRINCIPAL, `Extension limit reached (${MAX_EXTENSIONS_PER_PRINCIPAL}).`);
        this.db.prepare(`
          INSERT INTO extensions (principal, id, active_version, previous_active_version, enabled, created_at_ms, updated_at_ms)
          VALUES (?, ?, NULL, NULL, 1, ?, ?)
        `).run(principal, input.id, now, now);
      } else {
        this.db.prepare('UPDATE extensions SET updated_at_ms=? WHERE principal=? AND id=?').run(now, principal, input.id);
      }
      const latest = (this.db.prepare('SELECT max(version) AS v FROM extension_versions WHERE principal=? AND extension_id=?')
        .get(principal, input.id) as { v: number | null }).v ?? 0;
      const nextVersion = latest + 1;
      const privileged = privilegedTools.length > 0 ? 1 : 0;
      this.db.prepare(`
        INSERT INTO extension_versions (principal, extension_id, version, code, manifest_json, changelog, tested_at_ms, privileged, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(principal, input.id, nextVersion, input.code, JSON.stringify(manifest), changelog, privileged, now);
      // Retain the newest 20 versions plus the active and previous active versions.
      const keepActive = existing?.active_version ?? -1;
      const keepPrev = existing?.previous_active_version ?? -1;
      this.db.prepare(`
        DELETE FROM extension_versions
        WHERE principal=? AND extension_id=? AND version NOT IN (?, ?) AND version NOT IN (
          SELECT version FROM extension_versions WHERE principal=? AND extension_id=? ORDER BY version DESC LIMIT 20
        )
      `).run(principal, input.id, keepActive, keepPrev, principal, input.id);

      return {
        id: input.id,
        version: nextVersion,
        privileged: Boolean(privileged),
        privilegedTools,
        activeVersion: existing?.active_version ?? null,
        manifest,
      };
    });
  }

  activateVersion(principal: string, id: string, version?: number, confirmPrivileged = false) {
    return this.transaction(() => {
      const ext = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?').get(principal, id) as ExtensionRow | undefined;
      check(ext, `Extension "${id}" not found.`);
      const targetVersion = version ?? (this.db.prepare('SELECT max(version) AS v FROM extension_versions WHERE principal=? AND extension_id=?')
        .get(principal, id) as { v: number | null }).v;
      check(targetVersion !== null && targetVersion !== undefined, `Extension "${id}" has no saved versions.`);
      const row = this.db.prepare('SELECT * FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
        .get(principal, id, targetVersion) as VersionRow | undefined;
      check(row, `Extension "${id}" version ${targetVersion} not found.`);
      const candidateManifest = this.parseManifest(row.manifest_json);
      const currentActiveRow = ext.active_version !== null
        ? this.db.prepare('SELECT * FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
          .get(principal, id, ext.active_version) as VersionRow | undefined
        : undefined;
      const currentPrivileged = new Set(currentActiveRow ? this.parseManifest(currentActiveRow.manifest_json).allowedTools.filter(isPrivilegedTool) : []);
      const addedPrivileged = candidateManifest.allowedTools.filter(tool => isPrivilegedTool(tool) && !currentPrivileged.has(tool));
      if (addedPrivileged.length > 0 && !confirmPrivileged) {
        throw new ExtensionInputError(
          `Activating version ${targetVersion} grants new privileged tools (${addedPrivileged.join(', ')}). Re-run activate with confirmPrivileged: true only after explicit user authorization.`,
        );
      }
      const now = this.now();
      const prev = ext.active_version !== null && ext.active_version !== targetVersion
        ? ext.active_version : ext.previous_active_version;
      this.db.prepare(`
        UPDATE extensions
        SET active_version=?, previous_active_version=?, enabled=1, consecutive_failures=0, circuit_open=0, last_error=NULL, updated_at_ms=?
        WHERE principal=? AND id=?
      `).run(targetVersion, prev, now, principal, id);
      return {
        id,
        activeVersion: targetVersion,
        previousActiveVersion: prev,
        enabled: true,
        privilegedTools: candidateManifest.allowedTools.filter(isPrivilegedTool),
        tested: row.tested_at_ms !== null,
      };
    });
  }

  rollback(principal: string, id: string, toVersion?: number) {
    return this.transaction(() => {
      const ext = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?').get(principal, id) as ExtensionRow | undefined;
      check(ext, `Extension "${id}" not found.`);
      const target = toVersion ?? ext.previous_active_version;
      check(target !== null && target !== undefined, `Extension "${id}" has no previous version to roll back to.`);
      const row = this.db.prepare('SELECT * FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
        .get(principal, id, target) as VersionRow | undefined;
      check(row, `Extension "${id}" version ${target} not found.`);
      const now = this.now();
      this.db.prepare(`
        UPDATE extensions
        SET active_version=?, enabled=1, consecutive_failures=0, circuit_open=0, last_error=NULL, updated_at_ms=?
        WHERE principal=? AND id=?
      `).run(target, now, principal, id);
      return { id, activeVersion: target, enabled: true };
    });
  }

  setEnabled(principal: string, id: string, enabled: boolean) {
    return this.transaction(() => {
      const now = this.now();
      const res = this.db.prepare(`
        UPDATE extensions SET enabled=?, circuit_open=CASE WHEN ?=1 THEN 0 ELSE circuit_open END,
          consecutive_failures=CASE WHEN ?=1 THEN 0 ELSE consecutive_failures END, updated_at_ms=?
        WHERE principal=? AND id=?
      `).run(Number(enabled), Number(enabled), Number(enabled), now, principal, id);
      check(res.changes === 1, `Extension "${id}" not found.`);
      return { id, enabled };
    });
  }

  deleteExtension(principal: string, id: string, clearKv = false) {
    return this.transaction(() => {
      const res = this.db.prepare('DELETE FROM extensions WHERE principal=? AND id=?').run(principal, id);
      if (res.changes === 0) return { deleted: false };
      this.db.prepare('DELETE FROM extension_versions WHERE principal=? AND extension_id=?').run(principal, id);
      if (clearKv) this.db.prepare('DELETE FROM extension_kv WHERE principal=? AND namespace=?').run(principal, id);
      return { deleted: true, clearedKv: clearKv };
    });
  }

  markTested(principal: string, id: string, version: number) {
    this.db.prepare('UPDATE extension_versions SET tested_at_ms=? WHERE principal=? AND extension_id=? AND version=?')
      .run(this.now(), principal, id, version);
  }

  listExtensions(principal: string, includeDisabled = true): ExtensionSummary[] {
    const rows = this.db.prepare(`
      SELECT * FROM extensions WHERE principal=? AND (?=1 OR enabled=1) ORDER BY id
    `).all(principal, Number(includeDisabled)) as ExtensionRow[];
    return rows.map(row => {
      const latest = (this.db.prepare('SELECT max(version) AS v FROM extension_versions WHERE principal=? AND extension_id=?')
        .get(principal, row.id) as { v: number | null }).v ?? 0;
      const activeVer = row.active_version !== null
        ? this.db.prepare('SELECT manifest_json FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
          .get(principal, row.id, row.active_version) as { manifest_json: string } | undefined
        : undefined;
      return {
        id: row.id,
        enabled: Boolean(row.enabled),
        activeVersion: row.active_version,
        previousActiveVersion: row.previous_active_version,
        latestVersion: latest,
        circuitOpen: Boolean(row.circuit_open),
        consecutiveFailures: row.consecutive_failures,
        ...(row.last_error !== null && { lastError: row.last_error }),
        ...(row.last_run_at_ms !== null && { lastRunAt: iso(row.last_run_at_ms) }),
        runCount: row.run_count,
        successCount: row.success_count,
        failureCount: row.failure_count,
        ...(activeVer && { activeManifest: this.parseManifest(activeVer.manifest_json) }),
        updatedAt: iso(row.updated_at_ms),
      };
    });
  }

  getExtension(principal: string, id: string, version?: number, includeCode = true) {
    const ext = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?').get(principal, id) as ExtensionRow | undefined;
    if (!ext) return undefined;
    const versions = this.db.prepare('SELECT * FROM extension_versions WHERE principal=? AND extension_id=? ORDER BY version DESC')
      .all(principal, id) as VersionRow[];
    const selectedVersion = version ?? ext.active_version ?? versions[0]?.version;
    const selected = versions.find(v => v.version === selectedVersion);
    return {
      id: ext.id,
      enabled: Boolean(ext.enabled),
      activeVersion: ext.active_version,
      previousActiveVersion: ext.previous_active_version,
      circuitOpen: Boolean(ext.circuit_open),
      consecutiveFailures: ext.consecutive_failures,
      ...(ext.last_error !== null && { lastError: ext.last_error }),
      ...(ext.last_run_at_ms !== null && { lastRunAt: iso(ext.last_run_at_ms) }),
      runCount: ext.run_count,
      successCount: ext.success_count,
      failureCount: ext.failure_count,
      versions: versions.map(v => ({
        version: v.version,
        manifest: this.parseManifest(v.manifest_json),
        privileged: Boolean(v.privileged),
        changelog: v.changelog,
        ...(v.tested_at_ms !== null && { testedAt: iso(v.tested_at_ms) }),
        createdAt: iso(v.created_at_ms),
      })),
      ...(selected && {
        selected: {
          version: selected.version,
          manifest: this.parseManifest(selected.manifest_json),
          privileged: Boolean(selected.privileged),
          changelog: selected.changelog,
          ...(selected.tested_at_ms !== null && { testedAt: iso(selected.tested_at_ms) }),
          createdAt: iso(selected.created_at_ms),
          ...(includeCode && { code: selected.code }),
        } satisfies ExtensionVersionInfo,
      }),
    };
  }

  getExecutable(principal: string, id: string, version?: number): {
    ext: ExtensionRow; version: VersionRow; manifest: ExtensionManifest;
  } | undefined {
    const ext = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?').get(principal, id) as ExtensionRow | undefined;
    if (!ext) return undefined;
    const targetVersion = version ?? ext.active_version;
    if (targetVersion === null) return undefined;
    const row = this.db.prepare('SELECT * FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
      .get(principal, id, targetVersion) as VersionRow | undefined;
    if (!row) return undefined;
    return { ext, version: row, manifest: this.parseManifest(row.manifest_json) };
  }

  recordRun(principal: string, input: {
    extensionId: string;
    version: number;
    caller: string;
    dryRun: boolean;
    status: RunRow['status'];
    action?: string;
    durationMs: number;
    callsCount: number;
    error?: string;
    outputPreview?: string;
    autoRollback?: boolean;
  }): { rolledBackTo?: number; circuitOpened?: boolean } {
    return this.transaction(() => {
      const now = this.now();
      const errText = input.error ? sanitizePreview(input.error, 400) : null;
      const preview = input.outputPreview ? sanitizePreview(input.outputPreview, 1000) : null;
      this.db.prepare(`
        INSERT INTO extension_runs (principal, extension_id, version, caller, dry_run, status, action, duration_ms, calls_count, error, output_preview, created_at_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(principal, input.extensionId, input.version, input.caller, Number(input.dryRun), input.status,
        input.action ?? null, Math.max(0, Math.round(input.durationMs)), input.callsCount, errText, preview, now);
      this.db.prepare(`
        DELETE FROM extension_runs WHERE principal=? AND id <= (
          SELECT id FROM extension_runs WHERE principal=? ORDER BY id DESC LIMIT 1 OFFSET 200
        )
      `).run(principal, principal);

      if (input.dryRun) return {};
      const ext = this.db.prepare('SELECT * FROM extensions WHERE principal=? AND id=?')
        .get(principal, input.extensionId) as ExtensionRow | undefined;
      if (!ext || ext.active_version !== input.version) return {};
      if (input.status === 'ok') {
        this.db.prepare(`
          UPDATE extensions
          SET consecutive_failures=0, circuit_open=0, last_error=NULL, last_run_at_ms=?, run_count=run_count+1, success_count=success_count+1, updated_at_ms=?
          WHERE principal=? AND id=?
        `).run(now, now, principal, input.extensionId);
        return {};
      }
      if (input.status === 'aborted' || input.status === 'circuit_open') {
        this.db.prepare('UPDATE extensions SET last_run_at_ms=?, updated_at_ms=? WHERE principal=? AND id=?')
          .run(now, now, principal, input.extensionId);
        return {};
      }
      const nextFailures = ext.consecutive_failures + 1;
      if (nextFailures >= CIRCUIT_BREAKER_THRESHOLD) {
        const canRollback = input.autoRollback !== false
          && ext.previous_active_version !== null
          && ext.previous_active_version !== ext.active_version
          && Boolean(this.db.prepare('SELECT 1 FROM extension_versions WHERE principal=? AND extension_id=? AND version=?')
            .get(principal, input.extensionId, ext.previous_active_version));
        if (canRollback) {
          const rollbackTo = ext.previous_active_version!;
          this.db.prepare(`
            UPDATE extensions
            SET active_version=?, previous_active_version=NULL, consecutive_failures=0, circuit_open=0,
                last_error=?, last_run_at_ms=?, run_count=run_count+1, failure_count=failure_count+1, updated_at_ms=?
            WHERE principal=? AND id=?
          `).run(rollbackTo, errText, now, now, principal, input.extensionId);
          return { rolledBackTo: rollbackTo };
        }
        this.db.prepare(`
          UPDATE extensions
          SET consecutive_failures=?, circuit_open=1, last_error=?, last_run_at_ms=?, run_count=run_count+1, failure_count=failure_count+1, updated_at_ms=?
          WHERE principal=? AND id=?
        `).run(nextFailures, errText, now, now, principal, input.extensionId);
        return { circuitOpened: true };
      }
      this.db.prepare(`
        UPDATE extensions
        SET consecutive_failures=?, last_error=?, last_run_at_ms=?, run_count=run_count+1, failure_count=failure_count+1, updated_at_ms=?
        WHERE principal=? AND id=?
      `).run(nextFailures, errText, now, now, principal, input.extensionId);
      return {};
    });
  }

  listRuns(principal: string, extensionId?: string, limit = 20): ExtensionRunView[] {
    const capped = Math.max(1, Math.min(50, limit));
    const rows = extensionId
      ? this.db.prepare('SELECT * FROM extension_runs WHERE principal=? AND extension_id=? ORDER BY id DESC LIMIT ?')
        .all(principal, extensionId, capped) as RunRow[]
      : this.db.prepare('SELECT * FROM extension_runs WHERE principal=? ORDER BY id DESC LIMIT ?')
        .all(principal, capped) as RunRow[];
    return rows.map(row => ({
      id: row.id,
      extensionId: row.extension_id,
      version: row.version,
      caller: row.caller,
      dryRun: Boolean(row.dry_run),
      status: row.status,
      ...(row.action !== null && { action: row.action }),
      durationMs: row.duration_ms,
      callsCount: row.calls_count,
      ...(row.error !== null && { error: row.error }),
      ...(row.output_preview !== null && { outputPreview: row.output_preview }),
      createdAt: iso(row.created_at_ms),
    }));
  }

  // --- Per-namespace Persistent KV ---

  private pruneExpiredKv(principal: string, namespace: string, now: number) {
    this.db.prepare('DELETE FROM extension_kv WHERE principal=? AND namespace=? AND expires_at_ms IS NOT NULL AND expires_at_ms <= ?')
      .run(principal, namespace, now);
  }

  private validateKvKey(key: string) {
    check(typeof key === 'string' && key.length >= 1 && key.length <= 200 && !key.includes('\0'),
      'KV key must be 1 to 200 characters without NUL.');
  }

  private encodeKvValue(value: unknown): string {
    const serialized = JSON.stringify(value);
    check(serialized !== undefined, 'KV value must be JSON-serializable.');
    check(Buffer.byteLength(serialized) <= MAX_EXTENSION_KV_VALUE_BYTES,
      `KV value exceeds ${MAX_EXTENSION_KV_VALUE_BYTES} UTF-8 bytes.`);
    return serialized;
  }

  private computeExpiry(ttlSeconds: number | undefined, now: number): number | null {
    if (ttlSeconds === undefined || ttlSeconds === null) return null;
    check(typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds) && ttlSeconds > 0 && ttlSeconds <= 365 * 86400,
      'ttlSeconds must be a positive number up to 1 year.');
    return now + Math.round(ttlSeconds * 1000);
  }

  private enforceKvQuota(principal: string, namespace: string, key: string, incomingBytes: number) {
    const row = this.db.prepare(`
      SELECT count(*) AS keys, COALESCE(SUM(length(CAST(value_json AS BLOB))), 0) AS bytes
      FROM extension_kv WHERE principal=? AND namespace=? AND key<>?
    `).get(principal, namespace, key) as { keys: number; bytes: number };
    check(row.keys < MAX_EXTENSION_KV_KEYS_PER_NS, `KV key limit reached (${MAX_EXTENSION_KV_KEYS_PER_NS}) for namespace "${namespace}".`);
    check(row.bytes + incomingBytes <= MAX_EXTENSION_KV_BYTES_PER_NS,
      `KV byte quota (${MAX_EXTENSION_KV_BYTES_PER_NS} bytes) exceeded for namespace "${namespace}".`);
  }

  kvGet(principal: string, namespace: string, key: string): KvEntry | null {
    this.validateKvKey(key);
    const now = this.now();
    const row = this.db.prepare('SELECT key, value_json, version, expires_at_ms, updated_at_ms FROM extension_kv WHERE principal=? AND namespace=? AND key=?')
      .get(principal, namespace, key) as KvRow | undefined;
    if (!row) return null;
    if (row.expires_at_ms !== null && row.expires_at_ms <= now) {
      this.db.prepare('DELETE FROM extension_kv WHERE principal=? AND namespace=? AND key=?').run(principal, namespace, key);
      return null;
    }
    return {
      value: JSON.parse(row.value_json),
      version: row.version,
      ...(row.expires_at_ms !== null && { expiresAt: iso(row.expires_at_ms) }),
    };
  }

  kvSet(principal: string, namespace: string, key: string, value: unknown, ttlSeconds?: number): { version: number } {
    this.validateKvKey(key);
    const serialized = this.encodeKvValue(value);
    return this.transaction(() => {
      const now = this.now();
      this.pruneExpiredKv(principal, namespace, now);
      this.enforceKvQuota(principal, namespace, key, Buffer.byteLength(serialized));
      const expiresAt = this.computeExpiry(ttlSeconds, now);
      const row = this.db.prepare(`
        INSERT INTO extension_kv (principal, namespace, key, value_json, version, expires_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(principal, namespace, key) DO UPDATE SET
          value_json=excluded.value_json, version=extension_kv.version+1,
          expires_at_ms=excluded.expires_at_ms, updated_at_ms=excluded.updated_at_ms
        RETURNING version
      `).get(principal, namespace, key, serialized, expiresAt, now) as { version: number };
      return { version: row.version };
    });
  }

  kvDelete(principal: string, namespace: string, key: string): { deleted: boolean } {
    this.validateKvKey(key);
    const res = this.db.prepare('DELETE FROM extension_kv WHERE principal=? AND namespace=? AND key=?')
      .run(principal, namespace, key);
    return { deleted: res.changes === 1 };
  }

  kvCas(principal: string, namespace: string, key: string, expectedVersion: number | null, value: unknown, ttlSeconds?: number):
    { swapped: boolean; version: number | null } {
    this.validateKvKey(key);
    const serialized = this.encodeKvValue(value);
    return this.transaction(() => {
      const now = this.now();
      this.pruneExpiredKv(principal, namespace, now);
      const current = this.db.prepare('SELECT version FROM extension_kv WHERE principal=? AND namespace=? AND key=?')
        .get(principal, namespace, key) as { version: number } | undefined;
      const expectedAbsent = expectedVersion === null || expectedVersion === 0;
      if (expectedAbsent) {
        if (current) return { swapped: false, version: current.version };
        this.enforceKvQuota(principal, namespace, key, Buffer.byteLength(serialized));
        const expiresAt = this.computeExpiry(ttlSeconds, now);
        this.db.prepare(`
          INSERT INTO extension_kv (principal, namespace, key, value_json, version, expires_at_ms, updated_at_ms)
          VALUES (?, ?, ?, ?, 1, ?, ?)
        `).run(principal, namespace, key, serialized, expiresAt, now);
        return { swapped: true, version: 1 };
      }
      if (!current || current.version !== expectedVersion) {
        return { swapped: false, version: current?.version ?? null };
      }
      this.enforceKvQuota(principal, namespace, key, Buffer.byteLength(serialized));
      const expiresAt = this.computeExpiry(ttlSeconds, now);
      const next = current.version + 1;
      this.db.prepare(`
        UPDATE extension_kv SET value_json=?, version=?, expires_at_ms=?, updated_at_ms=?
        WHERE principal=? AND namespace=? AND key=?
      `).run(serialized, next, expiresAt, now, principal, namespace, key);
      return { swapped: true, version: next };
    });
  }

  kvIncr(principal: string, namespace: string, key: string, delta = 1, ttlSeconds?: number): { value: number; version: number } {
    this.validateKvKey(key);
    check(typeof delta === 'number' && Number.isFinite(delta), 'delta must be a finite number.');
    return this.transaction(() => {
      const now = this.now();
      this.pruneExpiredKv(principal, namespace, now);
      const current = this.db.prepare('SELECT value_json, version, expires_at_ms FROM extension_kv WHERE principal=? AND namespace=? AND key=?')
        .get(principal, namespace, key) as Pick<KvRow, 'value_json' | 'version' | 'expires_at_ms'> | undefined;
      const base = current ? JSON.parse(current.value_json) : 0;
      check(typeof base === 'number' && Number.isFinite(base), `KV key "${key}" does not hold a finite number.`);
      const nextVal = base + delta;
      const serialized = JSON.stringify(nextVal);
      if (!current) this.enforceKvQuota(principal, namespace, key, Buffer.byteLength(serialized));
      const expiresAt = ttlSeconds !== undefined ? this.computeExpiry(ttlSeconds, now) : (current?.expires_at_ms ?? null);
      const nextVer = (current?.version ?? 0) + 1;
      this.db.prepare(`
        INSERT INTO extension_kv (principal, namespace, key, value_json, version, expires_at_ms, updated_at_ms)
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(principal, namespace, key) DO UPDATE SET
          value_json=excluded.value_json, version=?, expires_at_ms=excluded.expires_at_ms, updated_at_ms=excluded.updated_at_ms
      `).run(principal, namespace, key, serialized, expiresAt, now, nextVer);
      return { value: nextVal, version: nextVer };
    });
  }

  kvList(principal: string, namespace: string, prefix = '', limit = 100): Array<{ key: string; version: number; expiresAt?: string }> {
    const now = this.now();
    this.pruneExpiredKv(principal, namespace, now);
    const escaped = prefix.replace(/[\\%_]/g, '\\$&') + '%';
    const rows = this.db.prepare(`
      SELECT key, version, expires_at_ms FROM extension_kv
      WHERE principal=? AND namespace=? AND key LIKE ? ESCAPE '\\'
      ORDER BY key LIMIT ?
    `).all(principal, namespace, escaped, Math.max(1, Math.min(200, limit))) as Array<Pick<KvRow, 'key' | 'version' | 'expires_at_ms'>>;
    return rows.map(row => ({
      key: row.key,
      version: row.version,
      ...(row.expires_at_ms !== null && { expiresAt: iso(row.expires_at_ms) }),
    }));
  }
}

export type ExtensionToolExecutor = (
  principal: string,
  toolName: string,
  args: unknown,
  signal: AbortSignal,
  depth: number,
  outerAllowedTools?: readonly string[],
) => Promise<unknown>;

export type ExtensionExecutionReport = {
  ok: boolean;
  extensionId: string;
  version: number;
  status: RunRow['status'];
  value?: unknown;
  output: string[];
  calls: Array<{ name: string; status: string; durationMs: number }>;
  interceptedCalls?: Array<{ tool: string; args: unknown }>;
  kvWrites?: Record<string, { deleted?: true; value?: unknown; version?: number; ttlSeconds?: number }>;
  error?: string;
  durationMs: number;
  rolledBackTo?: number;
  circuitOpened?: boolean;
};

function createConcurrencyGate(max: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> => {
    if (signal.aborted) throw new Error('Extension execution aborted');
    if (active >= max) {
      await new Promise<void>((resolve, reject) => {
        const grant = () => {
          listener[Symbol.dispose]();
          active++;
          resolve();
        };
        const listener = addAbortListener(signal, () => {
          const i = waiters.indexOf(grant);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error('Extension execution aborted while waiting for worker slot'));
        });
        waiters.push(grant);
      });
    } else {
      active++;
    }
    try { return await fn(); }
    finally {
      active--;
      waiters.shift()?.();
    }
  };
}

function wrapExtensionSource(code: string): string {
  return [
    'const input = await __ext_input();',
    'const meta = await __ext_meta();',
    'const state = Object.freeze({',
    '  get: (key) => __state_get({ key }),',
    '  set: (key, value, opts) => __state_set({ key, value, ...(opts && typeof opts === "object" ? opts : {}) }),',
    '  delete: (key) => __state_delete({ key }),',
    '  cas: (key, expectedVersion, value, opts) => __state_cas({ key, expectedVersion, value, ...(opts && typeof opts === "object" ? opts : {}) }),',
    '  incr: (key, delta = 1, opts) => __state_incr({ key, delta, ...(opts && typeof opts === "object" ? opts : {}) }),',
    '  list: (prefix = "", limit = 100) => __state_list({ prefix, limit }),',
    '});',
    'return await (async () => {',
    code,
    '\n})();',
  ].join('\n');
}

export class ExtensionRuntime {
  private readonly gate = createConcurrencyGate(MAX_CONCURRENT_EXTENSIONS);

  constructor(
    readonly store: ExtensionStore,
    private readonly executeTool: ExtensionToolExecutor,
    private readonly defaultTimezone = 'Asia/Shanghai',
  ) {}

  async execute(options: {
    principal: string;
    extensionId: string;
    caller: 'tool' | 'trigger' | 'schedule' | 'test';
    input: unknown;
    signal: AbortSignal;
    version?: number;
    dryRun?: boolean;
    mockTools?: Record<string, unknown>;
    outerAllowedTools?: readonly string[];
    timezone?: string;
    depth?: number;
  }): Promise<ExtensionExecutionReport> {
    const started = performance.now();
    const depth = options.depth ?? 0;
    const dryRun = Boolean(options.dryRun);
    if (depth > MAX_EXTENSION_CALL_DEPTH) {
      return {
        ok: false, extensionId: options.extensionId, version: options.version ?? 0, status: 'error',
        output: [], calls: [], error: `Maximum extension call depth (${MAX_EXTENSION_CALL_DEPTH}) exceeded.`,
        durationMs: Math.round(performance.now() - started),
      };
    }

    const found = this.store.getExecutable(options.principal, options.extensionId, options.version);
    if (!found) {
      return {
        ok: false, extensionId: options.extensionId, version: options.version ?? 0, status: 'error',
        output: [], calls: [],
        error: options.version !== undefined
          ? `Extension "${options.extensionId}" version ${options.version} not found.`
          : `Extension "${options.extensionId}" is not found or has no active version.`,
        durationMs: Math.round(performance.now() - started),
      };
    }
    const { ext, version: verRow, manifest } = found;
    if (!dryRun && !ext.enabled) {
      return {
        ok: false, extensionId: options.extensionId, version: verRow.version, status: 'error',
        output: [], calls: [], error: `Extension "${options.extensionId}" is disabled.`,
        durationMs: Math.round(performance.now() - started),
      };
    }
    if ((options.caller === 'trigger' || options.caller === 'schedule') && manifest.kind !== 'handler') {
      const errMsg = `Extension "${options.extensionId}" has kind="${manifest.kind}", expected "handler" for ${options.caller}.`;
      return {
        ok: false, extensionId: options.extensionId, version: verRow.version, status: 'error',
        output: [], calls: [], error: errMsg,
        durationMs: Math.round(performance.now() - started),
      };
    }
    if (!dryRun && ext.circuit_open && options.version === undefined) {
      this.store.recordRun(options.principal, {
        extensionId: options.extensionId, version: verRow.version, caller: options.caller, dryRun: false,
        status: 'circuit_open', durationMs: Math.round(performance.now() - started), callsCount: 0,
        error: 'Circuit breaker is open after repeated failures.',
      });
      return {
        ok: false, extensionId: options.extensionId, version: verRow.version, status: 'circuit_open',
        output: [], calls: [], error: `Extension "${options.extensionId}" circuit breaker is open; repair, rollback, or re-activate it.`,
        durationMs: Math.round(performance.now() - started),
      };
    }

    const effectiveAllowed = (options.outerAllowedTools
      ? intersectAllowedTools(options.outerAllowedTools, manifest.allowedTools) ?? []
      : manifest.allowedTools).filter(name => !forbiddenExtensionTools.has(name));
    const interceptedCalls: Array<{ tool: string; args: unknown }> = [];
    const kvOverlay = new Map<string, KvEntry | null>();
    const kvWrites: NonNullable<ExtensionExecutionReport['kvWrites']> = {};
    const ns = options.extensionId;

    const readKv = (key: string): KvEntry | null => {
      if (dryRun && kvOverlay.has(key)) return kvOverlay.get(key) ?? null;
      return this.store.kvGet(options.principal, ns, key);
    };

    const globals: CodemodeTool[] = [
      { name: '__ext_input', execute: () => options.input ?? null },
      {
        name: '__ext_meta',
        execute: () => ({
          extensionId: options.extensionId,
          version: verRow.version,
          principal: options.principal,
          caller: options.caller,
          timezone: options.timezone ?? this.defaultTimezone,
          now: this.store.now(),
          dryRun,
        }),
      },
      {
        name: '__state_get',
        execute: args => {
          const { key } = (args ?? {}) as { key: string };
          return readKv(key);
        },
      },
      {
        name: '__state_set',
        execute: args => {
          const { key, value, ttlSeconds } = (args ?? {}) as { key: string; value: unknown; ttlSeconds?: number };
          if (dryRun) {
            const cur = readKv(key);
            const nextVer = (cur?.version ?? 0) + 1;
            const entry: KvEntry = { value, version: nextVer };
            kvOverlay.set(key, entry);
            kvWrites[key] = { value, version: nextVer, ...(ttlSeconds !== undefined && { ttlSeconds }) };
            return { version: nextVer };
          }
          return this.store.kvSet(options.principal, ns, key, value, ttlSeconds);
        },
      },
      {
        name: '__state_delete',
        execute: args => {
          const { key } = (args ?? {}) as { key: string };
          if (dryRun) {
            const existed = readKv(key) !== null;
            kvOverlay.set(key, null);
            kvWrites[key] = { deleted: true };
            return { deleted: existed };
          }
          return this.store.kvDelete(options.principal, ns, key);
        },
      },
      {
        name: '__state_cas',
        execute: args => {
          const { key, expectedVersion, value, ttlSeconds } = (args ?? {}) as {
            key: string; expectedVersion: number | null; value: unknown; ttlSeconds?: number;
          };
          if (dryRun) {
            const cur = readKv(key);
            const expectedAbsent = expectedVersion === null || expectedVersion === 0;
            if (expectedAbsent ? cur !== null : (!cur || cur.version !== expectedVersion)) {
              return { swapped: false, version: cur?.version ?? null };
            }
            const nextVer = (cur?.version ?? 0) + 1;
            kvOverlay.set(key, { value, version: nextVer });
            kvWrites[key] = { value, version: nextVer, ...(ttlSeconds !== undefined && { ttlSeconds }) };
            return { swapped: true, version: nextVer };
          }
          return this.store.kvCas(options.principal, ns, key, expectedVersion ?? null, value, ttlSeconds);
        },
      },
      {
        name: '__state_incr',
        execute: args => {
          const { key, delta = 1, ttlSeconds } = (args ?? {}) as { key: string; delta?: number; ttlSeconds?: number };
          if (dryRun) {
            const cur = readKv(key);
            const base = cur ? cur.value : 0;
            if (typeof base !== 'number' || !Number.isFinite(base)) {
              throw new ExtensionInputError(`KV key "${key}" does not hold a finite number.`);
            }
            const nextVal = base + delta;
            const nextVer = (cur?.version ?? 0) + 1;
            kvOverlay.set(key, { value: nextVal, version: nextVer });
            kvWrites[key] = { value: nextVal, version: nextVer, ...(ttlSeconds !== undefined && { ttlSeconds }) };
            return { value: nextVal, version: nextVer };
          }
          return this.store.kvIncr(options.principal, ns, key, delta, ttlSeconds);
        },
      },
      {
        name: '__state_list',
        execute: args => {
          const { prefix = '', limit = 100 } = (args ?? {}) as { prefix?: string; limit?: number };
          const base = this.store.kvList(options.principal, ns, prefix, limit);
          if (!dryRun || kvOverlay.size === 0) return base;
          const merged = new Map(base.map(item => [item.key, item]));
          for (const [key, entry] of kvOverlay.entries()) {
            if (!key.startsWith(prefix)) continue;
            if (entry === null) merged.delete(key);
            else merged.set(key, { key, version: entry.version, ...(entry.expiresAt && { expiresAt: entry.expiresAt }) });
          }
          return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key)).slice(0, limit);
        },
      },
    ];

    const sandboxTools: CodemodeTool[] = effectiveAllowed.map(toolName => ({
      name: toolName,
      execute: async (args, { signal: callSignal }) => {
        if (options.mockTools && Object.hasOwn(options.mockTools, toolName)) {
          interceptedCalls.push({ tool: toolName, args });
          return options.mockTools[toolName];
        }
        if (dryRun && (isPrivilegedTool(toolName) || toolName === 'notify_user')) {
          interceptedCalls.push({ tool: toolName, args });
          return { ok: true, dryRun: true, intercepted: true, tool: toolName };
        }
        const combined = AbortSignal.any([options.signal, callSignal]);
        return this.executeTool(options.principal, toolName, args, combined, depth + 1, effectiveAllowed);
      },
    }));

    const timeoutMs = manifest.timeoutMs ?? DEFAULT_EXTENSION_TIMEOUT_MS;
    const wrapped = wrapExtensionSource(verRow.code);
    let sandbox: CodemodeSandbox | undefined;
    const runInSandbox = async () => {
      sandbox = new CodemodeSandbox({
        tools: sandboxTools,
        globals,
        timeoutMs,
        memoryLimitBytes: EXTENSION_MEMORY_LIMIT_BYTES,
      });
      try {
        return await sandbox.execute(wrapped, { signal: options.signal, timeoutMs });
      } finally {
        await sandbox.close();
        sandbox = undefined;
      }
    };
    try {
      // Nested extension_call executions inherit their parent's worker slot to avoid self-deadlock.
      const result = depth === 0 ? await this.gate(options.signal, runInSandbox) : await runInSandbox();
      const durationMs = Math.round(performance.now() - started);
      const output = result.output.flatMap(item => item.type === 'text' ? [item.text] : []);
      if (result.ok) {
        let validatedAction: string | undefined;
        let finalValue: unknown = result.value;
        if (manifest.kind === 'handler') {
          const parsed = handlerReturnSchema.safeParse(result.value);
          let schemaError: string | undefined;
          if (!parsed.success) {
            schemaError = 'Handler extension returned invalid decision: ' + parsed.error.issues[0]?.message;
          } else if (parsed.data.action === 'escalate') {
            const serialized = JSON.stringify(parsed.data.context ?? null);
            if (serialized && Buffer.byteLength(serialized) > 16_384) {
              schemaError = 'Handler escalate context exceeds 16384 UTF-8 bytes.';
            }
          }
          if (schemaError) {
            const breaker = this.store.recordRun(options.principal, {
              extensionId: options.extensionId, version: verRow.version, caller: options.caller, dryRun,
              status: 'error', durationMs, callsCount: result.calls.length, error: schemaError,
              outputPreview: sanitizePreview(result.value ?? output.join('\n')), autoRollback: manifest.autoRollback,
            });
            return {
              ok: false, extensionId: options.extensionId, version: verRow.version, status: 'error',
              output, calls: result.calls, error: schemaError, durationMs,
              ...(interceptedCalls.length > 0 && { interceptedCalls }),
              ...(dryRun && Object.keys(kvWrites).length > 0 && { kvWrites }),
              ...breaker,
            };
          }
          if (parsed.success) {
            validatedAction = parsed.data.action;
            finalValue = parsed.data;
          }
        }
        if (options.caller === 'test') this.store.markTested(options.principal, options.extensionId, verRow.version);
        this.store.recordRun(options.principal, {
          extensionId: options.extensionId, version: verRow.version, caller: options.caller, dryRun,
          status: 'ok', action: validatedAction, durationMs, callsCount: result.calls.length,
          outputPreview: sanitizePreview(finalValue ?? output.join('\n')),
        });
        return {
          ok: true, extensionId: options.extensionId, version: verRow.version, status: 'ok',
          value: finalValue, output, calls: result.calls,
          ...(interceptedCalls.length > 0 && { interceptedCalls }),
          ...(dryRun && Object.keys(kvWrites).length > 0 && { kvWrites }),
          durationMs,
        };
      }
      const status: RunRow['status'] = result.error.kind === 'timeout' ? 'timeout'
        : result.error.kind === 'aborted' ? 'aborted' : 'error';
      const errMsg = [result.error.name, result.error.message].filter(Boolean).join(': ');
      const breaker = this.store.recordRun(options.principal, {
        extensionId: options.extensionId, version: verRow.version, caller: options.caller, dryRun,
        status, durationMs, callsCount: result.calls.length, error: errMsg,
        outputPreview: output.join('\n'), autoRollback: manifest.autoRollback,
      });
      return {
        ok: false, extensionId: options.extensionId, version: verRow.version, status,
        output, calls: result.calls, error: errMsg, durationMs,
        ...(interceptedCalls.length > 0 && { interceptedCalls }),
        ...(dryRun && Object.keys(kvWrites).length > 0 && { kvWrites }),
        ...breaker,
      };
    } catch (error) {
      await sandbox?.close().catch(() => {});
      const durationMs = Math.round(performance.now() - started);
      const status: RunRow['status'] = options.signal.aborted ? 'aborted' : 'error';
      const errMsg = error instanceof Error ? error.message : String(error);
      const breaker = this.store.recordRun(options.principal, {
        extensionId: options.extensionId, version: verRow.version, caller: options.caller, dryRun,
        status, durationMs, callsCount: 0, error: errMsg, autoRollback: manifest.autoRollback,
      });
      return {
        ok: false, extensionId: options.extensionId, version: verRow.version, status,
        output: [], calls: [], error: errMsg, durationMs, ...breaker,
      };
    }
  }

  async runHandler(job: ExtensionHandlerJob, signal: AbortSignal): Promise<ExtensionHandlerDecision> {
    const report = await this.execute({
      principal: job.principalId,
      extensionId: job.extensionId,
      caller: job.caller,
      input: job.input,
      signal,
      outerAllowedTools: job.allowedTools,
      timezone: job.timezone,
    });
    if (!report.ok) {
      return {
        ok: false,
        error: report.error ?? 'Extension failed',
        status: report.status === 'ok' ? 'error' : report.status,
        rolledBackTo: report.rolledBackTo,
        circuitOpened: report.circuitOpened,
        version: report.version || undefined,
        durationMs: report.durationMs,
      };
    }
    const decision = report.value as z.infer<typeof handlerReturnSchema>;
    if (decision.action === 'escalate') {
      return {
        ok: true, action: 'escalate', context: decision.context,
        instruction: decision.instruction, model: decision.model,
        allowedTools: decision.allowedTools,
        version: report.version, durationMs: report.durationMs,
      };
    }
    if (decision.action === 'notify') {
      return { ok: true, ...decision, version: report.version, durationMs: report.durationMs };
    }
    if (decision.action === 'complete') {
      return { ok: true, ...decision, version: report.version, durationMs: report.durationMs };
    }
    return { ok: true, action: 'noop', summary: decision.summary, version: report.version, durationMs: report.durationMs };
  }
}
