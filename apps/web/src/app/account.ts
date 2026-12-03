/**
 * What a signed-in user still has to do before the app is theirs (`SessionInfo.account`, see `AccountStateSchema`):
 * replace a password someone else chose (the server refuses every other route until then), then turn on two-factor
 * sign-in when `settings.auth.require_totp` asks for it (also enforced by the server), then, for an owner without a
 * verified recovery email, add one. A server older than these fields sends no `account`: nothing to do.
 */
import type { AccountState } from '../api';

export type AccountStep = 'password' | 'totp' | 'email';

export function pendingStep(account: AccountState | null | undefined): AccountStep | null {
  if (!account) return null;
  if (account.must_change_password === true) return 'password';
  if (account.totp_step === 'due') return 'totp';
  if (account.email_step === 'due') return 'email';
  return null;
}

/** Whether the "Skip until mail is set up" button may be offered: no mail on the server, or sending just failed. */
export function canSkipEmail(account: AccountState | null | undefined, sendFailed: boolean): boolean {
  return !account?.mail_configured || sendFailed;
}
