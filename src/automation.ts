import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AudioProxy } from './audio.js';
import { fallbackPolicies, handlerTypes, inboxPolicies, modelSelection, principalPattern, triggerSourcePattern,
  type FallbackPolicy, type HandlerType, type InboxPolicy, type ProactiveChannel, type ProactiveEvent,
  type TriggerDecision, type TriggerResponse, type TriggerSource, type Urgency } from './contract.js';
import { extensionIdPattern, toolPatternRegex } from './extension-policy.js';
import { defaultTimezone, localTimeFormatter, localTimeParts, nextCronOccurrence } from './cron.js';
import { WorkerEvents, workerTicket } from './worker-events.js';
import { SubagentStore } from './subagents.js';
import { WorkContexts, type WorkLink } from './work-context.js';
import { initializeFile } from './private-storage.js';

const hourMs = 3_600_000;
const uuid = () => randomUUID();
const iso = (time: number) => new Date(time).toISOString();
const scopedId = (principal: string, id: string) => principal + ':' + id;
const externalId = (id: string) => id.slice(id.indexOf(':') + 1);
const isoTime = z.iso.datetime({ offset: true });
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/;

class AutomationInputError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new AutomationInputError(message);
}

export function automationError(error: unknown) {
  return error instanceof AutomationInputError ? error.message : 'Automation operation unavailable.';
}

export const scheduleKinds = ['once', 'interval', 'cron'] as const;
type ScheduleKind = typeof scheduleKinds[number];
export type ScheduleInput = {
  id?: string; name: string; kind: ScheduleKind; runAt?: string; delaySeconds?: number;
  cronExpr?: string; intervalSeconds?: number; timezone?: string; prompt?: string;
  priority?: Urgency; enabled?: boolean; model?: string | null; inheritContext?: boolean;
  inboxPolicy?: InboxPolicy;
  handlerType?: HandlerType; extensionId?: string; extensionInput?: Record<string, unknown>;
  fallbackPolicy?: FallbackPolicy; allowedTools?: string[];
};
type ScheduleRow = {
  id: string; principal: string; name: string; kind: ScheduleKind; run_at_ms: number;
  cron_expr: string | null; interval_seconds: number | null; timezone: string; prompt: string;
  priority: Urgency; enabled: number; last_fired_at_ms: number | null; fire_count: number;
  created_at_ms: number; updated_at_ms: number; model: string | null; inherit_context: number | null;
  inbox_policy: InboxPolicy | null;
  handler_type: HandlerType; extension_id: string | null; extension_input_json: string | null;
  fallback_policy: FallbackPolicy; allowed_tools_json: string | null;
};

function scheduleView(row: ScheduleRow) {
  return {
    id: externalId(row.id), name: row.name, kind: row.kind, nextRunAt: iso(row.run_at_ms),
    ...(row.cron_expr !== null && { cronExpr: row.cron_expr }),
    ...(row.interval_seconds !== null && { intervalSeconds: row.interval_seconds }),
    timezone: row.timezone, prompt: row.prompt, priority: row.priority, enabled: Boolean(row.enabled),
    ...(row.model !== null && { model: row.model }),
    ...(row.inherit_context !== null && { inheritContext: Boolean(row.inherit_context) }),
    ...(row.inbox_policy !== null && { inboxPolicy: row.inbox_policy }),
    ...(row.handler_type !== 'agent' && { handlerType: row.handler_type }),
    ...(row.extension_id !== null && { extensionId: row.extension_id }),
    ...(row.extension_input_json !== null && { extensionInput: JSON.parse(row.extension_input_json) }),
    ...(row.fallback_policy !== 'none' && { fallbackPolicy: row.fallback_policy }),
    ...(row.allowed_tools_json !== null && { allowedTools: JSON.parse(row.allowed_tools_json) as string[] }),
    ...(row.last_fired_at_ms !== null && { lastFiredAt: iso(row.last_fired_at_ms) }),
    fireCount: row.fire_count, createdAt: iso(row.created_at_ms), updatedAt: iso(row.updated_at_ms),
  };
}

export const ruleModes = ['off', 'observe', 'auto'] as const;
export type TriggerRuleInput = {
  id: string; source: TriggerSource; eventMatch: string; mode: typeof ruleModes[number];
  cooldownSeconds?: number; dedupeWindowSeconds?: number; priority?: Urgency;
  respectQuietHours?: boolean; instruction?: string; model?: string | null; inheritContext?: boolean;
  inboxPolicy?: InboxPolicy;
  handlerType?: HandlerType; extensionId?: string; extensionInput?: Record<string, unknown>;
  fallbackPolicy?: FallbackPolicy; allowedTools?: string[];
};
type RuleRow = {
  id: string; principal: string; source: TriggerSource; event_match: string; mode: TriggerRuleInput['mode'];
  cooldown_seconds: number; dedupe_window_seconds: number; priority: Urgency; respect_quiet_hours: number;
  instruction: string; last_fired_at_ms: number | null; created_at_ms: number; updated_at_ms: number;
  model: string | null; inherit_context: number | null; inbox_policy: InboxPolicy | null;
  handler_type: HandlerType; extension_id: string | null; extension_input_json: string | null;
  fallback_policy: FallbackPolicy; allowed_tools_json: string | null;
};
const bootstrapRules: TriggerRuleInput[] = [
  { id: 'ha.default', source: 'ha', eventMatch: '*', mode: 'observe',
    cooldownSeconds: 1800, dedupeWindowSeconds: 120, priority: 'normal',
    instruction: 'Observe Home Assistant events until the user or assistant promotes specific rules to auto.' },
];

function ruleView(row: RuleRow) {
  return {
    id: externalId(row.id), source: row.source, eventMatch: row.event_match, mode: row.mode,
    cooldownSeconds: row.cooldown_seconds, dedupeWindowSeconds: row.dedupe_window_seconds,
    priority: row.priority, respectQuietHours: Boolean(row.respect_quiet_hours), instruction: row.instruction,
    ...(row.model !== null && { model: row.model }),
    ...(row.inherit_context !== null && { inheritContext: Boolean(row.inherit_context) }),
    ...(row.inbox_policy !== null && { inboxPolicy: row.inbox_policy }),
    ...(row.handler_type !== 'agent' && { handlerType: row.handler_type }),
    ...(row.extension_id !== null && { extensionId: row.extension_id }),
    ...(row.extension_input_json !== null && { extensionInput: JSON.parse(row.extension_input_json) }),
    ...(row.fallback_policy !== 'none' && { fallbackPolicy: row.fallback_policy }),
    ...(row.allowed_tools_json !== null && { allowedTools: JSON.parse(row.allowed_tools_json) as string[] }),
    ...(row.last_fired_at_ms !== null && { lastFiredAt: iso(row.last_fired_at_ms) }),
    createdAt: iso(row.created_at_ms), updatedAt: iso(row.updated_at_ms),
  };
}

type EventInput = {
  principal: string; source: TriggerSource; kind: string; dedupeKey?: string;
  priority?: Urgency; summary?: string; timestamp?: number; payload?: Record<string, unknown>;
};
type EventRow = {
  id: string; rule_id: string | null; source: TriggerSource; kind: string; dedupe_key: string | null;
  decision: TriggerDecision; summary: string | null; payload_json: string | null; created_at_ms: number;
};
export type TriggerJob = {
  event: EventInput; eventId: string; ruleId?: string; instruction?: string; schedulePrompt?: string; timezone?: string;
  priority: Urgency; respectQuietHours: boolean; model?: string; inboxPolicy?: InboxPolicy;
  handlerType?: HandlerType; extensionId?: string; extensionInput?: Record<string, unknown>;
  fallbackPolicy?: FallbackPolicy; allowedTools?: string[];
};
type Admission = { response: TriggerResponse; job?: TriggerJob };

type PolicyRow = {
  quiet_start: string; quiet_end: string; timezone: string; allow_critical_in_quiet: number;
  default_speak: number; updated_at_ms: number;
};
export type AttentionPolicy = {
  quietStart: string; quietEnd: string; timezone: string; allowCriticalInQuiet: boolean;
  defaultSpeak: boolean; updatedAt?: string;
};
const defaultPolicy: AttentionPolicy = {
  quietStart: '23:00', quietEnd: '08:00', timezone: defaultTimezone,
  allowCriticalInQuiet: true, defaultSpeak: true,
};

export function quietHoursActive(policy: AttentionPolicy, time: number) {
  const { quietStart, quietEnd, timezone } = policy;
  if (quietStart === quietEnd) return false;
  const { hour, minute } = localTimeParts(localTimeFormatter(timezone), time);
  const local = String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0');
  return quietStart < quietEnd ? local >= quietStart && local < quietEnd : local >= quietStart || local < quietEnd;
}

function mustBeQuiet(urgency: Urgency, policy: AttentionPolicy, time: number) {
  return (urgency !== 'critical' || !policy.allowCriticalInQuiet) && quietHoursActive(policy, time);
}

export type NotificationInput = {
  urgency: Urgency; title?: string; text: string; speakText?: string; channels?: ProactiveChannel[];
  dedupeKey?: string; dedupeWindowSeconds?: number;
};
type NotificationReceipt = { seq: number; id: string; quietDowngraded: boolean; audio: boolean; deduped?: true };
type OutboxListener = (event: ProactiveEvent, inHistory: boolean) => void;
type OutboxRow = {
  seq: number; id: string; principal: string; urgency: Urgency; title: string | null; text: string;
  speech_text: string | null; audio_mime: string | null; audio_data: string | null;
  channels_json: string;
  quiet_downgraded: number; created_at_ms: number;
};

function outboxView(row: OutboxRow): ProactiveEvent {
  return {
    seq: row.seq, id: row.id, principalId: row.principal, urgency: row.urgency,
    ...(row.title !== null && { title: row.title }), text: row.text,
    ...(row.speech_text !== null && { speechText: row.speech_text }),
    ...(row.audio_mime !== null && row.audio_data !== null && { audio: { mime: row.audio_mime, data: row.audio_data } }),
    channels: JSON.parse(row.channels_json), quietDowngraded: Boolean(row.quiet_downgraded), createdAt: iso(row.created_at_ms),
  };
}

function validatedHandlerConfig(input: {
  handlerType?: HandlerType; extensionId?: string; extensionInput?: Record<string, unknown>;
  fallbackPolicy?: FallbackPolicy; allowedTools?: string[];
}, old?: {
  handler_type: HandlerType; extension_id: string | null; extension_input_json: string | null;
  fallback_policy: FallbackPolicy; allowed_tools_json: string | null;
}) {
  const handlerType = input.handlerType ?? old?.handler_type ?? 'agent';
  check(handlerTypes.includes(handlerType), 'Invalid handlerType.');
  const fallbackPolicy = input.fallbackPolicy ?? old?.fallback_policy ?? 'none';
  check(fallbackPolicies.includes(fallbackPolicy), 'Invalid fallbackPolicy.');
  const extensionId = handlerType === 'extension'
    ? (input.extensionId ?? old?.extension_id ?? null)
    : (input.extensionId !== undefined ? null : (handlerType === 'agent' ? null : old?.extension_id ?? null));
  if (handlerType === 'extension') {
    check(extensionId !== null && extensionIdPattern.test(extensionId), 'handlerType "extension" requires a valid extensionId.');
  }
  let extensionInputJson: string | null;
  if (input.extensionInput !== undefined) {
    const serialized = JSON.stringify(input.extensionInput);
    check(serialized && Buffer.byteLength(serialized) <= 4096, 'extensionInput must be at most 4096 UTF-8 bytes.');
    extensionInputJson = serialized;
  } else {
    extensionInputJson = handlerType === 'extension' ? (old?.extension_input_json ?? null) : null;
  }
  let allowedToolsJson: string | null;
  if (input.allowedTools !== undefined) {
    check(Array.isArray(input.allowedTools) && input.allowedTools.length <= 64, 'allowedTools must contain at most 64 entries.');
    const cleaned = [...new Set(input.allowedTools)];
    for (const tool of cleaned) {
      check(typeof tool === 'string' && toolPatternRegex.test(tool), `Invalid tool pattern "${tool}" in allowedTools.`);
    }
    allowedToolsJson = cleaned.length ? JSON.stringify(cleaned) : null;
  } else {
    allowedToolsJson = old?.allowed_tools_json ?? null;
  }
  return { handlerType, extensionId, extensionInputJson, fallbackPolicy, allowedToolsJson };
}

function validatedTimezone(timezone: string) {
  try { localTimeFormatter(timezone); }
  catch { throw new AutomationInputError('Expected an IANA timezone.'); }
  return timezone;
}

function cronTime(expression: string, timezone: string, after: number) {
  try { return nextCronOccurrence(expression, timezone, after); }
  catch (error) {
    if (error instanceof RangeError) throw new AutomationInputError(error.message);
    throw error;
  }
}

function scheduleTime(input: ScheduleInput, old: ScheduleRow | undefined, now: number, timezone: string,
  cronExpr: string | null, intervalSeconds: number | null) {
  const { kind, runAt, delaySeconds } = input;
  check(runAt === undefined || delaySeconds === undefined, 'Provide either runAt or delaySeconds.');
  check(kind !== 'cron' || (runAt === undefined && delaySeconds === undefined), 'Cron schedules use cronExpr instead of runAt or delaySeconds.');
  if (runAt !== undefined) {
    check(isoTime.safeParse(runAt).success, 'runAt must be an ISO timestamp with an offset.');
    return Date.parse(runAt);
  }
  if (delaySeconds !== undefined) {
    check(Number.isSafeInteger(delaySeconds) && delaySeconds >= 10, 'delaySeconds must be at least 10.');
    return now + delaySeconds * 1000;
  }
  if (old && old.kind === kind && (kind !== 'cron' || old.cron_expr === cronExpr && old.timezone === timezone)
    && (kind !== 'interval' || old.interval_seconds === intervalSeconds)) return old.run_at_ms;
  if (kind === 'cron' && cronExpr !== null) return cronTime(cronExpr, timezone, now);
  if (kind === 'interval' && intervalSeconds !== null) return now + intervalSeconds * 1000;
  throw new AutomationInputError('A one-shot schedule requires runAt or delaySeconds.');
}

function ruleSpecificity(match: string, kind: string) {
  if (match === '*') return 0;
  if (match.endsWith('.*')) {
    const prefix = match.slice(0, -1);
    return kind.startsWith(prefix) ? prefix.length : -1;
  }
  return match === kind ? Infinity : -1;
}

async function synthesizeSpeech(synthesize: NonNullable<AudioProxy['synthesize']>, text: string, parent: AbortSignal) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12_000)]);
  let expire!: (value: undefined) => void;
  const expired = new Promise<undefined>(resolve => { expire = resolve; });
  const listener = addAbortListener(signal, () => expire(undefined));
  try {
    const audio = await Promise.race([synthesize(text, signal), expired]);
    return audio && { mime: audio.mime, data: audio.data.toString('base64') };
  } catch {
    return undefined;
  } finally {
    listener[Symbol.dispose]();
  }
}

export class AutomationStore {
  private readonly db: DatabaseSync;
  private readonly writer = randomUUID();
  readonly workers: WorkerEvents;
  readonly subagents: SubagentStore;
  readonly work: WorkContexts;
  private readonly shutdown = new AbortController();
  private readonly outboxListeners = new Set<OutboxListener>();
  private synthesize?: AudioProxy['synthesize'];

  private checkModel(model?: string | null) {
    if (model == null) return;
    check(modelSelection.safeParse(model).success, 'Invalid model selection.');
    try { this.validateModel?.(model); }
    catch { throw new AutomationInputError('Unknown configured model.'); }
  }

  constructor(readonly directory?: string, readonly now: () => number = Date.now,
    private readonly validateModel?: (model: string) => void) {
    const path = directory ? join(directory, 'automation.sqlite3') : ':memory:';
    if (directory) initializeFile(path);
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS schedules (
          id TEXT PRIMARY KEY, principal TEXT NOT NULL, name TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('once','interval','cron')), run_at_ms INTEGER NOT NULL,
          cron_expr TEXT, interval_seconds INTEGER CHECK(interval_seconds >= 60),
          timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', prompt TEXT NOT NULL CHECK(length(prompt) <= 1000),
          priority TEXT NOT NULL CHECK(priority IN ('low','normal','critical')), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
          last_fired_at_ms INTEGER, fire_count INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS schedule_principal ON schedules(principal);
        CREATE INDEX IF NOT EXISTS schedule_due ON schedules(run_at_ms) WHERE enabled = 1;
        CREATE TABLE IF NOT EXISTS trigger_rules (
          id TEXT PRIMARY KEY, principal TEXT NOT NULL,
          source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 32), event_match TEXT NOT NULL,
          mode TEXT NOT NULL CHECK(mode IN ('off','observe','auto')),
          cooldown_seconds INTEGER NOT NULL DEFAULT 300 CHECK(cooldown_seconds BETWEEN 0 AND 86400),
          dedupe_window_seconds INTEGER NOT NULL DEFAULT 60 CHECK(dedupe_window_seconds BETWEEN 0 AND 86400),
          priority TEXT NOT NULL CHECK(priority IN ('low','normal','critical')),
          respect_quiet_hours INTEGER NOT NULL DEFAULT 1 CHECK(respect_quiet_hours IN (0,1)),
          instruction TEXT NOT NULL CHECK(length(instruction) <= 1000), last_fired_at_ms INTEGER,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          model TEXT, inherit_context INTEGER CHECK(inherit_context IN (0,1)),
          inbox_policy TEXT CHECK(inbox_policy IN ('always','on_failure','never'))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS rule_principal_source ON trigger_rules(principal, source);
        CREATE TABLE IF NOT EXISTS trigger_events (
          id TEXT PRIMARY KEY, principal TEXT NOT NULL, rule_id TEXT, source TEXT NOT NULL, kind TEXT NOT NULL,
          dedupe_key TEXT, decision TEXT NOT NULL CHECK(decision IN ('ignored_off','observed','deduped','cooldown','queued_auto','unmatched')),
          summary TEXT, payload_json TEXT, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS event_principal ON trigger_events(principal);
        CREATE INDEX IF NOT EXISTS event_dedupe ON trigger_events(principal, rule_id, dedupe_key, created_at_ms);
        CREATE TABLE IF NOT EXISTS attention_policy (
          principal TEXT PRIMARY KEY, quiet_start TEXT NOT NULL DEFAULT '23:00', quiet_end TEXT NOT NULL DEFAULT '08:00',
          timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai', allow_critical_in_quiet INTEGER NOT NULL DEFAULT 1 CHECK(allow_critical_in_quiet IN (0,1)),
          -- Older releases write this column positionally. Leave it inert for rollback.
          max_notifications_per_hour INTEGER NOT NULL DEFAULT 6 CHECK(max_notifications_per_hour BETWEEN 1 AND 30),
          default_speak INTEGER NOT NULL DEFAULT 1 CHECK(default_speak IN (0,1)), updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS outbox_events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, principal TEXT NOT NULL,
          urgency TEXT NOT NULL CHECK(urgency IN ('low','normal','critical')), title TEXT, text TEXT NOT NULL,
          speech_text TEXT, audio_mime TEXT, audio_data TEXT, dedupe_key TEXT,
          channels_json TEXT NOT NULL, quiet_downgraded INTEGER NOT NULL CHECK(quiet_downgraded IN (0,1)), created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS outbox_principal ON outbox_events(principal, seq);
        -- The outbox is a rolling delivery queue. A published reply belongs to
        -- the conversation even after the corresponding notification expires.
        CREATE TABLE IF NOT EXISTS conversation_replies (
          event_id TEXT PRIMARY KEY, principal TEXT NOT NULL, episode_id TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL, text TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS replies_by_episode ON conversation_replies(principal, episode_id, created_at_ms);
        CREATE TABLE IF NOT EXISTS interrupted_inputs (
          principal TEXT NOT NULL, id TEXT NOT NULL, writer TEXT NOT NULL,
          text TEXT NOT NULL, attachments INTEGER NOT NULL, timestamp INTEGER NOT NULL,
          PRIMARY KEY (principal, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS automation_principals (principal TEXT PRIMARY KEY) STRICT;
      `);
      const columns = (table: string) => new Set(
        (this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(col => col.name),
      );
      this.transaction(() => {
        if (!columns('outbox_events').has('dedupe_key')) this.db.exec('ALTER TABLE outbox_events ADD COLUMN dedupe_key TEXT');
        this.db.exec('CREATE INDEX IF NOT EXISTS outbox_dedupe ON outbox_events(principal, dedupe_key, created_at_ms)');
      });
      const scheduleCols = columns('schedules');
      if (!scheduleCols.has('model')) this.db.exec('ALTER TABLE schedules ADD COLUMN model TEXT');
      if (!scheduleCols.has('inherit_context')) {
        this.db.exec('ALTER TABLE schedules ADD COLUMN inherit_context INTEGER CHECK(inherit_context IN (0,1))');
      }
      if (!scheduleCols.has('inbox_policy')) {
        this.db.exec("ALTER TABLE schedules ADD COLUMN inbox_policy TEXT CHECK(inbox_policy IN ('always','on_failure','never'))");
      }
      if (!scheduleCols.has('handler_type')) {
        this.db.exec("ALTER TABLE schedules ADD COLUMN handler_type TEXT NOT NULL DEFAULT 'agent' CHECK(handler_type IN ('agent','extension'))");
      }
      if (!scheduleCols.has('extension_id')) this.db.exec('ALTER TABLE schedules ADD COLUMN extension_id TEXT');
      if (!scheduleCols.has('extension_input_json')) this.db.exec('ALTER TABLE schedules ADD COLUMN extension_input_json TEXT');
      if (!scheduleCols.has('fallback_policy')) {
        this.db.exec("ALTER TABLE schedules ADD COLUMN fallback_policy TEXT NOT NULL DEFAULT 'none' CHECK(fallback_policy IN ('none','escalate_agent','notify_template'))");
      }
      if (!scheduleCols.has('allowed_tools_json')) this.db.exec('ALTER TABLE schedules ADD COLUMN allowed_tools_json TEXT');

      const ruleCols = columns('trigger_rules');
      if (!ruleCols.has('model')) this.db.exec('ALTER TABLE trigger_rules ADD COLUMN model TEXT');
      if (!ruleCols.has('inherit_context')) {
        this.db.exec('ALTER TABLE trigger_rules ADD COLUMN inherit_context INTEGER CHECK(inherit_context IN (0,1))');
      }
      if (!ruleCols.has('inbox_policy')) {
        this.db.exec("ALTER TABLE trigger_rules ADD COLUMN inbox_policy TEXT CHECK(inbox_policy IN ('always','on_failure','never'))");
      }
      if (!ruleCols.has('handler_type')) {
        this.db.exec("ALTER TABLE trigger_rules ADD COLUMN handler_type TEXT NOT NULL DEFAULT 'agent' CHECK(handler_type IN ('agent','extension'))");
      }
      if (!ruleCols.has('extension_id')) this.db.exec('ALTER TABLE trigger_rules ADD COLUMN extension_id TEXT');
      if (!ruleCols.has('extension_input_json')) this.db.exec('ALTER TABLE trigger_rules ADD COLUMN extension_input_json TEXT');
      if (!ruleCols.has('fallback_policy')) {
        this.db.exec("ALTER TABLE trigger_rules ADD COLUMN fallback_policy TEXT NOT NULL DEFAULT 'none' CHECK(fallback_policy IN ('none','escalate_agent','notify_template'))");
      }
      if (!ruleCols.has('allowed_tools_json')) this.db.exec('ALTER TABLE trigger_rules ADD COLUMN allowed_tools_json TEXT');
      const ruleTableSql = (this.db.prepare(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'trigger_rules'",
      ).get() as { sql?: string } | undefined)?.sql ?? '';
      if (ruleTableSql.includes('CHECK(source IN (') || ruleTableSql.includes('BETWEEN 5 AND 86400')) {
        this.transaction(() => {
          this.db.exec(`
            CREATE TABLE trigger_rules_migrated (
              id TEXT PRIMARY KEY, principal TEXT NOT NULL,
              source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 32), event_match TEXT NOT NULL,
              mode TEXT NOT NULL CHECK(mode IN ('off','observe','auto')),
              cooldown_seconds INTEGER NOT NULL DEFAULT 300 CHECK(cooldown_seconds BETWEEN 0 AND 86400),
              dedupe_window_seconds INTEGER NOT NULL DEFAULT 60 CHECK(dedupe_window_seconds BETWEEN 0 AND 86400),
              priority TEXT NOT NULL CHECK(priority IN ('low','normal','critical')),
              respect_quiet_hours INTEGER NOT NULL DEFAULT 1 CHECK(respect_quiet_hours IN (0,1)),
              instruction TEXT NOT NULL CHECK(length(instruction) <= 1000), last_fired_at_ms INTEGER,
              created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
              model TEXT, inherit_context INTEGER CHECK(inherit_context IN (0,1)),
              inbox_policy TEXT CHECK(inbox_policy IN ('always','on_failure','never')),
              handler_type TEXT NOT NULL DEFAULT 'agent' CHECK(handler_type IN ('agent','extension')),
              extension_id TEXT, extension_input_json TEXT,
              fallback_policy TEXT NOT NULL DEFAULT 'none' CHECK(fallback_policy IN ('none','escalate_agent','notify_template')),
              allowed_tools_json TEXT
            ) STRICT;
            INSERT INTO trigger_rules_migrated (
              id, principal, source, event_match, mode, cooldown_seconds, dedupe_window_seconds,
              priority, respect_quiet_hours, instruction, last_fired_at_ms, created_at_ms, updated_at_ms,
              model, inherit_context, inbox_policy, handler_type, extension_id, extension_input_json, fallback_policy, allowed_tools_json
            ) SELECT
              id, principal, source, event_match, mode, cooldown_seconds, dedupe_window_seconds,
              priority, respect_quiet_hours, instruction, last_fired_at_ms, created_at_ms, updated_at_ms,
              model, inherit_context, inbox_policy, handler_type, extension_id, extension_input_json, fallback_policy, allowed_tools_json
            FROM trigger_rules;
            DROP TABLE trigger_rules;
            ALTER TABLE trigger_rules_migrated RENAME TO trigger_rules;
            CREATE INDEX IF NOT EXISTS rule_principal_source ON trigger_rules(principal, source);
          `);
        });
      }
      this.workers = new WorkerEvents(this.db, now);
      this.subagents = new SubagentStore(this.db, now, this.workers);
      this.work = new WorkContexts(this.db, now);
      this.pruneExpiredAudio();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  get signal() { return this.shutdown.signal; }

  // Commit before mailbox admission. A new single writer can show abandoned
  // input to the owner, but must never schedule it or assume no tools ran.
  rememberInput(principal: string, id: string, text: string, attachments: number) {
    return this.db.prepare(`INSERT INTO interrupted_inputs (principal,id,writer,text,attachments,timestamp)
      VALUES (?,?,?,?,?,?) ON CONFLICT(principal,id) DO NOTHING`)
      .run(principal, id, this.writer, text, attachments, this.now()).changes === 1;
  }

  interruptedInputs(principal: string) {
    return this.db.prepare(`SELECT id,text,attachments,timestamp FROM interrupted_inputs
      WHERE principal=? AND writer<>? ORDER BY timestamp DESC LIMIT 20`).all(principal, this.writer);
  }

  forgetInput(principal: string, id: string, active: boolean) {
    return this.db.prepare(`DELETE FROM interrupted_inputs WHERE principal=? AND id=? AND (writer=?)=?`)
      .run(principal, id, this.writer, Number(active)).changes === 1;
  }

  setSynthesizer(synthesize: AudioProxy['synthesize']) {
    this.synthesize = synthesize;
  }

  onOutbox(listener: OutboxListener) {
    this.outboxListeners.add(listener);
    return () => { this.outboxListeners.delete(listener); };
  }

  close() {
    if (this.signal.aborted) return;
    this.shutdown.abort();
    this.outboxListeners.clear();
    this.db.close();
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  upsertSchedule(principal: string, input: ScheduleInput) {
    return this.transaction(() => {
      const now = this.now();
      const id = scopedId(principal, input.id ?? uuid());
      check(input.id === undefined || idPattern.test(input.id), 'Invalid schedule ID.');
      check(input.name.trim().length > 0 && input.name.length <= 160, 'Schedule name must contain 1 to 160 characters.');
      const old = this.db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as ScheduleRow | undefined;
      check(old || !this.db.prepare('SELECT 1 FROM schedules WHERE principal = ? LIMIT 1 OFFSET 127').get(principal),
        'Schedule limit reached (128).');
      const handler = validatedHandlerConfig(input, old);
      const prompt = input.prompt ?? old?.prompt ?? '';
      if (handler.handlerType === 'agent') {
        check(prompt.trim().length > 0 && prompt.length <= 1000, 'Schedule prompt must contain 1 to 1000 characters.');
      } else {
        check(prompt.length <= 1000, 'Schedule prompt must be at most 1000 characters.');
      }
      const timezone = validatedTimezone(input.timezone ?? old?.timezone ?? defaultTimezone);
      const cronExpr = input.kind === 'cron' ? input.cronExpr ?? old?.cron_expr ?? null : null;
      const intervalSeconds = input.kind === 'interval' ? input.intervalSeconds ?? old?.interval_seconds ?? null : null;
      check(input.kind !== 'cron' || cronExpr && cronExpr.length <= 256, 'A cron schedule requires cronExpr.');
      check(input.kind !== 'interval' || intervalSeconds !== null && Number.isSafeInteger(intervalSeconds) && intervalSeconds >= 60,
        'An interval schedule requires intervalSeconds of at least 60.');
      const runAt = scheduleTime(input, old, now, timezone, cronExpr, intervalSeconds);
      check(Number.isSafeInteger(runAt) && Math.abs(runAt) <= 8.64e15 &&
        (intervalSeconds === null || intervalSeconds * 1000 <= 8.64e15 - Math.max(now, runAt)), 'Schedule time is out of range.');
      this.checkModel(input.model);
      check(input.inboxPolicy === undefined || inboxPolicies.includes(input.inboxPolicy), 'Invalid inboxPolicy.');
      const model = input.model === undefined ? old?.model ?? null : input.model;
      const inheritContext = input.inheritContext !== undefined ? Number(input.inheritContext) : (old?.inherit_context ?? null);
      const inboxPolicy = input.inboxPolicy ?? old?.inbox_policy ?? null;
      const row = this.db.prepare(`
        INSERT INTO schedules (id, principal, name, kind, run_at_ms, cron_expr, interval_seconds, timezone, prompt, priority,
          enabled, created_at_ms, updated_at_ms, model, inherit_context, inbox_policy,
          handler_type, extension_id, extension_input_json, fallback_policy, allowed_tools_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, run_at_ms=excluded.run_at_ms, cron_expr=excluded.cron_expr,
          interval_seconds=excluded.interval_seconds, timezone=excluded.timezone, prompt=excluded.prompt,
          priority=excluded.priority, enabled=excluded.enabled, updated_at_ms=excluded.updated_at_ms,
          model=excluded.model, inherit_context=excluded.inherit_context, inbox_policy=excluded.inbox_policy,
          handler_type=excluded.handler_type, extension_id=excluded.extension_id,
          extension_input_json=excluded.extension_input_json, fallback_policy=excluded.fallback_policy,
          allowed_tools_json=excluded.allowed_tools_json RETURNING *
      `).get(id, principal, input.name, input.kind, runAt, cronExpr, intervalSeconds, timezone, prompt,
        input.priority ?? old?.priority ?? 'normal', Number(input.enabled ?? (old ? Boolean(old.enabled) : true)),
        now, now, model, inheritContext, inboxPolicy,
        handler.handlerType, handler.extensionId, handler.extensionInputJson, handler.fallbackPolicy, handler.allowedToolsJson) as ScheduleRow;
      return scheduleView(row);
    });
  }

  listSchedules(principal: string, includeDisabled = false) {
    const rows = this.db.prepare('SELECT * FROM schedules WHERE principal = ? AND (enabled = 1 OR ?) ORDER BY run_at_ms, id')
      .all(principal, Number(includeDisabled)) as ScheduleRow[];
    return rows.map(scheduleView);
  }

  deleteSchedule(principal: string, id: string) {
    return { deleted: this.db.prepare('DELETE FROM schedules WHERE id = ?').run(scopedId(principal, id)).changes === 1 };
  }

  dueScheduleIds(now: number) {
    return this.db.prepare('SELECT id, principal FROM schedules WHERE enabled = 1 AND run_at_ms <= ? ORDER BY run_at_ms, id')
      .all(now) as Array<{ id: string; principal: string }>;
  }

  claimSchedule(id: string, now: number): Admission | undefined {
    return this.transaction(() => {
      const schedule = this.db.prepare('SELECT * FROM schedules WHERE id = ? AND enabled = 1 AND run_at_ms <= ?')
        .get(id, now) as ScheduleRow | undefined;
      if (!schedule) return;
      let next = schedule.run_at_ms;
      if (schedule.kind === 'interval') {
        const period = schedule.interval_seconds! * 1000;
        next += (Math.floor((now - next) / period) + 1) * period;
      }
      if (schedule.kind === 'cron') next = cronTime(schedule.cron_expr!, schedule.timezone, now);
      this.db.prepare('UPDATE schedules SET enabled=?, run_at_ms=?, last_fired_at_ms=?, fire_count=fire_count+1, updated_at_ms=? WHERE id=?')
        .run(Number(schedule.kind !== 'once'), next, now, now, id);
      return this.recordAdmission({
        principal: schedule.principal, source: 'schedule', kind: 'schedule.fired', priority: schedule.priority,
        summary: schedule.name, payload: { scheduleId: externalId(id), name: schedule.name, runAt: iso(schedule.run_at_ms) },
      }, now, schedule.prompt, schedule.timezone, schedule.model ?? undefined, schedule.inbox_policy ?? undefined, {
        handlerType: schedule.handler_type,
        extensionId: schedule.extension_id ?? undefined,
        extensionInput: schedule.extension_input_json ? JSON.parse(schedule.extension_input_json) : undefined,
        fallbackPolicy: schedule.fallback_policy,
        allowedTools: schedule.allowed_tools_json ? JSON.parse(schedule.allowed_tools_json) : undefined,
      });
    });
  }

  private seed(principal: string, now: number) {
    const created = this.db.prepare('INSERT OR IGNORE INTO automation_principals VALUES (?)').run(principal);
    if (created.changes === 1 && !this.db.prepare('SELECT 1 FROM trigger_rules WHERE principal = ? LIMIT 1').get(principal)) {
      for (const rule of bootstrapRules) this.saveRule(principal, rule, now);
    }
  }

  private saveRule(principal: string, input: TriggerRuleInput, now: number) {
    check(!workerTicket(input.source, input.eventMatch), 'Worker tickets resume the main conversation directly.');
    const id = scopedId(principal, input.id);
    const old = this.db.prepare('SELECT * FROM trigger_rules WHERE id = ?').get(id) as RuleRow | undefined;
    check((old && !workerTicket(old.source, old.event_match)) || this.activeRules(principal).length < 64,
      'Trigger rule limit reached (64).');
    const cooldown = input.cooldownSeconds ?? old?.cooldown_seconds ?? 300;
    const dedupe = input.dedupeWindowSeconds ?? old?.dedupe_window_seconds ?? 60;
    check(Number.isInteger(cooldown) && cooldown >= 0 && cooldown <= 86400, 'Cooldown must be 0 to 86400 seconds.');
    check(Number.isInteger(dedupe) && dedupe >= 0 && dedupe <= 86400, 'Dedupe window must be 0 to 86400 seconds.');
    this.checkModel(input.model);
    check(input.inboxPolicy === undefined || inboxPolicies.includes(input.inboxPolicy), 'Invalid inboxPolicy.');
    const handler = validatedHandlerConfig(input, old);
    const model = input.model === undefined ? old?.model ?? null : input.model;
    const inheritContext = input.inheritContext !== undefined ? Number(input.inheritContext) : (old?.inherit_context ?? null);
    const inboxPolicy = input.inboxPolicy ?? old?.inbox_policy ?? null;
    const row = this.db.prepare(`
      INSERT INTO trigger_rules (id, principal, source, event_match, mode, cooldown_seconds, dedupe_window_seconds,
        priority, respect_quiet_hours, instruction, created_at_ms, updated_at_ms, model, inherit_context, inbox_policy,
        handler_type, extension_id, extension_input_json, fallback_policy, allowed_tools_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET source=excluded.source, event_match=excluded.event_match, mode=excluded.mode,
        cooldown_seconds=excluded.cooldown_seconds, dedupe_window_seconds=excluded.dedupe_window_seconds, priority=excluded.priority,
        respect_quiet_hours=excluded.respect_quiet_hours, instruction=excluded.instruction, updated_at_ms=excluded.updated_at_ms,
        model=excluded.model, inherit_context=excluded.inherit_context, inbox_policy=excluded.inbox_policy,
        handler_type=excluded.handler_type, extension_id=excluded.extension_id,
        extension_input_json=excluded.extension_input_json, fallback_policy=excluded.fallback_policy,
        allowed_tools_json=excluded.allowed_tools_json
      RETURNING *
    `).get(id, principal, input.source, input.eventMatch, input.mode, cooldown, dedupe, input.priority ?? old?.priority ?? 'normal',
      Number(input.respectQuietHours ?? (old ? Boolean(old.respect_quiet_hours) : true)),
      input.instruction ?? old?.instruction ?? '', now, now, model, inheritContext, inboxPolicy,
      handler.handlerType, handler.extensionId, handler.extensionInputJson, handler.fallbackPolicy, handler.allowedToolsJson) as RuleRow;
    return ruleView(row);
  }

  upsertRule(principal: string, input: TriggerRuleInput) {
    check(idPattern.test(input.id), 'Invalid trigger rule ID.');
    check(triggerSourcePattern.test(input.source), 'Invalid trigger source.');
    const eventMatch = input.eventMatch.trim();
    check(eventMatch.length <= 256 && /^(?:\*|[^*]+(?:\.\*)?)$/.test(eventMatch),
      'eventMatch must be an exact match, a prefix such as ticket.*, or *.');
    check(input.instruction === undefined || input.instruction.length <= 1000, 'Rule instruction must be at most 1000 characters.');
    return this.transaction(() => {
      const now = this.now();
      this.seed(principal, now);
      return this.saveRule(principal, { ...input, eventMatch }, now);
    });
  }

  private activeRules(principal: string) {
    // Keep legacy ticket rules on disk for rollback, outside the editable quota.
    return (this.db.prepare('SELECT * FROM trigger_rules WHERE principal = ? ORDER BY id').all(principal) as RuleRow[])
      .filter(row => !workerTicket(row.source, row.event_match));
  }

  listRules(principal: string) {
    return this.transaction(() => {
      this.seed(principal, this.now());
      return this.activeRules(principal).map(ruleView);
    });
  }

  deleteRule(principal: string, id: string) {
    return this.transaction(() => {
      this.seed(principal, this.now());
      return { deleted: this.db.prepare('DELETE FROM trigger_rules WHERE id = ?').run(scopedId(principal, id)).changes === 1 };
    });
  }

  admit(event: EventInput) {
    check(!workerTicket(event.source, event.kind), 'Use the worker callback queue.');
    check(principalPattern.test(event.principal), 'Invalid principal.');
    return this.transaction(() => this.recordAdmission(event, this.now()));
  }

  private recordAdmission(event: EventInput, now: number, schedulePrompt?: string, timezone?: string,
    scheduleModel?: string, scheduleInboxPolicy?: InboxPolicy, scheduleHandler?: {
      handlerType?: HandlerType; extensionId?: string; extensionInput?: Record<string, unknown>;
      fallbackPolicy?: FallbackPolicy; allowedTools?: string[];
    }): Admission {
    this.seed(event.principal, now);
    const rules = this.db.prepare('SELECT * FROM trigger_rules WHERE principal = ? AND source = ? ORDER BY id')
      .all(event.principal, event.source) as RuleRow[];
    let rule: RuleRow | undefined;
    let best = -1;
    for (const candidate of rules) {
      const specificity = ruleSpecificity(candidate.event_match, event.kind);
      if (specificity <= best) continue;
      best = specificity;
      rule = candidate;
    }

    let decision: TriggerDecision;
    if (!rule) decision = schedulePrompt === undefined ? 'unmatched' : 'queued_auto';
    else if (rule.mode === 'off') decision = 'ignored_off';
    else if (event.dedupeKey !== undefined && rule.dedupe_window_seconds > 0 && this.db.prepare(`
      SELECT 1 FROM trigger_events WHERE principal = ? AND rule_id = ? AND source = ? AND dedupe_key = ?
        AND decision IN ('observed', 'cooldown', 'queued_auto') AND created_at_ms > ? LIMIT 1
    `).get(event.principal, rule.id, event.source, event.dedupeKey, now - rule.dedupe_window_seconds * 1000)) decision = 'deduped';
    else if (rule.cooldown_seconds > 0 && rule.last_fired_at_ms !== null && now - rule.last_fired_at_ms < rule.cooldown_seconds * 1000) decision = 'cooldown';
    else {
      decision = rule.mode === 'observe' ? 'observed' : 'queued_auto';
      this.db.prepare('UPDATE trigger_rules SET last_fired_at_ms = ? WHERE id = ?').run(now, rule.id);
    }

    const eventId = uuid();
    this.db.prepare('INSERT INTO trigger_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(eventId, event.principal, rule?.id ?? null, event.source, event.kind, event.dedupeKey ?? null, decision,
        event.summary ?? null, event.payload === undefined ? null : JSON.stringify(event.payload), now);
    this.db.prepare(`
      DELETE FROM trigger_events WHERE principal = ? AND rowid <= (
        SELECT rowid FROM trigger_events WHERE principal = ? ORDER BY rowid DESC LIMIT 1 OFFSET 500
      )
    `).run(event.principal, event.principal);
    const ruleId = rule && externalId(rule.id);
    const accepted = decision === 'queued_auto';
    const model = scheduleModel ?? rule?.model ?? undefined;
    const inboxPolicy = scheduleInboxPolicy ?? rule?.inbox_policy ?? undefined;
    const handlerType = scheduleHandler?.handlerType ?? rule?.handler_type ?? 'agent';
    const extensionId = scheduleHandler?.extensionId ?? rule?.extension_id ?? undefined;
    const extensionInput = scheduleHandler?.extensionInput
      ?? (rule?.extension_input_json ? JSON.parse(rule.extension_input_json) as Record<string, unknown> : undefined);
    const fallbackPolicy = scheduleHandler?.fallbackPolicy ?? rule?.fallback_policy ?? 'none';
    const allowedTools = scheduleHandler?.allowedTools
      ?? (rule?.allowed_tools_json ? JSON.parse(rule.allowed_tools_json) as string[] : undefined);
    return {
      response: { accepted, decision, ruleId, eventId },
      ...(accepted && { job: { event, eventId, ruleId, schedulePrompt, timezone, instruction: rule?.instruction,
        priority: event.priority ?? rule?.priority ?? 'normal', respectQuietHours: !rule || Boolean(rule.respect_quiet_hours),
        ...(model !== undefined && { model }),
        ...(inboxPolicy !== undefined && { inboxPolicy }),
        ...(handlerType !== 'agent' && { handlerType }),
        ...(extensionId !== undefined && { extensionId }),
        ...(extensionInput !== undefined && { extensionInput }),
        ...(fallbackPolicy !== 'none' && { fallbackPolicy }),
        ...(allowedTools !== undefined && { allowedTools }) } }),
    };
  }

  getEvent(principal: string, eventId: string) {
    const row = this.db.prepare('SELECT * FROM trigger_events WHERE principal = ? AND id = ?')
      .get(principal, eventId) as EventRow | undefined;
    if (!row) return undefined;
    return {
      id: row.id, ruleId: row.rule_id === null ? undefined : externalId(row.rule_id), source: row.source, kind: row.kind,
      dedupeKey: row.dedupe_key ?? undefined, decision: row.decision, summary: row.summary ?? undefined,
      payload: row.payload_json === null ? undefined : JSON.parse(row.payload_json), createdAt: iso(row.created_at_ms),
    };
  }

  listHistory(principal: string, options: { source?: TriggerSource; decision?: TriggerDecision; limit?: number } = {}) {
    const { source, decision, limit = 20 } = options;
    const rows = this.db.prepare(`
      SELECT * FROM trigger_events WHERE principal = ? AND (? IS NULL OR source = ?) AND (? IS NULL OR decision = ?)
      ORDER BY rowid DESC LIMIT ?
    `).all(principal, source ?? null, source ?? null, decision ?? null, decision ?? null, Math.max(1, Math.min(50, limit))) as EventRow[];
    return rows.map(row => ({
      id: row.id, ruleId: row.rule_id === null ? undefined : externalId(row.rule_id), source: row.source, kind: row.kind,
      dedupeKey: row.dedupe_key ?? undefined, decision: row.decision, summary: row.summary ?? undefined,
      payload: row.payload_json === null ? undefined : JSON.parse(row.payload_json), createdAt: iso(row.created_at_ms),
    }));
  }

  getPolicy(principal: string): AttentionPolicy {
    const row = this.db.prepare('SELECT * FROM attention_policy WHERE principal = ?').get(principal) as PolicyRow | undefined;
    if (!row) return { ...defaultPolicy };
    return { quietStart: row.quiet_start, quietEnd: row.quiet_end, timezone: row.timezone,
      allowCriticalInQuiet: Boolean(row.allow_critical_in_quiet),
      defaultSpeak: Boolean(row.default_speak), updatedAt: iso(row.updated_at_ms) };
  }

  setPolicy(principal: string, input: Partial<Omit<AttentionPolicy, 'updatedAt'>> & { reset?: boolean }) {
    return this.transaction(() => {
      const { reset, ...changes } = input;
      if (reset) {
        check(Object.keys(changes).length === 0, 'Use reset without other policy fields.');
        this.db.prepare('DELETE FROM attention_policy WHERE principal = ?').run(principal);
        return this.getPolicy(principal);
      }
      const policy = { ...this.getPolicy(principal), ...changes };
      check(clockPattern.test(policy.quietStart) && clockPattern.test(policy.quietEnd), 'Quiet hours must be HH:MM.');
      validatedTimezone(policy.timezone);
      const now = this.now();
      this.db.prepare(`
        INSERT INTO attention_policy (principal, quiet_start, quiet_end, timezone, allow_critical_in_quiet,
          default_speak, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(principal) DO UPDATE SET quiet_start=excluded.quiet_start, quiet_end=excluded.quiet_end, timezone=excluded.timezone,
          allow_critical_in_quiet=excluded.allow_critical_in_quiet,
          default_speak=excluded.default_speak, updated_at_ms=excluded.updated_at_ms
      `).run(principal, policy.quietStart, policy.quietEnd, policy.timezone, Number(policy.allowCriticalInQuiet),
        Number(policy.defaultSpeak), now);
      return { ...policy, updatedAt: iso(now) };
    });
  }

  private duplicateNotification(principal: string, key: string | undefined, windowSeconds: number, now: number): NotificationReceipt | undefined {
    if (key === undefined || windowSeconds === 0) return;
    const row = this.db.prepare(`
      SELECT seq, id, quiet_downgraded, audio_data IS NOT NULL AS has_audio FROM outbox_events
      WHERE principal = ? AND dedupe_key = ? AND created_at_ms > ?
      ORDER BY created_at_ms DESC, seq DESC LIMIT 1
    `).get(principal, key, now - windowSeconds * 1000) as
      (Pick<OutboxRow, 'seq' | 'id' | 'quiet_downgraded'> & { has_audio: number }) | undefined;
    if (row) return { seq: row.seq, id: row.id, quietDowngraded: Boolean(row.quiet_downgraded),
      audio: Boolean(row.has_audio), deduped: true };
  }

  async notify(principal: string, input: NotificationInput, parent: AbortSignal, subagentId?: string,
    outcome?: { completed?: WorkLink; episodeId?: string }): Promise<NotificationReceipt> {
    const signal = AbortSignal.any([parent, this.signal]);
    signal.throwIfAborted();
    const { urgency, title, text, dedupeKey, dedupeWindowSeconds = 21_600 } = input;
    const channels = [...new Set(input.channels ?? ['astrbot', 'android'])];
    const now = this.now();
    const duplicate = this.duplicateNotification(principal, dedupeKey, dedupeWindowSeconds, now);
    if (duplicate) return duplicate;
    const policy = this.getPolicy(principal);
    const startedQuiet = mustBeQuiet(urgency, policy, now);
    const requestedSpeech = input.speakText ?? (policy.defaultSpeak ? [...text].slice(0, 500).join('') : '');
    const speechText = !startedQuiet && channels.includes('surface') ? requestedSpeech || null : null;
    const audio = speechText && this.synthesize ? await synthesizeSpeech(this.synthesize, speechText, signal) : undefined;
    signal.throwIfAborted();
    const result = this.transaction(() => {
      const now = this.now();
      const duplicate = this.duplicateNotification(principal, dedupeKey, dedupeWindowSeconds, now);
      if (duplicate) return { duplicate };
      const policy = this.getPolicy(principal);
      const quiet = startedQuiet || mustBeQuiet(urgency, policy, now);
      if (outcome?.completed) check(this.work.markReported(principal, outcome.completed), 'Work already reported or changed.');
      if (subagentId) check(this.subagents.markNotified(principal, subagentId),
        'Notification unavailable or already sent for this subagent.');
      const speech = !quiet && (input.speakText !== undefined || policy.defaultSpeak) ? speechText : null;
      const row = this.db.prepare(`
        INSERT INTO outbox_events (id, principal, urgency, title, text, speech_text, audio_mime, audio_data,
          channels_json, quiet_downgraded, created_at_ms, dedupe_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
      `).get(uuid(), principal, urgency, title ?? null, text, speech, speech && audio ? audio.mime : null,
        speech && audio ? audio.data : null,
        JSON.stringify(channels), Number(quiet), now, dedupeKey ?? null) as OutboxRow;
      if (outcome?.episodeId) this.db.prepare(`
        INSERT INTO conversation_replies (event_id, principal, episode_id, created_at_ms, text) VALUES (?, ?, ?, ?, ?)
      `).run(row.id, principal, outcome.episodeId, now, text);
      this.db.prepare(`
        DELETE FROM outbox_events WHERE principal = ? AND seq <= (
          SELECT seq FROM outbox_events WHERE principal = ? ORDER BY seq DESC LIMIT 1 OFFSET 200
        )
      `).run(principal, principal);
      this.db.prepare(
        'UPDATE outbox_events SET audio_mime = NULL, audio_data = NULL WHERE audio_data IS NOT NULL AND created_at_ms < ?',
      ).run(now - 24 * hourMs);
      return { event: outboxView(row) };
    });
    if (result.duplicate) return result.duplicate;
    const { event } = result;
    for (const listener of this.outboxListeners) {
      try { listener(event, Boolean(outcome?.episodeId)); } catch { /* Subscribers cannot undo committed delivery. */ }
    }
    return { seq: event.seq, id: event.id, quietDowngraded: event.quietDowngraded, audio: event.audio !== undefined };
  }

  pruneExpiredAudio(maxAgeMs = 24 * hourMs) {
    const cutoff = this.now() - maxAgeMs;
    const result = this.db.prepare(
      'UPDATE outbox_events SET audio_mime = NULL, audio_data = NULL WHERE audio_data IS NOT NULL AND created_at_ms < ?',
    ).run(cutoff);
    return Number(result.changes ?? 0);
  }

  latestOutboxSeq(principal: string) {
    const row = this.db.prepare('SELECT max(seq) AS seq FROM outbox_events WHERE principal = ?').get(principal) as { seq: number | null };
    return row.seq ?? 0;
  }

  episodeReplies(principal: string, episodeId: string) {
    return this.db.prepare(`
      SELECT event_id AS id, created_at_ms AS timestamp, text FROM conversation_replies
      WHERE principal = ? AND episode_id = ? ORDER BY created_at_ms, rowid
    `).all(principal, episodeId) as { id: string; timestamp: number; text: string }[];
  }

  nextOutboxEvent(principal: string, after: number, excludeReplies = false) {
    const row = this.db.prepare(`
      SELECT * FROM outbox_events e WHERE principal = ? AND seq > ? AND (? = 0 OR NOT EXISTS (
        SELECT 1 FROM conversation_replies WHERE event_id=e.id AND principal=e.principal
      )) ORDER BY seq LIMIT 1
    `).get(principal, after, Number(excludeReplies)) as OutboxRow | undefined;
    return row && outboxView(row);
  }

  outboxAudio(principal: string, id: string) {
    const row = this.db.prepare('SELECT urgency, audio_mime, audio_data FROM outbox_events WHERE principal = ? AND id = ?')
      .get(principal, id) as Pick<OutboxRow, 'urgency' | 'audio_mime' | 'audio_data'> | undefined;
    if (!row || row.audio_mime === null || row.audio_data === null ||
      mustBeQuiet(row.urgency, this.getPolicy(principal), this.now())) return;
    return { mime: row.audio_mime, data: row.audio_data };
  }

  forDelivery(event: ProactiveEvent) {
    // A reconnect or slow subscriber can reach a previously spoken event after quiet hours begin.
    if (event.speechText === undefined && event.audio === undefined && event.audioRef === undefined) return event;
    if (!event.quietDowngraded && !mustBeQuiet(event.urgency, this.getPolicy(event.principalId), this.now())) return event;
    const { speechText: _speech, audio: _audio, audioRef: _audioRef, ...visual } = event;
    return { ...visual, quietDowngraded: true };
  }

  forStreamDelivery(event: ProactiveEvent) {
    const { audio, ...payload } = this.forDelivery(event);
    return audio ? { ...payload, audioRef: `/v1/events/${encodeURIComponent(event.id)}/audio?principal=${encodeURIComponent(event.principalId)}` }
      : payload;
  }
}
