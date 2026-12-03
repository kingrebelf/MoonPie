import { z } from 'zod';
import {
  AdminPasswordResetSchema, BackupCodesRegenerateSchema, EmailRemoveSchema, EmailSetSchema, EmailVerifySchema, LoginRequestSchema, PasswordChangeSchema,
  PasskeyAssertionSchema, PasskeyRegisterOptionsSchema, PasskeyRegisterSchema, PasskeyRemoveSchema, RECOVERY_EMAIL_HOLD_H, RecoverCompleteSchema, RecoverRequestSchema, ROUTES, SESSION_COOKIE, TotpDisableSchema, TotpSetupRequestSchema, USER_PREFERENCES_MAX_BYTES, UserCreateSchema, UserDeleteSchema, UserPreferencesSchema, UserUpdateSchema,
  type AuthSession, type AuthSessionList, type BackupCodes, type EmailCodeSent, type Passkey, type PasskeyChallenge, type PasskeyList, type RecoverAccepted, type SessionInfo, type User, type UserImpact, type UserList, type UserPreferences, type UserUsage,
} from '@moonpie/shared';
import { accountState, AccountLimits } from '../auth/account.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { passkeyScopeOf, type PasskeyScope } from '../auth/passkeys.js';
import { sessionPublicId } from '../auth/sessions.js';
import type { CodeCheck } from '../auth/email-codes.js';
import type { SessionPrincipal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { sessionCookie } from '../http/security.js';
import { MailError } from '../mail/mailer.js';
import { newAddressNotice, passwordResetNotice, recoveryEmailChangedNotice, recoveryMessage, verifyEmailMessage } from '../mail/message.js';
import { nowS } from '../util/misc.js';
import { audit, param, parseBody, principalOf, query, requireOwnerSession } from './helpers.js';
import { confirmIdentity as confirmIdentityOf } from './confirm-identity.js';

/** The session answer: the user, the CSRF token, the expiry and what the user still has to do. */
export function sessionInfo(ctx: AppContext, user: User, csrf: string, expiresAt: number): SessionInfo {
  return { user, csrf, expires_at: expiresAt, account: accountState({ settings: () => ctx.config.settings, users: ctx.users, mailer: ctx.mailer }, user) };
}

/** Create a session for `user` and set its cookie on the response. */
export function openSession(ctx: AppContext, rc: RouteContext, user: User): SessionInfo {
  const settings = ctx.config.settings.auth;
  const userAgent = rc.req.headers['user-agent'];
  const { id, record } = ctx.sessions.create(user, settings.session_ttl_s, rc.client.ip, typeof userAgent === 'string' ? userAgent : null);
  const secure = settings.cookie_secure === 'always' || (settings.cookie_secure === 'auto' && rc.client.https);
  void rc.reply.header('Set-Cookie', sessionCookie(SESSION_COOKIE, id, settings.session_ttl_s, secure));
  return sessionInfo(ctx, user, record.csrf, record.expiresAt);
}

/**
 * An owner's account is changed only by a signed-in owner: an `admin` API key (a script, a CI job, a leaked token)
 * must not be able to take the owner's password, and with it the account, two-factor aside.
 */
function requireOwnerSessionFor(rc: RouteContext, target: Pick<User, 'role'>, what: string): void {
  if (target.role !== 'owner') return;
  requireOwnerSession(rc, `only a signed-in owner can ${what} an owner account; an API key cannot`);
}

/** Rows of `table` whose `column` is one of `values`; 0 when the table does not exist (its extension is off). */
function countWhere(ctx: AppContext, table: string, column: string, values: readonly string[]): number {
  if (values.length === 0) return 0;
  if (!ctx.db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) return 0;
  const columns = new Set(ctx.db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
  if (!columns.has(column)) return 0;
  return ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${values.map(() => '?').join(',')})`, ...values)?.n ?? 0;
}

/** Is self-service recovery on hold for this account, because its recovery address was set or changed lately? */
function recoveryHeld(user: User): boolean {
  return user.email_verified_at !== null && nowS() - user.email_verified_at < RECOVERY_EMAIL_HOLD_H * 3600;
}

/**
 * Where the per-account daily recovery counts start: 24 hours ago, or the account's last password change when that is
 * more recent (whoever set the password controls the account, so earlier requests and wrong guesses stop counting).
 */
function recoveryWindowStart(ctx: AppContext, userId: string): number {
  const changed = ctx.db.get<{ t: number | null }>('SELECT password_changed_at AS t FROM users WHERE id = ?', userId)?.t ?? 0;
  return Math.max(nowS() - 86_400, changed);
}

function sessionOf(rc: RouteContext): SessionPrincipal {
  const principal = principalOf(rc);
  if (principal.kind !== 'session') throw new ApiError(403, 'forbidden', 'this route needs a signed-in user');
  return principal;
}

function readPreferences(ctx: AppContext, userId: string): UserPreferences {
  const row = ctx.db.get<{ data: string }>('SELECT data FROM user_preferences WHERE user_id = ?', userId);
  if (!row) return { preferences: {} };
  try {
    const parsed: unknown = JSON.parse(row.data);
    return { preferences: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {} };
  } catch {
    return { preferences: {} };
  }
}

/**
 * Where links in emails point. `settings.mail.base_url` when set. Otherwise a verification link (asked for by a
 * signed-in user, from their own browser) uses the address the request came to; a recovery email (asked for by
 * anyone) gets no link at all, since a Host header can name any site.
 */
function linkBase(ctx: AppContext, rc: RouteContext | null): string | null {
  const configured = ctx.config.settings.mail.base_url.trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s/]+/.test(configured)) return configured;
  if (!rc) return null;
  const host = rc.req.headers.host;
  if (typeof host !== 'string' || !/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(host)) return null;
  return `${rc.client.https ? 'https' : 'http'}://${host}`;
}

/** How the server is named in an email: its public address when known. */
function serverName(ctx: AppContext, rc: RouteContext | null): string {
  const base = linkBase(ctx, rc);
  return base ? base.replace(/^https?:\/\//, '') : 'your Moon-Pie server';
}

const CODE_PROBLEM: Record<Exclude<CodeCheck, { ok: true }>['reason'], string> = {
  wrong: 'that code is not right; check the latest email',
  expired: 'that code has expired; ask for a new one',
  used: 'that code is no longer valid (it was used, or a newer one was sent); use the latest email or ask for a new code',
  none: 'there is no code waiting; ask for one first',
  too_many_attempts: 'too many wrong tries with that code; ask for a new one',
};

/** One answer for every failed recovery proof, so it does not reveal which accounts exist or have a code waiting. */
const RECOVERY_CODE_INVALID = 'that recovery code is not valid: it may be wrong, used up or expired. Ask for a new one.';

export function authRoutes(ctx: AppContext): RouteDef[] {
  const retry = (seconds: number, message: string): never => {
    throw new ApiError(429, 'rate_limited', message, { retryAfterS: seconds });
  };

  /** Find an account by user name, or by verified recovery address when `login` has an @. */
  const usageOf = (userId: string): UserUsage => ({
    month_tokens: ctx.usage.accountMonthTokens(userId),
    day_jobs: ctx.usage.accountDayJobs(userId),
    running: ctx.queue.runningOfAccount(userId),
  });

  const impactOf = (user: User): UserImpact => {
    const keyIds = ctx.keys.idsOfAccount(user.id);
    const keys = keyIds.map((keyId) => ctx.keys.get(keyId)).filter((key) => key !== null);
    let active = 0;
    for (const work of ctx.accountWork.values()) {
      try {
        active += work.count(user.id, keyIds);
      } catch {
        // Counted as none.
      }
    }
    const owners = [`user:${user.id}`, ...keyIds.map((keyId) => `key:${keyId}`)];
    const jobsTotal = ctx.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM jobs WHERE user_id = ?${keyIds.length ? ` OR key_id IN (${keyIds.map(() => '?').join(',')})` : ''}`,
      user.id,
      ...keyIds,
    )?.n ?? 0;
    return {
      user_id: user.id,
      keys: { total: keys.length, enabled: keys.filter((key) => key.enabled).length },
      jobs: { active, finished: Math.max(0, jobsTotal - active) },
      agent_sessions: countWhere(ctx, 'agent_sessions', 'owner', owners),
      schedules: countWhere(ctx, 'schedules', 'owner', owners),
      webhooks: countWhere(ctx, 'webhooks', 'owner', owners),
      last_owner: user.role === 'owner' && !user.disabled && ctx.users.enabledOwners() <= 1,
    };
  };

  const findAccount = (login: string): User | null => (login.includes('@') ? ctx.users.getByEmail(login) : ctx.users.getByUsername(login));

  /**
   * How a failed sign-in names the account in the audit log. Never the name as typed: people type a password into the
   * user-name field, and the log is readable more widely than the users table. An existing account is named by its
   * id; anything else by a keyed hash (`name:<16 hex>`, HMAC under the master key), so repeated guesses of one name
   * can still be told apart without the name being recoverable from the log or a copy of the database.
   */
  const loginTarget = (username: string): string => ctx.users.getByUsername(username)?.id ?? `name:${ctx.secrets.mac(`audit-login-name:${username}`).slice(0, 16)}`;

  /**
   * Password confirmations per user (`AccountLimits.PASSWORD_CONFIRMS_PER_15_MIN`), on top of the per-address count of
   * failures: a stolen session must not be able to test passwords at the request rate.
   */
  const confirmLimit = (principal: SessionPrincipal): void => {
    const wait = ctx.accountLimits.confirm(principal.user.id);
    if (wait > 0) retry(wait, 'too many password confirmations for this account; wait a few minutes');
  };

  /** Ask for the current password, and an authenticator code when two-factor is on, before a change to the account's security. */
  const confirmIdentity = (rc: RouteContext, principal: SessionPrincipal, input: { password: string; totp?: string; backupCode?: string }, action: string): Promise<void> =>
    confirmIdentityOf(ctx, rc, principal, input, action);

  /** Issue and send a recovery code. Runs after the answer was sent; failures are audited, never thrown. */
  const sendRecovery = async (user: User, rc: RouteContext): Promise<void> => {
    const email = user.email;
    if (!email) return;
    const issued = ctx.emailCodes.issue(user.id, 'recovery', email);
    const base = linkBase(ctx, null);
    const link = base ? `${base}/recover?token=${encodeURIComponent(issued.token)}` : null;
    try {
      await ctx.mailer.send(email, recoveryMessage({ username: user.username, code: issued.code, link, server: serverName(ctx, null), totp: user.totp_enabled }));
      ctx.audit.record({ action: 'auth.recover_code_sent', actor: null, target: user.id, ip: rc.client.ip });
    } catch {
      ctx.emailCodes.voidAll(user.id, 'recovery');
      ctx.audit.record({ action: 'auth.recover_code_sent', actor: null, target: user.id, ip: rc.client.ip, ok: false, detail: { reason: 'delivery_failed' } });
    }
  };

  /**
   * The end of every successful sign-in (password, or passkey alone): note the address, open the session, audit, and
   * (SEC-F03) tell the user by email when the address is new to the account.
   */
  const completeLogin = (rc: RouteContext, user: User, username: string, detail: Record<string, unknown>): SessionInfo => {
    const known = ctx.loginThrottle.knownAddress(username, rc.client.ip);
    ctx.loginThrottle.succeed(username, rc.client.ip);
    const info = openSession(ctx, rc, user);
    const actor = { kind: 'session' as const, user, sessionHash: '', csrf: '', expiresAt: 0 };
    const newAddress = known === false;
    ctx.audit.record({ action: 'auth.login', actor, ip: rc.client.ip, detail: { ...detail, ...(newAddress ? { new_address: true, role: user.role } : {}) } });
    if (newAddress && ctx.config.settings.auth.new_address_notice && user.email && user.email_verified_at !== null) {
      const userAgent = typeof rc.req.headers['user-agent'] === 'string' ? rc.req.headers['user-agent'] : null;
      const message = newAddressNotice({ username: user.username, server: serverName(ctx, null), when: new Date(), ip: rc.client.ip, userAgent, method: detail.method === 'passkey' ? 'passkey' : detail.second_factor ? `password and ${String(detail.second_factor).replace('_', ' ')}` : 'password' });
      void ctx.mailer.send(user.email, message).then(
        () => ctx.audit.record({ action: 'auth.new_address_notice', actor: 'system', target: user.id, ip: rc.client.ip }),
        () => ctx.audit.record({ action: 'auth.new_address_notice', actor: 'system', target: user.id, ip: rc.client.ip, ok: false, detail: { reason: 'delivery_failed' } }),
      );
    }
    return info;
  };

  return [
    {
      method: 'POST',
      path: ROUTES.authLogin,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: async (rc): Promise<SessionInfo> => {
        const body = parseBody(LoginRequestSchema, rc.req.body);
        const target = loginTarget(body.username);
        const fail = (status: number, code: ApiError['code'], message: string, reason: string, retryAfterS?: number): never => {
          ctx.audit.record({ action: 'auth.login_failed', actor: null, target, ip: rc.client.ip, ok: false, detail: { reason } });
          throw new ApiError(status, code, message, { retryAfterS });
        };
        const delay = ctx.loginThrottle.attemptDelay(rc.client.ip);
        if (delay > 0) fail(429, 'rate_limited', 'too many sign-in attempts from this address; wait a moment', 'ip_throttled', delay);
        const locked = ctx.loginThrottle.lockedFor(body.username, rc.client.ip);
        if (locked > 0) fail(429, 'locked_out', 'this account is locked after repeated failed sign-ins; try again later', 'locked', locked);

        // SEC-F04: a passkey after the password (in place of the authenticator code), bound to this page's host name.
        const passkeyScope = (): PasskeyScope => passkeyScopeOf(ctx.config.settings, rc.req.headers.host, rc.client.https);
        const passkeyRpId = (): string | null => {
          try {
            return passkeyScope().rpId;
          } catch {
            return null;
          }
        };
        const assertion = body.passkey;
        const result = await ctx.users.verifyCredentials(body.username, body.password, {
          totp: body.totp,
          backupCode: body.backup_code,
          passkey: assertion && ctx.passkeys.enabled() ? async (userId) => (await ctx.passkeys.verifyLogin(userId, passkeyScope(), assertion.challenge_id, assertion.response as unknown as AuthenticationResponseJSON)) === userId : undefined,
          passkeyEnrolled: (userId) => {
            const rpId = passkeyRpId();
            return rpId !== null && ctx.passkeys.enrolled(userId, rpId);
          },
        });
        if (!result.ok) {
          // A missing second factor is not a failed guess: the password was right. When the account has a passkey for
          // this host name, the answer carries the challenge for it (only now: the password proved who is asking).
          if (result.reason === 'totp_required' || result.reason === 'passkey_required') {
            const rpId = passkeyRpId();
            const challenge = result.userId && rpId !== null && ctx.passkeys.enrolled(result.userId, rpId) ? await ctx.passkeys.loginOptions(result.userId, passkeyScope()) : null;
            if (result.reason === 'passkey_required' && challenge) {
              throw new ApiError(401, 'passkey_required', 'confirm the sign-in with your passkey', { param: 'passkey', extra: { passkey: challenge } });
            }
            throw new ApiError(401, 'unauthorized', 'enter the 6-digit code from your authenticator app', { param: 'totp', ...(challenge ? { extra: { passkey: challenge } } : {}) });
          }
          const lockedNow = ctx.loginThrottle.fail(body.username, rc.client.ip);
          // A wrong password is a failed credential like a wrong key: it counts toward the per-address limit
          // (`settings.limits.ip_auth_failures_per_min`), on top of the sign-in throttle and the account lockout.
          ctx.limits.noteAuthFailure(rc.client.ip);
          if (lockedNow) ctx.audit.record({ action: 'auth.lockout', actor: null, target, ip: rc.client.ip, ok: false });
          // One message for every failure, so the answer does not reveal which usernames exist.
          return fail(401, 'unauthorized', 'wrong username, password or code', result.reason);
        }
        const info = completeLogin(rc, result.user, body.username, result.usedBackupCode ? { second_factor: 'backup_code' } : result.usedPasskey ? { second_factor: 'passkey' } : {});
        if (result.usedBackupCode) {
          const actor = { kind: 'session' as const, user: result.user, sessionHash: '', csrf: '', expiresAt: 0 };
          ctx.audit.record({ action: 'auth.backup_code_used', actor, target: result.user.id, ip: rc.client.ip, detail: { left: ctx.users.backupCodesLeft(result.user.id) } });
        }
        return info;
      },
    },
    {
      method: 'POST',
      path: ROUTES.authLogout,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: (rc) => {
        const principal = sessionOf(rc);
        ctx.sessions.destroy(principal.sessionHash);
        void rc.reply.header('Set-Cookie', sessionCookie(SESSION_COOKIE, '', 0, false));
        audit(ctx, rc, 'auth.logout', null);
      },
    },
    {
      method: 'GET',
      path: ROUTES.authMe,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: (rc): SessionInfo => {
        const principal = sessionOf(rc);
        return sessionInfo(ctx, principal.user, principal.csrf, principal.expiresAt);
      },
    },
    {
      method: 'POST',
      path: ROUTES.authPassword,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: async (rc) => {
        const principal = sessionOf(rc);
        const body = parseBody(PasswordChangeSchema, rc.req.body);
        confirmLimit(principal);
        if (!(await ctx.users.checkPassword(principal.user.id, body.current_password))) {
          ctx.limits.noteAuthFailure(rc.client.ip);
          ctx.audit.record({ action: 'auth.password_change', actor: principal, ip: rc.client.ip, ok: false });
          throw new ApiError(403, 'forbidden', 'the current password is wrong');
        }
        if (body.new_password === body.current_password) {
          throw new ApiError(400, 'invalid_request', 'choose a new password, not the one you have now', { param: 'new_password' });
        }
        const forced = principal.user.must_change_password;
        await ctx.users.setPassword(principal.user.id, body.new_password);
        // Every other session of this user ends: a stolen cookie does not survive a password change.
        ctx.sessions.destroyForUser(principal.user.id, principal.sessionHash);
        ctx.emailCodes.voidAll(principal.user.id, 'recovery');
        audit(ctx, rc, 'auth.password_change', principal.user.id, forced ? { forced: true } : {});
      },
    },
    {
      method: 'POST',
      path: ROUTES.authTotpSetup,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringTotpSetup: true,
      handler: async (rc) => {
        const principal = sessionOf(rc);
        // An authenticator enrolled with a stolen cookie would end the owner's other sessions and lock the owner out
        // of their own account: enrolling takes the password, like naming a recovery address.
        const { current_password: password } = parseBody(TotpSetupRequestSchema, rc.req.body);
        await confirmIdentity(rc, principal, { password }, 'auth.totp_setup');
        const setup = ctx.users.beginTotp(principal.user.id);
        audit(ctx, rc, 'auth.totp_setup', principal.user.id);
        return setup;
      },
    },
    {
      method: 'POST',
      path: ROUTES.authTotpEnable,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringTotpSetup: true,
      handler: (rc): BackupCodes => {
        const principal = sessionOf(rc);
        const { code } = parseBody(z.object({ code: z.string().regex(/^\d{6}$/) }), rc.req.body);
        const codes = ctx.users.enableTotp(principal.user.id, code);
        if (!codes) throw new ApiError(400, 'invalid_request', 'that code is not valid; check the clock on your device');
        // Turning two-factor on is often the answer to a suspicion: sessions signed in on the password alone end now.
        ctx.sessions.destroyForUser(principal.user.id, principal.sessionHash);
        audit(ctx, rc, 'auth.totp_enable', principal.user.id, { backup_codes: codes.length });
        return { backup_codes: codes };
      },
    },
    {
      method: 'POST',
      path: ROUTES.authTotpDisable,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: async (rc) => {
        const principal = sessionOf(rc);
        const body = parseBody(TotpDisableSchema, rc.req.body);
        // The password alone is not enough to drop the second factor: that would make it worth one stolen password.
        await confirmIdentity(rc, principal, { password: body.password, totp: body.totp, backupCode: body.backup_code }, 'auth.totp_disable');
        ctx.users.disableTotp(principal.user.id);
        audit(ctx, rc, 'auth.totp_disable', principal.user.id);
      },
    },
    {
      method: 'POST',
      path: ROUTES.authBackupCodes,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: async (rc): Promise<BackupCodes> => {
        const principal = sessionOf(rc);
        const { password } = parseBody(BackupCodesRegenerateSchema, rc.req.body);
        if (!principal.user.totp_enabled) throw new ApiError(409, 'conflict', 'backup codes come with two-factor sign-in; turn it on first');
        confirmLimit(principal);
        if (!(await ctx.users.checkPassword(principal.user.id, password))) {
          ctx.limits.noteAuthFailure(rc.client.ip);
          ctx.audit.record({ action: 'auth.backup_codes_regenerate', actor: principal, ip: rc.client.ip, ok: false });
          throw new ApiError(403, 'forbidden', 'the password is wrong');
        }
        const codes = ctx.users.regenerateBackupCodes(principal.user.id);
        audit(ctx, rc, 'auth.backup_codes_regenerate', principal.user.id, { backup_codes: codes.length });
        return { backup_codes: codes };
      },
    },

    // ---- the recovery email ----
    {
      method: 'POST',
      path: ROUTES.authEmail,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      handler: async (rc): Promise<EmailCodeSent> => {
        const principal = sessionOf(rc);
        const { email, current_password: password, totp } = parseBody(EmailSetSchema, rc.req.body);
        const user = principal.user;
        if (!ctx.mailer.configured()) {
          throw new ApiError(409, 'conflict', `outgoing mail is not set up on this server, so no code can be sent (${ctx.mailer.problems().join('; ')})`);
        }
        if (user.email && user.email.toLowerCase() === email.toLowerCase()) throw new ApiError(409, 'conflict', 'that is already your recovery email');
        const last = ctx.emailCodes.lastIssuedAt(user.id, 'email_verify');
        const wait = last === null ? 0 : Math.ceil(last + AccountLimits.RESEND_COOLDOWN_S - nowS());
        if (wait > 0) retry(wait, `a code was sent a moment ago; you can ask for another in ${wait} s`);
        if (ctx.emailCodes.countSince(user.id, 'email_verify', nowS() - 3600) >= AccountLimits.VERIFY_SENDS_PER_USER_HOUR) {
          retry(600, 'too many codes asked for in the last hour; try again later');
        }
        const ipWait = ctx.accountLimits.send(rc.client.ip);
        if (ipWait > 0) retry(ipWait, 'too many codes asked for from this address; try again later');
        // The recovery address can reset the password: naming one takes the password (and the app, with two-factor),
        // so a stolen session cookie cannot turn itself into a permanent way back in.
        await confirmIdentity(rc, principal, { password, totp }, 'auth.email_code');

        const issued = ctx.emailCodes.issue(user.id, 'email_verify', email);
        const base = linkBase(ctx, rc);
        const link = base ? `${base}/verify-email?token=${encodeURIComponent(issued.token)}` : null;
        try {
          await ctx.mailer.send(email, verifyEmailMessage({ username: user.username, code: issued.code, link, server: serverName(ctx, rc) }));
        } catch (error) {
          ctx.emailCodes.voidAll(user.id, 'email_verify');
          ctx.accountLimits.noteDeliveryFailure(user.id);
          ctx.audit.record({ action: 'auth.email_code', actor: principal, target: user.id, ip: rc.client.ip, ok: false, detail: { purpose: 'verify', reason: 'delivery_failed' } });
          throw new ApiError(502, 'upstream_error', `the code could not be sent: ${error instanceof MailError ? error.message : 'the mail server failed'}`);
        }
        ctx.accountLimits.clearDeliveryFailure(user.id);
        audit(ctx, rc, 'auth.email_code', user.id, { purpose: 'verify' });
        return { sent_to: email, expires_at: issued.expiresAt, resend_after_s: AccountLimits.RESEND_COOLDOWN_S };
      },
    },
    {
      method: 'POST',
      path: ROUTES.authEmailVerify,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      handler: (rc): SessionInfo => {
        const principal = sessionOf(rc);
        const body = parseBody(EmailVerifySchema, rc.req.body);
        const wait = ctx.accountLimits.check(principal.user.id, rc.client.ip);
        if (wait > 0) retry(wait, 'too many tries; wait a few minutes');
        let check = body.code ? ctx.emailCodes.checkCode(principal.user.id, 'email_verify', body.code) : ctx.emailCodes.checkToken('email_verify', body.token ?? '');
        // A link opened while signed in as someone else proves nothing for this account.
        if (check.ok && check.code.userId !== principal.user.id) check = { ok: false, reason: 'none' };
        if (!check.ok) {
          ctx.audit.record({ action: 'auth.email_verify', actor: principal, target: principal.user.id, ip: rc.client.ip, ok: false, detail: { reason: check.reason } });
          throw new ApiError(400, 'invalid_request', CODE_PROBLEM[check.reason], { param: body.code ? 'code' : 'token' });
        }
        const previous = ctx.users.get(principal.user.id)?.email ?? null;
        ctx.users.setVerifiedEmail(principal.user.id, check.code.email);
        ctx.emailCodes.consume(check.code.id);
        // A recovery code sent to the old address must not outlive the change.
        ctx.emailCodes.voidAll(principal.user.id, 'recovery');
        const changed = previous !== null && previous.toLowerCase() !== check.code.email.trim().toLowerCase();
        audit(ctx, rc, 'auth.email_verified', principal.user.id, { changed });
        if (changed) {
          // Tell the old mailbox, so a change nobody asked for does not go unnoticed. Best effort, after the answer.
          const notice = recoveryEmailChangedNotice({ username: principal.user.username, server: serverName(ctx, null), when: new Date(), ip: rc.client.ip, holdHours: RECOVERY_EMAIL_HOLD_H });
          setImmediate(() => {
            ctx.mailer.send(previous, notice).catch(() => undefined);
          });
        }
        return sessionInfo(ctx, ctx.users.get(principal.user.id) as User, principal.csrf, principal.expiresAt);
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.authEmail,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      handler: async (rc) => {
        const principal = sessionOf(rc);
        const { password } = parseBody(EmailRemoveSchema, rc.req.body);
        confirmLimit(principal);
        if (!(await ctx.users.checkPassword(principal.user.id, password))) {
          ctx.limits.noteAuthFailure(rc.client.ip);
          ctx.audit.record({ action: 'auth.email_removed', actor: principal, ip: rc.client.ip, ok: false });
          throw new ApiError(403, 'forbidden', 'the password is wrong');
        }
        ctx.users.removeEmail(principal.user.id);
        ctx.emailCodes.voidAll(principal.user.id);
        audit(ctx, rc, 'auth.email_removed', principal.user.id);
      },
    },
    {
      method: 'POST',
      path: ROUTES.authEmailSkip,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      handler: (rc): SessionInfo => {
        const principal = sessionOf(rc);
        const state = accountState({ settings: () => ctx.config.settings, users: ctx.users, mailer: ctx.mailer }, principal.user);
        if (state.email_step === 'due') {
          // Never lock an owner out over mail: postponing is allowed while mail is not set up, or after a send failed.
          if (ctx.mailer.configured() && !ctx.accountLimits.deliveryFailedRecently(principal.user.id)) {
            throw new ApiError(409, 'conflict', 'outgoing mail is set up on this server, so add a recovery email now (it takes a minute)');
          }
          ctx.users.skipEmailPrompt(principal.user.id, ctx.mailer.fingerprint());
          audit(ctx, rc, 'auth.email_step_postponed', principal.user.id, { mail_configured: ctx.mailer.configured() });
        }
        return sessionInfo(ctx, principal.user, principal.csrf, principal.expiresAt);
      },
    },

    // ---- account recovery (signed out) ----
    {
      method: 'POST',
      path: ROUTES.authRecover,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: (rc): RecoverAccepted => {
        const { login } = parseBody(RecoverRequestSchema, rc.req.body);
        const wait = ctx.accountLimits.recoverRequest(rc.client.ip);
        if (wait > 0) retry(wait, 'too many recovery requests from this address; try again later');
        const user = findAccount(login);
        let outcome = 'no_account';
        if (user && !user.disabled && user.email) {
          outcome = 'sent';
          const last = ctx.emailCodes.lastIssuedAt(user.id, 'recovery');
          if (!ctx.mailer.configured()) outcome = 'mail_not_configured';
          // A freshly set address may be an intruder's: it cannot reset the password until the hold is over.
          else if (recoveryHeld(user)) outcome = 'email_recently_changed';
          else if (last !== null && nowS() - last < AccountLimits.RESEND_COOLDOWN_S) outcome = 'cooldown';
          else if (ctx.emailCodes.countSince(user.id, 'recovery', nowS() - 3600) >= AccountLimits.RECOVERY_SENDS_PER_ACCOUNT_HOUR) outcome = 'throttled';
          // A daily ceiling as well: someone requesting codes all day for an account is guessing, not recovering. The
          // audit entry raises the Monitor's `recovery_flood`.
          else if (ctx.emailCodes.countSince(user.id, 'recovery', recoveryWindowStart(ctx, user.id)) >= AccountLimits.RECOVERY_SENDS_PER_ACCOUNT_DAY) outcome = 'throttled_day';
          // Sent after the answer: the time it takes must not tell whether the account exists.
          if (outcome === 'sent') setImmediate(() => void sendRecovery(user, rc));
        } else if (user) outcome = 'no_email';
        // The login is never recorded (it can be an email address); the account id is, when there is one.
        ctx.audit.record({ action: 'auth.recover_requested', actor: null, target: user?.id ?? null, ip: rc.client.ip, ok: outcome === 'sent', detail: { outcome } });
        void rc.reply.code(202);
        return { status: 'accepted', message: 'If that account exists and has a verified recovery email, a code is on its way to it. It works once, for 15 minutes.' };
      },
    },
    {
      method: 'POST',
      path: ROUTES.authRecoverComplete,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: async (rc) => {
        const body = parseBody(RecoverCompleteSchema, rc.req.body);
        const wait = ctx.accountLimits.check(null, rc.client.ip);
        if (wait > 0) retry(wait, 'too many tries from this address; wait a few minutes');
        const refuse = (reason: string, target: string | null): never => {
          ctx.audit.record({ action: 'auth.recover_failed', actor: null, target, ip: rc.client.ip, ok: false, detail: { reason } });
          ctx.limits.noteAuthFailure(rc.client.ip);
          throw new ApiError(400, 'invalid_request', RECOVERY_CODE_INVALID);
        };
        let check: CodeCheck;
        if (body.token) check = ctx.emailCodes.checkToken('recovery', body.token);
        else {
          const account = findAccount(body.login ?? '');
          if (!account) check = { ok: false, reason: 'none' };
          // Wrong guesses are counted in the database per account over a day, so neither new codes nor a restart
          // give a guesser a fresh budget.
          else if (ctx.emailCodes.failuresSince(account.id, 'recovery', recoveryWindowStart(ctx, account.id)) >= AccountLimits.RECOVERY_FAILURES_PER_ACCOUNT_DAY) {
            return refuse('too_many_attempts_day', account.id);
          } else check = ctx.emailCodes.checkCode(account.id, 'recovery', body.code ?? '');
        }
        if (!check.ok) return refuse(check.reason, null);
        const user = ctx.users.get(check.code.userId);
        if (!user || user.disabled) return refuse('disabled', check.code.userId);
        if (recoveryHeld(user)) return refuse('email_recently_changed', user.id);
        if (ctx.accountLimits.check(user.id, rc.client.ip) > 0) retry(60, 'too many tries; wait a few minutes');

        // The email alone does not reset an account with two-factor sign-in: that also takes the app or a backup code.
        const second = ctx.users.checkSecondFactor(user.id, { totp: body.totp, backupCode: body.backup_code });
        const cli = `moonpie-server reset-password --username ${user.username}`;
        if (second === 'missing') {
          ctx.audit.record({ action: 'auth.recover_failed', actor: null, target: user.id, ip: rc.client.ip, ok: false, detail: { reason: 'second_factor_missing' } });
          throw new ApiError(401, 'unauthorized', `this account has two-step sign-in: also enter a current code from your authenticator app or one of your backup codes. Lost both? The owner can reset the password on the server itself: ${cli}`, { param: 'second_factor' });
        }
        if (second === 'invalid') {
          ctx.emailCodes.strike(check.code.id);
          ctx.limits.noteAuthFailure(rc.client.ip);
          ctx.audit.record({ action: 'auth.recover_failed', actor: null, target: user.id, ip: rc.client.ip, ok: false, detail: { reason: 'second_factor_invalid' } });
          throw new ApiError(401, 'unauthorized', `that authenticator or backup code is not right. Lost both? The owner can reset the password on the server itself: ${cli}`, { param: 'second_factor' });
        }
        if (!ctx.emailCodes.consume(check.code.id)) return refuse('used', user.id);
        await ctx.users.setPassword(user.id, body.new_password);
        ctx.sessions.destroyForUser(user.id);
        ctx.emailCodes.voidAll(user.id);
        ctx.loginThrottle.succeed(user.username, rc.client.ip);
        ctx.audit.record({ action: 'auth.recover_complete', actor: null, target: user.id, ip: rc.client.ip, detail: { second_factor: second } });
        if (second === 'backup_code') ctx.audit.record({ action: 'auth.backup_code_used', actor: null, target: user.id, ip: rc.client.ip, detail: { left: ctx.users.backupCodesLeft(user.id), during: 'recovery' } });
        // Tell the mailbox, so a reset nobody asked for does not go unnoticed. Best effort.
        if (user.email) {
          const email = user.email;
          setImmediate(() => {
            ctx.mailer.send(email, passwordResetNotice({ username: user.username, server: serverName(ctx, null), when: new Date(), ip: rc.client.ip })).catch(() => undefined);
          });
        }
      },
    },

    // ---- the user's own preferences (theme and the like): opaque to the server, any role ----
    {
      method: 'GET',
      path: ROUTES.authPreferences,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: (rc): UserPreferences => readPreferences(ctx, sessionOf(rc).user.id),
    },
    {
      method: 'PUT',
      path: ROUTES.authPreferences,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      bodyLimit: USER_PREFERENCES_MAX_BYTES * 2,
      handler: (rc): UserPreferences => {
        const principal = sessionOf(rc);
        const { preferences } = parseBody(UserPreferencesSchema, rc.req.body);
        const data = JSON.stringify(preferences);
        if (Buffer.byteLength(data) > USER_PREFERENCES_MAX_BYTES) {
          throw new ApiError(413, 'payload_too_large', `preferences are limited to ${USER_PREFERENCES_MAX_BYTES} bytes of JSON`);
        }
        ctx.db.run(
          'INSERT INTO user_preferences (user_id, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
          principal.user.id,
          data,
          Date.now() / 1000,
        );
        return { preferences };
      },
    },
    // ---------------------------------------------------------------- sessions (SEC-F03)
    {
      method: 'GET',
      path: ROUTES.authSessions,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: (rc): AuthSessionList => {
        const principal = sessionOf(rc);
        const all = query(rc, 'all') === '1' || query(rc, 'all') === 'true';
        if (all && principal.user.role !== 'owner') throw new ApiError(403, 'forbidden', 'only an owner can list every user\'s sessions');
        const names = new Map<string, string>();
        const sessions: AuthSession[] = ctx.sessions.list(all ? null : principal.user.id).map(({ hash, ...session }) => {
          let username: string | undefined;
          if (all) {
            username = names.get(session.user_id) ?? ctx.users.get(session.user_id)?.username ?? '?';
            names.set(session.user_id, username);
          }
          return { ...session, ...(username !== undefined ? { username } : {}), current: hash === principal.sessionHash };
        });
        return { sessions, idle_s: ctx.config.settings.auth.session_idle_s };
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.authSession,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: (rc) => {
        const principal = sessionOf(rc);
        const id = param(rc, 'id');
        // An owner may end anyone's session; everyone else only their own. Another user's session is "not found".
        const candidates = ctx.sessions.list(principal.user.role === 'owner' ? null : principal.user.id);
        const session = candidates.find((entry) => entry.id === id);
        if (!session) throw new ApiError(404, 'not_found', 'no such session');
        ctx.sessions.destroy(session.hash);
        if (session.hash === principal.sessionHash) void rc.reply.header('Set-Cookie', sessionCookie(SESSION_COOKIE, '', 0, false));
        audit(ctx, rc, 'auth.session_revoke', session.user_id, { session: sessionPublicId(session.hash), own: session.user_id === principal.user.id });
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.authSessions,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringPasswordChange: true,
      duringTotpSetup: true,
      handler: (rc) => {
        // Every session of this user except the one making the request ("sign out everywhere else").
        const principal = sessionOf(rc);
        const ended = ctx.sessions.list(principal.user.id).filter((entry) => entry.hash !== principal.sessionHash).length;
        ctx.sessions.destroyForUser(principal.user.id, principal.sessionHash);
        audit(ctx, rc, 'auth.session_revoke_others', principal.user.id, { ended });
        return { ended };
      },
    },
    // ---------------------------------------------------------------- passkeys (SEC-F04)
    {
      method: 'GET',
      path: ROUTES.authPasskeys,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringTotpSetup: true,
      handler: (rc): PasskeyList => ({ passkeys: ctx.passkeys.list(sessionOf(rc).user.id), mode: ctx.passkeys.mode() }),
    },
    {
      method: 'POST',
      path: ROUTES.authPasskeyRegisterOptions,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringTotpSetup: true,
      handler: async (rc): Promise<PasskeyChallenge> => {
        const principal = sessionOf(rc);
        const body = parseBody(PasskeyRegisterOptionsSchema, rc.req.body);
        if (!ctx.passkeys.enabled()) throw new ApiError(403, 'forbidden', 'passkeys are turned off on this server (settings.auth.passkeys)');
        await confirmIdentity(rc, principal, { password: body.current_password, totp: body.totp, backupCode: body.backup_code }, 'auth.passkey_register');
        const scope = passkeyScopeOf(ctx.config.settings, rc.req.headers.host, rc.client.https);
        return (await ctx.passkeys.registrationOptions(principal.user, scope, serverName(ctx, rc))) as unknown as PasskeyChallenge;
      },
    },
    {
      method: 'POST',
      path: ROUTES.authPasskeyRegister,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      duringTotpSetup: true,
      handler: async (rc): Promise<Passkey> => {
        const principal = sessionOf(rc);
        const body = parseBody(PasskeyRegisterSchema, rc.req.body);
        const scope = passkeyScopeOf(ctx.config.settings, rc.req.headers.host, rc.client.https);
        const passkey = await ctx.passkeys.register(principal.user, scope, body.challenge_id, body.name, body.response as unknown as RegistrationResponseJSON);
        audit(ctx, rc, 'auth.passkey_register', principal.user.id, { passkey: passkey.id.slice(0, 16), name: passkey.name, rp_id: passkey.rp_id });
        return passkey;
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.authPasskey,
      profiles: ADMIN_PROFILES,
      auth: 'session',
      handler: async (rc) => {
        const principal = sessionOf(rc);
        const body = parseBody(PasskeyRemoveSchema, rc.req.body);
        await confirmIdentity(rc, principal, { password: body.current_password, totp: body.totp, backupCode: body.backup_code }, 'auth.passkey_remove');
        const removed = ctx.passkeys.remove(principal.user.id, param(rc, 'id'));
        audit(ctx, rc, 'auth.passkey_remove', principal.user.id, { passkey: removed.id.slice(0, 16), name: removed.name });
      },
    },
    {
      method: 'POST',
      path: ROUTES.authPasskeyLoginOptions,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: async (rc): Promise<PasskeyChallenge> => {
        if (ctx.passkeys.mode() !== 'passwordless') throw new ApiError(403, 'forbidden', 'signing in with a passkey alone is turned off on this server (settings.auth.passkeys)');
        const delay = ctx.loginThrottle.attemptDelay(rc.client.ip);
        if (delay > 0) throw new ApiError(429, 'rate_limited', 'too many sign-in attempts from this address; wait a moment', { retryAfterS: delay });
        const scope = passkeyScopeOf(ctx.config.settings, rc.req.headers.host, rc.client.https);
        return (await ctx.passkeys.loginOptions(null, scope)) as unknown as PasskeyChallenge;
      },
    },
    {
      method: 'POST',
      path: ROUTES.authPasskeyLogin,
      profiles: ADMIN_PROFILES,
      auth: 'public',
      handler: async (rc): Promise<SessionInfo> => {
        if (ctx.passkeys.mode() !== 'passwordless') throw new ApiError(403, 'forbidden', 'signing in with a passkey alone is turned off on this server (settings.auth.passkeys)');
        const body = parseBody(PasskeyAssertionSchema, rc.req.body);
        const fail = (reason: string, target: string | null = null): never => {
          ctx.limits.noteAuthFailure(rc.client.ip);
          ctx.audit.record({ action: 'auth.login_failed', actor: null, target, ip: rc.client.ip, ok: false, detail: { reason, method: 'passkey' } });
          throw new ApiError(401, 'unauthorized', 'that passkey did not sign you in');
        };
        const delay = ctx.loginThrottle.attemptDelay(rc.client.ip);
        if (delay > 0) throw new ApiError(429, 'rate_limited', 'too many sign-in attempts from this address; wait a moment', { retryAfterS: delay });
        const scope = passkeyScopeOf(ctx.config.settings, rc.req.headers.host, rc.client.https);
        const userId = await ctx.passkeys.verifyLogin(null, scope, body.challenge_id, body.response as unknown as AuthenticationResponseJSON);
        if (!userId) return fail('passkey_invalid');
        const user = ctx.users.get(userId);
        if (!user || user.disabled) return fail('disabled', userId);
        if (ctx.loginThrottle.lockedFor(user.username, rc.client.ip) > 0) return fail('locked', userId);
        // Roles not named in `passkey_passwordless_roles` use their passkey after the password only.
        if (!ctx.config.settings.auth.passkey_passwordless_roles.includes(user.role)) return fail('role_not_passwordless', userId);
        ctx.db.run('UPDATE users SET last_login_at = ? WHERE id = ?', nowS(), user.id);
        return completeLogin(rc, user, user.username, { method: 'passkey' });
      },
    },
    {
      method: 'GET',
      path: ROUTES.users,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: (): UserList => {
        const users = ctx.users.list();
        const usage: NonNullable<UserList['usage']> = {};
        for (const user of users) usage[user.id] = usageOf(user.id);
        return { users, usage };
      },
    },
    {
      method: 'PATCH',
      path: ROUTES.user,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: (rc) => {
        const id = param(rc, 'id');
        const body = parseBody(UserUpdateSchema, rc.req.body);
        const target = ctx.users.get(id);
        if (!target) throw new ApiError(404, 'not_found', 'no such user');
        // An owner account, and making anyone an owner, are an owner's alone: an `admin` key must not raise itself.
        requireOwnerSessionFor(rc, target, 'change');
        if (body.role) requireOwnerSessionFor(rc, { role: body.role }, 'make');
        const principal = principalOf(rc);
        if (principal.kind === 'session' && principal.user.id === id && body.disabled === true) {
          throw new ApiError(409, 'conflict', 'you cannot disable your own account');
        }
        const { user, changes } = ctx.users.update(id, body);
        if (changes.disabled && user.disabled) {
          // Signed out everywhere at once; its keys stop with it (`creator_disabled`), and work again when enabled.
          ctx.sessions.destroyForUser(id);
          ctx.emailCodes.voidAll(id);
        }
        if (changes.role) audit(ctx, rc, 'user.role', id, { username: user.username, from: changes.role[0], to: changes.role[1] });
        if (changes.disabled) audit(ctx, rc, user.disabled ? 'user.disable' : 'user.enable', id, { username: user.username });
        const access: Record<string, unknown> = {};
        for (const field of ['priority', 'rank', 'limits', 'models', 'scopes'] as const) {
          const change = changes[field];
          if (change) access[field] = { from: change[0], to: change[1] };
        }
        if (Object.keys(access).length) audit(ctx, rc, 'user.access', id, { username: user.username, ...access });
        return user;
      },
    },
    {
      method: 'GET',
      path: ROUTES.userImpact,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: (rc): UserImpact => {
        const id = param(rc, 'id');
        const target = ctx.users.get(id);
        if (!target) throw new ApiError(404, 'not_found', 'no such user');
        return impactOf(target);
      },
    },
    {
      method: 'POST',
      path: ROUTES.users,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: async (rc) => {
        const body = parseBody(UserCreateSchema, rc.req.body);
        // An `admin` key must not mint itself an owner account (and with it everything an owner session can do).
        requireOwnerSessionFor(rc, body, 'create');
        // The admin chose this password, so the new user replaces it at first sign-in (unless the admin says otherwise).
        const user = await ctx.users.create(body.username, body.password, body.role, { mustChangePassword: body.must_change_password });
        audit(ctx, rc, 'user.create', user.id, { username: user.username, role: user.role, must_change: user.must_change_password });
        return user;
      },
    },
    {
      method: 'POST',
      path: ROUTES.userPassword,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: async (rc) => {
        const id = param(rc, 'id');
        const body = parseBody(AdminPasswordResetSchema, rc.req.body);
        const target = ctx.users.get(id);
        if (!target) throw new ApiError(404, 'not_found', 'no such user');
        requireOwnerSessionFor(rc, target, 'reset the password of');
        await ctx.users.setPassword(id, body.new_password, { mustChange: body.must_change_password });
        ctx.sessions.destroyForUser(id);
        ctx.emailCodes.voidAll(id);
        audit(ctx, rc, 'user.password_reset', id, { must_change: body.must_change_password });
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.user,
      profiles: ADMIN_PROFILES,
      auth: { scope: 'admin' },
      handler: (rc) => {
        const id = param(rc, 'id');
        const body = parseBody(UserDeleteSchema, rc.req.body);
        const target = ctx.users.get(id);
        if (target) requireOwnerSessionFor(rc, target, 'remove');
        const principal = principalOf(rc);
        if (principal.kind === 'session' && principal.user.id === id) throw new ApiError(409, 'conflict', 'you cannot delete your own account');
        const keyIds = target ? ctx.keys.idsOfAccount(id) : [];
        ctx.users.delete(id);
        // The keys stopped working with the account (`creator_removed`); remove them too when asked.
        let keysDeleted = 0;
        if (body.delete_keys || query(rc, 'delete_keys') === 'true') {
          for (const keyId of keyIds) {
            try {
              ctx.keys.delete(keyId);
              keysDeleted += 1;
            } catch {
              // Already gone.
            }
          }
        }
        let jobsCancelled = 0;
        for (const [area, work] of ctx.accountWork) {
          try {
            jobsCancelled += work.cancel(id, keyIds);
          } catch (error) {
            ctx.log.warn({ err: error, area }, 'could not stop the work of a deleted account');
          }
        }
        audit(ctx, rc, 'user.delete', id, { username: target?.username ?? null, keys: keyIds.length, keys_deleted: keysDeleted, work_cancelled: jobsCancelled });
      },
    },
  ];
}
