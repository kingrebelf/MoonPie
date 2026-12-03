/**
 * Contract of the account-security mock routes (forced password change, recovery email, account recovery, backup
 * codes, outgoing mail): every answer parses against the shared schema of the real server's answer, and the mock's
 * guard refuses what `auth/guard.ts` refuses while a password must still be changed.
 */
import { describe, expect, it } from 'vitest';
import {
  BackupCodesSchema, EmailCodeSentSchema, MailStatusSchema, MailTestResultSchema, MoonPieErrorSchema, RecoverAcceptedSchema, SessionInfoSchema, UserSchema,
} from '@moonpie/shared';
import { guard } from '../../src/api/mock';
import { mockState } from '../../src/api/mock/state';
import { conforms, harness } from './harness';

const configureMail = async (h: ReturnType<typeof harness>): Promise<void> => {
  const res = await h.call('PATCH', '/api/settings', { settings: { mail: { enabled: true, host: 'smtp.example.com', from: 'Moon-Pie <moonpie@example.com>' } } });
  expect(res.status).toBe(200);
};

describe('the account steps', () => {
  it('a session with a handed-out password may only do the steps until it changes it', async () => {
    const h = harness({ account: 'password' });
    const me = conforms(SessionInfoSchema, await h.json('/api/auth/me'), 'me');
    expect(me.account).toEqual({ must_change_password: true, totp_step: 'none', email_step: 'none', mail_configured: false });
    for (const [method, path] of [['GET', '/api/auth/me'], ['POST', '/api/auth/logout'], ['POST', '/api/auth/password'], ['POST', '/api/auth/email'], ['POST', '/api/auth/email/verify'], ['DELETE', '/api/auth/email'], ['POST', '/api/auth/email/skip']] as const) {
      expect(guard(method, path), `${method} ${path}`).toBeNull();
    }
    for (const [method, path] of [['GET', '/api/auth/whoami'], ['GET', '/api/auth/preferences'], ['GET', '/api/settings'], ['GET', '/api/monitor/snapshot'], ['POST', '/api/auth/totp/setup']] as const) {
      const denied = guard(method, path);
      expect(denied?.status, `${method} ${path}`).toBe(403);
      expect(conforms(MoonPieErrorSchema, await denied?.json(), 'denied').error.code).toBe('password_change_required');
    }
    expect((await h.call('POST', '/api/auth/password', { current_password: 'same-password-1', new_password: 'same-password-1' })).status).toBe(400);
    expect((await h.call('POST', '/api/auth/password', { current_password: 'given-password', new_password: 'my-own-password' })).status).toBe(204);
    expect(conforms(SessionInfoSchema, await h.json('/api/auth/me'), 'me after').account.must_change_password).toBe(false);
    expect(guard('GET', '/api/auth/whoami')).toBeNull();
  });

  it('an owner without a recovery email: skippable without mail, then send, verify', async () => {
    const h = harness({ account: 'email' });
    const me = conforms(SessionInfoSchema, await h.json('/api/auth/me'), 'me');
    expect(me.account).toMatchObject({ email_step: 'due', mail_configured: false });
    // No mail: no code can be sent, and the step can be postponed.
    expect((await h.call('POST', '/api/auth/email', { email: 'owner@example.com', current_password: 'right-password' })).status).toBe(409);
    const skipped = conforms(SessionInfoSchema, await h.json('/api/auth/email/skip', { method: 'POST' }), 'skip');
    expect(skipped.account.email_step).toBe('none');
    // Once mail is set up the step is due again and cannot be skipped.
    await configureMail(h);
    expect(conforms(SessionInfoSchema, await h.json('/api/auth/me'), 'me').account).toMatchObject({ email_step: 'due', mail_configured: true });
    expect((await h.call('POST', '/api/auth/email/skip')).status).toBe(409);
    expect((await h.call('POST', '/api/auth/email', { email: 'not an address' })).status).toBe(400);
    // The session alone does not name a recovery address: the password comes too.
    expect((await h.call('POST', '/api/auth/email', { email: 'owner@example.com' })).status).toBe(400);
    expect((await h.call('POST', '/api/auth/email', { email: 'owner@example.com', current_password: 'wrong-one' })).status).toBe(403);
    const sent = conforms(EmailCodeSentSchema, await h.json('/api/auth/email', { body: { email: 'owner@example.com', current_password: 'right-password' } }), 'send');
    expect(sent).toMatchObject({ sent_to: 'owner@example.com', resend_after_s: 60 });
    expect((await h.call('POST', '/api/auth/email', { email: 'owner@example.com', current_password: 'right-password' })).status).toBe(429);
    expect((await h.call('POST', '/api/auth/email/verify', { code: 'ZZZZ-ZZZZ' })).status).toBe(400);
    expect((await h.call('POST', '/api/auth/email/verify', { code: '1' })).status).toBe(400);
    const verified = conforms(SessionInfoSchema, await h.json('/api/auth/email/verify', { body: { code: 'abcd-efgh' } }), 'verify');
    expect(verified.user).toMatchObject({ email: 'owner@example.com' });
    expect(verified.account.email_step).toBe('none');
    expect((await h.call('DELETE', '/api/auth/email', { password: 'wrong-one' })).status).toBe(403);
    expect((await h.call('DELETE', '/api/auth/email', { password: 'right-password' })).status).toBe(204);
  });
});

describe('recovery and backup codes', () => {
  it('recover always answers 202 the same way; completion needs a second factor with two-factor on', async () => {
    const h = harness({ loggedOut: true });
    await configureMail(h);
    const unknown = conforms(RecoverAcceptedSchema, await h.json('/api/auth/recover', { body: { login: 'nobody-here' }, status: 202 }), 'unknown');
    const known = conforms(RecoverAcceptedSchema, await h.json('/api/auth/recover', { body: { login: 'owner@moonpie.example.com' }, status: 202 }), 'known');
    expect(known).toEqual(unknown);
    expect((await h.call('POST', '/api/auth/recover', {})).status).toBe(400);
    expect((await h.call('POST', '/api/auth/recover/complete', { login: 'owner', code: 'ZZZZ-ZZZZ', new_password: 'a-new-password' })).status).toBe(400);
    expect((await h.call('POST', '/api/auth/recover/complete', { login: 'owner', code: 'ABCD-EFGH', new_password: 'a-new-password' })).status).toBe(204);
    // An account with two-factor: the email alone is not enough.
    const totp = mockState.user;
    expect(totp).toBeNull();
    const h2 = harness({ role: 'owner' });
    await configureMail(h2);
    conforms(BackupCodesSchema, await (async () => {
      await h2.json('/api/auth/totp/setup', { body: { current_password: 'right-password' } });
      return h2.json('/api/auth/totp/enable', { body: { code: '123456' } });
    })(), 'enable');
    await h2.call('POST', '/api/auth/logout');
    await h2.json('/api/auth/recover', { body: { login: 'owner' }, status: 202 });
    const missing = conforms(MoonPieErrorSchema, await h2.json('/api/auth/recover/complete', { body: { login: 'owner', code: 'ABCD-EFGH', new_password: 'a-new-password' }, status: 401 }), 'missing');
    expect(missing.error.param).toBe('second_factor');
    expect(missing.error.message).toContain('moonpie-server reset-password --username owner');
    expect((await h2.call('POST', '/api/auth/recover/complete', { login: 'owner', code: 'ABCD-EFGH', new_password: 'a-new-password', backup_code: 'bad-code-xx' })).status).toBe(401);
    expect((await h2.call('POST', '/api/auth/recover/complete', { login: 'owner', code: 'ABCD-EFGH', new_password: 'a-new-password', backup_code: 'abcd-efgh-jk' })).status).toBe(204);
  });

  it('backup codes: sign in with one, make new ones with the password', async () => {
    const h = harness({ role: 'owner' });
    await h.json('/api/auth/totp/setup', { body: { current_password: 'right-password' } });
    const { backup_codes: codes } = conforms(BackupCodesSchema, await h.json('/api/auth/totp/enable', { body: { code: '123456' } }), 'enable');
    await h.call('POST', '/api/auth/logout');
    expect((await h.call('POST', '/api/auth/login', { username: 'owner', password: 'right-password' })).status).toBe(401);
    expect((await h.call('POST', '/api/auth/login', { username: 'owner', password: 'right-password', backup_code: 'bad-one-xx' })).status).toBe(401);
    const s = conforms(SessionInfoSchema, await h.json('/api/auth/login', { body: { username: 'owner', password: 'right-password', backup_code: codes[0] } }), 'login');
    expect(s.user.backup_codes_left).toBe(9);
    expect((await h.call('POST', '/api/auth/totp/backup-codes', { password: 'wrong-pass' })).status).toBe(403);
    expect(conforms(BackupCodesSchema, await h.json('/api/auth/totp/backup-codes', { body: { password: 'right-password' } }), 'regenerate').backup_codes).toHaveLength(10);
  });
});

describe('admin: users and mail', () => {
  it('a user an admin makes must change the password unless the admin says otherwise; an admin reset sets it again', async () => {
    const h = harness();
    const made = conforms(UserSchema, await h.json('/api/auth/users', { body: { username: 'sam', password: 'a-long-password', role: 'operator' } }), 'create');
    expect(made.must_change_password).toBe(true);
    const free = conforms(UserSchema, await h.json('/api/auth/users', { body: { username: 'kim', password: 'a-long-password', role: 'viewer', must_change_password: false } }), 'create');
    expect(free.must_change_password).toBe(false);
    expect((await h.call('POST', `/api/auth/users/${free.id}/password`, { new_password: 'short' })).status).toBe(400);
    expect((await h.call('POST', `/api/auth/users/${free.id}/password`, { new_password: 'another-long-one' })).status).toBe(204);
    expect((await h.call('POST', '/api/auth/users/usr_nobody/password', { new_password: 'another-long-one' })).status).toBe(404);
    const list = await h.json<{ users: { id: string; must_change_password: boolean }[] }>('/api/auth/users');
    expect(list.users.find((u) => u.id === free.id)?.must_change_password).toBe(true);
  });

  it('mail status, the write-only password and a test message', async () => {
    const h = harness();
    const off = conforms(MailStatusSchema, await h.json('/api/mail'), 'status');
    expect(off).toMatchObject({ enabled: false, configured: false, password_set: false });
    expect(off.problems.length).toBeGreaterThan(0);
    expect((await h.call('POST', '/api/mail/test', { to: 'a@example.com' })).status).toBe(502);
    await h.call('PATCH', '/api/settings', { settings: { mail: { enabled: true, host: 'smtp.gmail.com', username: 'me@gmail.com', from: 'me@gmail.com' } } });
    expect(conforms(MailStatusSchema, await h.json('/api/mail'), 'status').problems).toEqual(['a user name is set but no SMTP password (secrets/smtp-password)']);
    const on = conforms(MailStatusSchema, await h.json('/api/mail/password', { method: 'PUT', body: { password: 'app-password' } }), 'set password');
    expect(on).toMatchObject({ configured: true, password_set: true });
    expect(JSON.stringify(on)).not.toContain('app-password');
    expect(JSON.stringify(await h.json('/api/settings'))).not.toContain('app-password');
    const test = conforms(MailTestResultSchema, await h.json('/api/mail/test', { body: { to: 'a@example.com' } }), 'test');
    expect(test.sent_to).toBe('a@example.com');
    // Without `to`, the caller's recovery email.
    expect(conforms(MailTestResultSchema, await h.json('/api/mail/test', { method: 'POST', body: {} }), 'test').sent_to).toBe('owner@moonpie.example.com');
    expect(conforms(MailStatusSchema, await h.json('/api/mail/password', { method: 'DELETE' }), 'remove').password_set).toBe(false);
  });
});
