import { SaxesParser } from 'saxes';

export const colors = {
  ink: '#182133', muted: '#59657a', line: '#aab5c8', surface: '#f5f6f9',
  accent: '#345dde', soft: '#d4e1fd', success: '#147854', warning: '#a85b04',
};
export const darkColors: typeof colors = {
  ink: '#edf2f9', muted: '#b7c1d0', line: '#586889', surface: '#22262f',
  accent: '#89adff', soft: '#3c557f', success: '#71c6a5', warning: '#fdbc6a',
};
export type Shape = { name: string; attrs: Record<string, string>; children: Shape[]; text: string };
const tags = new Set('svg title desc g rect circle ellipse line path polygon polyline text tspan'.split(' '));
const numbers = new Set('x y x1 x2 y1 y2 dx dy cx cy r rx ry width height opacity fill-opacity stroke-opacity stroke-width font-size'.split(' '));
const options = new Set('text-anchor dominant-baseline font-weight stroke-linecap stroke-linejoin'.split(' '));
function invalid(): never { throw new Error('Unsupported SVG'); }
function attributes(name: string, input: Record<string,string>, palette: typeof colors) {
  const result: Record<string,string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === 'xmlns' && value === 'http://www.w3.org/2000/svg') continue;
    if (key === 'viewBox' && name === 'svg') {
      const box = value.trim().split(/[\s,]+/).map(Number);
      if (box.length !== 4 || box.some(n => !Number.isFinite(n) || Math.abs(n) > 4096)
        || box[2]! < 1 || box[3]! < 1 || box[3]! > 4 * box[2]!) invalid();
    } else if (numbers.has(key)) {
      if (name === 'svg' && (key === 'width' || key === 'height')) continue;
      if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(value) || Math.abs(Number(value)) > 8192) invalid();
    } else if (key === 'stroke' || key === 'fill') {
      if (Object.hasOwn(colors, value)) { result[key] = palette[value as keyof typeof colors]; continue; }
      if (!/^(?:none|currentColor|transparent|black|white|#[a-f\d]{3,4}|#[a-f\d]{6}|#[a-f\d]{8})$/i.test(value)) invalid();
    } else if (options.has(key)) {
      if (!/^[a-z0-9-]{1,24}$/.test(value)) invalid();
    } else if (key === 'd' || key === 'points' || key === 'stroke-dasharray') {
      if (value.length > 4096 || !/^[\s\d.,+eEaAcChHlLmMqQsStTvVzZ-]+$/.test(value)) invalid();
    } else if (key === 'transform') {
      if (value.length > 200 || !/^(?:(?:translate|rotate|scale)\([\d., +\-]+\) *)+$/.test(value)) invalid();
    } else invalid();
    result[key] = value;
  }
  if (name === 'svg' && !result.viewBox) invalid();
  return result;
}

// Only the parser sees model XML. The renderer receives bounded, typed drawing primitives.
export class SvgStream {
  private parser = new SaxesParser();
  private stack: Shape[] = [];
  private count = 0;
  private root?: Shape;
  private source = '';
  private ended = false;
  private failed = false;
  constructor(palette = colors) {
    this.parser.on('doctype', invalid);
    this.parser.on('processinginstruction', invalid);
    this.parser.on('cdata', invalid);
    this.parser.on('opentag', ({ name, attributes: raw }) => {
      if (!tags.has(name) || ++this.count > 480 || this.stack.length >= 12) invalid();
      const parent = this.stack.at(-1);
      if (!parent ? name !== 'svg' || this.root : name === 'svg'
        || !['svg', 'g'].includes(parent.name) && !(parent.name === 'text' && name === 'tspan')) invalid();
      const shape: Shape = { name, attrs: attributes(name, raw, palette), children: [], text: '' };
      if (parent) parent.children.push(shape);
      else this.root = shape;
      this.stack.push(shape);
    });
    this.parser.on('text', text => {
      const node = this.stack.at(-1);
      if (node && ['text', 'tspan', 'title', 'desc'].includes(node.name)) {
        if (node.text.length + text.length > 512) invalid();
        node.text += text;
      } else if (text.trim()) invalid();
    });
    this.parser.on('closetag', () => { this.stack.pop(); });
  }
  update(source: string, closed: boolean) {
    if (this.ended || !source.startsWith(this.source)) return;
    try {
      if (source.length > 48_000) invalid();
      if (!this.failed) this.parser.write(source.slice(this.source.length));
      if (closed && !this.failed) this.parser.close();
    } catch { this.failed = true; }
    this.ended = closed;
    this.source = source;
    return { root: this.root, failed: this.failed };
  }
}
