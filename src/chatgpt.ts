import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { privateMemoryDirectory, readPrivateDocument, writePrivateDocument } from './private-storage.js';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const permission = 'chatgpt.tokens.use.direct';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'));
const random = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const required = z.string().min(1);
const grant = z.object({
  access: required, refresh: required, expires: z.number(), scopes: z.array(required),
});
const storage = z.object({
  host: required, client: required.optional(), subject: required.optional(), grant: grant.optional(),
  browser: z.object({ hash: required, expires: z.number() }).optional(),
});
const token = z.object({
  access_token: required, refresh_token: required, expires_in: z.number().positive(),
  scope: required, id_token: required.optional(),
});
const catalog = z.object({ models: z.array(z.object({
  visibility: z.string().optional(), slug: z.string(), display_name: z.string().optional(),
})).max(1000) });
type Profile = z.infer<typeof storage>;
export type Listing = { slug: string; name: string };
type Attempt = { state: string; nonce: string; verifier: string; redirect: string; expires: number };

async function verifyIdentity(value: string, client: string, nonce: string) {
  const { payload } = await jwtVerify(value, keys, {
    issuer, audience: client, algorithms: ['RS256'], requiredClaims: ['exp', 'sub', 'nonce'],
  });
  if (payload.nonce !== nonce || !payload.sub) throw Error('Identity mismatch');
  return payload.sub;
}

// Only the long-running Agent owns this file. The Fedora helper is an SSH client.
export class ChatGPT {
  private attempt?: Attempt;
  private pairing?: { hash: string; expires: number };
  private cache?: { until: number; items: Listing[] };
  private queue = Promise.resolve();
  private constructor(private file: string, private state: Profile, private request: typeof fetch,
    private verify: typeof verifyIdentity) {}

  static async open(dir: string, request = fetch, verify = verifyIdentity) {
    const file = join(await privateMemoryDirectory(dir), 'connection.json');
    const saved = readPrivateDocument(file, 128 * 1024);
    let state: Profile;
    try { state = saved ? storage.parse(JSON.parse(saved)) : { host: 'urn:uuid:' + randomUUID() }; }
    catch { throw Error('Invalid ChatGPT account storage'); }
    if (!saved) writePrivateDocument(file, JSON.stringify(state));
    return new ChatGPT(file, state, request, verify);
  }

  private save(delta: Partial<Profile>) {
    const next = { ...this.state, ...delta };
    writePrivateDocument(this.file, JSON.stringify(next));
    this.state = next;
  }

  private exclusive<T>(operation: () => Promise<T>) {
    const result = this.queue.then(operation);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  get connected() { return Boolean(this.state.grant); }

  start(port: number) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid callback');
    const a = this.attempt = { state: random(), nonce: random(), verifier: random(),
      redirect: 'http://127.0.0.1:' + port + '/auth/callback', expires: Date.now() + 600_000 };
    const params = new URLSearchParams({
      client_id: this.state.client ?? 'dynamic_agent_client',
      ...(!this.state.client && { agent_name_hint: 'Personal Agent' }),
      ext_agent_host_id: this.state.host, response_type: 'code', redirect_uri: a.redirect,
      resource, scope: 'openid profile email offline_access resource.invoke ' + permission,
      state: a.state, nonce: a.nonce, code_challenge: digest(a.verifier), code_challenge_method: 'S256',
    });
    return issuer + '/api/accounts/authorize?' + params;
  }

  finish(query: string) {
    return this.exclusive(async () => {
      const a = this.attempt;
      const p = new URLSearchParams(query);
      if (!a || a.expires <= Date.now() || p.get('state') !== a.state) throw Error('Invalid callback');
      this.attempt = undefined;
      const client = p.get('client_id') ?? this.state.client;
      const code = p.get('code');
      if (p.has('error') || !code || !client || client === 'dynamic_agent_client' || !/^[a-zA-Z0-9_-]{1,256}$/.test(client)
        || (this.state.client && this.state.client !== client)) throw Error('Registration incomplete');
      if (!this.state.client) this.save({ client });
      const { credentials, identity } = await this.exchange(client, {
        grant_type: 'authorization_code', code, code_verifier: a.verifier, redirect_uri: a.redirect,
      });
      if (!identity) throw Error('Missing identity');
      const subject = await this.verify(identity, client, a.nonce);
      if (this.state.subject && this.state.subject !== subject) throw Error('Account mismatch');
      this.save({ client, subject, grant: credentials, browser: undefined });
      this.cache = undefined;
      return this.pair();
    });
  }

  pair() {
    if (!this.connected) throw Error('Sign in required');
    const proof = random();
    this.pairing = { hash: digest(proof), expires: Date.now() + 120_000 };
    return proof;
  }

  claim(proof: string) {
    if (!this.connected || !this.pairing || this.pairing.expires <= Date.now()
        || this.pairing.hash !== digest(proof)) return;
    this.pairing = undefined;
    const cookie = random();
    this.save({ browser: { hash: digest(cookie), expires: Date.now() + 30 * 86400_000 } });
    return cookie;
  }

  owns(cookie?: string) {
    const b = this.state.browser;
    return Boolean(this.connected && b && b.expires > Date.now() && cookie && b.hash === digest(cookie));
  }

  private async exchange(client: string, params: Record<string, string>) {
    const response = await this.request(issuer + '/api/accounts/oauth/token', {
      method: 'POST', body: new URLSearchParams({ client_id: client, resource, ...params }),
      redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
    const data = await response.json();
    if (!response.ok) {
      if (params.grant_type === 'refresh_token' && [400, 401].includes(response.status)
        && ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
          'refresh_token_invalidated', 'refresh_token_reused'].includes(data?.error?.code ?? data?.error)) this.clear();
      throw Error('ChatGPT renewal or login failed');
    }
    const result = token.parse(data);
    const scopes = result.scope.split(/\s+/);
    if (!scopes.includes(permission)) {
      if (params.grant_type === 'refresh_token') this.clear();
      throw Error('Plan permission missing');
    }
    return { identity: result.id_token, credentials: { access: result.access_token, refresh: result.refresh_token,
      expires: Date.now() + result.expires_in * 1000, scopes } };
  }

  private async access() {
    const { client, grant } = this.state;
    if (!client || !grant) throw Error('Reconnect ChatGPT');
    if (grant.expires > Date.now() + 180_000) return grant.access;
    const { credentials } = await this.exchange(client, { grant_type: 'refresh_token', refresh_token: grant.refresh });
    this.save({ grant: credentials });
    return credentials.access;
  }

  models(force = false) {
    return this.exclusive(async () => {
      if (this.cache && !force && this.cache.until > Date.now()) return this.cache.items;
      const response = await this.request(resource + '/models', { redirect: 'error',
        headers: { Authorization: 'Bearer ' + await this.access() }, signal: AbortSignal.timeout(8000) });
      if (!response.ok) {
        this.cache = undefined;
        throw Error('ChatGPT catalog unavailable');
      }
      const { models } = catalog.parse(await response.json());
      const unique = new Set<string>();
      const items = models.flatMap(({ visibility, slug, display_name }) => {
        if (visibility !== 'list' || !/^[a-zA-Z0-9._:-]{1,160}$/.test(slug) || unique.has(slug)) return [];
        unique.add(slug);
        return [{ slug, name: display_name?.trim().slice(0, 160) || slug }];
      });
      this.cache = { until: Date.now() + 300_000, items };
      return items;
    });
  }

  async authorize(slug: string) {
    if (!(await this.models()).some(item => item.slug === slug)) throw Error('Model unavailable');
    return this.exclusive(() => this.access());
  }

  private clear() {
    this.save({ browser: undefined, grant: undefined });
    this.cache = this.pairing = this.attempt = undefined;
  }

  logout() {
    return this.exclusive(async () => {
      const { client, grant } = this.state;
      this.clear();
      if (!grant || !client) return true;
      try {
        const response = await this.request(issuer + '/api/accounts/oauth/revoke', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
          body: new URLSearchParams({ client_id: client, token: grant.refresh, token_type_hint: 'refresh_token' }),
        });
        return response.ok;
      } catch { return false; }
    });
  }
}
