import type { SessionPrincipal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';

/**
 * Ask for the current password, and an authenticator code when two-factor is on, before an action on the account's
 * security or the whole server. Every try counts against the account's password confirmations
 * (`AccountLimits.PASSWORD_CONFIRMS_PER_15_MIN`, SEC-30) and a wrong one against the address's failures, so a stolen
 * session cannot test passwords at the request rate. A refusal is audited under `action`.
 */
export async function confirmIdentity(
  ctx: AppContext,
  rc: RouteContext,
  principal: SessionPrincipal,
  input: { password: string; totp?: string; backupCode?: string },
  action: string,
): Promise<void> {
  const refuse = (status: 401 | 403, message: string, param: string, reason: string): never => {
    ctx.limits.noteAuthFailure(rc.client.ip);
    ctx.audit.record({ action, actor: principal, target: principal.user.id, ip: rc.client.ip, ok: false, detail: { reason } });
    throw new ApiError(status, status === 401 ? 'unauthorized' : 'forbidden', message, { param });
  };
  const wait = ctx.accountLimits.confirm(principal.user.id);
  if (wait > 0) throw new ApiError(429, 'rate_limited', 'too many password confirmations for this account; wait a few minutes', { retryAfterS: wait });
  if (!(await ctx.users.checkPassword(principal.user.id, input.password))) refuse(403, 'the password is wrong', 'current_password', 'wrong_password');
  const second = ctx.users.checkSecondFactor(principal.user.id, { totp: input.totp, backupCode: input.backupCode });
  if (second === 'missing') {
    throw new ApiError(401, 'unauthorized', 'two-factor sign-in is on: also enter a current code from your authenticator app', { param: 'totp' });
  }
  if (second === 'invalid') refuse(403, 'that authenticator code is not right (or was used already); wait for the next one', 'totp', 'second_factor_invalid');
}
