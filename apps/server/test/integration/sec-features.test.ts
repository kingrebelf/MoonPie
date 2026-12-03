/**
 * Batch 17 security features: host allow-list (SEC-F01), sessions (SEC-F03), passkeys (SEC-F04), the `public-ui`
 * profile (SEC-F05) and security alerts (SEC-F09). Passkeys are exercised with a software authenticator (ES256,
 * attestation `none`) built here from node:crypto, so the server's WebAuthn library checks real signatures.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildHostAllowList, hostAllowed } from '../../src/http/host-check.js';
import { publicUiServes } from '../../src/http/registry.js';
import { AlertEngine } from '../../src/monitor/alerts.js';
import { SECURITY_RULES, securityEvents } from '../../src/monitor/security-events.js';
import { MonitorConfigSchema } from '../../src/monitor/config.js';
import { ConfigSchema } from '@moonpie/shared';
import { login, startTestServer, type CallOptions, type TestServer } from '../helpers.js';

const PASSWORD = 'a-long-enough-password';
type Session = { cookie: string; csrf: string };

let server: TestServer;
let ipCounter = 0;
const freshIp = (): string => {
  ipCounter += 1;
  return `198.51.${100 + Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};
let userCounter = 0;
async function makeUser(role: 'owner' | 'operator' | 'viewer' = 'owner') {
  userCounter += 1;
  const username = `secf${userCounter}`;
  const user = await server.app.ctx.users.create(username, PASSWORD, role);
  return { ...user, username };
}
const HOST = () => `localhost:${server.port}`;
/** Requests as a browser on https://localhost:<port> (the test client plays a trusted proxy that says https). */
const browser = (options: CallOptions & { ip: string }): CallOptions => ({ ...options, headers: { host: HOST(), ...options.headers } });

beforeAll(async () => {
  server = await startTestServer({ config: { hosts: { 'ui.test': 'public-ui' } } });
});
afterAll(async () => {
  await server.close();
});

// ------------------------------------------------------------------------------------------------ SEC-F01

describe('host allow-list (SEC-F01)', () => {
  it('derives the known names from public URLs, the hosts map, listeners and allowed_hosts', () => {
    const config = ConfigSchema.parse({
      hosts: { 'API.Example.com': 'public-api' },
      listeners: [{ name: 'a', host: '127.0.0.1', port: 7700, profile: 'full' }, { name: 'b', host: '0.0.0.0', port: 7701, profile: 'full' }],
      settings: { network: { public_urls: ['https://ai.example.com/'], allowed_hosts: ['gpu-box.lan', '*.corp.example'] } },
    });
    const list = buildHostAllowList(config);
    for (const ok of ['localhost:7700', '127.0.0.1', '[::1]:7700', 'ai.example.com', 'AI.example.com.', 'api.example.com:443', 'gpu-box.lan', 'x.corp.example', 'app.localhost']) expect(hostAllowed(list, ok), ok).toBe(true);
    for (const bad of ['evil.example', 'corp.example', '0.0.0.0', '', undefined, 'ai.example.com.evil.example']) expect(hostAllowed(list, bad), String(bad)).toBe(false);
  });

  it('is off by default, logs in report mode, and answers 421 in enforce mode', async () => {
    const evil = { headers: { host: 'rebind.attacker.example' } };
    expect((await server.call('/api/health', evil)).status).toBe(200);
    server.app.ctx.config.patch({ settings: { network: { host_check: 'report' } } });
    expect((await server.call('/api/health', evil)).status).toBe(200);
    server.app.ctx.config.patch({ settings: { network: { host_check: 'enforce' } } });
    try {
      const refused = await server.call('/api/health', evil);
      expect(refused.status).toBe(421);
      expect((refused.json as { error: { code: string } }).error.code).toBe('misdirected_request');
      expect((await server.call('/api/health', { headers: { host: HOST() } })).status).toBe(200);
      expect((await server.call('/api/health', { headers: { host: 'ui.test' } })).status).toBe(200);
      // A public-api listener is not checked: API clients name whatever host their proxy gives them.
      expect((await server.call('/health', { port: server.publicPort, headers: { host: 'anything.example' } })).status).toBe(200);
    } finally {
      server.app.ctx.config.patch({ settings: { network: { host_check: 'off' } } });
    }
  });
});

// ------------------------------------------------------------------------------------------------ SEC-F05

describe('public-ui profile (SEC-F05)', () => {
  it('keeps admin routes out and everything else in', () => {
    const def = (path: string, auth: Parameters<typeof publicUiServes>[0]['auth'], profiles: Parameters<typeof publicUiServes>[0]['profiles'] = ['full']) => publicUiServes({ path, auth, profiles });
    expect(def('/api/settings', { scope: 'admin' })).toBe(false);
    expect(def('/api/backups/stored', { scope: 'admin' })).toBe(false);
    expect(def('/api/system/downloads/:name', { anyScope: ['downloads:publish', 'admin'] })).toBe(false);
    expect(def('/api/logs', { scope: 'monitor:read' })).toBe(false);
    expect(def('/api/setup/owner', 'setup')).toBe(false);
    expect(def('/api/auth/users', { scope: 'admin' })).toBe(false);
    expect(def('/v1/chat/completions', { scope: 'llm' })).toBe(true);
    expect(def('/api/auth/me', 'session')).toBe(true);
    expect(def('/api/keys', { scope: 'keys:manage' })).toBe(true);
    expect(def('/api/system/downloads', 'session')).toBe(true);
    expect(def('/v1/models', { scope: 'llm' }, ['public-api'])).toBe(false);
  });

  it('serves a signed-in owner the UI routes but not settings, through a host mapped to public-ui', async () => {
    const owner = await makeUser('owner');
    const session = await login(server, owner.username, PASSWORD, { ip: freshIp() });
    const onUi = (path: string, extra: CallOptions = {}) => server.call(path, { session, headers: { host: 'ui.test' }, ...extra });
    expect((await onUi('/api/auth/me')).status).toBe(200);
    expect((await onUi('/api/auth/sessions')).status).toBe(200);
    expect((await onUi('/api/settings')).status).toBe(404);
    expect((await onUi('/api/audit')).status).toBe(404);
    expect((await onUi('/api/auth/users')).status).toBe(404);
    expect((await onUi('/api/v1/models')).status).toBe(200);
    // The same session on the full profile still reaches settings.
    expect((await server.call('/api/settings', { session })).status).toBe(200);
  });
});

// ------------------------------------------------------------------------------------------------ SEC-F03

describe('sessions (SEC-F03)', () => {
  it('lists, ends one and ends the others; owners see everyone, others only themselves', async () => {
    const owner = await makeUser('owner');
    const operator = await makeUser('operator');
    const a = await login(server, owner.username, PASSWORD, { ip: freshIp() });
    const b = await login(server, owner.username, PASSWORD, { ip: freshIp() });
    const c = await login(server, owner.username, PASSWORD, { ip: freshIp() });
    const op = await login(server, operator.username, PASSWORD, { ip: freshIp() });

    const listed = await server.call('/api/auth/sessions', { session: a });
    expect(listed.status).toBe(200);
    const sessions = (listed.json as { sessions: { id: string; current: boolean; ip: string; user_id: string }[] }).sessions;
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect(JSON.stringify(listed.json)).not.toContain(a.cookie.split('=')[1]!.split(';')[0]!);

    expect((await server.call('/api/auth/sessions?all=1', { session: op })).status).toBe(403);
    const all = (await server.call('/api/auth/sessions?all=1', { session: a })).json as { sessions: { user_id: string; username: string }[] };
    expect(all.sessions.some((s) => s.user_id === operator.id && s.username === operator.username)).toBe(true);

    // The operator cannot end the owner's session (404), the owner can end the operator's.
    const other = sessions.find((s) => !s.current)!;
    expect((await server.call(`/api/auth/sessions/${other.id}`, { method: 'DELETE', session: op })).status).toBe(404);
    expect((await server.call(`/api/auth/sessions/${other.id}`, { method: 'DELETE', session: a })).status).toBe(204);
    const opId = all.sessions.find((s) => s.user_id === operator.id) as unknown as { id: string };
    expect((await server.call(`/api/auth/sessions/${opId.id}`, { method: 'DELETE', session: a })).status).toBe(204);
    expect((await server.call('/api/auth/me', { session: op })).status).toBe(401);

    const ended = await server.call('/api/auth/sessions', { method: 'DELETE', session: a });
    expect(ended.json).toEqual({ ended: 1 });
    expect((await server.call('/api/auth/me', { session: a })).status).toBe(200);
    expect((await server.call('/api/auth/me', { session: b })).status).toBe(401);
    expect((await server.call('/api/auth/me', { session: c })).status).toBe(401);
    expect(server.app.ctx.audit.list({ action: 'auth.session_revoke' }).entries.length).toBeGreaterThanOrEqual(2);
  });

  it('ends a session after session_idle_s without requests', async () => {
    const user = await makeUser('viewer');
    const session = await login(server, user.username, PASSWORD, { ip: freshIp() });
    server.app.ctx.config.patch({ settings: { auth: { session_idle_s: 600 } } });
    try {
      expect((await server.call('/api/auth/me', { session })).status).toBe(200);
      server.app.ctx.db.run('UPDATE sessions SET last_seen_at = last_seen_at - 601 WHERE user_id = ?', user.id);
      expect((await server.call('/api/auth/me', { session })).status).toBe(401);
    } finally {
      server.app.ctx.config.patch({ settings: { auth: { session_idle_s: 0 } } });
    }
  });

  it('marks a sign-in from a new address in the audit log (not the first one)', async () => {
    const owner = await makeUser('owner');
    await login(server, owner.username, PASSWORD, { ip: '203.0.113.10' });
    await login(server, owner.username, PASSWORD, { ip: '203.0.113.10' });
    await login(server, owner.username, PASSWORD, { ip: '203.0.113.77' });
    const logins = server.app.ctx.audit.list({ action: 'auth.login', actor: `user:${owner.id}` }).entries.reverse();
    expect(logins.map((entry) => entry.detail.new_address === true)).toEqual([false, false, true]);
  });
});

// ------------------------------------------------------------------------------------------------ SEC-F09

describe('security alerts (SEC-F09)', () => {
  it('fire only while monitor.alerts.security is on, from what the audit log records', async () => {
    securityEvents.clear();
    const owner = await makeUser('owner');
    const session = await login(server, owner.username, PASSWORD, { ip: freshIp() });
    const created = await server.call('/api/keys', { session, body: { name: 'deploy', scopes: ['admin'] } });
    expect(created.status).toBe(201);
    for (let i = 0; i < 10; i += 1) await server.call('/api/auth/password', { session: { cookie: session.cookie }, body: {} });
    const engine = new AlertEngine([...SECURITY_RULES]);
    const snapshot = {} as Parameters<AlertEngine['evaluate']>[0];
    const now = Date.now() / 1000;
    const off = MonitorConfigSchema.parse({}).alerts;
    expect(engine.evaluate(snapshot, off, now)).toEqual([]);
    const on = MonitorConfigSchema.parse({ alerts: { security: true } }).alerts;
    const fired = engine.evaluate(snapshot, on, now);
    expect(fired.map((alert) => alert.rule).sort()).toEqual(['security_csrf_failures', 'security_privileged_key']);
    expect(fired.find((alert) => alert.rule === 'security_privileged_key')?.message).toContain('admin');
    // One rule alone, with the switch off.
    const one = MonitorConfigSchema.parse({ alerts: { rules: { security_privileged_key: { enabled: true } } } }).alerts;
    expect(new AlertEngine([...SECURITY_RULES]).evaluate(snapshot, one, now).map((alert) => alert.rule)).toEqual(['security_privileged_key']);
    // Gone after the 15-minute window.
    expect(new AlertEngine([...SECURITY_RULES]).evaluate(snapshot, on, now + 1000).filter((alert) => alert.rule === 'security_privileged_key')).toEqual([]);
  });

  it('notes an owner signing in from a new address and a dangerous setting', () => {
    securityEvents.clear();
    const actor = { kind: 'session' as const, user: { id: 'u1', username: 'boss', role: 'owner' } as never, sessionHash: '', csrf: '', expiresAt: 0 };
    server.app.ctx.audit.record({ action: 'auth.login', actor, ip: '192.0.2.5', detail: { new_address: true, role: 'owner' } });
    server.app.ctx.audit.record({ action: 'auth.login', actor, ip: '192.0.2.6', detail: { new_address: true, role: 'viewer' } });
    server.app.ctx.audit.record({ action: 'settings.update', actor, detail: { danger: ['agents.allow_unsandboxed'] } });
    const on = MonitorConfigSchema.parse({ alerts: { security: true } }).alerts;
    const fired = new AlertEngine([...SECURITY_RULES]).evaluate({} as never, on, Date.now() / 1000);
    expect(fired.map((alert) => alert.id).sort()).toEqual(['security_danger_setting:agents.allow_unsandboxed', 'security_owner_new_address:192.0.2.5']);
  });
});

// ------------------------------------------------------------------------------------------------ SEC-F04

/** Minimal CBOR (RFC 8949) encoder for what a `none` attestation needs: maps, byte and text strings, integers. */
function cbor(value: unknown): Buffer {
  const head = (major: number, n: number): Buffer => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(n, 1);
    return b;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
  throw new Error('unsupported');
}

const b64u = (buffer: Buffer): string => buffer.toString('base64url');

/** A software authenticator holding one ES256 credential. */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly privateKey: KeyObject;
  private readonly x: Buffer;
  private readonly y: Buffer;
  private counter = 0;
  userHandle: string | null = null;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    this.x = Buffer.from(jwk.x!, 'base64url');
    this.y = Buffer.from(jwk.y!, 'base64url');
  }

  private authData(rpId: string, attested: boolean): Buffer {
    this.counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const flags = Buffer.from([0x01 | 0x04 | (attested ? 0x40 : 0)]);
    const base = Buffer.concat([createHash('sha256').update(rpId).digest(), flags, count]);
    if (!attested) return base;
    const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, this.x], [-3, this.y]]));
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    return Buffer.concat([base, Buffer.alloc(16), idLength, this.credentialId, cose]);
  }

  create(options: { challenge: string; rp: { id: string }; user: { id: string } }, origin: string): Record<string, unknown> {
    this.userHandle = options.user.id;
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }));
    const attestation = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(options.rp.id, true)]]));
    return { id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ['internal'] }, clientExtensionResults: {} };
  }

  get(options: { challenge: string; rpId: string }, origin: string): Record<string, unknown> {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }));
    const authData = this.authData(options.rpId, false);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), this.privateKey);
    return {
      id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key',
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), ...(this.userHandle ? { userHandle: this.userHandle } : {}) },
      clientExtensionResults: {},
    };
  }
}

describe('passkeys (SEC-F04)', () => {
  const origin = () => `https://${HOST()}`;
  let owner: Awaited<ReturnType<typeof makeUser>>;
  let authenticator: SoftAuthenticator;

  beforeAll(async () => {
    owner = await makeUser('owner');
    authenticator = new SoftAuthenticator();
  });
  afterAll(() => {
    server.app.ctx.config.patch({ settings: { auth: { passkeys: 'off' } } });
  });

  const signIn = async (ip = freshIp()): Promise<Session> => {
    const response = await server.call('/api/auth/login', browser({ ip, body: { username: owner.username, password: PASSWORD } }));
    expect(response.status).toBe(200);
    return { cookie: String(response.headers['set-cookie']).split(';')[0]!, csrf: (response.json as { csrf: string }).csrf };
  };

  it('is refused while passkeys are off', async () => {
    const session = await signIn();
    const options = await server.call('/api/auth/passkeys/register/options', browser({ ip: freshIp(), session, body: { current_password: PASSWORD } }));
    expect(options.status).toBe(403);
    expect((await server.call('/api/auth/passkeys/login/options', browser({ ip: freshIp(), body: {} }))).status).toBe(403);
  });

  it('registers with the password, then asks for the passkey after the password', async () => {
    server.app.ctx.config.patch({ settings: { auth: { passkeys: 'second_factor' } } });
    const ip = freshIp();
    const session = await signIn(ip);
    expect((await server.call('/api/auth/passkeys/register/options', browser({ ip, session, body: { current_password: 'wrong-password' } }))).status).toBe(403);
    const started = await server.call('/api/auth/passkeys/register/options', browser({ ip, session, body: { current_password: PASSWORD } }));
    expect(started.status).toBe(200);
    const { challenge_id, options } = started.json as { challenge_id: string; options: { challenge: string; rp: { id: string }; user: { id: string } } };
    expect(options.rp.id).toBe('localhost');
    const registered = await server.call('/api/auth/passkeys/register', browser({ ip, session, body: { challenge_id, name: 'Test key', response: authenticator.create(options, origin()) } }));
    expect(registered.status, registered.text).toBe(200);
    expect((registered.json as { name: string; rp_id: string }).rp_id).toBe('localhost');
    // The challenge is used up.
    expect((await server.call('/api/auth/passkeys/register', browser({ ip, session, body: { challenge_id, name: 'again', response: authenticator.create(options, origin()) } }))).status).toBe(400);
    const listed = (await server.call('/api/auth/passkeys', browser({ ip, session }))).json as { passkeys: unknown[]; mode: string };
    expect(listed.passkeys).toHaveLength(1);
    expect(listed.mode).toBe('second_factor');

    // The password alone is no longer enough.
    const loginIp = freshIp();
    const first = await server.call('/api/auth/login', browser({ ip: loginIp, body: { username: owner.username, password: PASSWORD } }));
    expect(first.status).toBe(401);
    expect((first.json as { error: { code: string } }).error.code).toBe('passkey_required');
    const offer = (first.json as { passkey: { challenge_id: string; options: { challenge: string; rpId: string } } }).passkey;
    // A wrong password gets no challenge.
    const wrong = await server.call('/api/auth/login', browser({ ip: freshIp(), body: { username: owner.username, password: 'not-the-password' } }));
    expect(wrong.status).toBe(401);
    expect((wrong.json as { passkey?: unknown }).passkey).toBeUndefined();
    // An assertion made for another origin (a phishing page) is refused.
    const phished = await server.call('/api/auth/login', browser({ ip: loginIp, body: { username: owner.username, password: PASSWORD, passkey: { challenge_id: offer.challenge_id, response: authenticator.get(offer.options, 'https://moonpie-login.example') } } }));
    expect(phished.status).toBe(401);
    // The right one signs in.
    const again = await server.call('/api/auth/login', browser({ ip: loginIp, body: { username: owner.username, password: PASSWORD } }));
    const offer2 = (again.json as { passkey: { challenge_id: string; options: { challenge: string; rpId: string } } }).passkey;
    const ok = await server.call('/api/auth/login', browser({ ip: loginIp, body: { username: owner.username, password: PASSWORD, passkey: { challenge_id: offer2.challenge_id, response: authenticator.get(offer2.options, origin()) } } }));
    expect(ok.status, ok.text).toBe(200);
    const last = server.app.ctx.audit.list({ action: 'auth.login', actor: `user:${owner.id}`, limit: 1 }).entries[0];
    expect(last?.detail.second_factor).toBe('passkey');
    // The passkey bound to localhost does not count on another host name.
    expect(server.app.ctx.passkeys.enrolled(owner.id, 'ui.test')).toBe(false);
  });

  it('signs in with the passkey alone when passwordless, for owners only', async () => {
    server.app.ctx.config.patch({ settings: { auth: { passkeys: 'passwordless' } } });
    const ip = freshIp();
    expect(((await server.call('/api/setup/status', { headers: { host: HOST() } })).json as { passkey_signin?: boolean }).passkey_signin).toBe(true);
    const started = await server.call('/api/auth/passkeys/login/options', browser({ ip, body: {} }));
    expect(started.status).toBe(200);
    const { challenge_id, options } = started.json as { challenge_id: string; options: { challenge: string; rpId: string; userVerification: string } };
    expect(options.userVerification).toBe('required');
    const signedIn = await server.call('/api/auth/passkeys/login', browser({ ip, body: { challenge_id, response: authenticator.get(options, origin()) } }));
    expect(signedIn.status, signedIn.text).toBe(200);
    expect((signedIn.json as { user: { id: string } }).user.id).toBe(owner.id);
    expect(String(signedIn.headers['set-cookie'])).toContain('moonpie_session=');
    // Replaying the same answer fails (challenge used).
    expect((await server.call('/api/auth/passkeys/login', browser({ ip, body: { challenge_id, response: authenticator.get(options, origin()) } }))).status).toBe(400);

    server.app.ctx.config.patch({ settings: { auth: { passkey_passwordless_roles: ['operator'] } } });
    try {
      const next = (await server.call('/api/auth/passkeys/login/options', browser({ ip, body: {} }))).json as { challenge_id: string; options: { challenge: string; rpId: string } };
      expect((await server.call('/api/auth/passkeys/login', browser({ ip, body: { challenge_id: next.challenge_id, response: authenticator.get(next.options, origin()) } }))).status).toBe(401);
    } finally {
      server.app.ctx.config.patch({ settings: { auth: { passkey_passwordless_roles: ['owner'] } } });
    }
  });

  it('removes a passkey with the password, and the password alone works again', async () => {
    server.app.ctx.config.patch({ settings: { auth: { passkeys: 'second_factor' } } });
    const ip = freshIp();
    const pending = await server.call('/api/auth/login', browser({ ip, body: { username: owner.username, password: PASSWORD } }));
    const offer = (pending.json as { passkey: { challenge_id: string; options: { challenge: string; rpId: string } } }).passkey;
    const signed = await server.call('/api/auth/login', browser({ ip, body: { username: owner.username, password: PASSWORD, passkey: { challenge_id: offer.challenge_id, response: authenticator.get(offer.options, origin()) } } }));
    const session = { cookie: String(signed.headers['set-cookie']).split(';')[0]!, csrf: (signed.json as { csrf: string }).csrf };
    const id = ((await server.call('/api/auth/passkeys', browser({ ip, session }))).json as { passkeys: { id: string }[] }).passkeys[0]!.id;
    expect((await server.call(`/api/auth/passkeys/${id}`, browser({ ip, session, method: 'DELETE', body: { current_password: PASSWORD } }))).status).toBe(204);
    expect((await server.call('/api/auth/login', browser({ ip: freshIp(), body: { username: owner.username, password: PASSWORD } }))).status).toBe(200);
  });
});
