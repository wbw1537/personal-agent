import { Icon } from './Icon.tsx';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { browserLink } from './links.ts';
import { HttpError, json, jsonPost, type Message } from './api.ts';

type Frame = {
  image?: string; host?: string; target?: string; pages?: { id: string; host: string }[];
  hidden?: boolean; missing?: boolean; controlling?: boolean; busy?: boolean;
};
const endpoint = '/v1/console/browser';
function command(value: object, signal?: AbortSignal) {
  return json<Frame>(endpoint, { ...jsonPost(value), signal, cache: 'no-store' });
}
// A takeover in the viewer tab retires previews in all open Console tabs.
const channelName = 'console-browser-control';
export const BrowserContext = createContext<number | null>(null);

export function useBrowser(enabled: boolean) {
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (!enabled || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(channelName);
    channel.onmessage = () => setGeneration(n => n + 1);
    return () => channel.close();
  }, [enabled]);
  return enabled ? generation : null;
}

export function BrowserCard({ message }: { message: Message }) {
  const browser = useContext(BrowserContext);
  const [preview, setPreview] = useState<Frame>();
  const mentioned = /远程\s*(?:浏览器|browser)|remote[ -]browser|agent-browser/i.test(message.text);
  const calls = message.toolCalls?.filter(call => call.name === 'bash' || call.name === 'spawn_subagent') ?? [];
  const completed = calls.filter(c => !c.running).length;
  const last = useRef(0);
  const expired = useRef(false);
  // Check for actual relay activity after a tool. Never re-capture a tab for old history.
  const since = message.browserSince;
  const finished = !message.pending;
  const initial = useRef(browser);
  const enabled = browser !== null && browser === initial.current;
  useEffect(() => {
    if (!enabled) { expired.current = true; setPreview(undefined); return; }
    if (expired.current || !since || !mentioned && !completed || !finished && !mentioned && Date.now() - last.current < 8000) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      last.current = Date.now();
      void command({ action: 'preview', since }, abort.signal).then(result => {
        if (abort.signal.aborted) return;
        setPreview(result);
      }).catch(() => {});
    }, 120);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [since, mentioned, completed, finished, enabled]);
  useEffect(() => {
    if (!preview?.image) return;
    const timer = setTimeout(() => { expired.current = true; setPreview({ host: preview.host }); }, 120_000);
    return () => clearTimeout(timer);
  }, [preview]);
  if (browser === null || !mentioned && !preview?.host && !preview?.hidden) return null;
  return <a className="browser-card" {...browserLink}>
    {preview?.image && enabled
      ? <img src={'data:image/jpeg;base64,' + preview.image} alt="浏览器快照" />
      : <span className="browser-symbol"><Icon name="browser" /></span>}
    <span className="browser-info">
      <strong>远程浏览器</strong>
      <small>{preview?.hidden ? '敏感画面已隐藏' : preview?.host || '查看实时画面'}</small>
    </span>
    <span className="browser-open">打开<Icon name="open" /></span>
  </a>;
}

function closeViewer() {
  window.close();
  if (!window.closed) location.replace('/');
}

export function BrowserViewer({ locked }: { locked: () => void }) {
  const viewer = useRef<HTMLElement>(null);
  const [frame, setFrame] = useState<Frame>({});
  const [target, setTarget] = useState<string>();
  const [notice, setNotice] = useState('');
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const controlling = !!frame.controlling;
  useEffect(() => {
    if (!controlling || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(channelName);
    channel.postMessage('take');
    channel.close();
  }, [controlling]);
  useEffect(() => {
    document.title = '远程浏览器 · Personal Agent';
    const el = viewer.current!;
    const viewport = window.visualViewport;
    function fit() {
      if (viewport?.scale === 1) {
        el.style.height = viewport.height + 'px';
        el.style.top = viewport.offsetTop + 'px';
      }
    }
    fit();
    viewport?.addEventListener('resize', fit);
    viewport?.addEventListener('scroll', fit);
    return () => {
      viewport?.removeEventListener('resize', fit);
      viewport?.removeEventListener('scroll', fit);
    };
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: number;
    async function poll() {
      if (!document.hidden && !busy) {
        try {
          const next = await command({ action: 'view', target }, abort.signal);
          if (abort.signal.aborted) return;
          if (next.missing && target) setTarget(undefined);
          setFrame(next);
          setNotice(next.busy ? '其他设备正在接管' : next.missing ? '暂无可显示的网页' : '');
        } catch (error) {
          if (abort.signal.aborted) return;
          setFrame({});
          if (error instanceof HttpError) {
            if (error.status === 401) return locked();
            if (error.status === 403 || error.status === 404) {
              setNotice('远程浏览器不可用');
              return;
            }
          }
          setNotice('连接中断，正在重试…');
        }
      }
      if (!abort.signal.aborted) timer = window.setTimeout(poll, document.hidden ? 1500 : 500);
    }
    void poll();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [target, busy, locked]);

  async function act(action: string, extra: object = {}) {
    if (busy) return;
    setBusy(true);
    try {
      const result = await command({ action, ...extra });
      if (result.busy) setNotice('请先接管浏览器');
      if (result.controlling !== undefined) {
        setFrame(f => ({ ...f, controlling: result.controlling }));
      }
    } catch { setNotice('操作失败，请重试'); }
    finally { setBusy(false); }
  }
  const sendKey = (key: string) => void act('key', { key, target: frame.target });
  const scroll = (dy: number) => void act('scroll', { target: frame.target, x: .5, y: .5, dy });
  return <main className="viewer browser-view" ref={viewer} aria-label="远程浏览器">
    <div className="viewer-bar">
      <select aria-label="标签页" value={frame.target ?? ''} onChange={e => { setFrame({ controlling }); setTarget(e.target.value); }}>
        {frame.pages?.map(p => <option key={p.id} value={p.id}>{p.host}</option>)}
      </select>
      <button onClick={() => setZoom(zoom === 1 ? 2 : zoom === 2 ? 3 : 1)}>{zoom}×</button>
      <button disabled={busy || frame.busy} onClick={() => void act(controlling ? 'release' : 'take')}>
        {controlling ? '交还控制' : '接管'}</button>
      <button disabled={busy || controlling} onClick={closeViewer}>关闭</button>
    </div>
    <p role="status">{notice || (controlling ? '你正在操作 · Agent 已暂停浏览器访问' : '只读 · 接管后可以操作')}</p>
    <div className="pan">
      {frame.image && <img alt="浏览器实时画面" draggable={false} style={{ width: zoom * 100 + '%' }}
        src={'data:image/jpeg;base64,' + frame.image}
        onWheel={event => { if (controlling && zoom === 1) scroll(Math.sign(event.deltaY) * 240); }}
        onClick={event => {
          if (!controlling) return;
          const box = event.currentTarget.getBoundingClientRect();
          void act('click', { target: frame.target, x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height });
        }} />}
    </div>
    {controlling && frame.target && <form className="browser-input" onSubmit={event => {
      event.preventDefault();
      const field = event.currentTarget.elements.namedItem('entry') as HTMLInputElement;
      if (busy) return;
      if (field.value) void act('text', { target: frame.target, text: field.value });
      else sendKey('Enter');
      field.value = '';
    }}>
      <input type="password" name="entry" autoComplete="off" maxLength={1024} placeholder="输入到选中的字段" aria-label="远程输入" />
      <button disabled={busy}>输入</button>
      <button type="button" onClick={() => sendKey('Enter')}>回车</button>
      <button type="button" onClick={() => sendKey('Backspace')}>退格</button>
      <button type="button" onClick={() => scroll(-440)}>上翻</button>
      <button type="button" onClick={() => scroll(440)}>下翻</button>
    </form>}
  </main>;
}
