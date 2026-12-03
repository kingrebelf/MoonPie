import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { MonitorAlert, MonitorSnapshot, MonitorSwitchRow } from '@moonpie/shared';
import type { Database } from '../../src/db/database.js';
import { AlertEngine, DEFAULT_RULES } from '../../src/monitor/alerts.js';
import { BUILTIN_METRICS, flattenSnapshot } from '../../src/monitor/catalogue.js';
import { DEFAULT_MONITOR_CONFIG, DEFAULT_PRICES, parseMonitorConfig, pricesOf } from '../../src/monitor/config.js';
import { foldLifetime, importLegacyLifetime, lifetimeReport } from '../../src/monitor/lifetime.js';
import { prometheusName, renderPrometheus } from '../../src/monitor/prometheus.js';
import { loopWatchdog } from '../../src/util/loop-watchdog.js';
import { parseStep, parseTime } from '../../src/monitor/routes.js';
import { switchStats, switchesReport } from '../../src/monitor/switches.js';
import { usageReport } from '../../src/monitor/usage.js';
import { memoryDb } from './helpers.js';

const NOW = 1_800_000_000;
let db: Database;

beforeEach(() => {
  db = memoryDb();
});

function key(id: string, name: string, extra: { enabled?: number; legacy?: number } = {}): void {
  db.run(
    "INSERT INTO api_keys (id, key_hash, prefix, last_four, name, scopes, created_at, enabled, legacy) VALUES (?,?,?,?,?,'[]',?,?,?)",
    id, `hash-${id}`, 'mp_', id.slice(-4), name, NOW - 1e6, extra.enabled ?? 1, extra.legacy ?? 0,
  );
}

function event(time: number, fields: { key?: string | null; kind: string; model?: string; prompt?: number; cached?: number; output?: number; jobs?: number; units?: number; failed?: number }): void {
  db.run(
    'INSERT INTO usage_events (time, key_id, kind, model, prompt_tokens, cached_tokens, output_tokens, jobs, units, failed) VALUES (?,?,?,?,?,?,?,?,?,?)',
    time, fields.key ?? null, fields.kind, fields.model ?? null, fields.prompt ?? 0, fields.cached ?? 0, fields.output ?? 0, fields.jobs ?? 0, fields.units ?? 0, fields.failed ?? 0,
  );
}

function request(id: string, time: number, keyId: string | null, model: string, durationMs: number): void {
  db.run("INSERT INTO requests (id, time, key_id, model, route, kind, status, duration_ms) VALUES (?,?,?,?,'/v1/chat/completions','llm',200,?)", id, time, keyId, model, durationMs);
}

function job(id: string, kind: string, model: string, keyId: string | null, started: number, finished: number): void {
  db.run("INSERT INTO jobs (id, kind, model, state, key_id, created_at, started_at, finished_at) VALUES (?,?,?,'succeeded',?,?,?,?)", id, kind, model, keyId, started - 1, started, finished);
}

describe('usage aggregation', () => {
  beforeEach(() => {
    key('aaaa1111', 'Laptop');
    key('bbbb2222', 'Old client', { enabled: 0, legacy: 1 });
    key('cccc3333', 'Never used');
    // inside the last hour
    event(NOW - 120, { key: 'aaaa1111', kind: 'llm', model: 'qwen', prompt: 100, cached: 900, output: 50 });
    event(NOW - 100, { key: 'aaaa1111', kind: 'llm', model: 'qwen', prompt: 10, cached: 0, output: 5, failed: 1 });
    event(NOW - 90, { key: null, kind: 'llm', model: 'qwen', prompt: 7, cached: 3, output: 2 });
    event(NOW - 80, { key: 'aaaa1111', kind: 'image', model: 'flux', jobs: 1, units: 4 });
    event(NOW - 70, { key: 'bbbb2222', kind: 'image', model: 'flux', jobs: 1 }); // no unit count: one image
    event(NOW - 60, { key: 'bbbb2222', kind: '3d', model: 'trellis', jobs: 1 });
    event(NOW - 50, { key: 'bbbb2222', kind: 'sound', model: 'moss', jobs: 1 });
    event(NOW - 40, { key: 'bbbb2222', kind: 'video', model: 'wan', jobs: 1, units: 5.04 });
    event(NOW - 30, { key: 'bbbb2222', kind: 'video', model: 'wan', jobs: 1, failed: 1 });
    event(NOW - 20, { key: 'bbbb2222', kind: 'voice', model: 'tts', jobs: 1 });
    // five hours ago: outside 1h, inside 24h
    event(NOW - 5 * 3600, { key: 'aaaa1111', kind: 'llm', model: 'other', prompt: 1000, output: 100 });
    request('r1', NOW - 120, 'aaaa1111', 'qwen', 2500);
    request('r2', NOW - 100, 'aaaa1111', 'qwen', 500);
    request('r3', NOW - 90, null, 'qwen', 1000);
    job('img_1', 'image', 'flux', 'aaaa1111', NOW - 95, NOW - 80);
    job('vid_1', 'video', 'wan', 'bbbb2222', NOW - 100, NOW - 40);
  });

  it('groups by key with every kind of output, and lists unused keys', () => {
    const report = usageReport(db, '1h', 'key', NOW);
    expect(report).toMatchObject({ range: '1h', group: 'key', bucket_seconds: 60 });
    expect(report.until - report.since).toBe(60 * 60);
    expect(report.rows.map((row) => row.id)).toEqual(['bbbb2222', 'aaaa1111', 'session', 'cccc3333']);
    const laptop = report.rows.find((row) => row.id === 'aaaa1111')!;
    expect(laptop).toMatchObject({ label: 'Laptop', type: 'api_key', active: true, legacy: false, last_four: '1111' });
    expect(laptop.totals).toEqual({ requests: 3, failed: 1, input_tokens: 110, cached_tokens: 900, output_tokens: 55, images: 4, cutouts: 0, assets_3d: 0, sounds: 0, videos: 0, video_seconds: 0, speech: 0, jobs: 1, generation_seconds: 18 });
    const old = report.rows.find((row) => row.id === 'bbbb2222')!;
    expect(old).toMatchObject({ active: false, legacy: true });
    expect(old.totals).toMatchObject({ requests: 6, failed: 1, images: 1, assets_3d: 1, sounds: 1, videos: 1, video_seconds: 5.04, speech: 1, jobs: 6, generation_seconds: 60 });
    expect(report.rows.find((row) => row.id === 'session')).toMatchObject({ type: 'session', label: 'Web UI sessions', totals: { requests: 1, input_tokens: 7, cached_tokens: 3, output_tokens: 2, generation_seconds: 1 } });
    expect(report.rows.find((row) => row.id === 'cccc3333')?.totals.requests).toBe(0);
    expect(report.totals).toMatchObject({ requests: 10, input_tokens: 117, cached_tokens: 903, output_tokens: 57, images: 5, jobs: 7 });
    // no secret material in a usage row
    expect(JSON.stringify(report)).not.toContain('hash-');
  });

  it('series buckets add up to the totals and are complete', () => {
    const report = usageReport(db, '1h', 'key', NOW);
    for (const row of report.rows) {
      expect(row.series).toHaveLength(60);
      expect(row.series[0]?.time).toBe(report.since);
      expect(row.series.reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(row.totals.requests);
      expect(row.series.reduce((sum, bucket) => sum + bucket.cached_tokens, 0)).toBe(row.totals.cached_tokens);
    }
    const laptop = report.rows.find((row) => row.id === 'aaaa1111')!;
    const bucket = laptop.series.find((entry) => entry.time === Math.floor((NOW - 120) / 60) * 60);
    // the two chats and the image job fall in the same minute
    expect(bucket).toMatchObject({ requests: 3, input_tokens: 110, cached_tokens: 900, output_tokens: 55, images: 4, generation_seconds: 18 });
  });

  it('groups by model and by kind, and widens with the range', () => {
    const byModel = usageReport(db, '1h', 'model', NOW);
    expect(byModel.rows.find((row) => row.id === 'qwen')?.totals).toMatchObject({ requests: 3, input_tokens: 117, generation_seconds: 4 });
    expect(byModel.rows.find((row) => row.id === 'wan')).toMatchObject({ type: 'model', totals: { videos: 1, video_seconds: 5.04, failed: 1, generation_seconds: 60 } });
    expect(byModel.rows.some((row) => row.id === 'other')).toBe(false);
    const byKind = usageReport(db, '24h', 'kind', NOW);
    expect(byKind).toMatchObject({ bucket_seconds: 1800 });
    expect(byKind.rows.find((row) => row.id === 'llm')?.totals).toMatchObject({ requests: 4, input_tokens: 1117, output_tokens: 157 });
    expect(byKind.rows.find((row) => row.id === 'image')?.totals).toMatchObject({ images: 5, jobs: 2 });
    expect(byKind.rows.every((row) => row.series.length === 48)).toBe(true);
    expect(usageReport(db, '7d', 'kind', NOW)).toMatchObject({ bucket_seconds: 14400 });
    expect(usageReport(db, '30d', 'kind', NOW).rows[0]?.series).toHaveLength(30);
  });
});

describe('switch statistics', () => {
  let id = 0;
  const row = (time: number, model: string, action: MonitorSwitchRow['action'], gpu: number | null, durationMs: number | null, ok = true, cause = 'demand'): MonitorSwitchRow => ({ id: (id += 1), time, model, replica: `${model}@gpu${gpu}`, gpu, action, cause, duration_ms: durationMs, ok });

  it('a switch-over is the load plus the unloads that made room on that GPU', () => {
    const stats = switchStats([
      row(1000, 'flux', 'load', 2, 8000, true, 'boot'),
      row(2000, 'flux', 'evict', 2, 3000, true, 'evict: video waiting'),
      row(2040, 'video', 'load', 2, 40000, true, 'queue'),
      row(3000, 'video', 'unload', 2, 2000, true, 'idle'),
      row(3010, 'flux', 'load', 2, 10000, true, 'home model waiting'),
      row(3500, 'llm', 'unload', 0, 1000),
      row(9000, 'llm', 'load', 0, 30000), // the unload was long before: a cold load, not a switch
      row(9500, 'video', 'load', 1, null, false, 'queue'),
    ]);
    expect(stats.map((entry) => entry.model)).toEqual(['video', 'llm', 'flux']);
    const flux = stats.find((entry) => entry.model === 'flux');
    expect(flux).toEqual({ model: 'flux', count: 2, failed: 0, last_at: 3010, last_gpu: 2, last_cause: 'home model waiting', last_ms: 12000, avg_ms: 10000, fastest_ms: 8000, slowest_ms: 12000, unload_avg_ms: 2000, load_avg_ms: 9000 });
    expect(stats.find((entry) => entry.model === 'video')).toMatchObject({ count: 1, failed: 1, last_ms: null, avg_ms: 43000, unload_avg_ms: 3000, load_avg_ms: 40000, last_gpu: 1 });
    expect(stats.find((entry) => entry.model === 'llm')).toMatchObject({ count: 1, avg_ms: 30000, unload_avg_ms: null });
    expect(switchStats([])).toEqual([]);
  });

  it('reads the switches table, newest first, limited, with a failure count', () => {
    const insert = (time: number, model: string, action: string, ok: number): void => {
      db.run("INSERT INTO switches (time, model, replica, gpu, action, cause, duration_ms, ok) VALUES (?,?,?,0,?,'test',1500,?)", time, model, `${model}@gpu0`, action, ok);
    };
    insert(NOW - 400, 'a', 'load', 1);
    insert(NOW - 300, 'a', 'unload', 1);
    insert(NOW - 290, 'b', 'load', 1);
    insert(NOW - 100, 'b', 'load', 0);
    insert(NOW - 86400 * 40, 'old', 'load', 1);
    const report = switchesReport(db, { since: NOW - 86400 * 30, limit: 2 });
    expect(report.rows.map((entry) => [entry.model, entry.ok])).toEqual([['b', false], ['b', true]]);
    expect(report.failed).toBe(1);
    expect(report.stats.find((entry) => entry.model === 'b')).toMatchObject({ count: 1, failed: 1, avg_ms: 3000, unload_avg_ms: 1500, load_avg_ms: 1500 });
    expect(report.stats.some((entry) => entry.model === 'old')).toBe(false);
  });
});

describe('lifetime ledger and savings', () => {
  const energy = { kwh: 10, since: NOW - 1000, day: '2027-01-15', day_kwh: 1 };

  it('folds usage once, survives pruning, and applies the legacy savings formula', () => {
    event(NOW - 500, { kind: 'llm', prompt: 2_000_000, cached: 10_000_000, output: 1_000_000 });
    event(NOW - 400, { kind: 'image', jobs: 1, units: 100 });
    event(NOW - 300, { kind: '3d', jobs: 1 });
    event(NOW - 200, { kind: 'sound', jobs: 1 });
    event(NOW - 100, { kind: 'video', jobs: 1, units: 50 });
    request('r1', NOW - 500, null, 'qwen', 30_000);
    job('vid_1', 'video', 'wan', null, NOW - 160, NOW - 100);
    foldLifetime(db, NOW);
    foldLifetime(db, NOW + 1); // nothing new: nothing counted twice
    const report = lifetimeReport(db, DEFAULT_PRICES, energy, NOW + 1);
    expect(report.tokens).toMatchObject({ input_tokens: 2_000_000, cached_tokens: 10_000_000, output_tokens: 1_000_000, total_tokens: 13_000_000, requests: 1, since: NOW - 500, exact_since: NOW - 500 });
    expect(report.generators).toMatchObject({ images: 100, assets_3d: 1, sounds: 1, videos: 1, video_seconds: 50, jobs: 4, failed: 0, generation_seconds: 60, first: NOW - 400 }); // 60 s of video; the 30 s LLM request is not generator time
    // llm: 2 x 0.15 + 10 x 0.016 + 1 x 0.47 = 0.93; images 100 x 0.012; 3D 0.10; sound 0.02; video 50 x 0.04
    expect(report.savings).toEqual({ llm: 0.93, images: 1.2, assets_3d: 0.1, sounds: 0.02, video: 2, total: 4.25 });
    expect(report.energy).toEqual({ kwh: 10, since: NOW - 1000, cost: 1.2 });
    expect(report.baseline).toBeNull();

    // the 400-day pruning of usage_events must not shrink lifetime totals
    db.run('DELETE FROM usage_events');
    db.run('DELETE FROM requests');
    event(NOW + 10, { kind: 'llm', prompt: 5, cached: 5, output: 5 });
    foldLifetime(db, NOW + 20);
    const later = lifetimeReport(db, { ...DEFAULT_PRICES, llm_output_per_m: 10, electricity_per_kwh: 0.5 }, energy, NOW + 20);
    expect(later.tokens).toMatchObject({ input_tokens: 2_000_005, output_tokens: 1_000_005, requests: 2 });
    expect(later.savings.llm).toBeCloseTo(0.3 + 0.16 + 10, 2); // the price basis is editable
    expect(later.energy.cost).toBe(5);
  });

  it('reports no generator failures or generator time on a server that only served LLM requests', () => {
    event(NOW - 50, { kind: 'llm', prompt: 10, output: 5 });
    event(NOW - 40, { kind: 'llm', prompt: 10, output: 0, failed: 1 });
    event(NOW - 30, { kind: 'llm', prompt: 10, output: 0, failed: 1 });
    request('ok', NOW - 50, null, 'qwen', 4000);
    request('bad', NOW - 40, null, 'qwen', 2000);
    foldLifetime(db, NOW);
    const report = lifetimeReport(db, DEFAULT_PRICES, energy, NOW);
    expect(report.tokens.requests).toBe(3);
    expect(report.generators).toEqual({ images: 0, cutouts: 0, assets_3d: 0, sounds: 0, videos: 0, video_seconds: 0, speech: 0, jobs: 0, failed: 0, generation_seconds: 0, first: null });

    // A failed generator job is counted, and only that.
    event(NOW + 1, { kind: 'image', jobs: 1, failed: 1 });
    foldLifetime(db, NOW + 10);
    expect(lifetimeReport(db, DEFAULT_PRICES, energy, NOW + 10).generators).toMatchObject({ jobs: 1, failed: 1, images: 0 });
  });

  it('repairs a ledger written before generator failures were counted apart', () => {
    event(NOW - 50, { kind: 'llm', prompt: 10, failed: 1 });
    event(NOW - 40, { kind: 'sound', jobs: 1, failed: 1 });
    event(NOW - 30, { kind: 'sound', jobs: 1 });
    request('r', NOW - 50, null, 'qwen', 9000);
    job('snd_1', 'sound', 'moss', null, NOW - 40, NOW - 30);
    foldLifetime(db, NOW);
    // What the old code stored: no generator_failed / generator_seconds, everything lumped into `totals`.
    const stored = JSON.parse(db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'monitor.lifetime'")!.value) as Record<string, unknown>;
    delete stored.generator_failed;
    delete stored.generator_seconds;
    expect((stored.totals as { failed: number }).failed).toBe(2);
    db.run("UPDATE settings SET value = ? WHERE key = 'monitor.lifetime'", JSON.stringify(stored));
    expect(lifetimeReport(db, DEFAULT_PRICES, energy, NOW).generators).toMatchObject({ jobs: 2, failed: 1, sounds: 1, generation_seconds: 10 });
    foldLifetime(db, NOW + 1); // persists the repaired ledger even though nothing new happened
    expect(JSON.parse(db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'monitor.lifetime'")!.value)).toMatchObject({ generator_failed: 1, generator_seconds: 10 });
  });

  it('imports the legacy ledger as a baseline, idempotently', () => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-legacy-'));
    try {
      // Shape of /var/lib/ai3d-power/lifetime.json and of power.json's lifetime.generators on the live host.
      const ledger = join(dir, 'lifetime.json');
      writeFileSync(ledger, JSON.stringify({ since: 1794038726.0, baseline: { input_tokens: 1749039, cached_tokens: 54938620, output_tokens: 1246605, requests: 1567, first: 1785555737 }, live: { input_tokens: 71772, cached_tokens: 178754, output_tokens: 6945, requests: 203 }, seen: ['x'], energy_kwh: 142.116, energy_since: 1794038726.0 }));
      const power = join(dir, 'power.json');
      writeFileSync(power, JSON.stringify({ lifetime: { generators: { images: 4410, assets_3d: 489, sounds: 1581, videos: 32, video_seconds: 96.92, generation_seconds: 450602.84, first: 1792541512 } } }));
      event(NOW - 10, { kind: 'llm', prompt: 100, cached: 0, output: 50 });
      event(NOW - 5, { kind: 'image', jobs: 1, units: 2 });
      foldLifetime(db, NOW);

      const stored = importLegacyLifetime(db, { ledgerFile: ledger, powerFile: power, now: NOW });
      expect(stored).toMatchObject({ source: ledger, tokens: 58191735, requests: 1770, energy_kwh: 142.116 });
      importLegacyLifetime(db, { ledgerFile: ledger, powerFile: power, now: NOW + 1 }); // twice: still counted once
      const report = lifetimeReport(db, DEFAULT_PRICES, energy, NOW + 2);
      expect(report.tokens).toMatchObject({ input_tokens: 1820811 + 100, cached_tokens: 55117374, output_tokens: 1253550 + 50, requests: 1771, since: 1785555737, exact_since: NOW - 10 });
      expect(report.generators).toMatchObject({ images: 4412, assets_3d: 489, sounds: 1581, videos: 32, video_seconds: 96.92, first: 1792541512 });
      // the legacy monitor showed llm 1.74, images 52.92, 3D 48.90, sounds 31.62, video 3.88 for these totals
      expect(report.savings).toMatchObject({ llm: 1.74, images: 52.94, assets_3d: 48.9, sounds: 31.62, video: 3.88 });
      expect(report.energy).toMatchObject({ kwh: 152.12, since: 1794038726.0 });
      expect(report.baseline).toMatchObject({ tokens: 58191735, requests: 1770, energy_kwh: 142.12 });

      // generator totals can also come from the usage log
      const usage = join(dir, 'usage.jsonl');
      writeFileSync(usage, [
        JSON.stringify({ time: 5, source_type: 'generator', image_count: 3, generation_seconds: 9 }),
        JSON.stringify({ time: 4, source_type: 'generator', videos: 1, video_seconds: 5, assets_3d: 2, sounds: 1 }),
        JSON.stringify({ time: 3, source_type: 'llm', input_tokens: 99 }),
        'not json',
      ].join('\n'));
      expect(importLegacyLifetime(db, { ledgerFile: ledger, generatorUsageFile: usage, now: NOW }).generators).toEqual({ images: 3, assets_3d: 2, sounds: 1, videos: 1, video_seconds: 5, generation_seconds: 9, first: 4 });
      expect(() => importLegacyLifetime(db, { ledgerFile: join(dir, 'missing.json') })).toThrow('not a legacy lifetime ledger');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function snapshot(overrides: Partial<MonitorSnapshot> = {}): Omit<MonitorSnapshot, 'alerts'> {
  const gpu = (index: number): MonitorSnapshot['gpus'][number] => ({
    index, uuid: `GPU-${index}`, name: 'Tesla V100', util_pct: 10, vram_used_mb: 1000, vram_total_mb: 32768, temp_c: 50, temp_slowdown_c: 87, power_w: 60, power_limit_w: 185, fan_pct: null,
    throttled: false, throttle_reasons: [], ecc_uncorrected: 0, ecc_corrected: 0, pcie: { gen: 3, gen_max: 3, width: 16 }, processes: [], foreign_vram_mb: 0, resident_models: [], sampled_at: 0,
  });
  return {
    time: 0, seq: 1, interval_s: 5,
    gpus: [gpu(0), gpu(1)],
    host: {
      hostname: 'h', uptime_s: 1,
      cpu: { model: 'x', cores: 2, threads: 4, util_pct: 5, iowait_pct: 0, sockets: [{ socket: 0, threads: 4, util_pct: 5, temp_c: 40 }], load: [1, 1, 1] },
      ram: { total_mb: 100_000, used_mb: 40_000, free_mb: 10_000, available_mb: 60_000, page_cache_mb: 30_000, shared_mb: 100, pinned_mb: 0, swap_total_mb: 511, swap_used_mb: 511, moonpie_mb: 500, other_mb: 39_500 },
      processes: [{ key: 'moonpie-server', kind: 'server', services: ['moonpie-server'], processes: 1, rss_mb: 500, pinned_mb: 0, cpu_pct: 1, gpus: [] }],
      disks: [{ mount: '/', device: '/dev/sda1', fs: 'ext4', holds: ['home'], total_gb: 100, used_gb: 50, free_gb: 50, used_pct: 50, read_bps: 0, write_bps: 0 }],
      io: { read_bps: 0, write_bps: 0 }, net: { rx_bps: 0, tx_bps: 0, interfaces: [] }, temps: [],
    },
    power: {
      total_w: 400, basis: 'wall', wall_w: 400, wall_avg_w: 400, wall_min_w: 300, wall_max_w: 500, wall_period_s: 300, gpus_w: 120, cpu_w: 100, dram_w: 20, other_w: 160, cpu_packages_w: {}, dram_sockets_w: {}, gpu_power_limit_w: 370, psus: [], fans: [],
      sources: { wall: 'w', cpu: 'c', dram: 'd', gpu: 'g' }, sensors: { file: '/x', present: true, age_s: 1, stale: false }, price_per_kwh: 0.12, currency: 'USD', cost_per_hour: 0.048, energy_kwh: 1, energy_since: 0, energy_today_kwh: 0.5,
    },
    llm: { state: 'idle', tokens_in_per_s: 0, tokens_out_per_s: 0, ttft_ms_p50: null, ttft_ms_p95: null, slots_busy: 0, slots_total: 4, context_fill: 0, context_fill_max: 0, cache_hit_ratio: null, prompt_uncached_tokens_p90: null, requests_per_min: 0, errors_per_min: 0, queued: 0, rate_source: 'requests', replicas: [] },
    queues: [{ model: 'qwen', kind: 'llm', waiting: 0, running: 0, waiting_by_class: { interactive: 0, standard: 0, batch: 0 }, capacity: 4, free_slots: 4, oldest_wait_s: 0, wait_ms_p50: null, wait_ms_p95: null, waiting_reason: null }],
    pool: { available: false, gpus: [], replicas: [], resident: {}, recent_switches: [], switches_last_hour: 0, failed_switches_last_hour: 0, decisions: [], unhealthy_models: [], problems: [] },
    generators: { by_kind: [], active: 0 },
    services: [{ id: 'qwen@gpu0', kind: 'llm', state: 'running', healthy: true, pid: 10, started_at: 0, restarts: 0, last_exit: null, uptime_s: 10, rss_mb: 100, model: 'qwen' }],
    tunnel: { enabled: false, running: false, connections: null, restarts: 0, uptime_s: null, hostnames: [] },
    fleet: { available: false, sessions_running: 0, sessions_waiting: 0, sessions_awaiting_permission: 0, sessions_total: 0, fleets_running: 0, tokens_total: 0, tokens_per_s: 0 },
    auth: { failed_logins_5m: 0, failed_logins_1h: 0, lockouts_1h: 0, rejected_credentials_5m: 0, rejected_credentials_1h: 0, rate_limit_hits_5m: 0, rate_limit_hits_total: 0, active_sessions: 0 },
    errors: { by_route: [], requests_5m: 0, errors_5m: 0 },
    health: [{ collector: 'gpu', ok: true, note: null, last_ok_at: 0 }],
    ...overrides,
  };
}

describe('alert rules', () => {
  const config = DEFAULT_MONITOR_CONFIG.alerts;
  const ids = (alerts: MonitorAlert[], state: MonitorAlert['state'] = 'firing'): string[] => alerts.filter((alert) => alert.state === state).map((alert) => alert.id);

  it('a healthy machine has no alerts (a tiny full swap file included)', () => {
    const engine = new AlertEngine();
    for (let t = 0; t < 600; t += 10) expect(engine.evaluate(snapshot(), config, t)).toEqual([]);
  });

  it('fires after the condition has held for for_s, updates while it lasts, and resolves with timestamps', () => {
    const engine = new AlertEngine();
    const events: MonitorAlert[] = [];
    engine.onTransition((alert) => events.push(alert));
    const hot = (temp: number): Omit<MonitorSnapshot, 'alerts'> => {
      const s = snapshot();
      s.gpus[1]!.temp_c = temp;
      return s;
    };
    expect(engine.evaluate(hot(83), config, 100)).toEqual([]); // pending: 30 s not reached
    expect(engine.evaluate(hot(84), config, 120)).toEqual([]);
    const fired = engine.evaluate(hot(85), config, 130);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ id: 'gpu_temp_high:1', rule: 'gpu_temp_high', severity: 'warning', state: 'firing', value: 85, threshold: 5, fired_at: 130, resolved_at: null });
    expect(fired[0]?.message).toBe('GPU 1 is at 85 °C; it slows down at 87 °C');
    expect(engine.evaluate(hot(86), config, 140)[0]).toMatchObject({ value: 86, fired_at: 130 });
    expect(events).toHaveLength(1);
    // back to normal: stays firing until it has been clear for for_s
    expect(ids(engine.evaluate(hot(60), config, 150))).toEqual(['gpu_temp_high:1']);
    expect(ids(engine.evaluate(hot(60), config, 165))).toEqual(['gpu_temp_high:1']);
    const resolved = engine.evaluate(hot(60), config, 171);
    expect(ids(resolved)).toEqual([]);
    expect(resolved[0]).toMatchObject({ id: 'gpu_temp_high:1', state: 'resolved', fired_at: 130, resolved_at: 171 });
    expect(events.map((alert) => alert.state)).toEqual(['firing', 'resolved']);
    // resolved alerts stay visible for an hour
    expect(engine.current(171 + 3500)).toHaveLength(1);
    expect(engine.current(171 + 3700)).toHaveLength(0);
    expect(engine.allHistory()).toHaveLength(2);
  });

  it('a blip shorter than for_s never fires', () => {
    const engine = new AlertEngine();
    const s = snapshot();
    s.gpus[0]!.temp_c = 86;
    engine.evaluate(s, config, 0);
    engine.evaluate(snapshot(), config, 10);
    s.gpus[0]!.temp_c = 86;
    expect(engine.evaluate(s, config, 35)).toEqual([]); // the clock started again at 35
    expect(engine.allHistory()).toEqual([]);
  });

  it('covers every default rule', () => {
    const cases: [string, (s: Omit<MonitorSnapshot, 'alerts'>) => void, string][] = [
      ['gpu_throttled:0', (s) => Object.assign(s.gpus[0]!, { throttled: true, throttle_reasons: ['hw_thermal_slowdown'] }), 'GPU 0 is throttled: hw_thermal_slowdown'],
      ['gpu_vram_foreign:1', (s) => Object.assign(s.gpus[1]!, { vram_used_mb: 32000, foreign_vram_mb: 9000 }), 'GPU 1 is 98 % full; 9000 MiB belongs to processes outside Moon-Pie'],
      ['gpu_ecc_errors:0', (s) => (s.gpus[0]!.ecc_uncorrected = 2), 'GPU 0 has 2 uncorrected ECC errors'],
      ['disk_low:/', (s) => Object.assign(s.host.disks[0]!, { used_pct: 93.5, free_gb: 6.5 }), '/ has 6.5 GB free (6.5 %); it holds home'],
      ['ram_low', (s) => (s.host.ram.available_mb = 3000), '3000 MiB of 100000 MiB RAM is available (3.0 %)'],
      ['swap_full', (s) => Object.assign(s.host.ram, { swap_total_mb: 8192, swap_used_mb: 8100 }), '8100 MiB of 8192 MiB swap is in use'],
      ['service_crash_loop:qwen@gpu0', (s) => (s.services[0]!.state = 'failed'), 'qwen@gpu0 has failed and is no longer being restarted'],
      ['queue_wait_high:qwen', (s) => Object.assign(s.queues[0]!, { waiting: 3, oldest_wait_s: 200 }), '3 request(s) wait for qwen; the oldest for 200 s'],
      ['tunnel_down', (s) => Object.assign(s.tunnel, { enabled: true, running: false }), 'cloudflared is not running'],
      ['schedule_failing:sch_1', (s) => (s.fleet.schedules = { available: true, runner: 'leader', total: 1, active: 1, paused: 0, queued: 0, running: [], upcoming: [], failures: [], failing: [{ id: 'sch_1', name: 'Nightly', failure_streak: 3, last_error: 'boom' }] }), '"Nightly" failed 3 times in a row; last: boom'],
      ['auth_failures', (s) => Object.assign(s.auth, { failed_logins_5m: 15, rejected_credentials_5m: 9 }), '24 authentication failures in the last 5 minutes (15 sign-ins, 9 keys or sessions)'],
      ['owner_no_recovery_email', (s) => (s.auth.owners_without_recovery_email = 1), 'an owner has no verified recovery email: account recovery then needs a shell on the server'],
      ['owner_no_totp', (s) => (s.auth.owners_without_totp = 2), '2 owners have no two-factor sign-in while the full listener is public'],
      ['recovery_flood:usr_abc', (s) => (s.auth.recovery_floods = ['usr_abc']), 'account usr_abc reached the daily ceiling of recovery codes: someone keeps asking for them'],
      ['sensor_stale:gpu', (s) => (s.health = [{ collector: 'gpu', ok: false, note: 'nvidia-smi exit 9', last_ok_at: 1 }]), 'gpu: nvidia-smi exit 9'],
    ];
    expect(cases.map(([id]) => id.split(':')[0]).sort()).toEqual(DEFAULT_RULES.filter((rule) => rule.group !== 'security').map((rule) => rule.id).filter((id) => id !== 'gpu_temp_high' && id !== 'event_loop_stalled').sort());
    for (const [id, mutate, message] of cases) {
      const engine = new AlertEngine();
      const s = snapshot();
      mutate(s);
      engine.evaluate(s, config, 0);
      const alerts = engine.evaluate(s, config, 1000);
      expect(ids(alerts), id).toEqual([id]);
      expect(alerts[0]?.message, id).toBe(message);
    }
  });

  it('event_loop_stalled fires for a stall over the threshold in the last 10 minutes (SEC-F07)', () => {
    const engine = new AlertEngine();
    const s = snapshot();
    // The rule reads the process's watchdog; these stalls are in 1970, far from any real one.
    loopWatchdog.record({ ms: 1500, at: 4_000_000 });
    expect(engine.evaluate(s, config, 4_001)).toEqual([]);
    loopWatchdog.record({ ms: 3200, at: 5_000_000 });
    const alerts = engine.evaluate(s, config, 5_001);
    expect(ids(alerts)).toEqual(['event_loop_stalled']);
    expect(alerts[0]).toMatchObject({ severity: 'critical', value: 3200, threshold: 2000 });
    expect(alerts[0]!.message).toMatch(/blocked for 3\.2 s/);
    expect(engine.evaluate(s, config, 5_000 + 601).map((alert) => alert.state)).toEqual(['resolved']);
    loopWatchdog.clear();
  });

  it('VRAM near full without a foreign process, and a small full swap, are not alerts', () => {
    const engine = new AlertEngine();
    const s = snapshot();
    Object.assign(s.gpus[0]!, { vram_used_mb: 32700, foreign_vram_mb: 0 });
    engine.evaluate(s, config, 0);
    expect(engine.evaluate(s, config, 1000)).toEqual([]);
  });

  it('counts restarts over ten minutes, not since boot', () => {
    const engine = new AlertEngine();
    const at = (restarts: number): Omit<MonitorSnapshot, 'alerts'> => {
      const s = snapshot();
      s.services[0]!.restarts = restarts;
      return s;
    };
    expect(engine.evaluate(at(7), config, 0)).toEqual([]); // seven restarts some time in the past
    expect(engine.evaluate(at(8), config, 60)).toEqual([]);
    expect(ids(engine.evaluate(at(10), config, 120))).toEqual(['service_crash_loop:qwen@gpu0']);
    expect(ids(engine.evaluate(at(10), config, 400))).toEqual(['service_crash_loop:qwen@gpu0']);
    // ten quiet minutes later the window holds no restarts
    engine.evaluate(at(10), config, 800);
    expect(ids(engine.evaluate(at(10), config, 820))).toEqual([]);
  });

  it('honours overrides: threshold, for_s, a disabled rule, and alerts switched off', () => {
    const s = snapshot();
    s.gpus[0]!.temp_c = 70;
    const { config: tuned } = parseMonitorConfig({ alerts: { rules: { gpu_temp_high: { threshold: 20, for_s: 0 }, disk_low: { enabled: false } } } });
    Object.assign(s.host.disks[0]!, { used_pct: 99 });
    const engine = new AlertEngine();
    expect(ids(engine.evaluate(s, tuned.alerts, 0))).toEqual(['gpu_temp_high:0']);
    expect(engine.describe(tuned.alerts).find((rule) => rule.id === 'gpu_temp_high')).toMatchObject({ threshold: 20, for_s: 0, enabled: true });
    expect(engine.describe(tuned.alerts).find((rule) => rule.id === 'disk_low')?.enabled).toBe(false);
    // switching alerts off resolves what was firing
    const off = parseMonitorConfig({ alerts: { enabled: false } }).config.alerts;
    expect(ids(engine.evaluate(s, off, 10))).toEqual([]);
    expect(engine.allHistory()[0]).toMatchObject({ state: 'resolved', resolved_at: 10 });
  });

  it('restores firing alerts from stored history', () => {
    const first = new AlertEngine();
    const s = snapshot();
    s.gpus[0]!.throttled = true;
    s.gpus[0]!.throttle_reasons = ['hw_slowdown'];
    first.evaluate(s, config, 0);
    first.evaluate(s, config, 20);
    const restored = new AlertEngine(undefined, first.allHistory());
    expect(ids(restored.firing())).toEqual(['gpu_throttled:0']);
    restored.evaluate(snapshot(), config, 100);
    expect(restored.allHistory()[0]).toMatchObject({ id: 'gpu_throttled:0', state: 'resolved', fired_at: 20, resolved_at: 100 });
  });

  it('rejects an invalid monitor config with the defaults and a reason', () => {
    expect(parseMonitorConfig({ fast_interval_s: 'soon' })).toMatchObject({ config: DEFAULT_MONITOR_CONFIG, error: expect.stringContaining('monitor.fast_interval_s') });
    expect(parseMonitorConfig(undefined).error).toBeNull();
    expect(parseMonitorConfig({ prices: { image_each: 0.02 } }).config.prices).toMatchObject({ image_each: 0.02, llm_input_per_m: 0.15 });
  });
});

describe('Prometheus output', () => {
  /** Checks the text exposition format, line by line. */
  function validate(text: string): { samples: Map<string, number>; types: Map<string, string> } {
    expect(text.endsWith('\n')).toBe(true);
    const samples = new Map<string, number>();
    const types = new Map<string, string>();
    const helped = new Set<string>();
    for (const line of text.trimEnd().split('\n')) {
      if (line.startsWith('# HELP ')) {
        const name = line.split(' ')[2]!;
        expect(helped.has(name), `HELP twice for ${name}`).toBe(false);
        helped.add(name);
        continue;
      }
      if (line.startsWith('# TYPE ')) {
        const [, , name, type] = line.split(' ');
        expect(['gauge', 'counter']).toContain(type);
        expect(types.has(name!), `TYPE twice for ${name}`).toBe(false);
        types.set(name!, type!);
        continue;
      }
      const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\\\|\\"|\\n)*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\\\|\\"|\\n)*")*)\})? (-?[0-9.]+(?:e[-+]?[0-9]+)?)$/.exec(line);
      expect(match, `not a valid sample line: ${line}`).not.toBeNull();
      expect(types.has(match![1]!), `sample before TYPE: ${line}`).toBe(true);
      const key = line.slice(0, line.lastIndexOf(' '));
      expect(samples.has(key), `duplicate series: ${key}`).toBe(false);
      samples.set(key, Number(match![4]));
    }
    return { samples, types };
  }

  it('renders a whole snapshot as valid exposition text', () => {
    const s = { ...snapshot(), alerts: [] } as MonitorSnapshot;
    s.host.disks[0]!.mount = '/mnt/we"ird\\path';
    const { fast, slow } = flattenSnapshot(s);
    const text = renderPrometheus([...fast, ...slow, ...fast], BUILTIN_METRICS, [
      { name: 'moonpie_build_info', help: 'Server version', type: 'gauge', samples: [{ labels: { version: '0.1.0' }, value: 1 }] },
      { name: prometheusName('http.requests_total'), help: 'HTTP requests', type: 'counter', samples: [{ labels: { route: 'GET /api/keys/:id', class: 'ok' }, value: 3 }] },
    ]);
    const { samples, types } = validate(text);
    expect(samples.get('moonpie_gpu_temp_c{gpu="1"}')).toBe(50);
    expect(samples.get('moonpie_power_total_w')).toBe(400);
    expect(samples.get('moonpie_queue_waiting{model="qwen"}')).toBe(0);
    expect(samples.get('moonpie_http_requests_total{route="GET /api/keys/:id",class="ok"}')).toBe(3);
    expect(types.get('moonpie_power_energy_kwh')).toBe('counter');
    expect(types.get('moonpie_gpu_util_pct')).toBe('gauge');
    expect(text).toContain('moonpie_host_disk_used_pct{mount="/mnt/we\\"ird\\\\path"} 50');
    // an unknown fan speed is absent, not zero
    expect(text).not.toContain('moonpie_gpu_fan_pct');
    expect(text).not.toContain('NaN');
  });

  it('skips points that are not in the catalogue or not finite', () => {
    const text = renderPrometheus([{ metric: 'made.up', value: 1 }, { metric: 'host.cpu_pct', value: Number.NaN }, { metric: 'host.load1', value: 2.5 }], BUILTIN_METRICS);
    expect(text).toBe('# HELP moonpie_host_load1 1-minute load average (load)\n# TYPE moonpie_host_load1 gauge\nmoonpie_host_load1 2.5\n');
  });
});

describe('query parameter parsing', () => {
  it('accepts seconds, milliseconds and relative times', () => {
    expect(parseTime('1800000000', NOW)).toBe(1_800_000_000);
    expect(parseTime('1800000000000', NOW)).toBe(1_800_000_000);
    expect(parseTime('-15m', NOW)).toBe(NOW - 900);
    expect(parseTime('-6h', NOW)).toBe(NOW - 21600);
    expect(parseTime('-7d', NOW)).toBe(NOW - 7 * 86400);
    expect(parseTime('-30', NOW)).toBe(NOW - 30);
    expect(parseTime('yesterday', NOW)).toBeNull();
    expect(parseStep('30')).toBe(30);
    expect(parseStep('5m')).toBe(300);
    expect(parseStep('1h')).toBe(3600);
    expect(parseStep('fast')).toBeNull();
    expect(parseStep('-5')).toBeNull();
  });
});

describe('electricity price', () => {
  it('price_per_kwh, when set, is the price the lifetime report uses too', () => {
    expect(pricesOf(parseMonitorConfig({}).config).electricity_per_kwh).toBe(DEFAULT_PRICES.electricity_per_kwh);
    expect(pricesOf(parseMonitorConfig({ price_per_kwh: 0.31 }).config).electricity_per_kwh).toBe(0.31);
    expect(pricesOf(parseMonitorConfig({ prices: { electricity_per_kwh: 0.2 } }).config).electricity_per_kwh).toBe(0.2);
  });
});
