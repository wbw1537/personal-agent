import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { validFileName, type FileRef } from './turn-files.js';
import { imageTypes, maxImageBytes, maxImages } from './turn-images.js';
import { A2UI_PROTOCOL_VERSION, type A2uiAgentMessage } from './a2ui.js';
import type { ConsoleReader } from './console-episodes.js';
import type { ModelPool } from './models.js';

export const principalPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const modelAliasPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const physicalModelIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-zA-Z0-9._:-]{1,160}$/;
export const modelSelection = z.string().refine(value => modelAliasPattern.test(value) || physicalModelIdPattern.test(value));
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const thinkingLevelInput = z.enum(thinkingLevels);
const modelChoice = z.strictObject({ model: modelSelection, thinking: thinkingLevelInput.optional() });
export const modelSettings = z.strictObject({
  default: modelChoice,
  overrides: z.strictObject({
    voice: modelChoice.optional(), trigger: modelChoice.optional(), subagent: modelChoice.optional(),
  }).optional(),
});
export type ModelSettings = z.infer<typeof modelSettings>;
export const defaultAgentPrincipal = 'wbw1537';
export const maxContextBriefBytes = 4096;

const actionIdentifier = z.string().min(1).max(120);
export const a2uiActionInput = z.strictObject({
  version: z.literal(A2UI_PROTOCOL_VERSION),
  action: z.strictObject({
    name: actionIdentifier,
    surfaceId: actionIdentifier,
    sourceComponentId: actionIdentifier,
    timestamp: z.iso.datetime({ offset: true }).max(64),
    context: z.record(z.string(), z.unknown()).refine(context => {
      try { return Buffer.byteLength(JSON.stringify(context)) <= 8192; }
      catch { return false; }
    }, 'Context must fit within 8192 UTF-8 bytes').optional(),
    userMessage: z.string().max(500).optional(),
  }),
});

// 20 MiB decoded expands to ~26.67 MiB of base64 plus the turn envelope.
export const maxTurnBodyBytes = 28 * 1024 * 1024;
const fileName = z.string().refine(validFileName);
export const attachmentId = z.uuidv4();
export const fileRefs = z.array(z.strictObject({
  id: attachmentId, name: fileName, size: z.number().int().positive().max(maxImageBytes),
})).min(1).max(maxImages);
const turnFiles = z.array(z.strictObject({
  name: fileName, data: z.string().min(1).max(4 * Math.ceil(maxImageBytes / 3)),
})).min(1).max(maxImages).transform((files, ctx) => files.map(({ name, data }) => {
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.toString('base64') !== data) ctx.addIssue({ code: 'custom', message: 'Invalid file' });
  return { id: randomUUID(), name, size: bytes.length, bytes };
}));
const turnImages = z.array(z.strictObject({
  name: fileName.optional(),
  mimeType: z.enum(imageTypes),
  data: z.string().min(1).max(4 * Math.ceil(maxImageBytes / 3)),
})).min(1).max(maxImages).transform((images, ctx) => {
  // Keep the validated binary once for both the owner's original and model input.
  let total = 0;
  const decoded = [];
  for (const { data, ...image } of images) {
    const bytes = Buffer.from(data, 'base64');
    total += bytes.length;
    if (total > maxImageBytes || bytes.toString('base64') !== data || !matchesImageType(image.mimeType, bytes)) {
      ctx.addIssue({ code: 'custom', message: 'Invalid or oversized images' });
      return z.NEVER;
    }
    decoded.push({ ...image, bytes });
  }
  return decoded;
});

function matchesImageType(mimeType: typeof imageTypes[number], bytes: Buffer) {
  const head = bytes.toString('latin1', 0, 12);
  switch (mimeType) {
    case 'image/png': return head.startsWith('\x89PNG\r\n\x1a\n');
    case 'image/jpeg': return head.startsWith('\xff\xd8\xff');
    case 'image/webp': return head.startsWith('RIFF') && head.endsWith('WEBP');
    case 'image/gif': return /^GIF8[79]a/.test(head);
  }
}

export const turnInput = z.strictObject({
  version: z.literal(1), sessionId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  principalId: z.string().regex(principalPattern).optional(),
  interrupt: z.boolean().optional(),
  timezone: z.string().min(1).max(64).optional(),
  text: z.string().trim().max(32_000).optional(),
  images: turnImages.optional(),
  files: turnFiles.optional(),
  a2uiAction: a2uiActionInput.optional(),
  request: z.enum(['chat', 'temporary', 'preview']),
  originSurfaceId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
  inputMode: z.enum(['text', 'speech']).optional(),
  replyModes: z.array(z.enum(['text', 'speech'])).min(1).max(2)
    .refine(modes => new Set(modes).size === modes.length).optional(),
  model: modelSelection.optional(),
  thinkingLevel: thinkingLevelInput.optional(),
  state: z.record(z.string().regex(/^(?:air|media)\.[a-z_0-9]+$/).max(60),
    z.strictObject({
      value: z.union([z.number(), z.string().max(400), z.array(z.number()).max(120)]),
      source: z.enum(['mock', 'navidrome', 'homeassistant']), observedAt: z.number().int(),
      expiresAt: z.number().int().optional(),
    })).refine(state => Object.keys(state).length <= 32).default({}),
}).transform((turn, ctx) => {
  if (turn.files) {
    const bytes = turn.files.reduce((n, file) => n + file.size, 0)
      + (turn.images ?? []).reduce((n, image) => n + image.bytes.length, 0);
    if (turn.request !== 'chat' || turn.interrupt || turn.a2uiAction
      || bytes > maxImageBytes || turn.files.length + (turn.images?.length ?? 0) > maxImages) {
      ctx.addIssue({ code: 'custom', message: 'Invalid attachments' });
      return z.NEVER;
    }
  }
  const action = turn.a2uiAction?.action;
  const text = turn.text || (action && (action.userMessage?.trim() || `UI action: ${action.name}`))
    || (turn.files && '[文件]') || (turn.images && '[图片]');
  if (!text) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'Text is required' });
    return z.NEVER;
  }
  return { ...turn, text };
});
export const urgencies = ['low', 'normal', 'critical'] as const;
export type Urgency = typeof urgencies[number];
export const triggerSourcePattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const webhookSources = ['ha', 'codex', 'windmill', 'custom'] as const;
export const triggerSources = [...webhookSources, 'schedule'] as const;
export type TriggerSource = string;
export const triggerDecisions = ['ignored_off', 'observed', 'deduped', 'cooldown', 'queued_auto', 'unmatched'] as const;
export type TriggerDecision = typeof triggerDecisions[number];
export const inboxPolicies = ['always', 'on_failure', 'never'] as const;
export type InboxPolicy = typeof inboxPolicies[number];
export const handlerTypes = ['agent', 'extension'] as const;
export type HandlerType = typeof handlerTypes[number];
export const fallbackPolicies = ['none', 'escalate_agent', 'notify_template'] as const;
export type FallbackPolicy = typeof fallbackPolicies[number];

export const triggerInput = z.object({
  source: z.string().regex(triggerSourcePattern).refine(value => value !== 'schedule', 'Reserved trigger source'),
  kind: z.string().trim().min(1).optional(),
  eventType: z.string().trim().min(1).optional(),
  principal: z.string().optional(),
  principalId: z.string().optional(),
  dedupeKey: z.string().max(160).optional(),
  priority: z.enum(urgencies).optional(),
  summary: z.string().max(500).optional(),
  timestamp: z.number().optional(),
  payload: z.record(z.string(), z.json())
    .refine(payload => Buffer.byteLength(JSON.stringify(payload)) <= 8192).optional(),
}).refine(input => input.kind !== undefined || input.eventType !== undefined);

export type TriggerResponse = { accepted: boolean; decision: TriggerDecision; ruleId?: string; eventId: string };
export const proactiveChannels = ['astrbot', 'android', 'surface'] as const;
export type ProactiveChannel = typeof proactiveChannels[number];
export type ProactiveEvent = {
  seq: number; id: string; principalId: string; urgency: Urgency; title?: string; text: string;
  speechText?: string; audio?: { mime: string; data: string }; audioRef?: string;
  channels: string[]; quietDowngraded: boolean; createdAt: string;
};

export type Turn = z.infer<typeof turnInput> & {
  // Internal-only metadata. The strict HTTP turn schema never accepts this field.
  runtimeAccess?: boolean;
  consoleAccess?: boolean;
  attachmentAccess?: boolean;
  worker?: import('./worker-events.js').WorkerReturn;
  workerDelivery?: import('./worker-events.js').WorkerDelivery;
  reviewBoundary?: import('./private-returns.js').ReviewBoundary;
  subagentReturn?: import('./subagents.js').SubagentReturn;
  // Additional same-work receipts claimed atomically with the first return.
  subagentBatch?: import('./subagents.js').SubagentReturn[];
  workerBatch?: import('./worker-events.js').WorkerReceipt[];
  trigger?: {
    source: TriggerSource; kind: string; ruleId?: string; quietHours: boolean;
    model?: string; eventId?: string; inboxPolicy?: InboxPolicy; exploration?: boolean;
  };
};
export type SubagentRequest = {
  principalId: string;
  task: string;
  source: string;
  contextBrief?: string;
  /** @deprecated Background sessions are always isolated. */
  inheritContext?: boolean;
  model?: string;
  thinkingLevel?: Turn['thinkingLevel'];
  timezone?: string;
  isTrigger?: boolean;
  /** @deprecated Native children always return privately. */
  notifyOnComplete?: boolean;
  inboxPolicy?: InboxPolicy;
  allowedTools?: readonly string[];
  trigger?: Turn['trigger'];
};
export type ExtensionHandlerJob = {
  principalId: string;
  extensionId: string;
  caller: 'trigger' | 'schedule';
  eventId: string;
  source: string;
  kind: string;
  ruleId?: string;
  input: Record<string, unknown>;
  timezone?: string;
  allowedTools?: readonly string[];
  denyNotify?: boolean;
  inboxPolicy?: InboxPolicy;
};
export type ExtensionHandlerDecision =
  | { ok: true; action: 'noop'; summary?: string; version: number; durationMs: number }
  | { ok: true; action: 'complete'; summary?: string; inbox?: boolean; version: number; durationMs: number }
  | {
    ok: true;
    action: 'notify';
    urgency?: Urgency;
    title?: string;
    text: string;
    speakText?: string;
    channels?: ProactiveChannel[];
    dedupeKey?: string;
    dedupeWindowSeconds?: number;
    inbox?: boolean;
    summary?: string;
    version: number;
    durationMs: number;
  }
  | {
    ok: true;
    action: 'escalate';
    context: unknown;
    instruction?: string;
    model?: string;
    allowedTools?: string[];
    version: number;
    durationMs: number;
  }
  | {
    ok: false;
    error: string;
    status: 'error' | 'timeout' | 'aborted' | 'circuit_open';
    rolledBackTo?: number;
    circuitOpened?: boolean;
    version?: number;
    durationMs: number;
  };
export type SubagentResult = {
  subagentId: string;
  modelAlias: string;
  physicalModel?: string;
  notified: boolean;
  noop: boolean;
  reportedToMain: boolean;
  summary: string;
};
export type TurnUsage = { input: number; output: number; cacheRead: number };
export type Output = {
  version: 1; text: string; speech?: string;
  a2ui?: A2uiAgentMessage[]; usage?: TurnUsage; superseded?: true;
};
export type TurnStreamEvent =
  | { type: 'meta'; turnId: string; principalId: string; sessionId: string; replyModes: string[]; diagrams?: string[]; startedAt?: number }
  | { type: 'status'; phase: 'queued' | 'thinking' | 'tool_start' | 'tool_end'; tool?: string; isError?: boolean;
    summary?: string; durationMs?: number; browserSince?: number }
  | { type: 'tool_preamble'; text: string }
  | { type: 'commentary'; text: string }
  | { type: 'text_delta'; delta: string }
  | { type: 'a2ui'; messages: A2uiAgentMessage[] }
  | { type: 'speech_override'; text: string }
  // Internal delivery notifications, consumed by the HTTP stream.
  | { type: 'activity'; waitMs: number }
  | { type: 'speech_cancel' }
  | { type: 'superseded'; output: Output };
export type ConsoleBootstrap = Pick<ModelPool, 'presets' | 'routes'> & {
  principalId: string; audioEnabled: boolean; browser?: boolean; runtimeAccess?: boolean;
  timezone: string; lifecycle: 'episode' | 'timeline'; models: ModelPool['catalog'];
  a2ui: { version: typeof A2UI_PROTOCOL_VERSION; catalogId: string };
};
export type ConsoleMessage = {
  files?: FileRef[];
  pending?: boolean;
  progress?: string;
  interruption?: 'timeout' | 'aborted' | 'error' | 'length';
  imageCount?: number;
  previews?: string[];
  diagrams?: string[];
  id: string; role: 'user' | 'assistant'; text: string; timestamp: number;
  source?: string; model?: string; thinkingLevel?: Turn['thinkingLevel'];
  toolCalls?: { id: string; name: string; summary: string; isError: boolean; durationMs?: number }[];
  a2ui?: A2uiAgentMessage[];
};
export const compactInput = z.strictObject({
  principalId: z.string().regex(principalPattern).optional(),
  sessionId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
  instructions: z.string().trim().min(1).max(2000).optional(),
  model: modelSelection.optional(),
  thinkingLevel: thinkingLevelInput.optional(),
  keepRecentTokens: z.number().int().min(0).max(64_000).optional(),
});
export type CompactInput = z.infer<typeof compactInput>;
export type CompactRequest = Omit<CompactInput, 'sessionId' | 'principalId'> & { principalId: string };
export type CompactResult =
  | {
    compacted: true;
    principalId: string;
    modelAlias: string;
    model: string;
    tokensBefore: number;
    estimatedTokensAfter?: number;
    extractedMemoriesCount: number;
    summary: string;
  }
  | {
    compacted: false;
    principalId: string;
    reason: 'already_compacted' | 'nothing_to_compact';
  };

export type TurnEventListener = (event: TurnStreamEvent) => void;
export type Runner = ((turn: Turn, signal: AbortSignal, onEvent?: TurnEventListener) => Promise<Output>) & {
  resources?: import('./runtime.js').Resources;
  subscription?: {
    probe(background?: boolean): Promise<boolean>;
    catalog(force?: boolean): Promise<Pick<ConsoleBootstrap, 'models' | 'presets'>>;
    account: import('./chatgpt.js').ChatGPT;
  };
  principalId?: (turn: Turn) => string;
  validateTurn?: (turn: Turn) => void | Promise<void>;
  busy?: () => boolean;
  ready?: () => boolean;
  bindMailbox?: (mailbox: import('./mailbox.js').PrincipalMailbox) => void;
  steer?: (turn: Turn, signal: AbortSignal, onEvent?: TurnEventListener) => Promise<Output> | undefined;
  compact?: (request: CompactRequest, signal: AbortSignal) => Promise<CompactResult>;
  runSubagent?: (request: SubagentRequest, signal: AbortSignal, stallTimeoutMs?: number) => Promise<SubagentResult>;
  runExtension?: (job: ExtensionHandlerJob, signal: AbortSignal) => Promise<ExtensionHandlerDecision>;
  recordExtensionOutcome?: (input: {
    principalId: string; id: string; source: string; status: 'completed' | 'failed';
    notified: boolean; summary: string; inboxPolicy?: InboxPolicy; recordInbox?: boolean;
  }) => void;
  console?: ConsoleReader;
  close?: () => Promise<void>;
  automation?: import('./automation.js').AutomationStore;
};
