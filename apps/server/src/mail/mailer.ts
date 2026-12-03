import type { MailStatus, Settings } from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import { sha256Hex } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { buildMessage, type MailContent } from './message.js';
import { addressOf, sendSmtp, SmtpError, type SmtpOptions } from './smtp.js';

/** `secrets/smtp-password`: the SMTP password, sealed with the master key. */
export const SMTP_PASSWORD_SECRET = 'smtp-password';

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailError';
  }
}

/**
 * Outgoing mail from `settings.mail`, the password from `secrets/smtp-password`. Never logs an address, a code or a
 * message body; `last` keeps only when the last attempt was and the server's reason when it failed.
 */
export class Mailer {
  private lastAttempt: { time: number; ok: boolean; error: string | null } | null = null;

  constructor(
    private readonly settings: () => Settings,
    private readonly secrets: Secrets,
    /** Test hook: extra SMTP options (a CA for a self-signed test server). */
    private readonly smtpOverrides: Partial<SmtpOptions> = {},
  ) {}

  passwordSet(): boolean {
    return this.secrets.has(SMTP_PASSWORD_SECRET);
  }

  setPassword(password: string): void {
    this.secrets.write(SMTP_PASSWORD_SECRET, this.secrets.seal(password));
  }

  removePassword(): void {
    this.secrets.remove(SMTP_PASSWORD_SECRET);
  }

  private password(): string | null {
    const sealed = this.secrets.read(SMTP_PASSWORD_SECRET);
    if (!sealed) return null;
    try {
      return this.secrets.open(sealed);
    } catch {
      throw new MailError('secrets/smtp-password cannot be opened with this server\'s master key; set the SMTP password again (Settings → Mail, or moonpie-server mail-password)');
    }
  }

  /** What keeps mail from being sent; empty when it can be. */
  problems(): string[] {
    const mail = this.settings().mail;
    const problems: string[] = [];
    if (!mail.enabled) problems.push('outgoing mail is switched off (settings.mail.enabled)');
    if (!mail.host.trim()) problems.push('no SMTP server (settings.mail.host)');
    if (!mail.from.trim()) problems.push('no sender address (settings.mail.from)');
    else if (!/^[^\s@<>]+@[^\s@<>]+$/.test(addressOf(mail.from))) problems.push('the sender address (settings.mail.from) is not an email address');
    if (mail.username.trim() && !this.passwordSet()) problems.push('a user name is set but no SMTP password (secrets/smtp-password)');
    return problems;
  }

  configured(): boolean {
    return this.problems().length === 0;
  }

  /**
   * A short fingerprint of the delivery setup (server, port, account, sender), or `none` when mail is not configured.
   * An owner who postponed the recovery-email step did so for one fingerprint: setting mail up changes it.
   */
  fingerprint(): string {
    if (!this.configured()) return 'none';
    const mail = this.settings().mail;
    return sha256Hex([mail.host.trim().toLowerCase(), mail.port, mail.secure, mail.username.trim(), addressOf(mail.from).toLowerCase()].join('|')).slice(0, 16);
  }

  last(): { time: number; ok: boolean; error: string | null } | null {
    return this.lastAttempt;
  }

  status(ownersWithoutEmail: string[]): MailStatus {
    const problems = this.problems();
    return { enabled: this.settings().mail.enabled, configured: problems.length === 0, password_set: this.passwordSet(), problems, last: this.lastAttempt, owners_without_email: ownersWithoutEmail };
  }

  /** Send one message to one address. Throws `MailError` with a reason that is safe to show to an admin. */
  async send(to: string, content: MailContent): Promise<{ messageId: string }> {
    const problems = this.problems();
    if (problems.length) throw new MailError(`outgoing mail is not set up: ${problems.join('; ')}`);
    const mail = this.settings().mail;
    const built = buildMessage({ from: mail.from, to, replyTo: mail.reply_to.trim() || undefined, content });
    try {
      await sendSmtp(
        {
          host: mail.host.trim(),
          port: mail.port,
          secure: mail.secure,
          username: mail.username.trim() || undefined,
          password: mail.username.trim() ? (this.password() ?? '') : undefined,
          timeoutMs: mail.timeout_s * 1000,
          rejectUnauthorized: !mail.allow_invalid_cert,
          ...this.smtpOverrides,
        },
        { from: addressOf(mail.from), to: [addressOf(to)] },
        built.data,
      );
      this.lastAttempt = { time: nowS(), ok: true, error: null };
      return { messageId: built.messageId };
    } catch (error) {
      const reason = error instanceof SmtpError || error instanceof MailError ? error.message : errorMessage(error);
      this.lastAttempt = { time: nowS(), ok: false, error: reason.slice(0, 500) };
      throw new MailError(reason);
    }
  }
}
