import { summarizeA2uiToolArgs } from './a2ui.js';

const credentialName = /\b(?:authorization|bearer|password|passwd|passphrase|secret|cookie|(?:[a-z0-9]+[-_])*(?:api[-_]?key|token|credentials?|private[-_]?key))\b/i;
const shellCredentialArgument = /(?:^|[\s;&|])(?:[a-z_][\w]*=|(?:--(?:user|proxy-user|header|proxy-header|data(?:-raw|-binary|-urlencode)?|form|env)|-[uUHdF])(?:=|\s|$))/i;
const credentialValue = /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]{8,}|github_pat_[\w]{8,}|xox[baprs]-[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\da-f]{32,}|[\w+/=-]{32,})\b/gi;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function safePreview(value: unknown) {
  if (typeof value !== 'string') return;
  if (credentialName.test(value) || /-----BEGIN |\b(?:https?|ssh):\/\//i.test(value)) return '[redacted]';
  return value.replace(credentialValue, '[redacted]').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ')
    .trim().slice(0, 160).replace(/[\uD800-\uDBFF]$/, '') || undefined;
}

function codemodeSummary(code: unknown) {
  if (typeof code !== 'string') return;
  const names = new Set<string>();
  // Match calls outside comments and string literals. Bracket notation is a tool reference.
  const references = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\btools(?:\s*\.\s*([\w$]+(?:\s*\.\s*[\w$]+)?)|\s*\[\s*["']([\w$]+)["']\s*\])\s*\(|\b(knowledge_overview|worker_sessions|worker_task|query_backup_status|searchTools)\s*\(/g;
  for (const match of code.matchAll(references)) {
    const reference = match[1] ?? match[2] ?? match[3];
    if (!reference) continue;
    const name = reference.replace(/\s+/g, '');
    names.add(name.replace(/^mcp__[a-z0-9_]+?__/i, ''));
    if (names.size >= 8) break;
  }
  return [...names].join(', ');
}

function homeAssistantSummary(args: Record<string, unknown>) {
  const targets = [args, asRecord(args.target), asRecord(args.service_data)];
  return targets.flatMap(target => {
    if (!target) return [];
    return ['entity_id', 'entityId', 'area_id', 'device_id', 'area', 'domain', 'name', 'target'].flatMap(key => {
      const value = target[key];
      return (Array.isArray(value) ? value.slice(0, 8) : [value]).filter(part => typeof part === 'string');
    });
  }).join(', ');
}

// Inspect before redaction so opening a URL need not expose it to the Console.
export function isBrowserCommand(tool: string, input: unknown) {
  const command = asRecord(input)?.command;
  return tool === 'bash' && typeof command === 'string'
    && /\b(?:playwright(?:-cli)?|connectOverCDP|connect_over_cdp|agent-browser:9223)\b/i.test(command);
}

export function toolSummary(tool: string, input: unknown): string | undefined {
  const args = asRecord(input);
  if (!args) return;
  switch (tool) {
    // Surfaces can include private form data and action context. Summarize the operation only.
    case 'render_a2ui': return safePreview(summarizeA2uiToolArgs(args));
    case 'codemode': return safePreview(codemodeSummary(args.code));
    case 'update_state': return safePreview(args.action);
    case 'history_search': return safePreview(args.query) ?? safePreview(args.episode_id);
    case 'bash': return typeof args.command === 'string' && shellCredentialArgument.test(args.command)
      ? '[redacted]' : safePreview(args.command);
    case 'web_search': return safePreview(args.query);
    case 'spawn_subagent': return safePreview([args.model, args.task].filter(part => typeof part === 'string').join(' · '));
    case 'extension_manage': return safePreview([args.action, args.id].filter(part => typeof part === 'string').join(' '));
    case 'extension_call': return safePreview(args.id);
    default: return tool.startsWith('mcp__ha__') ? safePreview(homeAssistantSummary(args)) : undefined;
  }
}
