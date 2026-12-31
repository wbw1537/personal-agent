import { Icon } from './Icon.tsx';
import { BrowserContext, OpenDesktop, useBrowser } from './Browser.tsx';
import { CompletionNotifications } from './CompletionNotifications.tsx';
import { McpCredential } from './McpCredential.tsx';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useA2uiSurfaces } from './a2ui.tsx';
import { browserLink } from './links.ts';
import { episodePage, HttpError, json, jsonPost, refreshEpisodePage, request,
  type A2uiActionMessage, type Auth, type InterruptedInput, type Message, type Proactive } from './api.ts';
import { forgetSending, readSending, saveSending } from './recovery.ts';
import { usesPlan, retainThinking, turnSelection, type Bootstrap, type ThinkingLevel } from './models.ts';
import { Brand, clockFor, Composer, EpisodeSection, ModelPicker, MessageView, Notification } from './presentation.tsx';
import type { Status } from './sse.ts';
import { watchConsoleEvents } from './events.ts';
import { followTurn, requestId, stopTurn, turnFailure } from './turns.ts';
import { addNotification, followLatest, latestHistory, timeline, type Entry, type History } from './timeline.ts';
import { useVoice } from './voice.ts';
import { checkAttachments, isPhoto, readAttachment, turnAttachments, type Attachment } from './images.ts';

const authPath = '/v1/console/auth';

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
  const [{ episodes, nextBefore, historyVersion: loadedVersion }, setHistory] = useState<History>({ episodes: [] });
  const [loadingMore, setLoadingMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [historyError, setHistoryError] = useState(false);
  const [live, setLive] = useState<Message[]>([]);
  const [interrupted, setInterrupted] = useState<InterruptedInput[]>([]);
  const [unsent, setUnsent] = useState<InterruptedInput[]>([]);
  const media = useRef(new Map<string, Attachment[]>());
  const [notifications, setNotifications] = useState<Proactive[]>([]);
  const [historyVersion, setHistoryVersion] = useState<string>();
  const [{ text: draft, items, reading }, setComposer] = useState(() => {
    let text = '';
    try { text = sessionStorage.getItem('console-draft') ?? ''; } catch { /* Storage disabled. */ }
    return { text, items: [] as Attachment[], reading: false };
  });
  function setDraft(text: string) {
    setComposer(current => ({ ...current, text }));
  }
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
  const lastScrollTop = useRef(0);
  const anchor = useRef<{ element: Element; top: number } | null>(null);
  const clock = useMemo(() => clockFor(bootstrap?.timezone), [bootstrap?.timezone]);

  function scrollToLatest(element: HTMLElement) {
    element.scrollTop = element.scrollHeight;
    lastScrollTop.current = element.scrollTop;
  }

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
    setComposer(current => ({ ...current,
      text: current.text + (current.text && !/\s$/.test(current.text) ? '\n' : '') + text }));
  }
  const voice = useVoice(appendTranscript, reportError);

  async function addAttachments(files: File[]) {
    if (!files.length) return;
    if (reading) return setFeedback('正在读取附件，请稍后再添加');
    const error = checkAttachments(items, files);
    if (error) return setFeedback(error);
    setFeedback('');
    setComposer(current => ({ ...current, reading: true }));
    try {
      const added: Attachment[] = [];
      for (const file of files) added.push(await readAttachment(file));
      setComposer(current => ({ ...current, items: [...current.items, ...added], reading: false }));
    } catch {
      setComposer(current => ({ ...current, reading: false }));
      setFeedback('附件读取失败，请重新选择');
    }
  }

  const load = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setLoadError(false);
    try {
      const [config, page] = await Promise.all([
        json<Bootstrap>('/v1/console/bootstrap', { signal }), episodePage(signal),
      ]);
      if (signal.aborted) return;
      setBootstrap(config);
      setHistory(latestHistory(page));
      setInterrupted(page.interrupted ?? []);
      setUnsent(readSending(config.principalId).filter(row => !page.pending?.includes(row.id)));
      if (page.pending?.length) {
        setRestoring(true);
        setLoading(false);
        for (const id of page.pending) streams.current.add(id);
        setActive(true);
        await Promise.all(page.pending.map(async id => {
          try {
            await followTurn(id, signal, event => {
              forgetSending(config.principalId, id);
              if (event.type === 'error') setFeedback(turnFailure(event));
            });
          } catch (error) {
            if (!signal.aborted) {
              setUnsent(readSending(config.principalId));
              reportError(error, '连接已中断，请核对最后一条消息');
            }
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

    function openLatest() {
      settings.current?.close();
      follow.current = true;
      setShowLatest(false);
      setRefreshHistory(true);
    }
    navigator.serviceWorker?.addEventListener('message', event => {
      if (event.data?.type === 'open-reply') openLatest();
    }, { signal });
    window.addEventListener('personal-agent-open', openLatest, { signal });
    watchConsoleEvents(signal, {
      authPath, locked, history: setHistoryVersion,
      proactive: event => setNotifications(previous => addNotification(previous, event)),
    });
    return () => {
      controller.abort();
      pending.clear();
    };
  }, [load, locked]);

  // A new page opened mid-turn already contains part of the Pi transcript.
  // Refresh it once all overlapping submissions settle to avoid duplicate bubbles.
  useEffect(() => {
    const changed = historyVersion && historyVersion !== loadedVersion;
    if (loading || loadError || active || (!refreshHistory && !changed)) return;
    const submitted = nextMessage.current;
    return refreshEpisodePage(page => {
      if (streams.current.size || submitted !== nextMessage.current) return;
      setHistory(previous => latestHistory(page, previous));
      setInterrupted(page.interrupted ?? []);
      setLive([]);
      setRefreshHistory(false);
    }, error => reportError(error, '未能刷新对话，请重新加载'));
  }, [refreshHistory, historyVersion, loadedVersion, loading, loadError, active, reportError]);

  useEffect(() => {
    const scroller = viewport.current;
    if (!scroller) return;
    const resize = new ResizeObserver(() => {
      if (follow.current) scrollToLatest(scroller);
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
      setHistory(previous => {
        if (previous.nextBefore !== nextBefore) return previous;
        const loaded = new Set(previous.episodes.map(episode => episode.episode_id));
        const earlier = page.episodes.filter(episode => !loaded.has(episode.episode_id)).reverse();
        return { ...previous, episodes: [...earlier, ...previous.episodes],
          nextBefore: page.hasMore ? page.nextBefore : undefined };
      });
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
      if (bootstrap) for (const row of readSending(bootstrap.principalId)) forgetSending(bootstrap.principalId, row.id);
      try { sessionStorage.removeItem('console-draft'); } catch { /* Storage disabled. */ }
      if (!signal.aborted) locked();
    } catch (error) {
      if (!signal.aborted) reportError(error, '退出失败');
    } finally {
      if (!signal.aborted) setLoggingOut(false);
    }
  }

  function update(id: string, change: (message: Message) => Message) {
    setLive(previous => previous.map(message => message.id === id ? change(message) : message));
  }

  function submit() {
    if (reading) return;
    const text = draft.trim();
    if (!text && !items.length) {
      for (const id of streams.current) {
        void stopTurn(id).catch(error => reportError(error, '未能停止，请重试'));
      }
      return;
    }
    if (draft.length <= 32_000) void submitTurn(text, items);
  }

  function onA2uiAction(actionMessage: A2uiActionMessage) {
    const { name, userMessage } = actionMessage.action;
    void submitTurn(userMessage?.trim() || '执行操作：' + name, [], actionMessage);
  }

  async function submitTurn(text: string, attachments: Attachment[], a2uiAction?: A2uiActionMessage) {
    if (!bootstrap || !lifetime.current || lifetime.current.signal.aborted) return;
    const interrupt = streams.current.size > 0 && !attachments.length;
    const sequence = ++nextMessage.current;
    const id = requestId();
    const { signal } = lifetime.current;
    const timestamp = Date.now();
    const backup = !a2uiAction && text ? { id, text, attachments: attachments.length, timestamp } : undefined;
    if (backup) saveSending(bootstrap.principalId, backup);
    function restoreDraft() {
      if (a2uiAction || sequence !== nextMessage.current) return;
      setComposer(current => current.text || current.items.length || current.reading
        ? current : { text: draft, items: attachments, reading: false });
    }
    streams.current.add(id);
    setActive(true);
    if (!a2uiAction) setComposer({ text: '', items: [], reading: false });
    setFeedback('');
    follow.current = true;
    setShowLatest(false);
    setLive(previous => [...previous,
      { id: 'user-' + sequence, role: 'user', text, timestamp, previews: attachments.filter(isPhoto).map(photo => photo.preview),
        files: attachments.filter(file => 'local' in file).map(({ name, size, local }) => ({ name, size, local })) },
      { id, role: 'assistant', text: '', timestamp, pending: true },
    ]);
    try {
      const payload = jsonPost({
        version: 1, sessionId: 'web-console', text, request: 'chat', originSurfaceId: 'web-console',
        inputMode: 'text', replyModes: ['text'], ...(interrupt && { interrupt }),
        ...turnAttachments(attachments),
        ...(a2uiAction && { a2uiAction }),
        ...turnSelection(bootstrap, model, thinking),
      });
      let acknowledged = false;
      await followTurn(id, signal, event => {
        // The first event follows the server's durable admission, including queueing.
        if (backup && !acknowledged) {
          acknowledged = true;
          forgetSending(bootstrap.principalId, id);
        }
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
            if (event.message === 'attachment_unavailable') restoreDraft();
            update(id, message => ({ ...finishTools(message), pending: false, notice: turnFailure(event) }));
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
        setFeedback('连接已中断，请核对历史记录后再决定是否重发');
      }
      const unavailable = error instanceof HttpError && error.reason !== 'Recovery unavailable' && (error.reason === 'ChatGPT unavailable'
        || (usesPlan(bootstrap, model) && [403, 503].includes(error.status)));
      const rejected = error instanceof HttpError && ([400, 413, 503].includes(error.status) || unavailable);
      if (rejected) {
        forgetSending(bootstrap.principalId, id);
        restoreDraft();
      } else if (backup) {
        if (attachments.length) media.current.set(id, attachments);
        setUnsent(rows => [backup, ...rows]);
      }
      const notice = unavailable ? 'ChatGPT 暂不可用，请稍后重试或刷新模型'
        : !rejected ? '无法确认回复，请查看历史记录'
        : error.status === 413 ? '消息过大，请缩小文件或分开发送'
        : error.status === 503 ? '服务暂不可用，请稍后重试'
        : error.reason === 'Model does not support images' ? '当前模型不支持图片，请换用支持图片的模型'
        : attachments.length && error.reason === 'Invalid turn' ? '请检查附件格式和大小'
        : a2uiAction ? '无法执行此操作' : '请检查模型和思考级别';
      update(id, message => ({ ...finishTools(message), pending: false, notice }));
    } finally {
      streams.current.delete(id);
      if (!lifetime.current?.signal.aborted) setActive(streams.current.size > 0);
    }
  }

  const recoveries = new Map([...unsent, ...interrupted].map(row => [row.id, row]));
  async function dismiss(row: InterruptedInput) {
    if (!bootstrap) return;
    try {
      await request('/v1/console/interrupted/' + row.id, { method: 'DELETE' });
      forgetSending(bootstrap.principalId, row.id);
      media.current.delete(row.id);
      setUnsent(rows => rows.filter(item => item.id !== row.id));
      setInterrupted(rows => rows.filter(item => item.id !== row.id));
    } catch (error) { reportError(error, '未能移除备份，请稍后重试'); }
  }

  const transcript = useMemo(() => [
    ...episodes.flatMap(episode => episode.turns),
    ...live,
  ], [episodes, live]);
  // Wait for the history cursor before placing replayed alerts. Otherwise all
  // 200 may briefly render above the first page and move the scroll position.
  const conversation = useMemo(() => timeline(episodes, live, loading ? [] : notifications, !!nextBefore),
    [episodes, live, loading, notifications, nextBefore]);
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
      } else if (follow.current) scrollToLatest(scroller);
    });
    return () => cancelAnimationFrame(frame);
  }, [conversation, surfaces]);

  const renderEntry = (message: Entry) => 'createdAt' in message
    ? <Notification key={'notice-' + message.id} event={message} clock={clock} />
    : <MessageView key={message.id} message={message} clock={clock}
      audioEnabled={Boolean(bootstrap?.audioEnabled)} speaking={voice.speaking === message.id} speak={voice.speak}
      surfaces={surfaces.get(message.id)} />;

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
      follow.current = followLatest(follow.current, lastScrollTop.current, element);
      lastScrollTop.current = element.scrollTop;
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
        {conversation.leading.map(renderEntry)}
        {conversation.sections.map(({ episode, entries }) => <EpisodeSection key={episode.episode_id}
          episode={episode} clock={clock}>{entries.map(renderEntry)}</EpisodeSection>)}
        {conversation.tail.map(renderEntry)}
        {[...recoveries.values()].map(row => <section key={row.id} className="recovery">
          <strong>消息发送结果未确认 · {clock.episode(row.timestamp)}</strong>
          <p>请先核对对话和操作结果。系统不会自动重发。</p>
          <div>{row.text}</div>
          {row.attachments > 0 && !media.current.has(row.id) && <p>如需重发，请重新添加 {row.attachments} 个附件。</p>}
          <button type="button" disabled={!!draft || !!items.length || reading} onClick={() => {
            setComposer({ text: row.text, items: media.current.get(row.id) ?? [], reading: false });
            setFeedback('已放回输入框，未发送');
          }}>放回输入框</button>
          <button type="button" onClick={() => void dismiss(row)}>移除备份</button>
        </section>)}
        {restoring && !transcript.some(message => message.pending) && <p className="turn-notice" role="status">正在等待服务端回复…</p>}
      </div>
    </main>
    <div className="composer-dock">
    {showLatest && <button className="latest" aria-label="回到最新消息" onClick={() => {
      const element = viewport.current;
      follow.current = true;
      setShowLatest(false);
      if (element) scrollToLatest(element);
    }}>↓</button>}
    {bootstrap ? <Composer bootstrap={bootstrap} draft={draft} setDraft={setDraft} model={model} active={active} submit={submit}
      items={items} reading={reading} addAttachments={addAttachments} removeAttachment={index => {
        setComposer(current => ({ ...current, items: current.items.filter((_, i) => i !== index) }));
        setFeedback('');
      }}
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

  if (auth === 'unlocked' && location.pathname === browserLink.href) return <OpenDesktop />;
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
