import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import type { A2uiSurfaceModel } from '../../packages/a2ui-kit/src/index.ts';
import { A2uiSurfaceView } from './a2ui.tsx';
import type { Episode, Message, Proactive, ToolCall } from './api.ts';
import { renderMarkdown } from './markdown.ts';
import { usesPlan, levelsFor, type Bootstrap, type ThinkingLevel } from './models.ts';

export function Brand() {
  return <h1 className="brand"><span className="dot" aria-hidden="true" />Personal Agent</h1>;
}

type IconName = 'logout' | 'send' | 'stop' | 'mic';
export function Icon({ name }: { name: IconName }) {
  return <span className={'icon icon-' + name} aria-hidden="true"><span /></span>;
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

export const EpisodeSection = memo(function EpisodeSection({ episode, clock, renderMessage }: {
  episode: Episode; clock: Clock; renderMessage: (message: Message) => ReactNode;
}) {
  const stamp = <Timestamp value={episode.started_at} format={clock.episode} />;
  return <section className="episode" data-episode={episode.episode_id}>
    {episode.summary?.trim()
      ? <details className="episode-details">
        <summary className="episode-divider">{stamp}<span className="chevron" aria-hidden="true">▸</span></summary>
        <div className="episode-summary">{episode.summary}</div>
      </details>
      : <div className="episode-divider">{stamp}</div>}
    {episode.turns.map(renderMessage)}
  </section>;
});

function duration(ms: number) {
  return ms < 1000 ? ms + ' ms' : new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 }).format(ms / 1000) + ' s';
}

function ToolCalls({ calls }: { calls: ToolCall[] }) {
  const active = calls.findLast(call => call.running);
  const elapsed = calls.reduce((total, call) => total + (call.durationMs ?? 0), 0);
  const hasErrors = calls.some(call => call.isError);
  const tone = active ? 'running' : hasErrors ? 'error' : 'success';
  return <details className="tools">
    <summary className="tool-toggle">
      <span className={'dot ' + tone} aria-hidden="true" />
      <span className="tool-caption">
        {active ? '正在调用 ' + active.name + (active.summary ? ' · ' + active.summary : '') + '…'
          : '已调用 ' + calls.length + ' 个工具' + (elapsed ? ' · ' + duration(elapsed) : '')}
      </span>
      {!active && <span className="chevron" aria-hidden="true">▸</span>}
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

const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="markdown">{renderMarkdown(text, (code, language, key) =>
    <CodeBlock key={key} code={code} language={language} />)}</div>;
});

export const MessageView = memo(function MessageView({ message, clock, audioEnabled, speaking, speak, surfaces }: {
  message: Message; clock: Clock; audioEnabled: boolean; speaking: boolean; speak: (id: string, text: string) => void;
  surfaces?: readonly A2uiSurfaceModel[];
}) {
  if (message.role === 'user') return <div className="message user"><p>{message.text}</p></div>;
  const hasText = typeof message.text === 'string' && Boolean(message.text.trim());
  const hasContent = hasText || Boolean(message.toolCalls?.length || surfaces?.length);
  return <article className="message assistant" aria-label="助手回复" aria-busy={message.pending || undefined}
    data-turn-id={message.turnId}>
    {message.toolCalls?.length ? <ToolCalls calls={message.toolCalls} /> : null}
    {hasText && <Markdown text={message.text} />}
    {surfaces?.map(surface => <A2uiSurfaceView key={surface.id} surface={surface} />)}
    {!hasContent && message.pending && <p className="turn-notice">等待回复…</p>}
    {message.notice && <p className="turn-notice" role="status">{message.notice}</p>}
    {!message.pending && hasContent && <footer className="message-footer">
      <Timestamp value={message.timestamp} format={clock.time} />
      {audioEnabled && hasText && <button type="button" onClick={() => speak(message.id, message.text)}>
        {speaking ? '停止朗读' : '朗读'}
      </button>}
    </footer>}
  </article>;
});

export const Notification = memo(function Notification({ event, clock }: { event: Proactive; clock: Clock }) {
  return <aside className={'notification ' + event.urgency}>
    <div className="notification-label">
      后台通知 · <Timestamp value={Date.parse(event.createdAt)} format={clock.time} />
      {event.title && <> · <strong>{event.title}</strong></>}
    </div>
    <p>{event.text}</p>
  </aside>;
});

export function Composer({
  bootstrap, draft, setDraft, model, changeModel, thinking, setThinking, active, submit, record, recording, feedback,
}: {
  bootstrap: Bootstrap; draft: string; setDraft: (text: string) => void;
  model: string; changeModel: (value: string) => void; thinking: ThinkingLevel | ''; setThinking: (value: ThinkingLevel | '') => void;
  active: boolean; submit: () => void; record: () => void; recording: 'idle' | 'opening' | 'recording' | 'uploading'; feedback: string;
}) {
  const stop = active && !draft.trim();
  const sendLabel = stop ? '停止生成' : active ? '发送并中断' : '发送';
  const micLabel = recording === 'recording' ? '停止录音'
    : recording === 'uploading' ? '正在转写' : recording === 'opening' ? '正在开启麦克风' : '录音';
  return <div className="composer-area">
    {bootstrap.chatgpt && usesPlan(bootstrap, model) && <p className="plan-usage">
      使用 ChatGPT 订阅 · 对话上下文将发送至 OpenAI　<a href="https://chatgpt.com/settings/usage"
        target="_blank" rel="noreferrer">管理用量 ↗</a></p>}
    {feedback && <p className="feedback" role="status">{feedback}</p>}
    <form className="composer" onSubmit={event => { event.preventDefault(); submit(); }}>
      <div className="input-size" data-draft={draft}>
        <textarea aria-label="消息" value={draft} placeholder="说点什么…" rows={1} maxLength={32_000}
          onChange={event => setDraft(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            if (draft.trim() && !event.repeat) submit();
          }} />
      </div>
      <div className="composer-toolbar">
        <div className="selectors">
          <select aria-label="模型" value={model} onChange={event => changeModel(event.currentTarget.value)}>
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
                {bootstrap.chatgpt && usesPlan(bootstrap, model.id) ? 'ChatGPT · ' + (model.label || model.model) : model.id}
              </option>)}
            </optgroup>
          </select>
          <select aria-label="思考级别" value={thinking}
            onChange={event => setThinking(event.currentTarget.value as ThinkingLevel | '')}>
            <option value="">默认</option>
            {levelsFor(bootstrap, model).map(level => <option key={level} value={level}>{level}</option>)}
          </select>
        </div>
        <div className="composer-actions">
          {bootstrap.audioEnabled && <button type="button"
            className={'icon-button mic-button' + (recording === 'recording' ? ' recording' : '')}
            aria-label={micLabel} title={micLabel} aria-pressed={recording === 'recording'}
            disabled={recording === 'opening' || recording === 'uploading'} onClick={record}>
            <Icon name={recording === 'recording' ? 'stop' : 'mic'} />
          </button>}
          <button type="submit" className="icon-button send" aria-label={sendLabel} title={sendLabel}
            disabled={!stop && (!draft.trim() || draft.length > 32_000)}>
            <Icon name={stop ? 'stop' : 'send'} />
          </button>
        </div>
      </div>
    </form>
  </div>;
}
