import { build } from 'esbuild';

const result = await build({
  entryPoints: ['src/fixture-main.ts'], platform: 'node', target: 'node22', format: 'esm',
  outfile: 'dist/fixture-agent.mjs', bundle: true, metafile: true, minifySyntax: true,
});

const runtime = result.metafile.outputs['dist/fixture-agent.mjs'];
if (!runtime || Object.keys(runtime.inputs).some(path =>
  path.endsWith('/pi.ts') || path.includes('/@earendil-works/') || path.includes('/@modelcontextprotocol/'))) {
  throw new Error('Fixture release unexpectedly contains a model or MCP runtime');
}
