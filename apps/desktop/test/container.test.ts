import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EnvSpecSchema, SettingsPatchSchema } from '../src/shared/api';
import {
  CONTAINER_NAME_RE,
  containerMountPath,
  containerNameFor,
  containerRunArgs,
  defaultContainerSettings,
  explainContainerError,
  isContainerGone,
  isValidImage,
  shQuote,
  toContainerPath,
  utf8Base64,
  wrapContainerCommand,
  type ContainerSettings,
} from '../src/shared/container';
import { migrateSettings } from '../src/shared/settings';
import { workspaceKey } from '../src/shared/types';
import { ContainerManager, parsePsOutput, type CliResult, type CliRunner } from '../src/main/container-env';

const posix = process.platform !== 'win32';

/* -------------------------------------------------------------- pure parts */

describe('container helpers', () => {
  it('names one container per folder, image and network', () => {
    const a = containerNameFor('/home/me/app', 'node:22', true);
    expect(a).toMatch(CONTAINER_NAME_RE);
    expect(containerNameFor('/home/me/app', 'node:22', true)).toBe(a);
    expect(containerNameFor('/home/me/app', 'node:22', false)).not.toBe(a);
    expect(containerNameFor('/home/me/app', 'python:3.12', true)).not.toBe(a);
    expect(containerNameFor('/home/me/other', 'node:22', true)).not.toBe(a);
  });

  it('validates image names', () => {
    for (const ok of ['node:22-bookworm-slim', 'python:3.12-slim', 'mcr.microsoft.com/devcontainers/base:bookworm', 'ghcr.io/org/img@sha256:abc123', 'localhost:5000/x']) expect(isValidImage(ok), ok).toBe(true);
    for (const bad of ['', '-rm', 'node 22', 'node;rm -rf /', 'a$(id)', "a'b", 'a/../b', 'x'.repeat(300), 'a//b']) expect(isValidImage(bad), bad).toBe(false);
  });

  it('maps host folders into the container', () => {
    expect(containerMountPath('/home/me/app', 'linux')).toBe('/home/me/app');
    expect(containerMountPath('C:\\code\\app', 'win32')).toBe('/workspace');
    expect(toContainerPath('/home/me/app', '/home/me/app', '/home/me/app', 'linux')).toBe('/home/me/app');
    expect(toContainerPath('/home/me/app/src/x', '/home/me/app', '/home/me/app', 'linux')).toBe('/home/me/app/src/x');
    expect(toContainerPath('/home/me/apple', '/home/me/app', '/home/me/app', 'linux')).toBeNull();
    expect(toContainerPath('C:\\Code\\App\\src', 'C:\\code\\app', '/workspace', 'win32')).toBe('/workspace/src');
    expect(toContainerPath('D:\\other', 'C:\\code\\app', '/workspace', 'win32')).toBeNull();
  });

  it('builds docker run arguments', () => {
    const base = { name: 'moonpie-ws-0123456789ab', image: 'node:22', folder: '/home/me/app', mount: '/home/me/app', hostPlatform: 'linux' };
    const online = containerRunArgs({ ...base, network: true, runtime: 'docker', uid: 1000, gid: 1000 });
    expect(online.slice(0, 4)).toEqual(['run', '-d', '--name', base.name]);
    expect(online).not.toContain('none');
    expect(online.join(' ')).toContain('-v /home/me/app:/home/me/app -w /home/me/app');
    expect(online.join(' ')).toContain('--user 1000:1000 -e HOME=/tmp');
    expect(online.slice(-4)).toEqual(['tail', 'node:22', '-f', '/dev/null']);
    const offline = containerRunArgs({ ...base, network: false, runtime: 'podman' });
    expect(offline.join(' ')).toContain('--network none');
    expect(offline).toContain('--userns=keep-id');
    expect(offline.join(' ')).not.toContain('--user ');
    expect(offline).toContain('moonpie.network=off');
  });

  it('wraps commands without letting the host shell parse them', () => {
    const cmd = `echo "$HOME" '; rm -rf /' $(id) \`whoami\` && cat <<'EOF'\nx\nEOF`;
    const wrapped = wrapContainerCommand('docker', 'moonpie-ws-0123456789ab', '/home/me/my app', cmd, 'linux');
    expect(wrapped).not.toContain(cmd);
    expect(wrapped).not.toContain('rm -rf');
    expect(wrapped).toMatch(/^docker exec moonpie-ws-0123456789ab sh -c '[^']+' moonpie [A-Za-z0-9+/=]+$/);
    const win = wrapContainerCommand('C:\\Program Files\\Docker\\docker.exe', 'moonpie-ws-0123456789ab', '/workspace', 'dir', 'win32');
    // PowerShell on Windows: the script is a single-quoted literal, nothing in it is expanded.
    expect(win).toMatch(/^& 'C:\\Program Files\\Docker\\docker.exe' exec moonpie-ws-0123456789ab sh -c '[^'"]+' moonpie [A-Za-z0-9+/=]+$/);
    expect(() => wrapContainerCommand("C:\\it's\\docker.exe", 'moonpie-ws-0123456789ab', '/x', 'ls', 'win32')).toThrow();
    expect(() => wrapContainerCommand('docker', 'not-ours', '/x', 'ls', 'linux')).toThrow();
    expect(() => wrapContainerCommand('docker;rm', 'moonpie-ws-0123456789ab', '/x', 'ls', 'linux')).toThrow();
  });

  it('quotes and encodes', () => {
    expect(shQuote('plain/path')).toBe('plain/path');
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(utf8Base64('héllo ✓')).toBe(Buffer.from('héllo ✓').toString('base64'));
  });

  it('explains CLI failures in plain English', () => {
    expect(explainContainerError('docker', '', 'ENOENT')).toMatch(/not installed/);
    expect(explainContainerError('docker', 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?')).toMatch(/not running/);
    expect(explainContainerError('docker', 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock')).toMatch(/docker" group/);
    expect(explainContainerError('podman', 'Error: unable to connect to Podman socket')).toMatch(/podman machine start/);
    expect(explainContainerError('docker', 'Unable to find image... pull access denied for nope')).toMatch(/could not be downloaded/);
  });

  it('accepts container specs and settings', () => {
    expect(EnvSpecSchema.parse({ kind: 'container', cwd: '/x', image: 'node:22', network: false })).toEqual({ kind: 'container', cwd: '/x', image: 'node:22', network: false });
    expect(() => EnvSpecSchema.parse({ kind: 'container', cwd: '/x', image: 'node 22; rm', network: true })).toThrow();
    expect(workspaceKey({ kind: 'container', cwd: '/x', image: 'a', network: true })).toBe('container:/x');
    expect(SettingsPatchSchema.parse({ container: { runtime: 'podman' } })).toEqual({ container: { runtime: 'podman' } });
    expect(() => SettingsPatchSchema.parse({ container: { defaultImage: '$(x)' } })).toThrow();
    const migrated = migrateSettings({ version: 4 }).settings;
    expect(migrated.container).toEqual(defaultContainerSettings());
    const kept = migrateSettings({ ...migrated, container: { runtime: 'docker', defaultImage: 'bad image', defaultNetwork: false, stopOnQuit: false } }).settings;
    expect(kept.container).toEqual({ runtime: 'docker', defaultImage: defaultContainerSettings().defaultImage, defaultNetwork: false, stopOnQuit: false });
  });

  it('parses ps output and drops foreign containers', () => {
    const out = ['moonpie-ws-0123456789ab\tnode:22\trunning\tUp 3 minutes\t/home/me/app\ton', 'other\tnginx\trunning\tUp\t<no value>\t<no value>', '[moonpie-ws-abcdef012345]\tpython:3.12\texited\tExited (0) 2 hours ago\t/srv/x\toff', ''].join('\n');
    expect(parsePsOutput(out, 'docker')).toEqual([
      { name: 'moonpie-ws-0123456789ab', runtime: 'docker', image: 'node:22', folder: '/home/me/app', network: true, running: true, status: 'Up 3 minutes' },
      { name: 'moonpie-ws-abcdef012345', runtime: 'docker', image: 'python:3.12', folder: '/srv/x', network: false, running: false, status: 'Exited (0) 2 hours ago' },
    ]);
  });
});

/* -------------------------------------------------------- manager, mocked CLI */

interface Call {
  exe: string;
  args: string[];
}

function fakeCli(handler: (exe: string, args: string[]) => Partial<CliResult> | undefined) {
  const calls: Call[] = [];
  const run: CliRunner = async (exe, args) => {
    calls.push({ exe, args });
    const r = handler(exe, args) ?? { code: 0 };
    return { code: r.code ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ...(r.error ? { error: r.error } : {}) };
  };
  return { run, calls };
}

function manager(run: CliRunner, settings: Partial<ContainerSettings> = {}, extra: Partial<ConstructorParameters<typeof ContainerManager>[0]> = {}) {
  const s = { ...defaultContainerSettings(), ...settings };
  return new ContainerManager({ settings: () => s, log: () => {}, run, platform: 'linux', user: { uid: 1000, gid: 1000 }, realpath: async (p) => p, executables: { docker: ['docker'], podman: ['podman'] }, ...extra });
}

const DOCKER_MISSING = (exe: string) => (exe === 'docker' ? { code: null, error: 'ENOENT' } : undefined);

describe('ContainerManager', () => {
  it('detects runtimes and explains missing ones', async () => {
    const { run } = fakeCli((exe, args) => DOCKER_MISSING(exe) ?? (args[0] === 'info' ? { stdout: '5.2.1\n' } : undefined));
    const found = await manager(run).detect();
    expect(found.chosen).toBe('podman');
    expect(found.probes[0]).toMatchObject({ runtime: 'docker', installed: false, available: false });
    expect(found.probes[0]!.error).toMatch(/not installed/);
    expect(found.probes[1]).toMatchObject({ runtime: 'podman', available: true, version: '5.2.1', path: 'podman' });
  });

  it('says clearly when the chosen runtime does not work', async () => {
    const { run } = fakeCli((exe) => (exe === 'docker' ? { code: 1, stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock.' } : { code: null, error: 'ENOENT' }));
    const m = manager(run, { runtime: 'docker' });
    await expect(m.runtime()).rejects.toThrow(/Docker is installed but not running/);
    const auto = manager(run);
    await expect(auto.runtime()).rejects.toThrow(/need Docker or Podman.*Docker: Docker is installed but not running.*Podman: Podman is not installed/);
  });

  it('creates the container the first time, with the folder mounted', async () => {
    const { run, calls } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { code: 1, stderr: 'Error: No such object' } : undefined));
    const ready = await manager(run).ensure({ cwd: '/home/me/app', image: 'node:22', network: false });
    expect(ready).toMatchObject({ runtime: 'docker', exe: 'docker', folder: '/home/me/app', mount: '/home/me/app' });
    const create = calls.find((c) => c.args[0] === 'run')!;
    expect(create.args).toContain(ready.name);
    expect(create.args.join(' ')).toContain('--network none');
    expect(create.args.join(' ')).toContain('-v /home/me/app:/home/me/app');
  });

  it('starts a stopped container and reuses a running one', async () => {
    let running = false;
    const { run, calls } = fakeCli((_exe, args) => {
      if (args[0] === 'inspect') return { stdout: running ? 'true\n' : 'false\n' };
      if (args[0] === 'start') running = true;
      return undefined;
    });
    const m = manager(run);
    await m.ensure({ cwd: '/w', image: 'node:22', network: true });
    expect(calls.filter((c) => c.args[0] === 'start')).toHaveLength(1);
    await m.ensure({ cwd: '/w', image: 'node:22', network: true });
    expect(calls.filter((c) => c.args[0] === 'start')).toHaveLength(1);
    expect(calls.some((c) => c.args[0] === 'run')).toBe(false);
  });

  it('runs one create for parallel requests', async () => {
    const { run, calls } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { code: 1 } : undefined));
    const m = manager(run);
    await Promise.all([m.ensure({ cwd: '/w', image: 'a:1', network: true }), m.ensure({ cwd: '/w', image: 'a:1', network: true })]);
    expect(calls.filter((c) => c.args[0] === 'run')).toHaveLength(1);
  });

  it('reports create failures in plain English', async () => {
    const { run } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { code: 1 } : args[0] === 'run' ? { code: 125, stderr: 'Unable to find image locally\nError response from daemon: pull access denied for nope' } : undefined));
    await expect(manager(run).ensure({ cwd: '/w', image: 'nope', network: true })).rejects.toThrow(/could not be downloaded/);
  });

  it('only stops or deletes its own containers', async () => {
    const { run, calls } = fakeCli((exe, args) => DOCKER_MISSING(exe) ?? (args[0] === 'inspect' ? (args.includes('moonpie-ws-0123456789ab') ? { stdout: '/home/me/app\n' } : { stdout: '<no value>\n' }) : undefined));
    const m = manager(run);
    await expect(m.remove('mysql')).rejects.toThrow(/not a Moon-Pie/);
    await expect(m.remove('moonpie-ws-ffffffffffff')).rejects.toThrow(/no longer exists/);
    await m.remove('moonpie-ws-0123456789ab');
    expect(calls.find((c) => c.args[0] === 'rm')).toEqual({ exe: 'podman', args: ['rm', '-f', 'moonpie-ws-0123456789ab'] });
  });

  it('refuses folders that -v cannot mount', async () => {
    const { run } = fakeCli(() => undefined);
    await expect(manager(run).ensure({ cwd: '/home/me/a:b', image: 'a:1', network: true })).rejects.toThrow(/contains ":"/);
  });

  it('recognises a stopped or missing container in exec errors', () => {
    expect(isContainerGone('Error response from daemon: container 3f2a is not running')).toBe(true);
    expect(isContainerGone('Error response from daemon: No such container: moonpie-ws-0123456789ab')).toBe(true);
    expect(isContainerGone('Error: no container with name or ID "moonpie-ws-0123456789ab" found: no such container')).toBe(true);
    expect(isContainerGone('npm ERR! missing script: test')).toBe(false);
  });

  it('stops the containers it used when the app quits, if asked to', async () => {
    const { run, calls } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { stdout: 'true' } : undefined));
    const m = manager(run);
    const c = await m.ensure({ cwd: '/w', image: 'a:1', network: true });
    await m.dispose();
    expect(calls.find((x) => x.args[0] === 'stop')?.args).toEqual(['stop', '-t', '2', c.name]);
    const { run: run2, calls: calls2 } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { stdout: 'true' } : undefined));
    const keep = manager(run2, { stopOnQuit: false });
    await keep.ensure({ cwd: '/w', image: 'a:1', network: true });
    await keep.dispose();
    expect(calls2.some((x) => x.args[0] === 'stop')).toBe(false);
  });
});

/* ------------------------------------------- end to end with a stand-in CLI */

describe.runIf(posix)('container environment with a stand-in docker', () => {
  let dir: string;
  let fake: string;
  let work: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'mp-ctr-'));
    work = await fs.realpath(await fs.mkdtemp(nodePath.join(dir, 'work ')));
    // Plays `docker exec NAME cmd...` by running cmd here: proves the wrapper survives the host shell intact.
    fake = nodePath.join(dir, 'fake-docker');
    await fs.writeFile(fake, '#!/bin/sh\n[ "$1" = exec ] || exit 0\nshift 2\nexec "$@"\n', { mode: 0o755 });
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('runs commands through the CLI in the folder, and file tools on the folder', async () => {
    const { run } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { stdout: 'true' } : undefined));
    const m = manager(run, {}, { executables: { docker: [fake], podman: [] }, realpath: (p) => fs.realpath(p) });
    const env = await m.environment({ cwd: work, image: 'node:22', network: true });
    try {
      expect(env.cwd).toBe(work);
      await fs.mkdir(nodePath.join(work, 'sub dir'));
      const res = await env.exec(`printf '%s|' "it's" "$((1+2))" && pwd && echo made > out.txt`, { cwd: nodePath.join(work, 'sub dir') });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe(`it's|3|${nodePath.join(work, 'sub dir')}\n`);
      expect(await fs.readFile(nodePath.join(work, 'sub dir', 'out.txt'), 'utf8')).toBe('made\n');
      const failed = await env.exec('exit 7');
      expect(failed.exitCode).toBe(7);
      await env.writeFile(nodePath.join(work, 'a.txt'), new TextEncoder().encode('hi'));
      expect(new TextDecoder().decode(await env.readFile(nodePath.join(work, 'a.txt')))).toBe('hi');
      await expect(env.readFile('/etc/hostname')).rejects.toThrow();
      // Commands run with bash in the container whatever this computer's shell is.
      expect((await env.platform()).shell).toBe('bash');
    } finally {
      await env.dispose();
    }
  });

  it('starts the container again after it was stopped, before the next command', async () => {
    let running = true;
    const { run, calls } = fakeCli((_exe, args) => {
      if (args[0] === 'inspect') return args.includes('{{.State.Running}}') ? { stdout: running ? 'true' : 'false' } : { stdout: work };
      if (args[0] === 'stop') running = false;
      if (args[0] === 'start') running = true;
      return undefined;
    });
    const m = manager(run, {}, { executables: { docker: [fake], podman: [] }, realpath: (p) => fs.realpath(p) });
    // detect() runs `docker version` through the fake CLI, which exits 0 for anything but exec.
    const env = await m.environment({ cwd: work, image: 'node:22', network: true });
    try {
      const c = await m.ensure({ cwd: work, image: 'node:22', network: true });
      await m.stop(c.name);
      expect(running).toBe(false);
      const res = await env.exec('echo back');
      expect(res.stdout).toBe('back\n');
      expect(running).toBe(true);
      expect(calls.filter((x) => x.args[0] === 'start')).toHaveLength(1);
    } finally {
      await env.dispose();
    }
  });

  it('runs a command again when the container was stopped from outside the app', async () => {
    const flag = nodePath.join(dir, 'gone-once');
    const gone = nodePath.join(dir, 'fake-gone');
    // First exec fails like `docker exec` on a stopped container; later ones pass through.
    await fs.writeFile(gone, `#!/bin/sh\n[ "$1" = exec ] || exit 0\nif [ ! -e '${flag}' ]; then : > '${flag}'; echo "Error response from daemon: container x is not running" >&2; exit 1; fi\nshift 2\nexec "$@"\n`, { mode: 0o755 });
    const { run, calls } = fakeCli((_exe, args) => (args[0] === 'inspect' ? { stdout: calls.some((x) => x.args[0] === 'start') ? 'true' : 'false' } : undefined));
    const m = manager(run, {}, { executables: { docker: [gone], podman: [] }, realpath: (p) => fs.realpath(p) });
    const env = await m.environment({ cwd: work, image: 'node:22', network: true });
    try {
      const res = await env.exec('echo once');
      expect(res).toMatchObject({ exitCode: 0, stdout: 'once\n' });
    } finally {
      await env.dispose();
    }
  });

  it('the stand-in really is a pass-through', () => {
    expect(execFileSync(fake, ['exec', 'x', 'echo', 'ok']).toString()).toBe('ok\n');
  });
});
