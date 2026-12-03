import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import nodePath from 'node:path';
import ssh2 from 'ssh2';

const { Server, utils } = ssh2;
const STATUS = utils.sftp.STATUS_CODE;

export interface TestSshServer {
  port: number;
  hostKeyPublic: string;
  /** Private key a client may log in with. */
  clientKey: string;
  /** Number of connections accepted so far. */
  connections: number;
  /** Destinations requested through direct-tcpip (jump host use). */
  forwards: string[];
  /** Drop every open connection (simulates a network failure). */
  dropConnections(): void;
  close(): Promise<void>;
}

export interface TestSshServerOptions {
  username?: string;
  password?: string;
  /** Replace the generated host key (to simulate a changed key). */
  hostKey?: string;
}

function errCode(err: unknown): number {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return STATUS.NO_SUCH_FILE;
  if (code === 'EACCES' || code === 'EPERM') return STATUS.PERMISSION_DENIED;
  return STATUS.FAILURE;
}

function attrsOf(st: import('node:fs').Stats) {
  return { mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) };
}

/**
 * In-process SSH server for tests: exec runs through the local shell and SFTP
 * is served from the local file system. Supports password and public-key
 * login and direct-tcpip forwarding (so it can act as a jump host).
 */
export async function startTestSshServer(options: TestSshServerOptions = {}): Promise<TestSshServer> {
  const hostKeys = utils.generateKeyPairSync('ed25519');
  const clientKeys = utils.generateKeyPairSync('ed25519');
  const allowed = utils.parseKey(clientKeys.public);
  if (allowed instanceof Error) throw allowed;
  const username = options.username ?? 'tester';
  const sockets = new Set<net.Socket>();
  const children = new Set<ChildProcess>();
  const state = { connections: 0, forwards: [] as string[] };

  const server = new Server({ hostKeys: [options.hostKey ?? hostKeys.private] }, (client) => {
    state.connections++;
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.username !== username) return ctx.reject();
      if (ctx.method === 'password' && options.password !== undefined && ctx.password === options.password) return ctx.accept();
      if (ctx.method === 'publickey') {
        if (ctx.key.algo !== allowed.type || !ctx.key.data.equals(allowed.getPublicSSH())) return ctx.reject();
        if (ctx.signature && ctx.blob && !allowed.verify(ctx.blob, ctx.signature, ctx.hashAlgo)) return ctx.reject();
        return ctx.accept();
      }
      ctx.reject(options.password !== undefined ? ['password', 'publickey'] : ['publickey']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        state.forwards.push(`${info.destIP}:${info.destPort}`);
        const upstream = net.connect(info.destPort, info.destIP);
        upstream.on('error', () => reject());
        upstream.on('connect', () => {
          const channel = accept();
          channel.pipe(upstream).pipe(channel);
          channel.on('close', () => upstream.destroy());
          upstream.on('close', () => channel.close());
        });
      });
      client.on('session', (acceptSession) => {
        const session = acceptSession();
        session.on('exec', (accept, _reject, info) => {
          const stream = accept();
          const child = spawn('/bin/bash', ['-c', info.command], { detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
          children.add(child);
          child.stdout.on('data', (d) => stream.write(d));
          child.stderr.on('data', (d) => stream.stderr.write(d));
          stream.on('data', (d: Buffer) => child.stdin.write(d));
          stream.on('end', () => child.stdin.end());
          stream.on('close', () => {
            try {
              process.kill(-child.pid!, 'SIGKILL');
            } catch {
              // already gone
            }
          });
          child.on('close', (code, signal) => {
            children.delete(child);
            try {
              if (signal) stream.exit(signal.replace(/^SIG/, ''), false, '');
              else stream.exit(code ?? 0);
              stream.end();
            } catch {
              // channel already closed
            }
          });
        });
        session.on('sftp', (accept) => serveSftp(accept()));
      });
    });
  });
  server.on('connection', (c: any) => {
    const sock: net.Socket | undefined = c?._sock;
    if (sock) {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    hostKeyPublic: hostKeys.public,
    clientKey: clientKeys.private,
    get connections() {
      return state.connections;
    },
    forwards: state.forwards,
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    async close() {
      for (const s of sockets) s.destroy();
      for (const c of children) {
        try {
          process.kill(-c.pid!, 'SIGKILL');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function serveSftp(sftp: any): void {
  const handles = new Map<number, { kind: 'file'; fh: import('node:fs/promises').FileHandle } | { kind: 'dir'; path: string; done: boolean }>();
  let next = 1;
  const toHandle = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n, 0);
    return b;
  };
  const fromHandle = (b: Buffer) => (b.length === 4 ? b.readUInt32BE(0) : -1);
  const fail = (reqid: number, err: unknown) => sftp.status(reqid, errCode(err));

  sftp.on('OPEN', async (reqid: number, filename: string, flags: number, attrs: { mode?: number }) => {
    try {
      const fh = await fs.open(filename, utils.sftp.flagsToString(flags) ?? 'r', attrs?.mode ?? 0o644);
      const id = next++;
      handles.set(id, { kind: 'file', fh });
      sftp.handle(reqid, toHandle(id));
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('READ', async (reqid: number, handle: Buffer, offset: number, length: number) => {
    const h = handles.get(fromHandle(handle));
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS.FAILURE);
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await h.fh.read(buf, 0, length, offset);
      if (bytesRead === 0) return sftp.status(reqid, STATUS.EOF);
      sftp.data(reqid, buf.subarray(0, bytesRead));
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('WRITE', async (reqid: number, handle: Buffer, offset: number, data: Buffer) => {
    const h = handles.get(fromHandle(handle));
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS.FAILURE);
    try {
      await h.fh.write(data, 0, data.length, offset);
      sftp.status(reqid, STATUS.OK);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('FSTAT', async (reqid: number, handle: Buffer) => {
    const h = handles.get(fromHandle(handle));
    if (!h || h.kind !== 'file') return sftp.status(reqid, STATUS.FAILURE);
    try {
      sftp.attrs(reqid, attrsOf(await h.fh.stat()));
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('FSETSTAT', (reqid: number) => sftp.status(reqid, STATUS.OK));
  sftp.on('SETSTAT', (reqid: number) => sftp.status(reqid, STATUS.OK));
  sftp.on('CLOSE', async (reqid: number, handle: Buffer) => {
    const id = fromHandle(handle);
    const h = handles.get(id);
    handles.delete(id);
    if (h?.kind === 'file') await h.fh.close().catch(() => {});
    sftp.status(reqid, STATUS.OK);
  });
  const statLike = (fn: typeof fs.stat) => async (reqid: number, path: string) => {
    try {
      sftp.attrs(reqid, attrsOf(await fn(path)));
    } catch (err) {
      fail(reqid, err);
    }
  };
  sftp.on('STAT', statLike(fs.stat));
  sftp.on('LSTAT', statLike(fs.lstat));
  sftp.on('OPENDIR', async (reqid: number, path: string) => {
    try {
      if (!(await fs.stat(path)).isDirectory()) return sftp.status(reqid, STATUS.FAILURE);
      const id = next++;
      handles.set(id, { kind: 'dir', path, done: false });
      sftp.handle(reqid, toHandle(id));
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('READDIR', async (reqid: number, handle: Buffer) => {
    const h = handles.get(fromHandle(handle));
    if (!h || h.kind !== 'dir') return sftp.status(reqid, STATUS.FAILURE);
    if (h.done) return sftp.status(reqid, STATUS.EOF);
    h.done = true;
    try {
      const names = await fs.readdir(h.path);
      const list = [];
      for (const name of names) {
        const st = await fs.lstat(nodePath.join(h.path, name));
        list.push({ filename: name, longname: name, attrs: attrsOf(st) });
      }
      if (list.length === 0) return sftp.status(reqid, STATUS.EOF);
      sftp.name(reqid, list);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('MKDIR', async (reqid: number, path: string) => {
    try {
      await fs.mkdir(path);
      sftp.status(reqid, STATUS.OK);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('RMDIR', async (reqid: number, path: string) => {
    try {
      await fs.rmdir(path);
      sftp.status(reqid, STATUS.OK);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('REMOVE', async (reqid: number, path: string) => {
    try {
      await fs.unlink(path);
      sftp.status(reqid, STATUS.OK);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('REALPATH', async (reqid: number, path: string) => {
    try {
      const real = await fs.realpath(path);
      sftp.name(reqid, [{ filename: real, longname: real, attrs: {} }]);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('READLINK', async (reqid: number, path: string) => {
    try {
      const target = await fs.readlink(path);
      sftp.name(reqid, [{ filename: target, longname: target, attrs: {} }]);
    } catch (err) {
      fail(reqid, err);
    }
  });
  sftp.on('RENAME', async (reqid: number, from: string, to: string) => {
    try {
      await fs.rename(from, to);
      sftp.status(reqid, STATUS.OK);
    } catch (err) {
      fail(reqid, err);
    }
  });
  void fsConstants;
}

export interface RealSshd {
  port: number;
  username: string;
  keyPath: string;
  hostKeyPublic: string;
  close(): Promise<void>;
}

function run(cmd: string, args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', () => resolve({ code: 127, out }));
    p.on('close', (code) => resolve({ code, out }));
  });
}

/**
 * Start a private OpenSSH server as the current user on a high port, using
 * only files under `dir` (own host key, own authorized_keys). Touches no
 * system or user SSH configuration. Returns null when that is not possible.
 */
export async function tryStartRealSshd(dir: string): Promise<RealSshd | null> {
  const sshd = ['/usr/sbin/sshd', '/usr/local/sbin/sshd'].find((p) => require_exists(p));
  if (!sshd) return null;
  const hostKey = nodePath.join(dir, 'host_ed25519');
  const userKey = nodePath.join(dir, 'user_ed25519');
  if ((await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey])).code !== 0) return null;
  if ((await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', userKey])).code !== 0) return null;
  const authorized = nodePath.join(dir, 'authorized_keys');
  await fs.copyFile(`${userKey}.pub`, authorized);
  await fs.chmod(authorized, 0o600);
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const sftpServer = ['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server', '/usr/lib/ssh/sftp-server', '/usr/libexec/sftp-server'].find((p) => require_exists(p));
  const config = [
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey ${hostKey}`,
    `PidFile ${nodePath.join(dir, 'sshd.pid')}`,
    `AuthorizedKeysFile ${authorized}`,
    'StrictModes no',
    'UsePAM no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PubkeyAuthentication yes',
    `Subsystem sftp ${sftpServer ?? 'internal-sftp'}`,
    'LogLevel ERROR',
  ].join('\n');
  const configPath = nodePath.join(dir, 'sshd_config');
  await fs.writeFile(configPath, config + '\n');
  const child = spawn(sshd, ['-D', '-e', '-f', configPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  const up = await new Promise<boolean>((resolve) => {
    const deadline = Date.now() + 5000;
    const attempt = () => {
      if (child.exitCode !== null) return resolve(false);
      const s = net.connect(port, '127.0.0.1');
      s.on('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => (Date.now() > deadline ? resolve(false) : setTimeout(attempt, 100)));
    };
    attempt();
  });
  if (!up) {
    child.kill('SIGKILL');
    return null;
  }
  return {
    port,
    username: (await import('node:os')).userInfo().username,
    keyPath: userKey,
    hostKeyPublic: (await fs.readFile(`${hostKey}.pub`, 'utf8')).trim(),
    close: () =>
      new Promise<void>((resolve) => {
        child.on('close', () => resolve());
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1500).unref();
      }),
  };
}

function require_exists(p: string): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return (globalThis as any).process.getBuiltinModule('node:fs').existsSync(p);
  } catch {
    return false;
  }
}
