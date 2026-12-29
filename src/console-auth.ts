import type { PushSubscription } from 'web-push';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';

const capacity = 16;
const idleTtl = 12 * 60 * 60 * 1000;
const absoluteTtl = 24 * 60 * 60 * 1000;
const maxAge = absoluteTtl / 1000;
export const hash = (value: string) => createHash('sha256').update(value).digest();

type Session = {
  push?: PushSubscription; principalId: string; idleUntil: number; expiresAt: number;
  reply?: { id: string; at: number };
};
export type ConsoleAuthMode = 'token' | 'trusted-lan';
export type ConsoleAuth =
  | { authenticated: false }
  | { authenticated: true; principalId: string; expiresAt: string }
  | { authenticated: true; principalId: string; authMode: 'trusted-lan' };

export function parseConsoleAuthMode(raw = '', allowedOrigins: ReadonlySet<string>): ConsoleAuthMode {
  const value = raw.trim().toLowerCase();
  if (!value || value === 'token') return 'token';
  if (value === 'trusted-lan') {
    if (!allowedOrigins.size) {
      throw new Error('HOMEVIEW_CONSOLE_AUTH_MODE=trusted-lan requires HOMEVIEW_ALLOWED_ORIGINS');
    }
    return 'trusted-lan';
  }
  throw new Error('Invalid HOMEVIEW_CONSOLE_AUTH_MODE, expected token or trusted-lan');
}

function authStatus(session: Session) {
  return { authenticated: true, principalId: session.principalId,
    expiresAt: new Date(Math.min(session.idleUntil, session.expiresAt)).toISOString() } satisfies ConsoleAuth;
}

export function bearerMatches(authorization: string | undefined, bearerHash: Buffer) {
  return timingSafeEqual(hash(authorization ?? ''), bearerHash);
}

export class ConsoleSessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly defaultPrincipal: string, private readonly now = Date.now) {}

  issue() {
    const now = this.now();
    for (const [key, session] of this.sessions) {
      if (session.idleUntil <= now || session.expiresAt <= now) this.sessions.delete(key);
    }
    if (this.sessions.size >= capacity) this.sessions.delete(this.sessions.keys().next().value!);
    const id = randomBytes(32).toString('base64url');
    const session = { principalId: this.defaultPrincipal, idleUntil: now + idleTtl, expiresAt: now + absoluteTtl };
    this.sessions.set(hash(id).toString('hex'), session);
    return { id, status: authStatus(session) };
  }

  authenticate(id: string | undefined, refresh = true) {
    if (!id) return;
    const key = hash(id).toString('hex');
    const session = this.sessions.get(key);
    if (!session) return;
    const now = this.now();
    if (session.idleUntil <= now || session.expiresAt <= now) {
      this.sessions.delete(key);
      return;
    }
    if (refresh) {
      session.idleUntil = now + idleTtl;
      this.sessions.delete(key);
      this.sessions.set(key, session);
    }
    return authStatus(session);
  }

  setPush(id: string, subscription?: PushSubscription) {
    const session = this.sessions.get(hash(id).toString('hex'));
    if (session) session.push = subscription;
  }

  push(id: string) {
    return this.authenticate(id, false) && this.sessions.get(hash(id).toString('hex'))?.push;
  }

  completed(id: string, requestId: string) {
    if (!this.authenticate(id, false)) return;
    this.sessions.get(hash(id).toString('hex'))!.reply = { id: requestId, at: this.now() };
  }

  // An opt-in listener can recover its latest completion after a short disconnect.
  // Never send answer text or extend the browser's session from a heartbeat.
  latestReply(id: string) {
    if (!this.authenticate(id, false)) return;
    const reply = this.sessions.get(hash(id).toString('hex'))?.reply;
    return reply && this.now() - reply.at < 15 * 60_000 ? reply : undefined;
  }

  revoke(id: string | undefined) {
    if (id) this.sessions.delete(hash(id).toString('hex'));
  }
}

export function parseAllowedOrigins(raw = '') {
  const allowed = new Set<string>();
  for (const value of raw.split(',').map(part => part.trim()).filter(Boolean)) {
    const url = URL.parse(value);
    if (!url || !['https:', 'http:'].includes(url.protocol) || value !== url.origin) {
      throw new Error('Invalid HOMEVIEW_ALLOWED_ORIGINS entry');
    }
    allowed.add(url.origin);
  }
  return allowed;
}

export function consoleCookie(headers: IncomingHttpHeaders, httpsOrigin: boolean) {
  const secure = httpsOrigin || headers['x-forwarded-proto'] === 'https';
  const name = secure ? '__Host-pa_session' : 'pa_session';
  const prefix = name + '=';
  const id = headers.cookie?.split(';').map(part => part.trim())
    .find(part => part.startsWith(prefix))?.slice(prefix.length);
  return {
    id: id && /^[\w-]{43}$/.test(id) ? id : undefined,
    set: (value: string) => prefix + value + '; HttpOnly' + (secure ? '; Secure' : '')
      + '; SameSite=Strict; Path=/; Max-Age=' + (value ? maxAge : 0),
  };
}
