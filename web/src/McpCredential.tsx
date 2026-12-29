import { Icon } from './Icon.tsx';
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
    const body = jsonPost({ id: fields.get('id'), url: fields.get('url'), token: fields.get('token') });
    (form.elements.namedItem('token') as HTMLInputElement).value = '';
    setBusy(true);
    setNotice('');
    try {
      await json('/v1/console/mcp-credentials', body);
      setNotice('凭据已保存。已启用的服务会在下轮对话重连，新服务还需发布配置。');
    } catch {
      setNotice('未能保存凭据，请检查服务信息和网络连接。');
    } finally {
      setBusy(false);
    }
  }

  return <>
    <button type="button" aria-label="MCP 凭据" title="MCP 凭据" aria-haspopup="dialog" disabled={busy}
      onClick={() => { setNotice(''); dialog.current?.showModal(); }}>
      <Icon name="key" />MCP 凭据
    </button>
    <dialog ref={dialog} className="credential" aria-label="MCP 凭据" onClose={e => e.currentTarget.querySelector("form")?.reset()}>
      <form onSubmit={save} autoComplete="off">
        <h2>MCP 凭据</h2>
        <p>令牌绑定到服务名和地址。可以在对话中调整该服务启用的工具。</p>
        <label>服务名<input name="id" required /></label>
        <label>HTTPS 地址<input name="url" type="url" required /></label>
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
