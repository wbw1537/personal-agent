import { z } from 'zod';
import type { ConsoleReader } from './console-episodes.js';

export const principalPattern = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const modelAliasPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const physicalModelIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-zA-Z0-9._:-]{1,160}$/;
const modelSelection = z.string().refine(value => modelAliasPattern.test(value) || physicalModelIdPattern.test(value));
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const thinkingLevelInput = z.enum(thinkingLevels);
export const defaultAgentPrincipal = 'wbw1537';
export const maxContextBriefBytes = 4096;

export const turnInput = z.strictObject({
  version: z.literal(1), sessionId: z.string().regex(/^[a-z0-9-]{1,80}$/),
  principalId: z.string().regex(principalPattern).optional(),
  interrupt: z.boolean().optional(),
  timezone: z.string().min(1).max(64).optional(),
  text: z.string().trim().min(1).max(32_000),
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
});
export const urgencies = ['low', 'normal', 'critical'] as const;
export type Urgency = typeof urgencies[number];
export const triggerSourcePattern = /^[a-z][a-z0-9_-]{0,31}$/;
export const webhookSources = ['ha', 'codex', 'windmill', 'custom'] as const;
export const triggerSources = [...webhookSources, 'schedule'] as const;
export type TriggerSource = string;
export const triggerDecisions = ['ignored_off', 'observed', 'deduped', 'cooldown', 'queued_auto', 'unmatched'] as const;
export type TriggerDecision = typeof triggerDecisions[number];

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
export type ProactiveEvent = {
  seq: number; id: string; principalId: string; urgency: Urgency; title?: string; text: string;
  speechText?: string; audio?: { mime: string; data: string }; scene?: { xml: string; ttlSeconds?: number };
  channels: string[]; quietDowngraded: boolean; createdAt: string;
};

export type Turn = z.infer<typeof turnInput> & {
  // Internal-only metadata. The strict HTTP turn schema never accepts this field.
  trigger?: {
    source: TriggerSource; kind: string; ruleId?: string; quietHours: boolean;
    model?: string; eventId?: string;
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
  timezone?: string;
  isTrigger?: boolean;
  notifyOnComplete?: boolean;
  trigger?: Turn['trigger'];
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
  version: 1; text: string; speech?: string; scene?: { xml: string; ttlSeconds?: number };
  usage?: TurnUsage; superseded?: true;
};
export type TurnStreamEvent =
  | { type: 'meta'; turnId: string; principalId: string; sessionId: string; replyModes: string[] }
  | { type: 'status'; phase: 'queued' | 'thinking' | 'tool_start' | 'tool_end'; tool?: string; isError?: boolean;
    summary?: string; durationMs?: number }
  | { type: 'text_delta'; delta: string }
  | { type: 'scene'; xml: string; ttlSeconds?: number }
  | { type: 'speech_override'; text: string }
  // Internal delivery notifications, consumed by the HTTP stream.
  | { type: 'speech_cancel' }
  | { type: 'superseded'; output: Output };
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
  principalId?: (turn: Turn) => string;
  validateTurn?: (turn: Turn) => void;
  bindMailbox?: (mailbox: import('./mailbox.js').PrincipalMailbox) => void;
  steer?: (turn: Turn, signal: AbortSignal, onEvent?: TurnEventListener) => Promise<Output> | undefined;
  compact?: (request: CompactRequest, signal: AbortSignal) => Promise<CompactResult>;
  runSubagent?: (request: SubagentRequest, signal: AbortSignal) => Promise<SubagentResult>;
  hasModelAlias?: (alias: string) => boolean;
  console?: ConsoleReader;
  close?: () => Promise<void>;
  automation?: import('./automation.js').AutomationStore;
};
