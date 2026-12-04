function element<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, ...content: (Node | string)[]) {
  const node = doc.createElement(tag);
  node.append(...content);
  return node;
}

function safeLink(destination: string) {
  if (!/^https?:\/\//i.test(destination) || /[\s\p{Cc}]/u.test(destination)) return;
  try {
    const url = new URL(destination);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch { /* Leave an invalid destination as plain text. */ }
}

function inline(doc: Document, text: string, insideLink = false, depth = 0): DocumentFragment {
  const result = doc.createDocumentFragment();
  if (depth >= 8) {
    result.append(text);
    return result;
  }
  const pattern = /\\(?<escape>[\\`*_{}\[\]()#+.!|>~-])|(?<ticks>`+)(?<code>[^`\n]+?)\k<ticks>(?!`)|(?<image>!)?\[(?<label>[^\[\]\n]+)\]\((?<destination><[^\n<>]*>|(?:[^\s()<>]|\([^\s()]*\))+)\)|(?<mark>\*{1,3}|(?<![\p{L}\p{N}_])_{1,3})(?=\S)(?<emphasis>[^\n]+?)\k<mark>(?![*_])|<[^<>\n]*>/gu;
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    const { escape, code, image, label, destination, mark, emphasis } = match.groups!;
    result.append(text.slice(end, match.index));
    if (escape) result.append(escape);
    else if (code !== undefined) {
      const content = /^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code;
      result.append(element(doc, 'code', content));
    } else if (label && !image && !insideLink) {
      const href = safeLink(destination.replace(/^<|>$/g, ''));
      const children = inline(doc, label, true, depth + 1);
      if (href) {
        const link = element(doc, 'a', children);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        result.append(link);
      } else result.append(children);
    } else if (mark) {
      const children = inline(doc, emphasis, insideLink, depth + 1);
      result.append(mark.length === 3 ? element(doc, 'strong', element(doc, 'em', children))
        : element(doc, mark.length === 2 ? 'strong' : 'em', children));
    } else result.append(match[0]);
    end = match.index + match[0].length;
  }
  result.append(text.slice(end));
  return result;
}

const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/;
const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/;
const quote = /^ {0,3}>[ \t]?/;
const listItem = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/;
const rule = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function cells(line: string) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim());
}

function tableStarts(lines: string[], index: number) {
  if (!lines[index]?.includes('|') || !lines[index + 1]?.includes('|')) return false;
  const separator = cells(lines[index + 1]);
  return separator.length === cells(lines[index]).length && separator.every(cell => /^:?-{3,}:?$/.test(cell));
}

function blockStarts(lines: string[], index: number) {
  const line = lines[index];
  return fence.test(line) || heading.test(line) || quote.test(line) || listItem.test(line)
    || rule.test(line) || tableStarts(lines, index);
}

function renderList(doc: Document, lines: string[], start: number, first: RegExpExecArray, depth: number) {
  const ordered = /^\d/.test(first[2]);
  const indentation = first[1].length;
  const list = doc.createElement(ordered ? 'ol' : 'ul');
  if (ordered) (list as HTMLOListElement).start = parseInt(first[2], 10);
  let index = start;
  while (index < lines.length) {
    const match = listItem.exec(lines[index]);
    if (!match || match[1].length !== indentation || /^\d/.test(match[2]) !== ordered || rule.test(lines[index])) break;
    const indent = match[1].length + match[2].length + match[3].length;
    const content = [match[4]];
    index++;
    while (index < lines.length) {
      const line = lines[index];
      if (line.trim() && line.startsWith(' '.repeat(indent))) {
        content.push(line.slice(indent));
        index++;
      } else if (!line.trim() && lines[index + 1]?.startsWith(' '.repeat(indent))) {
        content.push('');
        index++;
      } else break;
    }
    list.append(element(doc, 'li', blocks(doc, content, depth + 1)));
    if (!lines[index]?.trim() && listItem.test(lines[index + 1] ?? '')) index++;
  }
  return { index, list };
}

function renderTable(doc: Document, lines: string[], start: number) {
  const headers = cells(lines[start]);
  const alignments = cells(lines[start + 1]).map(cell => cell.endsWith(':')
    ? cell.startsWith(':') ? 'center' : 'right' : 'left');
  const table = doc.createElement('table');
  const head = table.createTHead().insertRow();
  for (const [column, value] of headers.entries()) {
    const cell = element(doc, 'th', inline(doc, value));
    cell.scope = 'col';
    cell.className = 'hv-align-' + alignments[column];
    head.append(cell);
  }
  const body = table.createTBody();
  let index = start + 2;
  while (lines[index]?.trim() && lines[index].includes('|') && !blockStarts(lines, index)) {
    const values = cells(lines[index++]);
    const row = body.insertRow();
    for (const column of headers.keys()) {
      const cell = row.insertCell();
      cell.className = 'hv-align-' + alignments[column];
      cell.append(inline(doc, values[column] ?? ''));
    }
  }
  const scroll = element(doc, 'div', table);
  scroll.className = 'hv-table-scroll';
  return { index, scroll };
}

function blocks(doc: Document, lines: string[], depth = 0): DocumentFragment {
  const result = doc.createDocumentFragment();
  if (depth >= 12) {
    result.append(lines.join('\n'));
    return result;
  }
  let index = 0;
  while (index < lines.length) {
    const start = index;
    const line = lines[index++];
    if (!line.trim()) continue;
    const code = fence.exec(line);
    const title = heading.exec(line);
    const item = listItem.exec(line);
    if (code) {
      const close = new RegExp('^ {0,3}' + code[1][0] + '{' + code[1].length + ',}[ \\t]*$');
      const content: string[] = [];
      while (index < lines.length && !close.test(lines[index])) content.push(lines[index++]);
      if (index < lines.length) index++;
      result.append(element(doc, 'pre', element(doc, 'code', content.join('\n'))));
    } else if (title) {
      const tag = ('h' + title[1].length) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      result.append(element(doc, tag, inline(doc, title[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim())));
    } else if (quote.test(line)) {
      const quoted = [line.replace(quote, '')];
      while (quote.test(lines[index] ?? '')) quoted.push(lines[index++].replace(quote, ''));
      result.append(element(doc, 'blockquote', blocks(doc, quoted, depth + 1)));
    } else if (rule.test(line)) {
      result.append(doc.createElement('hr'));
    } else if (item) {
      const next = renderList(doc, lines, start, item, depth);
      result.append(next.list);
      index = next.index;
    } else if (tableStarts(lines, start)) {
      const next = renderTable(doc, lines, start);
      result.append(next.scroll);
      index = next.index;
    } else {
      const paragraph = [line];
      while (lines[index]?.trim() && !blockStarts(lines, index)) paragraph.push(lines[index++]);
      result.append(element(doc, 'p', inline(doc, paragraph.join('\n'))));
    }
  }
  return result;
}

export function renderMarkdownToFragment(text: string, doc: Document = document): DocumentFragment {
  return blocks(doc, text.replace(/\r\n?/g, '\n').split('\n'));
}
