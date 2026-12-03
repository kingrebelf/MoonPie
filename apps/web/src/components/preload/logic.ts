/**
 * Pure helpers of the model-memory views (Settings → Memory, the Models badges, the Monitor panel): RAM bar maths,
 * badge words, polling cadence and the body of an Apply. No React, no requests, so they are easy to test.
 */
import type { PreloadApplyRequest, PreloadMode, PreloadModelStatus, PreloadModeSetting, PreloadPlan, PreloadRam, PreloadState, PreloadStatus } from '@moonpie/shared';

export const MB_PER_GB = 1024;

/** MiB to "12.3 GB" (GiB, written GB as the rest of the UI does for RAM). */
export function gb(mb: number | null | undefined, digits = 1): string {
  if (mb == null || !Number.isFinite(mb)) return '—';
  const v = mb / MB_PER_GB;
  return `${v >= 100 ? Math.round(v) : v.toFixed(digits).replace(/\.0$/, '')} GB`;
}
export const bytesToMb = (b: number): number => b / (1024 * 1024);

/* ---------------- RAM bar ---------------- */

export type RamSegmentId = 'processes' | 'kv' | 'pinned' | 'model_cache' | 'other_cache' | 'other_used' | 'free';

export interface RamSegment {
  id: RamSegmentId;
  label: string;
  mb: number;
  /** Share of the total, 0..100. */
  pct: number;
  /** CSS colour (a token). */
  color: string;
  /** Free space is drawn as empty track. */
  empty?: boolean;
  hint: string;
}

const SEGMENTS: { id: RamSegmentId; key: keyof PreloadRam; label: string; color: string; hint: string; empty?: boolean }[] = [
  { id: 'processes', key: 'processes_mb', label: 'Model processes', color: 'var(--mp-violet)', hint: 'llama-server and generator workers' },
  { id: 'kv', key: 'kv_cache_mb', label: 'KV caches', color: 'var(--mp-violet-soft)', hint: 'host-RAM prompt caches the live replicas may still fill' },
  { id: 'pinned', key: 'pinned_mb', label: 'Pinned copies', color: 'var(--mp-gold)', hint: 'model files copied to tmpfs; guaranteed in RAM' },
  { id: 'model_cache', key: 'model_cache_mb', label: 'Model page cache', color: 'var(--mp-ok)', hint: 'warm model files; the kernel can take it back' },
  { id: 'other_cache', key: 'other_cache_mb', label: 'Other cache', color: 'var(--mp-info-soft)', hint: 'page cache and buffers of everything else' },
  { id: 'other_used', key: 'other_used_mb', label: 'Other used', color: 'var(--mp-ink-3)', hint: 'the OS and other programs' },
  { id: 'free', key: 'free_mb', label: 'Free', color: 'var(--mp-ink-4)', hint: 'not used at all', empty: true },
];

const pos = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/**
 * The stacked RAM bar, left to right: processes, KV caches, pinned copies, model page cache, other cache, other used,
 * free. Shares are of `total_mb`, or of the sum when the parts add up to more (a racy reading), so they never pass 100.
 */
export function ramSegments(ram: PreloadRam): RamSegment[] {
  const parts = SEGMENTS.map((s) => ({ ...s, mb: pos(ram[s.key]) }));
  const sum = parts.reduce((a, p) => a + p.mb, 0);
  const total = Math.max(pos(ram.total_mb), sum, 1e-9);
  return parts.map(({ id, label, color, hint, empty, mb }) => ({ id, label, mb, pct: (mb / total) * 100, color, hint, ...(empty ? { empty } : {}) }));
}

export interface RamMarker {
  id: 'floor' | 'reserve' | 'headroom';
  label: string;
  mb: number;
  /** Position of the marker from the left, 0..100 (where this kept-free zone begins). */
  at: number;
}

/**
 * What preloading keeps free, stacked from the right end of the bar: the floor, then the pool's host-RAM reserve,
 * then the headroom for model processes that may still start. Each marker sits where its zone begins, so everything
 * left of the leftmost one is what pinned copies and warm files may use. Zones of 0 MiB are left out.
 */
export function ramMarkers(ram: PreloadRam): RamMarker[] {
  const total = Math.max(pos(ram.total_mb), 1e-9);
  const zones: [RamMarker['id'], string, number][] = [
    ['floor', 'Floor', pos(ram.floor_mb)],
    ['reserve', 'Pool reserve', pos(ram.reserve_mb)],
    ['headroom', 'Process headroom', pos(ram.headroom_mb)],
  ];
  const out: RamMarker[] = [];
  let fromRight = 0;
  for (const [id, label, mb] of zones) {
    if (mb <= 0) continue;
    fromRight += mb;
    out.push({ id, label, mb, at: Math.max(0, 100 - (fromRight / total) * 100) });
  }
  return out;
}

/** A RAM reading for the bar after a plan: pinned and warm as planned, the rest of today's reading kept. */
export function ramAfterPlan(ram: PreloadRam, plan: PreloadPlan): PreloadRam {
  const t = plan.totals;
  const pinned = pos(t.pinned_mb);
  const warm = pos(t.warm_mb);
  const fixed = pos(ram.processes_mb) + pos(ram.kv_cache_mb) + pos(ram.other_used_mb);
  const total = pos(t.total_mb) || pos(ram.total_mb);
  // Other cache gives way first (the kernel drops it), then free space.
  const room = Math.max(0, total - fixed - pinned - warm);
  const otherCache = Math.min(pos(ram.other_cache_mb), room);
  return {
    ...ram, total_mb: total, pinned_mb: pinned, model_cache_mb: warm, other_cache_mb: otherCache, free_mb: Math.max(0, room - otherCache),
    floor_mb: pos(t.floor_mb) || ram.floor_mb, headroom_mb: pos(t.headroom_mb) || ram.headroom_mb,
  };
}

/* ---------------- states, badges, polling ---------------- */

export const BUSY_STATES: readonly PreloadState[] = ['queued', 'warming', 'pinning'];
export const isBusy = (state: PreloadState): boolean => BUSY_STATES.includes(state);

/** Poll fast while anything is queued, warming or pinning; slowly otherwise. */
export function pollMs(status: PreloadStatus | undefined): number {
  return status?.models.some((m) => isBusy(m.state)) ? 2000 : 10_000;
}

/** Share of the current job done, 0..100, or null. */
export function progressPct(m: Pick<PreloadModelStatus, 'progress'>): number | null {
  const p = m.progress;
  if (!p || !(p.total_bytes > 0)) return null;
  return Math.max(0, Math.min(100, (p.done_bytes / p.total_bytes) * 100));
}

export interface PreloadBadgeInfo {
  text: string;
  tone: 'gold' | 'ok' | 'info' | 'warn' | 'danger' | 'neutral';
  title: string;
}

/**
 * The small badge of a model on the Models page: "Pinned", "Warm 87%", "Warming 42%", "Pinning 10%", "Queued",
 * "Preload failed". Nothing for a model that is off, or that the status does not know.
 */
export function preloadBadge(m: PreloadModelStatus | undefined | null): PreloadBadgeInfo | null {
  if (!m) return null;
  const pct = (v: number | null): string => (v == null ? '' : ` ${Math.round(v)}%`);
  if (m.state === 'warming' || m.state === 'pinning') {
    const word = m.state === 'warming' ? 'Warming' : 'Pinning';
    return { text: `${word}${pct(progressPct(m))}`, tone: 'info', title: `${word} into RAM now` };
  }
  if (m.state === 'queued') return { text: 'Queued', tone: 'neutral', title: 'Waiting for its turn to be read into RAM' };
  if (m.pinned) return { text: 'Pinned', tone: 'gold', title: 'A copy is pinned in RAM; loads read memory, not the disk' };
  if (m.mode === 'off') return null;
  if (m.state === 'error' && m.last_error) return { text: 'Preload failed', tone: 'danger', title: m.last_error };
  if (m.mode === 'warm' || m.mode === 'pin') {
    if (m.cached_pct == null) return { text: 'Warm', tone: 'ok', title: 'Kept in the page cache' };
    return { text: `Warm${pct(m.cached_pct)}`, tone: m.cached_pct >= 90 ? 'ok' : 'warn', title: `${Math.round(m.cached_pct)}% of its files are in the page cache` };
  }
  return null;
}

/** The badge of a model id, from a status that may be missing (route not there yet, an error): null then. */
export function badgeFor(status: PreloadStatus | undefined | null, id: string): PreloadBadgeInfo | null {
  return preloadBadge(status?.models?.find((m) => m.id === id));
}

/* ---------------- words ---------------- */

export const MODE_WORDS: Record<PreloadMode, { label: string; short: string }> = {
  off: { label: 'Off', short: 'Off' },
  warm: { label: 'Keep warm', short: 'Warm' },
  pin: { label: 'Pin in RAM', short: 'Pinned' },
};

export const STATE_WORDS: Record<PreloadState, string> = {
  idle: 'Idle', queued: 'Queued', warming: 'Warming', pinning: 'Pinning', done: 'Done', paused: 'Paused', error: 'Failed', cancelled: 'Cancelled',
};

/** Options of a model's mode select; pin disabled where the model cannot load from a copy. */
export function modeOptions(m: Pick<PreloadModelStatus, 'pin_supported'>, defaultMode: PreloadMode): { value: PreloadModeSetting; label: string; disabled?: boolean }[] {
  return [
    { value: 'default', label: `Default (${MODE_WORDS[defaultMode].label.toLowerCase()})` },
    { value: 'off', label: MODE_WORDS.off.label },
    { value: 'warm', label: MODE_WORDS.warm.label },
    { value: 'pin', label: m.pin_supported ? MODE_WORDS.pin.label : `${MODE_WORDS.pin.label} (llama-server only)`, ...(m.pin_supported ? {} : { disabled: true }) },
  ];
}

export const PIN_UNSUPPORTED = 'Pin needs a model that loads from the copy: llama-server models only. This one reads its own files, so keep it warm instead.';

/** "8.2 of 19 GB · 410 MB/s · 23 s left". */
export function progressText(m: Pick<PreloadModelStatus, 'progress'>): string | null {
  const p = m.progress;
  if (!p) return null;
  const parts = [`${gb(bytesToMb(p.done_bytes))} of ${gb(bytesToMb(p.total_bytes))}`];
  if (p.mb_per_s > 0) parts.push(`${Math.round(p.mb_per_s)} MB/s`);
  if (p.eta_s != null) parts.push(`${secondsText(p.eta_s)} left`);
  return parts.join(' · ');
}

export function secondsText(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s)) return '—';
  if (s < 60) return `${Math.round(s)} s`;
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return m < 60 ? `${m} min${r ? ` ${r} s` : ''}` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function diskText(d: PreloadModelStatus['disk']): string {
  const kind = d.rotational == null ? null : d.rotational ? 'HDD' : 'SSD';
  return [d.mount, d.device, kind].filter(Boolean).join(' · ') || '—';
}

/* ---------------- plan ---------------- */

/** Body of Apply for a plan: every entry's proposed mode, and start now. */
export function applyBodyFromPlan(plan: PreloadPlan, run = true): PreloadApplyRequest {
  return { modes: Object.fromEntries(plan.entries.map((e) => [e.id, e.proposed])), run };
}

/** The plan in priority order (the order the planner fills RAM in). */
export function sortPlan(plan: PreloadPlan): PreloadPlan['entries'] {
  return [...plan.entries].sort((a, b) => a.rank - b.rank);
}

/** How many entries the plan changes. */
export const planChanges = (plan: PreloadPlan): number => plan.entries.filter((e) => e.current !== e.proposed).length;
