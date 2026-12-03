// A fake SMTP server for tests (server suite and the web end-to-end run): accepts every message and records it.
// Speaks EHLO, STARTTLS (a self-signed certificate made with openssl, or implicit TLS), AUTH PLAIN and LOGIN,
// MAIL / RCPT / DATA with dot-unstuffing, RSET, NOOP and QUIT. Nothing leaves the machine.
//
//   const smtp = await startFakeSmtp({ port: 7719, tls: 'starttls', auth: { username: 'u', password: 'p' } });
//   ... const message = await smtp.waitForMessage((m) => m.to.includes('a@b.example'));
//   codeOf(message) -> 'ABCD-EFGH'
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket, createSecureContext, createServer as createTlsServer } from 'node:tls';

/** A throwaway self-signed certificate for localhost / 127.0.0.1. */
export function selfSignedCert() {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-smtp-cert-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '30',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Decode a quoted-printable body. */
function unQp(text) {
  const bytes = [];
  const joined = text.replace(/=\r?\n/g, '');
  for (let i = 0; i < joined.length; i += 1) {
    const ch = joined[i];
    if (ch === '=' && /^[0-9A-F]{2}$/i.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(...Buffer.from(ch, 'latin1'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Headers, subject, plain text and HTML of a recorded message. */
export function decodeMessage(data) {
  const [head, ...rest] = data.split(/\r?\n\r?\n/);
  const body = rest.join('\r\n\r\n');
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at > 0) headers[line.slice(0, at).toLowerCase()] = line.slice(at + 1).trim();
  }
  const decodeWord = (value) => value.replace(/=\?UTF-8\?B\?([^?]+)\?=/gi, (_, b64) => Buffer.from(b64, 'base64').toString('utf8'));
  const boundary = /boundary="([^"]+)"/.exec(headers['content-type'] ?? '')?.[1];
  let text = '';
  let html = '';
  if (boundary) {
    for (const part of body.split(`--${boundary}`)) {
      const [partHead, ...partBody] = part.replace(/^\r?\n/, '').split(/\r?\n\r?\n/);
      const content = partBody.join('\r\n\r\n').replace(/\r?\n$/, '');
      const decoded = /quoted-printable/i.test(partHead) ? unQp(content) : content;
      if (/text\/plain/i.test(partHead)) text = decoded;
      else if (/text\/html/i.test(partHead)) html = decoded;
    }
  } else text = body;
  return { headers, subject: decodeWord(headers.subject ?? ''), text, html };
}

/** The 6-digit code in a message's text. */
export function codeOf(message) {
  const match = /^\s{4}([2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4})\s*$/m.exec(decodeMessage(message.data).text);
  return match ? match[1] : null;
}

/** The token of the link in a message's text, if any. */
export function tokenOf(message) {
  const match = /[?&]token=([A-Za-z0-9_%-]+)/.exec(decodeMessage(message.data).text);
  return match ? decodeURIComponent(match[1]) : null;
}

export async function startFakeSmtp(options = {}) {
  const mode = options.tls ?? 'starttls';
  const credentials = options.auth ?? null;
  const methods = options.authMethods ?? ['PLAIN', 'LOGIN'];
  const pem = mode === 'none' ? null : (options.cert ?? selfSignedCert());
  const context = pem ? createSecureContext({ key: pem.key, cert: pem.cert }) : null;
  const messages = [];
  const sessions = { opened: 0, tls: 0, authFailures: 0 };
  const waiters = [];
  const sockets = new Set();

  const record = (message) => {
    messages.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      }
    }
  };

  const handle = (initial, secureFromStart) => {
    sessions.opened += 1;
    let socket = initial;
    let secure = secureFromStart;
    let buffer = '';
    let state = 'command';
    let authUser = null;
    let loginStep = null;
    let loginName = '';
    let envelope = { from: null, to: [] };
    let data = [];
    const send = (line) => socket.write(`${line}\r\n`);
    const capabilities = () => {
      const lines = ['fake.smtp.test', 'SIZE 10485760', '8BITMIME'];
      if (mode === 'starttls' && !secure) lines.push('STARTTLS');
      if (credentials && (secure || mode === 'none' || options.authBeforeTls)) lines.push(`AUTH ${methods.join(' ')}`);
      return lines;
    };
    const checkAuth = (user, pass) => {
      if (credentials && user === credentials.username && pass === credentials.password) {
        authUser = user;
        send('235 2.7.0 Authentication successful');
      } else {
        sessions.authFailures += 1;
        send('535 5.7.8 Authentication credentials invalid');
      }
    };
    const onLine = (line) => {
      if (state === 'data') {
        if (line === '.') {
          state = 'command';
          const message = { from: envelope.from, to: [...envelope.to], data: data.join('\r\n'), auth: authUser, tls: secure, time: Date.now() };
          data = [];
          envelope = { from: null, to: [] };
          if (options.rejectData) return send('554 5.6.0 Message rejected by the test');
          record(message);
          return send(`250 2.0.0 Ok: queued as FAKE${messages.length}`);
        }
        data.push(line.startsWith('..') ? line.slice(1) : line);
        return;
      }
      if (loginStep) {
        const value = Buffer.from(line, 'base64').toString('utf8');
        if (loginStep === 'user') {
          loginName = value;
          loginStep = 'pass';
          return send(`334 ${Buffer.from('Password:').toString('base64')}`);
        }
        loginStep = null;
        return checkAuth(loginName, value);
      }
      const [verb = '', ...args] = line.split(' ');
      const rest = args.join(' ');
      switch (verb.toUpperCase()) {
        case 'EHLO':
        case 'HELO': {
          const caps = capabilities();
          caps.forEach((cap, index) => send(`250${index === caps.length - 1 ? ' ' : '-'}${cap}`));
          return;
        }
        case 'STARTTLS': {
          if (mode !== 'starttls' || secure) return send('454 4.7.0 TLS not available');
          send('220 2.0.0 Ready to start TLS');
          socket.removeAllListeners('data');
          const upgraded = new TLSSocket(socket, { isServer: true, secureContext: context });
          sockets.add(upgraded);
          upgraded.on('secure', () => {
            secure = true;
            sessions.tls += 1;
          });
          upgraded.on('data', onData);
          upgraded.on('error', () => undefined);
          socket = upgraded;
          buffer = '';
          return;
        }
        case 'AUTH': {
          if (!credentials) return send('503 5.5.1 AUTH not offered');
          if (!secure && mode !== 'none' && !options.authBeforeTls) return send('538 5.7.11 Encryption required');
          const [method = '', initial] = rest.split(' ');
          if (method.toUpperCase() === 'PLAIN' && methods.includes('PLAIN')) {
            const [, user = '', pass = ''] = Buffer.from(initial ?? '', 'base64').toString('utf8').split('\0');
            return checkAuth(user, pass);
          }
          if (method.toUpperCase() === 'LOGIN' && methods.includes('LOGIN')) {
            loginStep = 'user';
            return send(`334 ${Buffer.from('Username:').toString('base64')}`);
          }
          return send('504 5.5.4 Unrecognized authentication type');
        }
        case 'MAIL': {
          if (credentials && options.requireAuth !== false && !authUser) return send('530 5.7.0 Authentication required');
          envelope.from = /<([^>]*)>/.exec(rest)?.[1] ?? null;
          return send('250 2.1.0 Ok');
        }
        case 'RCPT': {
          const to = /<([^>]*)>/.exec(rest)?.[1] ?? '';
          if (options.rejectRecipient?.(to)) return send('550 5.1.1 No such user');
          envelope.to.push(to);
          return send('250 2.1.5 Ok');
        }
        case 'DATA':
          if (!envelope.from || envelope.to.length === 0) return send('503 5.5.1 Need MAIL and RCPT first');
          state = 'data';
          return send('354 End data with <CR><LF>.<CR><LF>');
        case 'RSET':
          envelope = { from: null, to: [] };
          return send('250 2.0.0 Ok');
        case 'NOOP':
          return send('250 2.0.0 Ok');
        case 'QUIT':
          send('221 2.0.0 Bye');
          return socket.end();
        default:
          return send('502 5.5.2 Command not recognized');
      }
    };
    function onData(chunk) {
      buffer += chunk.toString('latin1');
      let at;
      while ((at = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, at).replace(/\r$/, '');
        buffer = buffer.slice(at + 1);
        onLine(line);
      }
    }
    socket.on('data', onData);
    socket.on('error', () => undefined);
    if (options.silent) return; // never greets: a client timeout test
    send('220 fake.smtp.test ESMTP ready');
  };

  const server = mode === 'tls'
    ? createTlsServer({ key: pem.key, cert: pem.cert }, (socket) => {
      sockets.add(socket);
      handle(socket, true);
    })
    : createNetServer((socket) => {
      sockets.add(socket);
      handle(socket, false);
    });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve);
  });
  const port = server.address().port;
  return {
    port,
    host: options.host ?? '127.0.0.1',
    cert: pem?.cert ?? null,
    messages,
    sessions,
    waitForMessage(match = () => true, timeoutMs = 10_000) {
      const found = messages.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { match, resolve, timer: setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('no matching message reached the fake SMTP server'));
        }, timeoutMs) };
        waiters.push(waiter);
      });
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
