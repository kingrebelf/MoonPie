import { execFile } from 'node:child_process';
import { resolve4, resolve6 } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { delimiter, join } from 'node:path';
import { accessSync, constants } from 'node:fs';
import { ROUTES, diagnoseNetwork, type HttpProbe, type NetworkProbes, type NetworkReport, type TailscaleState } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { minimalEnv } from '../supervisor/child.js';

/** IPv4 addresses of this machine's non-internal interfaces, then IPv6 (no link-local). */
export function lanAddresses(): string[] {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.internal) continue;
      if (item.family === 'IPv4') v4.push(item.address);
      else if (!item.address.toLowerCase().startsWith('fe80')) v6.push(item.address);
    }
  }
  return [...v4, ...v6];
}

/** GET with a time-out; TLS verified. Errors come back as their code (`CERT_HAS_EXPIRED`, `ECONNREFUSED`, ...). */
export async function httpProbe(url: string, timeoutMs: number): Promise<HttpProbe> {
  try {
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'moonpie-network-check' } });
    const body = (await response.text()).slice(0, 4096);
    return { status: response.status, body };
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    const code = cause?.code ?? (error as { name?: string }).name ?? null;
    return { error: cause?.message ?? (error as Error).message, code: code === 'TimeoutError' ? 'ETIMEDOUT' : code };
  }
}

export async function resolveProbe(host: string): Promise<{ addresses: string[]; error: string | null }> {
  const [v4, v6] = await Promise.allSettled([resolve4(host), resolve6(host)]);
  const addresses = [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])];
  const reason = v4.status === 'rejected' ? (v4.reason as { code?: string }).code ?? String(v4.reason) : null;
  return { addresses, error: addresses.length > 0 ? null : reason };
}

/** This machine's public address, from a plain-text echo service (Cloudflare's trace first, then ipify). */
export async function publicIpProbe(): Promise<string | null> {
  const trace = await httpProbe('https://1.1.1.1/cdn-cgi/trace', 5000);
  if (!('error' in trace)) {
    const ip = /^ip=(.+)$/m.exec(trace.body)?.[1]?.trim();
    if (ip) return ip;
  }
  const ipify = await httpProbe('https://api.ipify.org', 5000);
  return 'error' in ipify ? null : ipify.body.trim() || null;
}

function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // next
    }
  }
  return null;
}

const exec = (file: string, args: string[]): Promise<{ ok: boolean; stdout: string }> =>
  new Promise((done) => execFile(file, args, { timeout: 5000, env: minimalEnv() }, (error, stdout) => done({ ok: !error, stdout: String(stdout) })));

/** `tailscale status --json` and `tailscale serve status --json`, read only. */
export async function tailscaleProbe(): Promise<TailscaleState> {
  const binary = onPath('tailscale');
  if (!binary) return { installed: false, running: false, dns_name: null, serving: false, funnel: false };
  const status = await exec(binary, ['status', '--json']);
  let running = false;
  let dnsName: string | null = null;
  try {
    const parsed = JSON.parse(status.stdout) as { BackendState?: string; Self?: { DNSName?: string } };
    running = parsed.BackendState === 'Running';
    dnsName = parsed.Self?.DNSName?.replace(/\.$/, '') ?? null;
  } catch {
    // not logged in, or an old version
  }
  const serve = await exec(binary, ['serve', 'status', '--json']);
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

/** The checks behind Settings → Network. Slow (DNS and HTTPS round trips), so they run only when asked. */
export async function networkReport(ctx: AppContext, probes?: Partial<NetworkProbes>): Promise<NetworkReport> {
  const config = ctx.config.value;
  const settings = config.settings.network;
  const binary = config.settings.tunnel.binary;
  const all: NetworkProbes = {
    resolve: resolveProbe,
    publicIp: publicIpProbe,
    http: httpProbe,
    cloudflared: async () => {
      const status = await ctx.tunnel.status();
      const installed = binary.includes('/') ? (() => { try { accessSync(binary, constants.X_OK); return true; } catch { return false; } })() : onPath(binary) !== null;
      const running = status.service !== null && status.service.state !== 'stopped' && status.service.state !== 'failed';
      return { installed, running, connections: status.connections };
    },
    tailscale: tailscaleProbe,
    ...probes,
  };
  return diagnoseNetwork({ mode: settings.mode, listeners: config.listeners, public_urls: settings.public_urls, lan_addresses: lanAddresses() }, all);
}

export function networkRoutes(ctx: AppContext): RouteDef[] {
  return [{ method: 'GET', path: ROUTES.systemNetwork, profiles: ADMIN_PROFILES, auth: { scope: 'admin' }, handler: () => networkReport(ctx) }];
}
