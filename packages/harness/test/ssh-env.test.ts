import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendKnownHost, checkHostKey, fingerprintOf, keyTypeOf, parseKnownHosts } from '../src/env/known-hosts.js';
import { SshEnvironment, type SshEnvironmentOptions } from '../src/env/ssh.js';
import type { HostKeyInfo } from '../src/env/known-hosts.js';
import { startTestSshServer, tryStartRealSshd, type RealSshd, type TestSshServer } from './helpers/ssh-server.js';
import { exists, tmpDir, waitFor, write } from './helpers/tmp.js';
import os from 'node:os';
import { createHmac } from 'node:crypto';

const blob = (line: string) => Buffer.from(line.trim().split(/\s+/)[1]!, 'base64');
/** Build an OpenSSH hashed host field: |1|base64(salt)|base64(HMAC-SHA1(salt, host)). */
const hashedHost = (host: string) => {
  const salt = Buffer.from('0123456789abcdefghij');
  return `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(host).digest('base64')}`;
};

describe('known_hosts', () => {
  const KEY_A = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
  const KEY_B = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB7oE0tdK0WVw8lTS3uP0vE8gQGmT7rTn7r1C0y8mQ5t';

  it('parses plain, bracketed, wildcard, hashed and marker lines', () => {
    const entries = parseKnownHosts(
      [
        '# comment',
        `example.com,192.0.2.10 ${KEY_A}`,
        `[git.example.com]:2222 ${KEY_A} some comment`,
        `*.internal.example ${KEY_A}`,
        `${hashedHost('192.168.1.61')} ${KEY_A}`,
        `@revoked bad.example ${KEY_B}`,
        'garbage',
      ].join('\n'),
    );
    expect(entries).toHaveLength(5);
    const a = blob(KEY_A);
    const b = blob(KEY_B);
    expect(checkHostKey(entries, 'example.com', 22, a)).toBe('match');
    expect(checkHostKey(entries, '192.0.2.10', 22, a)).toBe('match');
    expect(checkHostKey(entries, 'example.com', 22, b)).toBe('changed');
    expect(checkHostKey(entries, 'example.com', 2200, a)).toBe('unknown');
    expect(checkHostKey(entries, 'git.example.com', 2222, a)).toBe('match');
    expect(checkHostKey(entries, 'db.internal.example', 22, a)).toBe('match');
    expect(checkHostKey(entries, 'bad.example', 22, b)).toBe('revoked');
    expect(checkHostKey(entries, 'nowhere.example', 22, a)).toBe('unknown');
    // Hashed entry for host 192.168.1.61 (HMAC-SHA1 of the name with the salt).
    expect(checkHostKey(entries, '192.168.1.61', 22, a)).toBe('match');
  });

  it('reads key type and fingerprint from the key blob and appends entries', async () => {
    const a = blob(KEY_A);
    expect(keyTypeOf(a)).toBe('ssh-ed25519');
    expect(fingerprintOf(a)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const dir = await tmpDir();
    const file = nodePath.join(dir, 'sub', 'known_hosts');
    await appendKnownHost(file, 'h.example', 22, a);
    await appendKnownHost(file, 'h.example', 2022, a);
    const text = await fs.readFile(file, 'utf8');
    expect(text).toBe(`h.example ${KEY_A}\n[h.example]:2022 ${KEY_A}\n`);
    expect(checkHostKey(parseKnownHosts(text), 'h.example', 2022, a)).toBe('match');
  });
});

interface Target {
  options(extra?: Partial<SshEnvironmentOptions>): SshEnvironmentOptions;
}

function environmentSuite(getTarget: () => Target | null) {
  const connect = async (extra?: Partial<SshEnvironmentOptions>) => SshEnvironment.connect(getTarget()!.options(extra));

  it('connects, probes the platform and defaults cwd to the remote home', async (t) => {
    if (!getTarget()) return t.skip();
    const env = await connect();
    try {
      const p = await env.platform();
      expect(p.os).toBe('linux');
      expect(p.home).toBe(os.homedir());
      expect(env.cwd).toBe(os.homedir());
      expect(env.kind).toBe('ssh');
      expect(env.connectionState).toBe('connected');
    } finally {
      await env.dispose();
    }
  });

  it('runs commands with cwd, env, exit codes, stderr and streaming', async (t) => {
    if (!getTarget()) return t.skip();
    const dir = await tmpDir();
    const env = await connect({ cwd: dir });
    try {
      const chunks: string[] = [];
      const r = await env.exec('pwd; echo "$FOO"; echo warn >&2; exit 7', { env: { FOO: "it's $HOME" }, onOutput: (c) => chunks.push(c.stream) });
      expect(r).toEqual({ exitCode: 7, stdout: `${dir}\nit's $HOME\n`, stderr: 'warn\n', timedOut: false, aborted: false });
      expect(chunks).toContain('stdout');
      expect(chunks).toContain('stderr');
      await fs.mkdir(nodePath.join(dir, 'sub'));
      expect((await env.exec('pwd', { cwd: 'sub' })).stdout.trim()).toBe(nodePath.join(dir, 'sub'));
      expect((await env.exec('pwd', { cwd: '/definitely/missing' })).exitCode).toBe(97);
      const quoted = await env.exec(`printf '%s|' "a b" 'c"d' $'e\\tf'; echo`);
      expect(quoted.stdout).toBe('a b|c"d|e\tf|\n');
    } finally {
      await env.dispose();
    }
  });

  it('times out and aborts remote commands, killing the remote process group', async (t) => {
    if (!getTarget()) return t.skip();
    const dir = await tmpDir();
    const env = await connect({ cwd: dir });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    try {
      const started = Date.now();
      const r = await env.exec('sleep 60 & echo $! > t.pid; wait', { timeoutMs: 500 });
      expect(r.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(8000);
      const pid = Number((await fs.readFile(nodePath.join(dir, 't.pid'), 'utf8')).trim());
      await waitFor(() => !alive(pid), 6000);

      const controller = new AbortController();
      const p = env.exec('sleep 60 & echo $! > a.pid; wait', { signal: controller.signal });
      await waitFor(() => exists(nodePath.join(dir, 'a.pid')));
      controller.abort();
      const a = await p;
      expect(a.aborted).toBe(true);
      const pid2 = Number((await fs.readFile(nodePath.join(dir, 'a.pid'), 'utf8')).trim());
      await waitFor(() => !alive(pid2), 6000);
      expect((await env.exec('echo still-works')).stdout).toBe('still-works\n');
    } finally {
      await env.dispose();
    }
  });

  it('does file operations over SFTP', async (t) => {
    if (!getTarget()) return t.skip();
    const dir = await tmpDir();
    const env = await connect({ cwd: dir });
    try {
      await env.writeFile('deep/nested/dir/file.txt', 'héllo ✓');
      expect(await fs.readFile(nodePath.join(dir, 'deep/nested/dir/file.txt'), 'utf8')).toBe('héllo ✓');
      expect(Buffer.from(await env.readFile('deep/nested/dir/file.txt')).toString('utf8')).toBe('héllo ✓');
      const binary = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));
      await env.writeFile('big.bin', binary);
      expect(Buffer.from(await env.readFile('big.bin')).equals(binary)).toBe(true);
      expect(await env.stat('big.bin')).toMatchObject({ type: 'file', size: 70_000, isSymlink: false });
      expect(await env.stat('deep')).toMatchObject({ type: 'dir' });
      expect(await env.stat('nope')).toBeNull();
      await expect(env.readFile('nope')).rejects.toThrow(/No such file/);
      await fs.symlink(nodePath.join(dir, 'big.bin'), nodePath.join(dir, 'link'));
      expect(await env.stat('link')).toMatchObject({ type: 'file', isSymlink: true });
      const entries = (await env.readdir('.')).map((e) => `${e.name}:${e.type}:${e.isSymlink}`).sort();
      expect(entries).toEqual(['big.bin:file:false', 'deep:dir:false', 'link:file:true']);
      expect(await env.realpath('link')).toBe(nodePath.join(dir, 'big.bin'));
      expect(await env.realpath('deep/not-yet/x.txt')).toBe(nodePath.join(dir, 'deep/not-yet/x.txt'));
      await env.mkdir('m1/m2/m3');
      expect((await fs.stat(nodePath.join(dir, 'm1/m2/m3'))).isDirectory()).toBe(true);
      await env.remove('link');
      expect(await exists(nodePath.join(dir, 'big.bin'))).toBe(true);
      await env.remove('deep', { recursive: true });
      expect(await exists(nodePath.join(dir, 'deep'))).toBe(false);
      await env.remove('m1/m2/m3');
      expect(await exists(nodePath.join(dir, 'm1/m2/m3'))).toBe(false);
      await env.remove('never-existed');
    } finally {
      await env.dispose();
    }
  });

  it('globs and greps on the remote side', async (t) => {
    if (!getTarget()) return t.skip();
    const dir = await tmpDir();
    await write(dir, 'src/a.ts', 'const needle = 1;\n');
    await write(dir, 'src/deep/b.ts', 'one\nNEEDLE two\nthree\n');
    await write(dir, 'src/c.js', 'needle js\n');
    await write(dir, 'node_modules/x/i.ts', 'needle dep\n');
    const env = await connect({ cwd: dir });
    try {
      const g = await env.glob('**/*.ts');
      expect(g.paths.sort()).toEqual([nodePath.join(dir, 'src/a.ts'), nodePath.join(dir, 'src/deep/b.ts')]);
      expect((await env.glob('*.js')).paths).toEqual([nodePath.join(dir, 'src/c.js')]);
      expect((await env.glob('*.ts', { cwd: 'src/deep' })).paths).toEqual([nodePath.join(dir, 'src/deep/b.ts')]);
      const r = await env.grep({ pattern: 'needle', ignoreCase: true, glob: '*.ts' });
      expect(r.matches.filter((m) => !m.isContext).map((m) => `${nodePath.relative(dir, m.file)}:${m.line}`).sort()).toEqual(['src/a.ts:1', 'src/deep/b.ts:2']);
      expect((await env.grep({ pattern: 'needle', path: 'src/c.js' })).matches[0]).toMatchObject({ file: nodePath.join(dir, 'src/c.js'), line: 1, text: 'needle js' });
      expect((await env.grep({ pattern: 'zzz-nothing' })).matches).toEqual([]);
    } finally {
      await env.dispose();
    }
  });

  it('runs background commands and reads their output incrementally', async (t) => {
    if (!getTarget()) return t.skip();
    const dir = await tmpDir();
    const env = await connect({ cwd: dir });
    try {
      const h = await env.spawnBackground('echo first; sleep 0.4; echo second; exit 5');
      expect(h.pid).toBeGreaterThan(1);
      await waitFor(async () => (await env.readBackground(h.id)).output.includes('first'));
      const one = await env.readBackground(h.id);
      await waitFor(async () => (await env.readBackground(h.id)).status === 'exited', 8000);
      const two = await env.readBackground(h.id, { fromOffset: one.nextOffset });
      expect(one.output + two.output).toBe('first\nsecond\n');
      expect(two.exitCode).toBe(5);

      const long = await env.spawnBackground('echo up; sleep 60');
      await waitFor(async () => (await env.readBackground(long.id)).output.includes('up'));
      expect((await env.readBackground(long.id)).status).toBe('running');
      expect(await env.killBackground(long.id)).toBe(true);
      expect((await env.readBackground(long.id)).status).toBe('killed');
      expect((await env.listBackground()).length).toBe(2);
    } finally {
      await env.dispose();
    }
  });

  it('runs many commands at once without exhausting channels', async (t) => {
    if (!getTarget()) return t.skip();
    const env = await connect({ cwd: await tmpDir() });
    try {
      const results = await Promise.all(Array.from({ length: 24 }, (_, i) => env.exec(`sleep 0.1; echo ${i}`)));
      expect(results.map((r) => r.stdout.trim())).toEqual(Array.from({ length: 24 }, (_, i) => String(i)));
    } finally {
      await env.dispose();
    }
  });
}

describe('SshEnvironment against an in-process ssh2 server', () => {
  let server: TestSshServer;
  beforeAll(async () => {
    server = await startTestSshServer({ password: 's3cret' });
  });
  afterAll(async () => {
    await server.close();
  });
  const base = (extra: Partial<SshEnvironmentOptions> = {}): SshEnvironmentOptions => ({
    host: '127.0.0.1',
    port: server.port,
    username: 'tester',
    privateKey: server.clientKey,
    knownHostsFiles: [],
    onHostKey: () => true,
    reconnectDelayMs: 50,
    ...extra,
  });

  environmentSuite(() => ({ options: base }));

  it('authenticates with a password and with a key file', async () => {
    const dir = await tmpDir();
    const keyFile = await write(dir, 'id_test', server.clientKey);
    const a = await SshEnvironment.connect(base({ privateKey: undefined, password: 's3cret', cwd: dir }));
    expect((await a.exec('echo pw')).stdout).toBe('pw\n');
    await a.dispose();
    const b = await SshEnvironment.connect(base({ privateKey: undefined, privateKeyPath: keyFile, cwd: dir }));
    expect((await b.exec('echo key')).stdout).toBe('key\n');
    await b.dispose();
  });

  it('rejects bad credentials with a clear error', async () => {
    await expect(SshEnvironment.connect(base({ privateKey: undefined, password: 'wrong' }))).rejects.toThrow(/authentication failed/i);
    await expect(SshEnvironment.connect(base({ privateKey: undefined, privateKeyPath: '/nonexistent/key' }))).rejects.toThrow(/Cannot read SSH private key/);
  });

  it('refuses an unknown host key unless the callback trusts it, then remembers it', async () => {
    const dir = await tmpDir();
    const knownHostsPath = nodePath.join(dir, 'known_hosts');
    await expect(SshEnvironment.connect(base({ onHostKey: undefined, knownHostsPath, cwd: dir }))).rejects.toThrow(/Unknown host key/);
    await expect(SshEnvironment.connect(base({ onHostKey: () => false, knownHostsPath, cwd: dir }))).rejects.toThrow(/not trusted/);
    expect(await exists(knownHostsPath)).toBe(false);

    const seen: HostKeyInfo[] = [];
    const env = await SshEnvironment.connect(base({ knownHostsPath, knownHostsFiles: [knownHostsPath], cwd: dir, onHostKey: (info) => (seen.push(info), true) }));
    await env.dispose();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ host: '127.0.0.1', port: server.port, keyType: 'ssh-ed25519', status: 'unknown' });
    expect(seen[0]!.fingerprint).toBe(fingerprintOf(blob(server.hostKeyPublic)));
    expect(await fs.readFile(knownHostsPath, 'utf8')).toBe(`[127.0.0.1]:${server.port} ${server.hostKeyPublic.trim().split(/\s+/).slice(0, 2).join(' ')}\n`);

    // Second connection: known, so the callback is not consulted at all.
    const again = await SshEnvironment.connect(base({ knownHostsPath, knownHostsFiles: [knownHostsPath], cwd: dir, onHostKey: () => { throw new Error('should not be asked'); } }));
    expect((await again.exec('echo ok')).stdout).toBe('ok\n');
    await again.dispose();
  });

  it('detects a changed host key and refuses by default', async () => {
    const dir = await tmpDir();
    const knownHostsPath = nodePath.join(dir, 'known_hosts');
    const other = await startTestSshServer();
    try {
      // Pretend the other server's key is what we trusted for this address.
      await fs.writeFile(knownHostsPath, `[127.0.0.1]:${server.port} ${other.hostKeyPublic.trim().split(/\s+/).slice(0, 2).join(' ')}\n`);
      const statuses: string[] = [];
      await expect(
        SshEnvironment.connect(base({ knownHostsFiles: [knownHostsPath], knownHostsPath, cwd: dir, onHostKey: (info) => (statuses.push(info.status), false) })),
      ).rejects.toThrow(/HOST KEY CHANGED/);
      expect(statuses).toEqual(['changed']);
      // Explicitly trusting a changed key works for the session but is not persisted.
      const before = await fs.readFile(knownHostsPath, 'utf8');
      const env = await SshEnvironment.connect(base({ knownHostsFiles: [knownHostsPath], knownHostsPath, cwd: dir, onHostKey: () => true }));
      await env.dispose();
      expect(await fs.readFile(knownHostsPath, 'utf8')).toBe(before);
    } finally {
      await other.close();
    }
  });

  it('reconnects after the connection drops and reports state changes', async () => {
    const dir = await tmpDir();
    const states: string[] = [];
    const env = await SshEnvironment.connect(base({ cwd: dir, onStateChange: (s) => states.push(s) }));
    try {
      await env.writeFile('before.txt', 'x');
      const before = server.connections;
      server.dropConnections();
      await waitFor(() => env.connectionState === 'disconnected');
      expect((await env.exec('echo back')).stdout).toBe('back\n');
      expect(server.connections).toBe(before + 1);
      server.dropConnections();
      await waitFor(() => env.connectionState === 'disconnected');
      await env.writeFile('after.txt', 'y'); // SFTP path reconnects too
      expect(await fs.readFile(nodePath.join(dir, 'after.txt'), 'utf8')).toBe('y');
      expect(states).toEqual(['connecting', 'connected', 'disconnected', 'reconnecting', 'connected', 'disconnected', 'reconnecting', 'connected']);
    } finally {
      await env.dispose();
    }
    expect(states.at(-1)).toBe('closed');
    await expect(env.exec('echo x')).resolves.toMatchObject({ exitCode: 255 });
  });

  it('connects through a jump host', async () => {
    const jump = await startTestSshServer({ username: 'jumper', password: 'hop' });
    try {
      const env = await SshEnvironment.connect(base({ cwd: await tmpDir(), jumpHost: { host: '127.0.0.1', port: jump.port, username: 'jumper', password: 'hop' } }));
      expect((await env.exec('echo via-jump')).stdout).toBe('via-jump\n');
      expect(jump.forwards).toEqual([`127.0.0.1:${server.port}`]);
      await env.dispose();
    } finally {
      await jump.close();
    }
  });

  it('fails fast when nothing is listening', async () => {
    const started = Date.now();
    await expect(SshEnvironment.connect(base({ port: 1, readyTimeoutMs: 3000 }))).rejects.toThrow(/failed/);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('SshEnvironment against a private OpenSSH sshd (skipped when unavailable)', () => {
  let sshd: RealSshd | null = null;
  let dir = '';
  beforeAll(async () => {
    dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'mp-sshd-'));
    sshd = await tryStartRealSshd(dir);
    if (sshd) {
      // Verify that a login actually works here; otherwise skip the suite.
      try {
        const env = await SshEnvironment.connect({ host: '127.0.0.1', port: sshd.port, username: sshd.username, privateKeyPath: sshd.keyPath, knownHostsFiles: [], onHostKey: () => true, readyTimeoutMs: 8000 });
        await env.dispose();
      } catch (err) {
        console.warn(`Private sshd started but login failed; skipping real-sshd tests: ${(err as Error).message}`);
        await sshd.close();
        sshd = null;
      }
    } else {
      console.warn('Could not start a private sshd; skipping real-sshd tests.');
    }
  });
  afterAll(async () => {
    await sshd?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  environmentSuite(() =>
    sshd
      ? {
          options: (extra = {}) => ({ host: '127.0.0.1', port: sshd!.port, username: sshd!.username, privateKeyPath: sshd!.keyPath, knownHostsFiles: [], onHostKey: () => true, ...extra }),
        }
      : null,
  );

  it('verifies the real host key against a known_hosts file', async (t) => {
    if (!sshd) return t.skip();
    const kh = nodePath.join(dir, 'kh');
    await fs.writeFile(kh, `[127.0.0.1]:${sshd.port} ${sshd.hostKeyPublic.split(/\s+/).slice(0, 2).join(' ')}\n`);
    const env = await SshEnvironment.connect({ host: '127.0.0.1', port: sshd.port, username: sshd.username, privateKeyPath: sshd.keyPath, knownHostsFiles: [kh] });
    expect((await env.exec('echo verified')).stdout).toBe('verified\n');
    await env.dispose();
  });
});
