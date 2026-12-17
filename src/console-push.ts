import { join } from 'node:path';
import { generateVAPIDKeys, sendNotification, type PushSubscription, type VapidKeys } from 'web-push';
import { z } from 'zod';
import { readPrivateDocument, writePrivateDocument } from './private-storage.js';

const key = (length: number) => z.string().regex(/^[\w-]+$/).refine(value =>
  value.length === length && Buffer.from(value, 'base64url').toString('base64url') === value);
const vapid = z.strictObject({ publicKey: key(87), privateKey: key(43) });

// A subscription is client input. Never turn it into a general HTTP callback.
export const pushSubscription = z.strictObject({
  endpoint: z.string().max(2048).refine(value => {
    const url = URL.parse(value);
    if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.href !== value) return false;
    return (url.hostname === 'fcm.googleapis.com' && /^\/(?:fcm|wp)\/send\/.+/.test(url.pathname))
      || (url.hostname === 'updates.push.services.mozilla.com' && url.pathname.startsWith('/wpush/'))
      || (url.hostname === 'web.push.apple.com' && url.pathname !== '/')
      || (/^[a-z0-9-]+\.notify\.windows\.com$/.test(url.hostname) && url.pathname.startsWith('/w/'));
  }),
  expirationTime: z.number().nullish(),
  keys: z.strictObject({ p256dh: key(87), auth: key(22) }),
});

export class ConsolePush {
  private keys?: VapidKeys;
  constructor(private readonly directory?: string, private readonly send = sendNotification) {}

  private credentials() {
    if (this.keys) return this.keys;
    const file = this.directory && join(this.directory, 'console-vapid.json');
    const saved = file && readPrivateDocument(file, 1024);
    const keys = saved ? vapid.parse(JSON.parse(saved)) : generateVAPIDKeys();
    if (file && !saved) writePrivateDocument(file, JSON.stringify(keys));
    return this.keys = keys;
  }

  publicKey() { return this.credentials().publicKey; }

  async completed(subscription: PushSubscription, origin: string, id: string) {
    await this.send(subscription, JSON.stringify({ id }), {
      TTL: 3600, timeout: 8000, topic: id,
      vapidDetails: { ...this.credentials(), subject: origin.replace(/^http:/, 'https:') },
    });
  }
}
