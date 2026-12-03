/**
 * Container workspaces: an agent works in a folder on this computer, but its shell commands run inside a long-lived
 * Docker or Podman container that has the folder bind-mounted. File tools act on the folder directly (the same
 * files the container sees), so only commands are isolated.
 *
 * Everything here is pure (no Node, no Electron) so the renderer can use it and it can be unit-tested: names,
 * validation, the `docker run` arguments, and the command wrapper. Running the CLI happens in
 * main/container-env.ts.
 */
import { z } from 'zod';

/* ------------------------------------------------------------------ types */

export type ContainerRuntimeName = 'docker' | 'podman';
export type ContainerRuntimeSetting = 'auto' | ContainerRuntimeName;

export interface ContainerSettings {
  /** Which CLI to use. `auto`: Docker when it works, else Podman. */
  runtime: ContainerRuntimeSetting;
  /** Image new container workspaces start from. */
  defaultImage: string;
  /** Whether new container workspaces may reach the network. */
  defaultNetwork: boolean;
  /** Stop the containers this app started when it quits (they are kept and start again on next use). */
  stopOnQuit: boolean;
}

/** A small image with bash, coreutils and Node; agents can `apt-get install` more when the network is on. */
export const DEFAULT_CONTAINER_IMAGE = 'node:22-bookworm-slim';

export const CONTAINER_IMAGE_PRESETS: { image: string; label: string; hint: string }[] = [
  { image: 'node:22-bookworm-slim', label: 'Node 22', hint: 'Debian with Node.js and npm. Small.' },
  { image: 'python:3.12-slim', label: 'Python 3.12', hint: 'Debian with Python and pip. Small.' },
  { image: 'mcr.microsoft.com/devcontainers/base:bookworm', label: 'Dev container', hint: 'Debian with git, curl and common tools. Larger.' },
  { image: 'debian:bookworm-slim', label: 'Debian', hint: 'Plain Debian. Smallest with bash.' },
];

export function defaultContainerSettings(): ContainerSettings {
  return { runtime: 'auto', defaultImage: DEFAULT_CONTAINER_IMAGE, defaultNetwork: true, stopOnQuit: true };
}

/** Result of looking for one container CLI. */
export interface ContainerRuntimeProbe {
  runtime: ContainerRuntimeName;
  /** The CLI exists and its engine answers. */
  available: boolean;
  /** The CLI was found but the engine did not answer (not running, no permission, ...). */
  installed: boolean;
  /** Executable used, e.g. `docker` or `/opt/homebrew/bin/podman`. */
  path: string | null;
  version: string | null;
  /** Plain-English reason when not available. */
  error: string | null;
}

export interface ContainerDetectResult {
  /** The runtime that would be used with the current setting, or null when none works. */
  chosen: ContainerRuntimeName | null;
  probes: ContainerRuntimeProbe[];
}

/** A container this app created for a workspace. */
export interface ContainerWorkspaceInfo {
  name: string;
  runtime: ContainerRuntimeName;
  image: string;
  folder: string;
  network: boolean;
  running: boolean;
  status: string;
}

/* ------------------------------------------------------------- validation */

/** Image references: registry/name:tag or @sha256:..., no spaces or shell characters. */
const IMAGE_RE = /^[a-z0-9][a-z0-9._\-/:@]{0,254}$/i;

export function isValidImage(image: string): boolean {
  return IMAGE_RE.test(image) && !image.includes('..') && !image.startsWith('-') && !image.includes('//');
}

export const ContainerImageSchema = z.string().trim().min(1).max(255).refine(isValidImage, 'Not a valid image name, e.g. node:22-bookworm-slim');

/** Names this app gives its containers. Everything it lists or removes must match this. */
export const CONTAINER_NAME_RE = /^moonpie-ws-[a-z0-9]{8,16}$/;
export const CONTAINER_LABEL = 'moonpie.workspace';

/** FNV-1a 64-bit as hex: stable, dependency-free, good enough to tell workspaces apart. */
function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  for (const ch of new TextEncoder().encode(text)) {
    h ^= BigInt(ch);
    h = (h * prime) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, '0');
}

/** One container per (folder, image, network) combination. */
export function containerNameFor(folder: string, image: string, network: boolean): string {
  return `moonpie-ws-${fnv1a64(`${folder}\0${image}\0${network ? 'net' : 'nonet'}`).slice(0, 12)}`;
}

/* ------------------------------------------------------------------ paths */

/**
 * Where the folder appears inside the container. On Linux and macOS it is mounted at the same path, so paths that
 * file tools and commands print agree. Windows paths cannot exist in a Linux container, so there it is /workspace.
 */
export function containerMountPath(folder: string, hostPlatform: string): string {
  if (hostPlatform === 'win32') return '/workspace';
  return folder;
}

/** Map a host folder at or below `root` to its path inside the container. Null when it is outside `root`. */
export function toContainerPath(hostPath: string, root: string, mount: string, hostPlatform: string): string | null {
  const win = hostPlatform === 'win32';
  const norm = (p: string) => (win ? p.replace(/\\/g, '/').replace(/\/+$/, '') : p.replace(/\/+$/, '')) || '/';
  const h = norm(hostPath);
  const r = norm(root);
  const same = win ? h.toLowerCase() === r.toLowerCase() : h === r;
  if (same) return mount;
  const prefix = r === '/' ? '/' : `${r}/`;
  const under = win ? h.toLowerCase().startsWith(prefix.toLowerCase()) : h.startsWith(prefix);
  if (!under) return null;
  const rel = h.slice(prefix.length);
  return mount === '/' ? `/${rel}` : `${mount}/${rel}`;
}

/* --------------------------------------------------------------- commands */

export interface ContainerRunOptions {
  name: string;
  image: string;
  folder: string;
  mount: string;
  network: boolean;
  runtime: ContainerRuntimeName;
  hostPlatform: string;
  /** Linux Docker: run as this user so files written into the folder belong to you, not root. */
  uid?: number | null;
  gid?: number | null;
}

/** Arguments of `docker run` / `podman run` for a long-lived workspace container (passed without a shell). */
export function containerRunArgs(o: ContainerRunOptions): string[] {
  const args = ['run', '-d', '--name', o.name, '--init', '--label', `${CONTAINER_LABEL}=${o.folder}`, '--label', `moonpie.image=${o.image}`, '--label', `moonpie.network=${o.network ? 'on' : 'off'}`];
  if (!o.network) args.push('--network', 'none');
  args.push('-v', `${o.folder}:${o.mount}`, '-w', o.mount);
  if (o.runtime === 'docker' && o.hostPlatform === 'linux' && typeof o.uid === 'number' && typeof o.gid === 'number') {
    args.push('--user', `${o.uid}:${o.gid}`, '-e', 'HOME=/tmp');
  }
  if (o.runtime === 'podman' && o.hostPlatform === 'linux') args.push('--userns=keep-id');
  // `tail -f /dev/null` exists in every image with coreutils or busybox and keeps the container alive.
  args.push('--entrypoint', 'tail', o.image, '-f', '/dev/null');
  return args;
}

const POSIX_SAFE = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** Quote one word for a POSIX shell. */
export function shQuote(word: string): string {
  if (word !== '' && POSIX_SAFE.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** Base64 of UTF-8 text without Node's Buffer. */
export function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * The in-container script. It contains no quote characters, so it fits inside '...' on the host (bash, sh or PowerShell):
 * the real command travels base64-encoded as $1, is written to a temporary file and run with bash (or sh), so no
 * part of what the agent typed is ever parsed by the shell on this computer.
 */
const RUNNER = 'f=$(mktemp) || exit 125; echo $1 | base64 -d > $f; if command -v bash >/dev/null 2>&1; then bash $f; else sh $f; fi; r=$?; rm -f $f; exit $r';

/**
 * Wrap a command so it runs inside the container, in `containerCwd`. `exe` is the docker/podman executable and must
 * be a plain path (checked); `name` is one of this app's container names. The host shell is bash/sh on Linux and
 * macOS and PowerShell on Windows (cmd.exe cannot be used: Node escapes quotes as \" for it, which cmd does not
 * understand).
 */
export function wrapContainerCommand(exe: string, name: string, containerCwd: string, command: string, hostPlatform: string): string {
  if (!CONTAINER_NAME_RE.test(name)) throw new Error('Not a Moon-Pie container name');
  if (/["'`$%!\n\r;&|<>]/.test(exe)) throw new Error('The container CLI path contains characters that are not allowed');
  const payload = utf8Base64(`cd ${shQuote(containerCwd)} || exit 1\n${command}\n`);
  if (hostPlatform === 'win32') return `& '${exe}' exec ${name} sh -c '${RUNNER}' moonpie ${payload}`;
  return `${shQuote(exe)} exec ${name} sh -c '${RUNNER}' moonpie ${payload}`;
}

/** stderr of `docker exec` / `podman exec` when the container is stopped or gone (the command did not run). */
export function isContainerGone(stderr: string): boolean {
  return /is not running|No such container|no container with (name or )?ID|container state improper/i.test(stderr);
}

/** Turn CLI output into a plain-English problem description. */
export function explainContainerError(runtime: ContainerRuntimeName, stderr: string, code?: string | null): string {
  const Name = runtime === 'docker' ? 'Docker' : 'Podman';
  const s = stderr.trim();
  if (code === 'ENOENT') return `${Name} is not installed (no "${runtime}" command found). Install ${runtime === 'docker' ? 'Docker Desktop or Docker Engine' : 'Podman'}, or pick the other runtime in Environments, Containers.`;
  if (/permission denied.*docker\.sock|dial unix .*docker\.sock.*permission denied/i.test(s)) return 'Your user may not use Docker. Add it to the "docker" group (then sign out and in again), or use Podman.';
  if (/Cannot connect to the Docker daemon|Is the docker daemon running|error during connect|docker_engine|dockerDesktopLinuxEngine/i.test(s)) return 'Docker is installed but not running. Start Docker Desktop or the docker service, then try again.';
  if (/Cannot connect to Podman|podman machine|unable to connect to Podman/i.test(s)) return 'Podman is installed but its machine is not running. Run "podman machine start", then try again.';
  if (/pull access denied|manifest unknown|not found: manifest|repository does not exist|no such image/i.test(s)) return `The image could not be downloaded: check its name and that you may pull it. (${firstLine(s)})`;
  if (/no space left on device/i.test(s)) return 'The disk is full. Free some space or remove unused images and containers.';
  if (/TLS handshake|i\/o timeout|dial tcp|network is unreachable|Temporary failure in name resolution/i.test(s)) return `${Name} could not reach the image registry. Check your internet connection. (${firstLine(s)})`;
  if (/Mounts denied|is not shared from the host|file sharing/i.test(s)) return `${Name} may not mount this folder. Add it to the shared folders in Docker Desktop settings (Resources, File sharing).`;
  return s ? firstLine(s) : `${Name} failed without saying why.`;
}

function firstLine(s: string): string {
  const line = s.split('\n').find((l) => l.trim()) ?? s;
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/* ------------------------------------------------------------------ IPC */

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

export const containerApi = {
  /** Look for Docker and Podman. `fresh` skips the short cache. */
  'container.detect': ch<ContainerDetectResult>()(z.object({ fresh: z.boolean().optional() })),
  /** Containers this app created (by label and name), running or stopped. */
  'container.list': ch<ContainerWorkspaceInfo[]>()(z.object({})),
  /** Download an image ahead of time so the first command does not wait for it. */
  'container.pull': ch<{ ok: boolean; error?: string }>()(z.object({ image: ContainerImageSchema })),
  /** Stop or delete one of this app's containers. The folder and its files are never touched. */
  'container.stop': ch<void>()(z.object({ name: z.string().regex(CONTAINER_NAME_RE) })),
  'container.remove': ch<void>()(z.object({ name: z.string().regex(CONTAINER_NAME_RE) })),
} as const;

export type ContainerChannel = keyof typeof containerApi;
