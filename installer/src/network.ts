import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ListenerConfig } from '@moonpie/shared';
import { run, type Runner } from './util.js';

export interface OpenSocket {
  proto: 'tcp' | 'udp';
  address: string;
  port: number;
  process: string | null;
  /** True for 0.0.0.0, :: and any non-loopback address. */
  exposed: boolean;
}

/** Parse `ss -H -lntup` (or `-lnt`). Works without root; process names then show for the caller's own sockets only. */
export function parseSs(text: string): OpenSocket[] {
  const sockets: OpenSocket[] = [];
  for (const line of text.split('\n')) {
    const cells = line.trim().split(/\s+/);
    if (cells.length < 5) continue;
    const proto = cells[0] === 'tcp' || cells[0] === 'udp' ? cells[0] : null;
    const local = cells[4];
    if (!proto || !local) continue;
    const split = local.lastIndexOf(':');
    const port = Number(local.slice(split + 1));
    if (!Number.isInteger(port)) continue;
    const address = local.slice(0, split).replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const name = /users:\(\("([^"]+)"/.exec(line)?.[1] ?? null;
    const loopback = address.startsWith('127.') || address === '::1';
    sockets.push({ proto, address, port, process: name, exposed: !loopback });
  }
  return sockets;
}

export async function listSockets(runner: Runner = run): Promise<OpenSocket[]> {
  const result = await runner('ss', ['-H', '-lntup'], { timeoutMs: 8000 });
  return result.ok ? parseSs(result.stdout) : [];
}

/** Sockets other programs hold open to the network. De-duplicated by port and address. */
export function exposedSockets(sockets: OpenSocket[], ownPorts: number[] = []): OpenSocket[] {
  const seen = new Set<string>();
  return sockets
    .filter((socket) => socket.exposed && !ownPorts.includes(socket.port))
    .filter((socket) => {
      const key = `${socket.proto}:${socket.port}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.port - b.port);
}

/** Does sshd accept passwords? `null` when it cannot be told (no sshd, unreadable config). */
export function sshPasswordAuth(configText: string | null): boolean | null {
  if (configText === null) return null;
  let value: boolean | null = null;
  for (const line of configText.split('\n')) {
    const match = /^\s*PasswordAuthentication\s+(yes|no)\b/i.exec(line);
    // sshd uses the first value it reads.
    if (match?.[1] && value === null) value = match[1].toLowerCase() === 'yes';
  }
  // OpenSSH's default is yes when nothing sets it.
  return value ?? true;
}

export function readSshdConfig(): string | null {
  const main = '/etc/ssh/sshd_config';
  if (!existsSync(main)) return null;
  const parts: string[] = [];
  try {
    const dropIns = '/etc/ssh/sshd_config.d';
    // `Include` sits at the top of the stock file, so drop-ins are read first.
    if (existsSync(dropIns)) for (const name of readdirSync(dropIns).sort()) if (name.endsWith('.conf')) parts.push(readFileSync(join(dropIns, name), 'utf8'));
    parts.push(readFileSync(main, 'utf8'));
  } catch {
    return parts.length > 0 ? parts.join('\n') : null;
  }
  return parts.join('\n');
}

/** ufw commands for a host that serves Moon-Pie. Returned, never run here. */
export function ufwCommands(listeners: ListenerConfig[], options: { lanCidr?: string | null; sshPort?: number } = {}): string[] {
  const commands = ['ufw default deny incoming', 'ufw default allow outgoing', `ufw allow ${options.sshPort ?? 22}/tcp comment 'SSH'`];
  for (const listener of listeners) {
    if (listener.host === '127.0.0.1' || listener.host === '::1' || listener.host === 'localhost') continue;
    commands.push(options.lanCidr ? `ufw allow from ${options.lanCidr} to any port ${listener.port} proto tcp comment 'Moon-Pie ${listener.name}'` : `ufw allow ${listener.port}/tcp comment 'Moon-Pie ${listener.name}'`);
  }
  commands.push('ufw --force enable', 'ufw status verbose');
  return commands;
}

export interface TunnelRow {
  hostname: string;
  path: string;
  service: string;
  note: string;
}

/** The Public Hostname rows to enter in the Cloudflare dashboard for a token-run (remotely managed) tunnel. */
export function tunnelTable(hostname: string, listeners: ListenerConfig[]): TunnelRow[] {
  const rows: TunnelRow[] = [];
  const publicApi = listeners.find((listener) => listener.profile === 'public-api');
  const full = listeners.find((listener) => listener.profile === 'full');
  const domain = hostname.split('.').slice(1).join('.');
  if (publicApi) rows.push({ hostname, path: '^/v1(/.*)?$', service: `http://127.0.0.1:${publicApi.port}`, note: 'API only: no UI and no admin routes can be reached. Keep this rule ABOVE the next one.' });
  if (full) rows.push({ hostname, path: '', service: `http://127.0.0.1:${full.port}`, note: publicApi ? 'Web UI behind the owner login. Leave this row out to publish the API only.' : 'Everything: web UI, admin API and /v1.' });
  for (const listener of listeners) {
    const kind = /^studio:(.+)$/.exec(listener.profile)?.[1];
    if (kind && domain) rows.push({ hostname: `${kind}.${domain}`, path: '', service: `http://127.0.0.1:${listener.port}`, note: `${kind} studio and its legacy API` });
  }
  return rows;
}

export function nginxSnippet(hostname: string, port: number): string {
  return `server {
    listen 443 ssl http2;
    server_name ${hostname};
    # ssl_certificate / ssl_certificate_key: from certbot or your own CA.

    client_max_body_size 64m;                 # inline images in chat requests

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;   # WebSockets (agent sessions, remote workspace)
        proxy_set_header Connection "upgrade";
        proxy_buffering off;                       # token streaming (SSE)
        proxy_read_timeout 3600s;
    }
}
`;
}

export function caddySnippet(hostname: string, port: number): string {
  return `${hostname} {
    reverse_proxy 127.0.0.1:${port} {
        flush_interval -1        # token streaming (SSE)
    }
    request_body {
        max_size 64MB
    }
}
`;
}
