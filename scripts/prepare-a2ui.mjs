// Temporary until @a2ui/web_core uses Zod 4 natively. Run from each npm project.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const core = resolve('node_modules/@a2ui/web_core');
const zod = resolve('node_modules/zod');
const read = path => readFileSync(path, 'utf8');
assert.equal(JSON.parse(read(core + '/package.json')).version, '0.18.0');
assert.equal(JSON.parse(read(zod + '/package.json')).version, '4.6.7');
const fromCore = createRequire(core + '/package.json');
assert.equal(fromCore.resolve('zod/package.json'), zod + '/package.json');

// A2UI uses ZodEffects and v3 schema metadata, including in its declarations.
for (const name of readdirSync(core + '/src', { recursive: true })) {
  if (!/\.(js|d\.ts)$/.test(name)) continue;
  const file = core + '/src/' + name;
  const source = read(file);
  const updated = source.replace(/from 'zod'/g, "from 'zod/v3'").replaceAll('import("zod")', 'import("zod/v3")');
  if (updated !== source) writeFileSync(file, updated);
}

// GHSA-mrhx-c7xc-m3w5. The v4 parser caps collections before parsing
// children. Its v3 compatibility build still traverses them after too_big.
// Preserve the original issue and abort only the oversized branches.
for (const ext of ['js', 'cjs']) {
  const file = zod + '/v3/types.' + ext;
  const original = read(file);
  let source = original;
  const abort = ext === 'js' ? 'return INVALID;' : 'return parseUtil_js_1.INVALID;';
  for (const [anchor, replacement] of [
    ['message: def.exactLength.message,', 'if (tooBig) ' + abort + '\n                status.dirty();'],
    ['message: def.maxLength.message,', abort],
    ['message: def.maxSize.message,', abort],
    ['if (!rest && ctx.data.length > this._def.items.length)', abort],
  ]) {
    const start = source.indexOf(anchor);
    assert(start >= 0 && source.lastIndexOf(anchor) === start, 'Review Zod patch for ' + anchor);
    const end = source.indexOf('\n        }', start);
    const block = source.slice(start, end);
    if (block.includes(replacement)) continue;
    assert(block.includes('status.dirty();'), 'Unexpected Zod validation branch');
    source = source.slice(0, start) + block.replace('status.dirty();', replacement) + source.slice(end);
  }
  if (source !== original) writeFileSync(file, source);
}

// Exercise both resolver paths after clean installs and repeated npm installs.
for (const { z } of [await import(pathToFileURL(zod + '/v3/index.js')), fromCore('zod/v3')]) {
  let visits = 0;
  const element = z.number().refine(() => { visits++; return true; });
  for (const [schema, input] of [
    [z.array(element).max(1), [1, 2]],
    [z.array(element).length(1), [1, 2]],
    [z.tuple([element]), [1, 2]],
    [z.set(element).max(1), new Set([1, 2])],
  ]) {
    assert.equal(schema.safeParse(input).error.issues[0].code, 'too_big');
    assert.equal((await schema.safeParseAsync(input)).error.issues[0].code, 'too_big');
  }
  assert.equal(visits, 0);
  assert.deepEqual(z.array(element).max(1).parse([1]), [1]);
  assert.equal(visits, 1);
}
