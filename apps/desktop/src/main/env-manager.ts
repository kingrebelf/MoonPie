/**
 * Environments: where an agent's tools run. Builds harness environments from an `EnvSpec`, shares SSH and
 * remote-workspace connections between sessions, manages saved SSH hosts and runs the host-key dialog. Container
 * workspaces (Docker/Podman) are built by `ContainerManager` and shared like SSH connections.
 */
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  fingerprintOf,
  LocalEnvironment,
  parseKnownHosts,
  RemoteEnvironment,
  SshEnvironment,
  WebSocketWorkspaceTransport,
  type Environment,
  type HostKeyInfo,
  type SshConnectOptions,
  type WebSocketLike,
} from '@moonpie/harness';
import type { SshHostInput } from '../shared/api.js';
import { expandHome, parseJumpSpec, parseSshConfig, type SshConfigHost } from '../shared/ssh-config.js';
import { workspaceKey, type DirListing, type EnvSpec, type SshHost, type SshImportCandidate, type SshState, type SshStatus, type SshTestResult } from '../shared/types.js';
import { ContainerManager } from './container-env.js';
import { AppError, type AppContext } from './context.js';
import { writeFileAtomic } from './files.js';
import { fuzzyRank } from './fuzzy.js';
import { projects } from './server-api.js';
import type { Servers } from './servers.js';

export const sshSecret = (hostId: string) => `ssh:${hostId}`;

export interface EnvLease {
  env: Environment;
  label: string;
  release(): Promise<void>;
}

interface Shared {
  env: Promise<Environment>;
  refs: number;
  idle: NodeJS.Timeout | null;
  hostId: string | null;
}

const HOSTKEY_TIMEOUT_MS = 180_000;
const IGNORED = /(^|[\\/])(node_modules|\.git|\.venv|__pycache__|dist|out|target|\.next|\.cache)([\\/]|$)/;

export class EnvManager {
  private readonly shared = new Map<string, Shared>();
  private readonly status = new Map<string, SshStatus>();
  private readonly hostKeyWaiters = new Map<string, (trust: boolean) => void>();
  private readonly fileCache = new Map<string, { at: number; files: string[]; truncated: boolean }>();

  readonly containers: ContainerManager;

  constructor(
    private readonly ctx: AppContext,
    private readonly servers: Servers,
    containers?: ContainerManager,
  ) {
    this.containers = containers ?? new ContainerManager({ settings: () => ctx.settings.value.container, log: (level, message) => ctx.log(level, message) });
  }

  /** Key of a shared connection. A container workspace has one per image and network setting. */
  private leaseKey(spec: EnvSpec): string {
    return spec.kind === 'container' ? `${workspaceKey(spec)}\0${spec.image}\0${spec.network ? 'net' : 'nonet'}` : workspaceKey(spec);
  }

  /* ---------------------------------------------------------------- labels */

  tilde(p: string): string {
    const home = this.ctx.paths.home;
    return p === home ? '~' : p.startsWith(home + nodePath.sep) ? `~${p.slice(home.length)}` : p;
  }

  label(spec: EnvSpec): string {
    if (spec.kind === 'local') return this.tilde(spec.cwd);
    if (spec.kind === 'ssh') return `${this.host(spec.hostId)?.name ?? 'unknown host'}:${spec.cwd}`;
    if (spec.kind === 'container') return `${this.tilde(spec.cwd)} · container ${spec.image}${spec.network ? '' : ' (offline)'}`;
    return `${spec.projectName || spec.projectId} · server project`;
  }

  /* ------------------------------------------------------------- SSH hosts */

  hosts(): SshHost[] {
    return this.ctx.settings.value.ssh.hosts;
  }

  host(id: string): SshHost | null {
    return this.hosts().find((h) => h.id === id) ?? null;
  }

  async saveHost(input: SshHostInput): Promise<SshHost> {
    const id = input.id ?? randomUUID().slice(0, 8);
    if (input.jumpHostId && (input.jumpHostId === id || !this.host(input.jumpHostId))) throw new AppError('invalid_request', 'The jump host does not exist.');
    if (input.jumpHostId && this.jumpChain(input.jumpHostId).includes(id)) throw new AppError('invalid_request', 'That jump host connects through this host: the chain would loop.');
    if (input.secret === null) await this.ctx.secrets.delete(sshSecret(id));
    else if (typeof input.secret === 'string' && input.secret !== '') await this.ctx.secrets.set(sshSecret(id), input.secret);
    if (input.auth === 'agent') await this.ctx.secrets.delete(sshSecret(id));
    const saved: SshHost = {
      id,
      name: input.name,
      host: input.host,
      port: input.port,
      username: input.username,
      auth: input.auth,
      keyPath: input.auth === 'key' ? input.keyPath : null,
      hasSecret: this.ctx.secrets.has(sshSecret(id)),
      jumpHostId: input.jumpHostId,
      keepaliveSec: input.keepaliveSec,
      defaultCwd: input.defaultCwd,
    };
    this.ctx.settings.update((s) => {
      const i = s.ssh.hosts.findIndex((h) => h.id === id);
      if (i >= 0) s.ssh.hosts[i] = saved;
      else s.ssh.hosts.push(saved);
    });
    await this.disconnectHost(id);
    return saved;
  }

  async removeHost(id: string): Promise<void> {
    await this.disconnectHost(id);
    await this.ctx.secrets.delete(sshSecret(id));
    this.status.delete(id);
    this.ctx.settings.update((s) => {
      s.ssh.hosts = s.ssh.hosts.filter((h) => h.id !== id);
      for (const h of s.ssh.hosts) if (h.jumpHostId === id) h.jumpHostId = null;
    });
  }

  private jumpChain(id: string): string[] {
    const chain: string[] = [];
    let cur: string | null = id;
    while (cur && !chain.includes(cur) && chain.length < 8) {
      chain.push(cur);
      cur = this.host(cur)?.jumpHostId ?? null;
    }
    return chain;
  }

  /** Harness connect options for a saved host, including its jump chain (at most 4 hops). */
  connectOptions(host: SshHost, depth = 0): SshConnectOptions {
    const secret = this.ctx.secrets.get(sshSecret(host.id));
    const opts: SshConnectOptions = {
      host: host.host,
      port: host.port,
      username: host.username,
      keepaliveIntervalMs: host.keepaliveSec * 1000,
    };
    if (host.auth === 'key') {
      if (!host.keyPath) throw new AppError('ssh_config', `Host "${host.name}" uses a key file but none is set.`);
      opts.privateKeyPath = expandHome(host.keyPath, this.ctx.paths.home);
      if (secret) opts.passphrase = secret;
    } else if (host.auth === 'password') {
      if (secret === null) throw new AppError('ssh_config', `No password is stored for "${host.name}". Edit the host and enter it again.`);
      opts.password = secret;
    } else {
      const sock = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK;
      if (!sock) throw new AppError('ssh_config', 'No SSH agent is running (SSH_AUTH_SOCK is not set). Start an agent or use a key file.');
      opts.agent = sock;
    }
    if (host.jumpHostId && depth < 4) {
      const jump = this.host(host.jumpHostId);
      if (!jump) throw new AppError('ssh_config', `The jump host of "${host.name}" no longer exists.`);
      opts.jumpHost = this.connectOptions(jump, depth + 1);
    }
    return opts;
  }

  /* ---------------------------------------------------------- host keys */

  private promptHostKey(host: SshHost | null, label: string, info: HostKeyInfo): Promise<boolean> {
    const requestId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const done = (trust: boolean) => {
        clearTimeout(timer);
        if (!this.hostKeyWaiters.delete(requestId)) return;
        this.ctx.emit({ type: 'ssh.hostkey.done', requestId });
        this.ctx.log('info', `ssh: host key ${info.fingerprint} for ${info.host}:${info.port} (${info.status}) ${trust ? 'trusted' : 'rejected'}`);
        resolve(trust);
      };
      const timer = setTimeout(() => done(false), HOSTKEY_TIMEOUT_MS);
      this.hostKeyWaiters.set(requestId, done);
      this.ctx.emit({
        type: 'ssh.hostkey',
        prompt: { requestId, hostId: host?.id ?? null, hostLabel: label, host: info.host, port: info.port, keyType: info.keyType, fingerprint: info.fingerprint, status: info.status },
      });
    });
  }

  answerHostKey(requestId: string, trust: boolean): void {
    this.hostKeyWaiters.get(requestId)?.(trust);
  }

  async knownHosts(): Promise<{ path: string; entries: { host: string; keyType: string; fingerprint: string }[] }> {
    const raw = await fs.readFile(this.ctx.paths.knownHosts, 'utf8').catch(() => '');
    const entries = parseKnownHosts(raw).map((e) => ({ host: e.hosts, keyType: e.keyType, fingerprint: safeFingerprint(e.keyBase64) }));
    return { path: this.ctx.paths.knownHosts, entries };
  }

  /** Remove the keys this app trusted for a host. `~/.ssh/known_hosts` is never modified. */
  async forgetHostKey(hostPattern: string): Promise<number> {
    const raw = await fs.readFile(this.ctx.paths.knownHosts, 'utf8').catch(() => '');
    const lines = raw.split('\n');
    const kept = lines.filter((l) => l.trim() === '' || l.split(/\s+/)[0] !== hostPattern);
    const removed = lines.length - kept.length;
    if (removed > 0) await writeFileAtomic(this.ctx.paths.knownHosts, kept.join('\n'));
    return removed;
  }

  /* ----------------------------------------------------------- status */

  private setStatus(hostId: string, state: SshState, detail?: string): void {
    const prev = this.status.get(hostId);
    const next: SshStatus = { hostId, state, detail, connections: prev?.connections ?? 0 };
    this.status.set(hostId, next);
    this.ctx.emit({ type: 'ssh.status', status: next });
  }

  private bumpConnections(hostId: string, delta: number): void {
    const prev = this.status.get(hostId) ?? { hostId, state: 'idle' as SshState, connections: 0 };
    const next = { ...prev, connections: Math.max(0, prev.connections + delta) };
    this.status.set(hostId, next);
    this.ctx.emit({ type: 'ssh.status', status: next });
  }

  statuses(): SshStatus[] {
    return this.hosts().map((h) => this.status.get(h.id) ?? { hostId: h.id, state: 'idle', connections: 0 });
  }

  /* ------------------------------------------------------------ connect */

  private async connectSsh(host: SshHost, cwd: string | undefined): Promise<SshEnvironment> {
    this.setStatus(host.id, 'connecting');
    try {
      const env = await SshEnvironment.connect({
        ...this.connectOptions(host),
        cwd,
        knownHostsPath: this.ctx.paths.knownHosts,
        onHostKey: (info) => this.promptHostKey(host, host.name, info),
        onStateChange: (state, detail) => this.setStatus(host.id, state, detail),
      });
      this.setStatus(host.id, 'connected');
      return env;
    } catch (err) {
      const message = sshErrorMessage(err);
      this.setStatus(host.id, 'error', message);
      throw new AppError('ssh_failed', `Could not connect to ${host.name}: ${message}`);
    }
  }

  private async connectProject(spec: Extract<EnvSpec, { kind: 'project' }>): Promise<Environment> {
    const auth = this.servers.auth(spec.serverId);
    const id = `project:${spec.projectId}`;
    try {
      const WS = globalThis.WebSocket as unknown as new (url: string, init?: unknown) => WebSocketLike;
      const socket = new WS(projects.workspaceUrl(auth, spec.projectId), auth.apiKey ? { headers: { authorization: `Bearer ${auth.apiKey}` } } : undefined);
      return await RemoteEnvironment.connect({ transport: new WebSocketWorkspaceTransport(socket), id });
    } catch (wsErr) {
      try {
        return await RemoteEnvironment.connect({ baseUrl: projects.workspaceHttpMount(auth, spec.projectId), token: auth.apiKey ?? undefined, id });
      } catch {
        throw new AppError('workspace_failed', `Could not open the workspace of project "${spec.projectName}": ${(wsErr as Error).message}`);
      }
    }
  }

  /** Get an environment for a spec. Call `release()` when the session or task is done with it. */
  async acquire(spec: EnvSpec): Promise<EnvLease> {
    const label = this.label(spec);
    if (spec.kind === 'local') {
      const st = await fs.stat(spec.cwd).catch(() => null);
      if (!st?.isDirectory()) throw new AppError('no_folder', `The folder ${spec.cwd} does not exist.`);
      const env = new LocalEnvironment({ cwd: spec.cwd, shell: this.ctx.settings.value.shell.path ?? undefined, id: `local:${spec.cwd}` });
      return { env, label, release: () => env.dispose().catch(() => {}) };
    }
    const key = this.leaseKey(spec);
    let entry = this.shared.get(key);
    if (!entry) {
      const hostId = spec.kind === 'ssh' ? spec.hostId : null;
      let promise: Promise<Environment>;
      if (spec.kind === 'ssh') {
        const host = this.host(spec.hostId);
        if (!host) throw new AppError('no_host', 'That SSH host was removed.');
        promise = this.connectSsh(host, spec.cwd);
      } else if (spec.kind === 'container') {
        const containerSpec = spec;
        promise = (async () => {
          const st = await fs.stat(containerSpec.cwd).catch(() => null);
          if (!st?.isDirectory()) throw new AppError('no_folder', `The folder ${containerSpec.cwd} does not exist.`);
          return this.containers.environment(containerSpec);
        })();
      } else promise = this.connectProject(spec);
      entry = { env: promise, refs: 0, idle: null, hostId };
      this.shared.set(key, entry);
      promise.catch(() => {
        if (this.shared.get(key) === entry) this.shared.delete(key);
      });
    }
    if (entry.idle) {
      clearTimeout(entry.idle);
      entry.idle = null;
    }
    entry.refs++;
    const held = entry;
    let env: Environment;
    try {
      env = await held.env;
    } catch (err) {
      held.refs--;
      throw err;
    }
    if (held.hostId) this.bumpConnections(held.hostId, 1);
    let released = false;
    return {
      env,
      label,
      release: async () => {
        if (released) return;
        released = true;
        held.refs--;
        if (held.hostId) this.bumpConnections(held.hostId, -1);
        if (held.refs > 0) return;
        // Keep the connection warm briefly: the next message or the folder browser usually wants it again.
        held.idle = setTimeout(() => {
          if (held.refs > 0 || this.shared.get(key) !== held) return;
          this.shared.delete(key);
          void env.dispose().catch(() => {});
          // The warm connection is gone now; until then the host stays shown as connected.
          if (held.hostId && (this.status.get(held.hostId)?.connections ?? 0) === 0) this.setStatus(held.hostId, 'idle');
        }, 60_000);
        held.idle.unref();
      },
    };
  }

  /**
   * A lease on an environment only when its connection is already open (or opening). Used for looking things up
   * without dialling an SSH host or a server just because a transcript is on screen. Local folders always qualify.
   */
  async acquireIfOpen(spec: EnvSpec): Promise<EnvLease | null> {
    if (spec.kind !== 'local' && !this.shared.has(this.leaseKey(spec))) return null;
    return this.acquire(spec).catch(() => null);
  }

  async disconnectHost(hostId: string): Promise<void> {
    for (const [key, entry] of [...this.shared]) {
      if (entry.hostId !== hostId) continue;
      this.shared.delete(key);
      if (entry.idle) clearTimeout(entry.idle);
      await entry.env.then((e) => e.dispose()).catch(() => {});
    }
    const prev = this.status.get(hostId);
    if (prev) this.setStatus(hostId, 'idle');
  }

  async dispose(): Promise<void> {
    for (const done of this.hostKeyWaiters.values()) done(false);
    const all = [...this.shared.values()];
    this.shared.clear();
    await Promise.all(all.map((e) => (e.idle && clearTimeout(e.idle), e.env.then((env) => env.dispose()).catch(() => {}))));
    await this.containers.dispose().catch(() => {});
  }

  async testHost(hostId: string): Promise<SshTestResult> {
    const host = this.host(hostId);
    if (!host) throw new AppError('no_host', 'That SSH host was removed.');
    const started = Date.now();
    let env: SshEnvironment | null = null;
    try {
      env = await this.connectSsh(host, undefined);
      const info = await env.platform();
      return { ok: true, latencyMs: Date.now() - started, os: info.os, shell: info.shell, home: info.home, user: info.user, hostname: info.hostname };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: err instanceof AppError ? err.message : sshErrorMessage(err) };
    } finally {
      await env?.dispose().catch(() => {});
      const s = this.status.get(hostId);
      if (s && s.connections === 0 && s.state !== 'error') this.setStatus(hostId, 'idle');
    }
  }

  /* -------------------------------------------------------------- import */

  private async readSshConfig(path?: string): Promise<{ path: string; hosts: SshConfigHost[]; error?: string }> {
    const file = path ?? nodePath.join(this.ctx.paths.home, '.ssh', 'config');
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (err) {
      return { path: file, hosts: [], error: (err as NodeJS.ErrnoException).code === 'ENOENT' ? `There is no file at ${this.tilde(file)}.` : `Could not read ${this.tilde(file)}.` };
    }
    const parsed = parseSshConfig(text, { home: this.ctx.paths.home, defaultUser: os.userInfo().username });
    return { path: file, hosts: parsed.hosts };
  }

  async importScan(path?: string): Promise<{ path: string; candidates: SshImportCandidate[]; error?: string }> {
    const { path: file, hosts, error } = await this.readSshConfig(path);
    const names = new Set(this.hosts().map((h) => h.name));
    return { path: file, error, candidates: hosts.map((h) => ({ ...h, exists: names.has(h.alias) })) };
  }

  async importApply(aliases: string[], path?: string): Promise<SshHost[]> {
    const { hosts } = await this.readSshConfig(path);
    const byAlias = new Map(hosts.map((h) => [h.alias, h]));
    const created: SshHost[] = [];
    const ensure = async (alias: string, depth: number): Promise<SshHost | null> => {
      const existing = this.hosts().find((h) => h.name === alias);
      if (existing) return existing;
      const cfg = byAlias.get(alias);
      if (!cfg || depth > 4) return null;
      let jumpHostId: string | null = null;
      if (cfg.proxyJump) {
        let jump = await ensure(cfg.proxyJump, depth + 1);
        if (!jump) {
          const spec = parseJumpSpec(cfg.proxyJump);
          jump = await this.saveHost({ name: cfg.proxyJump, host: spec.host, port: spec.port, username: spec.username ?? cfg.username ?? os.userInfo().username, auth: 'agent', keyPath: null, jumpHostId: null, keepaliveSec: 15, defaultCwd: null });
          created.push(jump);
        }
        jumpHostId = jump.id;
      }
      const host = await this.saveHost({
        name: cfg.alias,
        host: cfg.host,
        port: cfg.port,
        username: cfg.username ?? os.userInfo().username,
        auth: cfg.keyPath ? 'key' : 'agent',
        keyPath: cfg.keyPath,
        jumpHostId,
        keepaliveSec: cfg.keepaliveSec ?? 15,
        defaultCwd: null,
      });
      created.push(host);
      return host;
    };
    for (const alias of aliases) await ensure(alias, 0);
    return created;
  }

  /* -------------------------------------------------------------- browse */

  async browse(target: { kind: 'local' } | { kind: 'ssh'; hostId: string } | { kind: 'project'; serverId: string; projectId: string }, path: string): Promise<DirListing> {
    if (target.kind === 'local') {
      const dir = nodePath.resolve(path ? expandHome(path, this.ctx.paths.home) : this.ctx.paths.home);
      const dirents = await fs.readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
        throw new AppError('browse_failed', err.code === 'EACCES' ? `You may not read ${dir}.` : `Cannot open ${dir}.`);
      });
      const entries = await Promise.all(
        dirents.slice(0, 3000).map(async (d) => {
          let type: 'file' | 'dir' | 'other' = d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other';
          if (d.isSymbolicLink()) {
            const st = await fs.stat(nodePath.join(dir, d.name)).catch(() => null);
            type = st?.isDirectory() ? 'dir' : st?.isFile() ? 'file' : 'other';
          }
          return { name: d.name, type };
        }),
      );
      const parent = nodePath.dirname(dir);
      return { path: dir, parent: parent === dir ? null : parent, entries: sortEntries(entries), truncated: dirents.length > 3000 };
    }
    const spec: EnvSpec = target.kind === 'ssh' ? { kind: 'ssh', hostId: target.hostId, cwd: '~' } : { kind: 'project', serverId: target.serverId, projectId: target.projectId, projectName: '' };
    const lease = await this.acquire(spec);
    try {
      const env = lease.env;
      const dir = path ? env.resolve(path) : env.cwd;
      const list = await env.readdir(dir);
      const parent = env.path.dirname(dir);
      return {
        path: dir,
        parent: parent === dir ? null : parent,
        entries: sortEntries(list.slice(0, 3000).map((e) => ({ name: e.name, type: e.type }))),
        truncated: list.length > 3000,
      };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('browse_failed', `Cannot open that folder: ${(err as Error).message}`);
    } finally {
      await lease.release();
    }
  }

  /** Fuzzy file search for @-mentions. The file list of a workspace is cached for a short while. */
  async searchFiles(spec: EnvSpec, query: string, limit = 30): Promise<{ files: string[]; truncated: boolean }> {
    const key = this.leaseKey(spec);
    let cached = this.fileCache.get(key);
    if (!cached || Date.now() - cached.at > 20_000) {
      const lease = await this.acquire(spec);
      try {
        const env = lease.env;
        const res = await env.glob('**/*', { cwd: env.cwd, limit: 8000, signal: AbortSignal.timeout(6000) });
        const root = env.cwd.replace(/[\\/]+$/, '');
        const files = res.paths.map((p) => (p.startsWith(root) ? p.slice(root.length + 1) : p)).filter((p) => p && !IGNORED.test(p));
        cached = { at: Date.now(), files, truncated: res.truncated };
        this.fileCache.set(key, cached);
        if (this.fileCache.size > 24) this.fileCache.delete(this.fileCache.keys().next().value!);
      } catch (err) {
        if (err instanceof AppError) throw err;
        return { files: [], truncated: false };
      } finally {
        await lease.release();
      }
    }
    return { files: fuzzyRank(query, cached.files, limit), truncated: cached.truncated };
  }

  addRecentFolder(path: string): string[] {
    return this.ctx.settings.update((s) => {
      s.recentFolders = [path, ...s.recentFolders.filter((p) => p !== path)].slice(0, 12);
    }).recentFolders;
  }
}

function sortEntries<T extends { name: string; type: string }>(entries: T[]): T[] {
  return entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

function safeFingerprint(keyBase64: string): string {
  try {
    return fingerprintOf(Buffer.from(keyBase64, 'base64'));
  } catch {
    return '(unreadable key)';
  }
}

export function sshErrorMessage(err: unknown): string {
  const e = err as { message?: string; level?: string; code?: string };
  const msg = e?.message ?? String(err);
  if (/All configured authentication methods failed/i.test(msg)) return 'The server rejected the login (wrong key, passphrase, password or user name).';
  if (/host key/i.test(msg) && /reject|not trusted|verification/i.test(msg)) return 'The host key was not trusted.';
  if (e?.code === 'ECONNREFUSED') return 'Connection refused: no SSH server is listening there.';
  if (e?.code === 'ENOTFOUND') return 'The host name could not be resolved.';
  if (e?.code === 'ETIMEDOUT' || /Timed out/i.test(msg)) return 'The connection timed out.';
  if (/bad passphrase|bad decrypt|Encrypted private.*no passphrase/i.test(msg)) return 'The key file needs a passphrase, or the stored passphrase is wrong.';
  if (e?.code === 'ENOENT') return `File not found: ${msg.replace(/^ENOENT: no such file or directory, open /, '')}`;
  return msg;
}
