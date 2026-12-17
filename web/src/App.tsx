import { Icon } from './Icon.tsx';
import { BrowserContext, BrowserViewer, useBrowser } from './Browser.tsx';
import { CompletionNotifications } from './CompletionNotifications.tsx';
import { McpCredential } from './McpCredential.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useA2uiSurfaces } from './a2ui.tsx';
import { browserLink } from './links.ts';
import { episodePage, HttpError, json, jsonPost, request, type A2uiActionMessage, type Auth, type Episode, type Message, type Proactive } from './api.ts';
import { usesPlan, retainThinking, turnSelection, type Bootstrap, type ThinkingLevel } from './models.ts';
import { Brand, clockFor, Composer, EpisodeSection, ModelPicker, MessageView, Notification } from './presentation.tsx';
import type { Status } from './sse.ts';
import { followTurn, requestId, stopTurn } from './turns.ts';
import { useVoice } from './voice.ts';

const authPath = '/v1/console/auth';
type Entry = { kind: 'message'; message: Message } | { kind: 'notification'; event: Proactive };

function Unlock({ unlocked }: { unlocked: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');

  async function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !input.current?.value) return;
    const body = jsonPost({ token: input.current.value });
    input.current.value = '';
    setBusy(true);
    setFeedback('');
    try {
      if ((await json<Auth>(authPath, body)).authenticated) unlocked();
      else setFeedback('凭据无效');
    } catch (error) {
      setFeedback(error instanceof HttpError && error.status === 401 ? '凭据无效' : '无法解锁');
    } finally {
      setBusy(false);
      input.current?.focus();
    }
  }

  return <main className="unlock">
    <div className="unlock-content">
      <Brand />
      <form method="post" onSubmit={unlock}>
        <input ref={input} type="password" autoComplete="current-password" autoCapitalize="none"
          aria-label="访问令牌" aria-invalid={feedback === '凭据无效' || undefined}
          aria-describedby={feedback ? 'unlock-feedback' : undefined} placeholder="访问令牌" required />
        <button type="submit" className="unlock-button" disabled={busy}>解锁</button>
        {feedback && <p className="feedback" id="unlock-feedback" role="alert">{feedback}</p>}
      </form>
    </div>
  </main>;
}

function updateTools(message: Message, event: Status): Message {
  if (!event.tool || (event.phase !== 'tool_start' && event.phase !== 'tool_end')) return message;
  const calls = [...(message.toolCalls ?? [])];
  const index = event.phase === 'tool_end' ? calls.findIndex(call => call.running && call.name === event.tool) : -1;
  const previous = calls[index];
  const call = {
    id: previous?.id ?? String(calls.length),
    name: event.tool,
    summary: event.summary ?? previous?.summary,
    durationMs: event.durationMs,
    isError: event.isError,
    running: event.phase === 'tool_start',
  };
  if (index < 0) calls.push(call);
  else calls[index] = call;
  return { ...message, toolCalls: calls, browserSince: event.browserSince ?? message.browserSince };
}

function finishTools(message: Message): Message {
  if (!message.toolCalls?.some(call => call.running)) return message;
  return { ...message, toolCalls: message.toolCalls.map(call => call.running
    ? { ...call, running: false, isError: true } : call) };
}

function Console({ locked, showLogout }: { locked: () => void; showLogout: boolean }) {
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [nextBefore, setNextBefore] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [live, setLive] = useState<Entry[]>([]);
  const [draft, setDraft] = useState(() => {
    try { return sessionStorage.getItem('console-draft') ?? ''; } catch { return ''; }
  });
  const settings = useRef<HTMLDialogElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  const browser = useBrowser(!!bootstrap?.browser);
  useEffect(() => {
    try {
      if (draft) sessionStorage.setItem('console-draft', draft);
      else sessionStorage.removeItem('console-draft');
    } catch { /* Private browsing may disable storage. */ }
  }, [draft]);
  const [model, setModel] = useState('');
  const [thinking, setThinking] = useState<ThinkingLevel | ''>('');
  const [feedback, setFeedback] = useState('');
  const [active, setActive] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const streams = useRef(new Set<string>());
  const [restoring, setRestoring] = useState(false);
  const [refreshHistory, setRefreshHistory] = useState(false);
  const nextMessage = useRef(0);
  const viewport = useRef<HTMLElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const clock = useMemo(() => clockFor(bootstrap?.timezone), [bootstrap?.timezone]);

  const [refreshing, setRefreshing] = useState(false);
  async function refreshModels() {
    setRefreshing(true);
    try {
      const config = await json<Bootstrap>('/v1/console/bootstrap?refresh=1');
      setBootstrap(config);
      if (usesPlan(bootstrap, model) && !turnSelection(config, model, '').model) {
        setModel('');
        setThinking('');
        setFeedback('订阅模型暂不可用，请重新选择模型。');
      }
    } catch { setFeedback('模型列表刷新失败'); }
    finally { setRefreshing(false); }
  }

  const reportError = useCallback((error: unknown, message: string) => {
    if (error instanceof HttpError && error.status === 401) locked();
    else setFeedback(message);
  }, [locked]);

  function appendTranscript(text: string) {
    setDraft(previous => previous + (previous && !/\s$/.test(previous) ? '\n' : '') + text);
  }
  const voice = useVoice(appendTranscript, reportError);

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setLoadError(false);
    try {
      const [config, page] = await Promise.all([
        json<Bootstrap>('/v1/console/bootstrap', { signal }), episodePage(signal),
      ]);
      if (signal.aborted) return;
      setBootstrap(config);
      setEpisodes([...page.episodes].reverse());
      setNextBefore(page.hasMore ? page.nextBefore : undefined);
      if (page.pending?.length) {
        setRestoring(true);
        setLoading(false);
        for (const id of page.pending) streams.current.add(id);
        setActive(true);
        await Promise.all(page.pending.map(async id => {
          try {
            await followTurn(id, signal, event => {
              if (event.type === 'error') setFeedback(event.category === 'aborted' ? '已停止' : '回复失败');
            });
          } catch (error) {
            if (!signal.aborted) reportError(error, '连接已中断，请核对最后一条消息');
          } finally { streams.current.delete(id); }
        }));
        if (!signal.aborted) {
          setRestoring(false);
          setActive(streams.current.size > 0);
          setRefreshHistory(true);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HttpError && error.status === 401) locked();
      else setLoadError(true);
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [locked, reportError]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const { signal } = controller;
    const pending = streams.current;
    void load(signal);

    function openReply(event: MessageEvent) {
      if (event.data?.type !== 'open-reply') return;
      follow.current = true;
      setShowLatest(false);
      setRefreshHistory(true);
    }
    navigator.serviceWorker?.addEventListener('message', openReply, { signal });
    const source = new EventSource('/v1/events/stream');
    const seen = new Set<string>();
    source.addEventListener('proactive', (message: MessageEvent<string>) => {
      try {
        const { id, urgency, title, text, createdAt } = JSON.parse(message.data) as Proactive;
        if (signal.aborted || typeof id !== 'string' || typeof text !== 'string' || seen.has(id)) return;
        seen.add(id);
        setLive(previous => [...previous, { kind: 'notification', event: { id, urgency, title, text, createdAt } }]);
      } catch { /* Ignore a malformed notification. */ }
    });
    source.onerror = () => {
      if (signal.aborted || source.readyState !== EventSource.CLOSED) return;
      void json<Auth>(authPath, { signal }).then(auth => {
        if (!signal.aborted && !auth.authenticated) locked();
      }).catch(() => {});
    };
    return () => {
      controller.abort();
      source.close();
      pending.clear();
    };
  }, [load, locked]);

  // A new page opened mid-turn already contains part of the Pi transcript.
  // Refresh it once all overlapping submissions settle to avoid duplicate bubbles.
  useEffect(() => {
    if (!refreshHistory || active) return;
    const controller = new AbortController();
    void episodePage(controller.signal).then(page => {
      if (controller.signal.aborted || streams.current.size) return;
      setEpisodes(previous => {
        const fresh = [...page.episodes].reverse();
        const overlap = previous.findIndex(episode => episode.episode_id === fresh[0]?.episode_id);
        return overlap > 0 ? [...previous.slice(0, overlap), ...fresh] : fresh;
      });
      setNextBefore(previous => page.hasMore ? previous ?? page.nextBefore : undefined);
      setLive(previous => previous.filter(entry => entry.kind === 'notification'));
      setRefreshHistory(false);
    }).catch(error => {
      if (!controller.signal.aborted) reportError(error, '未能刷新对话，请重新加载');
    });
    return () => controller.abort();
  }, [refreshHistory, active, reportError]);

  useEffect(() => {
    const scroller = viewport.current;
    if (!scroller) return;
    const resize = new ResizeObserver(() => {
      if (follow.current) scroller.scrollTop = scroller.scrollHeight;
    });
    resize.observe(scroller);
    if (scroller.firstElementChild) resize.observe(scroller.firstElementChild);
    const screen = window.visualViewport;
    const shell = scroller.parentElement!;
    function fit() {
      if (!screen || screen.scale !== 1) return;
      shell.style.height = screen.height + 'px';
      shell.style.top = screen.offsetTop + 'px';
    }
    fit();
    screen?.addEventListener('resize', fit);
    screen?.addEventListener('scroll', fit);
    document.addEventListener('visibilitychange', fit);
    return () => {
      resize.disconnect();
      screen?.removeEventListener('resize', fit);
      screen?.removeEventListener('scroll', fit);
      document.removeEventListener('visibilitychange', fit);
    };
  }, []);

  async function loadEarlier() {
    const signal = lifetime.current?.signal;
    if (!signal || !nextBefore || loadingMore) return;
    setLoadingMore(true);
    setHistoryError(false);
    try {
      const page = await episodePage(signal, nextBefore);
      if (signal.aborted) return;
      const first = viewport.current?.querySelector('.episode');
      if (first) anchor.current = { element: first, top: first.getBoundingClientRect().top };
      follow.current = false;
      setEpisodes(previous => {
        const loaded = new Set(previous.map(episode => episode.episode_id));
        return [...page.episodes.filter(episode => !loaded.has(episode.episode_id)).reverse(), ...previous];
      });
      setNextBefore(page.hasMore ? page.nextBefore : undefined);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HttpError && error.status === 401) locked();
      else setHistoryError(true);
    } finally {
      if (!signal.aborted) setLoadingMore(false);
    }
  }

  async function logout() {
    if (loggingOut || !lifetime.current) return;
    const { signal } = lifetime.current;
    setLoggingOut(true);
    try {
      await request(authPath, { method: 'DELETE', signal });
      try { sessionStorage.removeItem('console-draft'); } catch { /* Storage disabled. */ }
      if (!signal.aborted) locked();
    } catch (error) {
      if (!signal.aborted) reportError(error, '退出失败');
    } finally {
      if (!signal.aborted) setLoggingOut(false);
    }
  }

  function update(id: string, change: (message: Message) => Message) {
    setLive(previous => previous.map(entry => entry.kind === 'message' && entry.message.id === id
      ? { ...entry, message: change(entry.message) } : entry));
  }

  function submit() {
    const text = draft.trim();
    if (!text) {
      for (const id of streams.current) {
        void stopTurn(id).catch(error => reportError(error, '未能停止，请重试'));
      }
      return;
    }
    if (draft.length <= 32_000) void submitTurn(text);
  }

  function onA2uiAction(actionMessage: A2uiActionMessage) {
    const { name, userMessage } = actionMessage.action;
    void submitTurn(userMessage?.trim() || '执行操作：' + name, actionMessage);
  }

  async function submitTurn(text: string, a2uiAction?: A2uiActionMessage) {
    if (!bootstrap || !lifetime.current || lifetime.current.signal.aborted) return;
    const interrupt = streams.current.size > 0;
    const sequence = ++nextMessage.current;
    const id = requestId();
    const { signal } = lifetime.current;
    streams.current.add(id);
    setActive(true);
    if (!a2uiAction) setDraft('');
    setFeedback('');
    follow.current = true;
    setShowLatest(false);
    const timestamp = Date.now();
    setLive(previous => [...previous,
      { kind: 'message', message: { id: 'user-' + sequence, role: 'user', text, timestamp } },
      { kind: 'message', message: { id, role: 'assistant', text: '', timestamp, pending: true } },
    ]);
    try {
      const payload = jsonPost({
        version: 1, sessionId: 'web-console', text, request: 'chat', originSurfaceId: 'web-console',
        inputMode: 'text', replyModes: ['text'], ...(interrupt && { interrupt }),
        ...(a2uiAction && { a2uiAction }),
        ...turnSelection(bootstrap, model, thinking),
      });
      await followTurn(id, signal, event => {
        switch (event.type) {
          case 'meta':
            update(id, message => ({ ...message, turnId: event.turnId, diagrams: event.diagrams }));
            break;
          case 'status':
            update(id, message => updateTools(message, event));
            break;
          case 'text_delta':
            update(id, message => ({ ...message, text: message.text + event.delta }));
            break;
          case 'a2ui':
            if (event.messages.length) update(id, message => ({ ...message, a2ui: [...(message.a2ui ?? []), ...event.messages] }));
            break;
          case 'done':
            update(id, message => ({
              ...finishTools(message),
              text: event.superseded && event.text === 'Turn superseded by a newer request.' ? message.text : event.text,
              turnId: event.turnId,
              pending: false,
              ...(event.a2ui?.length && { a2ui: event.a2ui }),
              ...(event.superseded && { notice: '已中断' }),
            }));
            return;
          case 'error':
            update(id, message => ({ ...finishTools(message), pending: false,
              notice: event.message === 'chatgpt_limit' ? 'ChatGPT 额度受限，请查看用量或选择其他模型'
                : event.category === 'capacity' ? '助手正忙，请稍后重试'
                : event.category === 'aborted' ? '已停止' : event.category === 'timeout' ? '回复超时' : '回复失败' }));
            return;
        }
      }, payload);
    } catch (error) {
      if (lifetime.current?.signal.aborted) return;
      if (error instanceof HttpError && error.status === 401) {
        locked();
        return;
      }
      if (error instanceof HttpError && error.status === 404) {
        setRefreshHistory(true);
        setFeedback('已尝试从历史记录恢复，请核对最后一条消息');
      }
      const unavailable = usesPlan(bootstrap, model) && error instanceof HttpError && [403, 503].includes(error.status);
      const invalid = error instanceof HttpError && (error.status === 400 || unavailable);
      if (invalid && !a2uiAction && sequence === nextMessage.current) setDraft(current => current || text);
      update(id, message => ({ ...finishTools(message), pending: false,
        notice: unavailable ? '请检查 ChatGPT 授权并刷新模型' : invalid ? (a2uiAction ? '无法执行此操作' : '请检查模型和思考级别') : '无法确认回复，请查看历史记录' }));
    } finally {
      streams.current.delete(id);
      if (!lifetime.current?.signal.aborted) setActive(streams.current.size > 0);
    }
  }

  const transcript = useMemo(() => [
    ...episodes.flatMap(episode => episode.turns),
    ...live.flatMap(entry => entry.kind === 'message' ? [entry.message] : []),
  ], [episodes, live]);
  const surfaces = useA2uiSurfaces(transcript, onA2uiAction);

  useLayoutEffect(() => {
    // Measure the scroll anchor after the inline surfaces have rendered.
    const frame = requestAnimationFrame(() => {
      const scroller = viewport.current;
      if (!scroller) return;
      const previous = anchor.current;
      if (previous) {
        anchor.current = null;
        scroller.scrollTop += previous.element.getBoundingClientRect().top - previous.top;
      } else if (follow.current) scroller.scrollTop = scroller.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [episodes, live, surfaces]);

  const renderMessage = useCallback((message: Message) => <MessageView key={message.id} message={message} clock={clock}
    audioEnabled={Boolean(bootstrap?.audioEnabled)} speaking={voice.speaking === message.id} speak={voice.speak}
    surfaces={surfaces.get(message.id)} />,
  [clock, bootstrap?.audioEnabled, voice.speaking, voice.speak, surfaces]);

  return <BrowserContext.Provider value={browser}><div className="console">
    <header className="topbar">
      <Brand />
      {bootstrap && <ModelPicker bootstrap={bootstrap} model={model} thinking={thinking} setThinking={setThinking}
        changeModel={selection => { setModel(selection); setThinking(level => retainThinking(bootstrap, selection, level)); }} />}
      {bootstrap && <>
        <button type="button" className="icon-button more" aria-label="更多" aria-haspopup="dialog"
          onClick={() => settings.current?.showModal()}><Icon name="more" /></button>
        <dialog ref={settings} className="sheet" aria-label="更多">
          <div className="sheet-title">更多<button onClick={() => settings.current?.close()}>完成</button></div>
          {bootstrap?.browser && <a {...browserLink} onClick={() => settings.current?.close()}><Icon name="browser" />远程浏览器</a>}
          <CompletionNotifications />
          {bootstrap.runtimeAccess && <McpCredential />}
          {bootstrap?.chatgpt && <button type="button" disabled={refreshing || active}
            onClick={refreshModels}><Icon name="refresh" />{refreshing ? '正在刷新…' : bootstrap.chatgpt === 'connected'
              ? '刷新 ChatGPT 模型' : 'ChatGPT 不可用 · 重试'}</button>}
          {showLogout && <button type="button" onClick={logout} disabled={loggingOut}><Icon name="logout" />退出</button>}
        </dialog>
      </>}
    </header>
    <main ref={viewport} className="viewport" aria-label="对话" onScroll={event => {
      const element = event.currentTarget;
      follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 90;
      setShowLatest(!follow.current);
    }}>
      <div className="conversation">
        {loading && <p className="load-status" role="status">加载中…</p>}
        {loadError && <div className="history-control">
          <p className="feedback" role="status">无法加载对话</p>
          <button type="button" onClick={() => { if (lifetime.current) void load(lifetime.current.signal); }}>重试</button>
        </div>}
        {nextBefore && <div className="history-control">
          <button type="button" onClick={loadEarlier} disabled={loadingMore}>
            {loadingMore ? '加载中…' : '加载更早对话'}
          </button>
          {historyError && <p className="feedback" role="status">无法加载更早对话</p>}
        </div>}
        {episodes.map(episode => <EpisodeSection key={episode.episode_id}
          episode={episode} clock={clock} renderMessage={renderMessage} />)}
        {live.map(entry => entry.kind === 'message' ? renderMessage(entry.message)
          : <Notification key={'notice-' + entry.event.id} event={entry.event} clock={clock} />)}
        {restoring && <p className="turn-notice" role="status">正在等待服务端回复…</p>}
      </div>
    </main>
    <div className="composer-dock">
    {showLatest && <button className="latest" aria-label="回到最新消息" onClick={() => {
      const element = viewport.current;
      if (element) element.scrollTop = element.scrollHeight;
    }}>↓</button>}
    {bootstrap ? <Composer bootstrap={bootstrap} draft={draft} setDraft={setDraft} model={model} active={active} submit={submit}
      record={() => { setFeedback(''); void voice.record(); }} recording={voice.recording}
      feedback={draft.length > 32_000 ? '消息过长' : feedback} />
      : feedback && <p className="feedback load-status" role="status">{feedback}</p>}
    </div>
  </div></BrowserContext.Provider>;
}

export function App() {
  const [auth, setAuth] = useState<'checking' | 'error' | 'locked' | 'unlocked'>('checking');
  const [trustedLan, setTrustedLan] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const locked = useCallback(() => { setTrustedLan(false); setAuth('locked'); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void json<Auth>(authPath, { signal }).then(status => {
      if (signal.aborted) return;
      setTrustedLan(status.authMode === 'trusted-lan');
      setAuth(status.authenticated ? 'unlocked' : 'locked');
    }).catch(() => {
      if (!signal.aborted) setAuth('error');
    });
    return () => controller.abort();
  }, [attempt]);

  if (auth === 'unlocked' && location.pathname === browserLink.href) return <BrowserViewer locked={locked} />;
  if (auth === 'unlocked') return <Console locked={locked} showLogout={!trustedLan} />;
  if (auth === 'locked') return <Unlock unlocked={() => setAuth('unlocked')} />;
  return <main className="unlock">
    <div className="unlock-content">
      <Brand />
      {auth === 'checking' ? <p className="load-status" role="status">加载中…</p>
        : <div className="history-control">
          <p className="feedback" role="status">无法连接</p>
          <button type="button" onClick={() => { setAuth('checking'); setAttempt(previous => previous + 1); }}>重试</button>
        </div>}
    </div>
  </main>;
}
