import { Icon } from './Icon.tsx';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { browserLink } from './links.ts';
import { json, jsonPost, type Message } from './api.ts';

type Frame = { image?: string; host?: string; hidden?: boolean };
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
  // Only a live browser tool event carries this timestamp. History never requests a frame.
  const since = message.browserSince;
  const initial = useRef(browser);
  const enabled = browser !== null && browser === initial.current;
  useEffect(() => {
    if (!enabled || !since) { setPreview(undefined); return; }
    const abort = new AbortController();
    const timer = setTimeout(() => {
      void json<Frame>('/v1/console/browser', {
        ...jsonPost({ action: 'preview', since }), signal: abort.signal, cache: 'no-store',
      }).then(result => {
        if (!abort.signal.aborted) setPreview(result);
      }).catch(() => {});
    }, 120);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [since, enabled]);
  useEffect(() => {
    if (!preview?.image) return;
    const timer = setTimeout(() => { setPreview({ host: preview.host }); }, 120_000);
    return () => clearTimeout(timer);
  }, [preview]);
  if (!enabled || !since || !preview?.host && !preview?.hidden) return null;
  return <a className="browser-card" {...browserLink}>
    {preview.image
      ? <img src={'data:image/jpeg;base64,' + preview.image} alt="浏览器快照" />
      : <span className="browser-symbol"><Icon name="browser" /></span>}
    <span className="browser-info">
      <strong>远程浏览器</strong>
      <small>{preview.hidden ? '敏感画面已隐藏' : preview.host}</small>
    </span>
    <span className="browser-open">打开<Icon name="open" /></span>
  </a>;
}

export function OpenDesktop() {
  useEffect(() => {
    if (typeof BroadcastChannel !== 'undefined') {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage('take');
      channel.close();
    }
    // Selkies resolves its own assets and WebSocket relative to the directory.
    location.replace(browserLink.href + '/');
  }, []);
  return null;
}
