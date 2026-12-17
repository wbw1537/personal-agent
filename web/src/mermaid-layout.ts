import { renderMermaidSVG } from 'beautiful-mermaid';
import { colors as lightColors, darkColors } from './svg.ts';

// Resolve the renderer's theme without embedded stylesheets or remote fonts.
function theme(dark: boolean) {
  const colors = dark ? darkColors : lightColors;
  const paper = dark ? '#16191f' : '#ffffff';
  const palette: Record<string,string> = {
    '--bg': paper, '--fg': colors.ink, '--_text': colors.ink, '--_text-sec': colors.muted,
    '--_text-muted': colors.muted, '--_text-faint': colors.muted, '--_line': colors.muted,
    '--_arrow': colors.accent, '--_node-fill': colors.surface, '--_node-stroke': colors.line,
    '--_group-fill': paper, '--_group-hdr': colors.soft, '--_inner-stroke': colors.line,
    '--_key-badge': colors.soft,
  };
  return (key: string) => palette[key] ?? colors.ink;
}

export function layoutMermaid(data: string, dark = false) {
  const color = theme(dark);
  if (data.length > 12_000 || data.split('\n').length > 160
    || !/^\s*(?:graph|flowchart|sequenceDiagram|stateDiagram-v2|classDiagram|erDiagram)\b/.test(data)
    || /%%\{|(?:^|[;\n])\s*(?:classDef|style|linkStyle|click|href)\b|:::|@import|url\s*\(|<\/?[a-z]+[\s>]/i.test(data)) return '';
  const svg = renderMermaidSVG(data, { padding: 16, font: 'sans-serif', transparent: true });
  if (svg.length > 512_000) return '';
  return svg.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/\sstyle="[^"]*"/g, '')
    .replace('<svg ', '<svg font-family="sans-serif" ')
    .replace(/var\((--[\w-]+)\)/g, (_, key) => color(key));
}
