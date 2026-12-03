import { describe, expect, it } from 'vitest';
import { WatchdogConfigSchema, type WatchdogIncident } from '@moonpie/shared';
import { BandwidthGuard, bandwidthLimits, hfDownloadEnv } from '../../src/util/bandwidth.js';
import { parseCloudflaredLine, parsePrometheus, scrubLine, TIMEOUT_RE } from '../../src/watchdog/cloudflared.js';
import { defaultInterface, interfaceBytes, InterfaceRate, localAddress } from '../../src/watchdog/net.js';
import { bodyText, duration, headline, inQuietHours } from '../../src/watchdog/notify.js';
import { explainLog, parseXid } from '../../src/watchdog/probes.js';
import { PushTopic } from '../../src/watchdog/push.js';
import { withRequestId, currentRequestId, requestIdHeader } from '../../src/util/request-context.js';

describe('network parsing', () => {
  it('finds the default-route interface and its counters', () => {
    expect(defaultInterface('Iface\tDestination\tGateway\nlo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\nenp5s0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\n')).toBe('enp5s0');
    expect(defaultInterface(null)).toBeNull();
    expect(interfaceBytes('  enp5s0: 1000 1 0 0 0 0 0 0 2000 2 0 0 0 0 0 0\n', 'enp5s0')).toEqual({ rx: 1000, tx: 2000 });
    const rate = new InterfaceRate();
    expect(rate.update(0, { rx: 0, tx: 0 })).toBeNull();
    expect(rate.update(10, { rx: 200_000_000, tx: 1_000_000 })).toEqual({ rx_bps: 20_000_000, tx_bps: 100_000 });
    // A counter reset (interface came back) is not a negative rate.
    expect(rate.update(20, { rx: 5, tx: 5 })).toBeNull();
  });

  it('tells internet addresses from local ones', () => {
    expect(localAddress('0100007F')).toBe(true); // 127.0.0.1
    expect(localAddress('0201A8C0')).toBe(true); // 192.168.1.2
    expect(localAddress('0A00000A')).toBe(true); // 10.0.0.10
    expect(localAddress('22A2D068')).toBe(false); // 104.208.162.34
    expect(localAddress('00000000000000000000000001000000')).toBe(true); // ::1
    expect(localAddress('0000000000000000FFFF00000100007F')).toBe(true); // ::ffff:127.0.0.1
    expect(localAddress('B80D0120000000000000000001000000')).toBe(false); // 2001:db8::1 (public for this purpose)
  });
});

describe('cloudflared', () => {
  it('sums Prometheus series and reads its log lines', () => {
    const metrics = parsePrometheus('# HELP x\ncloudflared_tunnel_ha_connections 4\ncloudflared_tunnel_server_locations{connection_id="0"} 1\ncloudflared_tunnel_server_locations{connection_id="1"} 1\n');
    expect(metrics.get('cloudflared_tunnel_ha_connections')).toBe(4);
    expect(metrics.get('cloudflared_tunnel_server_locations')).toBe(2);
    const line = parseCloudflaredLine('2026-11-29T20:10:01Z ERR Connection terminated error="datagram manager error: timeout: no recent network activity" connIndex=3', 0);
    expect(line).toMatchObject({ time: Date.parse('2026-11-29T20:10:01Z') / 1000, level: 'ERR' });
    expect(TIMEOUT_RE.test(line.text)).toBe(true);
  });

  it('scrubs credentials out of excerpt lines', () => {
    expect(scrubLine('token=abc123secret more')).toBe('token=[redacted] more');
    expect(scrubLine('Authorization: Bearer mp_0123456789abcdefghijkl')).not.toContain('mp_0123456789');
    expect(scrubLine('jwt eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig')).toContain('[redacted]');
  });
});

describe('model and GPU log reading', () => {
  it('explains a CUDA out-of-memory load failure by its cudaMalloc line', () => {
    const explained = explainLog(['loading', 'E ggml_backend_cuda_buffer_type_alloc_buffer: allocating 3284.50 MiB on device 0: cudaMalloc failed: out of memory', 'E alloc_tensor_range: failed to allocate CUDA0 buffer of size 1']);
    expect(explained?.cause).toMatch(/GPU memory/);
    expect(explained?.evidence).toMatch(/cudaMalloc failed/);
    expect(explainLog(['all fine'])).toBeNull();
  });

  it('parses Xid lines from the kernel log', () => {
    expect(parseXid('1764446400.123456 host kernel: NVRM: Xid (PCI:0000:3b:00): 79, pid=1234, GPU has fallen off the bus.\n')).toEqual([
      { at: 1764446400.123456, gpu: '0000:3b:00', code: 79, line: 'NVRM: Xid (PCI:0000:3b:00): 79, pid=1234, GPU has fallen off the bus.' },
    ]);
  });
});

describe('notification text and timing', () => {
  const incident = {
    id: 'inc_1', alert_id: 'disk_low:/mnt/models', rule: 'disk_low', severity: 'warning', state: 'open', title: 'Disk space low', message: '/mnt/models has 20 GB free (4 %)',
    cause: 'Model downloads filled it.', action: 'Delete unused models.', opened_at: Date.parse('2026-11-29T19:56:00Z') / 1000, resolved_at: null, acknowledged_at: null,
    acknowledged_by: null, request_ids: [], excerpts: [], deliveries: [], details: {},
  } as WatchdogIncident;

  it('says what, since when, why and what to do', () => {
    expect(headline(incident, 'firing')).toBe('[WARNING] Disk space low (/mnt/models)');
    expect(headline(incident, 'resolved')).toBe('[RESOLVED] Disk space low (/mnt/models)');
    expect(headline(incident, 'reminder')).toBe('[STILL WARNING] Disk space low (/mnt/models)');
    expect(bodyText(incident, 'firing', incident.opened_at + 1260, 'strata.example.com', '/incidents?id=inc_1')).toBe(
      'What: /mnt/models has 20 GB free (4 %)\nSince: 2026-11-29 19:56 UTC (21 min ago)\nLikely cause: Model downloads filled it.\nWhat to do: Delete unused models.\nServer: strata.example.com\nDetails and logs: /incidents?id=inc_1',
    );
    expect(duration(45)).toBe('45 s');
    expect(duration(7200)).toBe('2 h 0 min');
  });

  it('knows quiet hours across midnight', () => {
    const quiet = { enabled: true, start: '23:00', end: '07:00', critical: true };
    const local = (h: number, m = 0): number => new Date(2026, 10, 29, h, m).getTime() / 1000;
    expect(inQuietHours(quiet, local(23, 30))).toBe(true);
    expect(inQuietHours(quiet, local(3))).toBe(true);
    expect(inQuietHours(quiet, local(7))).toBe(false);
    expect(inQuietHours(quiet, local(12))).toBe(false);
    expect(inQuietHours({ ...quiet, enabled: false }, local(3))).toBe(false);
    expect(inQuietHours({ ...quiet, start: '13:00', end: '14:00' }, local(13, 30))).toBe(true);
  });

  it('has defaults that page on warnings and keep the push topic off', () => {
    const cfg = WatchdogConfigSchema.parse({});
    expect(cfg.notify.min_severity).toBe('warning');
    expect(cfg.notify.push.enabled).toBe(false);
    expect(cfg.network.line_down_mb_s).toBe(20);
    expect(cfg.public.failures).toBe(3);
  });
});

describe('the push topic', () => {
  it('keeps recent messages for the ntfy app\'s poll and since', () => {
    const topic = new PushTopic(() => 'mpsecret');
    const event = { event: 'firing' as const, time: 100, host: 'h', severity: 'critical' as const, title: '[CRITICAL] x', body: 'b', incident: null, link: '/incidents' };
    const first = topic.publish(event, null, 1000);
    topic.publish({ ...event, event: 'resolved' }, null, 1010);
    expect(topic.matches('mpsecret')).toBe(true);
    expect(topic.matches('mpsecreT')).toBe(false);
    expect(topic.since('all', 1020)).toHaveLength(2);
    expect(topic.since(first.id, 1020).map((message) => message.priority)).toEqual([3]);
    expect(topic.since('15s', 1020)).toHaveLength(1);
    expect(topic.since(undefined, 1020)).toEqual([]);
    expect(first).toMatchObject({ event: 'message', topic: 'mpsecret', priority: 5, tags: ['rotating_light'] });
    expect(PushTopic.newTopic()).toMatch(/^mp[A-Za-z0-9]{10,}$/);
  });
});

describe('the download bandwidth guard', () => {
  it('books bytes against the cap and tells the reader how long to pause', () => {
    let now = 0;
    const guard = new BandwidthGuard(() => bandwidthLimits({ download_max_mb_s: 5, download_max_connections: 2 }), () => now);
    // 5 MB at 5 MB/s: about a second of pause, less the small burst allowance.
    expect(guard.reserve(5_000_000)).toBe(1000);
    now = 1000;
    expect(guard.reserve(1_000_000)).toBe(200);
    // Idle time is not banked beyond the burst allowance.
    now = 60_000;
    expect(guard.reserve(1_000_000)).toBe(0);
    const release = guard.hold();
    guard.hold();
    expect(guard.freeConnections()).toBe(0);
    release();
    release();
    expect(guard.freeConnections()).toBe(1);
    expect(guard.status()).toMatchObject({ limit_bps: 5_000_000, max_connections: 2, active: 1 });
  });

  it('caps nothing at 0 and limits workers\' Hugging Face client', () => {
    const guard = new BandwidthGuard(() => ({ bps: 0, connections: 2 }));
    expect(guard.reserve(1e9)).toBe(0);
    expect(hfDownloadEnv({ download_max_connections: 2 })).toMatchObject({ HF_HUB_ENABLE_HF_TRANSFER: '0', HF_XET_HIGH_PERFORMANCE: '0', HF_XET_NUM_CONCURRENT_RANGE_GETS: '2' });
  });
});

describe('request ids', () => {
  it('follow async work and become a header', async () => {
    expect(currentRequestId()).toBeNull();
    expect(requestIdHeader()).toEqual({});
    await withRequestId('req_abc', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentRequestId()).toBe('req_abc');
      expect(requestIdHeader()).toEqual({ 'x-moonpie-request-id': 'req_abc' });
    });
  });
});
