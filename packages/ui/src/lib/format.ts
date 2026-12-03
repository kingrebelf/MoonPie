/** Pure formatters shared by every Moon-Pie surface. Covered by test/format.test.ts. */

const DASH = '–';

function ok(n: number | null | undefined): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function trim(n: number, digits: number): string {
  return n.toFixed(digits).replace(/\.0+$|(\.\d*?[1-9])0+$/, '$1');
}

/** Compact number: 950, 1.2k, 3.4M, 5.6B. */
export function formatNumber(n: number | null | undefined, digits = 1): string {
  if (!ok(n)) return DASH;
  const a = Math.abs(n);
  if (a < 1000) return trim(n, a < 10 && !Number.isInteger(n) ? Math.max(digits, 1) : Number.isInteger(n) ? 0 : digits);
  const units = ['k', 'M', 'B', 'T'];
  let v = n;
  let u = -1;
  while (Math.abs(v) >= 999.95 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return trim(v, digits) + units[u];
}

/** Full number with thousands separators: 1,234,567. */
export function formatInt(n: number | null | undefined): string {
  if (!ok(n)) return DASH;
  return Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Bytes with binary units: 512 B, 1.5 KiB, 2.3 GiB. */
export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (!ok(bytes)) return DASH;
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let v = bytes;
  let u = 0;
  while (Math.abs(v) >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 ? Math.round(v) : trim(v, digits)} ${units[u]}`;
}

/** Mebibytes in, human out: 512 MiB, 23.4 GiB. */
export function formatMb(mb: number | null | undefined, digits = 1): string {
  if (!ok(mb)) return DASH;
  const a = Math.abs(mb);
  if (a < 1024) return `${Math.round(mb)} MiB`;
  if (a < 1024 * 1024) return `${trim(mb / 1024, digits)} GiB`;
  return `${trim(mb / 1024 / 1024, digits)} TiB`;
}

/** GiB value only (no unit) from MiB, for "18.2 / 32 GiB" pairs. */
export function mbToGb(mb: number | null | undefined, digits = 1): string {
  if (!ok(mb)) return DASH;
  return trim(mb / 1024, digits);
}

/** Duration from milliseconds: 340 ms, 2.3 s, 4m 05s, 1h 04m, 3d 2h. */
export function formatDuration(ms: number | null | undefined): string {
  if (!ok(ms)) return DASH;
  const a = Math.abs(ms);
  const sign = ms < 0 ? '-' : '';
  if (a < 1000) return `${sign}${Math.round(a)} ms`;
  if (a < 60_000) return `${sign}${trim(a / 1000, a < 10_000 ? 1 : 0)} s`;
  const s = Math.floor(a / 1000);
  const pad = (n: number) => n.toString().padStart(2, '0');
  if (s < 3600) return `${sign}${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  if (s < 86_400) return `${sign}${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m`;
  return `${sign}${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

/** Duration from seconds. */
export function formatSeconds(s: number | null | undefined): string {
  return ok(s) ? formatDuration(s * 1000) : DASH;
}

/** "just now", "12s ago", "5m ago", "3h ago", "2d ago", "in 4m". */
export function formatRelativeTime(ts: number | Date | null | undefined, now: number = Date.now()): string {
  if (ts == null) return DASH;
  const t = ts instanceof Date ? ts.getTime() : ts;
  if (!Number.isFinite(t)) return DASH;
  const diff = now - t;
  const a = Math.abs(diff);
  if (a < 5_000) return 'just now';
  let v: string;
  if (a < 60_000) v = `${Math.floor(a / 1000)}s`;
  else if (a < 3_600_000) v = `${Math.floor(a / 60_000)}m`;
  else if (a < 86_400_000) v = `${Math.floor(a / 3_600_000)}h`;
  else if (a < 30 * 86_400_000) v = `${Math.floor(a / 86_400_000)}d`;
  else if (a < 365 * 86_400_000) v = `${Math.floor(a / (30 * 86_400_000))}mo`;
  else v = `${Math.floor(a / (365 * 86_400_000))}y`;
  return diff >= 0 ? `${v} ago` : `in ${v}`;
}

/** 87 W, 1.24 kW. */
export function formatWatts(w: number | null | undefined): string {
  if (!ok(w)) return DASH;
  return Math.abs(w) >= 1000 ? `${trim(w / 1000, 2)} kW` : `${Math.round(w)} W`;
}

/** Energy: 420 Wh, 3.2 kWh, 1.4 MWh. */
export function formatEnergy(wh: number | null | undefined): string {
  if (!ok(wh)) return DASH;
  const a = Math.abs(wh);
  if (a < 1000) return `${Math.round(wh)} Wh`;
  if (a < 1_000_000) return `${trim(wh / 1000, 1)} kWh`;
  return `${trim(wh / 1_000_000, 2)} MWh`;
}

const CURRENCY_SYMBOL: Record<string, string> = { USD: '$', EUR: '€', GBP: '£', CAD: 'CA$', AUD: 'A$', JPY: '¥' };

/** $0.042, $1.20, $1,234, $12.3k. Small amounts keep more precision. */
export function formatCurrency(amount: number | null | undefined, currency = 'USD'): string {
  if (!ok(amount)) return DASH;
  const sym = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  const a = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';
  if (a === 0) return `${sym}0.00`;
  if (a < 1) return `${sign}${sym}${a.toFixed(a < 0.1 ? 3 : 2)}`;
  if (a < 1000) return `${sign}${sym}${a.toFixed(2)}`;
  if (a < 100_000) return `${sign}${sym}${formatInt(a)}`;
  return `${sign}${sym}${formatNumber(a)}`;
}

/** Percent from a 0..1 ratio (default) or a 0..100 value (`scale: 100`). */
export function formatPercent(v: number | null | undefined, opts: { scale?: 1 | 100; digits?: number } = {}): string {
  if (!ok(v)) return DASH;
  const pct = (opts.scale ?? 1) === 1 ? v * 100 : v;
  const digits = opts.digits ?? (Math.abs(pct) < 10 && pct !== 0 && !Number.isInteger(pct) ? 1 : 0);
  return `${pct.toFixed(digits)}%`;
}

/** Token counts: 812, 4.2k, 1.3M. */
export function formatTokens(n: number | null | undefined): string {
  return formatNumber(n, 1);
}

/** 42.5 tok/s, 128 tok/s. */
export function formatTokPerSec(n: number | null | undefined, withUnit = true): string {
  if (!ok(n)) return DASH;
  const v = Math.abs(n) < 100 ? trim(n, 1) : Math.round(n).toString();
  return withUnit ? `${v} tok/s` : v;
}

/** Wall-clock time: 14:03:27 (or 14:03 without seconds). */
export function formatClock(ts: number | Date | null | undefined, opts: { seconds?: boolean; utc?: boolean } = {}): string {
  if (ts == null) return DASH;
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return DASH;
  const pad = (n: number) => n.toString().padStart(2, '0');
  const h = opts.utc ? d.getUTCHours() : d.getHours();
  const m = opts.utc ? d.getUTCMinutes() : d.getMinutes();
  const s = opts.utc ? d.getUTCSeconds() : d.getSeconds();
  return opts.seconds === false ? `${pad(h)}:${pad(m)}` : `${pad(h)}:${pad(m)}:${pad(s)}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Short date: "23 Nov" or "23 Nov 2025" when the year differs from now. */
export function formatDate(ts: number | Date | null | undefined, now: number = Date.now()): string {
  if (ts == null) return DASH;
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return DASH;
  const base = `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return d.getFullYear() === new Date(now).getFullYear() ? base : `${base} ${d.getFullYear()}`;
}

/** "23 Nov 14:03". */
export function formatDateTime(ts: number | Date | null | undefined, now: number = Date.now()): string {
  if (ts == null) return DASH;
  return `${formatDate(ts, now)} ${formatClock(ts, { seconds: false })}`;
}

/** Axis tick label for a time axis, chosen by the tick step. */
export function formatTimeTick(ts: number, stepMs: number): string {
  if (stepMs >= 86_400_000) return formatDate(ts);
  if (stepMs >= 60_000) return formatClock(ts, { seconds: false });
  return formatClock(ts);
}

/** Temperature: 71 °C. */
export function formatTemp(c: number | null | undefined): string {
  return ok(c) ? `${Math.round(c)} °C` : DASH;
}

/** MB/s rates: 0.4 MB/s, 12 MB/s, 1.2 GB/s. */
export function formatRateMb(mbps: number | null | undefined): string {
  if (!ok(mbps)) return DASH;
  const a = Math.abs(mbps);
  if (a >= 1000) return `${trim(mbps / 1000, 1)} GB/s`;
  if (a < 1 && a > 0) return `${trim(mbps * 1000, 0)} kB/s`;
  return `${trim(mbps, a < 10 ? 1 : 0)} MB/s`;
}
