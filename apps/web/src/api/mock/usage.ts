/** Deterministic usage history: the same bucket always holds the same numbers, so charts are stable between polls. */
import type { MonitorUsageBucket, MonitorUsageCounts, PoolModelKind, UsageRange } from '../types';
import { hash01, hashStr } from './rng';
import { diurnal } from './world';
import type { KeyRef } from './world';

/** Range → [bucket seconds, bucket count], as the legacy usage panel used. */
export const RANGES: Record<UsageRange, [number, number]> = { '1h': [60, 60], '24h': [1800, 48], '7d': [14400, 42], '30d': [86400, 30] };

type ModelKind = PoolModelKind;

/** One bucket of the simulation's usage history (epoch ms; the simulation's own field names). `monitorCounts` turns it into the contract's counts. */
export interface UsageBucket {
  time: number;
  requests: number;
  tokens_fresh: number;
  tokens_cached: number;
  tokens_output: number;
  images: number;
  assets_3d: number;
  sounds: number;
  videos: number;
  video_seconds: number;
  /** Jobs that are none of the above: cut-outs, voice, avatar. */
  other_jobs: number;
  generation_seconds: number;
  failed: number;
}

/** Mean activity per hour of one usage source. */
export interface UsageProfile {
  llm_requests: number;
  images: number;
  assets_3d: number;
  sounds: number;
  videos: number;
  other_jobs: number;
}

export function keyProfile(k: KeyRef, enabled = true): UsageProfile {
  const w = enabled ? k.weight : 0;
  const has = (s: string): boolean => (k.scopes as string[]).includes(s);
  return {
    llm_requests: has('llm') ? w * 42 : 0, images: has('images') ? w * 9 : 0, assets_3d: has('3d') ? w * 2.4 : 0, sounds: has('sound') ? w * 3.5 : 0,
    videos: has('video') ? w * 0.35 : 0, other_jobs: has('voice') ? w * 1.2 : 0,
  };
}

export function kindProfile(kind: ModelKind, share = 1): UsageProfile {
  const p: UsageProfile = { llm_requests: 0, images: 0, assets_3d: 0, sounds: 0, videos: 0, other_jobs: 0 };
  if (kind === 'llm') p.llm_requests = 700 * share;
  else if (kind === 'image') p.images = 118 * share;
  else if (kind === '3d') p.assets_3d = 31 * share;
  else if (kind === 'sound') p.sounds = 48 * share;
  else if (kind === 'video') p.videos = 3.6 * share;
  else if (kind !== 'external') p.other_jobs = 9 * share;
  return p;
}

export function emptyTotals(): Omit<UsageBucket, 'time'> {
  return { requests: 0, tokens_fresh: 0, tokens_cached: 0, tokens_output: 0, images: 0, assets_3d: 0, sounds: 0, videos: 0, video_seconds: 0, other_jobs: 0, generation_seconds: 0, failed: 0 };
}

function count(mean: number, seed: number, i: number, salt: number): number {
  if (mean <= 0) return 0;
  const jitter = 0.55 + 0.9 * hash01(i, seed + salt);
  const v = mean * jitter;
  // Small means become occasional whole events rather than a constant zero.
  return v >= 3 ? Math.round(v) : Math.floor(v) + (hash01(i, seed + salt + 101) < v - Math.floor(v) ? 1 : 0);
}

export function usageBucket(id: string, p: UsageProfile, time: number, bucket_s: number, now: number): UsageBucket {
  const seed = hashStr(id);
  const i = Math.floor(time / (bucket_s * 1000));
  const hours = (Math.min(now, time + bucket_s * 1000) - time) / 3_600_000;
  const rhythm = bucket_s >= 86400 ? (new Date(time).getDay() % 6 === 0 ? 0.7 : 1) * 0.95 : 0.3 + 1.4 * diurnal(time + bucket_s * 500);
  const f = Math.max(0, hours) * rhythm;
  const llm = count(p.llm_requests * f, seed, i, 1);
  const images = count(p.images * f, seed, i, 2);
  const a3d = count(p.assets_3d * f, seed, i, 3);
  const sounds = count(p.sounds * f, seed, i, 4);
  const videos = count(p.videos * f, seed, i, 5);
  const other = count(p.other_jobs * f, seed, i, 6);
  const requests = llm + images + a3d + sounds + videos + other;
  return {
    time, requests,
    tokens_fresh: Math.round(llm * (900 + 1100 * hash01(i, seed + 7))),
    tokens_cached: Math.round(llm * (1700 + 2200 * hash01(i, seed + 8))),
    tokens_output: Math.round(llm * (240 + 220 * hash01(i, seed + 9))),
    images, assets_3d: a3d, sounds, videos, video_seconds: videos * 5, other_jobs: other,
    generation_seconds: Math.round(images * 6.2 + a3d * 36 + sounds * 8.5 + videos * 148 + other * 9),
    failed: count(requests * 0.014, seed, i, 10),
  };
}

export function usageSeries(id: string, p: UsageProfile, range: UsageRange, now: number): { since: number; until: number; bucket_s: number; series: UsageBucket[]; totals: Omit<UsageBucket, 'time'> } {
  const [bucket_s, n] = RANGES[range];
  const step = bucket_s * 1000;
  const end = Math.floor(now / step) * step;
  const since = end - (n - 1) * step;
  const series: UsageBucket[] = [];
  const totals = emptyTotals();
  for (let k = 0; k < n; k++) {
    const b = usageBucket(id, p, since + k * step, bucket_s, now);
    series.push(b);
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += b[key];
  }
  return { since, until: end + step, bucket_s, series, totals };
}

/** The contract's usage counts (`MonitorUsageCounts`) for one simulated bucket. `other` says what the uncategorised jobs are. */
export function monitorCounts(b: Omit<UsageBucket, 'time'>, other: 'cutouts' | 'speech' = 'speech'): MonitorUsageCounts {
  return {
    requests: b.requests, failed: b.failed, input_tokens: b.tokens_fresh, cached_tokens: b.tokens_cached, output_tokens: b.tokens_output,
    images: b.images, cutouts: other === 'cutouts' ? b.other_jobs : 0, assets_3d: b.assets_3d, sounds: b.sounds, videos: b.videos, video_seconds: b.video_seconds,
    speech: other === 'speech' ? b.other_jobs : 0, jobs: b.images + b.assets_3d + b.sounds + b.videos + b.other_jobs, generation_seconds: b.generation_seconds,
  };
}

export function emptyCounts(): MonitorUsageCounts {
  return monitorCounts(emptyTotals());
}

export function addCounts(into: MonitorUsageCounts, b: MonitorUsageCounts): void {
  for (const k of Object.keys(into) as (keyof MonitorUsageCounts)[]) into[k] += b[k];
}

/** One usage source over a range, in the contract's shape: epoch seconds, `MonitorUsageBucket`. `nowMs` is the world's clock. */
export function monitorUsageSeries(id: string, p: UsageProfile, range: UsageRange, nowMs: number, other: 'cutouts' | 'speech' = 'speech'): { since: number; until: number; bucket_seconds: number; series: MonitorUsageBucket[]; totals: MonitorUsageCounts } {
  const u = usageSeries(id, p, range, nowMs);
  return {
    since: u.since / 1000, until: u.until / 1000, bucket_seconds: u.bucket_s,
    series: u.series.map((b) => ({ time: b.time / 1000, ...monitorCounts(b, other) })),
    totals: monitorCounts(u.totals, other),
  };
}
