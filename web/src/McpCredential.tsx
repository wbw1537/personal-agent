import { useRef, useState, type FormEvent } from 'react';
import { json, jsonPost } from './api.ts';

export function McpCredential() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const body = jsonPost({
      id: fields.get('id'), url: fields.get('url'), token: fields.get('token'),
      tools: String(fields.get('tools')).split(',').map(name => name.trim()),
    });
    (form.elements.namedItem('token') as HTMLInputElement).value = '';
    setBusy(true);
    setNotice('');
    try {
      await json('/v1/console/mcp-credentials', body);
      setNotice('凭据已保存。新服务还需通过 runtime 发布配置。');
    } catch {
      setNotice('未能保存凭据，请检查服务信息和网络连接。');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button className="icon-button credential-open" type="button" aria-label="MCP 凭据" title="MCP 凭据" aria-haspopup="dialog" disabled={busy}
      onClick={() => { setNotice(''); dialog.current?.showModal(); }}>
      <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M14 14a6 6 0 1 0-4-4L3 17v4h4v-3h3v-2z" />
        <circle cx="16.5" cy="7.5" r="1" />
      </svg>
    </button>
    <dialog ref={dialog} className="credential" aria-label="MCP 凭据" onClose={e => e.currentTarget.querySelector("form")?.reset()}>
      <form onSubmit={save} autoComplete="off">
        <h2>MCP 凭据</h2>
        <p>请核对服务地址。凭据仅用于以下服务、地址和工具列表。</p>
        <label>服务名<input name="id" required /></label>
        <label>HTTPS 地址<input name="url" type="url" required /></label>
        <label>工具名（按配置顺序，用英文逗号分隔）<input name="tools" required /></label>
        <label>Bearer 令牌<input name="token" type="password" autoComplete="new-password" required /></label>
        <p role="status">{notice}</p>
        <footer>
          <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
          <button type="submit" disabled={busy}>保存凭据</button>
        </footer>
      </form>
    </dialog>
  </>;
}
