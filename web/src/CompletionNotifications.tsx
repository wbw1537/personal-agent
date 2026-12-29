import { useEffect, useState } from 'react';
import { json, jsonPost, request } from './api.ts';
import { Icon } from './Icon.tsx';

const endpoint = '/v1/console/push';
const supported = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

async function applicationKey(signal?: AbortSignal) {
  const { publicKey } = await json<{ publicKey: string }>(endpoint, { signal });
  const decoded = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

async function bind(subscription: PushSubscription, signal?: AbortSignal) {
  await request(endpoint, { ...jsonPost(subscription), signal });
}

export function CompletionNotifications() {
  if (navigator.userAgent.includes('PersonalAgentAndroid/1.1')) {
    return <a href="/android-notifications"><Icon name="bell" />系统通知
      <span className="push-state">管理</span></a>;
  }
  return <WebNotifications />;
}

function WebNotifications() {
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(supported);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!supported) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function restore() {
      if (Notification.permission !== 'granted') return;
      const registration = await navigator.serviceWorker.getRegistration('/');
      const subscription = await registration?.pushManager.getSubscription();
      if (!subscription || signal.aborted) return;
      const previous = new Uint8Array(subscription.options.applicationServerKey ?? new ArrayBuffer(0));
      const key = await applicationKey(signal);
      if (previous.length !== key.length || !key.every((byte, i) => previous[i] === byte)) {
        setNotice('通知密钥已更换，请重新开启');
        return;
      }
      await bind(subscription, signal);
      setEnabled(true);
    }
    void restore().catch(() => setNotice('未能恢复通知，请重新开启')).finally(() => setBusy(false));
    return () => controller.abort();
  }, []);

  async function toggle() {
    setBusy(true);
    setNotice('');
    try {
      if (enabled) {
        await request(endpoint, { method: 'DELETE' });
        const registration = await navigator.serviceWorker.getRegistration('/');
        const subscription = await registration?.pushManager.getSubscription();
        await subscription?.unsubscribe();
        setEnabled(false);
        return;
      }
      if (await Notification.requestPermission() !== 'granted') {
        setNotice('请在系统或浏览器设置中允许通知');
        return;
      }
      const publicKey = await applicationKey();
      await navigator.serviceWorker.register('/console-push.js');
      const { pushManager } = await navigator.serviceWorker.ready;
      const previous = await pushManager.getSubscription();
      if (previous) await previous.unsubscribe();
      const subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
      await bind(subscription);
      setEnabled(true);
    } catch {
      setNotice(enabled ? '未能关闭通知，请重试' : '未能开启通知，请检查浏览器和网络');
    } finally { setBusy(false); }
  }

  return <>
    <button type="button" role="switch" aria-checked={enabled} disabled={!supported || busy} onClick={toggle}>
      <Icon name="bell" />回复完成通知
      <span className="push-state">{!supported ? '当前环境不支持' : busy ? '处理中…' : enabled ? '已开启' : '已关闭'}</span>
    </button>
    {notice && <p className="feedback" role="status">{notice}</p>}
  </>;
}
