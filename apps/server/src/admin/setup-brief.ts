/**
 * The "AI setup brief": what a coding agent needs to know about THIS install to take it from "works on the LAN" to
 * "properly online" (docs/AI-SETUP-BRIEF.md is the long-form guide it points to).
 *
 * Two halves:
 * - `gatherSetupFacts` reads the install without changing anything (config.json, the database read-only, which
 *   secret files exist, the desktop downloads folder, the doctor) and, when asked, probes the listeners on loopback.
 * - `buildSetupBrief` turns those facts into Markdown, a checklist and the next step. Pure, so it is tested with
 *   hand-made facts.
 *
 * Redaction is by allow-list: `SetupFacts` holds only fields picked one by one (booleans, counts, host names, ports,
 * origins of URLs), never a config object or a database row. The one free text that passes through (the doctor's
 * findings) goes through `scrubText`, and the finished Markdown through `guardKnownSecrets`, which blanks the content
 * of every plain-text secret file should it appear anyway.
 */
import { normalizeHostMap } from '../http/server.js';
import { accessSync, constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isHostname, type Config, type NetworkMode, type SetupBriefResponse, type SetupCheckItem } from '@moonpie/shared';
import { pathsFor, resolveHome } from '../config/paths.js';
import { validateConfig } from '../config/store.js';
import { runDoctor, type DoctorReport } from '../doctor.js';
import { describeArtifact, isFeedFile } from './downloads.js';

// ---------------------------------------------------------------------------------------------------------------
// Facts: everything the brief may say, and nothing else.

export interface ListenerFact {
  name: string;
  host: string;
  port: number;
  profile: string;
  /** `/health` answered as Moon-Pie on loopback; null when not probed. */
  answering: boolean | null;
  /** public-api only: `GET /` answered with an HTML page (the web UI must never be there); null when not probed. */
  serves_ui: boolean | null;
  /** full only: `GET /api/v1/models` without a key answered 401 (the alias the web UI uses exists); null when not probed. */
  api_v1_alias: boolean | null;
}

export interface IngressFact {
  hostname: string | null;
  path: string | null;
  service: string;
}

export interface SetupFacts {
  generated_at: string;
  version: string;
  node: string;
  /** Data directory, with the user's home shortened to `~`. */
  home: string;
  config: { found: boolean; valid: boolean; error: string | null };
  listeners: ListenerFact[];
  /** `hosts`: Host header -> profile (only entries whose key is a plausible host name). */
  hosts: { host: string; profile: string }[];
  network: { mode: NetworkMode; public_urls: string[] };
  tunnel: {
    enabled: boolean;
    binary_found: boolean;
    /** `config_file` (locally managed), `token` (secrets/tunnel-token) or `none`. */
    kind: 'config_file' | 'token' | 'none';
    config_file_exists: boolean | null;
    /** Rows of the locally managed config.yml (or as cloudflared reports them); null when unknown. */
    ingress: IngressFact[] | null;
    /** Edge connections; null when unknown (not running, or not probed). */
    connections: number | null;
    running: boolean | null;
  };
  cors_origins: string[];
  /** `settings.network.trusted_proxies`. */
  trusted_proxies: string[];
  cookie_secure: string;
  downloads: { dir_set: boolean; dir_exists: boolean; installers: number; feed: boolean };
  mail: { enabled: boolean; host_set: boolean; password_set: boolean; base_url: string | null };
  channels: { public_base_url: string | null; connectors: { platform: string; enabled: boolean; webhook: boolean }[] };
  owner: { exists: boolean; totp: boolean; must_change_password: boolean; recovery_email: boolean } | null;
  users: { owner: number; operator: number; viewer: number } | null;
  keys: { enabled: number; admin: number; unrestricted: number } | null;
  setup_complete: boolean | null;
  doctor: { exit_code: number; ok: number; warn: { what: string; detail: string }[]; fail: { what: string; detail: string }[] } | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Sanitising helpers.

const HOME_DIR = homedir();

/** `/home/me/x` -> `~/x`. */
export function shortenHome(text: string): string {
  return HOME_DIR && HOME_DIR !== '/' ? text.split(HOME_DIR).join('~') : text;
}

/**
 * Make a free text safe to show: no credentials in URLs, no query strings or fragments (where tokens travel), no
 * long token-like strings, the home directory as `~`.
 */
export function scrubText(text: string): string {
  return shortenHome(
    text
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1')
      .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#][^\s,;)]*/gi, '$1')
      .replace(/\b(bearer|token|password|passwd|secret|key|authorization)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]')
      .replace(/[A-Za-z0-9_+=-]{24,}/g, (word) => (/[0-9]/.test(word) && /[A-Za-z]/.test(word) ? '[redacted]' : word)),
  ).slice(0, 400);
}

/** Scheme, host and port of a URL; null for anything that is not http(s). Drops credentials, path, query, fragment. */
export function originOnly(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!isHostname(url.hostname) && !/^[0-9.]+$/.test(url.hostname) && url.hostname !== 'localhost' && !url.hostname.startsWith('[')) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const SAFE_SERVICE = /^(https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}|http_status:\d{3})\/?$/;
const SAFE_PATH = /^[\w^$.*+?()|[\]/\\-]{0,120}$/;

function ingressFact(hostname: unknown, path: unknown, service: unknown): IngressFact {
  const host = typeof hostname === 'string' && hostname ? (isHostname(hostname) ? hostname.toLowerCase() : '(not a host name)') : null;
  const p = typeof path === 'string' && path ? (SAFE_PATH.test(path) ? path : '(path rule)') : null;
  const s = typeof service === 'string' && SAFE_SERVICE.test(service.trim()) ? service.trim() : '(another service)';
  return { hostname: host, path: p, service: s };
}

/** The ingress rows of a cloudflared config.yml (hostname, path, service only). Minimal: the file `moonpie-setup network` writes. */
export function parseIngress(yaml: string): IngressFact[] {
  const rows: IngressFact[] = [];
  let current: Record<string, string> | null = null;
  let inIngress = false;
  const unquote = (value: string): string => {
    const trimmed = value.trim().replace(/\s+#.*$/, '');
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.startsWith("'") ? trimmed.slice(1, -1) : trimmed;
  };
  const flush = (): void => {
    if (current) rows.push(ingressFact(current.hostname, current.path, current.service));
    current = null;
  };
  for (const raw of yaml.split(/\r?\n/)) {
    if (/^\S/.test(raw)) {
      flush();
      inIngress = /^ingress\s*:/.test(raw);
      continue;
    }
    if (!inIngress) continue;
    const item = /^\s*-\s+(\w[\w-]*)\s*:\s*(.*)$/.exec(raw);
    const field = /^\s+(\w[\w-]*)\s*:\s*(.*)$/.exec(raw);
    if (item) {
      flush();
      current = { [item[1]!]: unquote(item[2]!) };
    } else if (field && current) current[field[1]!] = unquote(field[2]!);
  }
  flush();
  return rows;
}

/** Blank the content of every plain-text secret file, should one appear in the text after all. Defence in depth. */
export function guardKnownSecrets(text: string, home: string): string {
  const dir = pathsFor(home).secrets;
  let out = text;
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    try {
      const file = join(dir, name);
      if (!statSync(file).isFile() || statSync(file).size > 65_536) continue;
      const value = readFileSync(file, 'utf8').trim();
      if (value.length >= 8 && out.includes(value)) out = out.split(value).join('[redacted]');
      for (const line of value.split(/\r?\n/)) {
        const part = line.trim();
        if (part.length >= 12 && out.includes(part)) out = out.split(part).join('[redacted]');
      }
    } catch {
      // unreadable: nothing to guard against
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Gathering (read-only).

function onPath(name: string): boolean {
  const candidates = isAbsolute(name) || name.includes('/') ? [name] : (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, name));
  return candidates.some((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

function openReadOnly(file: string): DatabaseSync {
  return existsSync(`${file}-wal`) ? new DatabaseSync(file, { readOnly: true }) : new DatabaseSync(`file:${encodeURI(file)}?immutable=1`, { readOnly: true });
}

const loopbackOf = (host: string): string => (host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);

async function probe(url: string, timeoutMs = 1500, maxChars = 2048): Promise<{ status: number; type: string; body: string } | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual', headers: { 'user-agent': 'moonpie-setup-brief' } });
    return { status: response.status, type: response.headers.get('content-type') ?? '', body: (await response.text()).slice(0, maxChars) };
  } catch {
    return null;
  }
}

async function probeListener(listener: Config['listeners'][number]): Promise<Pick<ListenerFact, 'answering' | 'serves_ui' | 'api_v1_alias'>> {
  const base = `http://${loopbackOf(listener.host)}:${listener.port}`;
  const health = await probe(`${base}/health`);
  const answering = health !== null && health.status === 200 && /"service"\s*:\s*"moonpie"/.test(health.body);
  let servesUi: boolean | null = null;
  let alias: boolean | null = null;
  if (answering && listener.profile === 'public-api') {
    const root = await probe(`${base}/`);
    servesUi = root !== null && root.status === 200 && /text\/html/i.test(root.type);
  }
  if (answering && listener.profile === 'full') {
    const models = await probe(`${base}/api/v1/models`);
    alias = models !== null && models.status === 401;
  }
  return { answering, serves_ui: servesUi, api_v1_alias: alias };
}

export interface GatherOptions {
  home?: string;
  version: string;
  /** Probe the listeners on loopback (default true). */
  probe?: boolean;
  /** Run the doctor (default true); a report already made can be handed in instead. */
  doctor?: boolean | DoctorReport;
  /** What a running server knows better than the files: the tunnel child's state and the ingress cloudflared reports. */
  live?: { tunnel?: { running: boolean; connections: number | null }; ingress?: IngressFact[] | null };
  now?: Date;
}

export async function gatherSetupFacts(options: GatherOptions): Promise<SetupFacts> {
  const paths = pathsFor(resolveHome(options.home));
  const configFound = existsSync(paths.config);
  let config: Config;
  let raw: Record<string, unknown> = {};
  let valid = true;
  let error: string | null = null;
  try {
    raw = configFound ? (JSON.parse(readFileSync(paths.config, 'utf8')) as Record<string, unknown>) : {};
    config = validateConfig(raw);
  } catch (caught) {
    valid = false;
    error = scrubText(caught instanceof Error ? caught.message : String(caught));
    config = validateConfig({});
  }
  const settings = config.settings;
  const secretExists = (name: string): boolean => {
    try {
      return statSync(join(paths.secrets, name)).size > 0;
    } catch {
      return false;
    }
  };

  // Listeners, probed on loopback.
  const listeners: ListenerFact[] = [];
  for (const listener of config.listeners) {
    const probed = options.probe === false ? { answering: null, serves_ui: null, api_v1_alias: null } : await probeListener(listener);
    listeners.push({ name: /^[\w.-]{1,40}$/.test(listener.name) ? listener.name : 'listener', host: listener.host, port: listener.port, profile: listener.profile, ...probed });
  }

  // Tunnel.
  const configFile = settings.tunnel.config_file;
  const configFileExists = configFile ? existsSync(configFile) : null;
  let ingress: IngressFact[] | null = null;
  if (configFile && configFileExists) {
    try {
      ingress = parseIngress(readFileSync(configFile, 'utf8'));
    } catch {
      ingress = null;
    }
  }
  if ((!ingress || ingress.length === 0) && options.live?.ingress) ingress = options.live.ingress.map((row) => ingressFact(row.hostname, row.path, row.service));
  let connections: number | null = options.live?.tunnel?.connections ?? null;
  let running: boolean | null = options.live?.tunnel?.running ?? null;
  // From outside the server: Moon-Pie runs cloudflared as its own child, so with the server down ours is down too,
  // and whatever answers on the metrics port then is somebody else's cloudflared (the doctor warns about that).
  const serverUp = listeners.some((listener) => listener.profile === 'full' && listener.answering);
  if (!options.live?.tunnel && settings.tunnel.enabled && options.probe !== false && !serverUp) running = false;
  else if (!options.live?.tunnel && settings.tunnel.enabled && options.probe !== false) {
    const ready = await probe(`http://127.0.0.1:${settings.tunnel.metrics_port}/ready`);
    if (ready) {
      try {
        const parsed = JSON.parse(ready.body) as { readyConnections?: unknown };
        connections = typeof parsed.readyConnections === 'number' ? parsed.readyConnections : null;
      } catch {
        connections = null;
      }
      running = true;
      // A token tunnel's routes live in the Cloudflare account; cloudflared reports what it received.
      if (!ingress || ingress.length === 0) {
        const reported = await probe(`http://127.0.0.1:${settings.tunnel.metrics_port}/config`, 3000, 1_000_000);
        try {
          const parsed = reported ? (JSON.parse(reported.body) as { config?: { ingress?: unknown } }) : null;
          const rules = Array.isArray(parsed?.config?.ingress) ? (parsed.config.ingress as Record<string, unknown>[]) : null;
          if (rules) ingress = rules.filter((rule) => rule && typeof rule === 'object').map((rule) => ingressFact(rule.hostname, rule.path, rule.service));
        } catch {
          // not cloudflared's answer
        }
      }
    } else running = false;
  }

  // Desktop downloads.
  const dir = config.web.downloads_dir;
  let installers = 0;
  let feed = false;
  const dirExists = dir ? existsSync(dir) : false;
  if (dir && dirExists) {
    try {
      for (const name of readdirSync(dir)) {
        if (/^latest(-[a-z0-9]+)?\.yml$/i.test(name)) feed = true;
        else if (!isFeedFile(name) && describeArtifact(name)) installers += 1;
      }
    } catch {
      // unreadable: reported as empty
    }
  }

  // Chat connectors (config + the database below).
  const channelsRaw = (raw.channels ?? {}) as Record<string, unknown>;
  const publicBase = typeof channelsRaw.public_base_url === 'string' && channelsRaw.public_base_url ? originOnly(channelsRaw.public_base_url) : null;
  const connectors: SetupFacts['channels']['connectors'] = [];

  // The database, read-only.
  let owner: SetupFacts['owner'] = null;
  let users: SetupFacts['users'] = null;
  let keys: SetupFacts['keys'] = null;
  let setupComplete: boolean | null = null;
  if (existsSync(paths.dbFile)) {
    let db: DatabaseSync | null = null;
    try {
      db = openReadOnly(paths.dbFile);
      const columns = new Set((db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).map((column) => column.name));
      if (columns.size > 0) {
        const extra = `${columns.has('must_change_password') ? 'must_change_password' : '0 AS must_change_password'}, ${columns.has('email') ? '(email IS NOT NULL) AS has_email' : '0 AS has_email'}`;
        const row = db.prepare(`SELECT totp_enabled, ${extra} FROM users WHERE role = 'owner' AND disabled = 0 ORDER BY created_at LIMIT 1`).get() as { totp_enabled: number; must_change_password: number; has_email: number } | undefined;
        owner = row ? { exists: true, totp: row.totp_enabled === 1, must_change_password: row.must_change_password === 1, recovery_email: row.has_email === 1 } : { exists: false, totp: false, must_change_password: false, recovery_email: false };
        const counts = { owner: 0, operator: 0, viewer: 0 };
        for (const item of db.prepare('SELECT role, COUNT(*) AS n FROM users WHERE disabled = 0 GROUP BY role').all() as { role: string; n: number }[]) {
          if (item.role === 'owner' || item.role === 'operator' || item.role === 'viewer') counts[item.role] = item.n;
        }
        users = counts;
      }
      try {
        const now = Date.now() / 1000;
        const rows = db.prepare('SELECT scopes, ip_allow, expires_at FROM api_keys WHERE enabled = 1').all() as { scopes: string; ip_allow: string; expires_at: number | null }[];
        const live = rows.filter((row) => row.expires_at === null || row.expires_at > now);
        const parse = (text: string): unknown[] => {
          try {
            const value = JSON.parse(text) as unknown;
            return Array.isArray(value) ? value : [];
          } catch {
            return [];
          }
        };
        keys = { enabled: live.length, admin: live.filter((row) => parse(row.scopes).includes('admin')).length, unrestricted: live.filter((row) => parse(row.ip_allow).length === 0).length };
      } catch {
        keys = null;
      }
      try {
        const setting = db.prepare("SELECT value FROM settings WHERE key = 'setup_complete'").get() as { value: string } | undefined;
        setupComplete = setting?.value === '1';
      } catch {
        setupComplete = null;
      }
      try {
        for (const row of db.prepare('SELECT platform, enabled, options FROM channel_connectors').all() as { platform: string; enabled: number; options: string }[]) {
          let webhook = false;
          try {
            webhook = (JSON.parse(row.options) as { mode?: unknown }).mode === 'webhook';
          } catch {
            webhook = false;
          }
          connectors.push({ platform: /^[a-z]{1,20}$/.test(row.platform) ? row.platform : 'other', enabled: row.enabled === 1, webhook });
        }
      } catch {
        // no chat connectors table
      }
    } catch {
      // unreadable database: the doctor says why
    } finally {
      db?.close();
    }
  }

  // The doctor (read-only). Only its levels, titles and scrubbed details are kept.
  let doctor: SetupFacts['doctor'] = null;
  if (options.doctor !== false) {
    const report = typeof options.doctor === 'object' ? options.doctor : await runDoctor({ home: paths.home, network: options.probe !== false });
    // "Port in use" is the doctor's way of seeing a running server; with the server answering it is no finding.
    const serving = listeners.some((listener) => listener.answering);
    const pick = (level: 'warn' | 'fail') => report.findings.filter((finding) => finding.level === level && !(serving && finding.detail.startsWith('in use'))).map((finding) => ({ what: scrubText(finding.what), detail: scrubText(finding.detail) }));
    doctor = { exit_code: report.exitCode, ok: report.findings.filter((finding) => finding.level === 'ok').length, warn: pick('warn'), fail: pick('fail') };
  }

  return {
    generated_at: (options.now ?? new Date()).toISOString(),
    version: options.version.replace(/[^\w.+-]/g, '').slice(0, 40),
    node: process.version,
    home: shortenHome(paths.home),
    config: { found: configFound, valid, error },
    listeners,
    hosts: Object.entries(normalizeHostMap(config.hosts)).filter(([host]) => isHostname(host) || host === 'localhost').map(([host, profile]) => ({ host, profile })),
    network: { mode: settings.network.mode, public_urls: settings.network.public_urls.map((url) => originOnly(url) ?? '(not an http(s) address)') },
    tunnel: {
      enabled: settings.tunnel.enabled,
      binary_found: onPath(settings.tunnel.binary),
      kind: configFile ? 'config_file' : secretExists('tunnel-token') ? 'token' : 'none',
      config_file_exists: configFileExists,
      ingress,
      connections,
      running,
    },
    cors_origins: settings.cors.origins.map((origin) => (origin === '*' ? '*' : originOnly(origin) ?? '(not an origin)')),
    trusted_proxies: [...settings.network.trusted_proxies],
    cookie_secure: settings.auth.cookie_secure,
    downloads: { dir_set: dir !== null, dir_exists: dirExists, installers, feed },
    mail: { enabled: settings.mail.enabled, host_set: settings.mail.host !== '', password_set: secretExists('smtp-password'), base_url: settings.mail.base_url ? originOnly(settings.mail.base_url) : null },
    channels: { public_base_url: publicBase, connectors },
    owner,
    users,
    keys,
    setup_complete: setupComplete,
    doctor,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The brief.

const TUNNEL_MODES: readonly NetworkMode[] = ['cloudflare', 'cloudflare-token'];
const wide = (host: string): boolean => host === '0.0.0.0' || host === '::';
const portOf = (service: string): number | null => {
  const match = /:(\d{1,5})\/?$/.exec(service);
  return match ? Number(match[1]) : null;
};

/** The checklist, in the order an agent should work through it. */
export function setupChecklist(facts: SetupFacts): SetupCheckItem[] {
  const items: SetupCheckItem[] = [];
  const add = (item: Omit<SetupCheckItem, 'fix' | 'ask_human'> & { fix?: string | null; ask_human?: boolean }): void => void items.push({ fix: null, ask_human: false, ...item });
  // A tunnel that runs while the mode still says `local` (an install set up by hand): judge it as the tunnel it is.
  const declared = facts.network.mode;
  const mode: NetworkMode = declared === 'local' && facts.tunnel.enabled ? (facts.tunnel.kind === 'config_file' ? 'cloudflare' : 'cloudflare-token') : declared;
  const online = mode !== 'local';
  const ingressHosts = [...new Set((facts.tunnel.ingress ?? []).map((row) => row.hostname).filter((host): host is string => host !== null && isHostname(host)))];
  const full = facts.listeners.find((listener) => listener.profile === 'full');
  const api = facts.listeners.find((listener) => listener.profile === 'public-api');
  const port = full?.port ?? 7700;

  add(facts.config.valid
    ? { id: 'config', status: 'ok', title: 'config.json', detail: facts.config.found ? 'present and valid' : 'not written yet (defaults in use)' }
    : { id: 'config', status: 'todo', title: 'config.json', detail: `invalid: ${facts.config.error ?? 'see the doctor'}`, fix: 'Run `moonpie-server doctor` and fix what it names. Edit config.json only for what Settings and `moonpie-setup` cannot change; keep a copy first.' });

  if (!full) add({ id: 'server', status: 'todo', title: 'Main listener', detail: 'no listener with profile `full`', fix: 'Add one (Settings → Listeners, or re-run `moonpie-setup`), then restart the server.' });
  else if (full.answering === null) add({ id: 'server', status: 'n/a', title: 'Moon-Pie answers locally', detail: 'not probed' });
  else add(full.answering
    ? { id: 'server', status: 'ok', title: 'Moon-Pie answers locally', detail: `http://127.0.0.1:${full.port}/health answers` }
    : { id: 'server', status: 'todo', title: 'Moon-Pie answers locally', detail: `nothing answers on port ${full.port}`, fix: 'Start it: `systemctl --user start moonpie-server` (or `moonpie-server start`). Its log: <data>/logs/server.log.' });

  if (facts.owner === null) add({ id: 'owner', status: 'n/a', title: 'Owner account', detail: 'no database yet' });
  else if (!facts.owner.exists || facts.setup_complete === false) add({ id: 'owner', status: 'todo', title: 'Owner account', detail: facts.owner.exists ? 'first-run setup is not finished' : 'no owner yet', fix: 'The human creates it: open the web UI and follow the setup page, or `moonpie-server create-owner --username <name>` (it prompts for the password). Never put the password in chat.', ask_human: true });
  else add({ id: 'owner', status: 'ok', title: 'Owner account', detail: 'present, setup finished' });

  if (facts.owner?.exists) {
    add(facts.owner.must_change_password
      ? { id: 'owner-password', status: 'todo', title: 'Owner password', detail: 'still the one handed out by the installer', fix: 'The human signs in and chooses their own password (the UI asks for it at once).', ask_human: true }
      : { id: 'owner-password', status: 'ok', title: 'Owner password', detail: 'chosen by the owner' });
    add(facts.owner.totp
      ? { id: 'owner-2fa', status: 'ok', title: 'Owner two-factor sign-in', detail: 'on' }
      : { id: 'owner-2fa', status: online ? 'todo' : 'warn', title: 'Owner two-factor sign-in', detail: 'off', fix: 'The human turns it on before the web UI is reachable from outside: Settings → Account → Two-factor (an authenticator app on their phone). Keep the backup codes offline.', ask_human: true });
    add(facts.owner.recovery_email
      ? { id: 'recovery-email', status: 'ok', title: 'Recovery email', detail: 'verified' }
      : { id: 'recovery-email', status: 'warn', title: 'Recovery email', detail: 'none', fix: 'Optional: set up outgoing mail (Settings → Mail; the SMTP password via `moonpie-server mail-password`, typed by the human) and add a verified recovery email (Settings → Account).', ask_human: true });
  }

  if (facts.doctor) {
    const first = facts.doctor.fail[0];
    add(first
      ? { id: 'doctor', status: 'todo', title: 'moonpie-server doctor', detail: `${facts.doctor.fail.length} problem(s); first: ${first.what}${first.detail ? `: ${first.detail}` : ''}`, fix: 'Run `moonpie-server doctor` and fix each FAIL line.' }
      : { id: 'doctor', status: facts.doctor.warn.length > 0 ? 'warn' : 'ok', title: 'moonpie-server doctor', detail: `no problems${facts.doctor.warn.length > 0 ? ` (${facts.doctor.warn.length} warning(s))` : ''}` });
  }

  add(online && declared !== mode
    ? { id: 'goal', status: 'warn', title: 'Way online chosen', detail: `a Cloudflare Tunnel is enabled, but settings.network.mode is still local`, fix: `Set settings.network.mode to ${mode} and public_urls to the public address(es) in Settings → Network, so the checks (\`moonpie-setup network --check\`, Settings → Network) test them.` }
    : online
    ? { id: 'goal', status: 'ok', title: 'Way online chosen', detail: `settings.network.mode = ${mode}` }
    : { id: 'goal', status: 'todo', title: 'Way online chosen', detail: 'LAN only (settings.network.mode = local)', fix: 'Ask the human which goal they want: stay LAN-only, Tailscale (private, no domain), a Cloudflare Tunnel with their own domain (recommended for public access; no open ports), or their own Caddy/nginx with Let\'s Encrypt (needs a public IP and router port forwarding). Then run `moonpie-setup network`.', ask_human: true });

  if (!online) add({ id: 'public-api', status: 'n/a', title: 'API-only listener', detail: api ? `${api.host}:${api.port}` : 'none (not needed on the LAN)' });
  else if (!api) add({ id: 'public-api', status: 'warn', title: 'API-only listener', detail: 'none: public /v1 traffic reaches the full listener (web UI and admin API)', fix: `Add {"name":"api","host":"127.0.0.1","port":${port + 1},"profile":"public-api"} in Settings → Listeners (restart needed), then route ^/v1 of the public host name to it.` });
  else if (api.serves_ui) add({ id: 'public-api', status: 'todo', title: 'API-only listener', detail: `${api.host}:${api.port} answers / with an HTML page`, fix: 'The listener must have profile public-api; check config.json listeners and restart.' });
  else add({ id: 'public-api', status: 'ok', title: 'API-only listener', detail: `${api.host}:${api.port} (public-api)${api.serves_ui === false ? ', serves no UI' : ''}` });

  const open = facts.listeners.filter((listener) => wide(listener.host));
  if (online && mode !== 'tailscale' && open.length > 0) add({ id: 'loopback', status: 'warn', title: 'Listeners on loopback', detail: `${open.map((listener) => `${listener.name} (${listener.profile}) on ${listener.host}:${listener.port}`).join(', ')} listen on every interface`, fix: 'With a tunnel or a proxy on this machine nothing needs to listen on 0.0.0.0: set the host to 127.0.0.1 (Settings → Listeners, restart), unless the human wants LAN access too; then firewall the port to the LAN (`sudo ufw allow from 192.168.0.0/16 to any port <port> proto tcp`).' });
  else add({ id: 'loopback', status: 'ok', title: 'Listener binds', detail: facts.listeners.map((listener) => `${listener.name} ${listener.host}:${listener.port}`).join(', ') || 'none' });

  if (!online) add({ id: 'public-url', status: 'n/a', title: 'Public address', detail: 'not online' });
  else if (facts.network.public_urls.length === 0) add({ id: 'public-url', status: 'todo', title: 'Public address', detail: 'settings.network.public_urls is empty', fix: `Set it to the address people will use (${ingressHosts.length > 0 ? ingressHosts.map((host) => `https://${host}`).join(', ') : 'https://ai.example.com'}) in Settings → Network; \`moonpie-setup network\` does it.` });
  else if (facts.network.public_urls.some((url) => !url.startsWith('https://'))) add({ id: 'public-url', status: 'warn', title: 'Public address', detail: facts.network.public_urls.join(', '), fix: 'Public addresses should be https://. Cloudflare and Tailscale give HTTPS by themselves; a reverse proxy needs a Let\'s Encrypt certificate.' });
  else add({ id: 'public-url', status: 'ok', title: 'Public address', detail: facts.network.public_urls.join(', ') });

  if (!TUNNEL_MODES.includes(mode)) add({ id: 'tunnel', status: 'n/a', title: 'Cloudflare Tunnel', detail: facts.tunnel.enabled ? 'enabled, but the mode is not a tunnel mode' : 'not used' });
  else {
    const missing: string[] = [];
    if (!facts.tunnel.binary_found) missing.push('cloudflared is not installed');
    if (!facts.tunnel.enabled) missing.push('settings.tunnel.enabled is false');
    if (mode === 'cloudflare' && facts.tunnel.kind !== 'config_file') missing.push('settings.tunnel.config_file is not set');
    if (facts.tunnel.config_file_exists === false) missing.push('settings.tunnel.config_file names a file that does not exist');
    if (mode === 'cloudflare-token' && facts.tunnel.kind === 'none') missing.push('no token in secrets/tunnel-token');
    add(missing.length === 0
      ? { id: 'tunnel', status: 'ok', title: 'Cloudflare Tunnel', detail: `${facts.tunnel.kind === 'config_file' ? 'locally managed (config.yml)' : 'token'}, enabled, cloudflared installed` }
      : { id: 'tunnel', status: 'todo', title: 'Cloudflare Tunnel', detail: missing.join('; '), fix: mode === 'cloudflare' ? 'Run `moonpie-setup network` → "Cloudflare Tunnel, set up for me". It needs the human once, to open the Cloudflare login link in a browser.' : 'The human pastes the token at `moonpie-setup network` → "Cloudflare Tunnel with a token" (never in chat); it lands in secrets/tunnel-token.', ask_human: true });
    if (facts.tunnel.running === null) add({ id: 'tunnel-up', status: 'n/a', title: 'Tunnel connected', detail: 'not probed' });
    else add(facts.tunnel.running && (facts.tunnel.connections ?? 0) > 0
      ? { id: 'tunnel-up', status: 'ok', title: 'Tunnel connected', detail: `${facts.tunnel.connections} edge connection(s)` }
      : { id: 'tunnel-up', status: 'todo', title: 'Tunnel connected', detail: facts.tunnel.running ? 'cloudflared runs with no edge connection' : 'cloudflared is not running for Moon-Pie', fix: 'Settings → Tunnel → Start tunnel (or `POST /api/tunnel/start`). Moon-Pie runs cloudflared as its own child; do not start a second one by hand. Log: <data>/logs/cloudflared.log.' });

    // Routing: each public host name -> ^/v1 to public-api (when there is one), everything else to full.
    const rows = facts.tunnel.ingress;
    const declaredHosts = facts.network.public_urls.map((url) => { try { return new URL(url).hostname; } catch { return null; } }).filter((host): host is string => Boolean(host));
    // Without declared addresses: every host name of the tunnel that reaches the full or the API-only listener (studio host names have their own listeners).
    const hostsWanted = declaredHosts.length > 0 ? declaredHosts : ingressHosts.filter((host) => (rows ?? []).some((row) => row.hostname === host && (portOf(row.service) === port || (api !== undefined && portOf(row.service) === api.port))));
    if (!rows || rows.length === 0) {
      add({ id: 'routing', status: 'warn', title: 'Tunnel routing', detail: mode === 'cloudflare-token' ? 'managed in the Cloudflare dashboard; cloudflared did not report it' : 'no ingress rows found', fix: `Expected rows per host name, in this order: \`^/v1(/.*)?$\` → http://127.0.0.1:${api?.port ?? '<public-api port>'} (only with an API-only listener), then everything → http://127.0.0.1:${port}. ${mode === 'cloudflare-token' ? 'The human enters them as Public Hostnames in the Cloudflare dashboard.' : 'Re-run `moonpie-setup network` to write them.'}`, ask_human: mode === 'cloudflare-token' });
    } else {
      const problems: string[] = [];
      for (const host of hostsWanted) {
        const mine = rows.filter((row) => row.hostname === host);
        const catchAll = mine.findIndex((row) => !row.path);
        if (catchAll < 0) problems.push(`${host} has no catch-all row`);
        else if (portOf(mine[catchAll]!.service) !== port) problems.push(`${host} sends everything to ${mine[catchAll]!.service}, not the full listener (port ${port})`);
        if (api) {
          const v1 = mine.findIndex((row) => row.path !== null && row.path.startsWith('^/v1'));
          if (v1 < 0) problems.push(`${host}: no ^/v1 row to the API-only listener (optional, but the reference setup has it)`);
          else if (portOf(mine[v1]!.service) !== api.port) problems.push(`${host}: ^/v1 goes to ${mine[v1]!.service}, not port ${api.port}`);
          else if (catchAll >= 0 && v1 > catchAll) problems.push(`${host}: the ^/v1 row comes after the catch-all, so it never matches`);
        }
      }
      for (const row of rows) if (row.service === '(another service)') problems.push(`${row.hostname ?? '(catch-all)'} goes to a service that is not on loopback`);
      if (rows.length > 0 && rows[rows.length - 1]!.hostname !== null) problems.push('the last row should be the catch-all `service: http_status:404`');
      add(problems.length === 0
        ? { id: 'routing', status: 'ok', title: 'Tunnel routing', detail: `${rows.length} row(s); ^/v1 → public-api, the rest → full` }
        : { id: 'routing', status: 'warn', title: 'Tunnel routing', detail: problems.join('; '), fix: mode === 'cloudflare' ? 'Re-run `moonpie-setup network` (it rewrites config.yml), then restart the tunnel (Settings → Tunnel).' : 'The human fixes the Public Hostnames in the Cloudflare dashboard.', ask_human: mode === 'cloudflare-token' });
    }
  }

  if (full?.api_v1_alias === false) add({ id: 'api-alias', status: 'warn', title: '/api/v1 on the full listener', detail: 'GET /api/v1/models did not answer 401 without a key', fix: 'The web UI calls /api/v1; check that this is a current Moon-Pie build.' });

  add(online && facts.cookie_secure === 'never'
    ? { id: 'cookie', status: 'warn', title: 'Session cookie Secure', detail: 'settings.auth.cookie_secure = never', fix: 'Set it to auto (Settings → Security): Secure whenever the request came over HTTPS.' }
    : { id: 'cookie', status: 'ok', title: 'Session cookie Secure', detail: `settings.auth.cookie_secure = ${facts.cookie_secure}` });

  const localProxy = facts.trusted_proxies.some((entry) => entry !== 'tunnel');
  if (facts.network.mode === 'reverse-proxy' || facts.network.mode === 'tailscale') {
    add(localProxy
      ? { id: 'trusted-proxies', status: 'ok', title: 'Client addresses behind the proxy', detail: `trusted proxies: ${facts.trusted_proxies.join(', ')}` }
      : { id: 'trusted-proxies', status: 'warn', title: 'Client addresses behind the proxy', detail: 'settings.network.trusted_proxies does not list the proxy, so every visitor looks like 127.0.0.1 and shares one rate limit', fix: 'Add the proxy\'s address (127.0.0.1 and ::1 for a proxy on this machine) to settings.network.trusted_proxies.' });
  }

  add(facts.cors_origins.includes('*')
    ? { id: 'cors', status: 'warn', title: 'CORS', detail: 'settings.cors.origins allows any origin (keys only, never cookies)', fix: 'Leave it empty unless a browser app on another origin needs the API; then list that exact origin.' }
    : { id: 'cors', status: 'ok', title: 'CORS', detail: facts.cors_origins.length > 0 ? facts.cors_origins.join(', ') : 'same origin only' });

  if (!facts.mail.enabled) add({ id: 'mail-url', status: 'n/a', title: 'Links in emails', detail: 'outgoing mail is off' });
  else add(online && !facts.mail.base_url
    ? { id: 'mail-url', status: 'warn', title: 'Links in emails', detail: 'settings.mail.base_url is empty', fix: 'Set it to the public address (https://ai.example.com) in Settings → Mail.' }
    : { id: 'mail-url', status: 'ok', title: 'Links in emails', detail: facts.mail.base_url ?? 'no public address needed' });

  if (!facts.downloads.dir_set || !facts.downloads.dir_exists || facts.downloads.installers === 0) add({ id: 'downloads', status: 'todo', title: 'Desktop app downloads', detail: !facts.downloads.dir_set ? 'web.downloads_dir is not set' : !facts.downloads.dir_exists ? 'web.downloads_dir does not exist' : 'no installers in web.downloads_dir', fix: '`moonpie-setup update-desktop` fetches the installers of this version (or `--source build` builds the Linux ones here); they are served at <server>/downloads.' });
  else add(facts.downloads.feed
    ? { id: 'downloads', status: 'ok', title: 'Desktop app downloads', detail: `${facts.downloads.installers} installer(s) and the update feed at /downloads` }
    : { id: 'downloads', status: 'warn', title: 'Desktop app downloads', detail: `${facts.downloads.installers} installer(s), no update feed (latest*.yml)`, fix: 'Publish with `moonpie-server publish-desktop --dir <release folder>` or `moonpie-setup update-desktop`, which bring latest*.yml along so installed apps update from this server.' });

  const webhooks = facts.channels.connectors.filter((connector) => connector.enabled && connector.webhook);
  if (facts.channels.connectors.length === 0) add({ id: 'bots', status: 'n/a', title: 'Chat bots', detail: 'none set up (Telegram, Discord, Slack and Matrix need no public address)' });
  else add(webhooks.length > 0 && !(facts.channels.public_base_url ?? '').startsWith('https://')
    ? { id: 'bots', status: 'todo', title: 'Chat bots', detail: `${webhooks.length} Telegram connector(s) in webhook mode without an https channels.public_base_url`, fix: 'Set channels.public_base_url to the public https address (Settings → Channels), or switch the connector back to polling (nothing exposed).' }
    : { id: 'bots', status: 'ok', title: 'Chat bots', detail: `${facts.channels.connectors.length} connector(s)${webhooks.length > 0 ? `, ${webhooks.length} via webhook` : ', all outbound (no public address needed)'}` });

  if (facts.keys) add(facts.keys.admin > 0
    ? { id: 'keys', status: 'warn', title: 'API keys', detail: `${facts.keys.enabled} active, ${facts.keys.admin} with the admin scope`, fix: 'Give each client only the scopes it needs (Keys page); an admin key reaches everything the owner can. Do not create keys for yourself without asking.', ask_human: true }
    : { id: 'keys', status: 'ok', title: 'API keys', detail: `${facts.keys.enabled} active, none with admin` });

  return items;
}

const MARK: Record<SetupCheckItem['status'], string> = { ok: '✔', todo: '✘', warn: '!', 'n/a': '–' };

/** The guide shipped with this build (docs/AI-SETUP-BRIEF.md), or null when the docs are not on this machine. */
export function readGuide(): string | null {
  for (const candidate of [resolve(import.meta.dirname, '../../../../docs/AI-SETUP-BRIEF.md'), resolve(import.meta.dirname, '../../../docs/AI-SETUP-BRIEF.md')]) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // next
    }
  }
  return null;
}

export const BRIEF_HEADER = `# Moon-Pie: AI setup brief

You are a coding agent asked to help with this Moon-Pie install. Moon-Pie is a self-hosted AI server (LLM, image,
3D, sound and video generation) with a web UI, an OpenAI/Anthropic-compatible API, API keys and a desktop app.

**Read first:** \`docs/AI-SETUP-BRIEF.md\` in the Moon-Pie checkout (the long guide: architecture, every way online,
step by step, verification, rollback). If you only have this page, ask the human for that file.

**Rules that are not negotiable**

- Never ask for, print, log or paste a password, API key, tunnel token, TOTP code or secret, and never read
  \`<data>/secrets/\`. When one is needed, the human types it into Moon-Pie's own prompt or UI.
- Ask the human before: buying or transferring a domain, changing DNS at a registrar, opening or forwarding router
  ports, anything that costs money, creating accounts, installing system packages, and restarting the server.
- Never expose the \`full\` listener (web UI + admin API) to the internet unless the owner has their own password and
  two-factor sign-in on. Public \`/v1\` traffic belongs on the \`public-api\` listener.
- Prefer Moon-Pie's own tools (\`moonpie-setup network\`, Settings in the web UI, \`PATCH /api/settings\`,
  \`moonpie-server doctor\`) over hand-editing files. Before any edit of config.json, copy it.
- After every step: verify (the checks in the guide), and know how to roll it back.

The state below was generated on this machine and is sanitised: no keys, tokens, passwords or TOTP secrets.
Regenerate it after each step: \`moonpie-server setup-brief\`.`;

export function buildSetupBrief(facts: SetupFacts, options: { guide?: string | null } = {}): SetupBriefResponse {
  const checklist = setupChecklist(facts);
  const next = checklist.find((item) => item.status === 'todo') ?? checklist.find((item) => item.status === 'warn') ?? null;
  const yes = (value: boolean | null): string => (value === null ? 'unknown' : value ? 'yes' : 'no');
  const lines: string[] = [BRIEF_HEADER, '', '## This install now', ''];
  lines.push(`- Generated: ${facts.generated_at} · Moon-Pie ${facts.version} · Node ${facts.node}`);
  lines.push(`- Data directory: \`${facts.home}\` (config: \`${facts.home}/config.json\`, logs: \`${facts.home}/logs/\`)`);
  lines.push(`- config.json: ${facts.config.found ? (facts.config.valid ? 'valid' : 'INVALID') : 'not written yet'}`);
  lines.push(`- Way online (settings.network.mode): **${facts.network.mode}**; public addresses: ${facts.network.public_urls.length > 0 ? facts.network.public_urls.join(', ') : 'none'}`);
  lines.push('', '| Listener | Bind | Profile | Answers /health | Notes |', '|---|---|---|---|---|');
  for (const listener of facts.listeners) {
    const notes = [listener.serves_ui === false ? 'no UI (good)' : listener.serves_ui ? 'SERVES THE UI' : '', listener.api_v1_alias ? '/api/v1 alias present' : ''].filter(Boolean).join(', ');
    lines.push(`| ${listener.name} | ${listener.host}:${listener.port} | ${listener.profile} | ${yes(listener.answering)} | ${notes} |`);
  }
  lines.push('');
  lines.push(`- \`hosts\` map: ${facts.hosts.length > 0 ? facts.hosts.map((entry) => `${entry.host} → ${entry.profile}`).join(', ') : 'empty'}`);
  lines.push(`- Tunnel: ${facts.tunnel.enabled ? 'enabled' : 'disabled'}; kind ${facts.tunnel.kind}${facts.tunnel.config_file_exists === false ? ' (config file MISSING)' : ''}; cloudflared installed: ${yes(facts.tunnel.binary_found)}; running: ${yes(facts.tunnel.running)}${facts.tunnel.connections !== null ? `, ${facts.tunnel.connections} connection(s)` : ''}`);
  if (facts.tunnel.ingress && facts.tunnel.ingress.length > 0) {
    lines.push('', '| Ingress host name | Path | Service |', '|---|---|---|');
    for (const row of facts.tunnel.ingress) lines.push(`| ${row.hostname ?? '(catch-all)'} | ${row.path ? `\`${row.path.replace(/\|/g, '\\|')}\`` : ''} | ${row.service} |`);
    lines.push('');
  }
  lines.push(`- Session cookie Secure: ${facts.cookie_secure}; CORS origins: ${facts.cors_origins.length > 0 ? facts.cors_origins.join(', ') : 'same origin only'}`);
  lines.push(`- Client IP: X-Forwarded-For / CF-Connecting-IP are believed only from settings.network.trusted_proxies = ${facts.trusted_proxies.length > 0 ? facts.trusted_proxies.join(', ') : '(nobody)'} (\`tunnel\` = Moon-Pie's own cloudflared)`);
  lines.push(`- Desktop downloads: ${facts.downloads.dir_set ? `${facts.downloads.installers} installer(s), update feed ${facts.downloads.feed ? 'present' : 'missing'}` : 'not published'}`);
  lines.push(`- Outgoing mail: ${facts.mail.enabled ? `on (SMTP host ${facts.mail.host_set ? 'set' : 'missing'}, password ${facts.mail.password_set ? 'stored' : 'missing'}, link base ${facts.mail.base_url ?? 'unset'})` : 'off'}`);
  lines.push(`- Chat bots: ${facts.channels.connectors.length > 0 ? facts.channels.connectors.map((connector) => `${connector.platform}${connector.webhook ? ' (webhook)' : ''}${connector.enabled ? '' : ' (off)'}`).join(', ') : 'none'}${facts.channels.public_base_url ? `; channels.public_base_url ${facts.channels.public_base_url}` : ''}`);
  if (facts.owner) lines.push(`- Owner: ${facts.owner.exists ? `present; own password ${facts.owner.must_change_password ? 'NO' : 'yes'}; two-factor ${facts.owner.totp ? 'on' : 'OFF'}; recovery email ${facts.owner.recovery_email ? 'yes' : 'no'}` : 'none yet'}${facts.users ? ` · users: ${facts.users.owner} owner, ${facts.users.operator} operator, ${facts.users.viewer} viewer` : ''}`);
  if (facts.keys) lines.push(`- API keys: ${facts.keys.enabled} active, ${facts.keys.admin} with admin scope, ${facts.keys.unrestricted} without an IP allow-list`);
  if (facts.doctor) {
    lines.push(`- \`moonpie-server doctor\`: exit ${facts.doctor.exit_code}; ${facts.doctor.ok} ok, ${facts.doctor.warn.length} warning(s), ${facts.doctor.fail.length} problem(s)`);
    for (const finding of facts.doctor.fail) lines.push(`  - FAIL ${finding.what}${finding.detail ? `: ${finding.detail}` : ''}`);
    for (const finding of facts.doctor.warn) lines.push(`  - WARN ${finding.what}${finding.detail ? `: ${finding.detail}` : ''}`);
  }
  lines.push('', '## Checklist', '', '✔ done · ✘ to do · ! worth a look · – does not apply · (ask) needs the human', '');
  for (const item of checklist) {
    lines.push(`- ${MARK[item.status]} **${item.title}**: ${item.detail}${item.ask_human && item.status !== 'ok' && item.status !== 'n/a' ? ' (ask)' : ''}`);
    if (item.fix && item.status !== 'ok' && item.status !== 'n/a') lines.push(`  → ${item.fix}`);
  }
  lines.push('', '## Next recommended step', '');
  lines.push(next ? `**${next.title}**: ${next.fix ?? next.detail}${next.ask_human ? '\n\nThis step needs the human: explain it and wait for their answer.' : ''}` : 'Nothing left: everything checks out. Run the verification in docs/AI-SETUP-BRIEF.md once more from outside the network.');
  if (options.guide) lines.push('', '---', '', options.guide.trim());
  return { generated_at: facts.generated_at, version: facts.version, markdown: `${lines.join('\n')}\n`, checklist, next_step: next };
}
