import { Icon } from './Icon.tsx';
import { createElement, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { renderMermaid } from './mermaid.ts';
import { SvgStream, type Shape, colors, darkColors } from './svg.ts';

const scheme = window.matchMedia('(prefers-color-scheme: dark)');
function subscribe(notify: () => void) {
  scheme.addEventListener('change', notify);
  return () => scheme.removeEventListener('change', notify);
}

function draw(node: Shape, palette: typeof colors, key = 0): ReactNode {
  const props: Record<string,string> = {};
  for (const [name, value] of Object.entries(node.attrs)) {
    props[name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
  }
  return createElement(node.name, { key, ...(node.name === 'svg' && {
    xmlns: 'http://www.w3.org/2000/svg', role: 'img', fill: palette.ink, fontSize: 14, fontFamily: 'sans-serif',
    'aria-label': node.children.find(n => n.name === 'title')?.text || '示意图',
  }), ...props }, node.text || null, node.children.map((child, i) => draw(child, palette, i)));
}

type Drawing = { node?: ReactNode; error?: boolean; svg?: string };
function useDrawing(code: string, language: string, closed: boolean, dark: boolean) {
  const stream = useRef<{ parser: SvgStream; dark: boolean } | null>(null);
  const [drawing, setDrawing] = useState<Drawing>({});
  const queued = useRef<number | null>(null);
  const latest = useRef({ code, closed, dark });
  useLayoutEffect(() => {
    if (language !== 'svg') return;
    latest.current = { code, closed, dark };
    if (queued.current !== null) return;
    queued.current = requestAnimationFrame(() => {
      queued.current = null;
      const { code, closed, dark } = latest.current;
      const palette = dark ? darkColors : colors;
      let result = stream.current?.dark === dark ? stream.current.parser.update(code, closed) : undefined;
      if (!result) {
        stream.current = { parser: new SvgStream(palette), dark };
        result = stream.current.parser.update(code, closed)!;
      }
      setDrawing({ node: result.root && draw(result.root, palette), error: result.failed });
    });
  }, [code, language, closed, dark]);
  useLayoutEffect(() => () => {
    if (queued.current !== null) cancelAnimationFrame(queued.current);
    queued.current = null;
  }, []);
  useEffect(() => {
    if (language === 'svg') return;
    setDrawing({});
    if (!closed) return;
    const controller = new AbortController();
    renderMermaid(code, dark, controller.signal, svg => setDrawing(svg
      ? { svg, node: <img alt="Mermaid 关系图" src={'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)} /> }
      : { error: true }));
    return () => controller.abort();
  }, [code, language, closed, dark]);
  return drawing;
}

export function Diagram({ code, language, closed, pending, children }: {
  code: string; language: string; closed: boolean; pending: boolean; children: ReactNode;
}) {
  const [source, setSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [zoom, setZoom] = useState(1);
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLButtonElement>(null);
  // Do not feed a half-written closing fence to the XML parser.
  const visual = pending && !closed ? code.replace(/\n {0,3}(`+|~+)$/, '') : code;
  const dark = useSyncExternalStore(subscribe, () => scheme.matches);
  // Preserve the original paper for drawings that specify their own colors.
  const themed = language === 'mermaid' || !/\b(?:stroke|fill)\s*=\s*["'](?:#|black|white)/i.test(visual);
  const drawing = useDrawing(visual, language, closed, dark && themed);
  const failed = drawing.error || !pending && !closed;
  const svg = language === 'svg';
  const status = failed ? '图示未完成或格式不支持' : '正在绘制…';
  function download() {
    const svg = drawing.svg || canvas.current?.querySelector('svg')?.outerHTML;
    if (!svg) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    a.download = 'diagram.svg';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function expand() {
    setExpanded(true);
    setZoom(1);
    dialog.current?.showModal();
  }
  const downloadButton = closed && !failed && drawing.node && <button onClick={download} aria-label="下载 SVG" title="下载 SVG">
    <Icon name="download" /></button>;
  return <div className={themed ? 'diagram themed' : 'diagram'}>
    {drawing.node && (svg || !source) && <button type="button" className="diagram-canvas" ref={canvas} aria-label="放大图示"
      onClick={expand}>{drawing.node}</button>}
    {((!svg && source) || (failed && !drawing.node)) && children}
    {svg && (failed || !drawing.node) && <div className="diagram-status" role="status">{status}</div>}
    {!svg && <div className="diagram-bar">
      <span role="status">{failed || !closed || !drawing.node ? status : 'Mermaid'}</span>
      {drawing.node && <button aria-pressed={source} onClick={() => setSource(!source)}>
        <Icon name="code" />{source ? '图示' : '源码'}</button>}
      {!source && downloadButton}
      {drawing.node && !source && <button aria-label="全屏查看" title="全屏查看" onClick={expand}><Icon name="expand" /></button>}
    </div>}
    <dialog ref={dialog} onClose={() => { setExpanded(false); setSource(false); }} className="viewer" aria-label="查看图示">
      <div className="viewer-bar">
        {svg && <button aria-pressed={source} onClick={() => setSource(!source)}>{source ? '图示' : '源码'}</button>}
        {svg && downloadButton}
        {!source && <>
          <button onClick={() => setZoom(Math.max(1, zoom - 1))} aria-label="缩小">−</button>
          <button onClick={() => setZoom(1)}>{zoom * 100}%</button>
          <button onClick={() => setZoom(Math.min(5, zoom + 1))} aria-label="放大">＋</button>
        </>}
        <button onClick={() => dialog.current?.close()}>关闭</button>
      </div>
      {expanded && (source ? <div className="pan">{children}</div>
        : <div className="pan drawing"><div style={{ width: zoom * 100 + '%' }}>{drawing.node}</div></div>)}
    </dialog>
  </div>;
}
