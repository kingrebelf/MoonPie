/** Pure chart math. No DOM, no React. Covered by test/math.test.ts. */

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** [min, max] of the finite values; [0, 0] when there are none. */
export function extent(values: ArrayLike<number>): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo === Infinity ? [0, 0] : [lo, hi];
}

export interface LinearScale {
  (v: number): number;
  invert(px: number): number;
  domain: readonly [number, number];
  range: readonly [number, number];
}

/** Linear map domain -> range. A zero-width domain maps everything to the range start. */
export function scaleLinear(domain: readonly [number, number], range: readonly [number, number]): LinearScale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const dd = d1 - d0;
  const k = dd === 0 ? 0 : (r1 - r0) / dd;
  const f = ((v: number) => r0 + (v - d0) * k) as LinearScale;
  f.invert = (px: number) => (k === 0 ? d0 : d0 + (px - r0) / k);
  f.domain = domain;
  f.range = range;
  return f;
}

/** A "nice" step (1, 2, 2.5, 5 x 10^n) that splits `span` into about `count` intervals. */
export function niceStep(span: number, count = 5): number {
  if (!(span > 0) || count <= 0) return 1;
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return nice * mag;
}

/** Round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [];
  if (min === max) return [min];
  if (min > max) [min, max] = [max, min];
  const step = niceStep(max - min, count);
  const start = Math.ceil(min / step - 1e-9) * step;
  const out: number[] = [];
  for (let v = start; v <= max + step * 1e-9; v += step) {
    out.push(Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12)));
  }
  return out;
}

/** Upper bound rounded up to a nice tick, for a y axis that starts at zero. */
export function niceMax(max: number, count = 4): number {
  if (!(max > 0)) return 1;
  const step = niceStep(max, count);
  return Math.ceil(max / step - 1e-9) * step;
}

const TIME_STEPS_MS = [
  1_000, 2_000, 5_000, 10_000, 15_000, 30_000,
  60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000,
  3_600_000, 7_200_000, 10_800_000, 21_600_000, 43_200_000,
  86_400_000, 172_800_000, 604_800_000,
];

/** Tick positions (epoch ms) on round wall-clock boundaries, plus the step chosen. `tzOffsetMin` is a Date#getTimezoneOffset() value. */
export function timeTicks(from: number, to: number, count = 6, tzOffsetMin = 0): { ticks: number[]; step: number } {
  const span = to - from;
  if (!(span > 0)) return { ticks: [], step: 0 };
  const target = span / Math.max(1, count);
  let step = TIME_STEPS_MS[TIME_STEPS_MS.length - 1] as number;
  for (const s of TIME_STEPS_MS) {
    if (s >= target) {
      step = s;
      break;
    }
  }
  const off = tzOffsetMin * 60_000;
  const first = Math.ceil((from - off) / step) * step + off;
  const ticks: number[] = [];
  for (let t = first; t <= to; t += step) ticks.push(t);
  return { ticks, step };
}

/** Index of the first element >= x in a sorted array (lower bound). */
export function bisectLeft(sorted: ArrayLike<number>, x: number, lo = 0, hi = sorted.length): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as number) < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index of the element nearest to x in a sorted array; -1 when empty. */
export function nearestIndex(sorted: ArrayLike<number>, x: number, length = sorted.length): number {
  if (length <= 0) return -1;
  const i = bisectLeft(sorted, x, 0, length);
  if (i <= 0) return 0;
  if (i >= length) return length - 1;
  return x - (sorted[i - 1] as number) <= (sorted[i] as number) - x ? i - 1 : i;
}

/**
 * Min/max bucket downsampling: keeps the envelope of the signal, so spikes survive. Returns the indices to keep,
 * in order. `buckets` is roughly half the output size.
 */
export function downsampleMinMax(values: ArrayLike<number>, buckets: number, start = 0, end = values.length): number[] {
  const n = end - start;
  if (n <= 0) return [];
  if (buckets <= 0 || n <= buckets * 2) {
    const all: number[] = new Array(n);
    for (let i = 0; i < n; i++) all[i] = start + i;
    return all;
  }
  const out: number[] = [];
  const size = n / buckets;
  for (let b = 0; b < buckets; b++) {
    const s = start + Math.floor(b * size);
    const e = Math.min(end, start + Math.floor((b + 1) * size));
    let lo = s;
    let hi = s;
    for (let i = s; i < e; i++) {
      const v = values[i] as number;
      if (v < (values[lo] as number)) lo = i;
      if (v > (values[hi] as number)) hi = i;
    }
    if (lo === hi) out.push(lo);
    else if (lo < hi) out.push(lo, hi);
    else out.push(hi, lo);
  }
  if (out[0] !== start) out.unshift(start);
  if (out[out.length - 1] !== end - 1) out.push(end - 1);
  return out;
}

/** Largest-Triangle-Three-Buckets downsampling. Returns kept indices. */
export function lttb(xs: ArrayLike<number>, ys: ArrayLike<number>, threshold: number): number[] {
  const n = Math.min(xs.length, ys.length);
  if (threshold >= n || threshold < 3) {
    const all: number[] = new Array(n);
    for (let i = 0; i < n; i++) all[i] = i;
    return all;
  }
  const out: number[] = [0];
  const every = (n - 2) / (threshold - 2);
  let a = 0;
  for (let i = 0; i < threshold - 2; i++) {
    const avgStart = Math.floor((i + 1) * every) + 1;
    const avgEnd = Math.min(Math.floor((i + 2) * every) + 1, n);
    let ax = 0;
    let ay = 0;
    const len = Math.max(1, avgEnd - avgStart);
    for (let j = avgStart; j < avgEnd; j++) {
      ax += xs[j] as number;
      ay += ys[j] as number;
    }
    ax /= len;
    ay /= len;
    const from = Math.floor(i * every) + 1;
    const to = Math.floor((i + 1) * every) + 1;
    const px = xs[a] as number;
    const py = ys[a] as number;
    let best = -1;
    let pick = from;
    for (let j = from; j < to; j++) {
      const area = Math.abs((px - ax) * ((ys[j] as number) - py) - (px - (xs[j] as number)) * (ay - py));
      if (area > best) {
        best = area;
        pick = j;
      }
    }
    out.push(pick);
    a = pick;
  }
  out.push(n - 1);
  return out;
}

/**
 * Stack series on top of each other. Input: series[s][i]. Output: per series, [y0, y1] arrays.
 * Non-finite and negative values count as 0.
 */
export function stack(series: ArrayLike<number>[]): { y0: number[]; y1: number[] }[] {
  const n = series.reduce((m, s) => Math.max(m, s.length), 0);
  const base = new Array<number>(n).fill(0);
  return series.map((s) => {
    const y0 = new Array<number>(n);
    const y1 = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const raw = s[i] as number;
      const v = Number.isFinite(raw) && raw > 0 ? raw : 0;
      y0[i] = base[i] as number;
      y1[i] = (base[i] as number) + v;
      base[i] = y1[i] as number;
    }
    return { y0, y1 };
  });
}

function r(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/** Straight polyline path. */
export function linePath(points: readonly (readonly [number, number])[]): string {
  let d = '';
  for (let i = 0; i < points.length; i++) {
    const p = points[i] as readonly [number, number];
    d += (i === 0 ? 'M' : 'L') + r(p[0]) + ' ' + r(p[1]);
  }
  return d;
}

/** Tangents for monotone cubic interpolation (Fritsch-Carlson). Never overshoots the data. */
export function monotoneTangents(xs: ArrayLike<number>, ys: ArrayLike<number>, n = xs.length): number[] {
  const m = new Array<number>(n).fill(0);
  if (n < 2) return m;
  const d = new Array<number>(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = (xs[i + 1] as number) - (xs[i] as number);
    d[i] = dx === 0 ? 0 : ((ys[i + 1] as number) - (ys[i] as number)) / dx;
  }
  m[0] = d[0] as number;
  m[n - 1] = d[n - 2] as number;
  for (let i = 1; i < n - 1; i++) {
    const a = d[i - 1] as number;
    const b = d[i] as number;
    m[i] = a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  }
  return m;
}

/** Smooth SVG path through the points using monotone cubic Béziers. */
export function monotonePath(points: readonly (readonly [number, number])[]): string {
  const n = points.length;
  if (n === 0) return '';
  const first = points[0] as readonly [number, number];
  if (n === 1) return `M${r(first[0])} ${r(first[1])}`;
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const m = monotoneTangents(xs, ys, n);
  let d = `M${r(first[0])} ${r(first[1])}`;
  for (let i = 0; i < n - 1; i++) {
    const x0 = xs[i] as number;
    const x1 = xs[i + 1] as number;
    const h = (x1 - x0) / 3;
    d += `C${r(x0 + h)} ${r((ys[i] as number) + (m[i] as number) * h)} ${r(x1 - h)} ${r((ys[i + 1] as number) - (m[i + 1] as number) * h)} ${r(x1)} ${r(ys[i + 1] as number)}`;
  }
  return d;
}

/** Point on a circle. Angle in degrees, 0 = 12 o'clock, clockwise. */
export function polar(cx: number, cy: number, radius: number, deg: number): [number, number] {
  const a = ((deg - 90) * Math.PI) / 180;
  return [cx + radius * Math.cos(a), cy + radius * Math.sin(a)];
}

/** SVG arc path from startDeg to endDeg (clockwise, 0 = 12 o'clock). */
export function arcPath(cx: number, cy: number, radius: number, startDeg: number, endDeg: number): string {
  const sweep = clamp(endDeg - startDeg, -359.999, 359.999);
  const [x0, y0] = polar(cx, cy, radius, startDeg);
  const [x1, y1] = polar(cx, cy, radius, startDeg + sweep);
  const large = Math.abs(sweep) > 180 ? 1 : 0;
  const dir = sweep >= 0 ? 1 : 0;
  return `M${r(x0)} ${r(y0)}A${r(radius)} ${r(radius)} 0 ${large} ${dir} ${r(x1)} ${r(y1)}`;
}

/** Linear-interpolated percentile (p in 0..100) of the finite values. NaN when empty. */
export function percentile(values: ArrayLike<number>, p: number): number {
  const a: number[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (Number.isFinite(v)) a.push(v);
  }
  if (a.length === 0) return NaN;
  a.sort((x, y) => x - y);
  const pos = (clamp(p, 0, 100) / 100) * (a.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lerp(a[lo] as number, a[hi] as number, pos - lo);
}

/** Trailing moving average with the given window (in samples). */
export function movingAverage(values: ArrayLike<number>, window: number): number[] {
  const w = Math.max(1, Math.floor(window));
  const out = new Array<number>(values.length);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i] as number;
    if (i >= w) sum -= values[i - w] as number;
    out[i] = sum / Math.min(i + 1, w);
  }
  return out;
}

export function mean(values: ArrayLike<number>): number {
  let s = 0;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] as number;
    if (Number.isFinite(v)) {
      s += v;
      n++;
    }
  }
  return n ? s / n : NaN;
}

/** Fixed-capacity ring buffer of numbers (oldest first when read). */
export class RingBuffer {
  private readonly buf: Float64Array;
  private head = 0;
  private count = 0;

  constructor(readonly capacity: number) {
    if (!(capacity > 0)) throw new RangeError('capacity must be > 0');
    this.buf = new Float64Array(capacity);
  }

  get length(): number {
    return this.count;
  }

  push(v: number): void {
    this.buf[(this.head + this.count) % this.capacity] = v;
    if (this.count < this.capacity) this.count++;
    else this.head = (this.head + 1) % this.capacity;
  }

  /** i = 0 is the oldest sample. */
  at(i: number): number | undefined {
    if (i < 0 || i >= this.count) return undefined;
    return this.buf[(this.head + i) % this.capacity];
  }

  last(): number | undefined {
    return this.at(this.count - 1);
  }

  toArray(): number[] {
    const out = new Array<number>(this.count);
    for (let i = 0; i < this.count; i++) out[i] = this.buf[(this.head + i) % this.capacity] as number;
    return out;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }
}

/**
 * Split `total` px between segments proportionally to value, guaranteeing each non-zero segment at least `minPx`
 * (so tiny residents stay visible). Returns widths that sum to `total` (minus gaps the caller handles).
 */
export function proportionalWidths(values: readonly number[], total: number, minPx = 0): number[] {
  const pos = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const sum = pos.reduce((a, b) => a + b, 0);
  if (sum <= 0 || total <= 0) return pos.map(() => 0);
  let widths = pos.map((v) => (v / sum) * total);
  if (minPx > 0) {
    const small = widths.map((w, i) => (pos[i] as number) > 0 && w < minPx);
    const reserved = small.filter(Boolean).length * minPx;
    const restSum = pos.reduce((a, v, i) => (small[i] ? a : a + v), 0);
    if (reserved < total && restSum > 0) {
      widths = pos.map((v, i) => (small[i] ? minPx : (v / restSum) * (total - reserved)));
    }
  }
  return widths;
}
