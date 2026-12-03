import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { buildMessage, headerValue, quotedPrintable, recoveryMessage, verifyEmailMessage } from '../../src/mail/message.js';
import { addressOf, dotStuff, plainTextTarget, sendSmtp, SmtpError, type SmtpOptions } from '../../src/mail/smtp.js';
import { decodeMessage, selfSignedCert, startFakeSmtp, type FakeSmtp } from '../fake-smtp.mjs';
import { freePort } from '../helpers.js';

const pem = selfSignedCert();
const servers: FakeSmtp[] = [];
afterAll(async () => {
  for (const server of servers) await server.close();
});

async function fake(options: Parameters<typeof startFakeSmtp>[0] = {}): Promise<FakeSmtp> {
  const server = await startFakeSmtp({ port: await freePort(), cert: pem, ...options });
  servers.push(server);
  return server;
}

const AUTH = { username: 'mailer@example.com', password: 'app-password-123' };
const message = (subject = 'Hello') => buildMessage({ from: 'Moon-Pie <moonpie@example.com>', to: 'owner@example.com', content: { subject, text: 'Code:\n\n    123456\n', html: '<p>123456</p>' } }).data;
const envelope = { from: 'moonpie@example.com', to: ['owner@example.com'] };
const base = (server: FakeSmtp, extra: Partial<SmtpOptions> = {}): SmtpOptions => ({
  host: '127.0.0.1', port: server.port, secure: 'starttls', username: AUTH.username, password: AUTH.password, timeoutMs: 3000, rejectUnauthorized: true, ca: pem.cert, ...extra,
});

describe('the SMTP client', () => {
  it('refuses to upgrade when plaintext arrived after the STARTTLS 220 (SEC-36)', async () => {
    const server = createNetServer((socket) => {
      socket.write('220 fake ESMTP\r\n');
      socket.on('data', (chunk) => {
        const line = chunk.toString('latin1');
        if (line.startsWith('EHLO')) socket.write('250-fake\r\n250 STARTTLS\r\n');
        else if (line.startsWith('STARTTLS')) socket.write('220 go ahead\r\n250 injected by a man in the middle\r\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      const sent = sendSmtp({ host: '127.0.0.1', port, secure: 'starttls', username: '', password: '', timeoutMs: 3000, rejectUnauthorized: true }, envelope, message());
      await expect(sent).rejects.toThrow(/after agreeing to STARTTLS/);
    } finally {
      server.close();
    }
  });

  it('STARTTLS with a verified certificate and AUTH PLAIN', async () => {
    const server = await fake({ tls: 'starttls', auth: AUTH });
    await sendSmtp(base(server), envelope, message());
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]).toMatchObject({ from: 'moonpie@example.com', to: ['owner@example.com'], auth: AUTH.username, tls: true });
    expect(decodeMessage(server.messages[0]!.data).text).toContain('123456');
  });

  it('AUTH LOGIN when PLAIN is not offered', async () => {
    const server = await fake({ tls: 'starttls', auth: AUTH, authMethods: ['LOGIN'] });
    await sendSmtp(base(server), envelope, message());
    expect(server.messages[0]?.auth).toBe(AUTH.username);
  });

  it('implicit TLS (port 465 style)', async () => {
    const server = await fake({ tls: 'tls', auth: AUTH });
    await sendSmtp(base(server, { secure: 'tls' }), envelope, message());
    expect(server.messages[0]?.tls).toBe(true);
  });

  it('plain text without AUTH for a local relay', async () => {
    const server = await fake({ tls: 'none', auth: null });
    await sendSmtp(base(server, { secure: 'none', username: undefined, password: undefined }), envelope, message());
    expect(server.messages[0]).toMatchObject({ tls: false, auth: null });
  });

  it('refuses to go on in clear when STARTTLS was asked for and is not offered', async () => {
    const server = await fake({ tls: 'none', auth: AUTH });
    await expect(sendSmtp(base(server), envelope, message())).rejects.toThrow(/does not offer STARTTLS/);
    expect(server.messages).toHaveLength(0);
  });

  it('refuses a self-signed certificate unless told to accept it', async () => {
    const server = await fake({ tls: 'starttls', auth: AUTH });
    await expect(sendSmtp(base(server, { ca: undefined }), envelope, message())).rejects.toThrow(/TLS handshake .* failed/);
    await sendSmtp(base(server, { ca: undefined, rejectUnauthorized: false }), envelope, message());
    expect(server.messages).toHaveLength(1);
  });

  it('reports a wrong password with the server reply', async () => {
    const server = await fake({ tls: 'starttls', auth: AUTH });
    const error = await sendSmtp(base(server, { password: 'wrong' }), envelope, message()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SmtpError);
    expect((error as SmtpError).code).toBe(535);
    expect((error as Error).message).not.toContain('wrong');
    expect(server.sessions.authFailures).toBe(1);
  });

  it('times out on a server that never answers', async () => {
    const server = await fake({ tls: 'none', silent: true });
    const started = Date.now();
    await expect(sendSmtp(base(server, { secure: 'none', timeoutMs: 400 }), envelope, message())).rejects.toThrow(/did not answer within/);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('fails cleanly when nothing listens', async () => {
    const port = await freePort();
    await expect(sendSmtp({ ...base({ port } as FakeSmtp), secure: 'none' }, envelope, message())).rejects.toThrow(/could not connect/);
  });

  it('reports a refused recipient and refuses addresses that could inject commands', async () => {
    const server = await fake({ tls: 'starttls', auth: AUTH, rejectRecipient: (to) => to.startsWith('nobody') });
    await expect(sendSmtp(base(server), { from: envelope.from, to: ['nobody@example.com'] }, message())).rejects.toThrow(/refused the recipient/);
    await expect(sendSmtp(base(server), { from: envelope.from, to: ['a@b.example>\r\nRCPT TO:<c@d.example'] }, message())).rejects.toThrow(/not a usable email address/);
  });

  it('dot-stuffs lines that begin with a dot, and the server gets them back intact', async () => {
    const server = await fake({ tls: 'none', auth: null });
    const data = 'Subject: dots\r\n\r\n.leading dot\r\n..two\r\n.\r\nend';
    await sendSmtp(base(server, { secure: 'none', username: undefined }), envelope, data);
    expect(server.messages[0]?.data).toBe(data);
    expect(dotStuff('.a\n.b')).toBe('..a\r\n..b');
  });
});

describe('encryption none', () => {
  it('connects only to a relay on loopback or a private network, by the address it checked', async () => {
    expect(await plainTextTarget('127.0.0.1')).toBe('127.0.0.1');
    expect(await plainTextTarget('relay.lan', async () => ['192.168.1.20'])).toBe('192.168.1.20');
    expect(await plainTextTarget('::1')).toBe('::1');
    await expect(plainTextTarget('smtp.gmail.com', async () => ['142.250.1.108'])).rejects.toThrow(/public address \(142\.250\.1\.108\)/);
    // One public answer among private ones is enough to refuse (no rebinding between check and connect).
    await expect(plainTextTarget('mixed.example', async () => ['10.0.0.5', '8.8.8.8'])).rejects.toThrow(SmtpError);
    await expect(plainTextTarget('8.8.8.8')).rejects.toThrow(/choose "starttls"/);
    await expect(plainTextTarget('nowhere.invalid', async () => { throw new Error('ENOTFOUND'); })).rejects.toThrow(/could not resolve/);
  });

  it('refuses to send to a public host in clear text before connecting', async () => {
    const options: SmtpOptions = { host: 'smtp.example.com', port: 25, secure: 'none', timeoutMs: 2000, rejectUnauthorized: true, ...AUTH, resolve: async () => ['93.184.216.34'] };
    await expect(sendSmtp(options, { from: 'moonpie@example.com', to: ['owner@example.com'] }, message())).rejects.toThrow(/public address/);
  });
});

describe('messages', () => {
  it('quoted-printable keeps lines short, encodes non-ASCII and =, and decodes back', () => {
    const text = `Grüße = ${'x'.repeat(120)} ☾\ntrailing space `;
    const encoded = quotedPrintable(text);
    for (const line of encoded.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76);
    // eslint-disable-next-line no-control-regex
    expect(/^[\x20-\x7e\r\n]*$/.test(encoded)).toBe(true);
    const built = buildMessage({ from: 'a@b.example', to: 'c@d.example', content: { subject: 's', text, html: '<p></p>' } });
    expect(decodeMessage(built.data).text.replace(/\r\n/g, '\n')).toBe(text);
  });

  it('headers never carry a line break, and non-ASCII is encoded', () => {
    expect(headerValue('a\r\nBcc: x@y.example')).toBe('a Bcc: x@y.example');
    expect(headerValue('Mondkuchen ☾')).toMatch(/^=\?UTF-8\?B\?/);
    const built = buildMessage({ from: 'Mond Küche <m@b.example>', to: 'c@d.example', content: { subject: 'Hi\nBcc: evil@x.example', text: 't', html: 'h' } });
    const { headers } = decodeMessage(built.data);
    expect(headers.bcc).toBeUndefined();
    expect(headers.from).toMatch(/^=\?UTF-8\?B\?.*\?= <m@b\.example>$/);
    expect(addressOf('Moon-Pie <moonpie@example.com>')).toBe('moonpie@example.com');
  });

  it('the code emails: subject with the code, the code alone on a line, plain text and HTML, no remote images', () => {
    const verify = verifyEmailMessage({ username: 'owner', code: '042917', link: 'https://ai.example.com/verify-email?token=abc', server: 'ai.example.com' });
    expect(verify.subject).toContain('042917');
    expect(verify.text).toMatch(/^ {4}042917$/m);
    expect(verify.text).toMatch(/Not you\?/);
    expect(verify.html).toContain('042917');
    expect(verify.html).not.toMatch(/<img|src=|url\(/i);
    const recovery = recoveryMessage({ username: 'owner', code: '000001', link: null, server: 'ai.example.com', totp: true });
    expect(recovery.text).toMatch(/authenticator app or one of your backup codes/);
    expect(recovery.text).not.toContain('token=');
    // A user name is shown, never executed.
    expect(verifyEmailMessage({ username: '<script>', code: '1', link: null, server: 's' }).html).not.toContain('<script>');
  });
});
