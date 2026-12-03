/**
 * A small SMTP client (RFC 5321) on `node:net` and `node:tls`: implicit TLS (port 465), STARTTLS (587, required
 * when asked for: a server that does not offer it is refused rather than spoken to in clear), or plain text for a
 * relay on this machine; AUTH PLAIN or LOGIN; a timeout on the connection and on every reply. One message per
 * connection, which is all Moon-Pie sends (a code, a test).
 *
 * No dependency: what is needed is a few hundred lines, and the passwords and codes it carries stay in code this
 * repository can read in one sitting.
 */
import { lookup } from 'node:dns/promises';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { isPublicAddress } from '../util/cidr.js';

export interface SmtpOptions {
  host: string;
  port: number;
  secure: 'starttls' | 'tls' | 'none';
  /** For tests: how a host name is resolved for `none`. */
  resolve?: (host: string) => Promise<string[]>;
  username?: string;
  password?: string;
  /** For the connection and for each reply. */
  timeoutMs: number;
  /** False accepts a certificate that does not verify (a self-signed relay). */
  rejectUnauthorized: boolean;
  /** The name given in EHLO. */
  clientName?: string;
  /** Extra CA certificates (PEM), for tests with a self-signed server that is still verified. */
  ca?: string | Buffer;
}

export interface SmtpEnvelope {
  from: string;
  to: string[];
}

export class SmtpError extends Error {
  constructor(
    message: string,
    /** The reply code when the server refused something; null for a network or protocol failure. */
    readonly code: number | null = null,
  ) {
    super(message);
    this.name = 'SmtpError';
  }
}

interface Reply {
  code: number;
  lines: string[];
}

class Connection {
  private buffer = '';
  private lines: string[] = [];
  private waiter: { resolve: (reply: Reply) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null = null;
  private failure: Error | null = null;
  private readonly onData = (chunk: Buffer): void => this.receive(chunk.toString('latin1'));
  private readonly onError = (error: Error): void => this.fail(new SmtpError(`connection to the mail server failed: ${error.message}`));
  private readonly onClose = (): void => this.fail(new SmtpError('the mail server closed the connection'));

  constructor(
    public socket: Socket | TLSSocket,
    private readonly timeoutMs: number,
  ) {
    this.attach(socket);
  }

  private attach(socket: Socket | TLSSocket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  private detach(socket: Socket | TLSSocket): void {
    socket.off('data', this.onData);
    socket.off('error', this.onError);
    socket.off('close', this.onClose);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    if (this.waiter) {
      clearTimeout(this.waiter.timer);
      this.waiter.reject(this.failure);
      this.waiter = null;
    }
  }

  private receive(text: string): void {
    this.buffer += text;
    if (this.buffer.length > 1_000_000) return this.fail(new SmtpError('the mail server sent an oversized reply'));
    let at: number;
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).replace(/\r$/, '');
      this.buffer = this.buffer.slice(at + 1);
      this.lines.push(line);
      if (/^\d{3}(?: |$)/.test(line)) this.settle();
    }
  }

  private settle(): void {
    if (!this.waiter) return;
    const lines = this.lines;
    this.lines = [];
    const last = lines[lines.length - 1] ?? '';
    const waiter = this.waiter;
    this.waiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve({ code: Number(last.slice(0, 3)), lines: lines.map((line) => line.slice(4)) });
  }

  /** The next complete reply (a multi-line one included). */
  reply(): Promise<Reply> {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new SmtpError(`the mail server did not answer within ${Math.round(this.timeoutMs / 1000)} s`));
        this.socket.destroy();
      }, this.timeoutMs);
      this.waiter = { resolve, reject, timer };
      // A reply that arrived before anyone asked for it.
      if (this.lines.length && /^\d{3}(?: |$)/.test(this.lines[this.lines.length - 1] ?? '')) this.settle();
    });
  }

  write(text: string): void {
    this.socket.write(text, 'latin1');
  }

  async command(line: string, expect: number[], what: string): Promise<Reply> {
    this.write(`${line}\r\n`);
    const reply = await this.reply();
    if (!expect.includes(reply.code)) throw new SmtpError(`the mail server refused ${what}: ${reply.code} ${reply.lines.join(' ').slice(0, 300)}`, reply.code);
    return reply;
  }

  /** Swap the plain socket for a TLS one on the same connection (STARTTLS). */
  async upgrade(options: SmtpOptions): Promise<void> {
    // Anything that arrived after the 220 but before the handshake was sent in the clear: a man in the middle can
    // inject it to put the replies out of step (SEC-36). Refuse instead of reading it as the first TLS reply.
    if (this.buffer || this.lines.length) throw new SmtpError('the mail server sent data after agreeing to STARTTLS; the connection was not upgraded');
    this.buffer = '';
    this.lines = [];
    const plain = this.socket;
    this.detach(plain);
    const secured = await new Promise<TLSSocket>((resolve, reject) => {
      const socket = tlsConnect({ socket: plain as Socket, servername: isIp(options.host) ? undefined : options.host, rejectUnauthorized: options.rejectUnauthorized, ca: options.ca, minVersion: 'TLSv1.2' });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new SmtpError('the TLS handshake with the mail server timed out'));
      }, options.timeoutMs);
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(new SmtpError(`the TLS handshake with the mail server failed: ${error.message}`));
      });
    });
    this.socket = secured;
    this.attach(secured);
  }

  close(): void {
    this.detach(this.socket);
    this.socket.on('error', () => undefined);
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 1000).unref();
  }
}

/**
 * `secure: none` sends the password and every code in clear text, so it is for a relay on this machine or the local
 * network only: the host must resolve to loopback or private addresses alone (the address checked is the one
 * connected to, so a DNS answer cannot change in between). A public address is refused before anything is sent.
 */
export async function plainTextTarget(host: string, resolve: (host: string) => Promise<string[]> = async (name) => (await lookup(name, { all: true, verbatim: true })).map((entry) => entry.address)): Promise<string> {
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch (error) {
    throw new SmtpError(`could not resolve ${host}: ${(error as Error).message}`);
  }
  const target = addresses[0];
  if (!target) throw new SmtpError(`could not resolve ${host}`);
  const exposed = addresses.find((address) => isPublicAddress(address));
  if (exposed) {
    throw new SmtpError(`encryption "none" is only for a relay on this machine or your local network, and ${host} is a public address (${exposed}); choose "starttls" (port 587) or "tls" (port 465)`);
  }
  return target;
}

async function open(options: SmtpOptions): Promise<Socket | TLSSocket> {
  const address = options.secure === 'none' ? await plainTextTarget(options.host, options.resolve) : options.host;
  return new Promise((resolve, reject) => {
    const socket: Socket | TLSSocket =
      options.secure === 'tls'
        ? tlsConnect({ host: options.host, port: options.port, servername: isIp(options.host) ? undefined : options.host, rejectUnauthorized: options.rejectUnauthorized, ca: options.ca, minVersion: 'TLSv1.2' })
        : netConnect({ host: address, port: options.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new SmtpError(`could not connect to ${options.host}:${options.port} within ${Math.round(options.timeoutMs / 1000)} s`));
    }, options.timeoutMs);
    socket.once(options.secure === 'tls' ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(new SmtpError(`could not connect to ${options.host}:${options.port}: ${error.message}`));
    });
  });
}

function isIp(host: string): boolean {
  return /^[\d.]+$/.test(host) || host.includes(':');
}

/** The EHLO extensions, upper-cased keyword to its parameters. */
function extensions(reply: Reply): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of reply.lines.slice(1)) {
    const [keyword = '', ...rest] = line.trim().split(/\s+/);
    if (keyword) map.set(keyword.toUpperCase(), rest.join(' ').toUpperCase());
  }
  return map;
}

/** `Name <a@b>` or `a@b` to `a@b`. */
export function addressOf(value: string): string {
  const match = /<([^<>\s]+)>\s*$/.exec(value);
  return (match?.[1] ?? value).trim();
}

/** Lines beginning with a dot get another one (RFC 5321 4.5.2); line ends become CRLF. */
export function dotStuff(data: string): string {
  return data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

/**
 * Deliver one message: `data` is the whole RFC 5322 message (headers, blank line, body). Returns the server's last
 * reply to the message (it usually holds the queue id).
 */
export async function sendSmtp(options: SmtpOptions, envelope: SmtpEnvelope, data: string): Promise<{ response: string }> {
  for (const address of [envelope.from, ...envelope.to]) {
    if (/[\r\n<>]/.test(address) || !/^[^\s@]+@[^\s@]+$/.test(address)) throw new SmtpError(`not a usable email address: ${JSON.stringify(address).slice(0, 80)}`);
  }
  const conn = new Connection(await open(options), options.timeoutMs);
  try {
    const greeting = await conn.reply();
    if (greeting.code !== 220) throw new SmtpError(`the mail server did not greet: ${greeting.code} ${greeting.lines.join(' ').slice(0, 200)}`, greeting.code);
    const name = options.clientName ?? 'moonpie.localhost';
    let ehlo = await conn.command(`EHLO ${name}`, [250], 'EHLO');
    let caps = extensions(ehlo);
    if (options.secure === 'starttls') {
      if (!caps.has('STARTTLS')) throw new SmtpError('the mail server does not offer STARTTLS; choose "tls" (port 465) or ask for STARTTLS on this port');
      await conn.command('STARTTLS', [220], 'STARTTLS');
      await conn.upgrade(options);
      ehlo = await conn.command(`EHLO ${name}`, [250], 'EHLO after STARTTLS');
      caps = extensions(ehlo);
    }
    if (options.username) {
      const methods = (caps.get('AUTH') ?? '').split(/\s+/);
      const user = options.username;
      const pass = options.password ?? '';
      if (methods.includes('PLAIN')) {
        await conn.command(`AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`, 'utf8').toString('base64')}`, [235], 'the user name or password (AUTH PLAIN)');
      } else if (methods.includes('LOGIN')) {
        await conn.command('AUTH LOGIN', [334], 'AUTH LOGIN');
        await conn.command(Buffer.from(user, 'utf8').toString('base64'), [334], 'the user name (AUTH LOGIN)');
        await conn.command(Buffer.from(pass, 'utf8').toString('base64'), [235], 'the user name or password (AUTH LOGIN)');
      } else {
        throw new SmtpError(`the mail server offers no AUTH method this client speaks (PLAIN, LOGIN)${caps.has('AUTH') ? `; it offers ${caps.get('AUTH')}` : options.secure === 'none' ? '; many servers offer AUTH only after STARTTLS' : ''}`);
      }
    }
    await conn.command(`MAIL FROM:<${envelope.from}>`, [250], 'the sender');
    for (const to of envelope.to) await conn.command(`RCPT TO:<${to}>`, [250, 251], `the recipient ${to}`);
    await conn.command('DATA', [354], 'DATA');
    const body = dotStuff(data);
    conn.write(`${body}${body.endsWith('\r\n') ? '' : '\r\n'}.\r\n`);
    const accepted = await conn.reply();
    if (accepted.code !== 250) throw new SmtpError(`the mail server refused the message: ${accepted.code} ${accepted.lines.join(' ').slice(0, 300)}`, accepted.code);
    await conn.command('QUIT', [221], 'QUIT').catch(() => undefined);
    return { response: accepted.lines.join(' ') };
  } finally {
    conn.close();
  }
}
