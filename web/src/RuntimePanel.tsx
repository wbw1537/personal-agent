import { useEffect, useRef, useState } from 'react';
import { json, jsonPost } from './api.ts';

type Change = {
  id: string;
  digest: string;
  path: string;
  reason: string;
  state: string;
  delegated: boolean;
  expires: number;
  required?: { id: string; url: string }[];
  before?: Record<string, string>;
  after?: Record<string, string>;
  stale?: boolean;
};
type View = {
  extensions: { path: string; version: number; enabled: boolean; circuit: boolean }[];
  active: Change[];
  pending: Change[];
  recent: Change[];
};
const url = '/v1/console/runtime';
const labels: Record<string, string> = {
  'owner-required': '需要授权',
  'review-needed': '自动审查转交',
  rollback: '回退申请',
  auto: '自动批准',
  approve: '主人批准',
  delegate: '已授权自动审查',
  revoked: '已撤销自动审查',
  rejected: '已拒绝',
  previous: '历史版本',
  superseded: '已被替代',
  failed: '验证失败',
};

export function RuntimePanel() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [view, setView] = useState<View>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const seq = useRef(0);
  async function refresh() {
    const ticket = ++seq.current;
    try {
      const data = await json<View>(url);
      if (ticket === seq.current) setView(data);
    } catch {
      if (ticket === seq.current) {
        setView(undefined);
        setNotice('无法获取审批，请确认主人浏览器绑定。');
      }
    }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 10000);
    return () => {
      clearInterval(timer);
      seq.current++;
    };
  }, []);
  async function decide(change: Change, action: string) {
    const tokens: Record<string, string> = {};
    if (action === 'approve' || action === 'delegate')
      for (const b of change.required ?? []) {
        const input = document.getElementById(change.id + '-' + b.id) as HTMLInputElement;
        if (!input?.value) {
          setNotice('请在审批卡内填写专用凭据。');
          return;
        }
        tokens[b.id] = input.value;
        input.value = '';
      }
    setBusy(true);
    try {
      await json(url, jsonPost({ id: change.id, digest: change.digest, action, tokens }));
      setNotice(
        action === 'reject' ? '已拒绝' : action === 'revoke' ? '已撤销自动审查授权' : '已验证并发布，下一轮生效。',
      );
    } catch {
      setNotice('未发布。请检查请求是否过期、基线是否变化或验证是否失败。');
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  const count = view?.pending.filter((r) => !r.stale).length ?? 0;
  return (
    <>
      <button
        type="button"
        className="resource-open"
        onClick={() => {
          void refresh();
          dialog.current?.showModal();
        }}
      >
        {count ? '待审批 ' + count : '运行配置'}
      </button>
      <dialog className="resources" ref={dialog} aria-label="运行配置">
        <header>
          <h2>运行配置</h2>
          <button onClick={() => dialog.current?.close()}>关闭</button>
        </header>
        <p role="status">{notice}</p>
        {view && (
          <>
            <h3>待审批</h3>
            {!view.pending.length && <p>暂无待审批的变更</p>}
            {view.pending.map((r) => {
              const grant =
                r.path === 'mcp.json'
                  ? '仅允许后续自动审查超时调整'
                  : r.path.startsWith('extensions/')
                    ? ''
                    : '仅允许后续自动审查描述文字';
              const disabled = busy || r.stale || Date.now() >= r.expires;
              return (
                <article key={r.id}>
                  <strong>{r.path}</strong>
                  {r.path.startsWith('extensions/') && (
                    <p>会更新可被调用的 QuickJS 代码，现有定时任务和触发规则可能使用新版本。请检查工具权限和代码。</p>
                  )}
                  {r.path === 'mcp.json' && (
                    <p>仅供主人前台使用。请核对完整目标地址和工具列表。凭据只应输入到下方的保密框。</p>
                  )}
                  <p>
                    {r.stale ? '基线已变化，请重新提交' : labels[r.reason]} · {new Date(r.expires).toLocaleTimeString()}{' '}
                    到期
                  </p>
                  <details>
                    <summary>当前版本</summary>
                    <pre>{Object.values(r.before ?? {}).join('\n')}</pre>
                  </details>
                  {Object.entries(r.after ?? {}).map(([path, body]) => (
                    <div key={path}>
                      <small>{path}</small>
                      <pre>{body}</pre>
                    </div>
                  ))}
                  {r.required?.map((b) => (
                    <label key={b.id}>
                      专用 Bearer 令牌 · {b.url}
                      <input
                        id={r.id + '-' + b.id}
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        maxLength={4096}
                      />
                    </label>
                  ))}
                  {grant && <p>{grant}。持续有效，可随时撤销。</p>}
                  <footer>
                    <button disabled={disabled} onClick={() => void decide(r, 'approve')}>
                      仅批准本次
                    </button>
                    {grant && (
                      <button disabled={disabled} onClick={() => void decide(r, 'delegate')}>
                        批准并授权上述范围
                      </button>
                    )}
                    <button disabled={busy} onClick={() => void decide(r, 'reject')}>
                      拒绝
                    </button>
                  </footer>
                </article>
              );
            })}
            <h3>已生效</h3>
            {view.extensions.map((e) => (
              <article key={e.path}>
                <strong>{e.path}</strong>
                <p>
                  QuickJS · v{e.version} · {e.circuit ? '已熔断' : e.enabled ? '运行中' : '已停用'}
                </p>
              </article>
            ))}
            {view.active
              .filter((r) => !r.path.startsWith('extensions/'))
              .map((r) => (
                <article key={r.id}>
                  <strong>{r.path}</strong>
                  <p>
                    {labels[r.reason]} · {r.digest.slice(0, 10)}
                  </p>
                  {r.delegated && (
                    <button disabled={busy} onClick={() => void decide(r, 'revoke')}>
                      撤销自动审查授权
                    </button>
                  )}
                </article>
              ))}
            {!!view.recent.length && (
              <details>
                <summary>最近记录</summary>
                {view.recent.map((r) => (
                  <p key={r.id}>
                    {r.path} · {labels[r.state] ?? r.state} · {r.digest.slice(0, 10)}
                  </p>
                ))}
              </details>
            )}
          </>
        )}
      </dialog>
    </>
  );
}
