/**
 * Ready-made `settings.mail` for common providers. A preset fills the server, port and encryption; the user name and
 * sender are the account's own address. Gmail and Microsoft 365 need an app password (Gmail: an account with
 * 2-step verification, then myaccount.google.com/apppasswords; Microsoft 365: SMTP AUTH allowed for the mailbox).
 */
import type { Settings } from '../../api';

export type MailSettings = Settings['mail'];
export type MailPresetId = 'gmail' | 'microsoft365' | 'generic';

export interface MailPreset {
  id: MailPresetId;
  label: string;
  hint: string;
  values: Partial<MailSettings>;
}

export const MAIL_PRESETS: readonly MailPreset[] = [
  { id: 'gmail', label: 'Gmail', hint: 'smtp.gmail.com, port 587, STARTTLS. Needs an app password.', values: { host: 'smtp.gmail.com', port: 587, secure: 'starttls' } },
  { id: 'microsoft365', label: 'Microsoft 365', hint: 'smtp.office365.com, port 587, STARTTLS. SMTP AUTH must be allowed for the mailbox.', values: { host: 'smtp.office365.com', port: 587, secure: 'starttls' } },
  { id: 'generic', label: 'Other SMTP server', hint: 'Your provider\'s server; usually port 587 with STARTTLS, or 465 with TLS.', values: { port: 587, secure: 'starttls' } },
];

/** One step of a setup guide: plain text, optionally a link to the provider's page that the step happens on. */
export interface GuideStep {
  text: string;
  link?: { href: string; label: string };
  /** Marks the step that sets `settings.mail.base_url`: the page offers to fill in its own address there. */
  baseUrl?: boolean;
}

export interface MailGuide {
  id: MailPresetId;
  intro: string;
  steps: GuideStep[];
  /** "It says X" → "do Y": the problems people actually run into. */
  trouble: { problem: string; fix: string }[];
}

const COMMON_END: GuideStep[] = [
  { text: 'Set Base URL (in SMTP server below) to the address people open Moon-Pie at, so links in emails work.', baseUrl: true },
  { text: 'Click Save at the bottom of the page.' },
  { text: 'Paste the password into the SMTP password card and click Store.' },
  { text: 'Send a test email. When it arrives, add a recovery email under Your account so a forgotten password can be reset by email.' },
];

export const MAIL_GUIDES: readonly MailGuide[] = [
  {
    id: 'gmail',
    intro: 'Gmail works with any Google account that has 2-Step Verification. Mail goes out from your own Gmail address.',
    steps: [
      { text: 'Make sure 2-Step Verification is on for the Google account. App passwords only exist once it is.', link: { href: 'https://myaccount.google.com/signinoptions/twosv', label: 'Google 2-Step Verification' } },
      { text: 'Create an app password. Google no longer lists this on the Security page: open the link, or type "App passwords" into the search box of your Google Account. Name it "Moon-Pie" and click Create.', link: { href: 'https://myaccount.google.com/apppasswords', label: 'Google app passwords' } },
      { text: 'Google shows a 16-letter password once. Copy it (the spaces do not matter). This, not your normal Google password, is the SMTP password.' },
      { text: 'Type your Gmail address in the box above and click Gmail. That fills the server, port, user name and sender.' },
      ...COMMON_END,
    ],
    trouble: [
      { problem: 'The app passwords page says "The setting you are looking for is not available for your account".', fix: '2-Step Verification is off, the account is in Google\'s Advanced Protection Program, or it is a work or school account whose admin turned app passwords off. Turn on 2-Step Verification, or use another provider.' },
      { problem: 'The test fails with "535 Username and Password not accepted".', fix: 'The normal Google password was used, or the app password was mistyped. Make a new app password and store it again.' },
      { problem: 'The test says it was sent but nothing arrives.', fix: 'Look in the spam folder, and check the "Send it to" address.' },
    ],
  },
  {
    id: 'microsoft365',
    intro: 'Microsoft 365 work and school mailboxes can send through smtp.office365.com, but only if the organisation still allows password sign-in for SMTP (SMTP AUTH). Microsoft is retiring that; if it is refused, use a mail relay service under Other SMTP server.',
    steps: [
      { text: 'An administrator turns on Authenticated SMTP for the mailbox: Microsoft 365 admin center → Users → Active users → the user → Mail → Manage email apps → Authenticated SMTP.', link: { href: 'https://admin.microsoft.com/', label: 'Microsoft 365 admin center' } },
      { text: 'If the account uses multi-factor sign-in, create an app password: Security info → Add sign-in method → App password. (Only offered when the organisation allows app passwords.)', link: { href: 'https://mysignins.microsoft.com/security-info', label: 'Microsoft security info' } },
      { text: 'Type the mailbox address in the box above and click Microsoft 365.' },
      ...COMMON_END,
    ],
    trouble: [
      { problem: 'The test fails with "535 5.7.139 Authentication unsuccessful, SmtpClientAuthentication is disabled".', fix: 'SMTP AUTH is off for the mailbox or the whole organisation (step 1), or Security defaults block it. Ask the administrator, or use a relay service.' },
      { problem: '"Authentication unsuccessful, basic authentication is disabled".', fix: 'Microsoft no longer accepts passwords for SMTP on this tenant. Use a relay service under Other SMTP server.' },
    ],
  },
  {
    id: 'generic',
    intro: 'Any provider that offers SMTP works. Mail relay services are the most reliable choice for a server; personal mailboxes usually need an app password.',
    steps: [
      { text: 'Find your provider\'s SMTP settings (search for "<provider> SMTP settings"). Common ones: iCloud smtp.mail.me.com:587, Fastmail smtp.fastmail.com:465, Zoho smtp.zoho.com:465, Brevo smtp-relay.brevo.com:587, Mailgun smtp.mailgun.org:587, SendGrid smtp.sendgrid.net:587 (user name "apikey").' },
      { text: 'Create an app password or SMTP key in the provider\'s account settings. Most providers do not accept the normal account password over SMTP.' },
      { text: 'Click Other SMTP server, then fill in Host, Port, Username and From below. Port 587 goes with STARTTLS, port 465 with TLS.' },
      { text: 'With a relay service, verify your sending domain there first (it gives you DNS records to add), and use an address on that domain as From.' },
      ...COMMON_END,
    ],
    trouble: [
      { problem: 'The test times out.', fix: 'The port is blocked or wrong. Many home internet connections block port 25; use 587 or 465.' },
      { problem: '"wrong version number" or a TLS error.', fix: 'Encryption does not match the port: 587 needs STARTTLS, 465 needs TLS.' },
      { problem: '"Sender address rejected".', fix: 'From must be an address the account is allowed to send as.' },
    ],
  },
];

/**
 * The changes a preset makes to the current mail settings: its server values, and for Gmail and Microsoft 365 the
 * account address as both user name and sender when one is given. Mail is switched on. Only keys that change are
 * returned (they are set one by one on the settings draft, which PATCHes changed leaves only).
 */
export function presetChanges(id: MailPresetId, current: Partial<MailSettings>, account = ''): Partial<MailSettings> {
  const preset = MAIL_PRESETS.find((p) => p.id === id);
  if (!preset) return {};
  const next: Partial<MailSettings> = { ...preset.values, enabled: true };
  const address = account.trim();
  if (address && id !== 'generic') {
    next.username = address;
    next.from = `Moon-Pie <${address}>`;
  }
  const out: Partial<MailSettings> = {};
  for (const [key, value] of Object.entries(next) as [keyof MailSettings, MailSettings[keyof MailSettings]][]) {
    if (current[key] !== value) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** Which preset the current settings match, if any. */
export function presetOf(current: Partial<MailSettings>): MailPresetId | null {
  const host = (current.host ?? '').trim().toLowerCase();
  if (host === 'smtp.gmail.com') return 'gmail';
  if (host === 'smtp.office365.com') return 'microsoft365';
  return host ? 'generic' : null;
}
