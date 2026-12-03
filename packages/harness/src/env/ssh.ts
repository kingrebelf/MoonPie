import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import type { PlatformPath } from 'node:path';
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from 'ssh2';
import { Semaphore, errorMessage } from '../util/async.js';
import { newId } from '../util/ids.js';
import { HeadTailBuffer } from '../util/truncate.js';
import {
  appendKnownHost,
  checkHostKey,
  fingerprintOf,
  keyTypeOf,
  knownKeyTypes,
  loadKnownHosts,
  type HostKeyInfo,
  type KnownHostEntry,
} from './known-hosts.js';
import { RipgrepJsonParser, globMatcher, parseGrepOutput, ripgrepArgs } from './search.js';
import { posixEnvPrefix, shQuote } from './shell.js';
import {
  EnvironmentError,
  type BackgroundHandle,
  type BackgroundInfo,
  type BackgroundOptions,
  type BackgroundOutput,
  type BackgroundStatus,
  type DirEntry,
  type Environment,
  type ExecOptions,
  type ExecResult,
  type FileStat,
  type FileType,
  type GlobOptions,
  type GlobResult,
  type GrepOptions,
  type GrepResult,
  type OsName,
  type PlatformInfo,
} from './types.js';

export interface SshConnectOptions {
  host: string;
  port?: number;
  username: string;
  password?: string;
  /** Private key contents (OpenSSH or PEM). */
  privateKey?: string | Buffer;
  /** Path to a private key file on the harness host. */
  privateKeyPath?: string;
  passphrase?: string;
  /** SSH agent socket path, or `true` for `$SSH_AUTH_SOCK`. */
  agent?: string | boolean;
  /** Connect through this host first (ProxyJump). */
  jumpHost?: SshConnectOptions;
  /** Default 15 s. 0 disables keepalives. */
  keepaliveIntervalMs?: number;
  /** Default 20 s. */
  readyTimeoutMs?: number;
}

export type SshConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'closed';

export interface SshEnvironmentOptions extends SshConnectOptions {
  /** Remote working directory. Default: the remote home directory. */
  cwd?: string;
  id?: string;
  /** known_hosts files consulted for verification. Default: `~/.ssh/known_hosts` plus `knownHostsPath`. */
  knownHostsFiles?: string[];
  /** File that accepted host keys are appended to. When unset, acceptance lasts for this process only. */
  knownHostsPath?: string;
  /**
   * Called when a host key is unknown or has changed. Return true to trust it
   * (trust on first use). Without a callback, unknown and changed keys are rejected.
   */
  onHostKey?: (info: HostKeyInfo) => boolean | Promise<boolean>;
  /** Disable host key verification entirely. For tests only. */
  insecureSkipHostKeyCheck?: boolean;
  /** Reconnect attempts after a dropped connection. Default 3. */
  reconnectAttempts?: number;
  /** Default 1000 ms, doubled per attempt. */
  reconnectDelayMs?: number;
  /** Max simultaneous exec channels (OpenSSH MaxSessions defaults to 10). Default 6. */
  maxChannels?: number;
  onStateChange?: (state: SshConnectionState, detail?: string) => void;
}

interface RemoteBackground {
  id: string;
  command: string;
  startedAt: number;
  status: BackgroundStatus;
  exitCode: number | null;
  pid?: number;
}

const PID_MARK_START = '\u0001MPPID:';
const PID_MARK_END = '\u0002';


export class SshEnvironment implements Environment {
  readonly kind = 'ssh' as const;
  readonly path: PlatformPath = nodePath.posix;
  readonly id: string;
  private _cwd = '/';
  private clients: Client[] = [];
  private client: Client | null = null;
  private sftpPromise: Promise<SFTPWrapper> | null = null;
  private connecting: Promise<void> | null = null;
  private state: SshConnectionState = 'disconnected';
  private closed = false;
  private info: PlatformInfo | null = null;
  private hasRg: boolean | null = null;
  private readonly channels: Semaphore;
  private readonly background = new Map<string, RemoteBackground>();
  private bgDir: string | null = null;
  /** Host keys the callback accepted, so reconnects of this environment do not ask again. */
  private readonly trustedKeys = new Map<string, string>();

  private constructor(private readonly options: SshEnvironmentOptions) {
    this.id = options.id ?? `ssh:${options.username}@${options.host}:${options.port ?? 22}`;
    this.channels = new Semaphore(options.maxChannels ?? 6);
  }

  /** Connect, detect the remote platform and resolve the working directory. */
  static async connect(options: SshEnvironmentOptions): Promise<SshEnvironment> {
    const env = new SshEnvironment(options);
    try {
      await env.ensureConnected();
      const info = await env.platform();
      const requested = options.cwd;
      env._cwd = !requested ? info.home : env.expandHome(requested, info.home);
      if (!env._cwd.startsWith('/')) env._cwd = nodePath.posix.join(info.home, env._cwd);
      return env;
    } catch (err) {
      await env.dispose();
      throw err;
    }
  }

  get cwd(): string {
    return this._cwd;
  }

  get connectionState(): SshConnectionState {
    return this.state;
  }

  private setState(state: SshConnectionState, detail?: string): void {
    if (this.state === state) return;
    this.state = state;
    try {
      this.options.onStateChange?.(state, detail);
    } catch {
      // listener errors must not break the connection
    }
  }

  private expandHome(p: string, home: string): string {
    if (p === '~') return home;
    if (p.startsWith('~/')) return nodePath.posix.join(home, p.slice(2));
    return p;
  }

  resolve(p: string): string {
    const home = this.info?.home ?? '/';
    const expanded = this.expandHome(p, home);
    return nodePath.posix.resolve(this._cwd, expanded);
  }

  // ---------------------------------------------------------------- connection

  private async ensureConnected(): Promise<void> {
    if (this.closed) throw new EnvironmentError('SSH environment is closed', 'ECLOSED');
    if (this.client && this.state === 'connected') return;
    this.connecting ??= this.connectWithRetry().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectWithRetry(): Promise<void> {
    const attempts = this.info ? (this.options.reconnectAttempts ?? 3) : 0; // first connect: fail fast
    let lastErr: unknown;
    for (let i = 0; i <= attempts; i++) {
      if (this.closed) throw new EnvironmentError('SSH environment is closed', 'ECLOSED');
      this.setState(i === 0 && !this.info ? 'connecting' : 'reconnecting');
      try {
        await this.connectOnce();
        this.setState('connected');
        return;
      } catch (err) {
        lastErr = err;
        this.teardownClients();
        if (err instanceof EnvironmentError && (err.code === 'EHOSTKEY' || err.code === 'EAUTH')) break;
        if (i < attempts) await new Promise((r) => setTimeout(r, (this.options.reconnectDelayMs ?? 1000) * 2 ** i));
      }
    }
    this.setState('disconnected', errorMessage(lastErr));
    throw lastErr instanceof EnvironmentError ? lastErr : new EnvironmentError(`SSH connection to ${this.options.host} failed: ${errorMessage(lastErr)}`, 'ECONNECT');
  }

  private async connectOnce(): Promise<void> {
    const chain: Client[] = [];
    try {
      const client = await this.openClient(this.options, chain);
      this.clients = chain;
      this.client = client;
      this.sftpPromise = null;
      client.on('close', () => {
        if (this.client !== client) return;
        this.client = null;
        this.sftpPromise = null;
        if (!this.closed) this.setState('disconnected', 'connection closed');
      });
    } catch (err) {
      for (const c of chain) c.end();
      throw err;
    }
  }

  private async openClient(opts: SshConnectOptions, chain: Client[]): Promise<Client> {
    const port = opts.port ?? 22;
    let sock: ClientChannel | undefined;
    if (opts.jumpHost) {
      const jump = await this.openClient(opts.jumpHost, chain);
      sock = await new Promise<ClientChannel>((resolve, reject) => {
        jump.forwardOut('127.0.0.1', 0, opts.host, port, (err, stream) => (err ? reject(new EnvironmentError(`Jump host could not reach ${opts.host}:${port}: ${err.message}`, 'ECONNECT')) : resolve(stream)));
      });
    }

    let privateKey = opts.privateKey;
    if (!privateKey && opts.privateKeyPath) {
      const keyPath = opts.privateKeyPath.startsWith('~') ? nodePath.join(os.homedir(), opts.privateKeyPath.slice(1)) : opts.privateKeyPath;
      try {
        privateKey = await fs.readFile(keyPath);
      } catch (err) {
        throw new EnvironmentError(`Cannot read SSH private key ${keyPath}: ${errorMessage(err)}`, 'EAUTH');
      }
    }
    const agent = opts.agent === true ? process.env.SSH_AUTH_SOCK : opts.agent || undefined;

    const knownFiles = this.options.knownHostsFiles ?? [nodePath.join(os.homedir(), '.ssh', 'known_hosts'), ...(this.options.knownHostsPath ? [this.options.knownHostsPath] : [])];
    const entries: KnownHostEntry[] = this.options.insecureSkipHostKeyCheck ? [] : await loadKnownHosts(knownFiles);
    const sessionKey = this.trustedKeys.get(`${opts.host}:${port}`);
    let hostKeyError: EnvironmentError | null = null;

    const config: ConnectConfig = {
      host: opts.host,
      port,
      username: opts.username,
      password: opts.password,
      privateKey,
      passphrase: opts.passphrase,
      agent,
      sock,
      keepaliveInterval: opts.keepaliveIntervalMs ?? 15_000,
      keepaliveCountMax: 3,
      readyTimeout: opts.readyTimeoutMs ?? 20_000,
      hostVerifier: (key: Buffer | string, verify: (ok: boolean) => void) => {
        const keyBuf = Buffer.isBuffer(key) ? key : Buffer.from(key, 'hex');
        if (this.options.insecureSkipHostKeyCheck) return verify(true);
        let status = checkHostKey(entries, opts.host, port, keyBuf);
        if (status !== 'revoked' && sessionKey === keyBuf.toString('base64')) status = 'match';
        if (status === 'match') return verify(true);
        const fingerprint = fingerprintOf(keyBuf);
        if (status === 'revoked') {
          hostKeyError = new EnvironmentError(`Host key for ${opts.host}:${port} is revoked (${fingerprint})`, 'EHOSTKEY');
          return verify(false);
        }
        const info: HostKeyInfo = { host: opts.host, port, keyType: keyTypeOf(keyBuf), fingerprint, keyBase64: keyBuf.toString('base64'), status };
        const reject = () => {
          hostKeyError = new EnvironmentError(
            status === 'changed'
              ? `HOST KEY CHANGED for ${opts.host}:${port} (${fingerprint}). Refusing to connect; this may be a man-in-the-middle attack.`
              : `Unknown host key for ${opts.host}:${port} (${info.keyType} ${fingerprint}) and it was not trusted.`,
            'EHOSTKEY',
          );
          verify(false);
        };
        if (!this.options.onHostKey) return reject();
        Promise.resolve()
          .then(() => this.options.onHostKey!(info))
          .then(async (trusted) => {
            if (!trusted) return reject();
            this.trustedKeys.set(`${opts.host}:${port}`, info.keyBase64);
            // Only brand-new hosts are persisted; a changed key is trusted for this session only.
            if (this.options.knownHostsPath && status === 'unknown') {
              await appendKnownHost(this.options.knownHostsPath, opts.host, port, keyBuf).catch(() => {});
            }
            verify(true);
          })
          .catch(reject);
      },
    } as ConnectConfig;

    // Pin negotiation to key types we already know so a different type cannot be slipped in.
    const types = knownKeyTypes(entries, opts.host, port);
    if (types.length > 0) {
      const algos = new Set<string>();
      for (const t of types) {
        if (t === 'ssh-rsa') ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'].forEach((a) => algos.add(a));
        else algos.add(t);
      }
      (config as { algorithms?: unknown }).algorithms = { serverHostKey: [...algos] };
    }

    const client = new Client();
    chain.push(client);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error & { level?: string }) => {
        if (settled) return;
        settled = true;
        if (hostKeyError) return reject(hostKeyError);
        if (err.level === 'client-authentication') return reject(new EnvironmentError(`SSH authentication failed for ${opts.username}@${opts.host}: ${err.message}`, 'EAUTH'));
        reject(new EnvironmentError(`SSH connection to ${opts.host}:${port} failed: ${err.message}`, 'ECONNECT'));
      };
      client.once('ready', () => {
        settled = true;
        resolve();
      });
      client.on('error', fail);
      client.once('close', () => fail(new Error('connection closed before it was ready')));
      try {
        client.connect(config);
      } catch (err) {
        fail(err as Error);
      }
    });
    client.removeAllListeners('error');
    client.on('error', () => {
      // Errors after ready are followed by 'close'; reconnect happens lazily.
    });
    return client;
  }

  private teardownClients(): void {
    for (const c of this.clients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    this.clients = [];
    this.client = null;
    this.sftpPromise = null;
  }

  private async sftp(): Promise<SFTPWrapper> {
    await this.ensureConnected();
    const client = this.client!;
    this.sftpPromise ??= new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          this.sftpPromise = null;
          return reject(new EnvironmentError(`Could not open SFTP session: ${err.message}`, 'ESFTP'));
        }
        sftp.on('close', () => {
          this.sftpPromise = null;
        });
        resolve(sftp);
      });
    });
    return this.sftpPromise;
  }

  /** Run an SFTP operation; if the connection dropped, reconnect and retry once. */
  private async withSftp<T>(fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.sftp());
    } catch (err) {
      if (this.closed || !isConnectionError(err)) throw err;
      this.sftpPromise = null;
      if (this.client && this.state !== 'connected') this.client = null;
      return fn(await this.sftp());
    }
  }

  // ---------------------------------------------------------------------- exec

  /** Low-level exec of a raw command string in the remote login shell. */
  private async rawExec(
    command: string,
    opts: { timeoutMs?: number; signal?: AbortSignal; onOutput?: ExecOptions['onOutput']; maxOutputChars?: number; trackPid?: boolean } = {},
  ): Promise<ExecResult> {
    if (opts.signal?.aborted) return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true };
    const release = await this.channels.acquire(opts.signal).catch(() => null);
    if (!release) return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true };
    try {
      await this.ensureConnected();
      const client = this.client!;
      const stream = await new Promise<ClientChannel>((resolve, reject) => {
        client.exec(command, (err, s) => (err ? reject(new EnvironmentError(`SSH exec failed: ${err.message}`, 'EEXEC')) : resolve(s)));
      });
      return await new Promise<ExecResult>((resolve) => {
        const maxChars = opts.maxOutputChars ?? 1_000_000;
        const stdout = new HeadTailBuffer(maxChars);
        const stderr = new HeadTailBuffer(maxChars);
        let exitCode: number | null = null;
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let pid: number | null = null;
        let stderrHead = opts.trackPid ? '' : null;
        let forceTimer: NodeJS.Timeout | undefined;

        const stop = () => {
          if (pid !== null) {
            // Kill the whole remote session (sshd makes the command a session leader).
            const kill = `kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null; sleep 1; kill -KILL -- -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null; true`;
            client.exec(kill, (err, s) => {
              if (!err) s.resume();
            });
          }
          try {
            stream.signal('TERM');
          } catch {
            // not supported by every server
          }
          forceTimer ??= setTimeout(() => {
            try {
              stream.close();
            } catch {
              // ignore
            }
            finish();
          }, 3000);
        };
        const timer = opts.timeoutMs && opts.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              stop();
            }, opts.timeoutMs)
          : undefined;
        const onAbort = () => {
          aborted = true;
          stop();
        };
        opts.signal?.addEventListener('abort', onAbort, { once: true });

        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          clearTimeout(forceTimer);
          opts.signal?.removeEventListener('abort', onAbort);
          if (stderrHead) stderr.push(stderrHead);
          resolve({ exitCode, stdout: stdout.toString(), stderr: stderr.toString(), timedOut, aborted });
        };

        const pushStderr = (d: string) => {
          stderr.push(d);
          opts.onOutput?.({ stream: 'stderr', data: d });
        };
        stream.setEncoding('utf8');
        stream.stderr.setEncoding('utf8');
        stream.on('data', (d: string) => {
          stdout.push(d);
          opts.onOutput?.({ stream: 'stdout', data: d });
        });
        stream.stderr.on('data', (d: string) => {
          if (stderrHead === null) return pushStderr(d);
          // The wrapper prints a pid marker as the first stderr line.
          stderrHead += d;
          if (!stderrHead.startsWith(PID_MARK_START.slice(0, Math.min(stderrHead.length, PID_MARK_START.length)))) {
            const text = stderrHead;
            stderrHead = null;
            return pushStderr(text);
          }
          const end = stderrHead.indexOf(PID_MARK_END);
          if (end === -1) return;
          const n = Number(stderrHead.slice(PID_MARK_START.length, end));
          if (Number.isInteger(n) && n > 1) pid = n;
          const rest = stderrHead.slice(end + 1).replace(/^\r?\n/, '');
          stderrHead = null;
          if (rest) pushStderr(rest);
        });
        stream.on('exit', (code: number | null) => {
          exitCode = typeof code === 'number' ? code : null;
        });
        stream.on('close', finish);
        stream.on('error', (err: Error) => {
          stderr.push(`\n[ssh stream error: ${err.message}]`);
          finish();
        });
      });
    } catch (err) {
      return { exitCode: 255, stdout: '', stderr: errorMessage(err), timedOut: false, aborted: false };
    } finally {
      release();
    }
  }

  private wrap(command: string, cwd: string, env?: Record<string, string>): string {
    const shell = this.info?.shell === 'bash' ? 'bash' : 'sh';
    const script = `printf '${'\\001'}MPPID:%s${'\\002'}\\n' "$$" >&2\ncd ${shQuote(cwd)} || exit 97\n${posixEnvPrefix(env)}\n${command}`;
    return `exec ${shell} -c ${shQuote(script)}`;
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    await this.platform();
    const cwd = options.cwd ? this.resolve(options.cwd) : this._cwd;
    return this.rawExec(this.wrap(command, cwd, options.env), { ...options, trackPid: true });
  }

  async platform(): Promise<PlatformInfo> {
    if (this.info) return this.info;
    const probe = await this.rawExec(
      `sh -c 'echo "os=$(uname -s 2>/dev/null)"; echo "arch=$(uname -m 2>/dev/null)"; echo "home=$HOME"; echo "user=$(id -un 2>/dev/null)"; echo "host=$(hostname 2>/dev/null)"; echo "bash=$(command -v bash 2>/dev/null)"; echo "rg=$(command -v rg 2>/dev/null)"'`,
      { timeoutMs: 20_000 },
    );
    const kv: Record<string, string> = {};
    for (const line of probe.stdout.split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const uname = (kv.os ?? '').toLowerCase();
    const osName: OsName = uname.startsWith('linux') ? 'linux' : uname.startsWith('darwin') ? 'darwin' : /mingw|msys|cygwin/.test(uname) ? 'windows' : 'unknown';
    if (!kv.home) throw new EnvironmentError(`Could not probe the remote host (is the login shell POSIX-compatible?): ${probe.stderr.trim() || 'no output'}`, 'EPROBE');
    this.hasRg = !!kv.rg;
    this.info = { os: osName, shell: kv.bash ? 'bash' : 'sh', home: kv.home, arch: kv.arch, hostname: kv.host, user: kv.user };
    return this.info;
  }

  // ---------------------------------------------------------------- background

  private async backgroundDir(): Promise<string> {
    if (this.bgDir) return this.bgDir;
    const dir = `/tmp/moonpie-bg-${newId('d')}`;
    const res = await this.rawExec(`mkdir -m 700 -p ${shQuote(dir)}`);
    if (res.exitCode !== 0) throw new EnvironmentError(`Could not create ${dir}: ${res.stderr}`, 'EEXEC');
    this.bgDir = dir;
    return dir;
  }

  async spawnBackground(command: string, options: BackgroundOptions = {}): Promise<BackgroundHandle> {
    await this.platform();
    const dir = await this.backgroundDir();
    const id = newId('bg');
    const base = `${dir}/${id}`;
    const cwd = options.cwd ? this.resolve(options.cwd) : this._cwd;
    // The command runs in its own shell so that `exit N` inside it cannot skip recording the exit code.
    const shell = this.info?.shell === 'bash' ? 'bash' : 'sh';
    const inner = `echo $$ > ${shQuote(`${base}.pid`)}\n${posixEnvPrefix(options.env)}\n${shell} -c ${shQuote(command)}\necho $? > ${shQuote(`${base}.exit`)}`;
    const launcher =
      `cd ${shQuote(cwd)} || exit 97; ` +
      `if command -v setsid >/dev/null 2>&1; then setsid nohup sh -c ${shQuote(inner)} > ${shQuote(`${base}.log`)} 2>&1 < /dev/null & ` +
      `else nohup sh -c ${shQuote(inner)} > ${shQuote(`${base}.log`)} 2>&1 < /dev/null & fi; ` +
      `i=0; while [ ! -s ${shQuote(`${base}.pid`)} ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done; cat ${shQuote(`${base}.pid`)} 2>/dev/null`;
    const res = await this.rawExec(`sh -c ${shQuote(launcher)}`, { timeoutMs: 20_000 });
    if (res.exitCode !== 0) throw new EnvironmentError(`Could not start background command: ${res.stderr.trim() || `exit ${res.exitCode}`}`, 'EEXEC');
    const pid = Number(res.stdout.trim()) || undefined;
    this.background.set(id, { id, command, startedAt: Date.now(), status: 'running', exitCode: null, pid });
    return { id, pid };
  }

  async readBackground(id: string, options: { fromOffset?: number } = {}): Promise<BackgroundOutput> {
    const proc = this.background.get(id);
    if (!proc || !this.bgDir) throw new EnvironmentError(`No background process with id ${id}`, 'ENOENT');
    const base = `${this.bgDir}/${id}`;
    const from = Math.max(0, Math.floor(options.fromOffset ?? 0));
    const script =
      `if [ -f ${shQuote(`${base}.exit`)} ]; then echo "exited $(cat ${shQuote(`${base}.exit`)})"; ` +
      `elif kill -0 "$(cat ${shQuote(`${base}.pid`)} 2>/dev/null)" 2>/dev/null; then echo running; else echo gone; fi; ` +
      `wc -c < ${shQuote(`${base}.log`)} | tr -d ' '; tail -c +${from + 1} ${shQuote(`${base}.log`)}`;
    const res = await this.rawExec(`sh -c ${shQuote(script)}`, { timeoutMs: 30_000, maxOutputChars: 2_000_000 });
    const nl1 = res.stdout.indexOf('\n');
    const nl2 = res.stdout.indexOf('\n', nl1 + 1);
    const statusLine = nl1 === -1 ? res.stdout : res.stdout.slice(0, nl1);
    const size = Number(res.stdout.slice(nl1 + 1, nl2 === -1 ? undefined : nl2)) || 0;
    const output = nl2 === -1 ? '' : res.stdout.slice(nl2 + 1);
    if (statusLine.startsWith('exited')) {
      if (proc.status === 'running') proc.status = 'exited';
      const code = Number(statusLine.split(' ')[1]);
      proc.exitCode = Number.isFinite(code) ? code : null;
    } else if (statusLine.startsWith('gone') && proc.status === 'running') {
      proc.status = 'exited';
    }
    return { id, command: proc.command, status: proc.status, exitCode: proc.exitCode, output, nextOffset: Math.max(size, from), droppedBefore: false };
  }

  async killBackground(id: string): Promise<boolean> {
    const proc = this.background.get(id);
    if (!proc || proc.status !== 'running' || !proc.pid) return false;
    const pid = proc.pid;
    await this.rawExec(`sh -c ${shQuote(`kill -TERM -- -${pid} 2>/dev/null || kill -TERM ${pid} 2>/dev/null; sleep 0.5; kill -KILL -- -${pid} 2>/dev/null || kill -KILL ${pid} 2>/dev/null; true`)}`, { timeoutMs: 15_000 });
    proc.status = 'killed';
    return true;
  }

  async listBackground(): Promise<BackgroundInfo[]> {
    return [...this.background.values()].map((p) => ({ id: p.id, command: p.command, status: p.status, exitCode: p.exitCode, startedAt: p.startedAt }));
  }

  // ------------------------------------------------------------------ file ops

  async readFile(path: string): Promise<Uint8Array> {
    const abs = this.resolve(path);
    return this.withSftp((sftp) => new Promise<Uint8Array>((resolve, reject) => sftp.readFile(abs, (err, data) => (err ? reject(sftpError(err, abs)) : resolve(data)))));
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    const abs = this.resolve(path);
    await this.mkdir(nodePath.posix.dirname(abs), { recursive: true });
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    await this.withSftp((sftp) => new Promise<void>((resolve, reject) => sftp.writeFile(abs, buf, (err) => (err ? reject(sftpError(err, abs)) : resolve()))));
  }

  async stat(path: string): Promise<FileStat | null> {
    const abs = this.resolve(path);
    return this.withSftp(async (sftp) => {
      const l = await new Promise<import('ssh2').Stats | null>((resolve, reject) => sftp.lstat(abs, (err, st) => (err ? (isNoSuchFile(err) ? resolve(null) : reject(sftpError(err, abs))) : resolve(st))));
      if (!l) return null;
      let s = l;
      if (l.isSymbolicLink()) {
        const target = await new Promise<import('ssh2').Stats | null>((resolve) => sftp.stat(abs, (err, st) => resolve(err ? null : st)));
        if (!target) return { type: 'other' as FileType, size: l.size, mtimeMs: l.mtime * 1000, isSymlink: true, mode: l.mode };
        s = target;
      }
      return { type: statType(s), size: s.size, mtimeMs: s.mtime * 1000, isSymlink: l.isSymbolicLink(), mode: s.mode };
    });
  }

  async readdir(path: string): Promise<DirEntry[]> {
    const abs = this.resolve(path);
    return this.withSftp(async (sftp) => {
      const list = await new Promise<import('ssh2').FileEntryWithStats[]>((resolve, reject) => sftp.readdir(abs, (err, l) => (err ? reject(sftpError(err, abs)) : resolve(l))));
      const out: DirEntry[] = [];
      for (const e of list) {
        if (e.filename === '.' || e.filename === '..') continue;
        let attrs = e.attrs;
        const isSymlink = attrs.isSymbolicLink();
        if (isSymlink) {
          const target = await new Promise<import('ssh2').Stats | null>((resolve) => sftp.stat(nodePath.posix.join(abs, e.filename), (err, st) => resolve(err ? null : st)));
          if (!target) {
            out.push({ name: e.filename, type: 'other', isSymlink: true });
            continue;
          }
          attrs = target;
        }
        out.push({ name: e.filename, type: statType(attrs), isSymlink, size: attrs.size, mtimeMs: attrs.mtime * 1000 });
      }
      return out;
    });
  }

  async mkdir(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    const abs = this.resolve(path);
    const recursive = options.recursive ?? true;
    await this.withSftp(async (sftp) => {
      const mk = (p: string) => new Promise<Error | null>((resolve) => sftp.mkdir(p, (err) => resolve(err ?? null)));
      const exists = (p: string) => new Promise<boolean>((resolve) => sftp.stat(p, (err, st) => resolve(!err && st.isDirectory())));
      if (await exists(abs)) return;
      if (!recursive) {
        const err = await mk(abs);
        if (err) throw sftpError(err, abs);
        return;
      }
      const parts = abs.split('/').filter(Boolean);
      // Find the deepest existing ancestor, then create downwards.
      let start = parts.length;
      while (start > 0 && !(await exists('/' + parts.slice(0, start).join('/')))) start--;
      for (let i = start + 1; i <= parts.length; i++) {
        const p = '/' + parts.slice(0, i).join('/');
        const err = await mk(p);
        if (err && !(await exists(p))) throw sftpError(err, p);
      }
    });
  }

  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    const abs = this.resolve(path);
    const st = await this.withSftp((sftp) => new Promise<import('ssh2').Stats | null>((resolve) => sftp.lstat(abs, (err, s) => resolve(err ? null : s))));
    if (!st) return;
    if (st.isDirectory()) {
      if (options.recursive) {
        const res = await this.rawExec(`rm -rf -- ${shQuote(abs)}`, { timeoutMs: 120_000 });
        if (res.exitCode !== 0) throw new EnvironmentError(`Could not remove ${abs}: ${res.stderr.trim()}`, 'EIO');
        return;
      }
      await this.withSftp((sftp) => new Promise<void>((resolve, reject) => sftp.rmdir(abs, (err) => (err ? reject(sftpError(err, abs)) : resolve()))));
      return;
    }
    await this.withSftp((sftp) => new Promise<void>((resolve, reject) => sftp.unlink(abs, (err) => (err ? reject(sftpError(err, abs)) : resolve()))));
  }

  async realpath(path: string): Promise<string> {
    const abs = this.resolve(path);
    return this.withSftp(async (sftp) => {
      const tail: string[] = [];
      let current = abs;
      for (;;) {
        const exists = await new Promise<boolean>((resolve) => sftp.lstat(current, (err) => resolve(!err)));
        if (exists) {
          const real = await new Promise<string | null>((resolve) => sftp.realpath(current, (err, p) => resolve(err ? null : p)));
          if (real) return tail.length ? nodePath.posix.join(real, ...tail.reverse()) : real;
          // Dangling symlink: follow it by hand.
          const link = await new Promise<string | null>((resolve) => sftp.readlink(current, (err, t) => resolve(err ? null : t)));
          if (link && tail.length < 64) {
            current = nodePath.posix.resolve(nodePath.posix.dirname(current), link);
            continue;
          }
        }
        const parent = nodePath.posix.dirname(current);
        if (parent === current) return abs;
        tail.push(nodePath.posix.basename(current));
        current = parent;
      }
    });
  }

  // -------------------------------------------------------------------- search

  async glob(pattern: string, options: GlobOptions = {}): Promise<GlobResult> {
    const limit = options.limit ?? 1000;
    let base = options.cwd ? this.resolve(options.cwd) : this._cwd;
    let pat = pattern;
    if (pattern.startsWith('/')) {
      const parts = pattern.split('/');
      const firstMagic = parts.findIndex((p) => /[*?[\]{}!]/.test(p));
      base = (firstMagic === -1 ? parts.slice(0, -1) : parts.slice(0, firstMagic)).join('/') || '/';
      pat = (firstMagic === -1 ? parts.slice(-1) : parts.slice(firstMagic)).join('/');
    }
    // List files with mtimes in one round trip; match the glob locally.
    const prune = `\\( -name .git -o -name node_modules -o -name .venv -o -name __pycache__ \\) -prune -o -type f`;
    // GNU find prints mtimes in one pass; BSD/macOS find has no -printf, so fall back to names only.
    const find =
      `cd ${shQuote(base)} 2>/dev/null || exit 0; ` +
      `if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then find . ${prune} -printf '%T@\\t%P\\n' 2>/dev/null | head -n 200000; ` +
      `else find . ${prune} -print 2>/dev/null | sed 's|^\\./|0\t|' | head -n 200000; fi`;
    const res = await this.rawExec(`sh -c ${shQuote(find)}`, { timeoutMs: 60_000, signal: options.signal, maxOutputChars: 20_000_000 });
    const match = globMatcher(pat);
    const found: { path: string; mtime: number }[] = [];
    for (const line of res.stdout.split('\n')) {
      const tab = line.indexOf('\t');
      if (tab === -1) continue;
      const rel = line.slice(tab + 1);
      if (match(rel)) found.push({ path: nodePath.posix.join(base, rel), mtime: Number(line.slice(0, tab)) || 0 });
    }
    found.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? -1 : 1));
    return { paths: found.slice(0, limit).map((f) => f.path), truncated: found.length > limit };
  }

  async grep(options: GrepOptions): Promise<GrepResult> {
    await this.platform();
    const target = options.path ? this.resolve(options.path) : this._cwd;
    const limit = options.limit ?? 500;
    if (this.hasRg) {
      const parser = new RipgrepJsonParser(limit, (p) => nodePath.posix.resolve(this._cwd, p));
      const cmd = `rg ${ripgrepArgs(options).map(shQuote).join(' ')} ${shQuote(target)}`;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const res = await this.rawExec(this.wrap(cmd, this._cwd), {
        timeoutMs: 60_000,
        signal: controller.signal,
        trackPid: true,
        maxOutputChars: 1000,
        onOutput: (c) => {
          if (c.stream === 'stdout' && !parser.feed(c.data)) controller.abort();
        },
      });
      options.signal?.removeEventListener('abort', onAbort);
      if (res.exitCode === 2 && parser.matches.length === 0) throw new EnvironmentError(res.stderr.trim() || 'ripgrep failed', 'EGREP');
      return { matches: parser.matches, truncated: parser.truncated, engine: 'ripgrep' };
    }
    const args = ['-rnIE', '--exclude-dir=.git', '--exclude-dir=node_modules'];
    if (options.ignoreCase) args.push('-i');
    if (options.glob) args.push(`--include=${options.glob.split('/').pop()}`);
    const cmd = `grep ${args.map(shQuote).join(' ')} -e ${shQuote(options.pattern)} -- ${shQuote(target)} | head -n ${limit + 1}`;
    const res = await this.rawExec(this.wrap(cmd, this._cwd), { timeoutMs: 60_000, signal: options.signal, trackPid: true, maxOutputChars: 5_000_000 });
    let parsed = parseGrepOutput(res.stdout, limit, (p) => nodePath.posix.resolve(this._cwd, p));
    if (parsed.matches.length === 0 && res.stdout.trim()) {
      // Single-file grep prints `line:text` without the file name.
      parsed = parseGrepOutput(res.stdout.split('\n').filter(Boolean).map((l) => `${target}:${l}`).join('\n'), limit, (p) => p);
    }
    return { ...parsed, engine: 'grep' };
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    if (this.client && this.state === 'connected') {
      for (const proc of this.background.values()) {
        if (proc.status === 'running') await this.killBackground(proc.id).catch(() => {});
      }
      if (this.bgDir) await this.rawExec(`rm -rf -- ${shQuote(this.bgDir)}`, { timeoutMs: 5000 }).catch(() => {});
    }
    this.closed = true;
    this.teardownClients();
    this.setState('closed');
  }
}

function statType(s: { isFile(): boolean; isDirectory(): boolean }): FileType {
  return s.isFile() ? 'file' : s.isDirectory() ? 'dir' : 'other';
}

function isNoSuchFile(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  return e.code === 2 || e.code === 'ENOENT' || /no such file/i.test(e.message ?? '');
}

function sftpError(err: unknown, path: string): Error {
  const e = err as { code?: number | string; message?: string };
  if (isNoSuchFile(err)) return Object.assign(new EnvironmentError(`No such file or directory: ${path}`, 'ENOENT'), {});
  if (e.code === 3 || /permission denied/i.test(e.message ?? '')) return new EnvironmentError(`Permission denied: ${path}`, 'EACCES');
  return new EnvironmentError(`${e.message ?? 'SFTP error'}: ${path}`, 'EIO');
}

function isConnectionError(err: unknown): boolean {
  const msg = errorMessage(err);
  return /not connected|no response from server|connection (lost|closed|reset)|ECONNRESET|EPIPE|channel open failure|socket/i.test(msg) && !(err instanceof EnvironmentError && ['ENOENT', 'EACCES', 'EHOSTKEY', 'EAUTH'].includes(err.code));
}
