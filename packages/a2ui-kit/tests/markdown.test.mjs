import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMarkdownToFragment } from '@homeview/a2ui-kit';

// A small DOM double for Node. Strings passed to append are text nodes.
class Element {
  children = [];
  constructor(tag) { this.tag = tag; }
  append(...children) {
    for (const child of children) {
      if (child instanceof Element && child.tag === '#fragment') this.append(...child.children);
      else if (child !== '') this.children.push(child);
    }
  }
  insert(tag) {
    const child = new Element(tag);
    this.append(child);
    return child;
  }
  createTHead() { return this.insert('thead'); }
  createTBody() { return this.insert('tbody'); }
  insertRow() { return this.insert('tr'); }
  insertCell() { return this.insert('td'); }
  find(tag) {
    return this.children.flatMap(child => typeof child === 'string' ? []
      : [...(child.tag === tag ? [child] : []), ...child.find(tag)]);
  }
  get textContent() {
    return this.children.map(child => typeof child === 'string' ? child : child.textContent).join('');
  }
}

const document = {
  createElement: tag => new Element(tag),
  createDocumentFragment: () => new Element('#fragment'),
};

test('renders the supported Markdown blocks and inline formatting as DOM nodes', () => {
  const input = [
    '# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six', '',
    '**bold** *italic* `code`', '',
    '> A quote', '', '- An item', '  - Nested', '', '3. A numbered item',
    '', '~~~js', '<example>& text', '~~~', '', '---',
    '', '| Name | Qty |', '| --- | ---: |', '| Apple | 1 |',
  ].join('\n');
  const result = renderMarkdownToFragment(input, document);
  assert.deepEqual(result.children.map(child => child.tag),
    ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'blockquote', 'ul', 'ol', 'pre', 'hr', 'div']);
  assert.equal(result.find('strong')[0].textContent, 'bold');
  assert.equal(result.find('em')[0].textContent, 'italic');
  assert.deepEqual(result.find('code').map(node => node.textContent), ['code', '<example>& text']);
  assert.equal(result.find('ul').length, 2);
  assert.equal(result.find('ol')[0].start, 3);
  assert.equal(result.find('th')[1].scope, 'col');
  assert.equal(result.find('td')[1].className, 'hv-align-right');
});

test('keeps raw HTML as text and only emits absolute HTTP and HTTPS links', () => {
  const input = '<img src=x onerror=alert(1)> <script>bad()</script> &lt;img&gt;\n\n'
    + '[js](javascript:alert(1)) [data](data:text/html,%3Cscript%3E) [relative](/foo) [scheme-relative](//example.net) '
    + '[https](https://example.test/a) [http](http://example.test/b)';
  const result = renderMarkdownToFragment(input, document);
  assert.equal(result.find('script').length, 0);
  assert.equal(result.find('img').length, 0);
  assert.match(result.textContent, /<img src=x onerror=alert\(1\)> <script>bad\(\)<\/script> &lt;img&gt;/);
  assert.deepEqual(result.find('a').map(({ href, target, rel }) => [href, target, rel]), [
    ['https://example.test/a', '_blank', 'noopener noreferrer'],
    ['http://example.test/b', '_blank', 'noopener noreferrer'],
  ]);
});
