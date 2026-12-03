import { describe, expect, it } from 'vitest';
import { parseGpuCsv, parseMeminfo, parseOsRelease } from '../src/hardware.js';
import { caddySnippet, exposedSockets, nginxSnippet, parseSs, sshPasswordAuth, tunnelTable, ufwCommands } from '../src/network.js';
import { passwordStrength, setupHandOver, strengthMeter } from '../src/security.js';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFileAtomic } from '../src/util.js';

describe('writeFileAtomic', () => {
  it('creates the file with its own mode, replaces a link instead of following it, and leaves no temporary file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-atomic-'));
    const target = join(dir, 'secret');
    writeFileSync(target, 'old\n', { mode: 0o644 });
    writeFileAtomic(target, 'new\n', 0o600);
    expect(readFileSync(target, 'utf8')).toBe('new\n');
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
    // A link at the destination is replaced by the file; what it pointed at is left alone.
    const elsewhere = join(dir, 'elsewhere');
    writeFileSync(elsewhere, 'untouched\n');
    const linked = join(dir, 'linked');
    symlinkSync(elsewhere, linked);
    writeFileAtomic(linked, 'key\n', 0o600);
    expect(lstatSync(linked).isSymbolicLink()).toBe(false);
    expect(readFileSync(elsewhere, 'utf8')).toBe('untouched\n');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });
});

describe('hardware parsing', () => {
  it('reads nvidia-smi csv, including [N/A] fields', () => {
    const gpus = parseGpuCsv('1, Tesla V100-PCIE-32GB, 32768, 185.00, 44, 319\n0, Tesla V100-PCIE-32GB, 32768, 185.00, 43, 30720\n2, GeForce GTX 1080, 8192, [N/A], [N/A], [N/A]\n\n');
    expect(gpus.map((gpu) => gpu.index)).toEqual([0, 1, 2]);
    expect(gpus[0]).toEqual({ index: 0, name: 'Tesla V100-PCIE-32GB', vram_mb: 32768, power_limit_w: 185, temp_c: 43, used_mb: 30720 });
    expect(gpus[2]).toMatchObject({ vram_mb: 8192, power_limit_w: null, temp_c: null });
    expect(parseGpuCsv('NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.')).toEqual([]);
  });

  it('reads os-release and meminfo', () => {
    expect(parseOsRelease('ID=ubuntu\nVERSION_ID="26.04"\nPRETTY_NAME="Ubuntu 26.04.1 LTS"\n')).toEqual({ id: 'ubuntu', version: '26.04', pretty: 'Ubuntu 26.04.1 LTS', supported: true });
    expect(parseOsRelease('ID=linuxmint\nID_LIKE="ubuntu debian"\n').supported).toBe(true);
    expect(parseOsRelease('ID=fedora\nVERSION_ID=41\n').supported).toBe(false);
    expect(parseMeminfo('MemTotal:       263959552 kB\nMemAvailable:   200000000 kB\nSwapTotal:        524284 kB\n')).toEqual({ ram_mb: 257773, ram_available_mb: 195312, swap_mb: 511 });
  });
});

describe('network checks', () => {
  const ss = [
    'tcp   LISTEN 0      4096         0.0.0.0:8787       0.0.0.0:*    users:(("python3",pid=1,fd=3))',
    'tcp   LISTEN 0      128        127.0.0.1:9190       0.0.0.0:*',
    'tcp   LISTEN 0      128             [::]:22            [::]:*',
    'tcp   LISTEN 0      128          0.0.0.0:22         0.0.0.0:*',
    'udp   UNCONN 0      0                  *:24600            *:*',
    'tcp   LISTEN 0      511          0.0.0.0:7700       0.0.0.0:*    users:(("node",pid=9,fd=20))',
    'tcp   LISTEN 0      4096   127.0.0.53%lo:53         0.0.0.0:*',
    'tcp   LISTEN 0      5         192.168.1.20:9182       0.0.0.0:*',
  ].join('\n');

  it('lists what other programs expose, and not loopback or our own ports', () => {
    const open = exposedSockets(parseSs(ss), [7700]);
    expect(open.map((socket) => `${socket.proto}/${socket.port}`)).toEqual(['tcp/22', 'tcp/8787', 'tcp/9182', 'udp/24600']);
    expect(open.find((socket) => socket.port === 8787)?.process).toBe('python3');
  });

  it('reads the sshd password setting the way sshd does (first value wins, default yes)', () => {
    expect(sshPasswordAuth(null)).toBeNull();
    expect(sshPasswordAuth('#PasswordAuthentication yes\nPermitRootLogin no\n')).toBe(true);
    expect(sshPasswordAuth('PasswordAuthentication no\nPasswordAuthentication yes\n')).toBe(false);
    expect(sshPasswordAuth('  passwordauthentication YES\n')).toBe(true);
  });

  it('writes a ufw profile that opens only non-loopback listeners', () => {
    const listeners = [
      { name: 'main', host: '0.0.0.0', port: 7700, profile: 'full' as const },
      { name: 'public-api', host: '127.0.0.1', port: 7701, profile: 'public-api' as const },
    ];
    const commands = ufwCommands(listeners, { lanCidr: '10.0.0.0/24' });
    expect(commands[0]).toBe('ufw default deny incoming');
    expect(commands).toContain("ufw allow 22/tcp comment 'SSH'");
    expect(commands).toContain("ufw allow from 10.0.0.0/24 to any port 7700 proto tcp comment 'Moon-Pie main'");
    expect(commands.join('\n')).not.toContain('7701');
    expect(ufwCommands([listeners[1]!]).filter((command) => command.includes('Moon-Pie'))).toEqual([]);
  });

  it('prints the Cloudflare rows with the /v1 rule first, and proxy snippets that keep streaming working', () => {
    const rows = tunnelTable('ai.example.com', [
      { name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' },
      { name: 'public-api', host: '127.0.0.1', port: 7701, profile: 'public-api' },
      { name: 'studio-images', host: '127.0.0.1', port: 9181, profile: 'studio:images' },
    ]);
    expect(rows.map((row) => [row.hostname, row.path, row.service])).toEqual([
      ['ai.example.com', '^/v1(/.*)?$', 'http://127.0.0.1:7701'],
      ['ai.example.com', '', 'http://127.0.0.1:7700'],
      ['images.example.com', '', 'http://127.0.0.1:9181'],
    ]);
    expect(nginxSnippet('ai.example.com', 7701)).toMatch(/proxy_buffering off;[\s\S]*proxy_read_timeout 3600s/);
    expect(caddySnippet('ai.example.com', 7701)).toContain('flush_interval -1');
  });
});

describe('password strength', () => {
  it('scores', () => {
    expect(passwordStrength('short').score).toBe(0);
    expect(passwordStrength('password123').score).toBeLessThanOrEqual(1);
    expect(passwordStrength('aaaaaaaaaaaa').score).toBeLessThanOrEqual(1);
    expect(passwordStrength('owner-owner-1', 'owner').score).toBeLessThanOrEqual(2);
    expect(passwordStrength('correct horse battery staple').score).toBeGreaterThanOrEqual(3);
    expect(passwordStrength('T7#qLm2!vX9$wRz4pB').score).toBe(4);
    expect(strengthMeter(passwordStrength('correct horse battery staple'))).toMatch(/^\[#+\.*\] (good|strong)/);
  });
});

describe('browser hand-over', () => {
  const file = '/data/secrets/setup-token';

  it('shows the setup token to a person at the terminal and says it is needed on this machine too', () => {
    const lines = setupHandOver('http://127.0.0.1:7700', file, 'tok-123', true);
    expect(lines[0]).toBe('Web UI          http://127.0.0.1:7700/setup');
    expect(lines[1]).toContain('tok-123');
    expect(lines[1]).toContain('on this machine too');
  });

  it('names the token file instead of the token in unattended output', () => {
    const lines = setupHandOver('http://127.0.0.1:7700', file, 'tok-123', false);
    expect(lines.join('\n')).not.toContain('tok-123');
    expect(lines[1]).toContain(`cat ${file}`);
  });

  it('says nothing about a token when the owner already exists', () => {
    expect(setupHandOver('http://127.0.0.1:7700', file, null, true)).toEqual(['Web UI          http://127.0.0.1:7700']);
  });
});

describe('serverEnv (SEC-31)', () => {
  it('passes the paths and locale but none of the secrets the wizard keeps in its own environment', async () => {
    const { serverEnv } = await import('../src/apply.js');
    const env = serverEnv({ MOONPIE_HOME: '/data' }, {
      PATH: '/usr/bin', HOME: '/home/x', LANG: 'C.UTF-8', MOONPIE_RUNTIME: '/srv/ai', MOONPIE_HOME: '/elsewhere',
      MOONPIE_OWNER_PASSWORD: 'p', MOONPIE_SMTP_PASSWORD: 's', MOONPIE_TUNNEL_TOKEN: 't', HF_TOKEN: 'h', MOONPIE_API_KEY: 'k', SOMETHING_ELSE: 'x',
    });
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/x', LANG: 'C.UTF-8', MOONPIE_RUNTIME: '/srv/ai', MOONPIE_HOME: '/data' });
  });
});
