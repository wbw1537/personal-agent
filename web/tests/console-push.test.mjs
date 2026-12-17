import assert from 'node:assert/strict';
import test from 'node:test';

test('the push worker hides chat content and routes clicks to the conversation', async t => {
  const handlers = {};
  let notification;
  let opened;
  let focused = false;
  const windows = [{ url: 'https://console.test/browser' }];
  globalThis.self = {
    addEventListener: (name, callback) => { handlers[name] = callback; },
    registration: { showNotification: async (title, options) => { notification = { title, ...options }; } },
    clients: { matchAll: async () => windows, openWindow: async path => { opened = path; } },
  };
  t.after(() => { delete globalThis.self; });
  await import('../public/console-push.js');
  let pending;
  const waitUntil = promise => { pending = promise; };
  handlers.push({ data: { json: () => ({ id: 'example', text: 'private answer' }) }, waitUntil });
  await pending;
  assert.equal(notification.title, 'Personal Agent');
  assert.equal(notification.tag, 'reply-example');
  assert.doesNotMatch(JSON.stringify(notification), /private answer/);
  const click = { notification: { close() {} }, waitUntil };
  handlers.notificationclick(click);
  await pending;
  assert.equal(opened, '/');
  windows.push({ url: 'https://console.test/', focus() { focused = true; },
    postMessage(message) { assert.equal(message.type, 'open-reply'); } });
  handlers.notificationclick(click);
  await pending;
  assert.equal(focused, true);
});
