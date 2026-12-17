import { modelSelection, modelSettings, thinkingLevelInput } from './contract.js';
import { formatSettings } from './output-formats.js';
import { parse } from 'yaml';
import { z } from 'zod';
import { extensionManifestSchema, forbiddenExtensionTools, toolPatternRegex } from './extensions.js';
import { mcpFile } from './runtime-mcp.js';
import type { sandboxToolFromEnv } from './sandbox.js';

const id = /^[a-z][a-z0-9-]{0,31}$/;
const description = z.string().trim().min(1).max(300);
const role = z.strictObject({
  description,
  instructions: z.string().max(2500),
  model: modelSelection.optional(),
  thinking: thinkingLevelInput.optional(),
  allowedTools: z.array(z.string().regex(toolPatternRegex)).max(32),
  skills: z.array(z.string().regex(id)).max(8).default([]),
});
const skill = z.strictObject({ name: z.string().regex(id), description });
export type Files = Record<string, string>;

export function paths(key: string) {
  if (key === 'mcp.json' || key === 'formats.json' || key === 'models.json') return [key];
  if (/^skills\/[a-z][a-z0-9-]{0,31}\/SKILL\.md$/.test(key)) return [key];
  if (/^agents\/[a-z][a-z0-9-]{0,31}\.json$/.test(key)) return [key];
  if (/^extensions\/[a-z][a-z0-9_-]{0,63}$/.test(key)) return [key + '/manifest.json', key + '/handler.js'];
  throw Error('Unsupported resource path');
}

export function parseResource(key: string, files: Files) {
  const expected = paths(key);
  if (
    Object.keys(files).length !== expected.length ||
    expected.some(
      (path) =>
        !Object.hasOwn(files, path) ||
        typeof files[path] !== 'string' ||
        !files[path]!.trim() ||
        files[path]!.includes('\0'),
    ) ||
    Buffer.byteLength(JSON.stringify(files)) > 48000
  )
    throw Error('Invalid resource files');
  const body = files[expected[0]!]!;
  if (key === 'formats.json') return { kind: 'formats', settings: formatSettings.parse(JSON.parse(body)) } as const;
  if (key === 'models.json') return { kind: 'models', settings: modelSettings.parse(JSON.parse(body)) } as const;
  if (key === 'mcp.json') return { kind: 'mcp', ...mcpFile.parse(JSON.parse(body)) } as const;
  const name = key.split('/')[1]!.replace(/\.json$/, '');
  if (key.startsWith('agents/')) return { kind: 'agent', name, ...role.parse(JSON.parse(body)) } as const;
  if (key.startsWith('skills/')) {
    const match = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)/.exec(body);
    if (!match || match[1]!.length > 1024 || !match[2]!.trim() || body.length > 12000) throw Error('Invalid SKILL.md');
    const meta = skill.parse(parse(match[1]!, { maxAliasCount: 0 }));
    if (meta.name !== name) throw Error('Skill name mismatch');
    return { kind: 'skill', ...meta, body: match[2]! } as const;
  }
  const manifest = extensionManifestSchema.parse(JSON.parse(body));
  if (manifest.allowedTools.some((t) => forbiddenExtensionTools.has(t))) throw Error('Forbidden tool');
  return { kind: 'extension', name, manifest, code: files[expected[1]!]! } as const;
}
export type Resource = ReturnType<typeof parseResource>;

// Execute the fixed reader inside the existing sandbox. No host access to workspace paths.
// Pin each component with openat and refuse links, special files and oversized output.
export function readDraft(bind: NonNullable<Awaited<ReturnType<typeof sandboxToolFromEnv>>>) {
  return async (key: string, signal: AbortSignal): Promise<Files> => {
    const command =
      "python3 -I - <<'PY'\n" +
      'import os,stat,json\nfiles={}\nfor path in ' +
      JSON.stringify(paths(key)) +
      ':\n' +
      ' parts=path.split("/")\n fd=os.open("/workspace",os.O_DIRECTORY)\n' +
      ' for part in [".agent"]+parts[:-1]:\n  fd=os.open(part,os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)\n' +
      ' fd=os.open(parts[-1],os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=fd)\n' +
      ' s=os.fstat(fd)\n assert stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_size<=48000\n' +
      ' data=os.read(fd,48001)\n assert len(data)==s.st_size\n files[path]=data.decode()\n' +
      'print(json.dumps(files,ensure_ascii=False))\nPY';
    const result = await bind(() => signal).execute(
      'draft',
      { command, timeout: 5 },
      signal,
      undefined,
      undefined as never,
    );
    const output = result.content.map((x) => (x.type === 'text' ? x.text : '')).join('');
    return JSON.parse(output);
  };
}
