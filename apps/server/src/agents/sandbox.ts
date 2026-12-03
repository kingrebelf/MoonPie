import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { EnvironmentError, isInside, shQuote } from '@moonpie/harness';
import type { AgentsConfig, SandboxInfo, SandboxNetwork } from '@moonpie/shared';
import { EGRESS_MOUNT, EGRESS_RELAY_PORT } from './egress-proxy.js';
import { encodeBpf, seccompProgram } from './seccomp.js';

export const SANDBOX_HOME = '/home/agent';

/** Folder names that hold credentials wherever they are: never mounted into a sandbox. */
const SECRET_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.pki', '.netrc', '.git-credentials', '.config', '.mozilla', '.thunderbird', '.vault-token', 'keyrings', 'secrets']);
/** Host system folders that hold configuration, secrets or live state, not toolchains. */
const SYSTEM_REFUSED = ['/etc', '/root', '/proc', '/sys', '/dev', '/run', '/var', '/boot', '/tmp', '/home'];
/** Toolchain folders inside a home dot-folder that may be mounted (their parents hold credentials: `~/.cargo/credentials.toml`). */
const HOME_TOOLCHAINS = ['.cargo/bin', '.rustup/toolchains', '.nvm/versions', '.pyenv/versions', '.local/bin', '.local/lib', '.bun/bin', '.deno/bin', '.volta/bin', '.volta/tools', '.sdkman/candidates', '.juliaup/bin', '.go/bin'];

/**
 * Why a folder must not be mounted read-only into every sandbox (`agents.sandbox.extra_ro_binds`), or null when it
 * may. `real` is the resolved absolute path. Refused: the data directory and anything holding it, the home itself and
 * anything holding it, credential folders anywhere (`.ssh`, `.gnupg`, `.aws`, `.config` ...), the system's
 * configuration and state (`/etc`, `/root`, `/var`, `/proc` ...), all of `/home` but the server user's own toolchains,
 * and hidden folders in the home other than known toolchain folders (`~/.cargo/bin`, `~/.rustup/toolchains` ...).
 */
export function refusedBindReason(real: string, dataHome: string, userHome: string): string | null {
  if (real === '/') return 'the root folder';
  if (isInside(real, dataHome) || isInside(dataHome, real)) return 'it holds, or is inside, the data directory';
  if (isInside(real, userHome)) return 'it is, or holds, the server user\'s home';
  const segments = real.split('/').filter(Boolean);
  const secret = segments.find((segment) => SECRET_SEGMENTS.has(segment));
  if (secret) return `${secret} holds credentials`;
  if (isInside(userHome, real)) {
    const rel = real.slice(userHome.length + 1);
    if (rel.startsWith('.') && !HOME_TOOLCHAINS.some((tool) => rel === tool || rel.startsWith(`${tool}/`))) return 'a hidden folder of the home holds settings and often credentials; mount the toolchain\'s own bin or versions folder instead';
    return null;
  }
  const system = SYSTEM_REFUSED.find((dir) => isInside(dir, real));
  if (system) return `${system} holds system configuration or other users' data`;
  return null;
}
const SANDBOX_UID = 1000;
const HOST_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
/** `env`, to start a launcher with exactly the environment it is given (see `BubblewrapSandbox.wrapArgv`). */
const ENV_BIN = ['/usr/bin/env', '/bin/env'].find((path) => existsSync(path)) ?? null;
/** The descriptor the seccomp program is handed to bwrap on (`--seccomp 9`, opened by the host shell). */
const SECCOMP_FD = 9;

/**
 * Write the seccomp program for this machine to `stateDir/seccomp.bpf` (0600) and return its path, or null with the
 * reason when this architecture has no program.
 */
export function writeSeccompFilter(stateDir: string): { path: string } | { path: null; why: string } {
  const program = seccompProgram();
  if (!program) return { path: null, why: `no seccomp program for the ${process.arch} architecture (x64 and arm64 only)` };
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'seccomp.bpf');
  writeFileSync(path, encodeBpf(program), { mode: 0o600 });
  chmodSync(path, 0o600);
  return { path };
}

export interface SandboxRun {
  /** The project directory: the only writable host path. Mounted at the same path inside. */
  projectDir: string;
  /** Working directory (inside the project). */
  cwd: string;
  network: SandboxNetwork;
  env?: Record<string, string>;
  /** Largest file the command may write (the project's remaining quota, capped by the configured limit). */
  maxFileBytes?: number;
}

export interface Sandbox {
  readonly info: SandboxInfo;
  /** Environment of the host shell that launches the sandbox. Nothing of the server's own environment. */
  readonly hostEnv: Record<string, string>;
  /** The network a project gets when it asks for `requested` (a mode this server cannot give falls back to `none`). */
  network(requested: SandboxNetwork): SandboxNetwork;
  /** A line for the host's `/bin/bash -c` that runs `command` confined. Throws when execution is unavailable. */
  wrapShell(command: string, run: SandboxRun): string;
  /** The same for a program started without a shell (stdio MCP servers). */
  wrapArgv(argv: string[], run: SandboxRun): { command: string; args: string[]; env: Record<string, string> };
}

export interface SandboxDeps {
  config: () => AgentsConfig;
  /** `MOONPIE_HOME`. Nothing under it except the project is ever mounted. */
  home: string;
  /** Scratch directory for generated files (passwd, group). */
  stateDir: string;
  /**
   * Directory of the egress proxy socket, or null when the proxy is not running. With the project directory: that
   * project's own socket directory (its traffic is counted for it), or the shared one.
   */
  egressDir: (projectDir?: string) => string | null;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}

function which(name: string): string | null {
  if (isAbsolute(name)) return existsSync(name) ? name : null;
  for (const dir of (process.env.PATH ?? HOST_PATH).split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function probe(command: string, args: string[], timeoutMs = 5000, env?: Record<string, string>): Promise<{ ok: boolean; output: string }> {
  return new Promise((done) => {
    let output = '';
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ ok, output: output.trim().slice(0, 500) });
    };
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: env ?? { PATH: HOST_PATH } });
    } catch (error) {
      output = String(error);
      return finish(false);
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      output += ' (timed out)';
      finish(false);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.on('error', (error) => {
      output += error.message;
      finish(false);
    });
    child.on('close', (code) => finish(code === 0));
  });
}

/** `ulimit` lines for the shell that execs the command. `-u` only inside a user namespace (it counts per namespace). */
function limitScript(limits: AgentsConfig['sandbox']['limits'], maxFileBytes: number | undefined, withNproc: boolean): string {
  const fileBytes = Math.min(limits.max_file_mb * 1024 * 1024, maxFileBytes ?? Number.MAX_SAFE_INTEGER);
  const parts = [
    'ulimit -c 0',
    `ulimit -n ${limits.open_files}`,
    `ulimit -t ${limits.cpu_seconds}`,
    `ulimit -f ${Math.max(1, Math.floor(fileBytes / 1024))}`,
  ];
  if (withNproc) parts.push(`ulimit -u ${limits.max_processes}`);
  return parts.map((part) => `${part} 2>/dev/null`).join('; ');
}

class UnavailableSandbox implements Sandbox {
  readonly hostEnv = { PATH: HOST_PATH };
  constructor(readonly info: SandboxInfo) {}
  network(): SandboxNetwork {
    return 'none';
  }
  wrapShell(): string {
    throw new EnvironmentError(this.info.detail, 'ESANDBOX');
  }
  wrapArgv(): never {
    throw new EnvironmentError(this.info.detail, 'ESANDBOX');
  }
}

/** No isolation: the command runs as the server user. Only reachable with `agents.allow_unsandboxed`. */
class RestrictedSandbox implements Sandbox {
  readonly info: SandboxInfo;
  readonly hostEnv: Record<string, string>;
  constructor(private readonly deps: SandboxDeps, why: string) {
    this.hostEnv = { PATH: HOST_PATH, HOME: '/nonexistent', LANG: 'C.UTF-8' };
    this.info = {
      backend: 'restricted',
      secure: false,
      exec_available: true,
      cgroup_limits: false,
      network_modes: ['host'],
      detail: `INSECURE: ${why}; agent commands run unconfined as the server user because agents.allow_unsandboxed is on. They can read every file that user can, including the server's secrets and other projects.`,
    };
  }
  network(): SandboxNetwork {
    return 'host';
  }
  private envPrefix(run: SandboxRun): string {
    const env: Record<string, string> = { HOME: run.projectDir, TERM: 'dumb', GIT_TERMINAL_PROMPT: '0', ...(run.env ?? {}) };
    return Object.entries(env)
      .filter(([name]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      .map(([name, value]) => `export ${name}=${shQuote(value)}`)
      .join('; ');
  }
  wrapShell(command: string, run: SandboxRun): string {
    const limits = limitScript(this.deps.config().sandbox.limits, run.maxFileBytes, false);
    return `${limits}; ${this.envPrefix(run)}; cd ${shQuote(run.cwd)} && exec /bin/bash -c ${shQuote(command)}`;
  }
  wrapArgv(argv: string[], run: SandboxRun): { command: string; args: string[]; env: Record<string, string> } {
    const line = `${this.envPrefix(run)}; cd ${shQuote(run.cwd)} && exec ${argv.map(shQuote).join(' ')}`;
    return { command: '/bin/bash', args: ['-c', line], env: this.hostEnv };
  }
}

class BubblewrapSandbox implements Sandbox {
  readonly info: SandboxInfo;
  readonly hostEnv: Record<string, string>;
  private readonly passwd: string;
  private readonly group: string;
  private readonly systemBinds: string[];
  private readonly toolBinds: string[] = [];
  private readonly extraPath: string[] = [];

  constructor(
    private readonly deps: SandboxDeps,
    private readonly bwrap: string,
    private readonly scope: { systemdRun: string; env: Record<string, string> } | null,
    private readonly relay: boolean,
    /** The seccomp program file (`agents.sandbox.seccomp`), or null for none. */
    private readonly seccomp: string | null = null,
  ) {
    mkdirSync(deps.stateDir, { recursive: true });
    this.passwd = join(deps.stateDir, 'passwd');
    this.group = join(deps.stateDir, 'group');
    writeFileSync(this.passwd, `root:x:0:0:root:/root:/usr/sbin/nologin\nagent:x:${SANDBOX_UID}:${SANDBOX_UID}:agent:${SANDBOX_HOME}:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n`);
    writeFileSync(this.group, `root:x:0:\nagent:x:${SANDBOX_UID}:\nnogroup:x:65534:\n`);
    this.hostEnv = { PATH: HOST_PATH, ...(scope?.env ?? {}) };

    // The operating system, read-only. On merged-/usr systems /bin, /lib ... are links into /usr.
    const binds: string[] = ['--ro-bind', '/usr', '/usr'];
    for (const dir of ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']) {
      try {
        const stat = lstatSync(dir);
        if (stat.isSymbolicLink()) binds.push('--symlink', readlinkSync(dir), dir);
        else if (stat.isDirectory()) binds.push('--ro-bind', dir, dir);
      } catch {
        // not on this system
      }
    }
    binds.push('--dir', '/etc');
    // Only what programs need to run and to verify TLS: no host users, no host names, no resolver.
    for (const file of ['/etc/ssl', '/etc/ca-certificates', '/etc/pki', '/etc/alternatives', '/etc/ld.so.cache', '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/localtime', '/etc/mime.types', '/etc/os-release', '/etc/nsswitch.conf']) {
      if (existsSync(file)) binds.push('--ro-bind', file, file);
    }
    binds.push('--ro-bind', this.passwd, '/etc/passwd', '--ro-bind', this.group, '/etc/group');
    this.systemBinds = binds;

    const config = deps.config().sandbox;
    const refuse = (dir: string): boolean => {
      const real = realpathSync(dir);
      // Never anything that holds, or is held by, the data directory or the server user's home.
      return isInside(real, deps.home) || isInside(deps.home, real) || real === '/' || real === homedir() || isInside(real, homedir());
    };
    for (const dir of config.extra_ro_binds) {
      try {
        const why = isAbsolute(dir) ? refusedBindReason(realpathSync(dir), resolve(deps.home), homedir()) : 'not an absolute path';
        if (why) {
          deps.log?.('ignored agents.sandbox.extra_ro_binds entry', { dir, why });
          continue;
        }
        this.toolBinds.push('--ro-bind', dir, dir);
        if (existsSync(join(dir, 'bin'))) this.extraPath.push(join(dir, 'bin'));
      } catch {
        deps.log?.('agents.sandbox.extra_ro_binds entry does not exist', { dir });
      }
    }
    if (config.bind_node && !isInside('/usr', process.execPath)) {
      const bin = dirname(process.execPath);
      const prefix = dirname(bin);
      try {
        const looksLikePrefix = bin.endsWith('/bin') && (existsSync(join(prefix, 'lib', 'node_modules')) || existsSync(join(prefix, 'include', 'node')));
        if (looksLikePrefix && !refuse(prefix)) {
          // At a neutral path: mounting it where it lives would reveal the server user's directory names.
          this.toolBinds.push('--ro-bind', prefix, '/opt/moonpie/node');
          this.extraPath.push('/opt/moonpie/node/bin');
        } else {
          this.toolBinds.push('--ro-bind', process.execPath, '/opt/moonpie/bin/node');
          this.extraPath.push('/opt/moonpie/bin');
        }
      } catch {
        // node stays unavailable inside
      }
    }

    const modes: SandboxNetwork[] = ['none'];
    if (relay) modes.push('egress');
    if (config.allow_host_network) modes.push('host');
    const net = relay
      ? 'outbound HTTP(S) to public addresses only, through the guarded proxy'
      : 'no network (python3 is needed in /usr/bin for the egress relay)';
    this.info = {
      backend: 'bubblewrap',
      secure: true,
      exec_available: true,
      cgroup_limits: scope !== null,
      network_modes: modes,
      detail: `bubblewrap: commands see a read-only system and the project directory only; own pid, ipc, uts and user namespaces; ${net}; rlimits${scope ? ' and cgroup quotas' : ''}${seccomp ? '; a seccomp filter' : ''}.`,
    };
  }

  network(requested: SandboxNetwork): SandboxNetwork {
    if (requested === 'host') return this.deps.config().sandbox.allow_host_network ? 'host' : this.network('egress');
    if (requested === 'egress') return this.relay && this.deps.egressDir() ? 'egress' : 'none';
    return 'none';
  }

  private sandboxEnv(run: SandboxRun, network: SandboxNetwork): Record<string, string> {
    const env: Record<string, string> = {
      PATH: [...this.extraPath, HOST_PATH].join(':'),
      HOME: SANDBOX_HOME,
      USER: 'agent',
      LOGNAME: 'agent',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      TERM: 'dumb',
      TMPDIR: '/tmp',
      GIT_TERMINAL_PROMPT: '0',
      MOONPIE_SANDBOX: '1',
      MOONPIE_PROJECT: run.projectDir,
    };
    if (network === 'egress') {
      const proxy = `http://127.0.0.1:${EGRESS_RELAY_PORT}`;
      Object.assign(env, { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, ALL_PROXY: proxy, NO_PROXY: '', no_proxy: '' });
    }
    for (const [name, value] of Object.entries(run.env ?? {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string') env[name] = value;
    }
    return env;
  }

  private prefix(run: SandboxRun): { argv: string[]; network: SandboxNetwork } {
    const config = this.deps.config().sandbox;
    const limits = config.limits;
    const project = resolve(run.projectDir);
    if (isInside(project, this.deps.home) || !isAbsolute(project)) throw new EnvironmentError('refusing to mount a directory that holds the data directory', 'ESANDBOX');
    const cwd = isInside(project, resolve(run.cwd)) ? resolve(run.cwd) : project;
    const network = this.network(run.network);
    const tmpBytes = String(limits.tmp_mb * 1024 * 1024);

    const argv: string[] = [];
    if (this.scope) {
      argv.push(this.scope.systemdRun, '--user', '--scope', '--quiet', '--collect',
        '-p', `MemoryMax=${limits.memory_mb}M`, '-p', 'MemorySwapMax=0', '-p', `TasksMax=${limits.max_processes}`,
        ...(limits.cpu_percent > 0 ? ['-p', `CPUQuota=${limits.cpu_percent}%`] : []), '--');
    }
    argv.push(this.bwrap,
      '--unshare-user', '--uid', String(SANDBOX_UID), '--gid', String(SANDBOX_UID),
      '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try',
      ...(network === 'host' ? [] : ['--unshare-net']),
      '--die-with-parent', '--new-session', '--hostname', 'moonpie-sandbox',
      ...(this.seccomp ? ['--seccomp', String(SECCOMP_FD)] : []),
      ...this.systemBinds,
      ...(network === 'host' ? ['--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf', '--ro-bind-try', '/etc/hosts', '/etc/hosts'] : []),
      // A fresh /dev with only the standard nodes: no GPU, no disks, no host devices.
      '--proc', '/proc', '--dev', '/dev',
      '--perms', '1777', '--size', tmpBytes, '--tmpfs', '/tmp',
      '--size', tmpBytes, '--tmpfs', SANDBOX_HOME,
      ...this.toolBinds,
      '--bind', project, project,
    );
    // Server-managed state (transcripts, event logs, memory, skills) is visible but not writable from commands.
    const managed = join(project, '.moonpie');
    try {
      if (lstatSync(managed).isDirectory()) argv.push('--ro-bind', managed, managed);
    } catch {
      // not created yet
    }
    // Git hooks run whenever git runs, possibly outside the sandbox: commands may read them but not add or change one.
    const gitDir = join(project, '.git');
    const gitHooks = join(gitDir, 'hooks');
    try {
      if (lstatSync(gitDir).isDirectory()) {
        try {
          lstatSync(gitHooks);
        } catch {
          mkdirSync(gitHooks, { mode: 0o755 });
        }
        if (lstatSync(gitHooks).isDirectory()) argv.push('--ro-bind', gitHooks, gitHooks);
      }
    } catch {
      // no repository, or it went away meanwhile
    }
    if (network === 'egress') argv.push('--ro-bind', (this.deps.egressDir(project) ?? this.deps.egressDir()) as string, EGRESS_MOUNT);
    argv.push('--remount-ro', '/', '--chdir', cwd, '--clearenv');
    for (const [name, value] of Object.entries(this.sandboxEnv(run, network))) argv.push('--setenv', name, value);
    return { argv, network };
  }

  private inner(run: SandboxRun, network: SandboxNetwork, exec: string): string {
    const limits = limitScript(this.deps.config().sandbox.limits, run.maxFileBytes, true);
    const relay = network === 'egress' ? `python3 ${EGRESS_MOUNT}/relay.py >/dev/null 2>&1; ` : '';
    return `${relay}${limits}; ${exec}`;
  }

  wrapShell(command: string, run: SandboxRun): string {
    const { argv, network } = this.prefix(run);
    const script = this.inner(run, network, 'exec /bin/bash -c "$1"');
    const line = `exec ${[...argv, '--', '/bin/bash', '-c', script, 'moonpie-sandbox', command].map(shQuote).join(' ')}`;
    // The host shell opens the program on the descriptor bwrap reads it from.
    return this.seccomp ? `${line} ${SECCOMP_FD}<${shQuote(this.seccomp)}` : line;
  }

  wrapArgv(target: string[], run: SandboxRun): { command: string; args: string[]; env: Record<string, string> } {
    const { argv, network } = this.prefix(run);
    const script = this.inner(run, network, 'exec "$@"');
    // Through `env -i`: bwrap is pid 1 of the sandbox and its /proc/1/environ is readable from inside, so whatever
    // environment a caller starts this with (an MCP client adds its own) must not reach it. Only `hostEnv` does.
    const clear = ENV_BIN ? [ENV_BIN, '-i', ...Object.entries(this.hostEnv).map(([name, value]) => `${name}=${value}`)] : [];
    const all = [...clear, ...argv, '--', '/bin/bash', '-c', script, 'moonpie-sandbox', ...target];
    // No shell runs this line: one opens the seccomp program on its descriptor, then execs the rest unchanged.
    if (this.seccomp) return { command: '/bin/bash', args: ['-c', `exec "$@" ${SECCOMP_FD}<"$0"`, this.seccomp, ...all], env: this.hostEnv };
    return { command: all[0] as string, args: all.slice(1), env: this.hostEnv };
  }
}

/** Choose and verify the backend for this machine. Runs real probes: a bwrap that cannot start is not used. */
export async function detectSandbox(deps: SandboxDeps): Promise<Sandbox> {
  const config = deps.config();
  const wanted = config.sandbox.backend;
  let why = 'bubblewrap is turned off (agents.sandbox.backend = "restricted")';
  if (wanted !== 'restricted') {
    const bwrap = process.platform === 'linux' ? which(config.sandbox.bwrap_path) : null;
    if (!bwrap) {
      why = process.platform === 'linux' ? 'bubblewrap (bwrap) is not installed' : 'bubblewrap needs Linux';
    } else {
      const test = await probe(bwrap, ['--unshare-user', '--unshare-pid', '--unshare-net', '--die-with-parent', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true']);
      if (test.ok) {
        let scope: { systemdRun: string; env: Record<string, string> } | null = null;
        if (config.sandbox.cgroup === 'auto') {
          const systemdRun = which('systemd-run');
          const runtime = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 0}`;
          if (systemdRun && existsSync(join(runtime, 'bus'))) {
            const env = { XDG_RUNTIME_DIR: runtime, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=${runtime}/bus` };
            const scoped = await probe(systemdRun, ['--user', '--scope', '--quiet', '--collect', '-p', 'TasksMax=16', '-p', 'MemoryMax=64M', '--', '/usr/bin/true'], 5000, { PATH: HOST_PATH, ...env });
            if (scoped.ok) scope = { systemdRun, env };
            else deps.log?.('no cgroup quotas for sandboxes: a systemd user scope could not be created', { output: scoped.output });
          }
        }
        const relay = existsSync('/usr/bin/python3');
        let seccomp: string | null = null;
        if (config.sandbox.seccomp) {
          const filter = writeSeccompFilter(deps.stateDir);
          if (filter.path !== null) {
            // bwrap must accept the program: a sandbox that cannot start would turn every command off.
            const checked = await probe('/bin/bash', ['-c', `exec "$@" ${SECCOMP_FD}<"$0"`, filter.path, bwrap, '--unshare-user', '--unshare-pid', '--unshare-net', '--die-with-parent', '--seccomp', String(SECCOMP_FD), '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true']);
            if (checked.ok) seccomp = filter.path;
            else deps.log?.('agents.sandbox.seccomp is on but bubblewrap refused the filter; sandboxes run without it', { output: checked.output });
          } else {
            deps.log?.('agents.sandbox.seccomp is on but cannot be used here; sandboxes run without it', { why: filter.why });
          }
        }
        return new BubblewrapSandbox(deps, bwrap, scope, relay, seccomp);
      }
      why = `bubblewrap cannot create a sandbox on this machine (${test.output || 'no output'})`;
    }
    if (wanted === 'bubblewrap' || !config.allow_unsandboxed) {
      return new UnavailableSandbox({
        backend: 'unavailable',
        secure: false,
        exec_available: false,
        cgroup_limits: false,
        network_modes: [],
        detail: `Server-side command execution is off: ${why}. Install bubblewrap (apt install bubblewrap) and allow unprivileged user namespaces, or set agents.allow_unsandboxed = true to run agent commands unconfined (insecure).`,
      });
    }
  } else if (!config.allow_unsandboxed) {
    return new UnavailableSandbox({
      backend: 'unavailable',
      secure: false,
      exec_available: false,
      cgroup_limits: false,
      network_modes: [],
      detail: 'Server-side command execution is off: agents.sandbox.backend is "restricted" but agents.allow_unsandboxed is false. Set agents.sandbox.backend = "auto" to use bubblewrap.',
    });
  }
  return new RestrictedSandbox(deps, why);
}
