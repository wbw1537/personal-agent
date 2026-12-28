import { Icon } from './Icon.tsx';
import { FileCard } from './FileCard.tsx';
import { isPhoto, pastedFile, type Attachment } from './images.ts';
import { Diagram } from './Diagram.tsx';
import { BrowserCard } from './Browser.tsx';
import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import type { A2uiSurfaceModel } from '../../packages/a2ui-kit/src/index.ts';
import { A2uiSurfaceView } from './a2ui.tsx';
import type { Episode, Message, Proactive, ToolCall } from './api.ts';
import { renderMarkdown } from './markdown.ts';
import { usesPlan, levelsFor, type Bootstrap, type ThinkingLevel } from './models.ts';

export function Brand() {
  return <h1 className="brand">
    <svg width="26" height="26" viewBox="0 0 28 28" aria-hidden="true">
      <path fill="currentColor" d="M13.8 1.9a2 2 0 0 1 3.6 0l9.4 20.4a1.6 1.6 0 0 1-2 2.2L15.6 21 6 24.6a1.6 1.6 0 0 1-2-2.2z" />
      <path fill="#aec7ff" d="m15.6 11.2 9.2 13.3-9.2-3.5z" />
      <path fill="#fff" d="M15.6 11.2V21L6 24.6z" />
    </svg>
    Personal Agent
  </h1>;
}

export function clockFor(timeZone?: string) {
  const calendar = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
  const day = new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'numeric', day: 'numeric' });
  const time = new Intl.DateTimeFormat('zh-CN', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return {
    time: (timestamp: number) => time.format(timestamp),
    episode: (timestamp: number) =>
      (calendar.format(timestamp) === calendar.format(Date.now()) ? '今天' : day.format(timestamp)) + ' ' + time.format(timestamp),
  };
}
export type Clock = ReturnType<typeof clockFor>;

function Timestamp({ value, format }: { value: number; format: (value: number) => string }) {
  if (!Number.isFinite(new Date(value).getTime())) return null;
  return <time dateTime={new Date(value).toISOString()}>{format(value)}</time>;
}

export const EpisodeSection = memo(function EpisodeSection({ episode, clock, children }: {
  episode: Episode; clock: Clock; children: ReactNode;
}) {
  const stamp = <Timestamp value={episode.started_at} format={clock.episode} />;
  return <section className="episode" data-episode={episode.episode_id}>
    {episode.summary?.trim()
      ? <details className="episode-details">
        <summary className="episode-divider">{stamp}<Icon name="right" /></summary>
        <div className="episode-summary">{episode.summary}</div>
      </details>
      : <div className="episode-divider">{stamp}</div>}
    {children}
  </section>;
});

function duration(ms: number) {
  return ms < 1000 ? ms + ' ms' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(ms / 1000) + ' s';
}

function ToolCalls({ calls }: { calls: ToolCall[] }) {
  const active = calls.findLast(call => call.running);
  const elapsed = calls.reduce((total, call) => total + (call.durationMs ?? 0), 0);
  const hasErrors = calls.some(call => call.isError);
  const progress: Record<string, string> = {
    read_attachment: '正在读取文件', web_search: '正在搜索资料', history_search: '正在查找对话记录', render_a2ui: '正在绘制界面',
    spawn_subagent: '正在处理子任务', bash: '正在执行操作', codemode: '正在查询服务',
  };
  const tone = active ? 'running' : hasErrors ? 'error' : 'success';
  return <details className="tools">
    <summary className="tool-toggle">
      <span className={'dot ' + tone} aria-hidden="true" />
      <span className="tool-caption">
        {active ? (progress[active.name] ?? '正在调用工具') + '…'
          : '已调用 ' + calls.length + ' 个工具' + (elapsed ? ' · ' + duration(elapsed) : '')}
      </span>
      {!active && <Icon name="right" />}
    </summary>
    <ul className="tool-list">
      {calls.map(call => <li key={call.id}>
        <code>{call.name}</code>
        {call.summary && <span className="tool-description">{call.summary}</span>}
        {call.durationMs !== undefined && <span>{duration(call.durationMs)}</span>}
        <span className={'tool-result ' + (call.isError ? 'error' : 'success')}
          aria-label={call.running ? '运行中' : call.isError ? '失败' : '成功'}>
          {call.running ? '…' : call.isError ? '✕' : '✓'}
        </span>
      </li>)}
    </ul>
  </details>;
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [label, setLabel] = useState('复制');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setLabel('已复制');
    } catch {
      setLabel('复制失败');
    }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setLabel('复制'), 1500);
  }

  return <div className="code-block">
    <div className="code-toolbar">
      <span>{language}</span><button type="button" onClick={copy}>{label}</button>
    </div>
    <pre><code>{code}</code></pre>
  </div>;
}

const Markdown = memo(function Markdown({ text, pending, diagrams }: Pick<Message, 'text' | 'pending' | 'diagrams'>) {
  return <div className="markdown">{renderMarkdown(text, (code, language, key, closed) => {
    const literal = <CodeBlock key={key} code={code} language={language} />;
    const kind = language.toLowerCase();
    return (kind === 'svg' || kind === 'mermaid') && (!diagrams || diagrams.includes(kind))
      ? <Diagram key={kind + key} code={code} language={kind} closed={closed} pending={!!pending}>{literal}</Diagram>
      : literal;
  })}</div>;
});

function SentPhotos({ urls }: { urls: string[] }) {
  const viewer = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState<number>();
  return <div className="sent-photos">
    {urls.map((url, i) => <button key={i} type="button" aria-label={`查看图片 ${i + 1}`}
      onClick={() => { setSelected(i); viewer.current?.showModal(); }}>
      <img src={url} loading="lazy" alt={`图片 ${i + 1}`} />
    </button>)}
    <dialog className="photo-viewer" ref={viewer} aria-label="查看图片"
      onClick={event => { if (event.target === viewer.current) viewer.current?.close(); }}
      onClose={() => setSelected(undefined)}>
      <button type="button" aria-label="关闭图片" onClick={() => viewer.current?.close()}>×</button>
      {selected !== undefined && <img src={urls[selected]} alt={`图片 ${selected + 1}`} />}
    </dialog>
  </div>;
}

export const MessageView = memo(function MessageView({ message, clock, audioEnabled, speaking, speak, surfaces }: {
  message: Message; clock: Clock; audioEnabled: boolean; speaking: boolean; speak: (id: string, text: string) => void;
  surfaces?: readonly A2uiSurfaceModel[];
}) {
  if (message.role === 'user') return <div className="message user">
    {message.previews?.length ? <SentPhotos urls={message.previews} />
      : message.imageCount ? <span className="photo-count"><Icon name="photo" />{message.imageCount} 张图片</span> : null}
    {message.files?.length ? <div className="sent-files">
      {message.files.map((file, i) => <FileCard key={file.id ?? i} file={file} />)}
    </div> : null}
    {message.text && !(message.files?.length && message.text === '[文件]') && !(message.imageCount && message.text === '[图片]') && <p>{message.text}</p>}
  </div>;
  const hasText = typeof message.text === 'string' && Boolean(message.text.trim());
  const hasContent = hasText || Boolean(message.toolCalls?.length || surfaces?.length);
  const notice = message.notice ?? (message.interruption && {
    timeout: '回复超时，未生成最终答复。',
    aborted: '回复已中断，未生成最终答复。',
    length: '回复达到长度上限，未能完成。',
    error: '回复失败，请稍后重试。',
  }[message.interruption]);
  return <article className="message assistant" aria-label="助手回复" aria-busy={message.pending || undefined}
    data-turn-id={message.turnId}>
    {message.toolCalls?.length ? <ToolCalls calls={message.toolCalls} /> : null}
    {hasText && <Markdown text={message.text} pending={message.pending} diagrams={message.diagrams} />}
    <BrowserCard message={message} />
    {surfaces?.map(surface => <A2uiSurfaceView key={surface.id} surface={surface} />)}
    {message.progress && <p className="turn-notice">{message.pending ? '进度' : '中断前的进度'} · {message.progress}</p>}
    {message.pending && !hasText && !surfaces?.length && <p className="turn-notice" role="status">正在生成回复…</p>}
    {notice && <p className="turn-notice" role="status">{notice}</p>}
    {!message.pending && hasContent && <footer className="message-footer">
      <Timestamp value={message.timestamp} format={clock.time} />
      {audioEnabled && hasText && <button type="button" onClick={() => speak(message.id, message.text)}>
        <Icon name={speaking ? 'stop' : 'sound'} />{speaking ? '停止朗读' : '朗读'}
      </button>}
    </footer>}
  </article>;
});

export const Notification = memo(function Notification({ event, clock }: { event: Proactive; clock: Clock }) {
  return <aside className={'notification ' + event.urgency}>
    <div className="notification-label">
      后台通知 · <Timestamp value={Date.parse(event.createdAt)} format={clock.episode} />
      {event.title && <> · <strong>{event.title}</strong></>}
    </div>
    <p>{event.text}</p>
  </aside>;
});

export function Composer({
  bootstrap, draft, setDraft, model, active, submit, record, recording, feedback, items, reading, addAttachments, removeAttachment,
}: {
  bootstrap: Bootstrap; draft: string; setDraft: (text: string) => void;
  items: Attachment[]; reading: boolean; addAttachments: (files: File[]) => void; removeAttachment: (index: number) => void;
  model: string;
  active: boolean; submit: () => void; record: () => void; recording: 'idle' | 'opening' | 'recording' | 'uploading'; feedback: string;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const hasContent = Boolean(draft.trim() || items.length);
  const stop = active && !hasContent && !reading;
  const sendLabel = stop ? '停止生成' : active ? (items.length ? '排队发送' : '发送并中断') : '发送';
  const micLabel = recording === 'recording' ? '停止录音'
    : recording === 'uploading' ? '正在转写' : recording === 'opening' ? '正在开启麦克风' : '录音';
  return <div className="composer-area"
    onDragOver={event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
    onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      addAttachments([...event.dataTransfer.files]);
    }}>
    {bootstrap.chatgpt && usesPlan(bootstrap, model) && <p className="plan-usage">
      对话上下文将发送至 OpenAI · <a href="https://chatgpt.com/settings/usage"
        target="_blank" rel="noreferrer">管理用量<Icon name="open" /></a></p>}
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    <form className="composer" onSubmit={event => { event.preventDefault(); submit(); }}>
      {(items.length > 0 || reading) && <div className="draft-photos">
        {items.map((photo, i) => isPhoto(photo) ? <button className="draft-photo" key={i} type="button" aria-label={`移除图片 ${i + 1}`} onClick={() => removeAttachment(i)}>
          <img src={photo.preview} alt="" /><span aria-hidden="true">×</span>
        </button> : <FileCard key={i} file={photo} remove={() => removeAttachment(i)} />)}
        {reading && <span role="status">正在读取附件…</span>}
      </div>}
      <div className="input-size" data-draft={draft}>
        <textarea aria-label="消息" value={draft} placeholder="说点什么…" rows={1} maxLength={32_000}
          onPaste={event => {
            const incoming = [...event.clipboardData.files];
            if (!incoming.length) {
              const { selectionStart, selectionEnd } = event.currentTarget;
              const pasted = pastedFile(event.clipboardData.getData('text/plain'), items,
                32_000 - draft.length + selectionEnd - selectionStart);
              if (!pasted) return;
              incoming.push(pasted);
            }
            event.preventDefault();
            addAttachments(incoming);
          }}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => {
            if (window.matchMedia('(pointer: coarse)').matches || event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (hasContent && !event.repeat) submit();
          }} />
      </div>
      <div className="composer-actions">
        <input hidden ref={picker} type="file" multiple onChange={event => {
          addAttachments(Array.from(event.currentTarget.files ?? []));
          event.currentTarget.value = '';
        }} />
        <button type="button" className="icon-button" aria-label="添加图片或文件" title="添加图片或文件"
          disabled={reading} onClick={() => picker.current?.click()}><Icon name="plus" /></button>
        <div className="composer-send">
          {bootstrap.audioEnabled && <button type="button"
            className={'icon-button mic-button' + (recording === 'recording' ? ' recording' : '')}
            aria-label={micLabel} title={micLabel} aria-pressed={recording === 'recording'}
            disabled={recording === 'opening' || recording === 'uploading'} onClick={record}>
            <Icon name={recording === 'recording' ? 'stop' : 'mic'} />
          </button>}
          <button type="submit" className="icon-button send" aria-label={sendLabel} title={sendLabel}
            disabled={reading || (!stop && (!hasContent || draft.length > 32_000))}>
            <Icon name={stop ? 'stop' : 'send'} />
          </button>
        </div>
      </div>
    </form>
  </div>;
}

export function ModelPicker({ bootstrap, model, changeModel, thinking, setThinking }: {
  bootstrap: Bootstrap; model: string; changeModel: (value: string) => void;
  thinking: ThinkingLevel | ''; setThinking: (value: ThinkingLevel | '') => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const selected = bootstrap.models.find(m => m.id === model);
  return <>
    <button className="model-button" aria-haspopup="dialog" onClick={() => dialog.current?.showModal()}>
      <span>{selected?.label || selected?.model || model || '自动'}{thinking && ' · ' + thinking}</span>
      <Icon name="down" />
    </button>
    <dialog ref={dialog} className="sheet" aria-label="模型设置">
      <div className="sheet-title">模型设置<button onClick={() => dialog.current?.close()}>完成</button></div>
        <div className="selectors">
          <label>模型<select aria-label="模型" value={model} onChange={event => changeModel(event.currentTarget.value)}>
            <option value="">自动</option>
            <optgroup label="常用组合">
              {bootstrap.presets.map(preset => {
                const target = bootstrap.models.find(model => model.id === preset.modelId);
                return <option key={preset.alias} value={preset.alias}>
                  {preset.alias + ' · ' + (target?.model ?? preset.modelId) + ' / ' + preset.thinkingLevel}
                </option>;
              })}
            </optgroup>
            <optgroup label="全部模型">
              {bootstrap.models.map(model => <option key={model.id} value={model.id}>
                {bootstrap.chatgpt && usesPlan(bootstrap, model.id) ? 'ChatGPT · ' + (model.label || model.model) : (model.label || model.id)}
              </option>)}
            </optgroup>
          </select></label>
          <label>思考级别<select aria-label="思考级别" value={thinking}
            onChange={event => setThinking(event.currentTarget.value as ThinkingLevel | '')}>
            <option value="">默认</option>
            {levelsFor(bootstrap, model).map(level => <option key={level} value={level}>{level}</option>)}
          </select></label>
        </div>

    </dialog>
  </>;
}
