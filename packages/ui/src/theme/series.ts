/**
 * Chart-series validation and tuning.
 *
 * A categorical series set is checked on four things: contrast of every slot against the chart surface, colour
 * difference between every pair of slots under normal vision, the same between neighbouring slots (charts place
 * neighbours side by side), and both again under simulated deuteranopia, protanopia and tritanopia.
 *
 * `tuneSeries` starts from a validated base set and moves lightness (and, a little, hue) until the set passes on a
 * given surface, so every palette keeps the familiar order (violet, red, blue, orange, aqua, gold, magenta, green).
 */
import { CVD_KINDS, contrast, hexToOklch, oklchToHex, parseHex, rgbToOklab, simulateCvd, type Cvd, type Oklab, type Oklch } from './color';

export interface SeriesRules {
  /** Minimum WCAG contrast of each slot against the chart surface. */
  minContrast: number;
  /** Minimum colour difference (OKLab x 100) between any two slots, normal vision. */
  minPairNormal: number;
  /** Minimum difference between neighbouring slots (i, i+1), normal vision. */
  minAdjacentNormal: number;
  /** Minimum difference between any two slots under each simulated deficiency. */
  minPairCvd: number;
  /** Minimum difference between neighbouring slots under each simulated deficiency. */
  minAdjacentCvd: number;
}

/** The rules every derived palette (built-in or custom) must pass. */
export const SERIES_RULES: SeriesRules = { minContrast: 3, minPairNormal: 7, minAdjacentNormal: 15, minPairCvd: 4.5, minAdjacentCvd: 6 };

/**
 * The rules the original Moon-Pie series pass. That set predates the all-pairs deficiency check and three light
 * slots (aqua, gold, magenta) sit below 3:1 on paper; it is kept byte for byte because the default look must not
 * change. Charts compensate with 2 px gaps, direct labels, shapes and legends.
 */
export const LEGACY_SERIES_RULES: SeriesRules = { minContrast: 2, minPairNormal: 7, minAdjacentNormal: 15, minPairCvd: 1, minAdjacentCvd: 5.5 };

export type Vision = 'normal' | Cvd;
export const VISIONS: readonly Vision[] = ['normal', ...CVD_KINDS];

export interface SeriesIssue {
  rule: keyof SeriesRules;
  vision: Vision;
  /** 0-based slot indexes involved (one for contrast, two for a pair). */
  slots: number[];
  value: number;
  min: number;
}
export interface SeriesReport {
  ok: boolean;
  issues: SeriesIssue[];
  /** Lowest contrast of any slot against the surface. */
  minContrast: number;
  /** Lowest pair difference per vision, over all pairs and over neighbours. */
  minPair: Record<Vision, number>;
  minAdjacent: Record<Vision, number>;
}

const lab = (hex: string): Oklab => rgbToOklab(parseHex(hex) ?? { r: 0, g: 0, b: 0 });
const dist = (x: Oklab, y: Oklab): number => 100 * Math.hypot(x.L - y.L, x.a - y.a, x.b - y.b);
const seen = (hex: string, vision: Vision): Oklab => lab(vision === 'normal' ? hex : simulateCvd(hex, vision));

/** Check a series set against a chart surface. Pure; no DOM. */
export function validateSeries(series: readonly string[], surface: string, rules: SeriesRules = SERIES_RULES): SeriesReport {
  const issues: SeriesIssue[] = [];
  let minC = Infinity;
  series.forEach((s, i) => {
    const c = contrast(s, surface);
    minC = Math.min(minC, c);
    if (c < rules.minContrast) issues.push({ rule: 'minContrast', vision: 'normal', slots: [i], value: c, min: rules.minContrast });
  });
  const minPair = {} as Record<Vision, number>;
  const minAdjacent = {} as Record<Vision, number>;
  for (const vision of VISIONS) {
    const labs = series.map((s) => seen(s, vision));
    const pairMin = vision === 'normal' ? rules.minPairNormal : rules.minPairCvd;
    const adjMin = vision === 'normal' ? rules.minAdjacentNormal : rules.minAdjacentCvd;
    let mp = Infinity;
    let ma = Infinity;
    for (let i = 0; i < labs.length; i++) {
      for (let j = i + 1; j < labs.length; j++) {
        const d = dist(labs[i] as Oklab, labs[j] as Oklab);
        mp = Math.min(mp, d);
        if (d < pairMin) issues.push({ rule: vision === 'normal' ? 'minPairNormal' : 'minPairCvd', vision, slots: [i, j], value: d, min: pairMin });
        if (j === i + 1) {
          ma = Math.min(ma, d);
          if (d < adjMin) issues.push({ rule: vision === 'normal' ? 'minAdjacentNormal' : 'minAdjacentCvd', vision, slots: [i, j], value: d, min: adjMin });
        }
      }
    }
    minPair[vision] = mp;
    minAdjacent[vision] = ma;
  }
  return { ok: issues.length === 0, issues, minContrast: minC, minPair, minAdjacent };
}

type Seen = Record<Vision, Oklab>;
const seenAll = (hex: string): Seen => ({ normal: seen(hex, 'normal'), deuteranopia: seen(hex, 'deuteranopia'), protanopia: seen(hex, 'protanopia'), tritanopia: seen(hex, 'tritanopia') });

/** Sum of squared relative shortfalls; 0 means every rule holds. A small safety margin keeps results off the edge. */
function cost(labs: readonly Seen[], contrasts: readonly number[], rules: SeriesRules, margin: number): number {
  let total = 0;
  // Contrast is a hard requirement: weigh it far above the pair rules so the search never trades it away.
  for (const c of contrasts) {
    if (c < rules.minContrast * 1.02) total += 50 * ((rules.minContrast * 1.02 - c) / rules.minContrast) ** 2 + 1;
  }
  for (const vision of VISIONS) {
    const pairMin = (vision === 'normal' ? rules.minPairNormal : rules.minPairCvd) * margin;
    const adjMin = (vision === 'normal' ? rules.minAdjacentNormal : rules.minAdjacentCvd) * margin;
    for (let i = 0; i < labs.length; i++) {
      const x = (labs[i] as Seen)[vision];
      for (let j = i + 1; j < labs.length; j++) {
        const d = dist(x, (labs[j] as Seen)[vision]);
        if (d < pairMin) total += ((pairMin - d) / pairMin) ** 2;
        if (j === i + 1 && d < adjMin) total += ((adjMin - d) / adjMin) ** 2;
      }
    }
  }
  return total;
}

const MOVES: readonly { dl: number; dh: number; dc: number }[] = [
  { dl: 0.02, dh: 0, dc: 0 }, { dl: -0.02, dh: 0, dc: 0 }, { dl: 0.05, dh: 0, dc: 0 }, { dl: -0.05, dh: 0, dc: 0 },
  { dl: 0, dh: 5, dc: 0 }, { dl: 0, dh: -5, dc: 0 }, { dl: 0, dh: 0, dc: 0.02 }, { dl: 0, dh: 0, dc: -0.02 },
];

const tuned = new Map<string, string[]>();

/**
 * Tune a base series set for a chart surface: every slot is first brought to the minimum contrast, then a greedy
 * search nudges lightness, hue (at most 24 degrees from the base) and chroma until `rules` hold. Deterministic,
 * and memoised on its inputs (dragging an accent slider does not re-tune when the surface stays the same).
 */
export function tuneSeries(base: readonly string[], surface: string, rules: SeriesRules = SERIES_RULES): string[] {
  const key = `${base.join()}|${surface}|${Object.values(rules).join()}`;
  const hit = tuned.get(key);
  if (hit) return [...hit];
  const dark = contrast('#ffffff', surface) > contrast('#000000', surface);
  let cur: Oklch[] = base.map((hex) => hexToOklch(hex));
  const origin = cur.map((c) => ({ ...c }));

  // Step 1: contrast against the surface (lighter on dark surfaces, darker on light ones).
  cur = cur.map((c) => {
    let x = c;
    for (let i = 0; i < 60 && contrast(oklchToHex(x), surface) < rules.minContrast * 1.02; i++) x = { ...x, l: x.l + (dark ? 0.01 : -0.01) };
    return x;
  });

  // Step 2: separation. Only the moved slot is re-simulated per trial.
  const margin = 1.04;
  const labs = cur.map((c) => seenAll(oklchToHex(c)));
  const contrasts = cur.map((c) => contrast(oklchToHex(c), surface));
  let best = cost(labs, contrasts, rules, margin);
  for (let iter = 0; iter < 240 && best > 0; iter++) {
    let pick: { i: number; next: Oklch; value: number; lab: Seen; contrast: number } | null = null;
    for (let i = 0; i < cur.length; i++) {
      const c = cur[i] as Oklch;
      const o = origin[i] as Oklch;
      const keepLab = labs[i] as Seen;
      const keepContrast = contrasts[i] as number;
      for (const m of MOVES) {
        const next: Oklch = { l: c.l + m.dl, c: Math.max(0.04, c.c + m.dc), h: c.h + m.dh };
        if (next.l < 0.3 || next.l > 0.93) continue;
        if (Math.abs(next.h - o.h) > 24 || Math.abs(next.c - o.c) > 0.06) continue;
        const hex = oklchToHex(next);
        labs[i] = seenAll(hex);
        contrasts[i] = contrast(hex, surface);
        const value = cost(labs, contrasts, rules, margin);
        if (value < best - 1e-9 && (!pick || value < pick.value)) pick = { i, next, value, lab: labs[i] as Seen, contrast: contrasts[i] as number };
      }
      labs[i] = keepLab;
      contrasts[i] = keepContrast;
    }
    if (!pick) break;
    cur[pick.i] = pick.next;
    labs[pick.i] = pick.lab;
    contrasts[pick.i] = pick.contrast;
    best = pick.value;
  }
  const out = cur.map(oklchToHex);
  if (tuned.size > 64) tuned.clear();
  tuned.set(key, out);
  return [...out];
}
