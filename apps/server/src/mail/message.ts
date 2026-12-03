/**
 * Building the messages Moon-Pie sends: a MIME `multipart/alternative` of plain text and simple HTML, ASCII on the
 * wire (quoted-printable bodies, RFC 2047 headers), and the texts themselves. No remote images, no tracking: the
 * "logo" is the name set in type.
 */
import { randomBytes } from 'node:crypto';
import { EMAIL_CODE_TTL_MIN, formatEmailCode } from '@moonpie/shared';
import { addressOf } from './smtp.js';

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

/** A header value without line breaks, RFC 2047 encoded when it is not plain ASCII. */
export function headerValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(flat)) return flat;
  return `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`;
}

/** An address header (`Name <a@b>` or `a@b`), with a non-ASCII display name encoded. */
export function addressHeader(value: string): string {
  const flat = value.replace(/[\r\n]+/g, ' ').trim();
  const match = /^(.*?)\s*<([^<>]+)>$/.exec(flat);
  if (!match) return flat;
  const name = (match[1] ?? '').replace(/^"|"$/g, '').trim();
  if (!name) return `<${match[2]}>`;
  // eslint-disable-next-line no-control-regex
  const shown = /^[\x20-\x7e]*$/.test(name) ? `"${name.replace(/["\\]/g, '')}"` : headerValue(name);
  return `${shown} <${match[2]}>`;
}

/** Quoted-printable (RFC 2045 6.7) of UTF-8 text, CRLF line ends, lines of at most 76 characters. */
export function quotedPrintable(text: string): string {
  const out: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    let encoded = '';
    const bytes = Buffer.from(line, 'utf8');
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i] as number;
      const last = i === bytes.length - 1;
      const plain = (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
      encoded += plain ? String.fromCharCode(byte) : `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
    // Soft breaks: no line over 76 characters, never splitting an =XX escape.
    while (encoded.length > 76) {
      let cut = 75;
      const escape = encoded.lastIndexOf('=', cut);
      if (escape > cut - 3) cut = escape;
      out.push(`${encoded.slice(0, cut)}=`);
      encoded = encoded.slice(cut);
    }
    out.push(encoded);
  }
  return out.join('\r\n');
}

export interface BuiltMessage {
  data: string;
  messageId: string;
}

/** The whole message: headers, then the text and HTML alternatives. */
export function buildMessage(input: { from: string; to: string; replyTo?: string; content: MailContent; date?: Date }): BuiltMessage {
  const domain = addressOf(input.from).split('@')[1] ?? 'moonpie.localhost';
  const messageId = `<${randomBytes(12).toString('hex')}@${domain.replace(/[^A-Za-z0-9.-]/g, '')}>`;
  const boundary = `=_moonpie_${randomBytes(12).toString('hex')}`;
  const headers = [
    `From: ${addressHeader(input.from)}`,
    `To: ${addressHeader(input.to)}`,
    ...(input.replyTo ? [`Reply-To: ${addressHeader(input.replyTo)}`] : []),
    `Subject: ${headerValue(input.content.subject)}`,
    `Date: ${(input.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string): string =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: quoted-printable', '', quotedPrintable(body)].join('\r\n');
  const data = [...headers, '', 'This is a message in MIME format.', '', part('text/plain', input.content.text), part('text/html', input.content.html), `--${boundary}--`, ''].join('\r\n');
  return { data, messageId };
}

// ---- the texts ----

const escape = (value: string): string => value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** A simple branded HTML page: the name in type, one card, the code large. Inline styles only (mail clients). */
function page(title: string, blocks: string[]): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escape(title)}</title></head>
<body style="margin:0;padding:0;background:#f4f1fb;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1d1830">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;border:1px solid #e4def3">
<tr><td style="padding:22px 28px;background:#1b1530;border-radius:16px 16px 0 0">
<span style="font-size:22px;font-weight:700;color:#ffd98a;letter-spacing:0.3px">&#9790; Moon-Pie</span>
</td></tr>
<tr><td style="padding:28px">
${blocks.join('\n')}
</td></tr>
<tr><td style="padding:16px 28px 24px;font-size:12px;color:#6b6585;border-top:1px solid #eee9f8">Sent by your Moon-Pie server. This mailbox is not read; replies go nowhere unless your server set a Reply-To.</td></tr>
</table></td></tr></table></body></html>
`;
}

const para = (html: string): string => `<p style="margin:0 0 16px;font-size:15px;line-height:1.55">${html}</p>`;
const codeBlock = (code: string): string =>
  `<p style="margin:8px 0 20px;text-align:center"><span style="display:inline-block;padding:14px 22px;font-size:32px;font-weight:700;letter-spacing:8px;font-family:Menlo,Consolas,monospace;background:#f6f2ff;border:1px solid #d9cff5;border-radius:12px;color:#2a1f52">${escape(code)}</span></p>`;
const button = (href: string, label: string): string =>
  `<p style="margin:0 0 20px;text-align:center"><a href="${escape(href)}" style="display:inline-block;padding:12px 22px;background:#6f4ef2;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:600">${escape(label)}</a></p>`;
const small = (html: string): string => `<p style="margin:0 0 10px;font-size:13px;line-height:1.5;color:#5c5677">${html}</p>`;

/** The code that confirms a recovery address. */
export function verifyEmailMessage(input: { username: string; code: string; link: string | null; server: string }): MailContent {
  const minutes = EMAIL_CODE_TTL_MIN;
  // Shown as XXXX-XXXX; typed in either case, with or without the dash.
  const code = formatEmailCode(input.code);
  const subject = `Moon-Pie: your code is ${code}`;
  const text = [
    `Hello ${input.username},`,
    '',
    `Enter this code on ${input.server} to confirm this address as the recovery email of your Moon-Pie account:`,
    '',
    `    ${code}`,
    '',
    ...(input.link ? ['Or open this link while signed in:', input.link, ''] : []),
    `The code works once and for ${minutes} minutes.`,
    '',
    'Not you? Someone who is signed in to this Moon-Pie account typed your address. Ignore this message and the',
    'address is not added. If you own the account, sign in and change your password.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para(`Hello <b>${escape(input.username)}</b>,`),
    para(`Enter this code on <b>${escape(input.server)}</b> to confirm this address as the recovery email of your Moon-Pie account:`),
    codeBlock(code),
    ...(input.link ? [button(input.link, 'Confirm this address')] : []),
    small(`The code works once and for ${minutes} minutes.`),
    small('<b>Not you?</b> Someone who is signed in to this Moon-Pie account typed your address. Ignore this message and the address is not added. If you own the account, sign in and change your password.'),
  ]);
  return { subject, text, html };
}

/** The code that lets a user who forgot the password set a new one. */
export function recoveryMessage(input: { username: string; code: string; link: string | null; server: string; totp: boolean }): MailContent {
  const minutes = EMAIL_CODE_TTL_MIN;
  // Shown as XXXX-XXXX; typed in either case, with or without the dash.
  const code = formatEmailCode(input.code);
  const subject = `Moon-Pie account recovery code: ${code}`;
  const second = input.totp
    ? 'Your account has two-step sign-in, so you will also need a code from your authenticator app or one of your backup codes.'
    : null;
  const text = [
    `Hello ${input.username},`,
    '',
    `Someone asked to reset the password of your Moon-Pie account on ${input.server}. If it was you, enter this code on the "Forgot password" page:`,
    '',
    `    ${code}`,
    '',
    ...(input.link ? ['Or open this link:', input.link, ''] : []),
    `The code works once and for ${minutes} minutes.`,
    ...(second ? ['', second] : []),
    '',
    'Not you? Do nothing: your password stays as it is and the code expires on its own. Nobody can use it without',
    'access to this mailbox. If you get these messages without asking, tell the owner of the server.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para(`Hello <b>${escape(input.username)}</b>,`),
    para(`Someone asked to reset the password of your Moon-Pie account on <b>${escape(input.server)}</b>. If it was you, enter this code on the <i>Forgot password</i> page:`),
    codeBlock(code),
    ...(input.link ? [button(input.link, 'Choose a new password')] : []),
    small(`The code works once and for ${minutes} minutes.`),
    ...(second ? [small(escape(second))] : []),
    small('<b>Not you?</b> Do nothing: your password stays as it is and the code expires on its own. If you get these messages without asking, tell the owner of the server.'),
  ]);
  return { subject, text, html };
}

/** Sent after a password was reset by email recovery. */
export function passwordResetNotice(input: { username: string; server: string; when: Date; ip: string | null }): MailContent {
  const subject = 'Moon-Pie: your password was reset';
  const when = input.when.toUTCString();
  const text = [
    `Hello ${input.username},`,
    '',
    `The password of your Moon-Pie account on ${input.server} was reset with a recovery code at ${when}${input.ip ? ` from ${input.ip}` : ''}. Every session was signed out.`,
    '',
    'Not you? Someone has access to this mailbox. Change the mailbox password first, then ask the owner of the server',
    'to run `moonpie-server reset-password` on the machine.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para(`Hello <b>${escape(input.username)}</b>,`),
    para(`The password of your Moon-Pie account on <b>${escape(input.server)}</b> was reset with a recovery code at ${escape(when)}${input.ip ? ` from ${escape(input.ip)}` : ''}. Every session was signed out.`),
    small('<b>Not you?</b> Someone has access to this mailbox. Change the mailbox password first, then ask the owner of the server to run <code>moonpie-server reset-password</code> on the machine.'),
  ]);
  return { subject, text, html };
}

/** Sent to the old address when an account's recovery address is replaced. Names neither address in full. */
export function recoveryEmailChangedNotice(input: { username: string; server: string; when: Date; ip: string | null; holdHours: number }): MailContent {
  const subject = 'Moon-Pie: your recovery email was changed';
  const when = input.when.toUTCString();
  const text = [
    `Hello ${input.username},`,
    '',
    `The recovery email of your Moon-Pie account on ${input.server} was changed to another address at ${when}${input.ip ? ` from ${input.ip}` : ''}.`,
    `This address no longer receives recovery codes. For the next ${input.holdHours} hours the new one cannot be used to reset the password either.`,
    '',
    'Not you? Sign in and change your password now (that signs out every other session), then set the recovery email back.',
    'If you cannot sign in, ask the owner of the server to run `moonpie-server reset-password` on the machine.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para(`Hello <b>${escape(input.username)}</b>,`),
    para(`The recovery email of your Moon-Pie account on <b>${escape(input.server)}</b> was changed to another address at ${escape(when)}${input.ip ? ` from ${escape(input.ip)}` : ''}. This address no longer receives recovery codes. For the next ${input.holdHours} hours the new one cannot be used to reset the password either.`),
    small('<b>Not you?</b> Sign in and change your password now (that signs out every other session), then set the recovery email back. If you cannot sign in, ask the owner of the server to run <code>moonpie-server reset-password</code> on the machine.'),
  ]);
  return { subject, text, html };
}

/** Settings → Mail → Send test email. */
export function testMessage(input: { server: string; requestedBy: string }): MailContent {
  const subject = 'Moon-Pie test email';
  const text = [
    'Outgoing mail works.',
    '',
    `This test was sent by ${input.server} at the request of ${input.requestedBy}. Recovery and verification codes will`,
    'arrive the same way.',
    '',
    'Not expecting this? Someone with admin rights on that server typed your address. You can ignore it.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para('<b>Outgoing mail works.</b>'),
    para(`This test was sent by <b>${escape(input.server)}</b> at the request of ${escape(input.requestedBy)}. Recovery and verification codes will arrive the same way.`),
    small('Not expecting this? Someone with admin rights on that server typed your address. You can ignore it.'),
  ]);
  return { subject, text, html };
}

/** SEC-F03: sent when a user signs in from an address they have not signed in from before (`settings.auth.new_address_notice`). */
export function newAddressNotice(input: { username: string; server: string; when: Date; ip: string; userAgent: string | null; method: string }): MailContent {
  const subject = 'Moon-Pie: new sign-in to your account';
  const when = input.when.toUTCString();
  const agent = input.userAgent ? input.userAgent.slice(0, 160) : null;
  const text = [
    `Hello ${input.username},`,
    '',
    `Your Moon-Pie account on ${input.server} was signed in to at ${when} from ${input.ip}, an address it had not been used from before (${input.method}).`,
    ...(agent ? [`Browser: ${agent}`] : []),
    '',
    'Was it you? Then there is nothing to do.',
    'Not you? Sign in, change your password (that ends every other session) and look at Settings → Account → Sessions.',
    '',
    '- Moon-Pie',
  ].join('\n');
  const html = page(subject, [
    para(`Hello <b>${escape(input.username)}</b>,`),
    para(`Your Moon-Pie account on <b>${escape(input.server)}</b> was signed in to at ${escape(when)} from <b>${escape(input.ip)}</b>, an address it had not been used from before (${escape(input.method)}).`),
    ...(agent ? [small(`Browser: ${escape(agent)}`)] : []),
    small('<b>Not you?</b> Sign in, change your password (that ends every other session) and look at Settings → Account → Sessions.'),
  ]);
  return { subject, text, html };
}
