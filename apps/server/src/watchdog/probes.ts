import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { connect } from 'node:tls';
import { dirname, join } from 'node:path';
import type { MonitorSnapshot, WatchdogConfig, WatchdogStatus, WatchdogTunnelProbe } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import type { Row } from '../db/database.js';
import { recentLog } from '../logging.js';
import { writeSetting } from '../monitor/lifetime.js';
import { errorMessage } from '../util/misc.js';
import { guardedFetch } from '../util/ssrf.js';
import { LogTail, ORIGIN_RE, TIMEOUT_RE, parseCloudflaredLine, parsePrometheus, scrubLine, tailFile, type CloudflaredLogLine } from './cloudflared.js';
import { InterfaceRate, defaultInterface, interfaceBytes, realNetProcFs, topConnectionOwners, type NetProcFs } from './net.js';
import { CHILD_ENV } from '../monitor/exec.js';

/** Everything the probes reach outside the process. Tests replace any of these. */
export interface ProbeDeps {
  /** Epoch seconds. */
  now?: () => number;
  /** Fetch a public URL through the internet; the HTTP status, or a throw when nothing answered. */
  fetchPublic?: (url: string, timeoutMs: number) => Promise<number>;
  /** Fetch a loopback URL as text (cloudflared metrics, the listeners' /health). */
  fetchLocal?: (url: string, timeoutMs: number) => Promise<{ status: number; text: string }>;
  procfs?: NetProcFs;
  selfPid?: number;
  /** Kernel log lines with NVIDIA Xid errors of the last 15 minutes (`journalctl -k`), or null when not readable. */
  journal?: () => Promise<string | null>;
  /** The certificate a public host serves. */
  peerCert?: (host: string) => Promise<{ expires_at: number; subject: string | null } | null>;
  /** The cloudflared log file (default: settings or logs/cloudflared.log). */
  cloudflaredLog?: string;
}

export interface JobStreak {
  model: string;
  kind: string;
  streak: number;
  last_error: string | null;
  last_at: number;
}

export interface ModelFailure {
  model: string;
  reason: string | null;
  failures: number;
  log_file: string | null;
  /** The line of the model's log that names what went wrong. */
  evidence: string | null;
  cause: string | null;
  action: string | null;
}

/** Statuses the Cloudflare edge answers with when it cannot reach the origin through the tunnel. */
export const EDGE_ERRORS = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

/** Known causes in a model or worker log, most specific first. */
export const LOG_CAUSES: { re: RegExp; best?: RegExp; cause: string; action: string }[] = [
  {
    re: /cudaMalloc failed: out of memory|CUDA out of memory|CUDA error: out of memory|failed to allocate .* buffer|OutOfMemoryError/i,
    best: /out of memory|OutOfMemoryError/i,
    cause: 'Not enough free GPU memory to load it (cudaMalloc out of memory).',
    action: 'Free VRAM on its GPUs (unload or unpin other models, stop foreign GPU processes), or lower its context size, parallel slots or quantization in Models; then load it again.',
  },
  {
    re: /error loading model|failed to load model|invalid magic|unknown model architecture|gguf_init_from_file/i,
    cause: 'The model file could not be loaded (damaged, incomplete or an architecture this llama.cpp does not support).',
    action: 'Check the file in Models (size and checksum), download it again, or update llama.cpp.',
  },
  { re: /No such file or directory|cannot open|not found/i, cause: 'A file the model needs is missing.', action: 'Check the model\'s path in Models; the disk may not be mounted.' },
  { re: /address already in use|bind failed/i, cause: 'Its port was taken by another process.', action: 'Find what holds the port (ss -ltnp) and stop it, or restart the model.' },
  { re: /\bKilled\b|oom-kill|Out of memory: Killed process/i, cause: 'The host ran out of RAM and the kernel killed it.', action: 'Free host RAM (preloaded models, other programs) or lower the RAM budget in Settings → Pool.' },
];

export function explainLog(lines: readonly string[]): { cause: string; action: string; evidence: string } | null {
  for (const known of LOG_CAUSES) {
    const hits = lines.filter((line) => known.re.test(line));
    const hit = hits.findLast((line) => known.best?.test(line) ?? false) ?? hits.at(-1);
    if (hit) return { cause: known.cause, action: known.action, evidence: scrubLine(hit.trim()) };
  }
  return null;
}

const defaultFetchPublic = async (url: string, timeoutMs: number): Promise<number> => (await guardedFetch(url, { maxBytes: 4096, timeoutMs, maxRedirects: 2, headers: { 'user-agent': 'MoonPie-Watchdog/1.0', 'cache-control': 'no-cache' } })).status;

const defaultFetchLocal = async (url: string, timeoutMs: number): Promise<{ status: number; text: string }> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, text: (await response.text()).slice(0, 2_000_000) };
};

const defaultJournal = (): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('journalctl', ['-k', '--since=-15min', '--no-pager', '-q', '-o', 'short-unix', '-g', 'NVRM: Xid'], { timeout: 5000, maxBuffer: 1024 * 1024, env: CHILD_ENV }, (error, stdout, stderr) => {
      // Without the systemd-journal (or adm) group the kernel messages are simply not there: that is "unreadable".
      if (/insufficient permissions|not seeing messages|No journal files/i.test(String(stderr))) return resolve(null);
      if (!error) return resolve(String(stdout));
      // `-g` with no match exits 1 with nothing printed: no Xid.
      const code = (error as { code?: unknown }).code;
      resolve(code === 1 ? String(stdout ?? '') : null);
    });
  });

const defaultPeerCert = (host: string): Promise<{ expires_at: number; subject: string | null } | null> =>
  new Promise((resolve) => {
    const socket = connect({ host, port: 443, servername: host, timeout: 8000 }, () => {
      const cert = socket.getPeerCertificate();
      socket.end();
      const expires = cert?.valid_to ? Date.parse(cert.valid_to) / 1000 : NaN;
      resolve(Number.isFinite(expires) ? { expires_at: expires, subject: typeof cert.subject?.CN === 'string' ? cert.subject.CN : host } : null);
    });
    socket.on('error', () => resolve(null));
    socket.on('timeout', () => {
      socket.destroy();
      resolve(null);
    });
  });

/** Parse `journalctl -o short-unix` Xid lines: `1764446400.123 host kernel: NVRM: Xid (PCI:0000:3b:00): 79, ...`. */
export function parseXid(text: string): { gpu: string | null; code: number; at: number; line: string }[] {
  const out: { gpu: string | null; code: number; at: number; line: string }[] = [];
  for (const line of text.split('\n')) {
    const match = /^(\d+(?:\.\d+)?)\s.*NVRM: Xid \(([^)]*)\): (\d+)/.exec(line);
    if (match) out.push({ at: Number(match[1]), gpu: (match[2] as string).replace(/^PCI:/, '') || null, code: Number(match[3]), line: scrubLine(line.slice(line.indexOf('NVRM:'))) });
  }
  return out;
}

/** Xid codes that mean the GPU or its memory is failing rather than a program misbehaving (13, 31, 43 are usually software). */
export const SERIOUS_XID = new Set([48, 61, 62, 63, 64, 74, 79, 92, 94, 95, 119, 120, 140]);

/**
 * The watchdog's own measurements, refreshed every `watchdog.interval_s`. Rules (rules.ts) read them on the monitor's
 * slow tick; nothing here throws.
 */
export class WatchdogProbes {
  readonly now: () => number;
  private readonly fetchPublic: NonNullable<ProbeDeps['fetchPublic']>;
  private readonly fetchLocal: NonNullable<ProbeDeps['fetchLocal']>;
  private readonly procfs: NetProcFs;
  private readonly selfPid: number;
  private readonly journal: NonNullable<ProbeDeps['journal']>;
  private readonly peerCert: NonNullable<ProbeDeps['peerCert']>;
  private readonly cfLog: LogTail;
  private readonly rate = new InterfaceRate();
  private running = false;
  private lastSlow = 0;
  private lastTop = 0;
  private lastErrors: { at: number; errors: number } | null = null;
  private journalReadable = true;

  lastRunAt: number | null = null;
  /** The snapshot the alert engine evaluated last (set by the first watchdog rule). */
  seen: Omit<MonitorSnapshot, 'alerts'> | null = null;
  public: WatchdogStatus['probes']['public'] = [];
  tunnel: WatchdogTunnelProbe | null = null;
  /** Recent cloudflared log lines (last 15 minutes, at most 2000), for excerpts and rates. */
  cloudflaredLines: CloudflaredLogLine[] = [];
  network: WatchdogStatus['probes']['network'] = null;
  /** When the line was last seen saturated, and what used it then. */
  lastSaturation: { at: number; rx_pct: number; top: NonNullable<WatchdogStatus['probes']['network']>['top'] } | null = null;
  listeners: { name: string; url: string; ok: boolean; ms: number | null; error: string | null }[] = [];
  db: WatchdogStatus['probes']['db'] = { ok: true, ms: null, errors_5m: 0, last_error: null };
  certs: WatchdogStatus['probes']['certs'] = [];
  xid: WatchdogStatus['probes']['xid'] = [];
  jobStreaks: JobStreak[] = [];
  /** /proc/pressure/memory "full avg60": % of the last minute all tasks stalled on memory; null when unknown. */
  memoryPressure: number | null = null;
  /** Per model: the explanation found in its log, refreshed while it is failing. */
  modelCauses = new Map<string, { at: number; explained: ReturnType<typeof explainLog>; log_file: string | null; tail: string[] }>();

  constructor(
    private readonly ctx: AppContext,
    private readonly config: () => WatchdogConfig,
    private readonly snapshot: () => MonitorSnapshot | null,
    deps: ProbeDeps = {},
  ) {
    this.now = deps.now ?? (() => Date.now() / 1000);
    this.fetchPublic = deps.fetchPublic ?? defaultFetchPublic;
    this.fetchLocal = deps.fetchLocal ?? defaultFetchLocal;
    this.procfs = deps.procfs ?? realNetProcFs;
    this.selfPid = deps.selfPid ?? process.pid;
    this.journal = deps.journal ?? defaultJournal;
    this.peerCert = deps.peerCert ?? defaultPeerCert;
    this.cfLog = new LogTail(() => deps.cloudflaredLog ?? this.config().tunnel.log_file ?? join(ctx.paths.logs, 'cloudflared.log'));
  }

  /** One round of every probe. A round still running when the next is due is not started again. */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const cfg = this.config();
      const now = this.now();
      this.probeNetwork(cfg, now);
      const pressure = /full avg10=[\d.]+ avg60=([\d.]+)/.exec(this.procfs.read('/proc/pressure/memory') ?? '');
      this.memoryPressure = pressure ? Number(pressure[1]) : null;
      this.probeDb(now);
      this.probeJobs(cfg, now);
      this.probeModels();
      await Promise.all([this.probeTunnel(cfg, now), this.probePublic(cfg, now), this.probeListeners(now)]);
      if (now - this.lastSlow >= 300 || this.lastSlow === 0) {
        this.lastSlow = now;
        await Promise.all([this.probeCerts(cfg, now), cfg.gpu.xid ? this.probeXid(now) : Promise.resolve()]);
      }
      this.lastRunAt = now;
    } catch (error) {
      this.ctx.log.warn({ error: errorMessage(error) }, 'watchdog probe round failed');
    } finally {
      this.running = false;
    }
  }

  // ---- public address --------------------------------------------------------------------------------------

  /** URLs checked end to end: `watchdog.public.urls`, else every tunnel hostname while the tunnel is on. */
  publicUrls(cfg: WatchdogConfig): string[] {
    if (cfg.public.urls.length) return cfg.public.urls;
    if (!this.ctx.config.settings.tunnel.enabled) return [];
    const path = cfg.public.path.startsWith('/') ? cfg.public.path : `/${cfg.public.path}`;
    const hostnames = (this.snapshot()?.tunnel.hostnames ?? []).map((entry) => entry.hostname).filter((name) => !name.startsWith('*'));
    return [...new Set(hostnames)].map((hostname) => `https://${hostname}${path}`);
  }

  private async probePublic(cfg: WatchdogConfig, now: number): Promise<void> {
    if (!cfg.public.enabled) {
      this.public = [];
      return;
    }
    const urls = this.publicUrls(cfg);
    const previous = new Map(this.public.map((entry) => [entry.url, entry]));
    this.public = await Promise.all(
      urls.map(async (url) => {
        const before = previous.get(url);
        const started = performance.now();
        let status: number | null = null;
        let error: string | null = null;
        try {
          status = await this.fetchPublic(url, cfg.public.timeout_s * 1000);
          if (EDGE_ERRORS.has(status)) error = `Cloudflare answered ${status}: the edge cannot reach this server through the tunnel`;
        } catch (failure) {
          error = errorMessage(failure).slice(0, 300);
        }
        const ok = error === null;
        return { url, ok, status, ms: Math.round(performance.now() - started), failures_in_row: ok ? 0 : (before?.failures_in_row ?? 0) + 1, checked_at: now, error };
      }),
    );
  }

  // ---- cloudflared ------------------------------------------------------------------------------------------

  private async probeTunnel(cfg: WatchdogConfig, now: number): Promise<void> {
    // The log is read whatever the metrics say: it is where the reasons are.
    for (const raw of this.cfLog.read()) this.cloudflaredLines.push(parseCloudflaredLine(raw, now));
    const horizon = now - 900;
    let drop = 0;
    while (drop < this.cloudflaredLines.length && (this.cloudflaredLines[drop] as CloudflaredLogLine).time < horizon) drop += 1;
    if (drop) this.cloudflaredLines.splice(0, drop);
    if (this.cloudflaredLines.length > 2000) this.cloudflaredLines.splice(0, this.cloudflaredLines.length - 2000);

    const settings = this.ctx.config.settings.tunnel;
    if (!settings.enabled) {
      this.tunnel = null;
      return;
    }
    const window = this.cloudflaredLines.filter((line) => line.time >= now - 120);
    const timeouts = window.filter((line) => TIMEOUT_RE.test(line.text)).length;
    const lastError = [...this.cloudflaredLines].reverse().find((line) => line.level === 'ERR' || TIMEOUT_RE.test(line.text) || ORIGIN_RE.test(line.text));
    let ha: number | null = null;
    let errorsPerMin: number | null = null;
    let metricsOk = false;
    try {
      const response = await this.fetchLocal(`http://127.0.0.1:${settings.metrics_port}/metrics`, 3000);
      if (response.status === 200) {
        const metrics = parsePrometheus(response.text);
        metricsOk = true;
        ha = metrics.get('cloudflared_tunnel_ha_connections') ?? null;
        const errors = metrics.get('cloudflared_tunnel_request_errors');
        if (errors !== undefined) {
          const last = this.lastErrors;
          if (last && now > last.at && errors >= last.errors) errorsPerMin = Math.round(((errors - last.errors) / (now - last.at)) * 60 * 10) / 10;
          this.lastErrors = { at: now, errors };
        }
      }
    } catch {
      metricsOk = false;
    }
    this.tunnel = {
      metrics_ok: metricsOk,
      ha_connections: ha,
      errors_per_min: errorsPerMin,
      timeouts_per_min: Math.round((timeouts / 2) * 10) / 10,
      last_error: lastError ? scrubLine(lastError.text).slice(0, 300) : null,
    };
    void cfg;
  }

  // ---- network ----------------------------------------------------------------------------------------------

  private probeNetwork(cfg: WatchdogConfig, now: number): void {
    if (!cfg.network.enabled) {
      this.network = null;
      return;
    }
    const iface = cfg.network.interface ?? defaultInterface(this.procfs.read('/proc/net/route'));
    const lineDown = cfg.network.line_down_mb_s * 1_000_000;
    if (!iface) {
      this.network = { interface: null, rx_bps: null, tx_bps: null, line_down_bps: lineDown, rx_pct: null, top: [] };
      return;
    }
    const rates = this.rate.update(now, interfaceBytes(this.procfs.read('/proc/net/dev'), iface));
    const rxPct = rates ? Math.round((rates.rx_bps / lineDown) * 1000) / 10 : null;
    const txPct = rates && cfg.network.line_up_mb_s ? Math.round((rates.tx_bps / (cfg.network.line_up_mb_s * 1_000_000)) * 1000) / 10 : null;
    const busy = Math.max(rxPct ?? 0, txPct ?? 0) >= cfg.network.saturation_pct * 0.8;
    let top = this.network?.top ?? [];
    if (busy && now - this.lastTop >= 30) {
      this.lastTop = now;
      try {
        top = topConnectionOwners(this.procfs, this.selfPid);
      } catch {
        top = [];
      }
    } else if (!busy) top = [];
    this.network = { interface: iface, rx_bps: rates ? Math.round(rates.rx_bps) : null, tx_bps: rates ? Math.round(rates.tx_bps) : null, line_down_bps: lineDown, rx_pct: rxPct, top };
    if (busy) this.lastSaturation = { at: now, rx_pct: Math.max(rxPct ?? 0, txPct ?? 0), top };
  }

  /** Upload share of the line, when an upload capacity is set. */
  txPct(cfg: WatchdogConfig): number | null {
    if (!this.network?.tx_bps || !cfg.network.line_up_mb_s) return null;
    return Math.round((this.network.tx_bps / (cfg.network.line_up_mb_s * 1_000_000)) * 1000) / 10;
  }

  // ---- local services ---------------------------------------------------------------------------------------

  private async probeListeners(now: number): Promise<void> {
    void now;
    const seen = new Set<string>();
    const targets = this.ctx.listeners
      .map((listener) => ({ name: listener.name, url: `http://${listener.host === '0.0.0.0' || listener.host === '::' ? '127.0.0.1' : listener.host.includes(':') ? `[${listener.host}]` : listener.host}:${listener.port}/health` }))
      .filter((target) => (seen.has(target.url) ? false : (seen.add(target.url), true)));
    this.listeners = await Promise.all(
      targets.map(async (target) => {
        const started = performance.now();
        try {
          const response = await this.fetchLocal(target.url, 5000);
          // Any answer means the listener and the event loop work; a 5xx means the server says it is not healthy.
          const ok = response.status < 500;
          return { ...target, ok, ms: Math.round(performance.now() - started), error: ok ? null : `answered ${response.status}` };
        } catch (error) {
          return { ...target, ok: false, ms: null, error: errorMessage(error).slice(0, 200) };
        }
      }),
    );
  }

  // ---- database ---------------------------------------------------------------------------------------------

  private probeDb(now: number): void {
    const started = performance.now();
    let lastError: string | null = null;
    try {
      // A read and a small write: a full disk, a locked or read-only file and a broken page all show up here.
      this.ctx.db.get('SELECT count(*) AS n FROM settings');
      writeSetting(this.ctx.db, 'watchdog.heartbeat', { at: now }, now);
    } catch (error) {
      lastError = errorMessage(error).slice(0, 300);
    }
    const ms = Math.round(performance.now() - started);
    const dbLines = recentLog().lines.filter((line) => line.level >= 50 && line.time >= now - 300 && /sqlite|database|SQLITE_|disk I\/O|readonly/i.test(`${line.msg} ${line.fields.error ?? ''}`));
    this.db = { ok: lastError === null, ms, errors_5m: dbLines.length, last_error: lastError ?? (dbLines.length ? `${dbLines.at(-1)?.msg}: ${dbLines.at(-1)?.fields.error ?? ''}`.slice(0, 300) : null) };
  }

  // ---- generator jobs ---------------------------------------------------------------------------------------

  private probeJobs(cfg: WatchdogConfig, now: number): void {
    const since = now - cfg.jobs.window_min * 60;
    try {
      const rows = this.ctx.db.all<Row & { model: string; kind: string; state: string; error_message: string | null; finished_at: number }>(
        `SELECT model, kind, state, error_message, finished_at FROM jobs
         WHERE state IN ('succeeded','failed') AND created_at >= ? AND finished_at >= ? ORDER BY finished_at DESC LIMIT 5000`,
        since - 86400,
        since,
      );
      const streaks = new Map<string, JobStreak & { done: boolean }>();
      for (const row of rows) {
        let entry = streaks.get(row.model);
        if (!entry) {
          entry = { model: row.model, kind: row.kind, streak: 0, last_error: null, last_at: row.finished_at, done: false };
          streaks.set(row.model, entry);
        }
        if (entry.done) continue;
        if (row.state === 'failed') {
          entry.streak += 1;
          entry.last_error ??= row.error_message ? scrubLine(row.error_message).slice(0, 300) : null;
        } else entry.done = true;
      }
      this.jobStreaks = [...streaks.values()].filter((entry) => entry.streak > 0).map(({ done: _done, ...rest }) => rest);
    } catch {
      this.jobStreaks = [];
    }
  }

  // ---- model load failures ----------------------------------------------------------------------------------

  /** Models that cannot be served: the pool's unhealthy ones and LLM replicas that failed, each with its log's reason. */
  modelFailures(snapshot: MonitorSnapshot | Omit<MonitorSnapshot, 'alerts'> | null): ModelFailure[] {
    const out = new Map<string, ModelFailure>();
    for (const model of snapshot?.pool.unhealthy_models ?? []) {
      // A model backing off after one failed load retries by itself: report it from the second failure on (the pool
      // marks it unhealthy at `load_retry.max_failures`), or at once when its replica failed for good (below).
      if (model.failures < 2) continue;
      out.set(model.model, { model: model.model, reason: model.reason, failures: model.failures, log_file: null, evidence: null, cause: null, action: null });
    }
    for (const replica of this.ctx.replicas.listReplicas()) {
      if (replica.state !== 'failed') continue;
      const entry = out.get(replica.model) ?? { model: replica.model, reason: replica.last_error, failures: 1, log_file: null, evidence: null, cause: null, action: null };
      entry.reason ??= replica.last_error;
      out.set(replica.model, entry);
    }
    for (const entry of out.values()) {
      const known = this.causeOf(entry.model);
      entry.log_file = known.log_file;
      entry.evidence = known.explained?.evidence ?? null;
      entry.cause = known.explained?.cause ?? null;
      entry.action = known.explained?.action ?? null;
    }
    return [...out.values()];
  }

  serviceLogFile(id: string): string | null {
    return this.ctx.supervisor.list().find((service) => service.id === id)?.log_file ?? null;
  }

  /** The log file a model's (or worker's) process wrote last. */
  logFileOf(model: string): string | null {
    const candidates: { file: string; mtime: number }[] = [];
    for (const service of this.ctx.supervisor.list()) {
      if (!service.log_file) continue;
      if (service.id === model || service.id.startsWith(`llm-${model}-`) || service.id.startsWith(`${model}@`) || service.id.startsWith(`worker-${model}-`)) {
        try {
          candidates.push({ file: service.log_file, mtime: statSync(service.log_file).mtimeMs });
        } catch {
          // gone
        }
      }
    }
    if (!candidates.length) {
      try {
        for (const name of readdirSync(this.ctx.paths.logs)) {
          if (!name.startsWith(`llm-${model}-`) && !name.startsWith(`worker-${model}-`)) continue;
          const file = join(this.ctx.paths.logs, name);
          candidates.push({ file, mtime: statSync(file).mtimeMs });
        }
      } catch {
        // no log directory
      }
    }
    return candidates.sort((a, b) => b.mtime - a.mtime)[0]?.file ?? null;
  }

  /** What a failing model's log says (read at most once a minute per model; a 256 KiB tail). */
  causeOf(model: string): { at: number; explained: ReturnType<typeof explainLog>; log_file: string | null; tail: string[] } {
    const now = this.now();
    const known = this.modelCauses.get(model);
    if (known && now - known.at < 60) return known;
    const file = this.logFileOf(model);
    const tail = file ? tailFile(file, 200) : [];
    const entry = { at: now, explained: explainLog(tail), log_file: file, tail: tail.slice(-60).map(scrubLine) };
    this.modelCauses.set(model, entry);
    return entry;
  }

  private probeModels(): void {
    // Forget models that recovered; `modelFailures` reads the others' logs on demand.
    const failing = new Set(this.modelFailures(this.snapshot()).map((entry) => entry.model));
    for (const model of this.modelCauses.keys()) if (!failing.has(model)) this.modelCauses.delete(model);
  }

  // ---- certificates -----------------------------------------------------------------------------------------

  private async probeCerts(cfg: WatchdogConfig, now: number): Promise<void> {
    const certs: WatchdogStatus['probes']['certs'] = [];
    const files = [...cfg.expiry.cert_files];
    // A locally managed tunnel's origin certificate (cloudflared login) sits beside its config or in ~/.cloudflared.
    const tunnelConfig = this.ctx.config.settings.tunnel.config_file;
    if (tunnelConfig) {
      for (const candidate of [join(dirname(tunnelConfig), 'cert.pem'), join(process.env.HOME ?? '', '.cloudflared', 'cert.pem')]) if (existsSync(candidate)) files.push(candidate);
    }
    for (const file of [...new Set(files)]) {
      try {
        // Only the first CERTIFICATE block is parsed; nothing of the file is kept or shown.
        const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(readFileSync(file, 'utf8'))?.[0];
        if (!pem) continue;
        const cert = new X509Certificate(pem);
        const expires = Date.parse(cert.validTo) / 1000;
        certs.push({ source: file, subject: /CN=([^\n,]+)/.exec(cert.subject)?.[1] ?? null, expires_at: expires, days_left: Math.floor((expires - now) / 86400) });
      } catch {
        // unreadable or not a certificate
      }
    }
    if (cfg.public.enabled) {
      const hosts = [...new Set(this.publicUrls(cfg).map((url) => new URL(url).hostname))];
      for (const host of hosts) {
        const cert = await this.peerCert(host).catch(() => null);
        if (cert) certs.push({ source: `https://${host}`, subject: cert.subject, expires_at: cert.expires_at, days_left: Math.floor((cert.expires_at - now) / 86400) });
      }
    }
    this.certs = certs;
  }

  // ---- GPU Xid ----------------------------------------------------------------------------------------------

  private async probeXid(now: number): Promise<void> {
    if (!this.journalReadable) return;
    const text = await this.journal().catch(() => null);
    if (text === null) {
      // Not allowed to read the kernel log (not in the systemd-journal or adm group): stop asking.
      this.journalReadable = false;
      return;
    }
    const fresh = parseXid(text).filter((event) => event.at >= now - 1800);
    const known = new Set(this.xid.map((event) => `${event.at}:${event.code}`));
    this.xid = [...this.xid.filter((event) => event.at >= now - 1800), ...fresh.filter((event) => !known.has(`${event.at}:${event.code}`))].slice(-50);
  }

  journalAvailable(): boolean {
    return this.journalReadable;
  }
}
