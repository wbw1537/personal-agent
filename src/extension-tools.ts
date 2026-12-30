import { defineTool } from '@earendil-works/pi-coding-agent';
import Type from 'typebox';
import type { TProperties } from 'typebox';
import type { WorkerCall } from './mcp.js';
import type { AutomationStore } from './automation.js';
import { extensionError, ExtensionInputError, extensionKinds, type ExtensionRuntime } from './extensions.js';

const object = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const string = (maxLength: number, minLength = 1) => Type.String({ minLength, maxLength });
const result = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });
const errorResult = (error: string) => ({ ...result({ error }), isError: true });

const manageActions = [
  'list', 'get', 'save', 'test', 'activate', 'rollback', 'disable', 'enable', 'delete', 'runs', 'kv_list',
] as const;

const mutatingActions = new Set<string>(['save', 'activate', 'rollback', 'disable', 'enable', 'delete']);

export function extensionTools(options: {
  runtime: ExtensionRuntime;
  workerCall?: WorkerCall;
  managed?: boolean;
  outerAllowedTools?: readonly string[];
  denyNotify?: boolean | (() => boolean);
  automation: AutomationStore;
  principal: string;
  signalForTurn: () => AbortSignal | undefined;
  canMutate: () => boolean;
  timezone?: string;
}) {
  const { runtime, automation, principal, signalForTurn, canMutate, timezone } = options;
  const { store } = runtime;
  const denyNotify = () => typeof options.denyNotify === 'function' ? options.denyNotify() : options.denyNotify;

  async function perform(operation: (signal: AbortSignal) => unknown) {
    const signal = signalForTurn();
    if (!signal || signal.aborted) return errorResult('Extensions unavailable for this turn.');
    try { return result(await operation(signal)); }
    catch (error) { return errorResult(extensionError(error)); }
  }

  return [
    defineTool({
      name: 'extension_manage',
      label: 'Manage extensions',
      description: options.managed ? 'Inspect active extensions and run isolated tests. Use runtime for changes.' : [
        'Manage persistent sandboxed JavaScript extensions (QuickJS WASM) with per-extension persistent KV state.',
        'Read actions (list, get, runs, kv_list, test) work in any turn; write actions (save, activate, rollback, disable, enable, delete) are foreground-only.',
        'Extension code is the body of an async function with pre-bound `input`, `meta`, `state` (get/set/delete/cas/incr/list), and `tools` (ONLY tools explicitly listed in manifest.allowedTools).',
        'Handler extensions (kind="handler") for trigger_rules/schedules must return `{ action: "noop"|"complete"|"notify"|"escalate", ... }`.',
        'Use action="test" (defaults to dryRun=true, isolating KV writes and intercepting notify_user/privileged tools; supports replayTriggerEventId and mockTools) before activate.',
      ].join(' '),
      parameters: object({
        action: Type.Union(manageActions.map(a => Type.Literal(a))),
        id: Type.Optional(string(64)),
        version: Type.Optional(Type.Integer({ minimum: 1 })),
        code: Type.Optional(string(65536)),
        manifest: Type.Optional(object({
          description: string(500),
          kind: Type.Union(extensionKinds.map(k => Type.Literal(k))),
          inputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          allowedTools: Type.Array(string(128), { maxItems: 32 }),
          timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 60000 })),
          autoRollback: Type.Optional(Type.Boolean()),
        })),
        changelog: Type.Optional(string(500, 0)),
        includeDisabled: Type.Optional(Type.Boolean()),
        includeCode: Type.Optional(Type.Boolean()),
        clearKv: Type.Optional(Type.Boolean()),
        input: Type.Optional(Type.Unknown()),
        replayTriggerEventId: Type.Optional(string(80)),
        dryRun: Type.Optional(Type.Boolean()),
        mockTools: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
        prefix: Type.Optional(string(200, 0)),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      }),
      async execute(_id, args) {
        return perform(async signal => {
          if (options.managed && mutatingActions.has(args.action)) {
            throw new ExtensionInputError('Use runtime to publish an extension change.');
          }
          if (mutatingActions.has(args.action) && !canMutate()) {
            throw new ExtensionInputError(`extension_manage action "${args.action}" is foreground-only.`);
          }
          switch (args.action) {
            case 'list':
              return store.listExtensions(principal, args.includeDisabled ?? true);
            case 'get': {
              if (!args.id) return { error: 'id is required for get.' };
              const ext = store.getExtension(principal, args.id, args.version, args.includeCode ?? true);
              return ext ?? { error: `Extension "${args.id}" not found.` };
            }
            case 'save': {
              if (!args.id || !args.code || !args.manifest) {
                return { error: 'id, code, and manifest are required for save.' };
              }
              return store.saveVersion(principal, {
                id: args.id, code: args.code, manifest: args.manifest, changelog: args.changelog,
              });
            }
            case 'activate': {
              if (!args.id) return { error: 'id is required for activate.' };
              return store.activateVersion(principal, args.id, args.version);
            }
            case 'rollback': {
              if (!args.id) return { error: 'id is required for rollback.' };
              return store.rollback(principal, args.id, args.version);
            }
            case 'disable': {
              if (!args.id) return { error: 'id is required for disable.' };
              return store.setEnabled(principal, args.id, false);
            }
            case 'enable': {
              if (!args.id) return { error: 'id is required for enable.' };
              return store.setEnabled(principal, args.id, true);
            }
            case 'delete': {
              if (!args.id) return { error: 'id is required for delete.' };
              return store.deleteExtension(principal, args.id, Boolean(args.clearKv));
            }
            case 'runs':
              return store.listRuns(principal, args.id, args.limit ?? 20);
            case 'kv_list': {
              if (!args.id) return { error: 'id is required for kv_list.' };
              return store.kvList(principal, args.id, args.prefix ?? '', args.limit ?? 50);
            }
            case 'test': {
              if (!args.id) return { error: 'id is required for test.' };
              let testInput = args.input;
              if (args.replayTriggerEventId) {
                const evt = automation.getEvent(principal, args.replayTriggerEventId);
                if (!evt) return { error: `Trigger event "${args.replayTriggerEventId}" not found.` };
                testInput = {
                  eventId: evt.id,
                  source: evt.source,
                  kind: evt.kind,
                  ruleId: evt.ruleId,
                  dedupeKey: evt.dedupeKey,
                  summary: evt.summary,
                  payload: evt.payload,
                  createdAt: evt.createdAt,
                  ...(args.input && typeof args.input === 'object' && !Array.isArray(args.input) ? { config: args.input } : {}),
                };
              }
              const latest = args.version ?? store.getExtension(principal, args.id, undefined, false)?.versions[0]?.version;
              return runtime.execute({
                principal,
                extensionId: args.id,
                caller: 'test',
                outerAllowedTools: options.outerAllowedTools, workerCall: options.workerCall, denyNotify: denyNotify(),
                input: testInput,
                signal,
                version: latest,
                dryRun: !options.managed && canMutate() ? (args.dryRun ?? true) : true,
                mockTools: options.managed ? {
                  ...Object.fromEntries((store.getExtension(principal,args.id,latest,false)?.selected?.manifest.allowedTools ?? []).map(t=>[t,{mock:true}])),
                  ...args.mockTools,
                } : args.mockTools,
                timezone,
              });
            }
          }
        });
      },
    }),
    defineTool({
      name: 'extension_call',
      label: 'Call extension',
      description: 'Execute an active saved extension by ID with JSON input. Callable directly or inside codemode via tools.extension_call({ id, input }).',
      parameters: object({
        id: string(64),
        input: Type.Optional(Type.Unknown()),
      }),
      async execute(_id, { id, input }) {
        return perform(async signal => {
          const report = await runtime.execute({
            principal, extensionId: id, caller: 'tool', input, signal, timezone, outerAllowedTools: options.outerAllowedTools, workerCall: options.workerCall,
            denyNotify: denyNotify(),
          });
          if (!report.ok) {
            throw new ExtensionInputError(report.error ?? `Extension "${id}" failed (${report.status}).`);
          }
          return {
            extensionId: report.extensionId,
            version: report.version,
            durationMs: report.durationMs,
            value: report.value,
            ...(report.output.length > 0 && { output: report.output }),
          };
        });
      },
    }),
  ];
}
