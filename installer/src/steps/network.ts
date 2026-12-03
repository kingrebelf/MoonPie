import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve4, resolve6 } from 'node:dns/promises';
import { arch, homedir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import {
  caddyConfig, cloudflaredConfig, diagnoseNetwork, ingressRoutes, isHostname, nginxConfig, proxyDnsSteps, tailscaleCommands,
  type HttpProbe, type IngressRoute, type ListenerLite, type NetworkCheck, type NetworkMode, type NetworkProbes, type NetworkReport, type TailscaleState,
} from '@moonpie/shared';
import type { Answers, Layout } from '../answers.js';
import { downloadFile } from '../download.js';
import { errorMessage, run, table, which, writeFileAtomic, type Runner } from '../util.js';

/**
 * Networking: LAN first, then "make it reachable from the internet". Used by the wizard (step 5), after the install,
 * and by `moonpie-setup network` (also `--check`). Every example host name is example.com.
 *
 *   cloudflare-managed  install/locate cloudflared, `tunnel login`, `tunnel create`, a local config.yml with the ingress,
 *                       `tunnel route dns` per host name; Moon-Pie supervises it (settings.tunnel.config_file)
 *   cloudflare          a token from the dashboard; the hostname -> service rows to enter are printed
 *   tailscale           `tailscale serve` / `funnel`
 *   reverse-proxy       Caddy and nginx configs with Let's Encrypt, DNS records, port forwarding
 *
 * The "agent": `diagnose()` runs the rules of @moonpie/shared (DNS, public IP, cloudflared, TLS, /health through every
 * public URL) and prints what is wrong in plain words with the fix; `explain()` asks the local model to say it again
 * in its own words when a model and a key are at hand.
 */

export type PublicMode = Answers['network']['public']['mode'];

/** The prompts the steps need, supplied by the wizard (so cancelling works the same everywhere). */
export interface Ask {
  text(message: string, initial: string, validate?: (value: string) => string | undefined): Promise<string>;
  select<T extends string>(message: string, options: { value: T; label: string; hint?: string }[], initial?: T): Promise<T>;
  confirm(message: string, initial: boolean): Promise<boolean>;
  password(message: string): Promise<string>;
  note(text: string, title: string): void;
  info(text: string): void;
  warn(text: string): void;
}

// ---------------------------------------------------------------------------------------------------------------
// LAN first

export function lanAddresses(): string[] {
  const v4: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const item of list ?? []) if (!item.internal && item.family === 'IPv4') v4.push(item.address);
  return v4;
}

/** Addresses that work right after the install, without DNS or a tunnel. */
export function localUrls(listeners: ListenerLite[], lan: string[] = lanAddresses()): { here: string; lan: string[] } {
  const main = listeners.find((listener) => listener.profile === 'full') ?? listeners[0];
  const port = main?.port ?? 7700;
  const open = main ? main.host === '0.0.0.0' || main.host === '::' : false;
  return { here: `http://127.0.0.1:${port}`, lan: open ? lan.map((ip) => `http://${ip}:${port}`) : [] };
}

export async function qr(text: string): Promise<string> {
  const qrcode = (await import('qrcode-terminal')).default as { generate(text: string, options: { small: boolean }, callback: (code: string) => void): void };
  return new Promise<string>((done) => qrcode.generate(text, { small: true }, done));
}

/** The "how to reach it now" block: URLs, a QR code of the LAN address (phones, other computers), the firewall line. */
export async function localAccessText(listeners: ListenerLite[], lan: string[] = lanAddresses()): Promise<string> {
  const urls = localUrls(listeners, lan);
  const lines = [`On this machine     ${urls.here}`];
  if (urls.lan.length > 0) {
    lines.push(`On your network     ${urls.lan.join('   ')}`);
    lines.push(`Desktop app         ${urls.lan[0]}/downloads   (installers for Windows, macOS and Linux)`);
    lines.push('', await qr(urls.lan[0]!), `Scan to open ${urls.lan[0]} on a phone or tablet.`);
    const port = Number(new URL(urls.lan[0]!).port);
    lines.push('', `Firewall: if other devices cannot connect, allow the port from your network only:`, `    sudo ufw allow from 192.168.0.0/16 to any port ${port} proto tcp`);
  } else {
    lines.push(`Desktop app         ${urls.here}/downloads`);
    lines.push('', 'Only this machine can connect. For other devices at home: moonpie-setup network → "my local network".', 'From elsewhere: moonpie-setup network → Cloudflare Tunnel, Tailscale or your own proxy.');
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// The wizard's question

export interface PublicChoice {
  mode: PublicMode;
  hostname?: string;
  publicApiPort: number | null;
}

const hostValidate = (value: string): string | undefined => (isHostname(value) ? undefined : 'a host name such as ai.example.com (a domain you control)');

/** Step 5 of the wizard: which way to the internet, if any. The work itself is done after the install. */
export async function askPublicAccess(ask: Ask, base: Answers, port: number, bind: 'loopback' | 'lan'): Promise<PublicChoice> {
  ask.info('Start on this machine and your local network: nothing below needs DNS. You can make it reachable from the\ninternet now or any time later with `moonpie-setup network` (or Settings → Network in the web UI).');
  const mode = await ask.select<PublicMode>(
    'Reach it from the internet',
    [
      { value: 'none', label: 'Not now: this machine and my local network only', hint: 'recommended for the first start' },
      { value: 'cloudflare-managed', label: 'Cloudflare Tunnel, set up for me', hint: 'no open port; a free Cloudflare account with your domain; you log in once in a browser' },
      { value: 'cloudflare', label: 'Cloudflare Tunnel with a token I paste', hint: 'routes are entered in the Cloudflare dashboard' },
      { value: 'tailscale', label: 'Tailscale', hint: 'your devices only (serve), or public (funnel); no domain needed' },
      { value: 'reverse-proxy', label: 'My own reverse proxy (Caddy or nginx)', hint: 'Let\'s Encrypt, a DNS record and port forwarding' },
    ],
    base.network.public.mode,
  );
  if (mode === 'none') return { mode, publicApiPort: base.network.public_api_port };
  if (mode === 'tailscale') {
    const ts = await tailscaleProbe();
    ask.note(
      `${ts.installed ? (ts.running ? `Tailscale is running here as ${ts.dns_name ?? 'this machine'}.` : 'Tailscale is installed; log in with: sudo tailscale up') : 'Tailscale is not installed: https://tailscale.com/download/linux'}\n\nAfter the install, publish Moon-Pie on your tailnet:\n    ${tailscaleCommands(port, false).join('\n    ')}\nor on the public internet (Funnel):\n    ${tailscaleCommands(port, true).join('\n    ')}\n\nmoonpie-setup network can run these for you and checks the result.`,
      'Tailscale',
    );
    return { mode, publicApiPort: base.network.public_api_port, ...(ts.dns_name ? { hostname: ts.dns_name } : {}) };
  }
  const hostname = await ask.text('Public host name (a domain you control)', base.network.public.hostname ?? 'ai.example.com', hostValidate);
  let publicApiPort = base.network.public_api_port;
  if (mode === 'cloudflare' || mode === 'cloudflare-managed') {
    if (await ask.confirm('Also run an API-only listener (serves /v1 and /health, never the UI or admin routes)? Optional: the main listener serves /v1 too.', publicApiPort !== null)) {
      publicApiPort = Number(await ask.text('Its port', String(base.network.public_api_port ?? port + 1), (value) => (Number(value) > 0 && Number(value) < 65536 && Number(value) !== port ? undefined : 'a free port, not the main one')));
    } else publicApiPort = null;
  }
  const listeners: ListenerLite[] = [{ name: 'main', host: bind === 'lan' ? '0.0.0.0' : '127.0.0.1', port, profile: 'full' }, ...(publicApiPort ? [{ name: 'public-api', host: '127.0.0.1', port: publicApiPort, profile: 'public-api' }] : [])];
  if (mode === 'cloudflare') {
    ask.note(`${tunnelRowsText(ingressRoutes(hostname, listeners))}\n\nThe token is on the tunnel's "Install connector" page: the long string after \`--token\`.`, 'Cloudflare Tunnel (token)');
    const token = await ask.password('Tunnel token (stored only in secrets/tunnel-token, mode 0600; Enter to add it later)');
    if (token) process.env.MOONPIE_TUNNEL_TOKEN = token;
  } else if (mode === 'cloudflare-managed') {
    ask.note(`After the install the installer will:\n  1. install cloudflared if needed (into <data>/bin),\n  2. run \`cloudflared tunnel login\`: it prints a link; open it, pick ${hostname.split('.').slice(-2).join('.')},\n  3. create a tunnel and write <data>/cloudflared/config.yml with these routes:\n\n${table(['Hostname', 'Path', 'Service'], ingressRoutes(hostname, listeners).map((row) => [row.hostname, row.path || '(all)', row.service]))}\n\n  4. create the DNS record(s) with \`cloudflared tunnel route dns\`,\n  5. start it under Moon-Pie and check ${hostname} from outside.\n\nThe domain must be on your Cloudflare account (its name servers point to Cloudflare).`, 'Cloudflare Tunnel, set up for you');
  } else {
    ask.note(`${proxyDnsSteps(hostname, null, lanAddresses()[0] ?? null).map((line) => `- ${line}`).join('\n')}\n\nCaddy (gets and renews the certificate by itself):\n\n${caddyConfig([{ hostname, port }])}\nThe files are written to <data>/install/proxy/ after the install, with nginx + certbot as well.`, 'Your own reverse proxy');
  }
  return { mode, hostname, publicApiPort };
}

export function tunnelRowsText(rows: IngressRoute[]): string {
  return `A token-run tunnel is "remotely managed": its routes live in your Cloudflare account. In the dashboard open\nZero Trust → Networks → Tunnels → your tunnel → Public Hostnames and add these rows, in this order:\n\n${table(['Hostname', 'Path', 'Service', 'Note'], rows.map((row) => [row.hostname, row.path || '(empty)', row.service, row.note]))}\n\nThe web UI calls /api/v1, so it works whether or not you add the /v1 row; without it /v1 goes to the main listener.`;
}

// ---------------------------------------------------------------------------------------------------------------
// The wizard's "Desktop app" question

export async function askDesktop(ask: Ask, base: Answers, repoGithub: string | null, version: string): Promise<Answers['desktop']> {
  ask.info(`Your server can host the desktop app (Windows, macOS, Linux) at /downloads, so people get it from you.${repoGithub ? `\nThis checkout comes from github.com/${repoGithub}; its release v${version} holds the installers.` : '\nThis checkout has no GitHub remote, so there is no release to fetch.'}`);
  const source = await ask.select<Answers['desktop']['source']>(
    'Desktop app downloads',
    [
      ...(repoGithub ? [{ value: 'release' as const, label: `Fetch release v${version} from GitHub`, hint: 'every platform, checked against SHA256SUMS; a private repository needs a token' }] : []),
      { value: 'build', label: 'Build the Linux packages here', hint: 'AppImage and .deb; a few minutes, about 2 GB while building' },
      { value: 'skip', label: 'Skip', hint: 'later: moonpie-setup update-desktop' },
    ],
    repoGithub ? base.desktop.source : base.desktop.source === 'release' ? 'build' : base.desktop.source,
  );
  return { ...base.desktop, source, ...(repoGithub ? { repo: base.desktop.repo ?? repoGithub } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------
// Probes (Node), as the server has them

export async function httpProbe(url: string, timeoutMs: number): Promise<HttpProbe> {
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'moonpie-network-check' } });
    return { status: response.status, body: (await response.text()).slice(0, 4096) };
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const code = cause?.code ?? (error as { name?: string }).name ?? null;
    return { error: cause?.message ?? errorMessage(error), code: code === 'TimeoutError' ? 'ETIMEDOUT' : code };
  }
}

export async function resolveProbe(host: string): Promise<{ addresses: string[]; error: string | null }> {
  const [v4, v6] = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const addresses = [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
  return { addresses, error: addresses.length > 0 ? null : v4.status === 'rejected' ? ((v4.reason as { code?: string }).code ?? 'no address') : 'no address' };
}

export async function publicIpProbe(): Promise<string | null> {
  const trace = await httpProbe('https://1.1.1.1/cdn-cgi/trace', 5000);
  if (!('error' in trace)) {
    const ip = /^ip=(.+)$/m.exec(trace.body)?.[1]?.trim();
    if (ip) return ip;
  }
  const ipify = await httpProbe('https://api.ipify.org', 5000);
  return 'error' in ipify ? null : ipify.body.trim() || null;
}

export async function tailscaleProbe(runner: Runner = run): Promise<TailscaleState> {
  const binary = which('tailscale');
  if (!binary) return { installed: false, running: false, dns_name: null, serving: false, funnel: false };
  const status = await runner(binary, ['status', '--json'], { timeoutMs: 5000 });
  let running = false;
  let dnsName: string | null = null;
  try {
    const parsed = JSON.parse(status.stdout) as { BackendState?: string; Self?: { DNSName?: string } };
    running = parsed.BackendState === 'Running';
    dnsName = parsed.Self?.DNSName?.replace(/\.$/, '') || null;
  } catch {
    // logged out
  }
  const serve = await runner(binary, ['serve', 'status', '--json'], { timeoutMs: 5000 });
  let serving = false;
  let funnel = false;
  try {
    const parsed = JSON.parse(serve.stdout || '{}') as { Web?: Record<string, unknown>; AllowFunnel?: Record<string, boolean> };
    serving = Object.keys(parsed.Web ?? {}).length > 0;
    funnel = Object.values(parsed.AllowFunnel ?? {}).some(Boolean);
  } catch {
    // nothing served
  }
  return { installed: true, running, dns_name: dnsName, serving, funnel };
}

interface ConfigLite {
  listeners?: ListenerLite[];
  settings?: { tunnel?: { enabled?: boolean; binary?: string; metrics_port?: number; config_file?: string | null }; network?: { mode?: NetworkMode; public_urls?: string[] } };
}

export function readConfig(layout: Layout): ConfigLite {
  try {
    return JSON.parse(readFileSync(layout.config, 'utf8')) as ConfigLite;
  } catch {
    return {};
  }
}

export function nodeProbes(config: ConfigLite): NetworkProbes {
  const tunnel = config.settings?.tunnel ?? {};
  return {
    resolve: resolveProbe,
    publicIp: publicIpProbe,
    http: httpProbe,
    cloudflared: async () => {
      const binary = tunnel.binary && tunnel.binary !== 'cloudflared' ? which(tunnel.binary) : which('cloudflared');
      // Moon-Pie's own cloudflared answers on its metrics port.
      const ready = await httpProbe(`http://127.0.0.1:${tunnel.metrics_port ?? 20241}/ready`, 2000);
      const connections = 'error' in ready ? null : ((JSON.parse(ready.body || '{}') as { readyConnections?: number }).readyConnections ?? null);
      return { installed: binary !== null, running: !('error' in ready), connections };
    },
    tailscale: () => tailscaleProbe(),
  };
}

export async function diagnose(layout: Layout, probes?: Partial<NetworkProbes>): Promise<NetworkReport> {
  const config = readConfig(layout);
  const listeners = config.listeners ?? [{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }];
  return diagnoseNetwork({ mode: config.settings?.network?.mode ?? 'local', listeners, public_urls: config.settings?.network?.public_urls ?? [], lan_addresses: lanAddresses() }, { ...nodeProbes(config), ...probes });
}

const MARK: Record<NetworkCheck['status'], string> = { ok: ' ok ', warn: 'WARN', fail: 'FAIL', skip: 'skip' };

export function reportText(report: NetworkReport): string {
  const lines = report.checks.map((check) => `${MARK[check.status]}  ${check.title}: ${check.detail}${check.status !== 'ok' && check.fix ? `\n      → ${check.fix}` : ''}`);
  lines.push('', report.summary);
  return lines.join('\n');
}

/**
 * Optional: ask the local model to explain the failed checks to a non-expert. Needs a running server with a default
 * model and an API key in MOONPIE_API_KEY. Returns null when either is missing; never required.
 */
export async function explain(report: NetworkReport, url: string, key: string | undefined = process.env.MOONPIE_API_KEY): Promise<string | null> {
  const problems = report.checks.filter((check) => check.status === 'fail' || check.status === 'warn');
  if (!key || problems.length === 0) return null;
  try {
    const response = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'default', max_tokens: 400, reasoning_effort: 'none', messages: [
        { role: 'system', content: 'You help someone make their self-hosted server reachable from the internet. Explain the problems below in plain words, most important first, with the exact steps to fix them. Do not invent facts; at most 8 short sentences.' },
        { role: 'user', content: JSON.stringify({ mode: report.mode, public_ip: report.public_ip, problems }) },
      ] }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) return null;
    return ((await response.json()) as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Writing the result into config.json and the answers

function merge(target: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  for (const [key, value] of Object.entries(patch)) {
    const current = target[key];
    if (value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object' && !Array.isArray(current)) merge(current as Record<string, unknown>, value as Record<string, unknown>);
    else target[key] = value;
  }
  return target;
}

/** Deep-merge into config.json (arrays replace), keeping the old file beside it. The server picks settings up live. */
export function patchConfig(layout: Layout, patch: Record<string, unknown>): void {
  const before = existsSync(layout.config) ? readFileSync(layout.config, 'utf8') : '{}';
  const next = `${JSON.stringify(merge(JSON.parse(before) as Record<string, unknown>, patch), null, 2)}\n`;
  if (next === before) return;
  if (existsSync(layout.config)) copyFileSync(layout.config, `${layout.config}.before-network-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  writeFileAtomic(layout.config, next, 0o600);
}

// ---------------------------------------------------------------------------------------------------------------
// cloudflared

/**
 * The cloudflared release the installer downloads when none is installed, pinned by version and sha256 per asset
 * (the digests GitHub lists for the release; the amd64 one matches the binary this project runs). This binary holds
 * the tunnel token and carries all public traffic, so `releases/latest` is never used. To move to a newer release,
 * change the version and the three digests together (test/supply-chain.test.ts checks their shape).
 */
export const CLOUDFLARED = {
  version: '2026.10.1',
  assets: {
    x64: { name: 'cloudflared-linux-amd64', sha256: '3bfc539f45d2620c71debb7a86be0efa737ed5ccbad9eb85c787116900e5c586' },
    arm64: { name: 'cloudflared-linux-arm64', sha256: '2c65dfabf616c40efc7545d107d7a57ad5e21377e2964b7e88af19a238074a46' },
    arm: { name: 'cloudflared-linux-arm', sha256: '598445dbe19d789d2901c57bb9df5b070cc2c4f817c48b0ae2702a93d15a468e' },
  } as Record<string, { name: string; sha256: string }>,
};

/** cloudflared on PATH, in <home>/bin, or downloaded there from Cloudflare's GitHub releases (the official binary). */
export async function ensureCloudflared(layout: Layout, say: (line: string) => void, options: { download: boolean; fetchImpl?: typeof fetch; url?: string } = { download: true }): Promise<string | null> {
  const local = join(layout.home, 'bin', 'cloudflared');
  const found = which('cloudflared') ?? which(local);
  if (found) return found;
  if (!options.download) return null;
  const asset = CLOUDFLARED.assets[arch()];
  if (!asset) return null;
  const url = options.url ?? `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED.version}/${asset.name}`;
  say(`downloading cloudflared ${CLOUDFLARED.version} from ${url} into ${local}`);
  await downloadFile({ url, dest: local, sha256: asset.sha256 }, { retries: 2, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
  chmodSync(local, 0o755);
  return local;
}

/** `cloudflared tunnel create` prints "Created tunnel <name> with id <uuid>" and writes ~/.cloudflared/<uuid>.json. */
export function parseTunnelCreate(output: string): { id: string; credentials: string | null } | null {
  const id = /with id ([0-9a-f-]{36})/i.exec(output)?.[1];
  if (!id) return null;
  const credentials = /credentials written to (\S+?\.json)/i.exec(output)?.[1] ?? null;
  return { id, credentials };
}

export function parseTunnelList(json: string, name: string): string | null {
  try {
    const list = JSON.parse(json) as { id?: string; name?: string; deleted_at?: string }[];
    return list.find((tunnel) => tunnel.name === name && (!tunnel.deleted_at || tunnel.deleted_at.startsWith('0001')))?.id ?? null;
  } catch {
    return null;
  }
}

/** Run a command with the terminal attached (cloudflared tunnel login prints a link and waits for the browser). */
function interactive(cmd: string, args: string[]): Promise<number> {
  return new Promise((done) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('exit', (code) => done(code ?? 1));
    child.on('error', () => done(127));
  });
}

export interface ManagedTunnelOptions {
  layout: Layout;
  cloudflared: string;
  hostnames: string[];
  routes: IngressRoute[];
  tunnelName: string;
  say: (line: string) => void;
  runner?: Runner;
  login?: (cmd: string, args: string[]) => Promise<number>;
  /** Where cloudflared keeps cert.pem and new credentials (default ~/.cloudflared). */
  originDir?: string;
  overwriteDns?: boolean;
}

/** Log in (once), create or reuse the named tunnel, write config.yml, route DNS for every host name. */
export async function setupManagedTunnel(options: ManagedTunnelOptions): Promise<{ id: string; configFile: string; problems: string[] }> {
  const runner = options.runner ?? run;
  const origin = options.originDir ?? join(homedir(), '.cloudflared');
  const problems: string[] = [];
  if (!existsSync(join(origin, 'cert.pem'))) {
    options.say('cloudflared tunnel login: open the link it prints, sign in to Cloudflare and choose the domain.');
    const code = await (options.login ?? interactive)(options.cloudflared, ['tunnel', 'login']);
    if (code !== 0 || !existsSync(join(origin, 'cert.pem'))) throw new Error(`cloudflared tunnel login did not finish (no ${join(origin, 'cert.pem')}). Run it again: ${options.cloudflared} tunnel login`);
  }
  const listed = await runner(options.cloudflared, ['tunnel', 'list', '--output', 'json', '--name', options.tunnelName], { timeoutMs: 60_000 });
  let id = listed.ok ? parseTunnelList(listed.stdout, options.tunnelName) : null;
  let credentials = id ? join(origin, `${id}.json`) : null;
  if (!id) {
    const created = await runner(options.cloudflared, ['tunnel', 'create', options.tunnelName], { timeoutMs: 60_000 });
    const parsed = parseTunnelCreate(`${created.stdout}\n${created.stderr}`);
    if (!created.ok || !parsed) throw new Error(`cloudflared tunnel create failed: ${(created.stderr || created.stdout).trim().split('\n').slice(-3).join(' | ')}`);
    id = parsed.id;
    credentials = parsed.credentials ?? join(origin, `${id}.json`);
    options.say(`created the tunnel ${options.tunnelName} (${id})`);
  } else options.say(`reusing the tunnel ${options.tunnelName} (${id})`);
  const dir = join(options.layout.home, 'cloudflared');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ownCredentials = join(dir, `${id}.json`);
  if (credentials && existsSync(credentials)) {
    copyFileSync(credentials, ownCredentials);
    chmodSync(ownCredentials, 0o600);
  } else if (!existsSync(ownCredentials)) problems.push(`the credentials file of tunnel ${id} was not found (${credentials ?? 'unknown'}); copy it to ${ownCredentials}, or delete the tunnel and run this again`);
  const configFile = join(dir, 'config.yml');
  writeFileAtomic(configFile, cloudflaredConfig({ tunnel: id, credentialsFile: ownCredentials, routes: options.routes }), 0o600);
  options.say(`wrote ${configFile}`);
  for (const host of options.hostnames) {
    const routed = await runner(options.cloudflared, ['tunnel', 'route', 'dns', ...(options.overwriteDns ? ['--overwrite-dns'] : []), id, host], { timeoutMs: 60_000 });
    const output = `${routed.stdout}\n${routed.stderr}`;
    if (routed.ok) options.say(`DNS: ${host} → ${id}.cfargotunnel.com`);
    else if (/already exists/i.test(output)) problems.push(`DNS: ${host} already has a record that is not this tunnel. Delete it in the Cloudflare dashboard (DNS → Records), or run: ${options.cloudflared} tunnel route dns --overwrite-dns ${id} ${host}`);
    else problems.push(`DNS: route for ${host} failed: ${output.trim().split('\n').slice(-2).join(' | ')}`);
  }
  return { id, configFile, problems };
}

// ---------------------------------------------------------------------------------------------------------------
// Reverse proxy files

export function writeProxyFiles(layout: Layout, hostname: string, port: number, email?: string): { caddy: string; nginx: string } {
  const dir = join(layout.install, 'proxy');
  const caddy = join(dir, 'Caddyfile');
  const nginx = join(dir, `nginx-${hostname}.conf`);
  writeFileAtomic(caddy, caddyConfig([{ hostname, port }], email), 0o644);
  writeFileAtomic(nginx, nginxConfig(hostname, port), 0o644);
  return { caddy, nginx };
}

export const tunnelNameFor = (hostname: string): string => `moonpie-${hostname.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase()}`.slice(0, 60);
