// No transcript or service credentials belong in the lock-screen notification.
self.addEventListener('push', event => {
  const id = event.data?.json()?.id;
  event.waitUntil(self.registration.showNotification('Personal Agent', {
    body: '回复已完成，点按查看对话。', tag: 'reply-' + id, icon: '/agent.svg',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const chat = windows.find(client => new URL(client.url).pathname === '/');
    if (chat) {
      chat.postMessage({ type: 'open-reply' });
      return chat.focus();
    }
    return self.clients.openWindow('/');
  })());
});
