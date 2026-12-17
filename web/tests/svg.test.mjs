import assert from 'node:assert/strict';
import test from 'node:test';
import { SvgStream, colors } from '../src/svg.ts';
import { renderMarkdown } from '../src/markdown.ts';
import { sanitizeSpeechText } from '../src/voice-protocol.ts';

const start = '<svg viewBox="0 0 340 140"><title>图示</title><g>';
const node = '<rect width="80" fill="soft" rx="8"/>';
const end = '<text x="4">A &amp; B</text></g></svg>';

test('an open SVG fence can paint a shape before the following text and closing tags', () => {
  const stream = new SvgStream();
  let state;
  const code = start + node + end;
  for (let i = 1; i <= code.length; i++) {
    state = stream.update(code.slice(0, i), false);
    assert.equal(state.failed, false);
    if (i === start.length + node.length - 1) assert.equal(state.root.children[1].children.length, 0);
    if (i === start.length + node.length) {
      assert.equal(state.root.children[1].children[0].attrs.fill, colors.soft);
      assert.equal(state.root.children[1].children.length, 1);
    }
  }
  const result = stream.update(code, true);
  assert.equal(result.root.children[1].children[1].text, 'A & B');
  assert.deepEqual(result, new SvgStream().update(code, true));
  assert.equal(stream.update('replaced', true), undefined);
});

test('invalid input never enters a rendered node, preserving preceding valid shapes', () => {
  for (const unsafe of ['<script/>', '<foreignObject/>', '<image href="https://example.org"/>',
    '<path onclick="bad"/>', '<rect style="display:none"/>', '<use href="#bad"/>',
    '<circle fill="url(#bad)"/>', '<animate/>', '<text>&xxe;</text>']) {
    const result = new SvgStream().update(start + node + unsafe + end, true);
    assert.equal(result.failed, true, unsafe);
    assert.equal(result.root.children[1].children[0].name, 'rect');
    assert.ok(result.root.children[1].children.slice(1).every(n => n.name === 'text' && !n.text));
  }
  for (const code of ['<!DOCTYPE svg>' + start, start + '<g>'.repeat(15), start + node.repeat(481),
    '<svg viewBox="0 0 1 8192"/>', '<svg/>', start + ' '.repeat(48000), start + node]) {
    assert.equal(new SvgStream().update(code, true).failed, true);
  }
});

test('one completed diagram is independent of subsequent streaming blocks and speech', () => {
  const seen = [];
  const text = '关系\n~~~mermaid\nflowchart TD\nA --> B\n~~~\n```svg\n' + start + node;
  renderMarkdown(text, (code, language, key, closed) => { seen.push([language, closed]); });
  assert.deepEqual(seen, [['mermaid', true], ['svg', false]]);
  assert.equal(sanitizeSpeechText(text), '关系 图示 图示');
});

test('Mermaid supports the advertised families with local theme and no remote imports or inline CSS', async () => {
  const { layoutMermaid } = await import('../src/mermaid-layout.ts');
  for (const source of ['flowchart TD\nA[开始] --> B[完成]', 'sequenceDiagram\nA->>B: Hello',
    'stateDiagram-v2\nIdle --> Active', 'classDiagram\nA --> B', 'erDiagram\nUSER ||--o{ LOGIN : owns']) {
    const svg = layoutMermaid(source);
    assert.match(svg, /^<svg /);
    assert.doesNotMatch(svg, /@import|<style|\sstyle=|var\(--/);
  }
  for (const code of ['pie', 'graph TD\nclick A "https://example.org"', 'graph LR\n%%{init: {}}%%',
    'graph TD\nA[<script>]', 'graph TD' + ' '.repeat(12000)]) assert.equal(layoutMermaid(code), '');
});

test('dark mode changes semantic colors on both renderers and preserves literal colors', async () => {
  const { darkColors } = await import('../src/svg.ts');
  const { layoutMermaid } = await import('../src/mermaid-layout.ts');
  const svg = new SvgStream(darkColors).update(start + node + '<circle fill="#ffee00"/>' + end, true);
  assert.equal(svg.root.children[1].children[0].attrs.fill, darkColors.soft);
  assert.equal(svg.root.children[1].children[1].attrs.fill, '#ffee00');
  const diagram = 'flowchart TD\nA --> B';
  assert.ok(layoutMermaid(diagram, true).includes(darkColors.accent));
  assert.ok(layoutMermaid(diagram).includes(colors.accent));
});
