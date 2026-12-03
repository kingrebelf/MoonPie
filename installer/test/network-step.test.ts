import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { caddyConfig, cloudflaredConfig, diagnoseNetwork, ingressRoutes, isCloudflareAddress, nginxConfig, type NetworkProbes } from '@moonpie/shared';
import { AnswersSchema, layoutOf } from '../src/answers.js';
import { localUrls, parseTunnelCreate, parseTunnelList, patchConfig, reportText, setupManagedTunnel, tunnelNameFor, writeProxyFiles } from '../src/steps/network.js';
import { repo, resolveFor, tempDir } from './helpers.js';

const HEALTH = { status: 200, body: '{"status":"ok","service":"moonpie"}' };
const listeners = [
  { name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' },
  { name: 'public-api', host: '127.0.0.1', port: 7701, profile: 'public-api' },
];

function probes(over: Partial<NetworkProbes> = {}): NetworkProbes {
  return {
    resolve: async () => ({ addresses: ['104.21.3.4'], error: null }),
    publicIp: async () => '198.51.100.7',
    http: async () => HEALTH,
    cloudflared: async () => ({ installed: true, running: true, connections: 4 }),
    tailscale: async () => ({ installed: true, running: true, dns_name: 'box.tail1234.ts.net', serving: true, funnel: false }),
    ...over,
  };
}

const ids = (report: Awaited<ReturnType<typeof diagnoseNetwork>>) => Object.fromEntries(report.checks.map((check) => [`${check.id}${check.target ? `@${check.target}` : ''}`, check.status]));

describe('network diagnosis (fake DNS, HTTP, cloudflared, Tailscale)', () => {
  it('local mode: works here, warns that the LAN cannot connect, and names the fix', async () => {
    const report = await diagnoseNetwork({ mode: 'local', listeners, public_urls: [], lan_addresses: ['192.168.1.20'] }, probes());
    expect(report.ok).toBe(true);
    expect(report.local_urls).toEqual(['http://127.0.0.1:7700']);
    expect(report.checks.find((check) => check.id === 'lan')).toMatchObject({ status: 'warn' });
    expect(report.summary).toMatch(/warning/);
  });

  it('a healthy Cloudflare tunnel passes every check', async () => {
    const report = await diagnoseNetwork({ mode: 'cloudflare', listeners: [{ ...listeners[0]!, host: '0.0.0.0' }], public_urls: ['https://ai.example.com'], lan_addresses: ['192.168.1.20'] }, probes());
    expect(report.ok).toBe(true);
    expect(report.local_urls).toEqual(['http://127.0.0.1:7700', 'http://192.168.1.20:7700']);
    expect(report.summary).toMatch(/reachable at https:\/\/ai\.example\.com/);
    expect(reportText(report)).not.toMatch(/FAIL|WARN/);
  });

  it('tells each Cloudflare failure apart: no cloudflared, no DNS record, not proxied, tunnel down (1033)', async () => {
    const noBinary = await diagnoseNetwork({ mode: 'cloudflare', listeners, public_urls: ['https://ai.example.com'], lan_addresses: [] }, probes({ cloudflared: async () => ({ installed: false, running: false, connections: null }) }));
    expect(noBinary.checks.find((check) => check.id === 'cloudflared')?.fix).toMatch(/pkg\.cloudflare\.com/);
    const noDns = await diagnoseNetwork({ mode: 'cloudflare', listeners, public_urls: ['https://ai.example.com'], lan_addresses: [] }, probes({ resolve: async () => ({ addresses: [], error: 'ENOTFOUND' }) }));
    expect(noDns.checks.find((check) => check.id === 'dns')).toMatchObject({ status: 'fail' });
    expect(noDns.checks.find((check) => check.id === 'dns')?.fix).toMatch(/tunnel route dns/);
    const notCf = await diagnoseNetwork({ mode: 'cloudflare-token', listeners, public_urls: ['https://ai.example.com'], lan_addresses: [] }, probes({ resolve: async () => ({ addresses: ['203.0.113.5'], error: null }) }));
    expect(notCf.checks.find((check) => check.id === 'dns')?.detail).toMatch(/not Cloudflare/);
    const down = await diagnoseNetwork({ mode: 'cloudflare', listeners, public_urls: ['https://ai.example.com'], lan_addresses: [] }, probes({ http: async (url) => (url.includes('127.0.0.1') ? HEALTH : { status: 530, body: 'error code: 1033' }) }));
    expect(down.checks.find((check) => check.id === 'https')?.detail).toMatch(/1033/);
    expect(down.ok).toBe(false);
    const idle = await diagnoseNetwork({ mode: 'cloudflare', listeners, public_urls: ['https://ai.example.com'], lan_addresses: [] }, probes({ cloudflared: async () => ({ installed: true, running: true, connections: 0 }) }));
    expect(idle.checks.find((check) => check.id === 'cloudflared')?.fix).toMatch(/7844/);
  });

  it('reverse proxy: wrong A record, expired certificate, closed port, wrong service', async () => {
    const base = { mode: 'reverse-proxy' as const, listeners, public_urls: ['https://ai.example.com/'], lan_addresses: [] };
    const wrongIp = await diagnoseNetwork(base, probes({ resolve: async () => ({ addresses: ['203.0.113.5'], error: null }) }));
    expect(wrongIp.checks.find((check) => check.id === 'dns')?.fix).toMatch(/198\.51\.100\.7/);
    const remote = (answer: Awaited<ReturnType<NetworkProbes['http']>>) => probes({ resolve: async () => ({ addresses: ['198.51.100.7'], error: null }), http: async (url) => (url.includes('127.0.0.1') ? HEALTH : answer) });
    const expired = await diagnoseNetwork(base, remote({ error: 'certificate has expired', code: 'CERT_HAS_EXPIRED' }));
    expect(expired.checks.find((check) => check.id === 'https')?.fix).toMatch(/expired/);
    const closed = await diagnoseNetwork(base, remote({ error: 'timeout', code: 'ETIMEDOUT' }));
    expect(closed.checks.find((check) => check.id === 'https')?.fix).toMatch(/forward ports 80\/443/);
    const other = await diagnoseNetwork(base, remote({ status: 200, body: '<html>nginx welcome</html>' }));
    expect(other.checks.find((check) => check.id === 'https')?.detail).toMatch(/not as Moon-Pie/);
    expect(ids(other)['https@https://ai.example.com/health']).toBe('fail');
    const nat = await diagnoseNetwork(base, probes({ resolve: async () => ({ addresses: ['192.168.1.20'], error: null }), publicIp: async () => null }));
    expect(nat.checks.find((check) => check.id === 'dns')?.detail).toMatch(/private address/);
  });

  it('Tailscale: not logged in, nothing served', async () => {
    const out = await diagnoseNetwork({ mode: 'tailscale', listeners, public_urls: [], lan_addresses: [] }, probes({ tailscale: async () => ({ installed: true, running: false, dns_name: null, serving: false, funnel: false }) }));
    expect(out.checks.find((check) => check.id === 'tailscale')?.fix).toMatch(/tailscale up/);
    const idle = await diagnoseNetwork({ mode: 'tailscale', listeners, public_urls: ['https://box.tail1234.ts.net'], lan_addresses: [] }, probes({ tailscale: async () => ({ installed: true, running: true, dns_name: 'box.tail1234.ts.net', serving: false, funnel: false }) }));
    expect(idle.checks.find((check) => check.id === 'tailscale')?.fix).toMatch(/tailscale serve --bg 7700/);
  });

  it('the server itself down is the first thing it says', async () => {
    const report = await diagnoseNetwork({ mode: 'local', listeners, public_urls: [], lan_addresses: [] }, probes({ http: async () => ({ error: 'refused', code: 'ECONNREFUSED' }) }));
    expect(report.summary).toMatch(/^1 problem/);
    expect(report.summary).toMatch(/systemctl --user start moonpie-server/);
  });

  it('knows Cloudflare\'s address ranges', () => {
    expect(isCloudflareAddress('104.21.3.4')).toBe(true);
    expect(isCloudflareAddress('172.67.1.1')).toBe(true);
    expect(isCloudflareAddress('2606:4700:3030::1')).toBe(true);
    expect(isCloudflareAddress('203.0.113.5')).toBe(false);
  });
});

describe('generated configs', () => {
  it('cloudflared: main host to the full listener, optional /v1 rule above it, studios, a 404 catch-all', () => {
    const rows = ingressRoutes('ai.example.com', [...listeners, { name: 'studio-images', host: '127.0.0.1', port: 9181, profile: 'studio:images' }], { studios: { images: 'images.example.com' } });
    expect(rows.map((row) => [row.hostname, row.path, row.service])).toEqual([
      ['ai.example.com', '^/v1(/.*)?$', 'http://127.0.0.1:7701'],
      ['ai.example.com', '', 'http://127.0.0.1:7700'],
      ['images.example.com', '', 'http://127.0.0.1:9181'],
    ]);
    expect(ingressRoutes('ai.example.com', listeners, { apiOnlyV1: false }).map((row) => row.service)).toEqual(['http://127.0.0.1:7700']);
    const yaml = cloudflaredConfig({ tunnel: '6ff42ae2-765d-4adf-8112-31c55c1551ef', credentialsFile: '/srv/moonpie/cloudflared/6ff42ae2-765d-4adf-8112-31c55c1551ef.json', routes: rows });
    expect(yaml).toBe(`# Written by moonpie-setup network. Moon-Pie runs: cloudflared tunnel --config <this file> run
tunnel: 6ff42ae2-765d-4adf-8112-31c55c1551ef
credentials-file: /srv/moonpie/cloudflared/6ff42ae2-765d-4adf-8112-31c55c1551ef.json
ingress:
  - hostname: ai.example.com
    path: "^/v1(/.*)?$"
    service: http://127.0.0.1:7701
  - hostname: ai.example.com
    service: http://127.0.0.1:7700
  - hostname: images.example.com
    service: http://127.0.0.1:9181
  - service: http_status:404
`);
  });

  it('Caddy and nginx: TLS from Let\'s Encrypt, streaming, WebSockets, body size', () => {
    const caddy = caddyConfig([{ hostname: 'ai.example.com', port: 7700 }], 'admin@example.com');
    expect(caddy).toMatch(/^\{\n {4}email admin@example\.com\n\}/);
    expect(caddy).toContain('ai.example.com {');
    expect(caddy).toContain('reverse_proxy 127.0.0.1:7700');
    expect(caddy).toContain('flush_interval -1');
    const nginx = nginxConfig('ai.example.com', 7700);
    expect(nginx).toContain('ssl_certificate     /etc/letsencrypt/live/ai.example.com/fullchain.pem');
    expect(nginx).toContain('return 301 https://$host$request_uri');
    expect(nginx).toContain('proxy_buffering off');
    expect(nginx).toContain('proxy_set_header Upgrade $http_upgrade');
    expect(nginx).toContain('client_max_body_size 64m');
    expect(nginx).toContain('/.well-known/acme-challenge/');
  });

  it('writes the proxy files into the install folder', () => {
    const home = tempDir('proxy');
    const layout = layoutOf(AnswersSchema.parse({ home, repo }), repo);
    const files = writeProxyFiles(layout, 'ai.example.com', 7700);
    expect(readFileSync(files.caddy, 'utf8')).toContain('ai.example.com {');
    expect(files.nginx.endsWith('nginx-ai.example.com.conf')).toBe(true);
  });
});

describe('the automated Cloudflare tunnel (cloudflared faked)', () => {
  it('logs in once, creates the tunnel, writes config.yml with its own credentials, routes DNS per host', async () => {
    const home = tempDir('tunnel');
    const origin = tempDir('cloudflared-origin');
    const layout = layoutOf(AnswersSchema.parse({ home, repo }), repo);
    const id = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
    const calls: string[] = [];
    const runner = async (_cmd: string, args: string[]) => {
      calls.push(args.join(' '));
      if (args[1] === 'list') return { ok: true, code: 0, stdout: '[]', stderr: '' };
      if (args[1] === 'create') {
        writeFileSync(join(origin, `${id}.json`), '{"AccountTag":"x","TunnelSecret":"s","TunnelID":"' + id + '"}');
        return { ok: true, code: 0, stdout: '', stderr: `Tunnel credentials written to ${join(origin, `${id}.json`)}. cloudflared chose this file\nCreated tunnel moonpie-ai-example-com with id ${id}` };
      }
      if (args.includes('studio.example.com')) return { ok: false, code: 1, stdout: '', stderr: 'Failed to add route: code: 1003, reason: An A, AAAA, or CNAME record with that host already exists.' };
      return { ok: true, code: 0, stdout: `Added CNAME ${args.at(-1)}`, stderr: '' };
    };
    let logins = 0;
    const login = async () => {
      logins += 1;
      mkdirSync(origin, { recursive: true });
      writeFileSync(join(origin, 'cert.pem'), 'cert');
      return 0;
    };
    const routes = ingressRoutes('ai.example.com', listeners, { apiOnlyV1: false });
    const result = await setupManagedTunnel({ layout, cloudflared: '/usr/bin/cloudflared', hostnames: ['ai.example.com', 'studio.example.com'], routes, tunnelName: tunnelNameFor('ai.example.com'), say: () => undefined, runner, login, originDir: origin });
    expect(logins).toBe(1);
    expect(result.id).toBe(id);
    expect(calls).toEqual(['tunnel list --output json --name moonpie-ai-example-com', 'tunnel create moonpie-ai-example-com', `tunnel route dns ${id} ai.example.com`, `tunnel route dns ${id} studio.example.com`]);
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(/already has a record/);
    const yaml = readFileSync(result.configFile, 'utf8');
    expect(yaml).toContain(`credentials-file: ${join(home, 'cloudflared', `${id}.json`)}`);
    expect(readdirSync(join(home, 'cloudflared')).sort()).toEqual([`${id}.json`, 'config.yml']);
    // A second run reuses the tunnel and does not log in again.
    const again: string[] = [];
    const reuse = await setupManagedTunnel({ layout, cloudflared: 'cloudflared', hostnames: ['ai.example.com'], routes, tunnelName: 'moonpie-ai-example-com', say: () => undefined, originDir: origin, login, runner: async (_c, args) => (again.push(args.join(' ')), args[1] === 'list' ? { ok: true, code: 0, stdout: JSON.stringify([{ id, name: 'moonpie-ai-example-com', deleted_at: '0001-01-01T00:00:00Z' }]), stderr: '' } : { ok: true, code: 0, stdout: '', stderr: '' }) });
    expect(reuse.id).toBe(id);
    expect(logins).toBe(1);
    expect(again.some((call) => call.includes('create'))).toBe(false);
  });

  it('parses cloudflared output', () => {
    expect(parseTunnelCreate('Created tunnel x with id 6ff42ae2-765d-4adf-8112-31c55c1551ef')).toEqual({ id: '6ff42ae2-765d-4adf-8112-31c55c1551ef', credentials: null });
    expect(parseTunnelList('not json', 'x')).toBeNull();
    expect(tunnelNameFor('AI.Example.com')).toBe('moonpie-ai-example-com');
  });
});

describe('config writing', () => {
  it('patchConfig merges objects, replaces arrays and keeps the old file', () => {
    const home = tempDir('patch');
    const layout = layoutOf(AnswersSchema.parse({ home, repo }), repo);
    mkdirSync(home, { recursive: true });
    writeFileSync(layout.config, JSON.stringify({ listeners: [{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }], settings: { tunnel: { enabled: false, metrics_port: 20300 } } }));
    patchConfig(layout, { settings: { tunnel: { enabled: true, config_file: '/x/config.yml' }, network: { mode: 'cloudflare', public_urls: ['https://ai.example.com'] } } });
    const config = JSON.parse(readFileSync(layout.config, 'utf8'));
    expect(config.settings.tunnel).toEqual({ enabled: true, metrics_port: 20300, config_file: '/x/config.yml' });
    expect(config.settings.network.public_urls).toEqual(['https://ai.example.com']);
    expect(readdirSync(home).some((name) => name.startsWith('config.json.before-network-'))).toBe(true);
  });

  it('the install writes the network mode, the public URLs and the locally managed tunnel', () => {
    const home = tempDir('netconfig');
    const managed = resolveFor('none', { home, repo, network: { public: { mode: 'cloudflare-managed', hostname: 'ai.example.com', studio_hostnames: { images: 'images.example.com' } } } });
    expect(managed.resolved.errors).toEqual([]);
    expect(managed.resolved.config.settings.tunnel).toMatchObject({ enabled: true, config_file: join(managed.layout.home, 'cloudflared', 'config.yml') });
    // What goes into config.json (apply.ts writes `configInput`): only what the install decides; schema defaults
    // (host_check, allowed_hosts) stay out of the file, so a later default change still reaches this install.
    expect(managed.resolved.configInput.settings?.network).toEqual({ mode: 'cloudflare', trusted_proxies: ['tunnel'], public_urls: ['https://ai.example.com', 'https://images.example.com'] });
    expect(managed.resolved.config.settings.network).toMatchObject({ mode: 'cloudflare', host_check: 'off', allowed_hosts: [] });
    const token = resolveFor('none', { home, repo, network: { public: { mode: 'cloudflare', hostname: 'ai.example.com' } } });
    expect(token.resolved.config.settings.tunnel).toMatchObject({ enabled: true, config_file: null });
    expect(token.resolved.config.settings.network.mode).toBe('cloudflare-token');
    const local = resolveFor('none', { home, repo });
    expect(local.resolved.configInput.settings?.network).toEqual({ mode: 'local', trusted_proxies: ['tunnel'], public_urls: [] });
    const proxied = resolveFor('none', { home, repo, network: { public: { mode: 'reverse-proxy', hostname: 'ai.example.com' } } });
    expect(proxied.resolved.config.settings.network.trusted_proxies).toEqual(['tunnel', '127.0.0.1', '::1']);
    expect(local.resolved.config.settings.tunnel.enabled).toBe(false);
  });

  it('local URLs: loopback always, the LAN only when listening on 0.0.0.0', () => {
    expect(localUrls([{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }], ['192.168.1.20'])).toEqual({ here: 'http://127.0.0.1:7700', lan: [] });
    expect(localUrls([{ name: 'main', host: '0.0.0.0', port: 7710, profile: 'full' }], ['192.168.1.20'])).toEqual({ here: 'http://127.0.0.1:7710', lan: ['http://192.168.1.20:7710'] });
  });
});
