import type { MonitorAlert, MonitorSnapshot, WatchdogConfig } from '@moonpie/shared';
import type { AlertRule, Finding } from '../monitor/alerts.js';
import { SERIOUS_XID, type WatchdogProbes } from './probes.js';

const mb = (bps: number | null | undefined): string => (bps === null || bps === undefined ? '?' : `${(bps / 1_000_000).toFixed(1)} MB/s`);

/** The watchdog's checks, evaluated by the monitor's alert engine (debounce, firing / resolved) beside its own rules. */
export function watchdogRules(probes: WatchdogProbes, config: () => WatchdogConfig): AlertRule[] {
  const enabled = (): boolean => config().enabled;
  return [
    {
      id: 'public_unreachable',
      severity: 'critical',
      title: 'Public address not reachable',
      description: 'The public URL fetched through Cloudflare, end to end, failed the configured number of times in a row (watchdog.public.failures): a timeout, or a Cloudflare 502 / 503 / 530 error page.',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: ({ snapshot }) => {
        // The snapshot under evaluation: incidents opened by this round's transitions are explained from it.
        probes.seen = snapshot;
        if (!enabled()) return [];
        const need = config().public.failures;
        return probes.public
          .filter((entry) => entry.failures_in_row >= need)
          .map((entry) => ({ instance: new URL(entry.url).hostname, value: entry.status, message: `${entry.url} failed ${entry.failures_in_row} checks in a row: ${entry.error ?? `status ${entry.status}`}` }));
      },
    },
    {
      id: 'tunnel_degraded',
      severity: 'warning',
      title: 'Tunnel connections degraded',
      description: 'cloudflared holds fewer edge (HA) connections than watchdog.tunnel.min_connections, or its request errors and network timeouts reach watchdog.tunnel.errors_per_min.',
      for_s: 60,
      threshold: null,
      unit: null,
      evaluate: () => {
        const tunnel = probes.tunnel;
        if (!enabled() || !tunnel) return [];
        const cfg = config().tunnel;
        const findings: Finding[] = [];
        if (tunnel.ha_connections !== null && tunnel.ha_connections > 0 && tunnel.ha_connections < cfg.min_connections) {
          findings.push({ instance: 'connections', value: tunnel.ha_connections, message: `cloudflared holds ${tunnel.ha_connections} of its usual 4 edge connections (fewer than ${cfg.min_connections})` });
        }
        const rate = Math.max(tunnel.errors_per_min ?? 0, tunnel.timeouts_per_min ?? 0);
        if (cfg.errors_per_min > 0 && rate >= cfg.errors_per_min) {
          findings.push({ instance: 'errors', value: rate, message: `cloudflared reports ${rate} errors or timeouts per minute${tunnel.last_error ? `; last: ${tunnel.last_error.slice(0, 200)}` : ''}` });
        }
        return findings;
      },
    },
    {
      id: 'network_saturated',
      severity: 'warning',
      title: 'Internet line saturated',
      description: 'Throughput on the internet interface stayed above watchdog.network.saturation_pct of the line (watchdog.network.line_down_mb_s) for watchdog.network.for_s. A full line starves the Cloudflare tunnel.',
      get for_s() {
        return config().network.for_s;
      },
      threshold: null,
      unit: null,
      evaluate: () => {
        const network = probes.network;
        const cfg = config();
        if (!enabled() || !network || network.rx_pct === null) return [];
        const findings: Finding[] = [];
        const users = network.top.length ? `; most connections: ${network.top.slice(0, 3).map((owner) => `${owner.name} (pid ${owner.pid}, ${owner.connections})${owner.moonpie ? ' [Moon-Pie]' : ''}`).join(', ')}` : '';
        if (network.rx_pct >= cfg.network.saturation_pct) {
          findings.push({ instance: 'down', value: network.rx_pct, message: `${network.interface} is receiving ${mb(network.rx_bps)}, ${network.rx_pct} % of the ${cfg.network.line_down_mb_s} MB/s line${users}` });
        }
        const txPct = probes.txPct(cfg);
        if (txPct !== null && txPct >= cfg.network.saturation_pct) {
          findings.push({ instance: 'up', value: txPct, message: `${network.interface} is sending ${mb(network.tx_bps)}, ${txPct} % of the ${cfg.network.line_up_mb_s} MB/s upload${users}` });
        }
        return findings;
      },
    },
    {
      id: 'model_unhealthy',
      severity: 'critical',
      title: 'A model failed to load',
      description: 'The pool marked a model unhealthy after failed loads, or an LLM replica failed for good. The model\'s log is read for the reason (out of GPU memory, a damaged file, ...).',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: ({ snapshot }) => {
        if (!enabled()) return [];
        return probes.modelFailures(snapshot).map((failure) => ({
          instance: failure.model,
          value: failure.failures,
          message: `${failure.model} cannot be served${failure.failures > 1 ? ` (${failure.failures} failed loads)` : ''}: ${failure.evidence ?? failure.reason ?? 'it failed to load'}`,
        }));
      },
    },
    {
      id: 'job_failures',
      severity: 'warning',
      title: 'Jobs keep failing',
      description: 'The last watchdog.jobs.failure_streak generator jobs of one model failed in a row (within watchdog.jobs.window_min).',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: () => {
        if (!enabled()) return [];
        const need = config().jobs.failure_streak;
        return probes.jobStreaks
          .filter((entry) => entry.streak >= need)
          .map((entry) => ({ instance: entry.model, value: entry.streak, message: `the last ${entry.streak} ${entry.kind} jobs of ${entry.model} failed${entry.last_error ? `; last error: ${entry.last_error}` : ''}` }));
      },
    },
    {
      id: 'local_service_down',
      severity: 'critical',
      title: 'Moon-Pie is not answering locally',
      description: 'A listener of this server did not answer its own /health on the loopback address (or answered 5xx).',
      for_s: 30,
      threshold: null,
      unit: null,
      evaluate: () => (enabled() ? probes.listeners.filter((entry) => !entry.ok).map((entry) => ({ instance: entry.name, message: `${entry.url} did not answer: ${entry.error ?? 'no answer'}` })) : []),
    },
    {
      id: 'service_unhealthy',
      severity: 'warning',
      title: 'A service is unhealthy',
      description: 'A supervised child (model worker, llama-server, cloudflared) fails its health check or is waiting to restart.',
      for_s: 120,
      threshold: null,
      unit: null,
      evaluate: ({ snapshot }) =>
        enabled()
          ? snapshot.services
              .filter((service) => service.state === 'unhealthy' || service.state === 'backoff')
              .map((service) => ({ instance: service.id, message: `${service.id} is ${service.state === 'backoff' ? 'waiting to restart after it stopped' : 'failing its health check'}${service.last_exit ? ` (last exit: ${service.last_exit.signal ?? `code ${service.last_exit.code}`})` : ''}` }))
          : [],
    },
    {
      id: 'db_errors',
      severity: 'critical',
      title: 'Database errors',
      description: 'A read and a write to the server database failed, or the server logged database errors in the last 5 minutes.',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: () => {
        if (!enabled()) return [];
        const db = probes.db;
        if (!db.ok) return [{ message: `the database probe failed: ${db.last_error ?? 'unknown error'}` }];
        return db.errors_5m > 0 ? [{ value: db.errors_5m, message: `${db.errors_5m} database errors logged in the last 5 minutes; last: ${db.last_error ?? '?'}` }] : [];
      },
    },
    {
      id: 'db_slow',
      severity: 'warning',
      title: 'Database is slow',
      description: 'A small read and write took longer than watchdog.db.slow_ms: the disk is overloaded or nearly full.',
      for_s: 60,
      threshold: null,
      unit: null,
      evaluate: () => (enabled() && probes.db.ok && probes.db.ms !== null && probes.db.ms > config().db.slow_ms ? [{ value: probes.db.ms, message: `a database read and write took ${probes.db.ms} ms` }] : []),
    },
    {
      id: 'cert_expiry',
      severity: 'warning',
      title: 'Certificate expires soon',
      description: 'A watched certificate (the public address, cloudflared\'s cert.pem, watchdog.expiry.cert_files) expires within watchdog.expiry.warn_days.',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: () =>
        enabled()
          ? probes.certs
              .filter((cert) => cert.days_left < config().expiry.warn_days)
              .map((cert) => ({ instance: cert.source, value: cert.days_left, message: `${cert.source}${cert.subject ? ` (${cert.subject})` : ''} ${cert.days_left < 0 ? 'has expired' : `expires in ${cert.days_left} days`} (${new Date(cert.expires_at * 1000).toISOString().slice(0, 10)})` }))
          : [],
    },
    {
      id: 'gpu_xid',
      severity: 'critical',
      title: 'GPU driver errors (Xid)',
      description: 'The NVIDIA driver logged Xid errors in the last 30 minutes (kernel log). 48, 63, 64, 74, 79, 92, 94, 95 and similar mean failing memory, a fallen-off bus or a hardware fault.',
      for_s: 0,
      threshold: null,
      unit: null,
      evaluate: () => {
        if (!enabled()) return [];
        const byGpu = new Map<string, { codes: Set<number>; serious: boolean; line: string }>();
        for (const event of probes.xid) {
          const key = event.gpu ?? 'unknown';
          const entry = byGpu.get(key) ?? { codes: new Set(), serious: false, line: event.line };
          entry.codes.add(event.code);
          entry.serious ||= SERIOUS_XID.has(event.code);
          entry.line = event.line;
          byGpu.set(key, entry);
        }
        return [...byGpu.entries()].map(([gpu, entry]) => ({ instance: gpu, value: [...entry.codes][0] ?? null, message: `GPU ${gpu} logged Xid ${[...entry.codes].join(', ')}${entry.serious ? ' (hardware or memory fault)' : ''}: ${entry.line.slice(0, 200)}` }));
      },
    },
    {
      id: 'ram_pressure',
      severity: 'warning',
      title: 'Memory pressure',
      description: 'Processes spent more than 10 % of the last minute waiting for memory (/proc/pressure/memory, "full avg60"): the host is swapping or reclaiming hard.',
      for_s: 60,
      threshold: null,
      unit: null,
      evaluate: () => {
        if (!enabled() || probes.memoryPressure === null || probes.memoryPressure < 10) return [];
        return [{ value: probes.memoryPressure, message: `processes stalled on memory ${probes.memoryPressure} % of the last minute` }];
      },
    },
  ];
}

export interface Advice {
  cause: string | null;
  action: string | null;
  details: Record<string, unknown>;
}

const SATURATION_RECENT_S = 600;

/** Why the line is full, in words, when it was full lately. */
function saturationCause(probes: WatchdogProbes, now: number): string | null {
  const seen = probes.lastSaturation;
  if (!seen || now - seen.at > SATURATION_RECENT_S) return null;
  const who = seen.top.length ? ` Most connections: ${seen.top.slice(0, 3).map((owner) => `${owner.name} (pid ${owner.pid}, ${owner.connections} connections${owner.moonpie ? ', Moon-Pie' : ''})`).join('; ')}.` : '';
  return `The internet line was saturated (${seen.rx_pct} % of capacity)${now - seen.at > 60 ? ` ${Math.round((now - seen.at) / 60)} min ago` : ''}: Cloudflare's tunnel connections time out when the line is full.${who}`;
}

const SATURATION_ACTION = 'Pause or cap the download that fills the line (Moon-Pie\'s own downloads are capped by settings.models.download_max_mb_s). For hf / huggingface-cli set HF_XET_HIGH_PERFORMANCE=0 and fewer workers. The tunnel reconnects by itself once the line has room.';

/** The likely cause of an alert and what to do, from what the checks saw. Unknown rules get the alert text alone. */
export function advise(alert: MonitorAlert, probes: WatchdogProbes, snapshot: Omit<MonitorSnapshot, 'alerts'> | MonitorSnapshot | null, now: number): Advice {
  const instance = alert.id.includes(':') ? alert.id.slice(alert.id.indexOf(':') + 1) : null;
  const tunnelReason = (): Advice => {
    const saturated = saturationCause(probes, now);
    const timeouts = probes.cloudflaredLines.filter((line) => line.time >= now - 600 && /no recent network activity|timeout/i.test(line.text)).length;
    const localDown = probes.listeners.filter((entry) => !entry.ok);
    const details = { tunnel: probes.tunnel, network: probes.network, listeners: probes.listeners, public: probes.public };
    if (localDown.length) return { cause: `Moon-Pie itself is not answering on ${localDown.map((entry) => entry.url).join(', ')}, so Cloudflare has nothing to reach.`, action: 'Check the server: systemctl --user status moonpie-server, and the end of logs/server.log.', details };
    if (saturated) return { cause: saturated, action: SATURATION_ACTION, details };
    if (snapshot && snapshot.tunnel.enabled && !snapshot.tunnel.running) return { cause: 'cloudflared, the tunnel process Moon-Pie runs, is not running.', action: 'Start it under Settings → Tunnel, and read logs/cloudflared.log for why it stopped.', details };
    if (timeouts > 0) return { cause: `cloudflared's connections to Cloudflare timed out (${timeouts} timeouts in its log in 10 minutes): the internet connection stalled or dropped, while Moon-Pie itself was healthy.`, action: 'Check the router and the line (a speed test from the server: curl -o /dev/null https://speed.cloudflare.com/__down?bytes=20000000). It reconnects by itself when the line is back.', details };
    if (probes.tunnel && probes.tunnel.ha_connections === 0) return { cause: 'cloudflared has no connection to the Cloudflare edge.', action: 'Read logs/cloudflared.log; check the tunnel token under Settings → Tunnel and that outbound UDP 7844 (QUIC) or TCP 443 is open.', details };
    return { cause: probes.tunnel?.last_error ? `cloudflared's last error: ${probes.tunnel.last_error}` : null, action: 'Open Settings → Tunnel and logs/cloudflared.log.', details };
  };
  switch (alert.rule) {
    case 'public_unreachable':
    case 'tunnel_down':
    case 'tunnel_degraded':
      return tunnelReason();
    case 'network_saturated': {
      const top = probes.network?.top ?? probes.lastSaturation?.top ?? [];
      const ours = top.filter((owner) => owner.moonpie);
      return {
        cause: top.length
          ? `${top[0]?.name} (pid ${top[0]?.pid}) holds the most internet connections (${top[0]?.connections})${top[0]?.moonpie ? ', and it is part of Moon-Pie' : ', and it is not part of Moon-Pie'}.`
          : 'Something on the host is using the whole line.',
        action: ours.length ? `Lower settings.models.download_max_mb_s, or pause the download under Models. ${SATURATION_ACTION}` : SATURATION_ACTION,
        details: { network: probes.network },
      };
    }
    case 'model_unhealthy': {
      const failure = probes.modelFailures(snapshot).find((entry) => entry.model === instance);
      const tail = instance ? probes.modelCauses.get(instance)?.tail ?? [] : [];
      return {
        cause: failure?.cause ?? (failure?.reason ? `It failed to load: ${failure.reason}` : null),
        action: failure?.action ?? 'Open Models, look at the model\'s log (Logs page), fix what it says and load it again; the pool retries unhealthy models by itself after a while.',
        details: { model: instance, log_file: failure?.log_file ?? null, evidence: failure?.evidence ?? null, log_tail: tail.slice(-20) },
      };
    }
    case 'service_crash_loop':
    case 'service_unhealthy': {
      const service = snapshot?.services.find((entry) => entry.id === instance);
      const model = service?.model ?? (instance?.startsWith('llm-') ? instance.slice(4).replace(/-gpu[\d-]+$/, '') : null);
      const explained = model ? probes.causeOf(model).explained : null;
      return {
        cause: explained?.cause ?? (service?.last_exit ? `It exited with ${service.last_exit.signal ?? `code ${service.last_exit.code}`}.` : 'It exits soon after it starts.'),
        action: explained?.action ?? `Read its log${instance ? ` (${(probes.serviceLogFile(instance) ?? '').split('/').pop() || instance})` : ''} on the Logs page; fix what it says and start it again under Settings → Services.`,
        details: { service: instance, model },
      };
    }
    case 'job_failures': {
      const streak = probes.jobStreaks.find((entry) => entry.model === instance);
      return { cause: streak?.last_error ? `The jobs fail with: ${streak.last_error}` : null, action: 'Open the Job queue and one failed job\'s log; a worker that cannot load its model shows up under Models → health.', details: { streak } };
    }
    case 'disk_low':
      return { cause: null, action: `Free space on ${instance}: delete unused models (Models), old generated media (Library), old backups; or move the models directory to a bigger disk.`, details: {} };
    case 'ram_low':
    case 'swap_full':
    case 'ram_pressure':
      return { cause: 'Preloaded models, model workers or another program hold most of the RAM.', action: 'Lower the preload RAM budget (Settings → Pool / Preload), unload idle models, or stop the program using it (Monitor → Host shows the biggest).', details: {} };
    case 'gpu_temp_high':
    case 'gpu_throttled':
      return { cause: 'The GPU runs hot: fans, airflow or room temperature.', action: 'Check the fans and the room; a cooler thermal profile under Settings → Thermals trades speed for temperature.', details: {} };
    case 'gpu_ecc_errors':
    case 'gpu_xid':
      return { cause: 'The GPU or its memory reports hardware errors.', action: 'Note the GPU index, drain it (Settings → Pool), run nvidia-smi -q -d ECC,PAGE_RETIREMENT; repeated errors after a reboot mean the card needs service.', details: { xid: probes.xid } };
    case 'db_errors':
    case 'db_slow':
      return { cause: probes.db.last_error, action: 'Check free space on the data directory\'s disk and logs/server.log; run moonpie-server doctor. Restore from a backup if the database is damaged.', details: { db: probes.db } };
    case 'cert_expiry':
      return { cause: null, action: 'Renew the certificate (cloudflared login for a cloudflared cert.pem); Cloudflare renews its own edge certificates by itself, so an edge certificate near expiry means a setting there is off.', details: { certs: probes.certs } };
    case 'local_service_down':
      return { cause: 'The server process is stuck or overloaded.', action: 'Check systemctl --user status moonpie-server and the end of logs/server.log; restart it if it does not recover.', details: { listeners: probes.listeners } };
    case 'queue_wait_high':
      return { cause: 'More work than the GPUs serve, or the model cannot load.', action: 'Look at the Job queue and the Monitor\'s pool panel for the waiting reason.', details: {} };
    default:
      return { cause: null, action: null, details: {} };
  }
}
