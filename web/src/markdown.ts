import { browserLink, newTab } from './links.ts';
import { createElement as element, type ReactNode } from 'react';

type CodeRenderer = (code: string, language: string, key: number, closed: boolean) => ReactNode;

function safeLink(destination: string) {
  if (destination === browserLink.href) return destination;
  if (!/^https?:\/\//i.test(destination) || /[\s\p{Cc}]/u.test(destination)) return;
  try {
    const url = new URL(destination);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch { /* An invalid destination stays plain text. */ }
}

function inline(text: string, insideLink = false, depth = 0): ReactNode[] {
  if (depth >= 8) return [text];
  const pattern = /\\(?<escape>[\\`*_{}\[\]()#+.!|>~-])|(?<ticks>`+)(?<code>[^`\n]+?)\k<ticks>(?!`)|(?<image>!)?\[(?<label>[^\[\]\n]+)\]\((?<destination><[^\n<>]*>|(?:[^\s()<>]|\([^\s()]*\))+)\)|(?<mark>\*{1,3}|(?<![\p{L}\p{N}_])_{1,3})(?=\S)(?<emphasis>[^\n]+?)\k<mark>(?![*_])|<[^<>\n]*>/gu;
  const result: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(pattern)) {
    const key = match.index;
    const { escape, code, image, label, destination, mark, emphasis } = match.groups!;
    result.push(text.slice(end, key));
    if (escape) result.push(escape);
    else if (code !== undefined) {
      const content = /^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code;
      result.push(element('code', { key }, content));
    } else if (label && !image && !insideLink) {
      const href = safeLink(destination.replace(/^<|>$/g, ''));
      const children = inline(label, true, depth + 1);
      result.push(href ? element('a', { key, href, ...newTab }, children) : children);
    } else if (mark) {
      const children = inline(emphasis, insideLink, depth + 1);
      result.push(mark.length === 3 ? element('strong', { key }, element('em', null, children))
        : element(mark.length === 2 ? 'strong' : 'em', { key }, children));
    } else result.push(match[0]);
    end = key + match[0].length;
  }
  result.push(text.slice(end));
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

function renderList(lines: string[], start: number, first: RegExpExecArray, renderCode: CodeRenderer, depth: number) {
  const ordered = /^\d/.test(first[2]);
  const indentation = first[1].length;
  const items: ReactNode[] = [];
  let index = start;
  while (index < lines.length) {
    const match = listItem.exec(lines[index]);
    if (!match || match[1].length !== indentation || /^\d/.test(match[2]) !== ordered || rule.test(lines[index])) break;
    const key = index;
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
    items.push(element('li', { key }, blocks(content, renderCode, depth + 1)));
    if (!lines[index]?.trim() && listItem.test(lines[index + 1] ?? '')) index++;
  }
  return {
    index,
    node: element(ordered ? 'ol' : 'ul', { key: start, start: ordered ? parseInt(first[2], 10) : undefined }, items),
  };
}

function blocks(lines: string[], renderCode: CodeRenderer, depth = 0): ReactNode[] {
  if (depth >= 12) return [lines.join('\n')];
  const result: ReactNode[] = [];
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
      const closed = index < lines.length;
      if (closed) index++;
      result.push(renderCode(content.join('\n'), code[2].trim().split(/\s+/, 1)[0], start, closed));
    } else if (title) {
      result.push(element('h' + title[1].length, { key: start }, inline(title[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim())));
    } else if (quote.test(line)) {
      const quoted = [line.replace(quote, '')];
      while (quote.test(lines[index] ?? '')) quoted.push(lines[index++].replace(quote, ''));
      result.push(element('blockquote', { key: start }, blocks(quoted, renderCode, depth + 1)));
    } else if (rule.test(line)) {
      result.push(element('hr', { key: start }));
    } else if (item) {
      const list = renderList(lines, start, item, renderCode, depth);
      result.push(list.node);
      index = list.index;
    } else if (tableStarts(lines, start)) {
      const headers = cells(line);
      const alignments = cells(lines[index++]).map(cell => cell.endsWith(':')
        ? cell.startsWith(':') ? 'center' : 'right' : 'left');
      const head = element('thead', null, element('tr', null, headers.map((cell, column) =>
        element('th', { key: column, scope: 'col', className: 'align-' + alignments[column] }, inline(cell)))));
      const rows: ReactNode[] = [];
      while (lines[index]?.trim() && lines[index].includes('|') && !blockStarts(lines, index)) {
        const values = cells(lines[index]);
        rows.push(element('tr', { key: index++ }, headers.map((_, column) =>
          element('td', { key: column, className: 'align-' + alignments[column] }, inline(values[column] ?? '')))));
      }
      result.push(element('div', { key: start, className: 'table-scroll' },
        element('table', null, head, element('tbody', null, rows))));
    } else {
      const paragraph = [line];
      while (lines[index]?.trim() && !blockStarts(lines, index)) paragraph.push(lines[index++]);
      result.push(element('p', { key: start }, inline(paragraph.join('\n'))));
    }
  }
  return result;
}

export function renderMarkdown(text: string, renderCode: CodeRenderer = (code, _language, key) =>
  element('pre', { key }, element('code', null, code))) {
  return blocks(text.replace(/\r\n?/g, '\n').split('\n'), renderCode);
}
