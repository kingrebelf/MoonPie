import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, openCore } from '../../src/app.js';
import { ensureLayout, pathsFor } from '../../src/config/paths.js';
import { Secrets } from '../../src/config/secrets.js';
import { Database } from '../../src/db/database.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { randomCode } from '../../src/auth/email-codes.js';
import { knownAddressesIn, LoginThrottle } from '../../src/auth/throttle.js';
import { authSection } from '../../src/monitor/collectors/internals.js';
import { DEFAULT_RULES } from '../../src/monitor/alerts.js';
import { hashPassword } from '../../src/util/crypto.js';
import { totp } from '../../src/util/totp.js';
import { codeOf, decodeMessage, startFakeSmtp, tokenOf, type FakeSmtp, type FakeSmtpMessage } from '../fake-smtp.mjs';
import { freePort, login, rawRequest, startTestServer, tempHome, type CallOptions, type TestServer } from '../helpers.js';

const PASSWORD = 'a-long-enough-password';
const NEW_PASSWORD = 'my-own-chosen-password';
const SMTP_AUTH = { username: 'moonpie@mail.example', password: 'smtp-app-password' };

type Session = { cookie: string; csrf: string };

let smtp: FakeSmtp;
let server: TestServer;
let ipCounter = 0;
/** A client address of its own, so one test's rate limits do not reach the next. */
const freshIp = (): string => {
  ipCounter += 1;
  return `198.51.${100 + Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
};

beforeAll(async () => {
  smtp = await startFakeSmtp({ port: await freePort(), tls: 'starttls', auth: SMTP_AUTH });
  server = await startTestServer({
    config: {
      settings: {
        mail: { enabled: true, host: '127.0.0.1', port: smtp.port, secure: 'starttls', username: SMTP_AUTH.username, from: 'Moon-Pie <moonpie@mail.example>', timeout_s: 5 },
      },
    },
    app: { smtpOverrides: { ca: smtp.cert ?? undefined } },
  });
  server.app.ctx.mailer.setPassword(SMTP_AUTH.password);
});
afterAll(async () => {
  await server.close();
  await smtp.close();
});

const ctx = () => server.app.ctx;
let userCounter = 0;
async function makeUser(options: { role?: 'owner' | 'operator' | 'viewer'; mustChange?: boolean; email?: string } = {}) {
  userCounter += 1;
  const username = `user${userCounter}`;
  const user = await ctx().users.create(username, PASSWORD, options.role ?? 'owner', { mustChangePassword: options.mustChange });
  if (options.email) {
    ctx().users.setVerifiedEmail(user.id, options.email);
    // Set long enough ago that the hold after a change (72 h) is over.
    ctx().db.run('UPDATE users SET email_verified_at = ? WHERE id = ?', Date.now() / 1000 - 4 * 86_400, user.id);
  }
  return { ...user, username };
}
const call = (path: string, options: CallOptions = {}) => server.call(path, path === '/api/auth/login' && !options.ip ? { ...options, ip: freshIp() } : options);
/** Sign in from an address of its own (sign-in attempts are limited per address). */
const signIn = (username: string, password: string, extra: { totp?: string } = {}) => login(server, username, password, { ip: freshIp(), ...extra });
const as = (session: Session, ip?: string): CallOptions => ({ session, ip });
const messagesTo = (address: string): FakeSmtpMessage[] => smtp.messages.filter((message) => message.to.includes(address));
const auditText = (): string => JSON.stringify(ctx().audit.list({ limit: 1000 }).entries);
/** A well-formed email code that is not `code` (as typed: `XXXX-XXXX`). */
const otherCode = (code: string): string => (code === 'ABCD-EFGH' ? 'ABCD-EFGJ' : 'ABCD-EFGH');

describe('forced password change', () => {
  it('a session with a handed-out password may only read me, sign out, change the password and manage the email', async () => {
    const user = await makeUser({ mustChange: true });
    const session = await signIn(user.username, PASSWORD);
    const me = await call('/api/auth/me', as(session));
    expect(me.status).toBe(200);
    expect(me.json.user.must_change_password).toBe(true);
    expect(me.json.account).toMatchObject({ must_change_password: true, mail_configured: true });
    for (const [path, method] of [['/api/keys', 'GET'], ['/api/auth/whoami', 'GET'], ['/api/auth/preferences', 'GET'], ['/api/settings', 'GET'], ['/api/auth/totp/setup', 'POST'], ['/v1/models', 'GET']] as const) {
      const denied = await call(path, { ...as(session), method, body: method === 'POST' ? {} : undefined });
      expect(denied.status, path).toBe(403);
      expect(denied.json.error.code, path).toBe('password_change_required');
    }
    // The email routes stay open (the first-sign-in flow adds the address before or after the change).
    expect((await call('/api/auth/email/verify', { ...as(session), body: { code: '000000' } })).status).toBe(400);
    // API keys are not affected by a user's flag.
    const key = server.createKey({ name: 'admin', scopes: ['admin'] });
    expect((await call('/api/keys', { key: key.key })).status).toBe(200);
    // Not an attack: nothing about it in the audit log as a failure.
    expect(ctx().audit.list({ action: 'auth.scope_denied' }).entries.filter((entry) => entry.actor === `user:${user.id}`)).toEqual([]);
    expect((await call('/api/auth/logout', { ...as(session), method: 'POST' })).status).toBe(204);
  });

  it('the change refuses the same password, needs the current one, clears the flag and ends the other sessions', async () => {
    const user = await makeUser({ mustChange: true });
    const first = await signIn(user.username, PASSWORD);
    const second = await signIn(user.username, PASSWORD);
    expect((await call('/api/auth/password', { ...as(first), body: { current_password: PASSWORD, new_password: PASSWORD } })).status).toBe(400);
    expect((await call('/api/auth/password', { ...as(first), body: { current_password: 'wrong-password-x', new_password: NEW_PASSWORD } })).status).toBe(403);
    expect((await call('/api/auth/password', { ...as(first), body: { current_password: PASSWORD, new_password: NEW_PASSWORD } })).status).toBe(204);
    const me = await call('/api/auth/me', as(first));
    expect(me.json.user.must_change_password).toBe(false);
    expect(me.json.account.must_change_password).toBe(false);
    expect((await call('/api/keys', as(first))).status).toBe(200);
    expect((await call('/api/auth/me', as(second))).status).toBe(401);
    expect(ctx().audit.list({ action: 'auth.password_change' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ forced: true });
    await expect(signIn(user.username, PASSWORD)).rejects.toThrow(/401/);
    await signIn(user.username, NEW_PASSWORD);
  });

  it('admins create users who must change their password (unless told not to) and can reset a password', async () => {
    const owner = await makeUser();
    const session = await signIn(owner.username, PASSWORD);
    const made = await call('/api/auth/users', { ...as(session), body: { username: 'handed', password: PASSWORD, role: 'operator' } });
    expect(made.status).toBe(200);
    expect(made.json.must_change_password).toBe(true);
    const chosen = await call('/api/auth/users', { ...as(session), body: { username: 'chosen', password: PASSWORD, role: 'viewer', must_change_password: false } });
    expect(chosen.json.must_change_password).toBe(false);

    const viewer = await signIn('chosen', PASSWORD);
    expect((await call(`/api/auth/users/${made.json.id}/password`, { ...as(viewer), body: { new_password: NEW_PASSWORD } })).status).toBe(403);
    const reset = await call(`/api/auth/users/${chosen.json.id}/password`, { ...as(session), body: { new_password: NEW_PASSWORD } });
    expect(reset.status).toBe(204);
    expect((await call('/api/auth/me', as(viewer))).status).toBe(401);
    expect(ctx().users.get(chosen.json.id)?.must_change_password).toBe(true);
    expect((await call('/api/auth/users/usr_nobody/password', { ...as(session), body: { new_password: NEW_PASSWORD } })).status).toBe(404);
    const entry = ctx().audit.list({ action: 'user.password_reset' }).entries[0];
    expect(entry).toMatchObject({ target: chosen.json.id, detail: { must_change: true } });
    expect(JSON.stringify(entry)).not.toContain(NEW_PASSWORD);
  });
});

describe('the recovery email', () => {
  it('sends an 8-character code and a link; only a keyed hash is stored; the code works once', async () => {
    const user = await makeUser();
    const session = await signIn(user.username, PASSWORD);
    const ip = freshIp();
    const address = `${user.username}@inbox.example`;
    const sent = await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: address }, headers: { host: 'ai.example.com' } });
    expect(sent.status).toBe(200);
    expect(sent.json).toMatchObject({ sent_to: address, resend_after_s: 60 });
    expect(sent.json.expires_at - Date.now() / 1000).toBeGreaterThan(14 * 60);
    const message = await smtp.waitForMessage((m) => m.to.includes(address));
    expect(message).toMatchObject({ tls: true, auth: SMTP_AUTH.username, from: 'moonpie@mail.example' });
    const code = codeOf(message) as string;
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const decoded = decodeMessage(message.data);
    expect(decoded.subject).toContain(code);
    expect(decoded.text).toMatch(/Not you\?/);
    expect(decoded.html).toContain(code);
    expect(decoded.text).toMatch(/https?:\/\/ai\.example\.com\/verify-email\?token=/);
    const rows = ctx().db.all<{ code_hash: string; token_hash: string; email: string }>('SELECT code_hash, token_hash, email FROM auth_codes WHERE user_id = ?', user.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.code_hash).not.toContain(code);
    expect(rows[0]!.token_hash).not.toContain(tokenOf(message));
    // Not verified yet: the address is not the account's until the code comes back.
    expect(ctx().users.get(user.id)?.email).toBeNull();

    expect((await call('/api/auth/email/verify', { ...as(session, ip), body: { code: otherCode(code) } })).status).toBe(400);
    const verified = await call('/api/auth/email/verify', { ...as(session, ip), body: { code } });
    expect(verified.status).toBe(200);
    expect(verified.json.user.email).toBe(address);
    expect(verified.json.user.email_verified_at).toBeGreaterThan(0);
    expect(verified.json.account.email_step).toBe('none');
    const again = await call('/api/auth/email/verify', { ...as(session, ip), body: { code } });
    expect(again.status).toBe(400);
    expect(again.json.error.message).toMatch(/no longer valid/);
    // Neither the address nor the code is in the audit log.
    expect(auditText()).not.toContain(address);
    expect(auditText()).not.toContain(code);
  });

  it('verifies by link token, only for the account it was sent for', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const session = await signIn(owner.username, PASSWORD);
    const otherSession = await signIn(other.username, PASSWORD);
    const address = `${owner.username}@inbox.example`;
    await call('/api/auth/email', { ...as(session, freshIp()), body: { current_password: PASSWORD, email: address } });
    const token = tokenOf(await smtp.waitForMessage((m) => m.to.includes(address))) as string;
    expect(token.length).toBeGreaterThan(30);
    expect((await call('/api/auth/email/verify', { ...as(otherSession, freshIp()), body: { token } })).status).toBe(400);
    expect(ctx().users.get(other.id)?.email).toBeNull();
    const ok = await call('/api/auth/email/verify', { ...as(session, freshIp()), body: { token } });
    expect(ok.status).toBe(200);
    expect(ok.json.user.email).toBe(address);
  });

  it('a code expires after 15 minutes, and dies after five wrong guesses', async () => {
    const user = await makeUser();
    const session = await signIn(user.username, PASSWORD);
    const ip = freshIp();
    await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: `${user.username}@inbox.example` } });
    const code = codeOf(await smtp.waitForMessage((m) => m.to.includes(`${user.username}@inbox.example`))) as string;
    ctx().db.run('UPDATE auth_codes SET expires_at = ? WHERE user_id = ?', Date.now() / 1000 - 1, user.id);
    const expired = await call('/api/auth/email/verify', { ...as(session, ip), body: { code } });
    expect(expired.status).toBe(400);
    expect(expired.json.error.message).toMatch(/expired/);

    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 120 WHERE user_id = ?', user.id);
    await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: `${user.username}@inbox.example` } });
    await waitForCount(`${user.username}@inbox.example`, 2);
    const fresh = codeOf(messagesTo(`${user.username}@inbox.example`)[1]!) as string;
    const wrong = otherCode(fresh);
    for (let i = 0; i < 4; i += 1) expect((await call('/api/auth/email/verify', { ...as(session, ip), body: { code: wrong } })).json.error.message).toMatch(/not right/);
    expect((await call('/api/auth/email/verify', { ...as(session, ip), body: { code: wrong } })).json.error.message).toMatch(/too many wrong tries/);
    expect((await call('/api/auth/email/verify', { ...as(session, freshIp()), body: { code: fresh } })).status).toBe(400);
  });

  it('a resend waits for the cooldown; a user gets five codes an hour; an address ten', async () => {
    const user = await makeUser();
    const session = await signIn(user.username, PASSWORD);
    const ip = freshIp();
    const address = `${user.username}@inbox.example`;
    expect((await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: address } })).status).toBe(200);
    const soon = await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: address } });
    expect(soon.status).toBe(429);
    expect(Number(soon.headers['retry-after'])).toBeGreaterThan(0);
    for (let i = 0; i < 4; i += 1) {
      ctx().db.run('UPDATE auth_codes SET created_at = created_at - 61 WHERE user_id = ?', user.id);
      expect((await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: address } })).status).toBe(200);
    }
    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 61 WHERE user_id = ?', user.id);
    const sixth = await call('/api/auth/email', { ...as(session, ip), body: { current_password: PASSWORD, email: address } });
    expect(sixth.status).toBe(429);
    expect(sixth.json.error.message).toMatch(/last hour/);

    // Per address: ten sends an hour, whoever asks.
    const shared = freshIp();
    const other = await makeUser();
    const otherSession = await signIn(other.username, PASSWORD);
    for (let i = 0; i < 10; i += 1) {
      ctx().db.run('UPDATE auth_codes SET created_at = created_at - 7200 WHERE user_id = ?', other.id);
      expect((await call('/api/auth/email', { ...as(otherSession, shared), body: { current_password: PASSWORD, email: `${other.username}@inbox.example` } })).status, `send ${i + 1}`).toBe(200);
    }
    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 7200 WHERE user_id = ?', other.id);
    const limited = await call('/api/auth/email', { ...as(otherSession, shared), body: { current_password: PASSWORD, email: `${other.username}@inbox.example` } });
    expect(limited.status).toBe(429);
    expect(limited.json.error.message).toMatch(/this address/);
  });

  it('removing the address needs the current password', async () => {
    const user = await makeUser({ email: 'remove-me@inbox.example' });
    const session = await signIn(user.username, PASSWORD);
    expect((await call('/api/auth/email', { ...as(session), method: 'DELETE', body: { password: 'wrong-password-x' } })).status).toBe(403);
    expect((await call('/api/auth/email', { ...as(session), method: 'DELETE', body: { password: PASSWORD } })).status).toBe(204);
    expect(ctx().users.get(user.id)?.email).toBeNull();
  });

  it('an owner without a verified address has the step due; with mail set up it cannot be skipped unless sending fails', async () => {
    const owner = await makeUser({ role: 'owner' });
    const operator = await makeUser({ role: 'operator' });
    const session = await signIn(owner.username, PASSWORD);
    expect((await call('/api/auth/me', as(session))).json.account.email_step).toBe('due');
    expect((await call('/api/auth/me', as(await signIn(operator.username, PASSWORD)))).json.account.email_step).toBe('none');
    const refused = await call('/api/auth/email/skip', { ...as(session), method: 'POST' });
    expect(refused.status).toBe(409);
    // A delivery failure (the mail server refuses the address) lets the owner postpone it.
    const failing = await startFakeSmtp({ port: await freePort(), tls: 'none', auth: null, rejectRecipient: () => true });
    const mail = ctx().config.value.settings.mail;
    try {
      ctx().config.patch({ settings: { mail: { ...mail, port: failing.port, secure: 'none', username: '' } } });
      const failed = await call('/api/auth/email', { ...as(session, freshIp()), body: { current_password: PASSWORD, email: 'bounce@inbox.example' } });
      expect(failed.status).toBe(502);
      expect(failed.json.error.code).toBe('upstream_error');
      expect(failed.json.error.message).toMatch(/refused the recipient/);
      const skipped = await call('/api/auth/email/skip', { ...as(session), method: 'POST' });
      expect(skipped.status).toBe(200);
      expect(skipped.json.account.email_step).toBe('none');
    } finally {
      ctx().config.patch({ settings: { mail } });
      await failing.close();
    }
    // The mail setup changed back, so the step is due again.
    expect((await call('/api/auth/me', as(session))).json.account.email_step).toBe('due');
  });
});

describe('two-factor backup codes', () => {
  it('ten codes at enrolment, each works once at sign-in, regenerating needs the password and voids the old ones', async () => {
    const user = await makeUser({ role: 'operator' });
    const session = await signIn(user.username, PASSWORD);
    const setup = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
    const enabled = await call('/api/auth/totp/enable', { ...as(session), body: { code: totp(setup.json.secret) } });
    expect(enabled.status).toBe(200);
    const codes = enabled.json.backup_codes as string[];
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{2}$/);
    expect((await call('/api/auth/me', as(session))).json.user.backup_codes_left).toBe(10);
    const stored = ctx().db.all<{ code_hash: string }>('SELECT code_hash FROM totp_backup_codes WHERE user_id = ?', user.id);
    expect(JSON.stringify(stored)).not.toContain(codes[0]!.replace(/-/g, ''));

    const byBackup = await call('/api/auth/login', { body: { username: user.username, password: PASSWORD, backup_code: codes[0]!.toUpperCase().replace(/-/g, ' ') } });
    expect(byBackup.status).toBe(200);
    expect(byBackup.json.user.backup_codes_left).toBe(9);
    expect((await call('/api/auth/login', { body: { username: user.username, password: PASSWORD, backup_code: codes[0] } })).status).toBe(401);
    expect(ctx().audit.list({ action: 'auth.backup_code_used' }).entries[0]).toMatchObject({ target: user.id, detail: { left: 9 } });

    expect((await call('/api/auth/totp/backup-codes', { ...as(session), body: { password: 'wrong-password-x' } })).status).toBe(403);
    const fresh = await call('/api/auth/totp/backup-codes', { ...as(session), body: { password: PASSWORD } });
    expect(fresh.status).toBe(200);
    expect(fresh.json.backup_codes).toHaveLength(10);
    expect((await call('/api/auth/login', { body: { username: user.username, password: PASSWORD, backup_code: codes[1] } })).status).toBe(401);
    expect((await call('/api/auth/login', { body: { username: user.username, password: PASSWORD, backup_code: fresh.json.backup_codes[0] } })).status).toBe(200);

    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: PASSWORD } })).status).toBe(401);
    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: PASSWORD, backup_code: fresh.json.backup_codes[1] } })).status).toBe(204);
    expect(ctx().db.get<{ n: number }>('SELECT COUNT(*) AS n FROM totp_backup_codes WHERE user_id = ?', user.id)?.n).toBe(0);
    expect((await call('/api/auth/totp/backup-codes', { ...as(session), body: { password: PASSWORD } })).status).toBe(409);
  });
});

async function waitForCount(address: string, count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (messagesTo(address).length < count) {
    if (Date.now() > deadline) throw new Error(`${address} got ${messagesTo(address).length} of ${count} messages`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('account recovery by email', () => {
  const recover = (body: unknown, ip = freshIp()) => call('/api/auth/recover', { body, ip });
  const complete = (body: unknown, ip = freshIp()) => call('/api/auth/recover/complete', { body, ip });

  it('always answers 202 with the same body, whether the account exists, has an address or not', async () => {
    const withEmail = await makeUser({ email: 'has-address@inbox.example' });
    const without = await makeUser();
    const answers = [
      await recover({ login: withEmail.username }),
      await recover({ login: without.username }),
      await recover({ login: 'nobody-at-all' }),
      await recover({ login: 'unknown@inbox.example' }),
      await recover({ username: 'nobody-else' }),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(202);
      expect(answer.text).toBe(answers[0]!.text);
    }
    await waitForCount('has-address@inbox.example', 1);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(smtp.messages.filter((m) => m.to.includes('unknown@inbox.example'))).toHaveLength(0);
    expect(messagesTo('has-address@inbox.example')).toHaveLength(1);
    // The recovery mail carries no link without settings.mail.base_url (a Host header could name any site).
    expect(tokenOf(messagesTo('has-address@inbox.example')[0]!)).toBeNull();
    expect(auditText()).not.toContain('unknown@inbox.example');
    expect((await call('/api/auth/recover', { body: {} })).status).toBe(400);
  });

  it('code plus new password resets an account without two-factor, ends its sessions, works once and says so by email', async () => {
    const user = await makeUser({ email: 'reset-me@inbox.example', mustChange: true });
    const session = await signIn(user.username, PASSWORD);
    expect((await recover({ login: 'RESET-ME@inbox.example' })).status).toBe(202);
    await waitForCount('reset-me@inbox.example', 1);
    const code = codeOf(messagesTo('reset-me@inbox.example')[0]!) as string;
    expect(decodeMessage(messagesTo('reset-me@inbox.example')[0]!.data).subject).toMatch(/recovery code/);
    const wrong = await complete({ login: user.username, code: otherCode(code), new_password: NEW_PASSWORD });
    expect(wrong.status).toBe(400);
    const unknown = await complete({ login: 'nobody-at-all', code, new_password: NEW_PASSWORD });
    expect(unknown.json).toEqual(wrong.json);
    const done = await complete({ login: 'reset-me@inbox.example', code, new_password: NEW_PASSWORD });
    expect(done.status).toBe(204);
    expect((await call('/api/auth/me', as(session))).status).toBe(401);
    await expect(signIn(user.username, PASSWORD)).rejects.toThrow(/401/);
    const fresh = await signIn(user.username, NEW_PASSWORD);
    // A password chosen by the user themselves: no forced change after it.
    expect((await call('/api/auth/me', as(fresh))).json.user.must_change_password).toBe(false);
    expect((await complete({ login: user.username, code, new_password: 'another-password-1' })).status).toBe(400);
    await waitForCount('reset-me@inbox.example', 2);
    expect(decodeMessage(messagesTo('reset-me@inbox.example')[1]!.data).subject).toMatch(/password was reset/);
    expect(ctx().audit.list({ action: 'auth.recover_complete' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ second_factor: 'not_needed' });
  });

  it('the link token works in place of login and code, with a link when base_url is set', async () => {
    const user = await makeUser({ email: 'link@inbox.example' });
    const mail = ctx().config.value.settings.mail;
    ctx().config.patch({ settings: { mail: { ...mail, base_url: 'https://ai.example.com/' } } });
    try {
      await recover({ email: 'link@inbox.example' });
      await waitForCount('link@inbox.example', 1);
      const message = messagesTo('link@inbox.example')[0]!;
      expect(decodeMessage(message.data).text).toContain('https://ai.example.com/recover?token=');
      const token = tokenOf(message) as string;
      expect((await complete({ token: `${token}x`, new_password: NEW_PASSWORD })).status).toBe(400);
      expect((await complete({ token, new_password: NEW_PASSWORD })).status).toBe(204);
      await signIn(user.username, NEW_PASSWORD);
    } finally {
      ctx().config.patch({ settings: { mail } });
    }
  });

  it('does not bypass two-factor: the email proof also needs a TOTP code or a backup code', async () => {
    const user = await makeUser({ email: 'twofactor@inbox.example' });
    const session = await signIn(user.username, PASSWORD);
    const setup = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
    const secret = setup.json.secret as string;
    const codes = (await call('/api/auth/totp/enable', { ...as(session), body: { code: totp(secret) } })).json.backup_codes as string[];
    await recover({ login: user.username });
    await waitForCount('twofactor@inbox.example', 1);
    const message = messagesTo('twofactor@inbox.example')[0]!;
    expect(decodeMessage(message.data).text).toMatch(/authenticator app or one of your backup codes/);
    const code = codeOf(message) as string;

    const missing = await complete({ login: user.username, code, new_password: NEW_PASSWORD });
    expect(missing.status).toBe(401);
    expect(missing.json.error.param).toBe('second_factor');
    expect(missing.json.error.message).toContain(`moonpie-server reset-password --username ${user.username}`);
    const badBackup = await complete({ login: user.username, code, new_password: NEW_PASSWORD, backup_code: 'aaaa-bbbb-cc' });
    expect(badBackup.status).toBe(401);
    expect(badBackup.json.error.message).toMatch(/not right/);
    // The password did not change.
    expect((await call('/api/auth/login', { body: { username: user.username, password: PASSWORD } })).json.error.param).toBe('totp');
    const byBackup = await complete({ login: user.username, code, new_password: NEW_PASSWORD, backup_code: codes[3] });
    expect(byBackup.status).toBe(204);
    expect(ctx().users.get(user.id)?.backup_codes_left).toBe(9);
    expect(ctx().users.get(user.id)?.totp_enabled).toBe(true);
    // The backup code is spent; sign-in needs the second factor as before.
    expect((await call('/api/auth/login', { body: { username: user.username, password: NEW_PASSWORD, backup_code: codes[3] } })).status).toBe(401);
    expect((await call('/api/auth/login', { body: { username: user.username, password: NEW_PASSWORD, backup_code: codes[4] } })).status).toBe(200);
    expect(ctx().audit.list({ action: 'auth.recover_complete' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ second_factor: 'backup_code' });

    // A current authenticator code works too.
    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 120 WHERE user_id = ?', user.id);
    await recover({ login: user.username });
    await waitForCount('twofactor@inbox.example', 3);
    const second = codeOf(messagesTo('twofactor@inbox.example').filter((m) => /recovery code/.test(decodeMessage(m.data).subject))[1]!) as string;
    ctx().db.run('UPDATE users SET totp_last_step = 0 WHERE id = ?', user.id);
    const byTotp = await complete({ login: user.username, code: second, new_password: 'third-password-123', totp: totp(secret) });
    expect(byTotp.status).toBe(204);
  });

  it('is rate limited: per address for requests and checks, and per account for codes sent', async () => {
    const user = await makeUser({ email: 'limited@inbox.example' });
    const ip = freshIp();
    for (let i = 0; i < 10; i += 1) expect((await recover({ login: 'nobody' }, ip)).status).toBe(202);
    expect((await recover({ login: 'nobody' }, ip)).status).toBe(429);

    // Cooldown and the hourly count per account: more requests are answered the same way and send nothing.
    for (let i = 0; i < 3; i += 1) {
      expect((await recover({ login: user.username })).status).toBe(202);
      await waitForCount('limited@inbox.example', i + 1);
      expect((await recover({ login: user.username })).status).toBe(202); // inside the cooldown: nothing sent
      ctx().db.run('UPDATE auth_codes SET created_at = created_at - 61 WHERE user_id = ?', user.id);
    }
    expect((await recover({ login: user.username })).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(messagesTo('limited@inbox.example')).toHaveLength(3);

    const checkIp = freshIp();
    for (let i = 0; i < 20; i += 1) expect((await complete({ login: 'nobody', code: 'ABCD-EFGH', new_password: NEW_PASSWORD }, checkIp)).status).toBe(400);
    expect((await complete({ login: 'nobody', code: 'ABCD-EFGH', new_password: NEW_PASSWORD }, checkIp)).status).toBe(429);
  });

  it('a code expires', async () => {
    const user = await makeUser({ email: 'late@inbox.example' });
    await recover({ login: user.username });
    await waitForCount('late@inbox.example', 1);
    const code = codeOf(messagesTo('late@inbox.example')[0]!) as string;
    ctx().db.run('UPDATE auth_codes SET expires_at = ? WHERE user_id = ?', Date.now() / 1000 - 1, user.id);
    const late = await complete({ login: user.username, code, new_password: NEW_PASSWORD });
    expect(late.status).toBe(400);
    expect(late.json.error.message).toMatch(/not valid/);
  });
});

describe('outgoing mail settings', () => {
  it('never returns the SMTP password, stores it sealed, and sends a test', async () => {
    const owner = await makeUser({ email: 'admin-test@inbox.example' });
    const session = await signIn(owner.username, PASSWORD);
    const status = await call('/api/mail', as(session));
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({ enabled: true, configured: true, password_set: true, problems: [] });
    expect(status.text).not.toContain(SMTP_AUTH.password);
    expect((await call('/api/settings', as(session))).text).not.toContain(SMTP_AUTH.password);
    const stored = readFileSync(join(server.home, 'secrets', 'smtp-password'), 'utf8');
    expect(stored).not.toContain(SMTP_AUTH.password);
    expect(stored.startsWith('v1.')).toBe(true);

    const test = await call('/api/mail/test', { ...as(session), body: {} });
    expect(test.status).toBe(200);
    expect(test.json.sent_to).toBe('admin-test@inbox.example');
    expect(decodeMessage((await smtp.waitForMessage((m) => m.to.includes('admin-test@inbox.example'))).data).subject).toBe('Moon-Pie test email');

    const set = await call('/api/mail/password', { ...as(session), method: 'PUT', body: { password: SMTP_AUTH.password } });
    expect(set.json.password_set).toBe(true);
    expect(JSON.stringify(ctx().audit.list({ limit: 500 }).entries)).not.toContain(SMTP_AUTH.password);
    const operator = await makeUser({ role: 'operator' });
    expect((await call('/api/mail', as(await signIn(operator.username, PASSWORD)))).status).toBe(403);
  });

  it('without mail set up, the owner can postpone the step and the email route explains why', async () => {
    const mail = ctx().config.value.settings.mail;
    ctx().config.patch({ settings: { mail: { ...mail, enabled: false } } });
    try {
      const owner = await makeUser();
      const session = await signIn(owner.username, PASSWORD);
      const me = await call('/api/auth/me', as(session));
      expect(me.json.account).toEqual({ must_change_password: false, totp_step: 'none', email_step: 'due', mail_configured: false });
      const refused = await call('/api/auth/email', { ...as(session), body: { current_password: PASSWORD, email: 'x@inbox.example' } });
      expect(refused.status).toBe(409);
      expect(refused.json.error.message).toMatch(/outgoing mail is not set up/);
      const status = await call('/api/mail', as(session));
      expect(status.json.problems).toContain('outgoing mail is switched off (settings.mail.enabled)');
      expect(status.json.owners_without_email).toContain(owner.username);
      const skipped = await call('/api/auth/email/skip', { ...as(session), method: 'POST' });
      expect(skipped.json.account.email_step).toBe('none');
      expect((await call('/api/auth/me', as(session))).json.account.email_step).toBe('none');
      // Setting mail up brings the step back.
      ctx().config.patch({ settings: { mail } });
      expect((await call('/api/auth/me', as(session))).json.account.email_step).toBe('due');
      // And the setting turns the step off altogether.
      ctx().config.patch({ settings: { auth: { require_owner_email: false } } });
      expect((await call('/api/auth/me', as(session))).json.account.email_step).toBe('none');
    } finally {
      ctx().config.patch({ settings: { mail, auth: { require_owner_email: true } } });
    }
  });

  it('the monitor warns about owners without a recovery email', () => {
    const before = authSection(ctx(), Date.now() / 1000, { last5m: 0, total: 0 });
    expect(before.owners_without_recovery_email).toBe(ctx().users.ownersWithoutEmail().length);
    const rule = DEFAULT_RULES.find((entry) => entry.id === 'owner_no_recovery_email')!;
    const snapshot = { auth: { ...before, owners_without_recovery_email: 2 } } as never;
    expect(rule.evaluate({ snapshot, threshold: 0, now: 0, memory: new Map() })[0]?.message).toMatch(/2 owners have no verified recovery email: account recovery then needs a shell/);
    expect(rule.evaluate({ snapshot: { auth: { ...before, owners_without_recovery_email: 0 } } as never, threshold: 0, now: 0, memory: new Map() })).toEqual([]);
  });
});

describe('the owner of the setup wizard chose the password', () => {
  it('is not asked to change it', async () => {
    const fresh = await startTestServer({ setupComplete: false });
    try {
      const token = readFileSync(join(fresh.home, 'secrets', 'setup-token'), 'utf8').trim();
      const created = await fresh.call('/api/setup/owner', { body: { username: 'owner', password: PASSWORD }, headers: { 'x-moonpie-setup-token': token } });
      expect(created.status).toBe(200);
      expect(created.json.user.must_change_password).toBe(false);
      expect(created.json.account).toEqual({ must_change_password: false, totp_step: 'none', email_step: 'due', mail_configured: false });
    } finally {
      await fresh.close();
    }
  });
});

describe('the migration of an existing database', () => {
  it('keeps an owner with two-factor and no email working: no forced change, the email step due, no backup codes yet', async () => {
    const home = tempHome();
    const paths = pathsFor(home);
    ensureLayout(paths);
    const secrets = new Secrets(paths);
    const old = new Database(paths.dbFile);
    for (const [index, migration] of MIGRATIONS.slice(0, 5).entries()) {
      old.transaction(() => {
        if (typeof migration === 'string') old.exec(migration);
        else migration(old);
        old.exec(`PRAGMA user_version = ${index + 1}`);
      });
    }
    const secret = 'JBSWY3DPEHPK3PXP';
    old.run('INSERT INTO users (id, username, password_hash, role, totp_secret, totp_enabled, totp_last_step, created_at) VALUES (?,?,?,?,?,?,?,?)', 'usr_live', 'liveowner', await hashPassword(PASSWORD), 'owner', secrets.seal(secret), 1, 0, 1_700_000_000);
    old.run("INSERT INTO settings (key, value, updated_at) VALUES ('setup_complete', '1', 0)");
    old.close();

    const port = await freePort();
    writeFileSync(join(home, 'config.json'), JSON.stringify({ listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }], settings: { limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0 } } }));
    const app = await createApp({ home, log: { destination: 'silent' } });
    await app.start();
    try {
      expect(app.ctx.db.schemaVersion()).toBe(MIGRATIONS.length);
      const owner = app.ctx.users.get('usr_live')!;
      expect(owner).toMatchObject({ must_change_password: false, email: null, email_verified_at: null, totp_enabled: true, backup_codes_left: 0 });
      const signedIn = await rawRequest(port, '/api/auth/login', { body: { username: 'liveowner', password: PASSWORD, totp: totp(secret) } });
      expect(signedIn.status).toBe(200);
      expect(signedIn.json.account).toEqual({ must_change_password: false, totp_step: 'none', email_step: 'due', mail_configured: false });
      const session = { cookie: (signedIn.headers['set-cookie']![0] as string).split(';')[0]!, csrf: signedIn.json.csrf as string };
      // Nothing is blocked: the email step is the UI's to show, and mail is not set up here.
      expect((await rawRequest(port, '/api/keys', { session })).status).toBe(200);
      expect((await rawRequest(port, '/api/auth/email/skip', { session, method: 'POST' })).json.account.email_step).toBe('none');
      expect(app.ctx.users.ownersWithoutEmail()).toEqual(['liveowner']);
    } finally {
      await app.stop();
    }
    // Opening it again migrates nothing more.
    const again = openCore(home);
    expect(again.db.migrate()).toEqual([]);
    again.db.close();
  });
});

describe('changing the recovery email takes more than a session', () => {
  it('needs the current password, and a current authenticator code with two-factor on', async () => {
    const user = await makeUser({ role: 'operator' });
    const session = await signIn(user.username, PASSWORD);
    const address = `${user.username}@inbox.example`;
    // The cookie alone (what a stolen session has) sends nothing.
    expect((await call('/api/auth/email', { ...as(session, freshIp()), body: { email: address } })).status).toBe(400);
    const wrong = await call('/api/auth/email', { ...as(session, freshIp()), body: { email: address, current_password: 'wrong-password-x' } });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.param).toBe('current_password');
    expect(messagesTo(address)).toHaveLength(0);
    expect(ctx().audit.list({ action: 'auth.email_code' }).entries.find((entry) => entry.target === user.id)).toMatchObject({ ok: false, detail: { reason: 'wrong_password' } });

    const setup = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
    expect((await call('/api/auth/totp/enable', { ...as(session), body: { code: totp(setup.json.secret) } })).status).toBe(200);
    const noCode = await call('/api/auth/email', { ...as(session, freshIp()), body: { email: address, current_password: PASSWORD } });
    expect(noCode.status).toBe(401);
    expect(noCode.json.error.param).toBe('totp');
    // The code just used to turn two-factor on is spent: a replay is refused.
    const replay = await call('/api/auth/email', { ...as(session, freshIp()), body: { email: address, current_password: PASSWORD, totp: totp(setup.json.secret) } });
    expect(replay.status).toBe(403);
    expect(messagesTo(address)).toHaveLength(0);
    ctx().db.run('UPDATE users SET totp_last_step = 0 WHERE id = ?', user.id);
    expect((await call('/api/auth/email', { ...as(session, freshIp()), body: { email: address, current_password: PASSWORD, totp: totp(setup.json.secret) } })).status).toBe(200);
    await waitForCount(address, 1);
  });

  it('tells the old address, voids its recovery codes, and holds self-service recovery for 72 hours', async () => {
    const oldAddress = 'held-old@inbox.example';
    const newAddress = 'held-new@inbox.example';
    const user = await makeUser({ role: 'operator', email: oldAddress });
    // A recovery code already on its way to the old address.
    const pending = ctx().emailCodes.issue(user.id, 'recovery', oldAddress);
    const session = await signIn(user.username, PASSWORD);
    expect((await call('/api/auth/email', { ...as(session, freshIp()), body: { email: newAddress, current_password: PASSWORD } })).status).toBe(200);
    const code = codeOf(await smtp.waitForMessage((m) => m.to.includes(newAddress))) as string;
    const verified = await call('/api/auth/email/verify', { ...as(session, freshIp()), body: { code } });
    expect(verified.status).toBe(200);
    expect(verified.json.user.email).toBe(newAddress);
    const notice = await smtp.waitForMessage((m) => m.to.includes(oldAddress) && /recovery email was changed/.test(decodeMessage(m.data).subject));
    expect(decodeMessage(notice.data).text).toMatch(/72 hours/);
    expect(decodeMessage(notice.data).text).not.toContain(newAddress);
    expect(ctx().audit.list({ action: 'auth.email_verified' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ changed: true });

    // The old code is void, and nothing reset the password.
    const old = await call('/api/auth/recover/complete', { ip: freshIp(), body: { token: pending.token, new_password: NEW_PASSWORD } });
    expect(old.status).toBe(400);
    // A recovery request during the hold is answered as always, but sends nothing.
    const before = messagesTo(newAddress).length;
    expect((await call('/api/auth/recover', { ip: freshIp(), body: { login: user.username } })).status).toBe(202);
    expect(ctx().audit.list({ action: 'auth.recover_requested' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ outcome: 'email_recently_changed' });
    // And a code that exists anyway (issued straight in the store) does not complete one.
    const forced = ctx().emailCodes.issue(user.id, 'recovery', newAddress);
    const held = await call('/api/auth/recover/complete', { ip: freshIp(), body: { token: forced.token, new_password: NEW_PASSWORD } });
    expect(held.status).toBe(400);
    expect(ctx().audit.list({ action: 'auth.recover_failed' }).entries.find((entry) => entry.target === user.id)?.detail).toEqual({ reason: 'email_recently_changed' });
    await signIn(user.username, PASSWORD);

    // After 72 hours recovery works again.
    ctx().db.run('UPDATE users SET email_verified_at = ? WHERE id = ?', Date.now() / 1000 - 73 * 3600, user.id);
    ctx().emailCodes.voidAll(user.id);
    // Out of the resend cooldown and the hourly count of the codes issued above.
    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 7200 WHERE user_id = ?', user.id);
    expect((await call('/api/auth/recover', { ip: freshIp(), body: { login: user.username } })).status).toBe(202);
    await waitForCount(newAddress, before + 1);
  });
});

describe('two-factor on and off', () => {
  it('turning it on ends the other sessions; turning it off needs a current code as well as the password', async () => {
    const user = await makeUser({ role: 'operator' });
    const session = await signIn(user.username, PASSWORD);
    const elsewhere = await signIn(user.username, PASSWORD);
    const setup = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
    expect((await call('/api/auth/totp/enable', { ...as(session), body: { code: totp(setup.json.secret) } })).status).toBe(200);
    expect((await call('/api/auth/me', as(elsewhere))).status).toBe(401);
    expect((await call('/api/auth/me', as(session))).status).toBe(200);

    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: PASSWORD } })).status).toBe(401);
    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: 'wrong-password-x', totp: totp(setup.json.secret) } })).status).toBe(403);
    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: PASSWORD, totp: '000000' } })).status).toBe(403);
    expect(ctx().users.get(user.id)?.totp_enabled).toBe(true);
    ctx().db.run('UPDATE users SET totp_last_step = 0 WHERE id = ?', user.id);
    expect((await call('/api/auth/totp/disable', { ...as(session), body: { password: PASSWORD, totp: totp(setup.json.secret) } })).status).toBe(204);
    expect(ctx().users.get(user.id)?.totp_enabled).toBe(false);
  });

  it('a TOTP step is accepted once, even by two checks at the same moment', async () => {
    const user = await makeUser({ role: 'operator' });
    const { secret } = ctx().users.beginTotp(user.id);
    ctx().users.enableTotp(user.id, totp(secret));
    ctx().db.run('UPDATE users SET totp_last_step = 0 WHERE id = ?', user.id);
    const code = totp(secret);
    expect([ctx().users.checkSecondFactor(user.id, { totp: code }), ctx().users.checkSecondFactor(user.id, { totp: code })]).toEqual(['totp', 'invalid']);
  });
});

describe('failed sign-ins in the audit log', () => {
  it('never hold the user name as typed', async () => {
    const user = await makeUser({ role: 'viewer' });
    const typed = 'my-secret-password-typed-as-name';
    await call('/api/auth/login', { body: { username: typed, password: 'whatever-it-is' } });
    await call('/api/auth/login', { body: { username: user.username, password: 'wrong-password-x' } });
    expect(auditText()).not.toContain(typed);
    const failures = ctx().audit.list({ action: 'auth.login_failed', limit: 2 }).entries;
    expect(failures[0]?.target).toBe(user.id);
    expect(failures[1]?.target).toMatch(/^name:[0-9a-f]{16}$/);
  });
});

describe('stronger recovery codes and a daily ceiling (SEC-05)', () => {
  const recover = (body: unknown, ip = freshIp()) => call('/api/auth/recover', { body, ip });
  const complete = (body: unknown, ip = freshIp()) => call('/api/auth/recover/complete', { body, ip });
  const outcomes = (userId: string): string[] =>
    ctx().audit.list({ action: 'auth.recover_requested', limit: 1000 }).entries.filter((entry) => entry.target === userId).map((entry) => String((entry.detail as { outcome?: string }).outcome));

  it('a code is 8 symbols of the 32-symbol alphabet, typed in any case and with or without the dash', async () => {
    for (let i = 0; i < 500; i += 1) expect(randomCode()).toMatch(/^[2-9A-HJ-NP-Z]{8}$/);
    const user = await makeUser({ email: 'shape@inbox.example' });
    expect((await recover({ login: user.username })).status).toBe(202);
    await waitForCount('shape@inbox.example', 1);
    const code = codeOf(messagesTo('shape@inbox.example')[0]!) as string;
    expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    const typed = ` ${code.replace('-', ' ').toLowerCase()} `;
    expect((await complete({ login: user.username, code: typed, new_password: NEW_PASSWORD })).status).toBe(204);
  });

  it('a 6-digit code from before the upgrade is refused with a clear message; the link of the same email still works', async () => {
    const user = await makeUser({ email: 'old-code@inbox.example' });
    // A row exactly as the previous version wrote it: a 6-digit code and a link token.
    const id = 'ac_oldformatcode01';
    const token = 'old-format-link-token-0123456789abcdef';
    const now = Date.now() / 1000;
    ctx().db.run(
      'INSERT INTO auth_codes (id, user_id, purpose, email, code_hash, token_hash, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
      id, user.id, 'recovery', 'old-code@inbox.example', ctx().secrets.mac(`${id}:123456`), ctx().secrets.mac(`token:${token}`), now - 60, now + 840,
    );
    const typed = await complete({ login: user.username, code: '123456', new_password: NEW_PASSWORD });
    expect(typed.status).toBe(400);
    expect(typed.json.error.message).toMatch(/8 letters and digits.*ask for a new one/);
    expect((await complete({ token, new_password: NEW_PASSWORD })).status).toBe(204);
    expect((await signIn(user.username, NEW_PASSWORD)).csrf).toBeTruthy();
  });

  it('the 7th recovery request in 24 hours sends nothing, audits throttled_day and raises recovery_flood; a password change ends it', async () => {
    const user = await makeUser({ email: 'flooded@inbox.example' });
    for (let i = 0; i < 6; i += 1) {
      expect((await recover({ login: user.username })).status).toBe(202);
      await waitForCount('flooded@inbox.example', i + 1);
      // Past the cooldown and out of the hourly count, still inside the day.
      ctx().db.run('UPDATE auth_codes SET created_at = created_at - 1300 WHERE user_id = ?', user.id);
    }
    expect((await recover({ login: user.username })).status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(messagesTo('flooded@inbox.example')).toHaveLength(6);
    expect(outcomes(user.id).filter((outcome) => outcome === 'throttled_day')).toHaveLength(1);

    const auth = authSection(ctx(), Date.now() / 1000, { last5m: 0, total: 0 });
    expect(auth.recovery_floods).toContain(user.id);
    const rule = DEFAULT_RULES.find((entry) => entry.id === 'recovery_flood')!;
    expect(rule.evaluate({ snapshot: { auth } as never, threshold: 0, now: 0, memory: new Map() }).map((finding) => finding.instance)).toContain(user.id);

    // Whoever sets the password controls the account: the count starts again from there.
    await ctx().users.setPassword(user.id, NEW_PASSWORD);
    expect((await recover({ login: user.username })).status).toBe(202);
    await waitForCount('flooded@inbox.example', 7);
  });

  it('five wrong guesses void a recovery code, and 30 wrong guesses in a day refuse even the right one', async () => {
    const user = await makeUser({ email: 'guessed@inbox.example' });
    expect((await recover({ login: user.username })).status).toBe(202);
    await waitForCount('guessed@inbox.example', 1);
    const code = codeOf(messagesTo('guessed@inbox.example')[0]!) as string;
    for (let i = 0; i < 5; i += 1) expect((await complete({ login: user.username, code: otherCode(code), new_password: NEW_PASSWORD })).status).toBe(400);
    expect((await complete({ login: user.username, code, new_password: NEW_PASSWORD })).status).toBe(400);

    ctx().db.run('UPDATE auth_codes SET created_at = created_at - 3700 WHERE user_id = ?', user.id);
    expect((await recover({ login: user.username })).status).toBe(202);
    await waitForCount('guessed@inbox.example', 2);
    const fresh = codeOf(messagesTo('guessed@inbox.example')[1]!) as string;
    // The day's earlier codes took 30 wrong guesses between them (kept in the database: a restart does not reset it).
    ctx().db.run('UPDATE auth_codes SET attempts = 30 WHERE user_id = ? AND used_at IS NOT NULL', user.id);
    ctx().db.run('UPDATE auth_codes SET attempts = 0 WHERE user_id = ? AND used_at IS NULL', user.id);
    expect((await complete({ login: user.username, code: fresh, new_password: NEW_PASSWORD })).status).toBe(400);
    expect(ctx().audit.list({ action: 'auth.recover_failed', limit: 1000 }).entries.some((entry) => entry.target === user.id && (entry.detail as { reason?: string }).reason === 'too_many_attempts_day')).toBe(true);
    // The link (a 256-bit token) is not a guess and is not held back.
    expect(tokenOf(messagesTo('guessed@inbox.example')[1]!)).toBeNull(); // no base_url: no link in this setup
  });
});

describe('account-security routes take the password, and count it (SEC-30)', () => {
  it('TOTP setup needs the current password', async () => {
    const user = await makeUser();
    const session = await signIn(user.username, PASSWORD);
    expect((await call('/api/auth/totp/setup', { ...as(session), method: 'POST', body: {} })).status).toBe(400);
    const wrong = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: 'not-my-password' } });
    expect(wrong.status).toBe(403);
    expect(wrong.json.error.param).toBe('current_password');
    expect(ctx().db.get<{ s: string | null }>('SELECT totp_secret AS s FROM users WHERE id = ?', user.id)?.s ?? null).toBeNull();
    const right = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
    expect(right.status).toBe(200);
    expect(right.json.secret).toMatch(/^[A-Z2-7]+$/);
  });

  it('wrong passwords on backup codes and on removing the email are counted: the 11th in 15 minutes is 429', async () => {
    for (const route of ['backup-codes', 'email'] as const) {
      const user = await makeUser();
      const session = await signIn(user.username, PASSWORD);
      if (route === 'backup-codes') {
        // Straight in the store: the setup route's own password confirmation would count toward the ten.
        const setup = ctx().users.beginTotp(user.id);
        expect(ctx().users.enableTotp(user.id, totp(setup.secret))).toBeTruthy();
      }
      const attempt = () =>
        route === 'backup-codes'
          ? call('/api/auth/totp/backup-codes', { ...as(session, freshIp()), body: { password: 'not-my-password' } })
          : call('/api/auth/email', { ...as(session, freshIp()), method: 'DELETE', body: { password: 'not-my-password' } });
      for (let i = 0; i < 10; i += 1) expect((await attempt()).status, route).toBe(403);
      const limited = await attempt();
      expect(limited.status, route).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    }
  });

  it('a wrong password there counts against the address like a failed sign-in', async () => {
    const user = await makeUser();
    const session = await signIn(user.username, PASSWORD);
    const ip = freshIp();
    const failures = (): number => (ctx().limits as unknown as { authFailures: { usage(subject: string): number } }).authFailures.usage(ip);
    const before = failures();
    expect((await call('/api/auth/email', { ...as(session, ip), method: 'DELETE', body: { password: 'not-my-password' } })).status).toBe(403);
    expect(failures()).toBeGreaterThan(before);
  });

  it('addresses a user signed in from are still known after a restart, so a stranger cannot lock them out', async () => {
    const user = await makeUser();
    const home = '203.0.113.77';
    const stranger = '198.18.0.9';
    const settings = () => ctx().config.settings;
    const before = new LoginThrottle(settings, knownAddressesIn(ctx().db));
    before.succeed(user.username, home);
    // A new throttle is what a restarted server has.
    const after = new LoginThrottle(settings, knownAddressesIn(ctx().db));
    const now = Date.now();
    for (let i = 0; i < settings().auth.lockout_threshold; i += 1) after.fail(user.username, stranger, now + i);
    expect(after.lockedFor(user.username, stranger, now + 100)).toBeGreaterThan(0);
    expect(after.lockedFor(user.username, home, now + 100)).toBe(0);
    // Without the stored addresses (the old behaviour) the owner at home would be locked too.
    const forgetful = new LoginThrottle(settings);
    for (let i = 0; i < settings().auth.lockout_threshold; i += 1) forgetful.fail(user.username, stranger, now + i);
    expect(forgetful.lockedFor(user.username, home, now + 100)).toBeGreaterThan(0);
    // At most 8 per user are kept, the most recent.
    for (let i = 0; i < 12; i += 1) after.succeed(user.username, `192.0.2.${i + 1}`);
    expect(ctx().db.get<{ n: number }>('SELECT COUNT(*) AS n FROM login_known_addresses WHERE user_id = ?', user.id)?.n).toBe(LoginThrottle.KNOWN_ADDRESSES);
    expect(knownAddressesIn(ctx().db).load(user.username)).toContain('192.0.2.12');
  });

  it('a real sign-in stores the address', async () => {
    const user = await makeUser();
    await login(server, user.username, PASSWORD, { ip: '203.0.113.88' });
    expect(knownAddressesIn(ctx().db).load(user.username)).toEqual(['203.0.113.88']);
  });
});

describe('settings.auth.require_totp (SEC-04)', () => {
  const withRule = async (rule: 'off' | 'owners' | 'all', run: () => Promise<void>): Promise<void> => {
    ctx().config.patch({ settings: { auth: { require_totp: rule } } });
    try {
      await run();
    } finally {
      ctx().config.patch({ settings: { auth: { require_totp: 'off' } } });
    }
  };

  it('is off when the config does not name it, so an upgrade changes nothing for existing owners', async () => {
    expect(ctx().config.settings.auth.require_totp).toBe('off');
    const owner = await makeUser();
    const session = await signIn(owner.username, PASSWORD);
    expect((await call('/api/keys', as(session))).status).toBe(200);
    expect((await call('/api/auth/me', as(session))).json.account.totp_step).toBe('none');
  });

  it('owners: an owner without TOTP may only enrol (and sign out); a key and an operator are unaffected', async () => {
    const owner = await makeUser();
    const operator = await makeUser({ role: 'operator' });
    await withRule('owners', async () => {
      const session = await signIn(owner.username, PASSWORD);
      const denied = await call('/api/keys', as(session));
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).toBe('totp_setup_required');
      expect((await call('/api/auth/me', as(session))).json.account.totp_step).toBe('due');
      const setup = await call('/api/auth/totp/setup', { ...as(session), body: { current_password: PASSWORD } });
      expect(setup.status).toBe(200);
      expect((await call('/api/auth/totp/enable', { ...as(session), body: { code: totp(setup.json.secret as string) } })).status).toBe(200);
      expect((await call('/api/keys', as(session))).status).toBe(200);
      expect((await call('/api/auth/me', as(session))).json.account.totp_step).toBe('none');

      const op = await signIn(operator.username, PASSWORD);
      expect((await call('/api/keys', as(op))).status).toBe(200);
      const key = ctx().keys.create({ name: 'script', scopes: ['admin'] }, null);
      expect((await call('/api/keys', { key: key.key })).status).toBe(200);
    });
  });

  it('all: an operator without TOTP is held at the step as well', async () => {
    const operator = await makeUser({ role: 'operator' });
    await withRule('all', async () => {
      const session = await signIn(operator.username, PASSWORD);
      expect((await call('/api/keys', as(session))).json.error.code).toBe('totp_setup_required');
      expect((await call('/api/auth/logout', { ...as(session), method: 'POST' })).status).toBe(204);
    });
  });

  it('the monitor warns about owners without TOTP while a full listener is published', async () => {
    const previous = ctx().config.settings.network.public_urls;
    expect(authSection(ctx(), Date.now() / 1000, { last5m: 0, total: 0 }).owners_without_totp).toBe(0);
    ctx().config.patch({ settings: { network: { public_urls: ['https://ai.example.com'] } } });
    try {
      const auth = authSection(ctx(), Date.now() / 1000, { last5m: 0, total: 0 });
      const expected = ctx().db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND disabled = 0 AND totp_enabled = 0")?.n ?? 0;
      expect(expected).toBeGreaterThan(0);
      expect(auth.owners_without_totp).toBe(expected);
      const rule = DEFAULT_RULES.find((entry) => entry.id === 'owner_no_totp')!;
      expect(rule.evaluate({ snapshot: { auth } as never, threshold: 0, now: 0, memory: new Map() })[0]?.message).toMatch(/no two-factor sign-in while the full listener is public/);
    } finally {
      ctx().config.patch({ settings: { network: { public_urls: previous } } });
    }
  });
});
