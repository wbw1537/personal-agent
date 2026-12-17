import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, Fragment } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../src/markdown.ts';

const html = text => renderToStaticMarkup(createElement(Fragment, null, renderMarkdown(text)));

test('opens the Console browser in a new tab and keeps other relative links inert', () => {
  const output = html('[查看](/browser) [其他](/browser?target=x) [接口](/v1/console/browser)');
  assert.match(output, /<a href="\/browser" target="_blank" rel="noopener noreferrer">查看<\/a> 其他 接口/);
});

test('escapes raw HTML and blocks unsafe link protocols', () => {
  const output = html([
    '<script>alert(1)</script><img src=x onerror=alert(2)>',
    '[JS](javascript:alert(1)) [Mixed](JaVaScRiPt:alert(2)) [Entity](javascript&#58;alert(3))',
    '[Data](data:text/html,foo) [Relative](//outside.test) [Mail](mailto:hello@example.test)',
    '![Image](https://example.test/test.png) <a href="https://example.test">literal HTML</a>',
  ].join('\n'));
  assert.match(output, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&lt;img src=x onerror=alert\(2\)&gt;/);
  assert.doesNotMatch(output, /<(?:script|img|a)\b/i);
  assert.match(output, /JS Mixed Entity\nData Relative Mail/);
});

test('renders headings, formatting, links, code, lists, quotes and tables', () => {
  const output = html([
    '## 今日',
    '',
    '**bold** and *italic* with `inline` then [safe](https://example.test/a(b)?x=1&y=2).',
    '',
    '> quoted',
    '',
    '- first',
    '  - nested',
    '- second',
    '',
    '3. ordered',
    '4. next',
    '',
    '| Name | Value |',
    '| --- | ---: |',
    '| a \\| b | 1 |',
    '',
    '```html',
    '<img onerror="never()">',
    '```',
  ].join('\n'));
  assert.match(output, /<h2>今日<\/h2>/);
  assert.match(output, /<strong>bold<\/strong> and <em>italic<\/em> with <code>inline<\/code>/);
  assert.match(output, /<a href="https:\/\/example\.test\/a\(b\)\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">safe<\/a>/);
  assert.match(output, /<blockquote><p>quoted<\/p><\/blockquote>/);
  assert.match(output, /<ul><li><p>first<\/p><ul><li><p>nested<\/p><\/li><\/ul><\/li><li><p>second/);
  assert.match(output, /<ol start="3"><li><p>ordered/);
  assert.match(output, /<table>.*<th scope="col" class="align-right">Value<\/th>.*>a \| b<\/td>/);
  assert.match(output, /<pre><code>&lt;img onerror=&quot;never\(\)&quot;&gt;<\/code><\/pre>/);
  assert.match(html('[HTTP](http://example.test)'), /href="http:\/\/example\.test\/"/);
  assert.match(html('# C# ###'), /<h1>C#<\/h1>/);
});

test('handles unfinished fenced code and malformed destinations during streaming', () => {
  assert.match(html('```js\none < two'), /<pre><code>one &lt; two<\/code><\/pre>/);
  assert.doesNotMatch(html('[incomplete](https://example.test/' + 'x'.repeat(10_000)), /<a\b/);
});
