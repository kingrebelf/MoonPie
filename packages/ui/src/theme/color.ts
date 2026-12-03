/**
 * Colour maths for the theme system: sRGB <-> OKLab/OKLCH, gamut mapping, WCAG contrast, colour difference and
 * colour-vision-deficiency simulation. No dependencies, no DOM; safe in Node, workers and the Electron main process.
 */

export interface Rgb {
  /** 0..1, gamma-encoded sRGB. */
  r: number;
  g: number;
  b: number;
}
export interface Oklab {
  L: number;
  a: number;
  b: number;
}
export interface Oklch {
  /** Lightness 0..1. */
  l: number;
  /** Chroma, 0 to about 0.37 inside sRGB. */
  c: number;
  /** Hue in degrees, 0..360. */
  h: number;
}

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** True for `#rgb` and `#rrggbb` (alpha forms are not accepted: tokens that need alpha are built with `rgba()`). */
export function isHex(value: unknown): value is string {
  return typeof value === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(value.trim());
}

/** Parse `#rgb` / `#rrggbb`. Returns null for anything else. */
export function parseHex(value: string): Rgb | null {
  if (!isHex(value)) return null;
  let h = value.trim().slice(1);
  if (h.length === 3) h = h.split('').map((ch) => ch + ch).join('');
  const n = parseInt(h, 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

export function rgbToHex({ r, g, b }: Rgb): string {
  const to = (x: number): string => Math.round(clamp01(x) * 255).toString(16).padStart(2, '0');
  return `#${to(r)}${to(g)}${to(b)}`;
}

/** Normalise to lower-case `#rrggbb`, or null when the input is not a hex colour. */
export function normalizeHex(value: unknown): string | null {
  if (!isHex(value)) return null;
  const rgb = parseHex(value);
  return rgb ? rgbToHex(rgb) : null;
}

const BLACK: Rgb = { r: 0, g: 0, b: 0 };

/** `rgba(r, g, b, a)` from a hex colour: the form every Chromium understands. */
export function rgba(hex: string, alpha: number): string {
  const c = parseHex(hex) ?? BLACK;
  return `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${+alpha.toFixed(3)})`;
}

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number): number => {
  const a = Math.abs(c);
  return a <= 0.0031308 ? c * 12.92 : Math.sign(c) * (1.055 * a ** (1 / 2.4) - 0.055);
};

function linearToOklab(r: number, g: number, b: number): Oklab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToLinear({ L, a, b }: Oklab): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

export function rgbToOklab(c: Rgb): Oklab {
  return linearToOklab(toLinear(c.r), toLinear(c.g), toLinear(c.b));
}

export function oklabToOklch({ L, a, b }: Oklab): Oklch {
  const c = Math.hypot(a, b);
  let h = (Math.atan2(b, a) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l: L, c, h: c < 1e-5 ? 0 : h };
}

export function oklchToOklab({ l, c, h }: Oklch): Oklab {
  const r = (h * Math.PI) / 180;
  return { L: l, a: c * Math.cos(r), b: c * Math.sin(r) };
}

/** Hex -> OKLCH. Unparseable input is treated as black. */
export function hexToOklch(hex: string): Oklch {
  return oklabToOklch(rgbToOklab(parseHex(hex) ?? BLACK));
}

/** OKLCH -> unclamped gamma sRGB (channels fall outside 0..1 when the colour is out of gamut). */
export function oklchToRgbRaw(color: Oklch): Rgb {
  const [r, g, b] = oklabToLinear(oklchToOklab(color));
  return { r: toGamma(r), g: toGamma(g), b: toGamma(b) };
}

const EPS = 0.0005;
const inGamut = ({ r, g, b }: Rgb): boolean => r >= -EPS && r <= 1 + EPS && g >= -EPS && g <= 1 + EPS && b >= -EPS && b <= 1 + EPS;
const clip = ({ r, g, b }: Rgb): Rgb => ({ r: clamp01(r), g: clamp01(g), b: clamp01(b) });

/**
 * Map an OKLCH colour into sRGB the way CSS Color 4 describes: keep lightness and hue, reduce chroma (bisection)
 * until the colour fits, then clip the last rounding error. Lightness outside 0..1 collapses to black or white.
 */
export function gamutMap(color: Oklch): Rgb {
  const l = clamp01(Number.isFinite(color.l) ? color.l : 0);
  if (l <= 0) return { r: 0, g: 0, b: 0 };
  if (l >= 1) return { r: 1, g: 1, b: 1 };
  const h = Number.isFinite(color.h) ? ((color.h % 360) + 360) % 360 : 0;
  const c = Number.isFinite(color.c) ? Math.max(0, color.c) : 0;
  const direct = oklchToRgbRaw({ l, c, h });
  if (inGamut(direct)) return clip(direct);
  let lo = 0;
  let hi = c;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut(oklchToRgbRaw({ l, c: mid, h }))) lo = mid;
    else hi = mid;
  }
  return clip(oklchToRgbRaw({ l, c: lo, h }));
}

/** OKLCH -> `#rrggbb`, gamut-mapped. */
export function oklchToHex(color: Oklch): string {
  return rgbToHex(gamutMap(color));
}

/** Shorthand: a hex colour from lightness, chroma and hue. */
export function lch(l: number, c: number, h: number): string {
  return oklchToHex({ l, c, h });
}

/** WCAG 2.x relative luminance of an opaque colour. */
export function luminance(hex: string): number {
  const c = parseHex(hex) ?? BLACK;
  return 0.2126 * toLinear(c.r) + 0.7152 * toLinear(c.g) + 0.0722 * toLinear(c.b);
}

/** WCAG 2.x contrast ratio (1..21) of two opaque colours. */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Composite a translucent colour over an opaque one (`alpha` of `fg` over `bg`). */
export function mix(fg: string, bg: string, alpha: number): string {
  const f = parseHex(fg) ?? BLACK;
  const b = parseHex(bg) ?? BLACK;
  return rgbToHex({ r: f.r * alpha + b.r * (1 - alpha), g: f.g * alpha + b.g * (1 - alpha), b: f.b * alpha + b.b * (1 - alpha) });
}

/**
 * Move `fg` along OKLCH lightness (hue kept, chroma kept as far as the gamut allows) until it reaches `min`
 * contrast on every colour in `against`. The direction is away from the backgrounds: lighter on dark surfaces,
 * darker on light ones. A colour that already passes is returned unchanged. If neither direction can reach `min`
 * (mid-grey backgrounds), the better end is returned.
 */
export function ensureContrast(fg: string, against: string | readonly string[], min: number): string {
  const bgs = typeof against === 'string' ? [against] : against;
  const worst = (hex: string): number => Math.min(...bgs.map((b) => contrast(hex, b)));
  const start = normalizeHex(fg) ?? '#000000';
  if (bgs.length === 0 || worst(start) >= min) return start;
  const avgLum = bgs.reduce((s, b) => s + luminance(b), 0) / bgs.length;
  const base = hexToOklch(start);
  const search = (towards: 0 | 1): string => {
    const end = oklchToHex({ ...base, l: towards });
    if (worst(end) < min) return end;
    let lo = base.l;
    let hi: number = towards;
    for (let i = 0; i < 22; i++) {
      const mid = (lo + hi) / 2;
      if (worst(oklchToHex({ ...base, l: mid })) >= min) hi = mid;
      else lo = mid;
    }
    return oklchToHex({ ...base, l: hi });
  };
  const first: 0 | 1 = avgLum < 0.18 ? 1 : 0;
  const a = search(first);
  if (worst(a) >= min) return a;
  const b = search(first === 1 ? 0 : 1);
  return worst(b) >= worst(a) ? b : a;
}

/** Dark or light text for a filled colour: whichever reads better on every fill, then corrected to `min`. */
export function onColor(fills: string | readonly string[], dark: string, light: string, min = 4.5): string {
  const list = typeof fills === 'string' ? [fills] : fills;
  const worst = (hex: string): number => Math.min(...list.map((f) => contrast(hex, f)));
  return ensureContrast(worst(dark) >= worst(light) ? dark : light, list, min);
}

/** Colour difference in OKLab, times 100 (about 2 is a just-noticeable difference for flat fills). */
export function deltaE(a: string, b: string): number {
  const x = rgbToOklab(parseHex(a) ?? BLACK);
  const y = rgbToOklab(parseHex(b) ?? BLACK);
  return 100 * Math.hypot(x.L - y.L, x.a - y.a, x.b - y.b);
}

export type Cvd = 'deuteranopia' | 'protanopia' | 'tritanopia';
export const CVD_KINDS: readonly Cvd[] = ['deuteranopia', 'protanopia', 'tritanopia'];

// Machado, Oliveira and Fernandes (2009), severity 1.0, applied in linear RGB.
const CVD_MATRIX: Record<Cvd, readonly number[]> = {
  protanopia: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deuteranopia: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
  tritanopia: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039],
};

/** Simulate how a colour looks with a colour-vision deficiency (full dichromacy, the worst case). */
export function simulateCvd(hex: string, kind: Cvd): string {
  const c = parseHex(hex) ?? BLACK;
  const m = CVD_MATRIX[kind];
  const r = toLinear(c.r);
  const g = toLinear(c.g);
  const b = toLinear(c.b);
  const at = (i: number): number => m[i] ?? 0;
  return rgbToHex({
    r: toGamma(clamp01(at(0) * r + at(1) * g + at(2) * b)),
    g: toGamma(clamp01(at(3) * r + at(4) * g + at(5) * b)),
    b: toGamma(clamp01(at(6) * r + at(7) * g + at(8) * b)),
  });
}
