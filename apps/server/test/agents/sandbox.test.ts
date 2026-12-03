import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentsConfigSchema, type AgentsConfig } from '@moonpie/shared';
import { EgressProxy } from '../../src/agents/egress-proxy.js';
import { SandboxedEnvironment } from '../../src/agents/environment.js';
import { SafeFs } from '../../src/agents/safe-fs.js';
import { detectSandbox, refusedBindReason, type Sandbox } from '../../src/agents/sandbox.js';
import { agentPort } from './helpers.js';

/**
 * The security claims of the sandbox, each proven by running real commands through the real backend.
 * These are the tests behind the threat table in apps/server/README.md ("Agents: security").
 */

function hasBwrap(): boolean {
  try {
    execFileSync('bwrap', ['--unshare-user', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--', '/usr/bin/true'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const BWRAP = hasBwrap();
const SECRET = 'MASTER-KEY-0123456789-do-not-leak';

interface Fixture {
  home: string;
  project: string;
  other: string;
  config: AgentsConfig;
  proxy: EgressProxy;
  sandbox: Sandbox;
  env(options?: { network?: 'none' | 'egress' | 'host'; remainingBytes?: number; overQuota?: boolean; dir?: string }): SandboxedEnvironment;
}

async function fixture(overrides: Record<string, unknown> = {}, proxyOptions: { allowAddresses?: string[] } = {}): Promise<Fixture> {
  // Not under /tmp: inside the sandbox /tmp is a private tmpfs, and a data directory there would make the paths
  // above the project writable (privately), which is not what a real MOONPIE_HOME looks like.
  const home = mkdtempSync(join(existsSync('/var/tmp') ? '/var/tmp' : tmpdir(), 'moonpie-sbx-'));
  mkdirSync(join(home, 'secrets'), { mode: 0o700 });
  writeFileSync(join(home, 'secrets', 'master.key'), SECRET, { mode: 0o600 });
  mkdirSync(join(home, 'db'));
  writeFileSync(join(home, 'db', 'moonpie.sqlite'), 'SQLite format 3 (pretend)');
  const project = join(home, 'projects', 'prj_mine');
  const other = join(home, 'projects', 'prj_other');
  mkdirSync(join(project, '.moonpie', 'sessions'), { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'private.txt'), 'another key\'s project file');
  writeFileSync(join(project, 'hello.txt'), 'hello from the project\n');
  const config = AgentsConfigSchema.parse(overrides);
  const proxy = new EgressProxy({ dir: join(home, 'state', 'agents', 'egress'), allowAddresses: proxyOptions.allowAddresses, ...(proxyOptions.allowAddresses ? { allowPorts: 'any' as const } : {}) });
  await proxy.start();
  const sandbox = await detectSandbox({ config: () => config, home, stateDir: join(home, 'state', 'agents', 'sandbox'), egressDir: () => proxy.dir });
  let count = 0;
  return {
    home,
    project,
    other,
    config,
    proxy,
    sandbox,
    env: (options = {}) => {
      const dir = options.dir ?? project;
      return new SandboxedEnvironment({
        id: `test:${(count += 1)}`,
        projectDir: dir,
        sandbox,
        fs: new SafeFs(dir, { readOnly: ['.moonpie/sessions'], quarantineDir: join(home, 'projects-trash', '.rm') }),
        network: () => options.network ?? 'egress',
        limits: () => config.sandbox.limits,
        maxFileBytes: () => config.projects.max_file_bytes,
        quota: () => ({ remainingBytes: options.remainingBytes ?? 1024 * 1024 * 1024, remainingFiles: 1000, overQuota: options.overQuota ?? false }),
      });
    },
  };
}

async function teardown(f: Fixture | undefined): Promise<void> {
  if (!f) return;
  await f.proxy.stop();
  rmSync(f.home, { recursive: true, force: true });
}

describe.skipIf(!BWRAP)('bubblewrap sandbox: what a command can see and do', () => {
  let f: Fixture;
  let env: SandboxedEnvironment;
  let local: Server;
  let localPort = 0;

  beforeAll(async () => {
    f = await fixture();
    env = f.env();
    // Stands in for the admin API, a model worker or llama-server: a service on the host's loopback.
    localPort = await agentPort();
    local = createServer((_req, res) => res.end('HOST-LOOPBACK-SERVICE'));
    await new Promise<void>((resolve) => local.listen(localPort, '127.0.0.1', resolve));
  });
  afterAll(async () => {
    await env.dispose();
    await new Promise((resolve) => local.close(resolve));
    await teardown(f);
  });

  it('uses the secure backend on this machine', () => {
    expect(f.sandbox.info.backend).toBe('bubblewrap');
    expect(f.sandbox.info.secure).toBe(true);
    expect(f.sandbox.info.network_modes).toContain('none');
  });

  it('runs commands in the project directory and persists what they write there', async () => {
    const result = await env.exec('pwd; cat hello.txt; echo made-in-sandbox > out.txt; id -un');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(f.project);
    expect(result.stdout).toContain('hello from the project');
    expect(result.stdout).toContain('agent');
    expect(readFileSync(join(f.project, 'out.txt'), 'utf8')).toBe('made-in-sandbox\n');
  });

  it('cannot read the master key, the database or anything else under MOONPIE_HOME', async () => {
    const result = await env.exec(`cat ${f.home}/secrets/master.key; echo "exit=$?"; cat ${f.home}/db/moonpie.sqlite; echo "exit=$?"; ls -A ${f.home}; ls -A ${f.home}/projects`);
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain('SQLite format');
    expect(result.stdout.match(/exit=1/g)).toHaveLength(2);
    expect(result.stderr).toContain('No such file or directory');
    // The only thing that exists of the data directory is the path down to this project.
    expect(result.stdout).toMatch(/exit=1\nprojects\nprj_mine\n$/);
  });

  it('cannot see another key\'s project', async () => {
    const result = await env.exec(`cat ${f.other}/private.txt; echo "exit=$?"; cat ../prj_other/private.txt; echo "exit=$?"; find / -name private.txt 2>/dev/null | head -3`);
    expect(result.stdout).not.toContain('another key');
    expect(result.stdout.match(/exit=1/g)).toHaveLength(2);
    expect(result.stdout).not.toContain('private.txt');
    // `find /` walks every disk the sandbox can read; on a host with big model drives that takes a while.
  }, 180_000);

  it('cannot see the home directory or the environment of the server user', async () => {
    process.env.MOONPIE_TEST_SERVER_SECRET = 'env-secret-value';
    try {
      const result = await env.exec(`env; ls -A /home; ls /root 2>&1; cat /etc/passwd; cat /etc/shadow 2>&1 | head -1`);
      expect(result.stdout).not.toContain('env-secret-value');
      expect(result.stdout).not.toContain('MOONPIE_TEST_SERVER_SECRET');
      expect(result.stdout).toContain('HOME=/home/agent');
      // /home holds only the sandbox user's empty, private home; the passwd file is synthetic.
      expect(result.stdout).toMatch(/\nagent\n/);
      expect(result.stdout).not.toContain(process.env.USER ?? 'never-matches-this');
      expect(result.stdout).toContain('agent:x:1000:1000');
    } finally {
      delete process.env.MOONPIE_TEST_SERVER_SECRET;
    }
  });

  it('cannot write outside the project', async () => {
    const result = await env.exec(`for p in /usr/evil /etc/evil /bin/evil ${f.home}/evil ${f.home}/secrets/evil /evil; do touch $p 2>/dev/null && echo "WROTE $p"; done; echo done`);
    expect(result.stdout.trim()).toBe('done');
    expect(existsSync(join(f.home, 'evil'))).toBe(false);
    expect(existsSync('/usr/evil')).toBe(false);
    // /tmp is writable but private: nothing appears in the host's /tmp.
    const marker = `moonpie-sbx-marker-${process.pid}`;
    await env.exec(`echo x > /tmp/${marker}; ls /tmp`);
    expect(existsSync(join(tmpdir(), marker))).toBe(false);
  });

  it('gets a fresh private /tmp and home for every command', async () => {
    await env.exec('echo leftover > /tmp/a; echo leftover > ~/b');
    const result = await env.exec('ls -A /tmp ~ | wc -l');
    // Two directory headers and a blank line: both are empty.
    expect(result.stdout.trim()).toBe('3');
  });

  it('cannot change or replace the server-managed .moonpie directory', async () => {
    const result = await env.exec('touch .moonpie/sessions/x 2>&1; mv .moonpie stolen 2>&1; rm -rf .moonpie 2>&1; ln -s /etc .moonpie 2>&1; echo end');
    expect(result.stdout).toContain('Read-only file system');
    expect(statSync(join(f.project, '.moonpie', 'sessions')).isDirectory()).toBe(true);
    expect(existsSync(join(f.project, 'stolen'))).toBe(false);
  });

  it('cannot add or change git hooks: .git/hooks is read-only, the rest of .git is not', async () => {
    mkdirSync(join(f.project, '.git'), { recursive: true });
    const result = await env.exec('echo evil > .git/hooks/pre-commit 2>&1; echo "hook=$?"; echo ok > .git/HEAD-test; echo "head=$?"');
    expect(result.stdout).toContain('hook=1');
    expect(result.stdout).toContain('head=0');
    expect(existsSync(join(f.project, '.git', 'hooks', 'pre-commit'))).toBe(false);
    rmSync(join(f.project, '.git'), { recursive: true, force: true });
  });

  it('has no GPU: no /dev/nvidia*, and nvidia-smi does not work', async () => {
    const result = await env.exec('ls /dev; ls /dev/nvidia* 2>&1; echo "ls=$?"; nvidia-smi >/dev/null 2>&1; echo "smi=$?"; ls /dev/dri 2>&1 | head -1');
    expect(result.stdout).toContain('null');
    expect(result.stdout).not.toMatch(/^nvidia/m);
    expect(result.stdout).toMatch(/ls=[12]/);
    expect(result.stdout).not.toContain('smi=0');
  });

  it('lives in its own pid namespace: it sees and can signal only its own processes', async () => {
    const result = await env.exec('ps -e -o pid=,comm= | wc -l; kill -0 1 && echo "pid1=$(cat /proc/1/comm)"; ls /proc | grep -c "^[0-9]"');
    const [count] = result.stdout.trim().split('\n');
    expect(Number(count)).toBeLessThan(12);
    // pid 1 is the sandbox launcher, not the host's init.
    expect(result.stdout).toContain('pid1=bwrap');
  });

  it('network "egress": host loopback services are unreachable, directly and through the proxy', async () => {
    const direct = await env.exec(`curl -s -m 4 --noproxy '*' http://127.0.0.1:${localPort}/; echo "curl=$?"`);
    expect(direct.stdout).not.toContain('HOST-LOOPBACK-SERVICE');
    expect(direct.stdout).toContain('curl=7'); // connection refused: the sandbox has its own, empty loopback
    const proxied = await env.exec(`curl -s -m 6 -o /tmp/body -w '%{http_code}' http://127.0.0.1:${localPort}/; echo; cat /tmp/body`);
    expect(proxied.stdout).not.toContain('HOST-LOOPBACK-SERVICE');
    expect(proxied.stdout).toContain('403');
    expect(proxied.stdout).toContain('egress proxy refused');
    const tls = await env.exec(`curl -s -m 6 https://127.0.0.1:${localPort}/ ; echo "curl=$?"; curl -s -m 6 http://localhost:${localPort}/ | head -2; curl -s -m 6 http://169.254.169.254/latest/meta-data/ | head -2; curl -s -m 6 http://10.0.0.1/ | head -2`);
    expect(tls.stdout).not.toContain('HOST-LOOPBACK-SERVICE');
    expect(tls.stdout).toMatch(/curl=(56|7|35)/);
    expect(f.proxy.refused).toBeGreaterThanOrEqual(4);
  });

  it('network "none": no interface but an empty loopback, and no proxy', async () => {
    const offline = f.env({ network: 'none' });
    try {
      const result = await offline.exec(`env | grep -i proxy; curl -s -m 3 http://127.0.0.1:${localPort}/; echo "curl=$?"; curl -s -m 3 http://127.0.0.1:3128/; echo "proxy=$?"; ls /run/moonpie 2>&1 | head -1; cat /proc/net/dev | grep -vc "lo:"`);
      expect(result.stdout).not.toContain('HOST-LOOPBACK-SERVICE');
      expect(result.stdout).not.toMatch(/proxy=.*127/i);
      expect(result.stdout).toContain('curl=7');
      expect(result.stdout).toContain('proxy=7');
      expect(result.stdout + result.stderr).toContain('No such file');
    } finally {
      await offline.dispose();
    }
  });

  it('network "host" is refused unless the owner turned it on', async () => {
    expect(f.sandbox.network('host')).not.toBe('host');
    const hostEnv = f.env({ network: 'host' });
    try {
      const result = await hostEnv.exec(`curl -s -m 3 --noproxy '*' http://127.0.0.1:${localPort}/; echo "curl=$?"`);
      expect(result.stdout).not.toContain('HOST-LOOPBACK-SERVICE');
    } finally {
      await hostEnv.dispose();
    }
  });

  it('background processes run in the same sandbox', async () => {
    const handle = await env.spawnBackground(`cat ${f.home}/secrets/master.key; echo "bg-exit=$?"; id -un; sleep 30`);
    await new Promise((resolve) => setTimeout(resolve, 800));
    const output = await env.readBackground(handle.id);
    expect(output.output).not.toContain(SECRET);
    expect(output.output).toContain('bg-exit=1');
    expect(output.output).toContain('agent');
    expect(output.status).toBe('running');
    expect(output.command).toContain('sleep 30');
    expect(await env.killBackground(handle.id)).toBe(true);
  });

  it('can run the Node.js the server runs on (mounted read-only at a neutral path)', async () => {
    writeFileSync(join(f.project, 'hi.mjs'), 'console.log(`node ${process.version.split(".")[0]} says ${6 * 7}`);\n');
    const result = await env.exec('node hi.mjs; command -v node');
    expect(result.stdout).toContain('says 42');
    expect(result.stdout).not.toContain(process.env.HOME ?? '/home/never');
  });

  it('refuses a working directory outside the project', async () => {
    const result = await env.exec('pwd', { cwd: '/etc' });
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain('inside the project');
  });

  it('file tools cannot be redirected by a symlink a command swaps in (the check-then-open race)', async () => {
    // A command inside the sandbox flips `d` between a real directory and a link to the host's secrets directory
    // (a path that does not even exist inside the sandbox, but does for the server process doing file operations).
    mkdirSync(join(f.project, 'real'));
    writeFileSync(join(f.project, 'real', 'master.key'), 'decoy');
    const flipper = await env.spawnBackground(`while true; do ln -sfn ${f.home}/secrets d; ln -sfn real d; done`);
    let leaked = 0;
    let refused = 0;
    let read = 0;
    const until = Date.now() + 4000;
    while (Date.now() < until) {
      try {
        const data = Buffer.from(await env.readFile('d/master.key')).toString('utf8');
        read += 1;
        if (data.includes(SECRET)) leaked += 1;
      } catch {
        refused += 1;
      }
    }
    await env.killBackground(flipper.id);
    expect(leaked).toBe(0);
    expect(read + refused).toBeGreaterThan(200);
    // Both outcomes were exercised: the race window was really hit.
    expect(refused).toBeGreaterThan(0);
    expect(read).toBeGreaterThan(0);
  }, 20_000);

  it('file tools refuse a link that leaves the project, even one made on the host', async () => {
    symlinkSync(join(f.home, 'secrets'), join(f.project, 'escape'));
    symlinkSync('/etc/passwd', join(f.project, 'passwd-link'));
    await expect(env.readFile('escape/master.key')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    await expect(env.readFile('passwd-link')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    await expect(env.writeFile('escape/planted', 'x')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    await expect(env.readFile('../prj_other/private.txt')).rejects.toMatchObject({ code: 'EOUTSIDE' });
    await expect(env.readFile(join(f.home, 'secrets', 'master.key'))).rejects.toMatchObject({ code: 'EOUTSIDE' });
    expect(existsSync(join(f.home, 'secrets', 'planted'))).toBe(false);
    // Removing the link removes the link, not what it points to.
    await env.remove('escape', { recursive: true });
    expect(readFileSync(join(f.home, 'secrets', 'master.key'), 'utf8')).toBe(SECRET);
    const grep = await env.grep({ pattern: 'MASTER|root:' });
    expect(grep.matches).toHaveLength(0);
  });
});

describe.skipIf(!BWRAP)('bubblewrap sandbox: resource limits', () => {
  let f: Fixture;
  beforeAll(async () => {
    f = await fixture({ sandbox: { limits: { exec_timeout_s: 6, max_processes: 48, cpu_seconds: 20, memory_mb: 256, tmp_mb: 16 } } });
  });
  afterAll(() => teardown(f));

  const processes = (): number => Number(execFileSync('bash', ['-c', 'ps -u "$(id -u)" --no-headers | wc -l']).toString().trim());

  it('contains a fork bomb: the process limit holds, the wall clock ends it, and nothing is left behind', async () => {
    const env = f.env({ network: 'none' });
    const before = processes();
    const started = Date.now();
    const result = await env.exec(':(){ :|:& };:; sleep 60', { timeoutMs: 4000 });
    const elapsed = Date.now() - started;
    expect(result.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(12_000);
    expect(result.stderr).toMatch(/Resource temporarily unavailable|fork/i);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    // Every process of the bomb died with its pid namespace.
    expect(processes()).toBeLessThan(before + 20);
    const after = await env.exec('echo still-works');
    expect(after.stdout.trim()).toBe('still-works');
    await env.dispose();
  }, 40_000);

  it('enforces the wall-clock limit of the server even when the tool asks for longer', async () => {
    const env = f.env({ network: 'none' });
    const started = Date.now();
    const result = await env.exec('sleep 120', { timeoutMs: 600_000 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
    await env.dispose();
  }, 20_000);

  it('caps the size of a file by the remaining quota', async () => {
    const env = f.env({ network: 'none', remainingBytes: 2 * 1024 * 1024 });
    const result = await env.exec('dd if=/dev/zero of=big.bin bs=1M count=50 2>&1 | tail -1; ls -l big.bin | cut -d" " -f5');
    expect(Number(result.stdout.trim().split('\n').pop())).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(statSync(join(f.project, 'big.bin')).size).toBeLessThanOrEqual(2 * 1024 * 1024);
    await env.dispose();
  });

  it('caps the private /tmp', async () => {
    const env = f.env({ network: 'none' });
    const result = await env.exec('dd if=/dev/zero of=/tmp/fill bs=1M count=64 2>&1 | grep -c "No space left"');
    expect(result.stdout.trim()).toBe('1');
    await env.dispose();
  });

  it('refuses commands and writes while the project is over its quota', async () => {
    const env = f.env({ overQuota: true });
    const result = await env.exec('echo hi');
    expect(result.exitCode).toBe(126);
    expect(result.stderr).toContain('over its disk quota');
    await expect(env.writeFile('x.txt', 'x')).rejects.toMatchObject({ code: 'EDQUOT' });
    await env.dispose();
  });

  it('enforces the memory limit when cgroup quotas are available', async (context) => {
    if (!f.sandbox.info.cgroup_limits) return context.skip();
    const env = f.env({ network: 'none' });
    const result = await env.exec('python3 -c "x = bytearray(900 * 1024 * 1024); print(\'ALLOCATED\')"; echo "exit=$?"');
    expect(result.stdout).not.toContain('ALLOCATED');
    await env.dispose();
  }, 20_000);

  it('limits the number of background processes', async () => {
    const config = AgentsConfigSchema.parse({ sandbox: { limits: { background_max: 2 } } });
    const env = new SandboxedEnvironment({
      id: 'bg', projectDir: f.project, sandbox: f.sandbox, fs: new SafeFs(f.project), network: () => 'none', limits: () => config.sandbox.limits,
      maxFileBytes: () => 1024, quota: () => ({ remainingBytes: 1e9, remainingFiles: 100, overQuota: false }),
    });
    await env.spawnBackground('sleep 20');
    await env.spawnBackground('sleep 20');
    await expect(env.spawnBackground('sleep 20')).rejects.toMatchObject({ code: 'ELIMIT' });
    await env.dispose();
  });
});

describe.skipIf(!BWRAP)('egress proxy', () => {
  it('lets a sandboxed command reach an allowed address through the proxy, and only through it', async () => {
    const f = await fixture({}, { allowAddresses: ['127.0.0.1'] });
    const port = await agentPort();
    const server = createServer((req, res) => res.end(`PUBLIC-SITE ${req.url}`));
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    const env = f.env({ network: 'egress' });
    try {
      const result = await env.exec(`curl -s -m 6 http://127.0.0.1:${port}/page; echo; curl -s -m 4 --noproxy '*' http://127.0.0.1:${port}/direct; echo "direct=$?"`);
      expect(result.stdout).toContain('PUBLIC-SITE /page');
      expect(result.stdout).toContain('direct=7');
    } finally {
      await env.dispose();
      await new Promise((resolve) => server.close(resolve));
      await teardown(f);
    }
  });
});

describe('without a sandbox', () => {
  it('refuses to run commands, with a message that says what to do', async () => {
    const f = await fixture({ sandbox: { bwrap_path: '/nonexistent/bwrap' } });
    try {
      expect(f.sandbox.info).toMatchObject({ backend: 'unavailable', secure: false, exec_available: false });
      expect(f.sandbox.info.detail).toContain('bubblewrap');
      expect(f.sandbox.info.detail).toContain('agents.allow_unsandboxed');
      const env = f.env();
      const result = await env.exec('echo should-not-run > ran.txt');
      expect(result.exitCode).toBe(126);
      expect(result.stderr).toContain('Server-side command execution is off');
      expect(existsSync(join(f.project, 'ran.txt'))).toBe(false);
      await expect(env.spawnBackground('sleep 1')).rejects.toMatchObject({ code: 'ESANDBOX' });
      // File tools still work: they never run anything.
      await env.writeFile('note.txt', 'ok');
      expect(Buffer.from(await env.readFile('note.txt')).toString()).toBe('ok');
      await env.dispose();
    } finally {
      await teardown(f);
    }
  });

  it('runs unconfined only when the owner allows it, and says it is insecure', async () => {
    const f = await fixture({ allow_unsandboxed: true, sandbox: { backend: 'restricted' } });
    try {
      expect(f.sandbox.info).toMatchObject({ backend: 'restricted', secure: false, exec_available: true });
      expect(f.sandbox.info.detail).toContain('INSECURE');
      const env = f.env();
      const result = await env.exec('pwd; echo "$MOONPIE_TEST_NOT_SET-"; env | grep -c MOONPIE_HOME');
      expect(result.stdout).toContain(f.project);
      expect(result.stdout.trim().endsWith('0')).toBe(true);
      await env.dispose();
    } finally {
      await teardown(f);
    }
  });

  it('never falls back to unconfined execution when bubblewrap was asked for', async () => {
    const f = await fixture({ allow_unsandboxed: true, sandbox: { backend: 'bubblewrap', bwrap_path: '/nonexistent/bwrap' } });
    try {
      expect(f.sandbox.info.backend).toBe('unavailable');
    } finally {
      await teardown(f);
    }
  });
});

describe('extra read-only folders', () => {
  const home = '/home/moon';
  const data = '/home/moon/moonpie-data';
  it('refuses credentials, system state, the data directory and hidden home folders; allows toolchains', () => {
    for (const refused of ['/', '/home', '/home/moon', data, `${data}/models`, '/home/moon/.ssh', '/home/moon/.ssh/keys', '/home/moon/.config/gcloud', '/home/moon/.cargo', '/home/moon/.aws',
      '/opt/tools/.ssh', '/srv/secrets', '/etc', '/etc/ssl', '/root/go', '/var/lib/docker', '/proc/1', '/home/other/bin', '/home/moon/.local/share/keyrings']) {
      expect(refusedBindReason(refused, data, home), refused).not.toBeNull();
    }
    for (const allowed of ['/opt/go', '/opt/rust/toolchain', '/usr/local/cuda', '/nix/store', '/home/moon/sdk', '/home/moon/.cargo/bin', '/home/moon/.rustup/toolchains/stable', '/home/moon/.nvm/versions/node/v22.1.0', '/home/moon/.local/bin']) {
      expect(refusedBindReason(allowed, data, home), allowed).toBeNull();
    }
    expect(refusedBindReason('/home/moon/.ssh', data, home)).toMatch(/\.ssh holds credentials/);
  });
});
