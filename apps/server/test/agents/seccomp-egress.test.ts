// SEC-F06 (seccomp filter for the bubblewrap sandbox) and SEC-F08 (egress proxy accounting and allow-list).
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentsConfigSchema } from '@moonpie/shared';
import { egressHostAllowed, EgressProxy } from '../../src/agents/egress-proxy.js';
import { SandboxedEnvironment } from '../../src/agents/environment.js';
import { SafeFs } from '../../src/agents/safe-fs.js';
import { detectSandbox, type Sandbox } from '../../src/agents/sandbox.js';
import {
  AUDIT_ARCH_AARCH64, AUDIT_ARCH_X86_64, BPF_JEQ_K, BPF_LD_W_ABS, BPF_RET_K, encodeBpf, ENOSYS, EPERM, evaluateBpf, SECCOMP_DENIED, SECCOMP_RET_ALLOW,
  SECCOMP_RET_ERRNO, seccompProgram, syscallNumber,
} from '../../src/agents/seccomp.js';
import { agentPort, startAgentServer, startFakeLlm } from './helpers.js';

const DENY = SECCOMP_RET_ERRNO | EPERM;
const CLONE_NEWUSER = 0x10000000;

describe('seccomp program (SEC-F06)', () => {
  const x64 = seccompProgram('x64');
  const arm = seccompProgram('arm64');

  it('exists for x86_64 and arm64 only', () => {
    expect(x64).not.toBeNull();
    expect(arm).not.toBeNull();
    expect(seccompProgram('ia32')).toBeNull();
    expect(seccompProgram('riscv64')).toBeNull();
  });

  it('encodes struct sock_filter: 8 little-endian bytes per instruction', () => {
    const bytes = encodeBpf([{ code: BPF_LD_W_ABS, jt: 0, jf: 0, k: 4 }, { code: BPF_JEQ_K, jt: 1, jf: 2, k: AUDIT_ARCH_X86_64 }, { code: BPF_RET_K, jt: 0, jf: 0, k: SECCOMP_RET_ALLOW }]);
    expect(bytes.toString('hex')).toBe(['2000' + '00' + '00' + '04000000', '1500' + '01' + '02' + '3e0000c0', '0600' + '00' + '00' + '0000ff7f'].join(''));
    expect(encodeBpf(x64 ?? []).length).toBe((x64?.length ?? 0) * 8);
    // The kernel accepts at most 4096 instructions; jumps are one byte.
    expect(x64?.length).toBeLessThan(4096);
    expect(x64?.every((ins) => ins.jt < 256 && ins.jf < 256)).toBe(true);
  });

  it('refuses the listed calls with EPERM and allows ordinary ones (x86_64)', () => {
    const run = (nr: number, arg0 = 0, arch = AUDIT_ARCH_X86_64): number => evaluateBpf(x64 ?? [], { nr, arch, arg0 });
    for (const name of SECCOMP_DENIED) {
      if (name === 'unshare') continue;
      expect(run(syscallNumber(name)), name).toBe(DENY);
    }
    for (const nr of [0, 1, 2, 3, 9, 57, 59, 60, 231, 257]) expect(run(nr), `nr ${nr}`).toBe(SECCOMP_RET_ALLOW); // read, write, open, close, mmap, fork, execve, exit, exit_group, openat
    expect(run(syscallNumber('clone'), 0x01200011)).toBe(SECCOMP_RET_ALLOW); // fork-style clone
    expect(run(syscallNumber('clone'), 0x01200011 | CLONE_NEWUSER)).toBe(DENY);
    expect(run(syscallNumber('unshare'), CLONE_NEWUSER)).toBe(DENY);
    expect(run(syscallNumber('unshare'), 0x00000200)).toBe(SECCOMP_RET_ALLOW); // CLONE_FS: still allowed
    expect(run(syscallNumber('clone3'))).toBe(SECCOMP_RET_ERRNO | ENOSYS);
    expect(run(syscallNumber('personality'), 0xffffffff)).toBe(SECCOMP_RET_ALLOW);
    expect(run(syscallNumber('personality'), 0)).toBe(SECCOMP_RET_ALLOW);
    expect(run(syscallNumber('personality'), 0x0040000)).toBe(DENY); // ADDR_NO_RANDOMIZE
    expect(run(0x40000000 + 1)).toBe(DENY); // x32 ABI
    expect(run(0, 0, 0x40000003)).toBe(DENY); // i386 compat (int 0x80)
  });

  it('uses the arm64 numbers on arm64', () => {
    const run = (nr: number, arg0 = 0): number => evaluateBpf(arm ?? [], { nr, arch: AUDIT_ARCH_AARCH64, arg0 });
    expect(run(syscallNumber('ptrace', 'arm64'))).toBe(DENY);
    expect(run(syscallNumber('mount', 'arm64'))).toBe(DENY);
    expect(run(101)).toBe(SECCOMP_RET_ALLOW); // x86_64's ptrace is nanosleep on arm64
    expect(run(syscallNumber('clone', 'arm64'), CLONE_NEWUSER)).toBe(DENY);
    expect(evaluateBpf(arm ?? [], { nr: 0, arch: AUDIT_ARCH_X86_64 })).toBe(DENY);
  });
});

function hasBwrap(): boolean {
  try {
    execFileSync('bwrap', ['--unshare-user', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!hasBwrap() || !seccompProgram())('bubblewrap sandbox with agents.sandbox.seccomp', () => {
  let home: string;
  let project: string;
  let sandbox: Sandbox;
  let plain: Sandbox;
  const envOf = (box: Sandbox): SandboxedEnvironment =>
    new SandboxedEnvironment({
      id: `seccomp:${Math.random()}`,
      projectDir: project,
      sandbox: box,
      fs: new SafeFs(project, { quarantineDir: join(home, 'trash') }),
      network: () => 'none',
      limits: () => AgentsConfigSchema.parse({}).sandbox.limits,
      maxFileBytes: () => 1024 * 1024,
      quota: () => ({ remainingBytes: 1024 * 1024 * 1024, remainingFiles: 1000, overQuota: false }),
    });

  beforeAll(async () => {
    home = mkdtempSync(join(existsSync('/var/tmp') ? '/var/tmp' : tmpdir(), 'moonpie-seccomp-'));
    project = join(home, 'projects', 'prj_seccomp');
    mkdirSync(project, { recursive: true });
    const on = AgentsConfigSchema.parse({ sandbox: { seccomp: true } });
    const off = AgentsConfigSchema.parse({});
    sandbox = await detectSandbox({ config: () => on, home, stateDir: join(home, 'state', 'on'), egressDir: () => null });
    plain = await detectSandbox({ config: () => off, home, stateDir: join(home, 'state', 'off'), egressDir: () => null });
  });
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  it('says it has the filter, and the kernel shows it loaded', async () => {
    expect(sandbox.info.detail).toContain('seccomp filter');
    expect(plain.info.detail).not.toContain('seccomp');
    const env = envOf(sandbox);
    try {
      const result = await env.exec('grep "^Seccomp:" /proc/self/status');
      expect(result.stdout).toMatch(/Seccomp:\s+2/);
    } finally {
      await env.dispose();
    }
  });

  it('refuses a new user namespace and mounting; ordinary tools still work', async () => {
    const env = envOf(sandbox);
    try {
      const result = await env.exec('true; echo "true=$?"; unshare -U true 2>/dev/null; echo "unshare=$?"; unshare -Ur true 2>/dev/null; echo "unshare_r=$?"; mount -t tmpfs none /tmp 2>/dev/null; echo "mount=$?"; git --version >/dev/null; echo "git=$?"; echo "x" | sed s/x/y/; ls / >/dev/null; echo "ls=$?"');
      expect(result.stdout).toContain('true=0');
      expect(result.stdout).not.toContain('unshare=0');
      expect(result.stdout).not.toContain('unshare_r=0');
      expect(result.stdout).not.toContain('mount=0');
      expect(result.stdout).toContain('git=0');
      expect(result.stdout).toContain('y\n');
      expect(result.stdout).toContain('ls=0');
    } finally {
      await env.dispose();
    }
  });

  it('runs Node.js and Python (threads, child processes)', async () => {
    const env = envOf(sandbox);
    try {
      const result = await env.exec(`node -e 'require("child_process").execFileSync("true"); new Promise(r => setTimeout(r, 10)).then(() => console.log("node-ok", 6 * 7))'; python3 -c 'import threading, subprocess; t = threading.Thread(target=lambda: None); t.start(); t.join(); subprocess.run(["true"], check=True); print("py-ok")'`);
      expect(result.stdout).toContain('node-ok 42');
      if (existsSync('/usr/bin/python3')) expect(result.stdout).toContain('py-ok');
    } finally {
      await env.dispose();
    }
  });

  it('applies to programs started without a shell too (stdio MCP servers)', () => {
    const wrapped = sandbox.wrapArgv(['/bin/grep', '^Seccomp:', '/proc/self/status'], { projectDir: project, cwd: project, network: 'none' });
    const out = execFileSync(wrapped.command, wrapped.args, { env: wrapped.env }).toString();
    expect(out).toMatch(/Seccomp:\s+2/);
  });

  it('refuses ptrace (strace cannot attach), when strace is installed', async () => {
    if (!existsSync('/usr/bin/strace')) return;
    const env = envOf(sandbox);
    try {
      const result = await env.exec('strace -o /dev/null true 2>/dev/null; echo "strace=$?"');
      expect(result.stdout).not.toContain('strace=0');
    } finally {
      await env.dispose();
    }
  });

  it('without the setting, nothing changes: no filter, nested namespaces and ptrace as before', async () => {
    const env = envOf(plain);
    try {
      const result = await env.exec('grep "^Seccomp:" /proc/self/status; unshare -U true; echo "unshare=$?"');
      expect(result.stdout).toMatch(/Seccomp:\s+0/);
      expect(result.stdout).toContain('unshare=0');
    } finally {
      await env.dispose();
    }
  });
});

describe('egress allow-list matching (SEC-F08)', () => {
  it('null allows everything; a list allows exact names and *. subdomains only', () => {
    expect(egressHostAllowed('example.com', null)).toBe(true);
    expect(egressHostAllowed('example.com', [])).toBe(false);
    const list = ['registry.npmjs.org', '*.github.com', 'PyPI.org.', '93.184.216.34'];
    expect(egressHostAllowed('registry.npmjs.org', list)).toBe(true);
    expect(egressHostAllowed('REGISTRY.npmjs.org.', list)).toBe(true);
    expect(egressHostAllowed('pypi.org', list)).toBe(true);
    expect(egressHostAllowed('api.github.com', list)).toBe(true);
    expect(egressHostAllowed('a.b.github.com', list)).toBe(true);
    expect(egressHostAllowed('github.com', list)).toBe(false);
    expect(egressHostAllowed('evilgithub.com', list)).toBe(false);
    expect(egressHostAllowed('github.com.evil.net', list)).toBe(false);
    expect(egressHostAllowed('npmjs.org', list)).toBe(false);
    expect(egressHostAllowed('93.184.216.34', list)).toBe(true);
    expect(egressHostAllowed('[::1]', list)).toBe(false);
  });

  it('the setting defaults to null (no list) and validates entries', () => {
    expect(AgentsConfigSchema.parse({}).sandbox.egress_hosts).toBeNull();
    expect(AgentsConfigSchema.parse({}).sandbox.seccomp).toBe(false);
    expect(AgentsConfigSchema.parse({ sandbox: { egress_hosts: [' Registry.NPMjs.org ', '*.github.com'] } }).sandbox.egress_hosts).toEqual(['registry.npmjs.org', '*.github.com']);
    expect(() => AgentsConfigSchema.parse({ sandbox: { egress_hosts: ['https://x.com/'] } })).toThrow();
    expect(() => AgentsConfigSchema.parse({ sandbox: { egress_hosts: ['*'] } })).toThrow();
  });
});

describe('egress proxy: per-project counters and the allow-list (SEC-F08)', () => {
  let dir: string;
  let site: Server;
  let sitePort = 0;
  let allow: string[] | null = null;
  let proxy: EgressProxy;
  const events: { host: string; allowed: boolean; project: string | null }[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-egr-'));
    sitePort = await agentPort();
    site = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => res.end(`SITE ${req.method} ${req.url} got ${body.length}`));
    });
    await new Promise<void>((resolve) => site.listen(sitePort, '127.0.0.1', resolve));
    proxy = new EgressProxy({
      dir: join(dir, 'egress'),
      allowAddresses: ['127.0.0.1'],
      allowPorts: 'any',
      resolver: async () => ['127.0.0.1'],
      allowHosts: () => allow,
      onRequest: (info) => events.push({ host: info.host, allowed: info.allowed, project: info.project }),
    });
    await proxy.start();
  });
  afterAll(async () => {
    await proxy.stop();
    await new Promise((resolve) => site.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const viaProxy = (socketDir: string, host: string, body = ''): Promise<{ status: number; text: string }> =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath: join(socketDir, 'proxy.sock'), method: body ? 'POST' : 'GET', path: `http://${host}:${sitePort}/page`, headers: { host: `${host}:${sitePort}` } }, (res) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(body);
    });

  const connectVia = (socketDir: string, host: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const req = request({ socketPath: join(socketDir, 'proxy.sock'), method: 'CONNECT', path: `${host}:${sitePort}` });
      req.on('connect', (res, socket) => {
        if (res.statusCode !== 200) {
          socket.destroy();
          return resolve(`status ${res.statusCode}`);
        }
        let text = '';
        socket.on('data', (chunk: Buffer) => (text += chunk.toString()));
        socket.on('end', () => resolve(text));
        socket.write(`GET /tunnel HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
      req.on('response', (res) => resolve(`status ${res.statusCode}`));
      req.on('error', reject);
      req.end();
    });

  it('gives each project a socket of its own and counts its traffic there', async () => {
    const a = proxy.dirFor('prj_alpha');
    const b = proxy.dirFor('prj_beta');
    expect(a).not.toBe(b);
    expect(proxy.dirFor('prj_alpha')).toBe(a);
    expect(existsSync(join(a, 'proxy.sock'))).toBe(true);
    expect(existsSync(join(a, 'relay.py'))).toBe(true);

    const answer = await viaProxy(a, 'pkg.example', 'x'.repeat(1000));
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('SITE POST /page got 1000');
    expect(await connectVia(a, 'pkg.example')).toContain('SITE GET /tunnel');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const alpha = proxy.statsFor('prj_alpha');
    expect(alpha.connections).toBe(2);
    expect(alpha.refused).toBe(0);
    expect(alpha.bytes_up).toBeGreaterThanOrEqual(1000);
    expect(alpha.bytes_down).toBeGreaterThan(20);
    expect(alpha.last_at).not.toBeNull();
    expect(proxy.statsFor('prj_beta')).toMatchObject({ connections: 0, refused: 0, bytes_up: 0, bytes_down: 0, last_at: null });
    // The shared socket still works and is not counted for any project.
    expect((await viaProxy(proxy.dir, 'pkg.example')).status).toBe(200);
    expect(Object.keys(proxy.allStats())).toEqual(['prj_alpha']);
  });

  it('refuses a host that is not on the allow-list (CONNECT and plain HTTP), counts and reports it', async () => {
    allow = ['*.example', 'registry.npmjs.org'];
    try {
      const dirB = proxy.dirFor('prj_beta');
      expect((await viaProxy(dirB, 'pkg.example')).status).toBe(200);
      const plain = await viaProxy(dirB, 'evil.test');
      expect(plain.status).toBe(403);
      expect(plain.text).toContain('egress allow-list');
      expect(await connectVia(dirB, 'evil.test')).toBe('status 403');
      const beta = proxy.statsFor('prj_beta');
      expect(beta.connections).toBe(1);
      expect(beta.refused).toBe(2);
      expect(beta.refused_hosts).toEqual(['evil.test']);
      expect(events.filter((event) => !event.allowed && event.host === 'evil.test').every((event) => event.project === 'prj_beta')).toBe(true);
    } finally {
      allow = null;
    }
    // Back to no list: allowed again.
    expect((await viaProxy(proxy.dirFor('prj_beta'), 'evil.test')).status).toBe(200);
  });
});

describe.skipIf(!hasBwrap() || !existsSync('/usr/bin/python3') || !existsSync('/usr/bin/curl'))('egress accounting end to end (SEC-F08)', () => {
  it('a sandboxed command\'s traffic is counted for its project and shown by GET /api/projects/{id}/egress', async () => {
    const llm = await startFakeLlm();
    const sitePort = await agentPort();
    const site = createServer((_req, res) => res.end('PUBLIC-SITE'));
    await new Promise<void>((resolve) => site.listen(sitePort, '127.0.0.1', resolve));
    const server = await startAgentServer({ llmUrl: llm.url, extension: { test: { allowAddresses: ['127.0.0.1'] } } });
    try {
      const owner = server.createKey({ name: 'egress-owner' });
      const other = server.createKey({ name: 'egress-other' });
      const created = await server.call('/api/projects', { key: owner.key, body: { name: 'net' } });
      expect(created.status, created.text).toBe(201);
      const id = (created.json as { id: string }).id;
      const projectDir = join(server.home, 'projects', id);
      const sandbox = server.services.sandbox();
      const line = sandbox.wrapShell(`curl -sS -m 6 http://127.0.0.1:${sitePort}/x 2>&1; echo " curl=$?"`, { projectDir, cwd: projectDir, network: 'egress' });
      // Not execFileSync: the proxy runs in this process and must keep serving while the command runs.
      const out = await new Promise<string>((resolve, reject) => execFile('/bin/bash', ['-c', line], { env: sandbox.hostEnv }, (error, stdout) => (error ? reject(error) : resolve(stdout))));
      expect(out).toContain('PUBLIC-SITE');
      await new Promise((resolve) => setTimeout(resolve, 100));
      const stats = await server.call(`/api/projects/${id}/egress`, { key: owner.key });
      expect(stats.status, stats.text).toBe(200);
      expect(stats.json).toMatchObject({ project_id: id, allow_list: null, connections: 1, refused: 0 });
      expect(stats.json.bytes_down).toBeGreaterThan(0);
      // Someone who cannot see the project gets 404, like every project route.
      expect((await server.call(`/api/projects/${id}/egress`, { key: other.key })).status).toBe(404);
    } finally {
      await server.close();
      await new Promise((resolve) => site.close(resolve));
      await llm.close();
    }
  }, 30_000);
});
