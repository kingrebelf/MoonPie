/**
 * Container workspaces (Docker or Podman). Finds a working container CLI, keeps one long-lived container per
 * (folder, image, network) with the folder bind-mounted, and builds a harness environment whose shell commands run
 * in it: a workspace host (`createWorkspaceHost` with `wrapCommand`) over an in-process transport. File operations go
 * straight to the folder, confined to it like any workspace.
 *
 * The CLI is always called without a shell (execFile), except for the agent's own commands, which go through
 * `wrapContainerCommand` (shared/container.ts) and carry the command base64-encoded.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { createWorkspaceHost, RemoteEnvironment, type Environment, type WorkspaceTransport } from '@moonpie/harness';
import {
  CONTAINER_LABEL,
  CONTAINER_NAME_RE,
  containerMountPath,
  containerNameFor,
  containerRunArgs,
  explainContainerError,
  isContainerGone,
  toContainerPath,
  wrapContainerCommand,
  type ContainerChannel,
  type ContainerDetectResult,
  type ContainerRuntimeName,
  type ContainerRuntimeProbe,
  type ContainerSettings,
  type ContainerWorkspaceInfo,
} from '../shared/container.js';
import { AppError } from './context.js';
import type { Handlers } from './ipc.js';

export interface CliResult {
  /** Exit code; null when the process could not start or was killed. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** errno code when the process could not start (ENOENT: not installed) or `ETIMEDOUT`. */
  error?: string;
}

export type CliRunner = (exe: string, args: string[], opts: { timeoutMs: number }) => Promise<CliResult>;

export const runCli: CliRunner = (exe, args, { timeoutMs }) =>
  new Promise((resolve) => {
    execFile(exe, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr });
      const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
      if (typeof e.code === 'string') return resolve({ code: null, stdout: stdout ?? '', stderr: stderr ?? '', error: e.code });
      if (e.killed) return resolve({ code: null, stdout: stdout ?? '', stderr: stderr ?? '', error: 'ETIMEDOUT' });
      resolve({ code: typeof e.code === 'number' ? e.code : 1, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });

export interface ContainerDeps {
  settings: () => ContainerSettings;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  run?: CliRunner;
  platform?: NodeJS.Platform;
  /** Linux Docker runs containers as this user. Default: the current user. */
  user?: { uid: number; gid: number } | null;
  /** Used by tests to avoid touching the real file system. */
  realpath?: (p: string) => Promise<string>;
  /** Override the executables tried per runtime (tests). */
  executables?: Partial<Record<ContainerRuntimeName, string[]>>;
}

export interface ContainerSpec {
  cwd: string;
  image: string;
  network: boolean;
}

export interface ReadyContainer {
  name: string;
  runtime: ContainerRuntimeName;
  exe: string;
  folder: string;
  mount: string;
}

const DETECT_TTL_MS = 30_000;
const RUNTIMES: ContainerRuntimeName[] = ['docker', 'podman'];

export class ContainerManager {
  private readonly run: CliRunner;
  private readonly platform: NodeJS.Platform;
  private detectCache: { at: number; result: ContainerDetectResult } | null = null;
  private readonly ensuring = new Map<string, Promise<ReadyContainer>>();
  /** Containers this app started or used in this run, for "stop when the app quits". */
  private readonly touched = new Map<string, string>();
  /** Containers stopped or deleted from the app while a session may still use them: checked before the next command. */
  private readonly stale = new Set<string>();

  constructor(private readonly deps: ContainerDeps) {
    this.run = deps.run ?? runCli;
    this.platform = deps.platform ?? process.platform;
  }

  /* ---------------------------------------------------------------- detect */

  /** Executables to try for a runtime. GUI apps on macOS often lack Homebrew and Docker Desktop on PATH. */
  candidates(runtime: ContainerRuntimeName): string[] {
    const override = this.deps.executables?.[runtime];
    if (override) return override;
    const list: string[] = [runtime];
    if (this.platform === 'darwin') {
      list.push(`/opt/homebrew/bin/${runtime}`, `/usr/local/bin/${runtime}`);
      if (runtime === 'docker') list.push('/Applications/Docker.app/Contents/Resources/bin/docker');
      else list.push('/opt/podman/bin/podman');
    } else if (this.platform === 'linux') {
      list.push(`/usr/bin/${runtime}`, `/usr/local/bin/${runtime}`);
    }
    return [...new Set(list)];
  }

  async probe(runtime: ContainerRuntimeName): Promise<ContainerRuntimeProbe> {
    // `docker version` and `podman info` both fail when the engine does not answer, not only when the CLI is missing.
    const args = runtime === 'docker' ? ['version', '--format', '{{.Server.Version}}'] : ['info', '--format', '{{.Version.Version}}'];
    let installedAt: { exe: string; res: CliResult } | null = null;
    for (const exe of this.candidates(runtime)) {
      const res = await this.run(exe, args, { timeoutMs: 10_000 });
      if (res.error === 'ENOENT' || res.error === 'EACCES') continue;
      if (res.code === 0) return { runtime, available: true, installed: true, path: exe, version: res.stdout.trim() || null, error: null };
      installedAt ??= { exe, res };
    }
    if (!installedAt) return { runtime, available: false, installed: false, path: null, version: null, error: explainContainerError(runtime, '', 'ENOENT') };
    const { exe, res } = installedAt;
    const error = res.error === 'ETIMEDOUT' ? `${runtime === 'docker' ? 'Docker' : 'Podman'} did not answer within 10 seconds. Is it still starting?` : explainContainerError(runtime, res.stderr || res.stdout);
    return { runtime, available: false, installed: true, path: exe, version: null, error };
  }

  async detect(fresh = false): Promise<ContainerDetectResult> {
    if (!fresh && this.detectCache && Date.now() - this.detectCache.at < DETECT_TTL_MS) return this.withChoice(this.detectCache.result.probes);
    const probes = await Promise.all(RUNTIMES.map((r) => this.probe(r)));
    const result = this.withChoice(probes);
    this.detectCache = { at: Date.now(), result };
    return result;
  }

  private withChoice(probes: ContainerRuntimeProbe[]): ContainerDetectResult {
    const setting = this.deps.settings().runtime;
    const order: ContainerRuntimeName[] = setting === 'auto' ? RUNTIMES : [setting];
    const chosen = order.find((r) => probes.find((p) => p.runtime === r)?.available) ?? null;
    return { chosen, probes };
  }

  /** The runtime to use now, or a clear error saying why there is none. */
  async runtime(): Promise<{ runtime: ContainerRuntimeName; exe: string }> {
    let found = await this.detect();
    if (!found.chosen) found = await this.detect(true);
    const probe = found.probes.find((p) => p.runtime === found.chosen);
    if (probe?.path) return { runtime: probe.runtime, exe: probe.path };
    const setting = this.deps.settings().runtime;
    if (setting !== 'auto') {
      const p = found.probes.find((x) => x.runtime === setting);
      throw new AppError('container_unavailable', p?.error ?? `${setting} is not available.`);
    }
    const why = found.probes.map((p) => `${p.runtime === 'docker' ? 'Docker' : 'Podman'}: ${p.error ?? 'not available'}`).join(' ');
    throw new AppError('container_unavailable', `Container workspaces need Docker or Podman, and neither works on this computer. ${why}`);
  }

  /* ---------------------------------------------------------------- ensure */

  /** Make sure the workspace container exists and runs. Creates it (pulling the image if needed) the first time. */
  async ensure(spec: ContainerSpec): Promise<ReadyContainer> {
    const folder = await (this.deps.realpath ?? fs.realpath)(spec.cwd).catch(() => {
      throw new AppError('no_folder', `The folder ${spec.cwd} does not exist.`);
    });
    // `-v a:b` splits on ':' (Windows drive letters excepted), so such a folder cannot be mounted.
    if (this.platform !== 'win32' && folder.includes(':')) throw new AppError('invalid_folder', `Docker and Podman cannot mount a folder whose path contains ":" (${folder}). Rename it or pick another folder.`);
    const name = containerNameFor(folder, spec.image, spec.network);
    const pending = this.ensuring.get(name);
    if (pending) return pending;
    const job = this.ensureNow(name, folder, spec).finally(() => this.ensuring.delete(name));
    this.ensuring.set(name, job);
    return job;
  }

  private async ensureNow(name: string, folder: string, spec: ContainerSpec): Promise<ReadyContainer> {
    const { runtime, exe } = await this.runtime();
    const mount = containerMountPath(folder, this.platform);
    const ready: ReadyContainer = { name, runtime, exe, folder, mount };
    const fail = (res: CliResult, what: string): never => {
      const why = res.error === 'ETIMEDOUT' ? 'it took too long.' : explainContainerError(runtime, res.stderr || res.stdout, res.error);
      throw new AppError('container_failed', `Could not ${what} the container for ${folder}: ${why}`);
    };

    const state = await this.run(exe, ['inspect', '--format', '{{.State.Running}}', name], { timeoutMs: 20_000 });
    if (state.code === 0 && state.stdout.trim() === 'true') {
      this.touched.set(name, exe);
      return ready;
    }
    if (state.code === 0) {
      const started = await this.run(exe, ['start', name], { timeoutMs: 60_000 });
      if (started.code !== 0) fail(started, 'start');
      this.deps.log('info', `container: started ${name} (${runtime})`);
      this.touched.set(name, exe);
      return ready;
    }

    const user = this.deps.user === undefined ? currentUser() : this.deps.user;
    const args = containerRunArgs({ name, image: spec.image, folder, mount, network: spec.network, runtime, hostPlatform: this.platform, uid: user?.uid, gid: user?.gid });
    this.deps.log('info', `container: creating ${name} from ${spec.image} (${runtime}, network ${spec.network ? 'on' : 'off'})`);
    // The first run may download the image.
    const created = await this.run(exe, args, { timeoutMs: 15 * 60_000 });
    if (created.code !== 0) {
      // Created by a parallel call in the meantime: just make sure it runs.
      if (/already in use|already exists/i.test(created.stderr)) {
        const started = await this.run(exe, ['start', name], { timeoutMs: 60_000 });
        if (started.code !== 0) fail(started, 'start');
      } else fail(created, 'create');
    }
    this.touched.set(name, exe);
    return ready;
  }

  /* ------------------------------------------------------------ environment */

  /** A harness environment for a container workspace: files on this computer, commands in the container. */
  async environment(spec: ContainerSpec): Promise<Environment> {
    let c = await this.ensure(spec);
    const platform = this.platform;
    const host = createWorkspaceHost(c.folder, {
      wrapCommand: (command, cwd) => wrapContainerCommand(c.exe, c.name, toContainerPath(cwd, c.folder, c.mount, platform) ?? c.mount, command, platform),
      // The host shell only starts the CLI: bash or sh, PowerShell on Windows (the default of LocalEnvironment).
      local: {},
    });
    const revive = async () => {
      this.stale.delete(c.name);
      c = await this.ensure(spec);
    };
    const transport: WorkspaceTransport = {
      request: async (request, options) => {
        const ctx = { signal: options?.signal, onFrame: options?.onFrame };
        // Stopped or deleted on the Containers tab while this session was open: start (or re-create) it first.
        if ((request.op === 'exec' || request.op === 'bg_spawn') && this.stale.has(c.name)) await revive();
        const res = await host.handle(request, ctx);
        if (request.op === 'exec' && !options?.signal?.aborted) {
          const r = res as { exitCode?: number; stdout?: string; stderr?: string };
          // Stopped from outside the app (docker stop, a reboot): the command did not run, so run it once more.
          if (r.exitCode !== 0 && !r.stdout && isContainerGone(r.stderr ?? '')) {
            await revive();
            return host.handle(request, ctx);
          }
        }
        // Commands run with bash (or sh) in a Linux container whatever this computer's shell is: the agent's prompt
        // and the permission checks must read them as bash.
        if (request.op === 'info') {
          const info = res as { platform?: Record<string, unknown> };
          return { ...info, platform: { ...info.platform, shell: 'bash' } };
        }
        return res;
      },
      close: () => host.dispose(),
    };
    return RemoteEnvironment.connect({ transport, id: `container:${c.name}` });
  }

  /* ------------------------------------------------------------- management */

  async list(): Promise<ContainerWorkspaceInfo[]> {
    const found = await this.detect();
    const out: ContainerWorkspaceInfo[] = [];
    for (const probe of found.probes) {
      if (!probe.available || !probe.path) continue;
      const label = (key: string) => (probe.runtime === 'docker' ? `{{.Label "${key}"}}` : `{{index .Labels "${key}"}}`);
      const format = ['{{.Names}}', '{{.Image}}', '{{.State}}', '{{.Status}}', label(CONTAINER_LABEL), label('moonpie.network')].join('\t');
      const res = await this.run(probe.path, ['ps', '-a', '--filter', `label=${CONTAINER_LABEL}`, '--format', format], { timeoutMs: 20_000 });
      if (res.code !== 0) continue;
      out.push(...parsePsOutput(res.stdout, probe.runtime));
    }
    return out;
  }

  /** Find one of this app's containers. Refuses names it did not create (by name pattern and label). */
  private async owned(name: string): Promise<{ exe: string; runtime: ContainerRuntimeName }> {
    if (!CONTAINER_NAME_RE.test(name)) throw new AppError('invalid_request', 'That is not a Moon-Pie workspace container.');
    const found = await this.detect();
    for (const probe of found.probes) {
      if (!probe.available || !probe.path) continue;
      const res = await this.run(probe.path, ['inspect', '--format', `{{index .Config.Labels "${CONTAINER_LABEL}"}}`, name], { timeoutMs: 20_000 });
      if (res.code === 0 && res.stdout.trim() && res.stdout.trim() !== '<no value>') return { exe: probe.path, runtime: probe.runtime };
    }
    throw new AppError('not_found', 'That container no longer exists.');
  }

  async stop(name: string): Promise<void> {
    const { exe, runtime } = await this.owned(name);
    const res = await this.run(exe, ['stop', '-t', '5', name], { timeoutMs: 60_000 });
    if (res.code !== 0) throw new AppError('container_failed', explainContainerError(runtime, res.stderr));
    this.touched.delete(name);
    this.stale.add(name);
  }

  async remove(name: string): Promise<void> {
    const { exe, runtime } = await this.owned(name);
    // Removes the container only. The bind-mounted folder lives on this computer and is not affected.
    const res = await this.run(exe, ['rm', '-f', name], { timeoutMs: 60_000 });
    if (res.code !== 0) throw new AppError('container_failed', explainContainerError(runtime, res.stderr));
    this.touched.delete(name);
    this.stale.add(name);
  }

  async pull(image: string): Promise<{ ok: boolean; error?: string }> {
    const { runtime, exe } = await this.runtime();
    const res = await this.run(exe, ['pull', image], { timeoutMs: 30 * 60_000 });
    if (res.code === 0) return { ok: true };
    return { ok: false, error: res.error === 'ETIMEDOUT' ? 'The download took more than 30 minutes.' : explainContainerError(runtime, res.stderr || res.stdout, res.error) };
  }

  /** On quit: stop the containers used in this run (when the setting says so). They are kept and restart on next use. */
  async dispose(): Promise<void> {
    if (!this.deps.settings().stopOnQuit || this.touched.size === 0) return;
    const all = [...this.touched].map(([name, exe]) => this.run(exe, ['stop', '-t', '2', name], { timeoutMs: 8_000 }).catch(() => null));
    this.touched.clear();
    await Promise.all(all);
  }

  handlers(): Pick<Handlers, ContainerChannel> {
    return {
      'container.detect': ({ fresh }) => this.detect(!!fresh),
      'container.list': () => this.list(),
      'container.pull': ({ image }) => this.pull(image),
      'container.stop': ({ name }) => this.stop(name),
      'container.remove': ({ name }) => this.remove(name),
    };
  }
}

function currentUser(): { uid: number; gid: number } | null {
  try {
    const u = os.userInfo();
    return u.uid >= 0 && u.gid >= 0 ? { uid: u.uid, gid: u.gid } : null;
  } catch {
    return null;
  }
}

/** Parse the tab-separated `ps` lines asked for in `list()`. Lines that are not this app's containers are dropped. */
export function parsePsOutput(stdout: string, runtime: ContainerRuntimeName): ContainerWorkspaceInfo[] {
  const out: ContainerWorkspaceInfo[] = [];
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const [names = '', image = '', state = '', status = '', folder = '', network = ''] = line.split('\t');
    const name = names.replace(/^\[|\]$/g, '').split(/[ ,]/)[0]!.replace(/^\//, '');
    if (!CONTAINER_NAME_RE.test(name)) continue;
    out.push({ name, runtime, image, folder: folder === '<no value>' ? '' : folder, network: network !== 'off', running: /^running$/i.test(state.trim()) || /^up\b/i.test(status.trim()), status: status.trim() || state.trim() });
  }
  return out;
}
