import { z } from 'zod';

/**
 * Reaching a Moon-Pie server from elsewhere: the ways to publish it, the config files for each, and a rule-based
 * diagnosis that says in plain words what is wrong and how to fix it. Pure: every probe (DNS, HTTP, the public IP,
 * cloudflared, Tailscale) is handed in, so the same rules run in the installer (`moonpie-setup network`), in the
 * server (`GET /api/system/network`, Settings → Network) and in tests with fakes.
 */

/**
 * - `local`: this machine and the LAN only, no public address.
 * - `cloudflare`: a locally managed Cloudflare Tunnel (`config.yml` + credentials on this machine; `moonpie-setup network` makes it).
 * - `cloudflare-token`: a remotely managed tunnel run with a token; its routes are entered in the Cloudflare dashboard.
 * - `tailscale`: `tailscale serve` (tailnet only) or `tailscale funnel` (public).
 * - `reverse-proxy`: your own Caddy or nginx with Let's Encrypt, a DNS record and a forwarded port.
 */
export const NETWORK_MODES = ['local', 'cloudflare', 'cloudflare-token', 'tailscale', 'reverse-proxy'] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];
export const NetworkModeSchema = z.enum(NETWORK_MODES);

export const NetworkCheckSchema = z.object({
  /** Stable id of the rule (`dns`, `https`, `cloudflared`, ...). */
  id: z.string(),
  /** What was checked: a host name, a URL, or null for the machine. */
  target: z.string().nullable(),
  status: z.enum(['ok', 'warn', 'fail', 'skip']),
  title: z.string(),
  /** What was seen, in plain words. */
  detail: z.string(),
  /** What to do about it; null when nothing is needed. */
  fix: z.string().nullable(),
});
export type NetworkCheck = z.infer<typeof NetworkCheckSchema>;

/** `GET /api/system/network` (admin). */
export const NetworkReportSchema = z.object({
  checked_at: z.number(),
  mode: NetworkModeSchema,
  public_ip: z.string().nullable(),
  /** Addresses that work without any public setup: loopback, and the LAN when the main listener is not loopback-only. */
  local_urls: z.array(z.string()),
  public_urls: z.array(z.string()),
  checks: z.array(NetworkCheckSchema),
  ok: z.boolean(),
  /** One or two sentences: all good, or the first thing to fix. */
  summary: z.string(),
});
export type NetworkReport = z.infer<typeof NetworkReportSchema>;

export interface ListenerLite {
  name: string;
  host: string;
  port: number;
  profile: string;
}

export type HttpProbe = { status: number; body: string } | { error: string; code: string | null };

export interface CloudflaredState {
  installed: boolean;
  /** A cloudflared process serving this install is running. */
  running: boolean;
  /** Edge connections reported by its metrics server; null when it does not answer. */
  connections: number | null;
}

export interface TailscaleState {
  installed: boolean;
  running: boolean;
  /** `<machine>.<tailnet>.ts.net` */
  dns_name: string | null;
  serving: boolean;
  funnel: boolean;
}

export interface NetworkProbes {
  /** IPv4 and IPv6 addresses of a host name; `error` is the resolver's code (`ENOTFOUND`, `ESERVFAIL`, ...). */
  resolve(host: string): Promise<{ addresses: string[]; error: string | null }>;
  /** This machine's address as the internet sees it, or null when that cannot be found out. */
  publicIp(): Promise<string | null>;
  /** GET a URL; TLS is verified. A failure gives the error code (`CERT_HAS_EXPIRED`, `ECONNREFUSED`, `ETIMEDOUT`, ...). */
  http(url: string, timeoutMs: number): Promise<HttpProbe>;
  cloudflared?(): Promise<CloudflaredState>;
  tailscale?(): Promise<TailscaleState>;
}

export interface DiagnoseInput {
  mode: NetworkMode;
  listeners: ListenerLite[];
  /** `https://ai.example.com` and friends: where people should reach this server from outside. */
  public_urls: string[];
  /** This machine's LAN addresses (IPv4 first). */
  lan_addresses: string[];
  /** Override of `Date.now()` for tests. */
  now?: number;
}

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips/). A proxied (orange cloud) record resolves into them.
const CLOUDFLARE_V4 = ['173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22'];
const CLOUDFLARE_V6 = ['2400:cb00:', '2606:4700:', '2803:f800:', '2405:b500:', '2405:8100:', '2a06:98c0:', '2c0f:f248:'];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!/^\d{1,3}$/.test(part) || n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

export function inCidr(ip: string, cidr: string): boolean {
  const [base = '', bits = '32'] = cidr.split('/');
  const a = ipv4ToInt(ip);
  const b = ipv4ToInt(base);
  if (a === null || b === null) return false;
  const size = 2 ** (32 - Number(bits));
  return Math.floor(a / size) === Math.floor(b / size);
}

export function isCloudflareAddress(ip: string): boolean {
  if (ip.includes(':')) return CLOUDFLARE_V6.some((prefix) => ip.toLowerCase().startsWith(prefix));
  return CLOUDFLARE_V4.some((cidr) => inCidr(ip, cidr));
}

/** RFC 1918, CGNAT, loopback and link-local: an address the internet cannot reach. */
export function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) return /^(::1|fe80:|fc|fd)/i.test(ip);
  return ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16'].some((cidr) => inCidr(ip, cidr));
}

/** `https://ai.example.com/x` -> `ai.example.com`; null for anything that is not an http(s) URL with a host name. */
export function hostOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** Is it a plausible public host name (`ai.example.com`)? */
export function isHostname(value: string): boolean {
  return /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
}

const looksLikeMoonPie = (body: string): boolean => /"service"\s*:\s*"moonpie"/.test(body);

const TLS_FIX: Record<string, string> = {
  CERT_HAS_EXPIRED: 'The certificate has expired. With Caddy it renews by itself once ports 80 and 443 reach it; with certbot run `sudo certbot renew` and check its timer (`systemctl list-timers | grep certbot`).',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The certificate is for another name. Issue one for this host name (Caddy does it when the site block names it; certbot: `sudo certbot --nginx -d <host>`).',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The server shows a self-signed certificate. Let Caddy or certbot get a Let\'s Encrypt certificate; that needs ports 80 and 443 reachable from the internet.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The certificate chain ends in a self-signed certificate. Use a Let\'s Encrypt certificate (Caddy or certbot).',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The certificate chain is incomplete. With nginx point ssl_certificate at fullchain.pem, not cert.pem.',
};

interface Rule {
  add(check: Omit<NetworkCheck, 'fix'> & { fix?: string | null }): void;
}

function lanUrls(input: DiagnoseInput): { local: string[]; main: ListenerLite | null } {
  const main = input.listeners.find((listener) => listener.profile === 'full') ?? input.listeners[0] ?? null;
  if (!main) return { local: [], main: null };
  const local = [`http://127.0.0.1:${main.port}`];
  const open = main.host === '0.0.0.0' || main.host === '::' || (!main.host.startsWith('127.') && main.host !== '::1' && main.host !== 'localhost');
  if (open) {
    const hosts = main.host === '0.0.0.0' || main.host === '::' ? input.lan_addresses : [main.host];
    for (const host of hosts) local.push(`http://${host.includes(':') ? `[${host}]` : host}:${main.port}`);
  }
  return { local, main };
}

/** Run every rule. Never throws: a probe that fails becomes a finding. */
export async function diagnoseNetwork(input: DiagnoseInput, probes: NetworkProbes): Promise<NetworkReport> {
  const checks: NetworkCheck[] = [];
  const rule: Rule = { add: (check) => void checks.push({ fix: null, ...check }) };
  const { local, main } = lanUrls(input);

  // 1. Moon-Pie itself, on this machine.
  if (!main) rule.add({ id: 'listener', target: null, status: 'fail', title: 'Listener', detail: 'The config has no listener.', fix: 'Run `moonpie-setup` again, or add a listener to config.json.' });
  else {
    const local0 = local[0]!;
    const health = await probes.http(`${local0}/health`, 4000);
    if ('error' in health) rule.add({ id: 'local', target: local0, status: 'fail', title: 'Moon-Pie on this machine', detail: `Nothing answers at ${local0} (${health.code ?? health.error}).`, fix: 'Start the server: `systemctl --user start moonpie-server`, or `apps/server/bin/moonpie-server start`. Its log is <MOONPIE_HOME>/logs/server.log.' });
    else if (health.status === 200 && looksLikeMoonPie(health.body)) rule.add({ id: 'local', target: local0, status: 'ok', title: 'Moon-Pie on this machine', detail: `${local0}/health answers.` });
    else rule.add({ id: 'local', target: local0, status: 'fail', title: 'Moon-Pie on this machine', detail: `${local0}/health answered HTTP ${health.status}, and it does not look like Moon-Pie.`, fix: 'Another program holds this port. Stop it, or give Moon-Pie another port (network.port in the wizard).' });
    if (local.length > 1) rule.add({ id: 'lan', target: null, status: 'ok', title: 'Local network', detail: `Other devices on your network can open ${local.slice(1).join(', ')}.`, fix: 'If they cannot, allow the port in the firewall: `sudo ufw allow from 192.168.0.0/16 to any port ' + main.port + ' proto tcp`.' });
    else rule.add({ id: 'lan', target: null, status: input.mode === 'local' ? 'warn' : 'ok', title: 'Local network', detail: `The server listens on ${main.host} only: other devices cannot reach it directly.`, fix: input.mode === 'local' ? 'To use it from other computers at home, run `moonpie-setup network` and choose "my local network" (listen on 0.0.0.0), then allow the port in the firewall.' : null });
  }

  // 2. The machine's public address.
  const publicIp = await probes.publicIp().catch(() => null);
  if (input.mode !== 'local') {
    if (publicIp) rule.add({ id: 'public-ip', target: null, status: 'ok', title: 'Internet connection', detail: `This machine reaches the internet; its public address is ${publicIp}.` });
    else rule.add({ id: 'public-ip', target: null, status: 'warn', title: 'Internet connection', detail: 'The public address could not be found out (no internet, or outgoing HTTPS is blocked).', fix: 'Check the machine\'s internet connection and DNS (`curl -sI https://www.cloudflare.com`).' });
  }

  // 3. The tunnel or Tailscale.
  if ((input.mode === 'cloudflare' || input.mode === 'cloudflare-token') && probes.cloudflared) {
    const state = await probes.cloudflared().catch(() => ({ installed: false, running: false, connections: null }));
    if (!state.installed) rule.add({ id: 'cloudflared', target: null, status: 'fail', title: 'cloudflared', detail: 'cloudflared is not installed.', fix: 'Install it: `moonpie-setup network` does it for you, or get the .deb from https://pkg.cloudflare.com/ (or the binary from https://github.com/cloudflare/cloudflared/releases).' });
    else if (!state.running) rule.add({ id: 'cloudflared', target: null, status: 'fail', title: 'cloudflared', detail: 'cloudflared is installed but not running for Moon-Pie.', fix: input.mode === 'cloudflare-token' ? 'Check that secrets/tunnel-token holds the token, then start the tunnel (Settings → Tunnel → Start tunnel, or restart the server).' : 'Start the tunnel (Settings → Tunnel → Start tunnel, or restart the server). settings.tunnel.config_file must name the config.yml that `moonpie-setup network` wrote.' });
    else if (state.connections === 0) rule.add({ id: 'cloudflared', target: null, status: 'fail', title: 'cloudflared', detail: 'cloudflared runs but has no connection to Cloudflare.', fix: 'Outgoing connections to Cloudflare on port 7844 (UDP and TCP) are blocked, or the token/credentials are wrong. See logs/cloudflared.log.' });
    else rule.add({ id: 'cloudflared', target: null, status: 'ok', title: 'cloudflared', detail: `Running${state.connections !== null ? `, ${state.connections} connection(s) to Cloudflare` : ''}.` });
  }
  if (input.mode === 'tailscale' && probes.tailscale) {
    const state = await probes.tailscale().catch(() => ({ installed: false, running: false, dns_name: null, serving: false, funnel: false }));
    if (!state.installed) rule.add({ id: 'tailscale', target: null, status: 'fail', title: 'Tailscale', detail: 'Tailscale is not installed.', fix: 'Install it: `curl -fsSL https://tailscale.com/install.sh | sh` (read the script first), then `sudo tailscale up`.' });
    else if (!state.running) rule.add({ id: 'tailscale', target: null, status: 'fail', title: 'Tailscale', detail: 'Tailscale is installed but this machine is not logged in to a tailnet.', fix: 'Run `sudo tailscale up` and open the link it prints.' });
    else if (!state.serving) rule.add({ id: 'tailscale', target: state.dns_name, status: 'fail', title: 'Tailscale', detail: `This machine is on the tailnet as ${state.dns_name ?? 'an unnamed device'}, but nothing is served.`, fix: `Run \`sudo tailscale serve --bg ${main?.port ?? 7700}\` (tailnet only) or \`sudo tailscale funnel --bg ${main?.port ?? 7700}\` (public). HTTPS certificates must be enabled for the tailnet in the Tailscale admin console.` });
    else rule.add({ id: 'tailscale', target: state.dns_name, status: 'ok', title: 'Tailscale', detail: `Served at https://${state.dns_name ?? '?'}${state.funnel ? ', also on the public internet (Funnel)' : ', on the tailnet only'}.` });
  }

  // 4. Every public URL, end to end.
  if (input.mode !== 'local' && input.public_urls.length === 0) rule.add({ id: 'public-url', target: null, status: 'warn', title: 'Public address', detail: 'No public address is set, so there is nothing to test from outside.', fix: 'Add the host name people should use (https://ai.example.com) in Settings → Network, or run `moonpie-setup network`.' });
  for (const url of input.mode === 'local' ? [] : input.public_urls) {
    const host = hostOf(url);
    if (!host) {
      rule.add({ id: 'public-url', target: url, status: 'fail', title: 'Public address', detail: `"${url}" is not an http(s) address.`, fix: 'Write it like https://ai.example.com.' });
      continue;
    }
    const dns = await probes.resolve(host).catch((error: unknown) => ({ addresses: [] as string[], error: String(error) }));
    if (dns.addresses.length === 0) {
      const fix =
        input.mode === 'cloudflare'
          ? `Create the record: \`cloudflared tunnel route dns <tunnel> ${host}\` (moonpie-setup network does it).`
          : input.mode === 'cloudflare-token'
            ? `Add ${host} as a Public Hostname of the tunnel in the Cloudflare dashboard (Zero Trust → Networks → Tunnels); Cloudflare creates the DNS record.`
            : input.mode === 'tailscale'
              ? 'Turn on MagicDNS and HTTPS certificates in the Tailscale admin console.'
              : `At your DNS provider add an A record for ${host} pointing to ${publicIp ?? 'this machine\'s public address'}${publicIp?.includes(':') ? ' (an AAAA record)' : ''}. Changes can take a few minutes to arrive.`;
      rule.add({ id: 'dns', target: host, status: 'fail', title: `DNS of ${host}`, detail: `${host} does not resolve (${dns.error ?? 'no address'}).`, fix });
      continue;
    }
    const cloudflare = dns.addresses.filter(isCloudflareAddress);
    if ((input.mode === 'cloudflare' || input.mode === 'cloudflare-token') && cloudflare.length === 0) {
      rule.add({ id: 'dns', target: host, status: 'fail', title: `DNS of ${host}`, detail: `${host} points to ${dns.addresses.join(', ')}, which is not Cloudflare.`, fix: 'The record must be a proxied CNAME to <tunnel id>.cfargotunnel.com (orange cloud on). Delete the old A record and run `cloudflared tunnel route dns` again, or re-add the Public Hostname in the dashboard.' });
    } else if (input.mode === 'reverse-proxy' && publicIp && !dns.addresses.includes(publicIp) && cloudflare.length === 0) {
      rule.add({ id: 'dns', target: host, status: 'warn', title: `DNS of ${host}`, detail: `${host} points to ${dns.addresses.join(', ')}, but this machine's public address is ${publicIp}.`, fix: `Change the A record of ${host} to ${publicIp}. If your provider changes your address now and then, use a dynamic DNS service or a Cloudflare Tunnel instead.` });
    } else if (dns.addresses.every(isPrivateAddress) && input.mode !== 'tailscale') {
      rule.add({ id: 'dns', target: host, status: 'warn', title: `DNS of ${host}`, detail: `${host} points to a private address (${dns.addresses.join(', ')}); only your own network can use it.`, fix: 'For access from the internet, point it at the public address (or use a tunnel).' });
    } else rule.add({ id: 'dns', target: host, status: 'ok', title: `DNS of ${host}`, detail: `${host} resolves to ${dns.addresses.join(', ')}${cloudflare.length > 0 ? ' (Cloudflare)' : ''}.` });

    const target = `${url.replace(/\/+$/, '')}/health`;
    const answer = await probes.http(target, 10_000);
    if ('error' in answer) {
      const code = answer.code ?? '';
      const fix =
        TLS_FIX[code] ??
        (code === 'ECONNREFUSED'
          ? input.mode === 'reverse-proxy'
            ? 'Nothing accepts connections on port 443 there. Start Caddy or nginx, and forward ports 80 and 443 on your router to this machine.'
            : 'The address refuses connections. Check the DNS record points where you expect.'
          : code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ABORT_ERR' || code === 'TimeoutError'
            ? input.mode === 'reverse-proxy'
              ? 'No answer: the router does not forward ports 80/443 to this machine, a firewall drops them (`sudo ufw allow 80,443/tcp`), or your provider blocks incoming connections (CGNAT). A Cloudflare Tunnel works without any open port.'
              : 'No answer in time. Try again; if it repeats, check the tunnel log.'
            : 'See the error; the checks above usually name the cause.');
      rule.add({ id: 'https', target, status: 'fail', title: `Moon-Pie through ${host}`, detail: `${target} failed: ${answer.error}${code ? ` (${code})` : ''}.`, fix });
    } else if (answer.status === 200 && looksLikeMoonPie(answer.body)) {
      rule.add({ id: 'https', target, status: 'ok', title: `Moon-Pie through ${host}`, detail: `${target} answers, with a valid certificate.` });
    } else if (answer.status === 530 || /error code: 1033/i.test(answer.body)) {
      rule.add({ id: 'https', target, status: 'fail', title: `Moon-Pie through ${host}`, detail: `Cloudflare answered ${answer.status}: the tunnel for ${host} is not connected (error 1033).`, fix: 'Start cloudflared (Settings → Tunnel → Start tunnel) and check that the DNS record points at the tunnel this machine runs.' });
    } else if (answer.status === 502 || answer.status === 503 || answer.status === 504) {
      rule.add({ id: 'https', target, status: 'fail', title: `Moon-Pie through ${host}`, detail: `The proxy in front answered ${answer.status}: it cannot reach Moon-Pie.`, fix: `The tunnel or proxy points at the wrong place, or Moon-Pie is down. The service must be http://127.0.0.1:${main?.port ?? 7700} (the main listener).` });
    } else if (answer.status === 404 || answer.status === 200) {
      rule.add({ id: 'https', target, status: 'fail', title: `Moon-Pie through ${host}`, detail: `${host} answers (HTTP ${answer.status}), but not as Moon-Pie.`, fix: `The host name reaches another service. Map it to http://127.0.0.1:${main?.port ?? 7700} in the tunnel ingress or the proxy config.` });
    } else rule.add({ id: 'https', target, status: 'warn', title: `Moon-Pie through ${host}`, detail: `${target} answered HTTP ${answer.status}.`, fix: 'Something in front of Moon-Pie (Cloudflare Access, a WAF rule, basic auth) changes the answer. That can be intended.' });
  }

  const failed = checks.filter((check) => check.status === 'fail');
  const warned = checks.filter((check) => check.status === 'warn');
  const first = failed[0] ?? warned[0];
  const summary =
    failed.length === 0 && warned.length === 0
      ? input.mode === 'local'
        ? `Moon-Pie works on this machine${local.length > 1 ? ' and your local network' : ''}. It is not published on the internet.`
        : `Everything checks out: Moon-Pie is reachable at ${input.public_urls.join(', ')}.`
      : `${failed.length > 0 ? `${failed.length} problem(s)` : ''}${failed.length > 0 && warned.length > 0 ? ' and ' : ''}${warned.length > 0 ? `${warned.length} warning(s)` : ''}. First: ${first!.title}: ${first!.detail}${first!.fix ? ` ${first!.fix}` : ''}`;
  return { checked_at: (input.now ?? Date.now()) / 1000, mode: input.mode, public_ip: publicIp, local_urls: local, public_urls: input.public_urls, checks, ok: failed.length === 0, summary };
}

// ---------------------------------------------------------------------------------------------------------------
// Config generators. Every example uses example.com; nothing here knows any real host name.

export interface IngressRoute {
  hostname: string;
  /** Regular expression on the path, or empty for everything. */
  path: string;
  service: string;
  note: string;
}

/**
 * Hostname -> service rows for a Moon-Pie tunnel. The main host name goes to the `full` listener (web UI, `/api/*`,
 * `/api/v1/*` and `/v1/*`). When an API-only listener exists, `/v1/*` of the main host name may go there instead (the
 * web UI uses `/api/v1`, so the UI keeps working either way). `studios` maps a studio kind to its own host name.
 */
export function ingressRoutes(hostname: string, listeners: ListenerLite[], options: { apiOnlyV1?: boolean; studios?: Record<string, string> } = {}): IngressRoute[] {
  const full = listeners.find((listener) => listener.profile === 'full');
  const publicApi = listeners.find((listener) => listener.profile === 'public-api');
  const rows: IngressRoute[] = [];
  if (publicApi && options.apiOnlyV1 !== false) rows.push({ hostname, path: '^/v1(/.*)?$', service: `http://127.0.0.1:${publicApi.port}`, note: 'Optional: /v1 through the API-only listener (no UI, no admin routes). Keep it above the next row, or leave it out: the main listener serves /v1 too.' });
  if (full) rows.push({ hostname, path: '', service: `http://127.0.0.1:${full.port}`, note: 'Web UI, /api (the UI calls /api/v1) and /v1, behind the owner login.' });
  for (const [kind, studioHost] of Object.entries(options.studios ?? {})) {
    const listener = listeners.find((item) => item.profile === `studio:${kind}`);
    if (listener) rows.push({ hostname: studioHost, path: '', service: `http://127.0.0.1:${listener.port}`, note: `${kind} studio and its legacy API` });
  }
  return rows;
}

const yamlString = (value: string): string => (/^[A-Za-z0-9._\/:-]+$/.test(value) && !/^[0-9.]+$/.test(value) ? value : JSON.stringify(value));

/** `config.yml` for a locally managed tunnel (`cloudflared tunnel --config <file> run`). */
export function cloudflaredConfig(options: { tunnel: string; credentialsFile: string; routes: IngressRoute[] }): string {
  const lines = ['# Written by moonpie-setup network. Moon-Pie runs: cloudflared tunnel --config <this file> run', `tunnel: ${yamlString(options.tunnel)}`, `credentials-file: ${yamlString(options.credentialsFile)}`, 'ingress:'];
  for (const route of options.routes) {
    lines.push(`  - hostname: ${yamlString(route.hostname)}`);
    if (route.path) lines.push(`    path: ${JSON.stringify(route.path)}`);
    lines.push(`    service: ${yamlString(route.service)}`);
  }
  lines.push('  - service: http_status:404', '');
  return lines.join('\n');
}

/** A Caddyfile: Caddy gets and renews Let's Encrypt certificates by itself once ports 80 and 443 reach it. */
export function caddyConfig(sites: { hostname: string; port: number }[], email?: string): string {
  const out: string[] = [];
  if (email) out.push('{', `    email ${email}`, '}', '');
  for (const site of sites) {
    out.push(
      `${site.hostname} {`,
      '    encode zstd gzip',
      '    request_body {',
      '        max_size 64MB          # inline images in chat requests',
      '    }',
      `    reverse_proxy 127.0.0.1:${site.port} {`,
      '        flush_interval -1      # token streaming (SSE)',
      '        transport http {',
      '            read_timeout 3600s  # long agent runs',
      '        }',
      '    }',
      '}',
      '',
    );
  }
  return out.join('\n');
}

/** An nginx site with a Let's Encrypt certificate from certbot (`sudo certbot --nginx -d <host>` or the webroot below). */
export function nginxConfig(hostname: string, port: number): string {
  return `# /etc/nginx/sites-available/moonpie  (then: sudo ln -s ../sites-available/moonpie /etc/nginx/sites-enabled/)
# Certificate: sudo certbot certonly --webroot -w /var/www/letsencrypt -d ${hostname}
server {
    listen 80;
    listen [::]:80;
    server_name ${hostname};
    location /.well-known/acme-challenge/ { root /var/www/letsencrypt; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    http2 on;
    server_name ${hostname};
    ssl_certificate     /etc/letsencrypt/live/${hostname}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${hostname}/privkey.pem;

    client_max_body_size 64m;                  # inline images in chat requests

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;  # WebSockets (agent sessions, remote workspace)
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;                      # token streaming (SSE)
        proxy_read_timeout 3600s;
    }
}

# In the http block (for example /etc/nginx/conf.d/moonpie-upgrade.conf):
# map $http_upgrade $connection_upgrade { default upgrade; '' close; }
`;
}

/** What to tell a person about DNS records and port forwarding for their own proxy. */
export function proxyDnsSteps(hostname: string, publicIp: string | null, lanIp: string | null): string[] {
  return [
    `At your DNS provider: an A record ${hostname} -> ${publicIp ?? '<your public IPv4 address>'}${publicIp?.includes(':') ? ' (AAAA, it is IPv6)' : ''}; an AAAA record too if you have IPv6.`,
    `On your router: forward TCP ports 80 and 443 to ${lanIp ?? 'this machine'} (port 80 is needed for the Let\'s Encrypt challenge and the redirect).`,
    'On this machine: `sudo ufw allow 80,443/tcp` when ufw is active.',
    'If your provider puts you behind CGNAT (your router\'s WAN address starts with 100.64-100.127, or differs from the public address), incoming connections cannot work: use a Cloudflare Tunnel or Tailscale Funnel instead.',
  ];
}

export function tailscaleCommands(port: number, funnel: boolean): string[] {
  return funnel ? [`sudo tailscale funnel --bg ${port}`, 'tailscale funnel status'] : [`sudo tailscale serve --bg ${port}`, 'tailscale serve status'];
}
