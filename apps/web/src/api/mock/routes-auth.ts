/**
 * Mock auth and first-run setup, route for route as `apps/server/src/admin/auth-routes.ts` and the setup part of
 * `system-routes.ts`: same paths, bodies (checked with the shared zod schemas), status codes and error codes.
 *
 * Demo rules the real server does not have: every seeded account accepts any password of four or more characters
 * that does not start with "wrong"; an unknown user name signs in as the role of `?mockRole`; a TOTP code is any six
 * digits except 000000; an account locks for 20 seconds after `settings.auth.lockout_threshold` failures. An email
 * code (verification, recovery) is any well-formed 8-character code except ZZZZ-ZZZZ, a backup code any code that does not start
 * with "bad", and a link token any 16 characters or more that do not start with "bad". Nothing is ever mailed.
 */
import type { z } from 'zod';
import {
  AdminPasswordResetSchema, BackupCodesRegenerateSchema, EmailRemoveSchema, EmailSetSchema, EmailVerifySchema, HEADER_SETUP_TOKEN, LoginRequestSchema, MailPasswordSchema,
  MailTestSchema, PasswordChangeSchema, RecoverCompleteSchema, RecoverRequestSchema, SetupOwnerSchema, TotpSetupRequestSchema, UserCreateSchema, UserUpdateSchema, defaultAccess, userScopes,
} from '../types';
import type { AccountState, BackupCodes, EmailCodeSent, MailStatus, MailTestResult, RecoverAccepted, Role, SessionInfo, Settings, SetupStatus, TotpSetup, User, UserImpact, UserList, UserUsage, WhoAmI } from '../types';
import { S, err, json, noContent } from './router';
import type { Ctx, MockFlags, Router } from './router';
import { makeRng } from './rng';
import { MOCK_SETUP_TOKEN, mockState, recordAudit } from './state';

const DAY_S = 86_400;
const SESSION_TTL_S = 14 * DAY_S;
const MOCK_LOCK_S = 20;

/** The world's clock in epoch seconds, whatever unit the world keeps it in. */
export function worldSeconds(world: unknown): number {
  const now = (world as { now?: unknown }).now;
  const n = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  return n > 1e11 ? n / 1000 : n;
}

/** Parse a body the way the server's `parseBody` does: 400 `invalid_request`, message `field: reason`, `param` the field. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): { ok: true; data: z.output<S> } | { ok: false; response: Response } {
  const result = schema.safeParse(body);
  if (result.success) return { ok: true, data: result.data };
  const issue = result.error.issues[0];
  const where = issue?.path.join('.') ?? '';
  return { ok: false, response: err(400, 'invalid_request', `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`, undefined, where || undefined) };
}

export interface AuthMock {
  users: User[];
  setup: { complete: boolean };
  lockoutThreshold: () => number;
  /** `settings.auth.require_owner_email` and `settings.mail` of the mock config (the admin mock owns the config). */
  requireOwnerEmail: () => boolean;
  /** `settings.auth.require_totp` of the mock config. */
  requireTotp: () => Settings['auth']['require_totp'];
  mail: () => Settings['mail'] | null;
}

/** State the admin mock shares with the auth mock (the lockout threshold comes from the mock config). */
export const authMock: AuthMock = { users: [], setup: { complete: true }, lockoutThreshold: () => 8, requireOwnerEmail: () => true, requireTotp: () => 'off', mail: () => null };

const BACKUP_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export function registerAuth(router: Router, world: unknown, flags: MockFlags): void {
  const rng = makeRng('auth');
  const now = (): number => worldSeconds(world);
  mockState.now = now;
  const mk = (id: string, username: string, role: Role, totp: boolean, daysOld: number, lastLoginH: number | null): User => ({
    id, username, role, totp_enabled: totp, created_at: now() - daysOld * DAY_S, last_login_at: lastLoginH === null ? null : now() - lastLoginH * 3600, disabled: false,
    must_change_password: false, email: null, email_verified_at: null, backup_codes_left: totp ? 10 : 0,
    access: defaultAccess(role), disabled_at: null,
  });
  const users: User[] = flags.setup
    ? []
    : flags.empty
      ? [mk('usr_owner', 'owner', flags.role, false, 2, 0.4)]
      : [
          mk('usr_owner', 'owner', 'owner', false, 212, 0.4),
          mk('usr_operator', 'operator', 'operator', false, 96, 19),
          mk('usr_viewer', 'viewer', 'viewer', false, 30, 170),
          mk('usr_totp', 'totp', 'operator', true, 12, null),
        ];
  // A user with a priority and limits set, so the Users page shows what they look like.
  const limited = users.find((u) => u.id === 'usr_totp');
  if (limited) limited.access = { priority: 'batch', rank: 9, limits: { rpm: 0, tpm: 0, max_concurrent: 1, monthly_token_quota: 2_000_000, daily_job_quota: 50 }, models: [], scopes: ['llm', 'images', 'monitor:read'] };
  // The seeded owner has a verified recovery email, so the demo opens on the app (`?mockAccount=` shows the steps).
  const seededOwner = users.find((u) => u.role === 'owner');
  if (seededOwner && !flags.empty) Object.assign(seededOwner, { email: 'owner@moonpie.example.com', email_verified_at: now() - 200 * DAY_S });
  authMock.users = users;
  authMock.setup = { complete: !flags.setup };
  const setup = authMock.setup;

  let csrf = `csrf_${rng.id(24)}`;
  let expiresAt = now() + SESSION_TTL_S;
  const pendingTotp = new Map<string, string>();
  const failures = new Map<string, number>();
  const lockedUntil = new Map<string, number>();

  // ---- account state: outgoing mail, postponed email steps, codes waiting ----
  const mailState: { passwordSet: boolean; last: MailStatus['last'] } = { passwordSet: false, last: null };
  const mailProblems = (): string[] => {
    const mail = authMock.mail();
    if (!mail) return ['outgoing mail is switched off (settings.mail.enabled)'];
    const problems: string[] = [];
    if (!mail.enabled) problems.push('outgoing mail is switched off (settings.mail.enabled)');
    if (!mail.host.trim()) problems.push('no SMTP server (settings.mail.host)');
    if (!mail.from.trim()) problems.push('no sender address (settings.mail.from)');
    if (mail.username.trim() && !mailState.passwordSet) problems.push('a user name is set but no SMTP password (secrets/smtp-password)');
    return problems;
  };
  const mailConfigured = (): boolean => mailProblems().length === 0;
  const fingerprint = (): string => {
    const mail = authMock.mail();
    return mailConfigured() && mail ? `${mail.host}|${mail.port}|${mail.username}|${mail.from}` : 'none';
  };
  const skipped = new Map<string, string>();
  const pendingEmail = new Map<string, { email: string; at: number }>();
  const recoveryFor = new Map<string, number>();
  const backupCodes = new Map<string, Set<string>>();
  const newBackupCodes = (user: User): string[] => {
    const codes = Array.from({ length: 10 }, () => {
      let c = '';
      for (let i = 0; i < 10; i++) c += BACKUP_ALPHABET[Math.floor(rng.next() * BACKUP_ALPHABET.length)];
      return `${c.slice(0, 4)}-${c.slice(4, 8)}-${c.slice(8)}`;
    });
    backupCodes.set(user.id, new Set(codes.map((c) => c.replace(/-/g, ''))));
    user.backup_codes_left = codes.length;
    return codes;
  };
  /** A backup code: one we handed out (used up), or any other demo code that does not start with "bad". */
  const useBackup = (user: User, code: string): boolean => {
    const clean = code.toLowerCase().replace(/[\s-]/g, '');
    if (clean.startsWith('bad') || clean.length < 8) return false;
    const set = backupCodes.get(user.id);
    if (set?.has(clean)) set.delete(clean);
    user.backup_codes_left = Math.max(0, user.backup_codes_left - 1);
    return true;
  };
  const account = (user: User): AccountState => {
    const due = user.role === 'owner' && authMock.requireOwnerEmail() && !user.email_verified_at && skipped.get(user.id) !== fingerprint();
    const rule = authMock.requireTotp();
    const totpDue = !user.totp_enabled && (rule === 'all' || (rule === 'owners' && user.role === 'owner'));
    return { must_change_password: user.must_change_password, totp_step: totpDue ? 'due' : 'none', email_step: due ? 'due' : 'none', mail_configured: mailConfigured() };
  };
  const info = (user: User): SessionInfo => ({ user, csrf, expires_at: expiresAt, account: account(user) });

  const signIn = (user: User): SessionInfo => {
    user.last_login_at = now();
    mockState.user = user;
    csrf = `csrf_${rng.id(24)}`;
    expiresAt = now() + SESSION_TTL_S;
    return info(user);
  };

  mockState.user = !flags.loggedOut && !flags.setup ? (users.find((u) => u.role === flags.role) ?? users[0] ?? null) : null;
  if (mockState.user && flags.account === 'password') mockState.user.must_change_password = true;
  if (mockState.user && flags.account === 'email') Object.assign(mockState.user, { email: null, email_verified_at: null });

  const session = (): User | Response => mockState.user ?? err(401, 'unauthorized', 'your session has expired; sign in again');

  // ---- sign-in sessions and passkeys (SEC-F03, SEC-F04): a demo list; passkeys are off in the mock ----
  router.get('/api/auth/sessions', () => {
    const user = session();
    if (user instanceof Response) return user;
    const at = now();
    return json({
      idle_s: 0,
      sessions: [
        { id: 'ses_mock_current_0001', user_id: user.id, created_at: at - 3600, expires_at: at + SESSION_TTL_S, last_seen_at: at, ip: '127.0.0.1', user_agent: typeof navigator === 'undefined' ? null : navigator.userAgent, current: true },
        { id: 'ses_mock_phone_000002', user_id: user.id, created_at: at - 5 * 86_400, expires_at: at + 9 * 86_400, last_seen_at: at - 7200, ip: '198.51.100.23', user_agent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', current: false },
      ],
    });
  });
  router.delete('/api/auth/sessions', () => {
    const user = session();
    if (user instanceof Response) return user;
    return json({ ended: 1 });
  });
  router.get('/api/auth/passkeys', () => {
    const user = session();
    if (user instanceof Response) return user;
    return json({ passkeys: [], mode: 'off' });
  });

  // ---- sign-in ----
  router.get('/api/auth/me', () => {
    const user = mockState.user;
    return user ? json(info(user)) : err(401, 'unauthorized', 'missing or wrong API key');
  });

  // What the credential is and may do, as `whoami-routes.ts` answers a session.
  router.get('/api/auth/whoami', () => {
    const user = mockState.user;
    if (!user) return err(401, 'unauthorized', 'missing or wrong API key');
    const access = user.access ?? defaultAccess(user.role);
    const body: WhoAmI = {
      kind: 'session', id: user.id, name: user.username, role: user.role, scopes: [...userScopes(user)], priority: access.priority, models: [...access.models],
      limits: { ...access.limits }, usage: { month_tokens: usageOf(user.id).month_tokens, day_jobs: usageOf(user.id).day_jobs }, ip_allow: [], expires_at: expiresAt, legacy: false,
      account: { id: user.id, username: user.username, role: user.role, priority: access.priority, rank: access.rank, limits: { ...access.limits }, models: [...access.models], usage: usageOf(user.id) },
      policy: user.role === 'viewer' ? {} : { agents: { max_mode: 'auto', default_mode: 'ask', max_turns: 5000, max_concurrent: 4, max_projects: 20, fleet_max_tasks: 200, fleet_max_concurrency: 8 } },
      server: { version: '0.2.0', profile: 'full' },
    };
    return json(body);
  });

  router.post('/api/auth/login', (ctx) => {
    const parsed = parseBody(LoginRequestSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const fail = (status: number, code: string, message: string, reason: string, retryAfter?: number): Response => {
      recordAudit('auth.login_failed', body.username, { reason }, false, 'anonymous');
      return err(status, code, message, retryAfter === undefined ? undefined : { 'Retry-After': String(Math.ceil(retryAfter)) });
    };
    const locked = (lockedUntil.get(body.username) ?? 0) - now();
    if (locked > 0) return fail(429, 'locked_out', 'this account is locked after repeated failed sign-ins; try again later', 'locked', locked);

    let user = users.find((u) => u.username === body.username);
    const passwordOk = body.password.length >= 4 && !body.password.startsWith('wrong');
    const needsCode = user?.totp_enabled === true;
    if (passwordOk && needsCode && body.totp === undefined && body.backup_code === undefined) {
      // A missing second factor is not a failed guess: the password was right.
      return err(401, 'unauthorized', 'enter the 6-digit code from your authenticator app', undefined, 'totp');
    }
    const secondBad = needsCode && (body.totp !== undefined ? body.totp === '000000' : !useBackup(user as User, body.backup_code ?? ''));
    if (!passwordOk || user?.disabled || secondBad) {
      const count = (failures.get(body.username) ?? 0) + 1;
      failures.set(body.username, count);
      if (count >= authMock.lockoutThreshold()) {
        failures.delete(body.username);
        lockedUntil.set(body.username, now() + MOCK_LOCK_S);
        recordAudit('auth.lockout', body.username, {}, false, 'anonymous');
      }
      return fail(401, 'unauthorized', 'wrong username, password or code', !passwordOk ? 'bad_password' : user?.disabled ? 'disabled' : 'bad_totp');
    }
    failures.delete(body.username);
    if (!user) {
      // Demo convenience: any other name signs in with the role picked by `?mockRole` (owner by default).
      const like = users.find((u) => u.role === flags.role) ?? (users[0] as User | undefined);
      user = { ...(like ?? mk('usr_demo', body.username, flags.role, false, 0, null)), id: `usr_${rng.id(12)}`, username: body.username, totp_enabled: false, backup_codes_left: 0 };
      users.push(user);
    }
    const info = signIn(user);
    recordAudit('auth.login');
    return json(info);
  });

  router.post('/api/auth/logout', () => {
    const user = session();
    if (user instanceof Response) return user;
    recordAudit('auth.logout');
    mockState.user = null;
    return noContent();
  });

  router.post('/api/auth/password', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(PasswordChangeSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (parsed.data.current_password.length < 4 || parsed.data.current_password.startsWith('wrong')) {
      recordAudit('auth.password_change', null, {}, false);
      return err(403, 'forbidden', 'the current password is wrong');
    }
    if (parsed.data.new_password === parsed.data.current_password) return err(400, 'invalid_request', 'choose a new password, not the one you have now', undefined, 'new_password');
    const forced = user.must_change_password;
    user.must_change_password = false;
    recordAudit('auth.password_change', user.id, forced ? { forced: true } : {});
    return noContent();
  });

  // ---- two-factor ----
  router.post('/api/auth/totp/setup', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(TotpSetupRequestSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (parsed.data.current_password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong', undefined, 'current_password');
    if (user.totp_enabled) return err(409, 'conflict', 'two-factor authentication is already on; turn it off first');
    const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let secret = '';
    for (let i = 0; i < 32; i++) secret += B32[Math.floor(rng.next() * 32)];
    pendingTotp.set(user.id, secret);
    recordAudit('auth.totp_setup', user.id);
    const body: TotpSetup = { secret, otpauth_url: `otpauth://totp/Moon-Pie:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Moon-Pie&algorithm=SHA1&digits=6&period=30` };
    return json(body);
  });
  router.post('/api/auth/totp/enable', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const code = S(ctx.body['code']);
    if (!/^\d{6}$/.test(code)) return err(400, 'invalid_request', 'code: Invalid string: must match pattern /^\\d{6}$/', undefined, 'code');
    if (!pendingTotp.has(user.id)) return err(409, 'conflict', 'start two-factor setup first');
    if (code === '000000') return err(400, 'invalid_request', 'that code is not valid; check the clock on your device');
    pendingTotp.delete(user.id);
    user.totp_enabled = true;
    const codes = newBackupCodes(user);
    recordAudit('auth.totp_enable', user.id, { backup_codes: codes.length });
    return json({ backup_codes: codes } satisfies BackupCodes);
  });
  router.post('/api/auth/totp/disable', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const password = S(ctx.body['password']);
    if (!password) return err(400, 'invalid_request', 'password: Too small: expected string to have >=1 characters', undefined, 'password');
    if (password.length < 4 || password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong', undefined, 'current_password');
    // Like the server: the password alone does not turn the second factor off.
    const code = S(ctx.body['totp']) || S(ctx.body['backup_code']);
    if (user.totp_enabled && !code) return err(401, 'unauthorized', 'two-factor sign-in is on: also enter a current code from your authenticator app', undefined, 'totp');
    if (user.totp_enabled && code === '000000') return err(403, 'forbidden', 'that authenticator code is not right (or was used already); wait for the next one', undefined, 'totp');
    user.totp_enabled = false;
    user.backup_codes_left = 0;
    backupCodes.delete(user.id);
    recordAudit('auth.totp_disable', user.id);
    return noContent();
  });
  router.post('/api/auth/totp/backup-codes', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(BackupCodesRegenerateSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (!user.totp_enabled) return err(409, 'conflict', 'backup codes come with two-factor sign-in; turn it on first');
    if (parsed.data.password.length < 4 || parsed.data.password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong');
    const codes = newBackupCodes(user);
    recordAudit('auth.backup_codes_regenerate', user.id, { backup_codes: codes.length });
    return json({ backup_codes: codes } satisfies BackupCodes);
  });

  // ---- the recovery email ----
  router.post('/api/auth/email', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(EmailSetSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (!mailConfigured()) return err(409, 'conflict', `outgoing mail is not set up on this server, so no code can be sent (${mailProblems().join('; ')})`);
    if (user.email && user.email.toLowerCase() === parsed.data.email.toLowerCase()) return err(409, 'conflict', 'that is already your recovery email');
    if (parsed.data.current_password.length < 4 || parsed.data.current_password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong', undefined, 'current_password');
    if (user.totp_enabled && !parsed.data.totp) return err(401, 'unauthorized', 'two-factor sign-in is on: also enter a current code from your authenticator app', undefined, 'totp');
    const last = pendingEmail.get(user.id)?.at ?? 0;
    const wait = Math.ceil(last + 60 - now());
    if (wait > 0) return err(429, 'rate_limited', `a code was sent a moment ago; you can ask for another in ${wait} s`, { 'Retry-After': String(wait) });
    pendingEmail.set(user.id, { email: parsed.data.email, at: now() });
    mailState.last = { time: now(), ok: true, error: null };
    recordAudit('auth.email_code', user.id, { purpose: 'verify' });
    return json({ sent_to: parsed.data.email, expires_at: now() + 900, resend_after_s: 60 } satisfies EmailCodeSent);
  });
  router.post('/api/auth/email/verify', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(EmailVerifySchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const waiting = pendingEmail.get(user.id);
    if (!waiting) return err(400, 'invalid_request', 'there is no code waiting; ask for one first', undefined, parsed.data.code ? 'code' : 'token');
    if (parsed.data.code === 'ZZZZZZZZ' || parsed.data.token?.startsWith('bad')) return err(400, 'invalid_request', 'that code is not right; check the latest email', undefined, parsed.data.code ? 'code' : 'token');
    pendingEmail.delete(user.id);
    user.email = waiting.email;
    user.email_verified_at = now();
    recordAudit('auth.email_verified', user.id);
    return json(info(user));
  });
  router.delete('/api/auth/email', (ctx) => {
    const user = session();
    if (user instanceof Response) return user;
    const parsed = parseBody(EmailRemoveSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (parsed.data.password.length < 4 || parsed.data.password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong');
    user.email = null;
    user.email_verified_at = null;
    pendingEmail.delete(user.id);
    recordAudit('auth.email_removed', user.id);
    return noContent();
  });
  router.post('/api/auth/email/skip', () => {
    const user = session();
    if (user instanceof Response) return user;
    if (account(user).email_step === 'due') {
      if (mailConfigured()) return err(409, 'conflict', 'outgoing mail is set up on this server, so add a recovery email now (it takes a minute)');
      skipped.set(user.id, fingerprint());
      recordAudit('auth.email_step_postponed', user.id, { mail_configured: false });
    }
    return json(info(user));
  });

  // ---- account recovery (signed out) ----
  const findAccount = (login: string): User | undefined =>
    login.includes('@') ? users.find((u) => u.email?.toLowerCase() === login.toLowerCase() && u.email_verified_at) : users.find((u) => u.username === login);
  router.post('/api/auth/recover', (ctx) => {
    const parsed = parseBody(RecoverRequestSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const user = findAccount(parsed.data.login);
    if (user?.email && mailConfigured()) recoveryFor.set(user.id, now());
    recordAudit('auth.recover_requested', user?.id ?? null, {}, Boolean(user?.email), 'anonymous');
    return json({ status: 'accepted', message: 'If that account exists and has a verified recovery email, a code is on its way to it. It works once, for 15 minutes.' } satisfies RecoverAccepted, 202);
  });
  router.post('/api/auth/recover/complete', (ctx) => {
    const parsed = parseBody(RecoverCompleteSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const invalid = (): Response => err(400, 'invalid_request', 'that recovery code is not valid: it may be wrong, used up or expired. Ask for a new one.');
    // The demo token names nobody: it recovers the account that asked last.
    const user = body.token ? users.find((u) => recoveryFor.has(u.id)) : findAccount(body.login ?? '');
    if (!user || !recoveryFor.has(user.id) || body.code === 'ZZZZZZZZ' || body.token?.startsWith('bad')) return invalid();
    if (user.totp_enabled) {
      const cli = `moonpie-server reset-password --username ${user.username}`;
      if (!body.totp && !body.backup_code) return err(401, 'unauthorized', `this account has two-step sign-in: also enter a current code from your authenticator app or one of your backup codes. Lost both? The owner can reset the password on the server itself: ${cli}`, undefined, 'second_factor');
      const ok = body.totp ? body.totp !== '000000' : useBackup(user, body.backup_code ?? '');
      if (!ok) return err(401, 'unauthorized', `that authenticator or backup code is not right. Lost both? The owner can reset the password on the server itself: ${cli}`, undefined, 'second_factor');
    }
    recoveryFor.delete(user.id);
    user.must_change_password = false;
    if (mockState.user?.id === user.id) mockState.user = null;
    recordAudit('auth.recover_complete', user.id, {}, true, 'anonymous');
    return noContent();
  });

  // ---- outgoing mail (scope admin; the guard checks it) ----
  const mailStatus = (): MailStatus => {
    const mail = authMock.mail();
    return {
      enabled: mail?.enabled ?? false, configured: mailConfigured(), password_set: mailState.passwordSet, problems: mailProblems(), last: mailState.last,
      owners_without_email: users.filter((u) => u.role === 'owner' && !u.disabled && !u.email_verified_at).map((u) => u.username),
    };
  };
  router.get('/api/mail', () => json(mailStatus()));
  router.put('/api/mail/password', (ctx) => {
    const parsed = parseBody(MailPasswordSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    mailState.passwordSet = true;
    recordAudit('mail.password_set');
    return json(mailStatus());
  });
  router.delete('/api/mail/password', () => {
    mailState.passwordSet = false;
    recordAudit('mail.password_removed');
    return json(mailStatus());
  });
  router.post('/api/mail/test', (ctx) => {
    const parsed = parseBody(MailTestSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const to = parsed.data.to ?? mockState.user?.email ?? null;
    if (!to) return err(400, 'invalid_request', 'give an address to send the test to (to), or verify your recovery email first', undefined, 'to');
    if (!mailConfigured()) {
      mailState.last = { time: now(), ok: false, error: `outgoing mail is not set up: ${mailProblems().join('; ')}` };
      return err(502, 'upstream_error', `the test message could not be sent: outgoing mail is not set up: ${mailProblems().join('; ')}`);
    }
    mailState.last = { time: now(), ok: true, error: null };
    recordAudit('mail.test');
    return json({ sent_to: to, message_id: `<${rng.id(24)}@moonpie.example.com>` } satisfies MailTestResult);
  });

  // ---- users (scope admin; the guard checks it) ----
  /** Made-up usage, steady per account, so the Users page and Your account have numbers to show. */
  const usageOf = (id: string): UserUsage => {
    const seed = [...id].reduce((sum, c) => sum + c.charCodeAt(0), 0);
    return { month_tokens: (seed * 7919) % 900_000, day_jobs: seed % 12, running: id === 'usr_owner' ? 1 : 0 };
  };
  router.get('/api/auth/users', () => json({ users, usage: Object.fromEntries(users.map((u) => [u.id, usageOf(u.id)])) } satisfies UserList));
  router.patch('/api/auth/users/:id', (ctx) => {
    const parsed = parseBody(UserUpdateSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    const user = users.find((u) => u.id === ctx.params['id']);
    if (!user) return err(404, 'not_found', 'no such user');
    const owners = users.filter((u) => u.role === 'owner' && !u.disabled).length;
    if (user.role === 'owner' && !user.disabled && (body.disabled === true || (body.role && body.role !== 'owner')) && owners <= 1) {
      return err(409, 'conflict', 'this is the last enabled owner: make another account an owner first');
    }
    if (body.disabled === true && mockState.user?.id === user.id) return err(409, 'conflict', 'you cannot disable your own account');
    const before = user.access ?? defaultAccess(user.role);
    if (body.role) user.role = body.role;
    if (body.disabled !== undefined) {
      user.disabled = body.disabled;
      user.disabled_at = body.disabled ? now() : null;
      recordAudit(body.disabled ? 'user.disable' : 'user.enable', user.id, { username: user.username });
    }
    user.access = {
      priority: body.priority ?? before.priority,
      rank: body.rank ?? before.rank,
      limits: { ...before.limits, ...Object.fromEntries(Object.entries(body.limits ?? {}).filter(([, v]) => v !== undefined)) },
      models: body.models ?? before.models,
      scopes: user.role === 'owner' ? null : body.scopes !== undefined ? body.scopes : before.scopes,
    };
    if (body.role) recordAudit('user.role', user.id, { username: user.username, to: body.role });
    if (body.priority || body.rank !== undefined || body.limits || body.models || body.scopes !== undefined) recordAudit('user.access', user.id, { username: user.username });
    return json(user);
  });
  router.get('/api/auth/users/:id/impact', (ctx) => {
    const user = users.find((u) => u.id === ctx.params['id']);
    if (!user) return err(404, 'not_found', 'no such user');
    const owners = users.filter((u) => u.role === 'owner' && !u.disabled).length;
    return json({
      user_id: user.id, keys: { total: user.role === 'viewer' ? 0 : 2, enabled: user.role === 'viewer' ? 0 : 1 }, jobs: { active: usageOf(user.id).running, finished: usageOf(user.id).day_jobs * 3 },
      agent_sessions: user.role === 'operator' ? 3 : 0, schedules: 0, webhooks: 0, last_owner: user.role === 'owner' && !user.disabled && owners <= 1,
    } satisfies UserImpact);
  });
  router.post('/api/auth/users', (ctx) => {
    const parsed = parseBody(UserCreateSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const body = parsed.data;
    if (users.some((u) => u.username.toLowerCase() === body.username.toLowerCase())) return err(409, 'conflict', `a user named ${body.username} already exists`);
    const user = { ...mk(`usr_${rng.id(12)}`, body.username, body.role, false, 0, null), must_change_password: body.must_change_password };
    users.push(user);
    recordAudit('user.create', user.id, { username: user.username, role: user.role, must_change: user.must_change_password });
    return json(user);
  });
  router.post('/api/auth/users/:id/password', (ctx) => {
    const parsed = parseBody(AdminPasswordResetSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const user = users.find((u) => u.id === ctx.params['id']);
    if (!user) return err(404, 'not_found', 'no such user');
    user.must_change_password = parsed.data.must_change_password;
    if (mockState.user?.id === user.id) mockState.user = null;
    recordAudit('user.password_reset', user.id, { must_change: parsed.data.must_change_password });
    return noContent();
  });
  router.delete('/api/auth/users/:id', (ctx) => {
    const index = users.findIndex((u) => u.id === ctx.params['id']);
    const user = users[index];
    if (!user) return err(404, 'not_found', 'no such user');
    if (user.role === 'owner' && users.filter((u) => u.role === 'owner' && !u.disabled).length <= 1) return err(409, 'conflict', 'the last owner cannot be removed');
    users.splice(index, 1);
    if (mockState.user?.id === user.id) mockState.user = null;
    recordAudit('user.delete', user.id);
    return noContent();
  });

  // ---- first-run setup ----
  const allowed = (ctx: Ctx): boolean => !flags.setupToken || ctx.headers.get(HEADER_SETUP_TOKEN) === MOCK_SETUP_TOKEN;
  const setupGate = (ctx: Ctx): Response | null => {
    // Once setup is complete these routes do not exist.
    if (setup.complete) return err(404, 'not_found', 'not found');
    if (allowed(ctx)) return null;
    recordAudit('auth.setup_rejected', `${ctx.method} ${ctx.path}`, {}, false, 'anonymous');
    return err(403, 'forbidden', 'setup is only available from this machine, or with the setup token printed by the installer');
  };

  router.get('/api/setup/status', (ctx) => json({ setup_complete: setup.complete, allowed: !setup.complete && allowed(ctx) } satisfies SetupStatus));
  router.post('/api/setup/owner', (ctx) => {
    const denied = setupGate(ctx);
    if (denied) return denied;
    const parsed = parseBody(SetupOwnerSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    if (users.some((u) => u.role === 'owner')) return err(409, 'conflict', 'an owner already exists; sign in instead');
    const owner = mk(`usr_${rng.id(12)}`, parsed.data.username, 'owner', false, 0, null);
    users.push(owner);
    recordAudit('setup.owner_created', owner.id, { username: owner.username }, true, 'system');
    return json(signIn(owner));
  });
  router.post('/api/setup/complete', (ctx) => {
    const denied = setupGate(ctx);
    if (denied) return denied;
    if (!users.some((u) => u.role === 'owner')) return err(409, 'conflict', 'create the owner account first');
    setup.complete = true;
    recordAudit('setup.complete', null, {}, true, 'system');
    return json({ setup_complete: true, allowed: false } satisfies SetupStatus);
  });
}
