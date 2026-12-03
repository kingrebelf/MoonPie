import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { totp } from '../../src/util/totp.js';
import { login, sessionCookieOf, startTestServer, type TestServer } from '../helpers.js';

const PASSWORD = 'a-long-enough-password';

describe('first-run setup', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer({ setupComplete: false });
  });
  afterAll(() => server.close());
  const tokenFile = (): string => join(server.home, 'secrets', 'setup-token');

  const body = { username: 'owner', password: PASSWORD };
  const REJECTED = { error: { code: 'forbidden', message: 'setup needs the one-time setup token: send the contents of secrets/setup-token in the data directory as X-MoonPie-Setup-Token' } };

  it('writes the setup token 0600 at first start and never shows it in the public status', async () => {
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    const token = readFileSync(tokenFile(), 'utf8').trim();
    expect(token.length).toBeGreaterThan(20);
    const status = await server.call('/api/setup/status');
    expect(status.json).toEqual({ setup_complete: false, allowed: false, token_required: true });
    expect(status.text).not.toContain(token);
    // The right token says so (the wizard's check); a wrong one is a failed credential like any other.
    expect((await server.call('/api/setup/status', { headers: { 'x-moonpie-setup-token': token } })).json).toEqual({ setup_complete: false, allowed: true, token_required: true });
    expect((await server.call('/api/setup/status', { headers: { 'x-moonpie-setup-token': 'wrong' } })).json.allowed).toBe(false);
    expect(server.app.ctx.audit.list({ action: 'auth.setup_rejected' }).entries).toHaveLength(1);
  });

  it('refuses a loopback caller without the setup token', async () => {
    const local = await server.call('/api/setup/owner', { body });
    expect(local.status).toBe(403);
    expect(local.json).toEqual(REJECTED);
    expect((await server.call('/api/setup/complete', { method: 'POST' })).status).toBe(403);
    // The same from a client behind the tunnel (loopback peer, forwarded address).
    expect((await server.call('/api/setup/owner', { body, ip: '203.0.113.9' })).status).toBe(403);
    expect(server.app.ctx.users.count()).toBe(0);
  });

  it('refuses a loopback caller with a wrong setup token', async () => {
    const wrong = await server.call('/api/setup/owner', { body, headers: { 'x-moonpie-setup-token': 'wrong' } });
    expect(wrong.status).toBe(403);
    expect(wrong.json).toEqual(REJECTED);
    expect((await server.call('/api/setup/owner', { body, ip: '203.0.113.9', headers: { 'x-moonpie-setup-token': 'wrong' } })).status).toBe(403);
    expect(server.app.ctx.users.count()).toBe(0);
    // Every refusal is audited, without the token that was tried.
    const rejected = server.app.ctx.audit.list({ action: 'auth.setup_rejected' }).entries;
    expect(rejected).toHaveLength(6);
    expect(JSON.stringify(rejected)).not.toContain(readFileSync(tokenFile(), 'utf8').trim());
  });

  it('runs setup with the right token, from this machine or another', async () => {
    const token = readFileSync(tokenFile(), 'utf8').trim();
    const headers = { 'x-moonpie-setup-token': token };
    expect((await server.call('/api/setup/complete', { method: 'POST', ip: '203.0.113.9', headers })).status).toBe(409);
    expect((await server.call('/api/setup/owner', { body: { username: 'owner', password: 'short' }, headers })).status).toBe(400);
    const created = await server.call('/api/setup/owner', { body, headers });
    expect(created.status).toBe(200);
    expect(created.json.user).toMatchObject({ username: 'owner', role: 'owner' });
    // The owner is signed in straight away.
    const session = { cookie: sessionCookieOf(created), csrf: created.json.csrf as string };
    expect((await server.call('/api/auth/me', { session })).json.user.username).toBe('owner');
    expect((await server.call('/api/setup/owner', { body: { username: 'second', password: PASSWORD }, ip: '203.0.113.9', headers })).status).toBe(409);
    // Being signed in as the owner does not replace the token either.
    expect((await server.call('/api/setup/complete', { method: 'POST', session })).status).toBe(403);
  });

  it('disappears once setup is complete, and the token file with it', async () => {
    const token = readFileSync(tokenFile(), 'utf8').trim();
    const headers = { 'x-moonpie-setup-token': token };
    expect((await server.call('/api/setup/complete', { method: 'POST', headers })).json).toEqual({ setup_complete: true, allowed: false, token_required: false });
    expect(existsSync(tokenFile())).toBe(false);
    expect((await server.call('/api/setup/owner', { body: { username: 'x', password: PASSWORD }, headers })).status).toBe(404);
    expect((await server.call('/api/setup/complete', { method: 'POST', headers })).status).toBe(404);
    expect((await server.call('/api/setup/status', { headers })).json).toEqual({ setup_complete: true, allowed: false, token_required: false });
    const actions = server.app.ctx.audit.list({ action: 'setup.' }).entries.map((entry) => entry.action);
    expect(actions).toEqual(['setup.complete', 'setup.owner_created']);
    expect(server.app.ctx.audit.list({ action: 'auth.setup_rejected' }).entries).toHaveLength(7);
  });

  it('counts refused setup attempts against the address', async () => {
    const fresh = await startTestServer({ setupComplete: false, config: { settings: { limits: { ip_auth_failures_per_min: 3 } } } });
    try {
      for (let i = 0; i < 3; i += 1) expect((await fresh.call('/api/setup/owner', { body, headers: { 'x-moonpie-setup-token': `guess-${i}` } })).status).toBe(403);
      const limited = await fresh.call('/api/setup/owner', { body, headers: { 'x-moonpie-setup-token': 'guess-4' } });
      expect(limited.status).toBe(429);
      expect(limited.json.error.code).toBe('rate_limited');
    } finally {
      await fresh.close();
    }
  });
});

describe('owner sessions', () => {
  let server: TestServer;
  beforeAll(async () => {
    server = await startTestServer({ config: { settings: { auth: { lockout_threshold: 3, lockout_s: 60 } } } });
    await server.app.ctx.users.create('owner', PASSWORD, 'owner');
    await server.app.ctx.users.create('operator', PASSWORD, 'operator');
    await server.app.ctx.users.create('viewer', PASSWORD, 'viewer');
  });
  afterAll(() => server.close());

  it('logs in with an HttpOnly SameSite=Strict cookie and a CSRF token', async () => {
    const response = await server.call('/api/auth/login', { body: { username: 'owner', password: PASSWORD }, ip: '192.0.2.1' });
    expect(response.status).toBe(200);
    const cookie = response.headers['set-cookie']![0]!;
    expect(cookie).toMatch(/^moonpie_session=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+; Secure$/); // via the tunnel = HTTPS
    expect(response.json.csrf).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(response.json.user).toEqual(expect.objectContaining({ username: 'owner', role: 'owner', totp_enabled: false }));
    // Nothing of the password: neither the password nor its hash (`must_change_password` is a flag, not a secret).
    expect(response.text).not.toContain(PASSWORD);
    expect(response.text).not.toContain('password_hash');
    expect(response.text).not.toContain('scrypt');
    // Over plain local HTTP the cookie is not marked Secure, or the browser would drop it.
    const local = await server.call('/api/auth/login', { body: { username: 'owner', password: PASSWORD } });
    expect(local.headers['set-cookie']![0]).not.toContain('Secure');
    // The database holds a hash of the session id, not the id.
    const id = sessionCookieOf(response).split('=')[1]!;
    expect(JSON.stringify(server.app.ctx.db.all('SELECT * FROM sessions'))).not.toContain(id);
  });

  it('rejects wrong credentials with one message and audits them', async () => {
    const wrong = await server.call('/api/auth/login', { body: { username: 'owner', password: 'wrong-password' }, ip: '192.0.2.2' });
    const unknown = await server.call('/api/auth/login', { body: { username: 'nobody', password: 'wrong-password' }, ip: '192.0.2.2' });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.json).toEqual(unknown.json);
    const failures = server.app.ctx.audit.list({ action: 'auth.login_failed' }).entries.filter((entry) => entry.ip === '192.0.2.2');
    // The typed name is never stored: the account's id when it exists, else a keyed hash of the name.
    const owner = server.app.ctx.users.getByUsername('owner')!;
    expect(failures.map((entry) => entry.target).sort()).toEqual([expect.stringMatching(/^name:[0-9a-f]{16}$/), owner.id].sort());
    expect(JSON.stringify(failures)).not.toContain('nobody');
    expect(JSON.stringify(failures)).not.toContain('wrong-password');
    server.app.ctx.loginThrottle.succeed('owner');
  });

  it('requires X-MoonPie-CSRF on state-changing requests made with the cookie', async () => {
    const session = await login(server, 'owner', PASSWORD, { ip: '192.0.2.3' });
    expect((await server.call('/api/keys', { session: { cookie: session.cookie } })).status).toBe(200); // reads need no token
    const body = { name: 'from ui', scopes: ['llm'] };
    const missing = await server.call('/api/keys', { body, session: { cookie: session.cookie } });
    expect(missing.status).toBe(403);
    expect(missing.json).toEqual({ error: { code: 'csrf_failed', message: 'missing or wrong X-MoonPie-CSRF header' } });
    expect((await server.call('/api/keys', { body, session: { cookie: session.cookie, csrf: 'wrong' } })).status).toBe(403);
    const created = await server.call('/api/keys', { body, session });
    expect(created.status).toBe(201);
    expect(created.json.api_key.created_by).toMatch(/^user:usr_/);
    expect(server.app.ctx.audit.list({ action: 'auth.csrf_failed' }).entries).toHaveLength(2);
    // Sessions can use the LLM too (the web UI's chat), still with the CSRF header.
    expect((await server.call('/v1/chat/completions', { body: { messages: [{ role: 'user', content: 'x' }] }, session: { cookie: session.cookie } })).status).toBe(403);
    expect((await server.call('/v1/chat/completions', { body: { messages: [{ role: 'user', content: 'x' }] }, session })).status).toBe(200);
  });

  it('ignores session cookies on the public-api listener', async () => {
    const session = await login(server, 'owner', PASSWORD, { ip: '192.0.2.4' });
    expect((await server.call('/v1/models', { session })).status).toBe(200);
    expect((await server.call('/v1/models', { session, port: server.publicPort })).status).toBe(401);
  });

  it('serves every /v1 route at /api/v1 on the full listener only, for the web UI behind a tunnel', async () => {
    const session = await login(server, 'owner', PASSWORD, { ip: '192.0.2.6' });
    expect((await server.call('/api/v1/models', { session })).status).toBe(200);
    // The alias keeps the route's auth: no credential, no answer; and the CSRF header for writes.
    expect((await server.call('/api/v1/models')).status).toBe(401);
    expect((await server.call('/api/v1/chat/completions', { body: { messages: [{ role: 'user', content: 'x' }] }, session: { cookie: session.cookie } })).status).toBe(403);
    expect((await server.call('/api/v1/chat/completions', { body: { messages: [{ role: 'user', content: 'x' }] }, session })).status).toBe(200);
    // The alias speaks the route's dialect: an Anthropic route answers errors in the Anthropic shape.
    const anthropic = await server.call('/api/v1/messages', { body: { model: 'x', max_tokens: 1, messages: [] } });
    expect(anthropic.status).toBe(401);
    expect(anthropic.json).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
    // Not on the public-api listener.
    expect((await server.call('/api/v1/models', { session, port: server.publicPort })).status).toBe(404);
  });

  it('locks the account after repeated failures, even for the right password', async () => {
    for (let i = 0; i < 3; i += 1) {
      expect((await server.call('/api/auth/login', { body: { username: 'viewer', password: 'bad-password-here' }, ip: '192.0.2.5' })).status).toBe(401);
    }
    const locked = await server.call('/api/auth/login', { body: { username: 'viewer', password: PASSWORD }, ip: '192.0.2.6' });
    expect(locked.status).toBe(429);
    expect(locked.json.error.code).toBe('locked_out');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(50);
    expect(server.app.ctx.audit.list({ action: 'auth.lockout' }).entries[0]).toMatchObject({ target: server.app.ctx.users.getByUsername('viewer')!.id, ip: '192.0.2.5', ok: false });
    // Other accounts are not affected.
    expect((await server.call('/api/auth/login', { body: { username: 'operator', password: PASSWORD }, ip: '192.0.2.6' })).status).toBe(200);
    server.app.ctx.loginThrottle.succeed('viewer');
  });

  it('throttles sign-in attempts per address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await server.call('/api/auth/login', { body: { username: `user${i}`, password: 'nope-nope-nope' }, ip: '192.0.2.7' })).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('supports TOTP: setup, enable, required at login, no replay', async () => {
    await server.app.ctx.users.create('totp-user', PASSWORD, 'operator');
    const session = await login(server, 'totp-user', PASSWORD, { ip: '192.0.2.8' });
    const setup = await server.call('/api/auth/totp/setup', { body: { current_password: PASSWORD }, session });
    expect(setup.json.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.json.otpauth_url).toContain('otpauth://totp/Moon-Pie%3Atotp-user');
    // The secret is sealed at rest.
    expect(JSON.stringify(server.app.ctx.db.all('SELECT totp_secret FROM users'))).not.toContain(setup.json.secret);
    expect((await server.call('/api/auth/totp/enable', { body: { code: '000000' }, session })).status).toBe(400);
    // Not enabled yet: login still works without a code.
    await login(server, 'totp-user', PASSWORD, { ip: '192.0.2.8' });

    const past = Date.now() - 30_000;
    const enabled = await server.call('/api/auth/totp/enable', { body: { code: totp(setup.json.secret, past) }, session });
    expect(enabled.status).toBe(200); // with the ten backup codes
    const setupBackups = enabled.json.backup_codes as string[];
    const noCode = await server.call('/api/auth/login', { body: { username: 'totp-user', password: PASSWORD }, ip: '192.0.2.8' });
    expect(noCode.status).toBe(401);
    expect(noCode.json.error.message).toMatch(/authenticator/);
    expect((await server.call('/api/auth/login', { body: { username: 'totp-user', password: PASSWORD, totp: '123456' }, ip: '192.0.2.8' })).status).toBe(401);
    // The code used to enable cannot be used again to sign in.
    expect((await server.call('/api/auth/login', { body: { username: 'totp-user', password: PASSWORD, totp: totp(setup.json.secret, past) }, ip: '192.0.2.8' })).status).toBe(401);
    server.app.ctx.loginThrottle.succeed('totp-user');
    const code = totp(setup.json.secret);
    const ok = await server.call('/api/auth/login', { body: { username: 'totp-user', password: PASSWORD, totp: code }, ip: '192.0.2.8' });
    expect(ok.status).toBe(200);
    expect(ok.json.user.totp_enabled).toBe(true);
    const replay = await server.call('/api/auth/login', { body: { username: 'totp-user', password: PASSWORD, totp: code }, ip: '192.0.2.8' });
    expect(replay.status).toBe(401);

    const fresh = { cookie: sessionCookieOf(ok), csrf: ok.json.csrf as string };
    expect((await server.call('/api/auth/totp/disable', { body: { password: 'wrong-password' }, session: fresh })).status).toBe(403);
    // Turning it off takes the password and a current code (or a backup code).
    expect((await server.call('/api/auth/totp/disable', { body: { password: PASSWORD }, session: fresh })).status).not.toBe(204);
    const backup = (setupBackups as string[])[0]!;
    expect((await server.call('/api/auth/totp/disable', { body: { password: PASSWORD, backup_code: backup }, session: fresh })).status).toBe(204);
    await login(server, 'totp-user', PASSWORD, { ip: '192.0.2.8' });
  });

  it('changes the password and ends the other sessions', async () => {
    await server.app.ctx.users.create('changer', PASSWORD, 'viewer');
    const first = await login(server, 'changer', PASSWORD, { ip: '192.0.2.9' });
    const second = await login(server, 'changer', PASSWORD, { ip: '192.0.2.9' });
    const bad = await server.call('/api/auth/password', { body: { current_password: 'not-my-password', new_password: 'another-long-password' }, session: first });
    expect(bad.status).toBe(403);
    expect((await server.call('/api/auth/password', { body: { current_password: PASSWORD, new_password: 'short' }, session: first })).status).toBe(400);
    expect((await server.call('/api/auth/password', { body: { current_password: PASSWORD, new_password: 'another-long-password' }, session: first })).status).toBe(204);
    expect((await server.call('/api/auth/me', { session: first })).status).toBe(200);
    expect((await server.call('/api/auth/me', { session: second })).status).toBe(401);
    expect((await server.call('/api/auth/login', { body: { username: 'changer', password: PASSWORD }, ip: '192.0.2.9' })).status).toBe(401);
    await login(server, 'changer', 'another-long-password', { ip: '192.0.2.9' });
  });

  it('enforces roles: operators manage their own keys, viewers only watch', async () => {
    const owner = await login(server, 'owner', PASSWORD, { ip: '192.0.2.10' });
    const operator = await login(server, 'operator', PASSWORD, { ip: '192.0.2.10' });
    const viewer = await login(server, 'viewer', PASSWORD, { ip: '192.0.2.10' });
    const ownerKey = (await server.call('/api/keys', { body: { name: 'owner key', scopes: ['llm'] }, session: owner })).json.api_key;
    const operatorKey = await server.call('/api/keys', { body: { name: 'operator key', scopes: ['llm', 'images'] }, session: operator });
    expect(operatorKey.status).toBe(201);
    // Operators cannot mint admin keys, see other people's keys, or touch settings.
    const escalation = await server.call('/api/keys', { body: { name: 'sneaky', scopes: ['admin'] }, session: operator });
    expect(escalation.status).toBe(403);
    expect(escalation.json.error.message).toBe('you cannot grant the admin scope');
    expect((await server.call(`/api/keys/${operatorKey.json.api_key.id}`, { method: 'PATCH', body: { scopes: ['admin'] }, session: operator })).status).toBe(403);
    const listed = (await server.call('/api/keys', { session: operator })).json.keys as { name: string }[];
    expect(listed.map((key) => key.name)).toEqual(['operator key']);
    expect((await server.call(`/api/keys/${ownerKey.id}`, { session: operator })).status).toBe(404);
    expect((await server.call(`/api/keys/${ownerKey.id}`, { method: 'DELETE', session: operator })).status).toBe(404);
    expect((await server.call('/api/settings', { session: operator })).status).toBe(403);
    expect((await server.call('/api/auth/users', { session: operator })).status).toBe(403);
    expect((await server.call('/api/llm', { session: operator })).status).toBe(200);
    // Viewers: monitor only.
    expect((await server.call('/api/llm', { session: viewer })).status).toBe(200);
    expect((await server.call('/api/keys', { session: viewer })).status).toBe(403);
    expect((await server.call('/v1/chat/completions', { body: { messages: [] }, session: viewer })).status).toBe(403);
    // Owners see everything and manage users.
    expect(((await server.call('/api/keys', { session: owner })).json.keys as unknown[]).length).toBeGreaterThanOrEqual(2);
    const made = await server.call('/api/auth/users', { body: { username: 'temp', password: PASSWORD, role: 'viewer' }, session: owner });
    expect(made.status).toBe(200);
    expect((await server.call('/api/auth/users', { body: { username: 'temp', password: PASSWORD, role: 'viewer' }, session: owner })).status).toBe(409);
    expect((await server.call(`/api/auth/users/${made.json.id}`, { method: 'DELETE', session: owner })).status).toBe(204);
    // An API key is not a user: session-only routes refuse it.
    const adminKey = server.createKey({ name: 'admin', scopes: ['admin'] });
    expect((await server.call('/api/auth/me', { key: adminKey.key })).status).toBe(403);
  });

  it('logs out and expires sessions', async () => {
    const session = await login(server, 'operator', PASSWORD, { ip: '192.0.2.11' });
    expect((await server.call('/api/auth/logout', { method: 'POST', session })).status).toBe(204);
    expect((await server.call('/api/auth/me', { session })).status).toBe(401);
    const stale = await login(server, 'operator', PASSWORD, { ip: '192.0.2.11' });
    server.app.ctx.db.run('UPDATE sessions SET expires_at = 1');
    expect((await server.call('/api/auth/me', { session: stale })).status).toBe(401);
    expect((await server.call('/api/auth/me', { session: { cookie: 'moonpie_session=forged' } })).status).toBe(401);
  });
});
