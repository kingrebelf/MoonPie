import type { AccountState, Settings, User } from '@moonpie/shared';
import type { Mailer } from '../mail/mailer.js';
import { SlidingWindowLimiter } from '../ratelimit/limiter.js';
import { rateSubject } from '../util/cidr.js';
import type { UserStore } from './users.js';

/** Does `settings.auth.require_totp` make this user turn on two-factor sign-in before using a session? */
export function totpRequired(rule: Settings['auth']['require_totp'], user: Pick<User, 'role' | 'totp_enabled'>): boolean {
  if (user.totp_enabled) return false;
  return rule === 'all' || (rule === 'owners' && user.role === 'owner');
}

/**
 * What the signed-in user still has to do (see `AccountStateSchema`). The password change and the two-factor
 * enrolment (`settings.auth.require_totp`) are enforced by the route guard; the recovery-email step is for the web UI to show, and never blocks a route: an owner is not locked out
 * because mail is missing.
 */
export function accountState(deps: { settings: () => Settings; users: UserStore; mailer: Mailer }, user: User): AccountState {
  const mailConfigured = deps.mailer.configured();
  let emailStep: AccountState['email_step'] = 'none';
  if (user.role === 'owner' && deps.settings().auth.require_owner_email && !user.email_verified_at) {
    // Postponed for this mail setup (none at all, or one that failed): asked again once mail is set up or changed.
    if (deps.users.emailPromptSkipped(user.id) !== deps.mailer.fingerprint()) emailStep = 'due';
  }
  const totpStep: AccountState['totp_step'] = totpRequired(deps.settings().auth.require_totp, user) ? 'due' : 'none';
  return { must_change_password: user.must_change_password, totp_step: totpStep, email_step: emailStep, mail_configured: mailConfigured };
}

const HOUR = 3_600_000;

/**
 * In-memory limits on the email and recovery routes, on top of the per-code attempt limit and the per-user counts
 * kept in the database (which survive a restart).
 */
export class AccountLimits {
  /** Email codes asked for from one address per hour (verification and recovery together). */
  static readonly SENDS_PER_IP_HOUR = 10;
  /** Verification codes one user may ask for per hour, and the wait between two. */
  static readonly VERIFY_SENDS_PER_USER_HOUR = 5;
  static readonly RESEND_COOLDOWN_S = 60;
  /** Recovery codes sent for one account per hour. More requests are answered the same way and send nothing. */
  static readonly RECOVERY_SENDS_PER_ACCOUNT_HOUR = 3;
  /**
   * Recovery codes sent for one account in 24 hours (counted since its last password change when that is more
   * recent). Above it nothing is sent (`throttled_day`) and the Monitor raises `recovery_flood`.
   */
  static readonly RECOVERY_SENDS_PER_ACCOUNT_DAY = 6;
  /** Wrong recovery codes (and second factors) for one account in 24 hours, from the database; above it every code is refused. */
  static readonly RECOVERY_FAILURES_PER_ACCOUNT_DAY = 30;
  /** Password confirmations (password change, TOTP setup and changes, backup codes, the recovery email) per user in 15 minutes. */
  static readonly PASSWORD_CONFIRMS_PER_15_MIN = 10;
  /** Code checks (verify, recovery completion) per user and per address in 15 minutes. */
  static readonly CHECKS_PER_15_MIN = 10;
  /** Test messages per hour per caller. */
  static readonly TESTS_PER_HOUR = 10;

  private readonly sendsByIp = new SlidingWindowLimiter(HOUR, 50_000);
  private readonly checksByUser = new SlidingWindowLimiter(15 * 60_000, 50_000);
  private readonly checksByIp = new SlidingWindowLimiter(15 * 60_000, 50_000);
  private readonly confirmsByUser = new SlidingWindowLimiter(15 * 60_000, 50_000);
  private readonly recoverRequestsByIp = new SlidingWindowLimiter(HOUR, 50_000);
  private readonly tests = new SlidingWindowLimiter(HOUR, 10_000);
  /** Users whose last code could not be delivered, and when: they may postpone the email step. */
  private readonly deliveryFailures = new Map<string, number>();

  /** Seconds to wait, or 0 (the attempt is counted). */
  send(ip: string): number {
    return this.take(this.sendsByIp, rateSubject(ip), AccountLimits.SENDS_PER_IP_HOUR);
  }

  recoverRequest(ip: string): number {
    return this.take(this.recoverRequestsByIp, rateSubject(ip), AccountLimits.SENDS_PER_IP_HOUR);
  }

  check(userId: string | null, ip: string): number {
    const byIp = this.take(this.checksByIp, rateSubject(ip), AccountLimits.CHECKS_PER_15_MIN * 2);
    if (byIp > 0) return byIp;
    return userId ? this.take(this.checksByUser, userId, AccountLimits.CHECKS_PER_15_MIN) : 0;
  }

  /** A signed-in user typing the current password to change something about the account. Counted whether right or wrong. */
  confirm(userId: string): number {
    return this.take(this.confirmsByUser, userId, AccountLimits.PASSWORD_CONFIRMS_PER_15_MIN);
  }

  test(subject: string): number {
    return this.take(this.tests, subject, AccountLimits.TESTS_PER_HOUR);
  }

  noteDeliveryFailure(userId: string): void {
    this.deliveryFailures.set(userId, Date.now());
    if (this.deliveryFailures.size > 10_000) this.deliveryFailures.clear();
  }

  /** The user's last code could not be sent, within the last hour. */
  deliveryFailedRecently(userId: string): boolean {
    const at = this.deliveryFailures.get(userId);
    return at !== undefined && Date.now() - at < HOUR;
  }

  clearDeliveryFailure(userId: string): void {
    this.deliveryFailures.delete(userId);
  }

  private take(limiter: SlidingWindowLimiter, subject: string, max: number): number {
    const decision = limiter.take(subject, max, 1, Date.now());
    return decision.allowed ? 0 : Math.max(1, decision.retryAfterS);
  }
}
