import { describe, expect, it } from 'vitest';
import { World } from '../../src/api/mock/world';
import { lifetime, series, switchStats, usage } from '../../src/api/mock/routes-monitor';
import { MonitorHistory, appendMonitorSample, applyMonitorEvent, createMonitorHistory, mergeMonitorAlert, seriesKey, shareStructure } from '../../src/api/hooks';
import type { MonitorAlert, MonitorSeriesResponse } from '../../src/api/types';

const NOW = Date.UTC(2026, 10, 23, 15, 0, 0);

function check(w: World): void {
  const pool = w.poolSnapshot();
  const snap = w.snapshot();
  // Times are epoch seconds everywhere in the contract.
  expect(snap.time).toBeCloseTo(w.now / 1000, 3);
  expect(pool.time).toBeCloseTo(w.now / 1000, 3);
  for (const g of snap.gpus) {
    // VRAM used never exceeds the card, and equals what its processes hold.
    expect(g.vram_used_mb).toBeLessThanOrEqual(g.vram_total_mb as number);
    expect(g.processes.reduce((n, p) => n + p.vram_mb, 0)).toBe(g.vram_used_mb);
    expect(g.processes.filter((p) => p.owner === 'foreign').reduce((n, p) => n + p.vram_mb, 0)).toBe(g.foreign_vram_mb);
    const pg = pool.gpus.find((x) => x.index === g.index);
    expect(pg?.vram_used_mb).toBe(g.vram_used_mb);
    expect((pg?.vram_reserved_mb ?? 0) + (pg?.vram_foreign_mb ?? 0)).toBe(g.vram_used_mb);
    expect(pg?.reservations?.reduce((n, r) => n + r.vram_mb, 0)).toBe(pg?.vram_reserved_mb);
    expect(g.util_pct).toBeGreaterThanOrEqual(0);
    expect(g.util_pct).toBeLessThanOrEqual(100);
    expect(g.power_w).toBeLessThanOrEqual(g.power_limit_w as number);
    expect(g.temp_c).toBeLessThan(95);
  }
  for (const r of pool.replicas) {
    expect(r.kind).not.toBe('llm');
    expect(r.busy).toBeLessThanOrEqual(r.capacity);
    const model = pool.models?.find((m) => m.id === r.model);
    expect(r.gpus).toHaveLength(model?.gpus_per_replica ?? 1);
    expect(new Set(r.gpus).size).toBe(r.gpus.length);
    if (r.state === 'loading') {
      expect(r.busy).toBe(0);
      expect(r.loaded_at).toBeNull();
    }
  }
  for (const m of pool.models ?? []) expect(pool.replicas.filter((r) => r.model === m.id && r.state !== 'draining' && r.state !== 'unloading').length).toBeLessThanOrEqual(m.max_replicas);
  for (const [id, q] of w.queues) {
    // Queue positions are contiguous from 1, in service order.
    expect(q.map((j) => j.position)).toEqual(q.map((_, i) => i + 1));
    const state = snap.queues.find((x) => x.model === id);
    if (state) {
      expect(state.waiting).toBe(q.length);
      expect(state.waiting_by_class.interactive + state.waiting_by_class.standard + state.waiting_by_class.batch).toBe(q.length);
      expect(state.running).toBe(w.running.filter((j) => j.model_id === id).length);
      // Something waits: the scheduler says why. Nothing waits: no reason.
      expect(state.waiting_reason === null).toBe(q.length === 0);
    }
  }
  // Running jobs occupy exactly the busy slots (generator replicas plus LLM slots).
  expect(w.running.length).toBe(pool.replicas.reduce((n, r) => n + r.busy, 0) + pool.llm_replicas.reduce((n, r) => n + r.busy, 0));
  expect(snap.llm.slots_busy).toBe(pool.llm_replicas.reduce((n, r) => n + r.busy, 0));
  expect(snap.llm.slots_busy).toBeLessThanOrEqual(snap.llm.replicas.reduce((n, r) => n + r.slots_total, 0));
  const p = snap.power;
  expect(p.basis).toBe('wall');
  expect(p.total_w).toBe(p.wall_w);
  expect(Math.abs((p.wall_w ?? 0) - ((p.gpus_w ?? 0) + (p.cpu_w ?? 0) + (p.dram_w ?? 0) + (p.other_w ?? 0)))).toBeLessThanOrEqual(3);
  expect(p.wall_min_w as number).toBeLessThanOrEqual(p.wall_avg_w as number);
  expect(p.wall_avg_w as number).toBeLessThanOrEqual(p.wall_max_w as number);
  const ram = snap.host.ram;
  expect((ram.used_mb ?? 0) + (ram.page_cache_mb ?? 0) + (ram.free_mb ?? 0)).toBe(ram.total_mb);
  expect(ram.free_mb).toBeGreaterThan(0);
  expect(ram.moonpie_mb + (ram.other_mb ?? 0)).toBe(ram.used_mb);
  expect(snap.host.processes.reduce((n, g) => n + g.rss_mb, 0)).toBe(ram.moonpie_mb);
}

describe('mock world invariants', () => {
  for (const seed of [1, 7, 42]) {
    it(`holds over 40 simulated minutes (seed ${seed})`, () => {
      const w = new World({ seed, now: NOW, warmup: 0 });
      check(w);
      for (let i = 0; i < 2400; i++) {
        w.tick(1);
        if (i % 7 === 0) check(w);
      }
      expect(w.requests.length).toBeGreaterThan(100);
      expect(w.switches.length).toBeGreaterThan(0);
      // The foreign process is never touched, and is never called Moon-Pie's.
      expect(w.switches.some((s) => s.model_id === 'openjev-encoder')).toBe(false);
      const gpu3 = w.snapshot().gpus[3];
      expect(gpu3?.foreign_vram_mb).toBe(3200);
      expect(gpu3?.processes.some((x) => x.owner === 'foreign' && x.model === null && x.service === null)).toBe(true);
      expect(gpu3?.resident_models).not.toContain('openjev-encoder');
    });
  }

  it('is deterministic for a seed', () => {
    const run = (): string => {
      const w = new World({ seed: 9, now: NOW, warmup: 300 });
      return JSON.stringify([w.snapshot().gpus, w.switches.length, w.totals]);
    };
    expect(run()).toBe(run());
  });

  it('keeps the invariants through admin actions and API-submitted jobs', () => {
    const w = new World({ seed: 3, now: NOW, warmup: 60 });
    expect(w.setGpuDraining(1, true)).toBe(true);
    const held = w.submit({ model_id: 'qwen3.8-27b', route: '/v1/chat/completions' });
    const job = w.submit({ model_id: 'wan22-vace-fun', route: '/v1/videos', duration_s: 30, class: 'interactive' });
    for (let i = 0; i < 400; i++) {
      w.tick(1);
      if (i === 5) expect(w.unloadModel('flux2-klein-4b')).toBeNull();
      if (i === 40) w.finish(held, { output_tokens: 120 });
      if (i === 90) w.setGpuDraining(1, false);
      if (i === 120) w.loadModel('flux2-klein-4b');
      if (i === 200) w.patchModel('qwen3.8-27b', { capacity: 6, max_replicas: 2 });
      check(w);
    }
    expect(held.state).toBe('done');
    expect(w.poolSnapshot().gpus[1]?.draining).toBe(false);
    expect(['done', 'running', 'queued']).toContain(job.state);
    expect(w.requests.some((r) => r.id === `req_${held.id}` && r.output_tokens === 120)).toBe(true);
    expect(w.loadModel('openjev-encoder')).toMatch(/External/);
  });

  it('grows the LLM onto other GPUs under load and gives them back', () => {
    const w = new World({ seed: 11, now: NOW, warmup: 0 });
    let max = 0;
    for (let i = 0; i < 3600; i++) {
      w.tick(1);
      const n = w.replicas.filter((r) => r.model.id === 'qwen3.8-27b' && r.state !== 'draining').length;
      if (n > max) max = n;
    }
    expect(max).toBeGreaterThan(1);
    expect(w.switches.some((s) => s.model_id === 'qwen3.8-27b' && s.action === 'load' && s.cause.startsWith('queue deeper'))).toBe(true);
    expect(w.switches.some((s) => s.model_id === 'qwen3.8-27b' && s.action !== 'load')).toBe(true);
    // Switch ids are unique numbers, newest first, one row per GPU.
    const rows = w.switchRows(500);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.map((r) => r.time)).toEqual([...rows.map((r) => r.time)].sort((a, b) => b - a));
    const stats = switchStats(rows);
    const llm = stats.find((s) => s.model === 'qwen3.8-27b');
    expect(llm?.count).toBeGreaterThan(0);
    expect(llm?.fastest_ms as number).toBeLessThanOrEqual(llm?.avg_ms as number);
    expect(llm?.avg_ms as number).toBeLessThanOrEqual(llm?.slowest_ms as number);
  });

  it('fires and resolves alerts, one event per change', () => {
    const w = new World({ seed: 5, now: NOW, warmup: 30 });
    const events: MonitorAlert[] = [];
    w.onAlert((a) => events.push(a));
    const hot = w.gpus[2];
    if (!hot) throw new Error('no GPU 2');
    for (let i = 0; i < 45; i++) {
      hot.temp = 86;
      w.tick(1);
    }
    expect(events.map((e) => `${e.id}:${e.state}`)).toContain('gpu_temp_high:2:firing');
    expect(w.snapshot().alerts.find((a) => a.id === 'gpu_temp_high:2')?.state).toBe('firing');
    for (let i = 0; i < 400 && !events.some((e) => e.id === 'gpu_temp_high:2' && e.state === 'resolved'); i++) {
      hot.temp = Math.min(hot.temp, 60);
      w.tick(1);
    }
    const resolved = events.find((e) => e.id === 'gpu_temp_high:2' && e.state === 'resolved');
    expect(resolved?.resolved_at).toBeGreaterThan(resolved?.fired_at as number);
    expect(w.snapshot().alerts.find((a) => a.id === 'gpu_temp_high:2')?.state).toBe('resolved');
    expect(w.alertHistory.filter((a) => a.id === 'gpu_temp_high:2').map((a) => a.state)).toEqual(['resolved', 'firing']);
  });
});

describe('mock history', () => {
  const w = new World({ seed: 2, now: NOW, warmup: 900 });
  const nowS = w.now / 1000;

  it('serves every range with plausible, bounded values and the tier the real store would pick', () => {
    const ranges: [number, number, string][] = [[900, 5, 'raw'], [3600, 15, 'raw'], [6 * 3600, 60, '1m'], [24 * 3600, 300, '1m'], [7 * 86400, 1800, '1m'], [30 * 86400, 7200, '1h']];
    for (const [span, step, tier] of ranges) {
      const r = series(w, { metrics: ['gpu.util_pct'], from: nowS - span, to: nowS, step });
      expect(r.tier).toBe(tier);
      expect(r.series.map((s) => s.key)).toEqual([0, 1, 2, 3].map((i) => `gpu.util_pct{gpu=${i}}`));
      expect(r.times.length).toBeGreaterThan(100);
      expect(r.times.length).toBeLessThanOrEqual(2001);
      for (const s of r.series) {
        expect(s.unit).toBe('%');
        expect(s.avg).toHaveLength(r.times.length);
        for (const v of s.avg) {
          if (v === null) continue;
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(100);
        }
      }
    }
    // The mock was "installed" three weeks ago: the start of a 30-day range is a real gap (null), never zero.
    const month = series(w, { metrics: ['power.total_w'], from: nowS - 30 * 86400, to: nowS, step: 7200 });
    expect(month.series[0]?.avg[0]).toBeNull();
    expect(month.series[0]?.avg.at(-2)).toBeGreaterThan(100);
    expect(series(w, { metrics: ['power.gpus_w', 'power.cpu_w', 'power.dram_w', 'power.other_w'], from: nowS - 3600, to: nowS, step: 30 }).series.map((s) => s.key)).toEqual(['power.gpus_w', 'power.cpu_w', 'power.dram_w', 'power.other_w']);
    expect(series(w, { metrics: ['queue.waiting'], from: nowS - 600, to: nowS, step: 10 }).series.length).toBe(w.models.filter((m) => !m.external).length);
    expect(series(w, { metrics: ['gpu.temp_c'], labels: { gpu: '2' }, from: nowS - 600, to: nowS, step: 10 }).series.map((s) => s.labels)).toEqual([{ gpu: '2' }]);
  });

  it('builds stable usage buckets whose totals add up', () => {
    for (const range of ['1h', '24h', '7d', '30d'] as const) {
      for (const group of ['key', 'model', 'kind'] as const) {
        const u = usage(w, range, group, false);
        expect(u.rows.length).toBeGreaterThan(3);
        expect(u.until - u.since).toBeCloseTo(u.bucket_seconds * (u.rows[0]?.series.length ?? 0), 3);
        let requests = 0;
        for (const row of u.rows) {
          expect(row.series.reduce((n, b) => n + b.requests, 0)).toBe(row.totals.requests);
          expect(row.series.reduce((n, b) => n + b.output_tokens, 0)).toBe(row.totals.output_tokens);
          expect(row.totals.jobs).toBe(row.totals.images + row.totals.cutouts + row.totals.assets_3d + row.totals.sounds + row.totals.videos + row.totals.speech);
          expect(row.series[0]?.time).toBe(u.since);
          requests += row.totals.requests;
        }
        expect(u.totals.requests).toBe(requests);
        expect(JSON.stringify(usage(w, range, group, false))).toBe(JSON.stringify(u));
      }
    }
    expect(usage(w, '24h', 'key', true).rows).toEqual([]);
    expect(usage(w, '24h', 'key', false).rows.find((r) => r.type === 'session')?.id).toBe('session');
  });

  it('adds lifetime savings from the prices it reports', () => {
    const l = lifetime(w);
    const p = l.prices;
    expect(l.tokens.total_tokens).toBe(l.tokens.input_tokens + l.tokens.cached_tokens + l.tokens.output_tokens);
    expect(l.savings.llm).toBeCloseTo((l.tokens.input_tokens * p.llm_input_per_m + l.tokens.cached_tokens * p.llm_cached_input_per_m + l.tokens.output_tokens * p.llm_output_per_m) / 1e6, 1);
    expect(l.savings.total).toBeCloseTo(l.savings.llm + l.savings.images + l.savings.assets_3d + l.savings.sounds + l.savings.video, 1);
    expect(l.energy.cost).toBeCloseTo(l.energy.kwh * p.electricity_per_kwh, 0);
    expect(l.tokens.since).toBeLessThan(l.tokens.exact_since);
    expect(lifetime(w, true).savings.total).toBe(0);
    expect(lifetime(w, true).baseline).toBeNull();
  });
});

describe('monitor history ring', () => {
  it('keeps a bounded window per series key, oldest first, with gaps as NaN', () => {
    const w = new World({ seed: 4, now: NOW, warmup: 5 });
    const h = createMonitorHistory(50);
    for (let i = 0; i < 180; i++) {
      w.tick(1);
      appendMonitorSample(h, w.snapshot());
    }
    expect(h.length).toBe(50);
    expect(h.times).toHaveLength(50);
    expect(h.times[49]).toBe(w.now);
    expect((h.times[49] as number) - (h.times[0] as number)).toBe(49_000);
    expect(h.keys('gpu.temp_c')).toEqual([0, 1, 2, 3].map((i) => seriesKey('gpu.temp_c', 'gpu', i)));
    const temp = h.get('gpu.temp_c{gpu=0}');
    expect(temp).toHaveLength(50);
    expect(temp?.[49]).toBe(w.snapshot().gpus[0]?.temp_c);
    expect(h.get('llm.tokens_out_per_s')?.[49]).toBeCloseTo(w.snapshot().llm.tokens_out_per_s, 1);
    expect(h.get('nope')).toBeUndefined();
    expect(h.last('power.total_w')).toBe(w.snapshot().power.total_w);
    // A reading the server does not have leaves a gap, never a zero.
    const s = w.snapshot();
    appendMonitorSample(h, { ...s, time: s.time + 1, power: { ...s.power, total_w: null, wall_w: null }, gpus: s.gpus.map((g) => ({ ...g, fan_pct: null })) });
    expect(Number.isNaN(h.last('power.total_w'))).toBe(true);
    expect(Number.isNaN(h.last('gpu.fan_pct{gpu=1}'))).toBe(true);
    expect(h.last('power.gpus_w')).toBe(s.power.gpus_w);
    // A copy does not move when the original does.
    const frozen = h.clone();
    const v = frozen.version;
    appendMonitorSample(h, { ...s, time: s.time + 2 });
    expect(frozen.version).toBe(v);
    expect(frozen.times[49]).toBe((s.time + 1) * 1000);
  });

  it('stays bounded over many frames and drops series nobody writes any more', () => {
    const h = new MonitorHistory(16);
    for (let i = 0; i < 2000; i++) {
      h.push(i * 2000, (put) => {
        put('a', i);
        if (i < 10) put(seriesKey('queue.waiting', 'model', 'gone'), 1);
        put('never', null);
      });
    }
    expect(h.length).toBe(16);
    expect(Array.from(h.get('a') ?? [])).toEqual(Array.from({ length: 16 }, (_, k) => 1984 + k));
    expect(h.keys('queue.waiting')).toEqual([]);
    expect(h.get('queue.waiting{model=gone}')).toBeUndefined();
    expect(h.get('never')).toBeUndefined();
  });

  it('puts stored samples in front of the live ones, once', () => {
    const h = new MonitorHistory(100);
    for (let i = 0; i < 10; i++) h.push(1_000_000 + i * 2000, (put) => put('x', 100 + i));
    const stored: MonitorSeriesResponse = {
      from: 900, to: 1010, step_s: 10, tier: 'raw', times: [900, 910, 920, 930, 940, 950, 960, 970, 980, 990, 1000],
      series: [{ metric: 'x', labels: {}, key: 'x', unit: '', avg: [1, 2, null, 4, 5, 6, 7, 8, 9, 10, 11], min: [], max: [], last: [] }, { metric: 'y', labels: { gpu: '0' }, key: 'y{gpu=0}', unit: '', avg: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5], min: [], max: [], last: [] }],
    };
    h.seed(stored);
    // Buckets that end before the first live sample (t = 1000 s) are taken: 900..990.
    expect(h.length).toBe(20);
    const x = Array.from(h.get('x') ?? []);
    expect(x.slice(0, 2)).toEqual([1, 2]);
    expect(Number.isNaN(x[2] as number)).toBe(true);
    expect(x.slice(9, 12)).toEqual([10, 100, 101]);
    expect(h.times[0]).toBe(905_000);
    expect(Array.from(h.times)).toEqual([...h.times].sort((a, b) => a - b));
    expect(h.keys('y')).toEqual(['y{gpu=0}']);
    expect(Number.isNaN(h.last('y{gpu=0}'))).toBe(true);
    h.seed(stored);
    expect(h.length).toBe(20);
  });
});

describe('monitor stream folding', () => {
  const w = new World({ seed: 6, now: NOW, warmup: 20 });
  const first = structuredClone(w.snapshot());

  it('replaces only the sections a frame carries and keeps the identity of the rest', () => {
    w.tick(1);
    w.tick(1);
    const s = structuredClone(w.snapshot());
    const fast = applyMonitorEvent(first, { event: 'fast', data: { time: s.time, seq: s.seq, interval_s: 2, sections: { gpus: s.gpus, host: s.host, power: s.power, llm: s.llm, queues: s.queues } } });
    if (!fast) throw new Error('no snapshot');
    expect(fast.time).toBe(s.time);
    expect(fast.seq).toBe(s.seq);
    expect(fast.gpus).toEqual(s.gpus);
    expect(fast.gpus).not.toBe(first.gpus);
    for (const k of ['pool', 'generators', 'services', 'tunnel', 'fleet', 'auth', 'errors', 'alerts', 'health'] as const) expect(fast[k]).toBe(first[k]);
    const slow = applyMonitorEvent(fast, { event: 'slow', data: { time: s.time, seq: s.seq, interval_s: 2, sections: { pool: s.pool, tunnel: structuredClone(first.tunnel) } } });
    expect(slow?.gpus).toBe(fast.gpus);
    expect(slow?.pool).toEqual(s.pool);
    // A section that arrives unchanged keeps the old object, so nothing that reads it re-renders.
    expect(slow?.tunnel).toBe(first.tunnel);
    expect(applyMonitorEvent(null, { event: 'fast', data: { time: 1, seq: 1, interval_s: 2, sections: {} } })).toBeNull();
    expect(applyMonitorEvent(fast, { event: 'snapshot', data: s })).toBe(s);
  });

  it('shares structure below the section level', () => {
    const a = { list: [{ id: 1, v: 1 }, { id: 2, v: 2 }], n: 1 };
    const b = { list: [{ id: 1, v: 1 }, { id: 2, v: 3 }], n: 1 };
    const out = shareStructure(a, b);
    expect(out).toEqual(b);
    expect(out.list[0]).toBe(a.list[0]);
    expect(out.list[1]).not.toBe(a.list[1]);
    expect(shareStructure(a, structuredClone(a))).toBe(a);
    expect(shareStructure([1, 2], [1, 2, 3])).toEqual([1, 2, 3]);
    expect(shareStructure({ a: 1 }, { a: 1, b: undefined })).toEqual({ a: 1, b: undefined });
  });

  it('merges alert events into the list: firing first, one entry per alert', () => {
    const mk = (id: string, state: MonitorAlert['state'], fired_at: number): MonitorAlert => ({ id, rule: id, severity: 'warning', state, title: id, message: '', value: null, threshold: null, fired_at, resolved_at: state === 'resolved' ? fired_at + 60 : null });
    let list = mergeMonitorAlert([], mk('a', 'firing', 10));
    list = mergeMonitorAlert(list, mk('b', 'firing', 20));
    expect(list.map((a) => a.id)).toEqual(['b', 'a']);
    list = mergeMonitorAlert(list, mk('a', 'resolved', 10));
    expect(list.map((a) => `${a.id}:${a.state}`)).toEqual(['b:firing', 'a:resolved']);
    const s = applyMonitorEvent(first, { event: 'alert', data: { time: 30, alert: mk('a', 'firing', 30) } });
    expect(s?.alerts.map((a) => a.id)).toContain('a');
    expect(s?.gpus).toBe(first.gpus);
  });
});
