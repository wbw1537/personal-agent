import { unzipSync } from 'fflate';
import { SaxesParser } from 'saxes';

function officeText(data: Uint8Array, extension: string) {
  const pattern = extension === 'docx' ? /^word\/document\.xml$/
    : extension === 'pptx' ? /^ppt\/slides\/slide\d+\.xml$/
    : /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/;
  let expanded = 0;
  let count = 0;
  const entries = unzipSync(data, { filter(entry) {
    if (!pattern.test(entry.name)) return false;
    expanded += Math.max(entry.size, entry.originalSize);
    if (++count > 1000 || expanded > 32 * 1024 * 1024) throw Error('Document too large');
    return true;
  } });
  const shared: string[] = [];
  let result = '';
  for (const name of Object.keys(entries).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const dictionary = name === 'xl/sharedStrings.xml';
    const sheet = name.startsWith('xl/worksheets/');
    if (sheet || extension === 'pptx') result += '\n[' + name + ']\n';
    const parser = new SaxesParser();
    let capture = false;
    let value = '';
    let sharedCell = false;
    let address = '';
    parser.on('doctype', () => { throw Error('Unexpected DTD'); });
    parser.on('opentag', tag => {
      const local = tag.name.split(':').at(-1);
      if (local === 'si' || local === 'c') {
        value = '';
        sharedCell = tag.attributes.t === 's';
        address = tag.attributes.r ?? '';
      }
      capture = local === 't' || local === 'v';
      if (local === 'tab') result += '\t';
      if (local === 'br') result += '\n';
    });
    parser.on('text', text => {
      if (!capture) return;
      if (dictionary || sheet) value += text;
      else result += text;
    });
    parser.on('closetag', tag => {
      const local = tag.name.split(':').at(-1);
      capture = false;
      if (dictionary && local === 'si') shared.push(value);
      if (sheet && local === 'c') result += address + '=' + (sharedCell ? shared[Number(value)] ?? '' : value) + '\t';
      if (local === 'p' || local === 'row') result += '\n';
      if (result.length > 8 * 1024 * 1024) throw Error('Document too large');
    });
    parser.write(new TextDecoder().decode(entries[name])).close();
  }
  return result;
}

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const data = new Uint8Array(Buffer.concat(chunks));
const format = process.argv[2]!;
if (format === 'pdf') {
  const { getDocumentProxy, extractText } = await import('unpdf');
  const pdf = await getDocumentProxy(data, { verbosity: 0, useSystemFonts: false });
  if (pdf.numPages > 1000) throw Error('Too many pages');
  const { text } = await extractText(pdf);
  if (text.some(page => page.trim())) process.stdout.write(text.map((page, i) => '[Page ' + (i + 1) + ']\n' + page).join('\n'));
} else process.stdout.write(officeText(data, format));
