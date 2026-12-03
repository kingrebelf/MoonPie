/**
 * Stand-in media for the mock server, generated in code so results are viewable offline:
 * procedural SVG art, a hand-written WAV, and a hand-written binary glTF. Pure; runs in node and the browser.
 */
import { clamp, hashStr, makeRng } from './rng';
import type { Rng } from './rng';

const r0 = (v: number): number => Math.round(v);
const hsl = (h: number, s: number, l: number): string => `hsl(${r0(((h % 360) + 360) % 360)},${r0(s)}%,${r0(l)}%)`;

function artRng(prompt: string, seed: number): Rng {
  return makeRng((hashStr(prompt) ^ Math.imul(seed | 0, 2654435761)) >>> 0);
}

function open(w: number, h: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`;
}

function lin(id: string, stops: string[], vertical = true): string {
  const n = stops.length - 1;
  return `<linearGradient id="${id}" x1="0" y1="0" x2="${vertical ? 0 : 1}" y2="${vertical ? 1 : 0}">${stops
    .map((c, i) => `<stop offset="${n ? r0((i / n) * 100) : 0}%" stop-color="${c}"/>`)
    .join('')}</linearGradient>`;
}

function rad(id: string, a: string, b: string, cx = 35, cy = 30): string {
  return `<radialGradient id="${id}" cx="${cx}%" cy="${cy}%" r="75%"><stop offset="0%" stop-color="${a}"/><stop offset="100%" stop-color="${b}"/></radialGradient>`;
}

function stars(rng: Rng, w: number, h: number, n: number): string {
  let s = '<g fill="#fff">';
  for (let i = 0; i < n; i++) {
    s += `<circle cx="${r0(rng.range(0, w))}" cy="${r0(rng.range(0, h))}" r="${(rng.range(0.4, 1.8) * (w / 1024)).toFixed(1)}" opacity="${rng.range(0.3, 1).toFixed(1)}"/>`;
  }
  return s + '</g>';
}

function space(rng: Rng, w: number, h: number): string {
  const hue = rng.range(0, 360);
  const m = Math.min(w, h);
  const px = rng.range(0.3, 0.7) * w;
  const py = rng.range(0.35, 0.65) * h;
  const pr = rng.range(0.16, 0.28) * m;
  const ph = hue + rng.range(120, 220);
  let s = `<defs>${lin('a', [hsl(hue, 60, 7), hsl(hue + 30, 55, 16), hsl(hue + 70, 60, 26)])}${rad('p', hsl(ph, 80, 72), hsl(ph + 30, 70, 22))}${rad('q', hsl(ph + 90, 60, 80), hsl(ph + 90, 40, 30))}</defs>`;
  s += `<rect width="${w}" height="${h}" fill="url(#a)"/>${stars(rng, w, h, 46)}`;
  s += `<circle cx="${r0(rng.range(0.1, 0.9) * w)}" cy="${r0(rng.range(0.1, 0.4) * h)}" r="${r0(m * 0.3)}" fill="${hsl(hue + 150, 80, 60)}" opacity="0.12"/>`;
  const tilt = r0(rng.range(-28, 28));
  const ring = rng.chance(0.7);
  if (ring) s += `<ellipse cx="${r0(px)}" cy="${r0(py)}" rx="${r0(pr * 1.9)}" ry="${r0(pr * 0.42)}" fill="none" stroke="${hsl(ph + 40, 60, 78)}" stroke-width="${r0(pr * 0.12)}" opacity="0.45" transform="rotate(${tilt} ${r0(px)} ${r0(py)})"/>`;
  s += `<circle cx="${r0(px)}" cy="${r0(py)}" r="${r0(pr)}" fill="url(#p)"/>`;
  for (let i = 0; i < 3; i++) {
    const y = py + rng.range(-0.6, 0.6) * pr;
    const half = Math.sqrt(Math.max(0, pr * pr - (y - py) * (y - py))) * 0.96;
    s += `<path d="M${r0(px - half)} ${r0(y)}Q${r0(px)} ${r0(y + rng.range(4, 18))} ${r0(px + half)} ${r0(y)}" stroke="${hsl(ph + rng.range(-30, 30), 60, 55)}" stroke-width="${r0(pr * rng.range(0.05, 0.13))}" fill="none" opacity="0.35"/>`;
  }
  if (ring) s += `<path d="M${r0(px - pr * 1.9)} ${r0(py)}A${r0(pr * 1.9)} ${r0(pr * 0.42)} 0 0 0 ${r0(px + pr * 1.9)} ${r0(py)}" fill="none" stroke="${hsl(ph + 40, 70, 84)}" stroke-width="${r0(pr * 0.12)}" opacity="0.7" transform="rotate(${tilt} ${r0(px)} ${r0(py)})"/>`;
  s += `<circle cx="${r0(px + pr * rng.range(1.5, 2.3) * (rng.chance(0.5) ? 1 : -1))}" cy="${r0(py - pr * rng.range(0.6, 1.3))}" r="${r0(pr * rng.range(0.12, 0.22))}" fill="url(#q)"/>`;
  return s;
}

function ridge(rng: Rng, w: number, h: number, base: number, amp: number): string {
  const n = 16;
  const p1 = rng.range(0, 6.28);
  const p2 = rng.range(0, 6.28);
  const f1 = rng.range(1, 2.5);
  const f2 = rng.range(3, 6);
  let d = `M0 ${h}`;
  for (let i = 0; i <= n; i++) {
    const x = i / n;
    const y = base - amp * (0.6 * Math.sin(x * f1 * 6.28 + p1) + 0.4 * Math.sin(x * f2 * 6.28 + p2));
    d += `L${r0(x * w)} ${r0(y)}`;
  }
  return `${d}L${w} ${h}Z`;
}

function hills(rng: Rng, w: number, h: number): string {
  const hue = rng.range(0, 360);
  const dusk = rng.chance(0.5);
  const sky = dusk ? [hsl(hue, 55, 22), hsl(hue + 40, 70, 48), hsl(hue + 70, 85, 72)] : [hsl(hue, 60, 60), hsl(hue + 20, 70, 78), hsl(hue + 40, 80, 90)];
  let s = `<defs>${lin('a', sky)}</defs><rect width="${w}" height="${h}" fill="url(#a)"/>`;
  if (dusk) s += stars(rng, w, h * 0.45, 18);
  const sx = rng.range(0.2, 0.8) * w;
  const sy = rng.range(0.25, 0.5) * h;
  const sr = Math.min(w, h) * rng.range(0.06, 0.12);
  s += `<circle cx="${r0(sx)}" cy="${r0(sy)}" r="${r0(sr * 2.4)}" fill="${hsl(hue + 60, 95, 85)}" opacity="0.25"/><circle cx="${r0(sx)}" cy="${r0(sy)}" r="${r0(sr)}" fill="${hsl(hue + 55, 95, 88)}"/>`;
  const layers = 5;
  const gh = hue + rng.range(150, 210);
  for (let i = 0; i < layers; i++) {
    const t = i / (layers - 1);
    s += `<path d="${ridge(rng, w, h, h * (0.5 + 0.11 * i), h * (0.07 - 0.008 * i))}" fill="${hsl(gh + t * 25, 35 + t * 15, (dusk ? 46 : 62) - t * 34)}"/>`;
  }
  return s;
}

function blobs(rng: Rng, w: number, h: number): string {
  const hue = rng.range(0, 360);
  const m = Math.min(w, h);
  let s = `<defs>${lin('a', [hsl(hue, 45, 14), hsl(hue + 50, 50, 24)], false)}<filter id="b" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="${r0(m * 0.045)}"/></filter></defs>`;
  s += `<rect width="${w}" height="${h}" fill="url(#a)"/><g filter="url(#b)">`;
  for (let i = 0; i < 7; i++) {
    s += `<circle cx="${r0(rng.range(0, w))}" cy="${r0(rng.range(0, h))}" r="${r0(m * rng.range(0.1, 0.28))}" fill="${hsl(hue + rng.range(-70, 110), 80, rng.range(50, 70))}" opacity="${rng.range(0.45, 0.85).toFixed(2)}"/>`;
  }
  s += '</g><g fill="none" stroke="#fff" opacity="0.35">';
  for (let i = 0; i < 5; i++) {
    const y = rng.range(0.1, 0.9) * h;
    s += `<path d="M0 ${r0(y)}C${r0(w * 0.3)} ${r0(y + rng.range(-0.25, 0.25) * h)} ${r0(w * 0.7)} ${r0(y + rng.range(-0.25, 0.25) * h)} ${w} ${r0(y + rng.range(-0.1, 0.1) * h)}" stroke-width="${rng.range(1, 3).toFixed(1)}"/>`;
  }
  return s + '</g>';
}

function subject(rng: Rng, w: number, h: number): string {
  const hue = rng.range(0, 360);
  const cx = w / 2;
  const cy = h * 0.5;
  const m = Math.min(w, h);
  const n = 9;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 - Math.PI / 2;
    const rr = m * rng.range(0.24, 0.36);
    pts.push(`${r0(cx + Math.cos(a) * rr)},${r0(cy + Math.sin(a) * rr)}`);
  }
  let s = `<defs>${rad('p', hsl(hue, 85, 76), hsl(hue + 40, 70, 30))}</defs>`;
  s += `<ellipse cx="${r0(cx)}" cy="${r0(cy + m * 0.37)}" rx="${r0(m * 0.26)}" ry="${r0(m * 0.035)}" fill="#000" opacity="0.22"/>`;
  s += `<polygon points="${pts.join(' ')}" fill="url(#p)" stroke="${hsl(hue + 40, 60, 22)}" stroke-width="${r0(m * 0.008)}" stroke-linejoin="round"/>`;
  for (let i = 0; i < n; i += 2) s += `<polyline points="${pts[i]} ${r0(cx)},${r0(cy)} ${pts[(i + 3) % n]}" fill="none" stroke="#fff" opacity="0.28" stroke-width="${r0(m * 0.005)}"/>`;
  s += `<circle cx="${r0(cx - m * 0.08)}" cy="${r0(cy - m * 0.1)}" r="${r0(m * 0.04)}" fill="#fff" opacity="0.5"/>`;
  return s;
}

/** Procedural picture seeded by the prompt and seed. `transparent` draws only a subject (cutout results). */
export function svgArt(prompt: string, seed: number, w: number, h: number, opts?: { transparent?: boolean }): string {
  const rng = artRng(prompt, seed);
  w = r0(clamp(w, 16, 4096));
  h = r0(clamp(h, 16, 4096));
  const style = opts?.transparent ? 3 : rng.int(0, 2);
  const body = style === 3 ? subject(rng, w, h) : style === 0 ? space(rng, w, h) : style === 1 ? hills(rng, w, h) : blobs(rng, w, h);
  return `${open(w, h)}${body}</svg>`;
}

export const svgPoster = svgArt;

export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** A looping SMIL animation standing in for a video: drifting sky, twinkling stars, an orbiting moon. */
export function animatedSvg(prompt: string, seed: number, w: number, h: number, seconds: number): string {
  const rng = artRng(prompt, seed);
  w = r0(clamp(w, 16, 4096));
  h = r0(clamp(h, 16, 4096));
  const dur = clamp(seconds, 1, 30).toFixed(1);
  const hue = rng.range(0, 360);
  const m = Math.min(w, h);
  const cx = r0(w * rng.range(0.4, 0.6));
  const cy = r0(h * rng.range(0.42, 0.58));
  const pr = r0(m * rng.range(0.15, 0.22));
  let s = `${open(w, h)}<defs>${lin('a', [hsl(hue, 60, 8), hsl(hue + 40, 60, 20), hsl(hue + 80, 65, 32)])}${rad('p', hsl(hue + 170, 85, 74), hsl(hue + 200, 70, 22))}</defs>`;
  s += `<rect width="${w}" height="${h}" fill="url(#a)"/>`;
  s += `<circle cx="${r0(w * 0.2)}" cy="${r0(h * 0.3)}" r="${r0(m * 0.35)}" fill="${hsl(hue + 140, 80, 60)}" opacity="0.14"><animate attributeName="cx" values="${r0(w * 0.2)};${r0(w * 0.8)};${r0(w * 0.2)}" dur="${dur}s" repeatCount="indefinite"/></circle>`;
  for (let i = 0; i < 28; i++) {
    const o = rng.range(0.3, 1).toFixed(1);
    s += `<circle cx="${r0(rng.range(0, w))}" cy="${r0(rng.range(0, h))}" r="${rng.range(0.8, 2.2).toFixed(1)}" fill="#fff" opacity="${o}">${i % 3 === 0 ? `<animate attributeName="opacity" values="${o};0.1;${o}" dur="${rng.range(0.8, 2.4).toFixed(1)}s" repeatCount="indefinite"/>` : ''}</circle>`;
  }
  s += `<circle cx="${cx}" cy="${cy}" r="${pr}" fill="url(#p)"><animate attributeName="r" values="${pr};${r0(pr * 1.06)};${pr}" dur="${dur}s" repeatCount="indefinite"/></circle>`;
  s += `<g><circle cx="${cx + r0(pr * 2)}" cy="${cy}" r="${r0(pr * 0.18)}" fill="${hsl(hue + 60, 70, 80)}"/><animateTransform attributeName="transform" type="rotate" from="0 ${cx} ${cy}" to="360 ${cx} ${cy}" dur="${dur}s" repeatCount="indefinite"/></g>`;
  s += `<path d="${ridge(rng, w, h, h * 0.86, h * 0.05)}" fill="${hsl(hue + 200, 40, 10)}"/>`;
  return `${s}</svg>`;
}

export interface WavResult {
  bytes: Uint8Array;
  peaks: number[];
  sample_rate: number;
  duration_s: number;
}

/** A small 16-bit mono PCM WAV whose character depends on the seed. */
export function synthWav(seed: number, seconds: number, kind: 'sfx' | 'speech', sampleRate = 22050): WavResult {
  const rng = makeRng((seed ^ (kind === 'sfx' ? 0x5f3759df : 0x1b873593)) >>> 0);
  const dur = clamp(Number.isFinite(seconds) ? seconds : 2, 0.2, 30);
  const n = Math.max(1, Math.round(dur * sampleRate));
  const f = new Float32Array(n);
  const TAU = Math.PI * 2;

  if (kind === 'sfx') {
    const events = Math.max(1, Math.round(dur * rng.range(0.6, 1.6)));
    for (let e = 0; e < events; e++) {
      const type = rng.int(0, 3);
      const start = Math.floor(rng.range(0, Math.max(0.01, dur - 0.3)) * sampleRate * (e === 0 ? 0.1 : 1));
      const len = Math.min(n - start, Math.floor(rng.range(0.25, Math.min(3, dur)) * sampleRate));
      const f0 = rng.range(90, 900);
      const f1 = f0 * rng.range(0.25, 3.5);
      const decay = rng.range(2, 9);
      const gain = rng.range(0.35, 0.8);
      let phase = 0;
      let lp = 0;
      const cut = rng.range(0.02, 0.4);
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const env = Math.min(1, i / (0.005 * sampleRate)) * Math.exp(-decay * t);
        let v: number;
        if (type === 0) {
          phase += (TAU * (f0 + (f1 - f0) * t)) / sampleRate;
          v = Math.sin(phase);
        } else if (type === 1) {
          lp += cut * (rng.next() * 2 - 1 - lp);
          v = lp * 3;
        } else if (type === 2) {
          phase += (TAU * f0) / sampleRate;
          v = Math.sin(phase) * 0.6 + Math.sin(phase * 2.01) * 0.25 + Math.sin(phase * 3.02) * 0.15;
        } else {
          phase += (TAU * (f0 * 0.3)) / sampleRate;
          lp += 0.03 * (rng.next() * 2 - 1 - lp);
          v = Math.sin(phase) * 0.6 + lp * 4;
        }
        const k = start + i;
        f[k] = (f[k] as number) + v * env * gain;
      }
    }
  } else {
    const pitch = rng.range(105, 215);
    let pos = Math.floor(0.05 * sampleRate);
    while (pos < n) {
      const len = Math.floor(rng.range(0.09, 0.24) * sampleRate);
      const fa = rng.range(350, 850);
      const fb = rng.range(1000, 2300);
      const p = pitch * rng.range(0.88, 1.15);
      const end = Math.min(n, pos + len);
      for (let i = pos; i < end; i++) {
        const t = (i - pos) / len;
        const ts = i / sampleRate;
        const env = Math.sin(Math.PI * t) ** 0.7;
        const glottal = 0.5 + 0.5 * Math.sin(TAU * p * ts);
        f[i] = env * glottal * (0.5 * Math.sin(TAU * fa * ts) + 0.3 * Math.sin(TAU * fb * ts) + 0.2 * Math.sin(TAU * p * ts)) * 0.8;
      }
      pos = end + Math.floor(rng.range(0.015, rng.chance(0.18) ? 0.35 : 0.07) * sampleRate);
    }
  }

  // Fades, normalise, quantise.
  const fade = Math.min(Math.floor(0.01 * sampleRate), n >> 1);
  let peak = 1e-6;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(f[i] as number);
    if (a > peak) peak = a;
  }
  const norm = 0.89 / peak;
  const bytes = new Uint8Array(44 + n * 2);
  const dv = new DataView(bytes.buffer);
  const tag = (o: number, s: string): void => {
    for (let i = 0; i < 4; i++) bytes[o + i] = s.charCodeAt(i);
  };
  tag(0, 'RIFF');
  dv.setUint32(4, 36 + n * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 2, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  tag(36, 'data');
  dv.setUint32(40, n * 2, true);
  const PEAKS = 96;
  const peaks = new Array<number>(PEAKS).fill(0);
  for (let i = 0; i < n; i++) {
    let v = (f[i] as number) * norm;
    if (i < fade) v *= i / fade;
    else if (i >= n - fade) v *= (n - 1 - i) / fade;
    dv.setInt16(44 + i * 2, Math.round(clamp(v, -1, 1) * 32767), true);
    const b = Math.min(PEAKS - 1, Math.floor((i / n) * PEAKS));
    const a = Math.abs(v);
    if (a > (peaks[b] as number)) peaks[b] = a;
  }
  return { bytes, peaks: peaks.map((p) => Math.round(clamp(p, 0, 1) * 1000) / 1000), sample_rate: sampleRate, duration_s: Math.round((n / sampleRate) * 100) / 100 };
}

type V3 = [number, number, number];

function icosphere(rng: Rng): { pos: V3[]; idx: number[] } {
  const t = (1 + Math.sqrt(5)) / 2;
  let pos: V3[] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t],
    [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1],
  ];
  let idx = [0, 11, 5, 0, 5, 1, 0, 1, 7, 0, 7, 10, 0, 10, 11, 1, 5, 9, 5, 11, 4, 11, 10, 2, 10, 7, 6, 7, 1, 8, 3, 9, 4, 3, 4, 2, 3, 2, 6, 3, 6, 8, 3, 8, 9, 4, 9, 5, 2, 4, 11, 6, 2, 10, 8, 6, 7, 9, 8, 1];
  const norm = (v: V3): V3 => {
    const l = Math.hypot(v[0], v[1], v[2]) || 1;
    return [v[0] / l, v[1] / l, v[2] / l];
  };
  pos = pos.map(norm);
  const levels = rng.int(1, 2);
  for (let s = 0; s < levels; s++) {
    const cache = new Map<number, number>();
    const mid = (a: number, b: number): number => {
      const key = a < b ? a * 4096 + b : b * 4096 + a;
      const hit = cache.get(key);
      if (hit !== undefined) return hit;
      const pa = pos[a] as V3;
      const pb = pos[b] as V3;
      pos.push(norm([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2]));
      cache.set(key, pos.length - 1);
      return pos.length - 1;
    };
    const next: number[] = [];
    for (let i = 0; i < idx.length; i += 3) {
      const a = idx[i] as number;
      const b = idx[i + 1] as number;
      const c = idx[i + 2] as number;
      const ab = mid(a, b);
      const bc = mid(b, c);
      const ca = mid(c, a);
      next.push(a, ab, ca, b, bc, ab, c, ca, bc, ab, bc, ca);
    }
    idx = next;
  }
  // Seeded lumps: a few low-frequency waves along random directions.
  const waves = [0, 1, 2].map(() => ({ d: norm([rng.gauss(), rng.gauss(), rng.gauss()]), f: rng.range(1.5, 4), a: rng.range(0.05, 0.16), p: rng.range(0, 6.28) }));
  const sy = rng.range(0.75, 1.3);
  pos = pos.map((v) => {
    let r = 1;
    for (const wv of waves) r += wv.a * Math.sin(wv.f * (v[0] * wv.d[0] + v[1] * wv.d[1] + v[2] * wv.d[2]) + wv.p);
    return [v[0] * r, v[1] * r * sy, v[2] * r];
  });
  return { pos, idx };
}

function torus(rng: Rng): { pos: V3[]; idx: number[] } {
  const seg = rng.int(14, 20);
  const tube = rng.int(8, 10);
  const R = 0.8;
  const r = rng.range(0.22, 0.38);
  const twist = rng.int(0, 3);
  const pos: V3[] = [];
  const idx: number[] = [];
  for (let i = 0; i < seg; i++) {
    const u = (i / seg) * Math.PI * 2;
    for (let j = 0; j < tube; j++) {
      const v = (j / tube) * Math.PI * 2;
      const rr = r * (1 + 0.25 * Math.sin(u * twist + v));
      pos.push([(R + rr * Math.cos(v)) * Math.cos(u), rr * Math.sin(v), (R + rr * Math.cos(v)) * Math.sin(u)]);
    }
  }
  for (let i = 0; i < seg; i++) {
    for (let j = 0; j < tube; j++) {
      const a = i * tube + j;
      const b = ((i + 1) % seg) * tube + j;
      const c = ((i + 1) % seg) * tube + ((j + 1) % tube);
      const d = i * tube + ((j + 1) % tube);
      idx.push(a, d, b, b, d, c);
    }
  }
  return { pos, idx };
}

function hslToRgb(h: number, s: number, l: number): V3 {
  const k = (n: number): number => (n + h * 12) % 12;
  const a = s * Math.min(l, 1 - l);
  const fn = (n: number): number => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [fn(0), fn(8), fn(4)];
}

export interface GlbResult {
  bytes: Uint8Array;
  vertices: number;
  faces: number;
}

/** A tiny valid binary glTF 2.0: one low-poly mesh with normals and vertex colours. */
export function makeGlb(seed: number): GlbResult {
  const rng = makeRng((seed ^ 0x9e3779b9) >>> 0);
  const { pos, idx } = rng.chance(0.65) ? icosphere(rng) : torus(rng);
  const n = pos.length;
  // Smooth normals from face normals.
  const nor = new Float32Array(n * 3);
  for (let i = 0; i < idx.length; i += 3) {
    const ia = idx[i] as number;
    const ib = idx[i + 1] as number;
    const ic = idx[i + 2] as number;
    const a = pos[ia] as V3;
    const b = pos[ib] as V3;
    const c = pos[ic] as V3;
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const k of [ia, ib, ic]) {
      nor[k * 3] = (nor[k * 3] as number) + nx;
      nor[k * 3 + 1] = (nor[k * 3 + 1] as number) + ny;
      nor[k * 3 + 2] = (nor[k * 3 + 2] as number) + nz;
    }
  }
  const posA = new Float32Array(n * 3);
  const colA = new Float32Array(n * 3);
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  const h0 = rng.next();
  const hSpan = rng.range(0.12, 0.4);
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const p of pos) {
    if (p[1] < yMin) yMin = p[1];
    if (p[1] > yMax) yMax = p[1];
  }
  for (let i = 0; i < n; i++) {
    const p = pos[i] as V3;
    for (let k = 0; k < 3; k++) {
      const v = Math.fround(p[k] as number);
      posA[i * 3 + k] = v;
      if (v < (min[k] as number)) min[k] = v;
      if (v > (max[k] as number)) max[k] = v;
    }
    const l = Math.hypot(nor[i * 3] as number, nor[i * 3 + 1] as number, nor[i * 3 + 2] as number) || 1;
    nor[i * 3] = (nor[i * 3] as number) / l;
    nor[i * 3 + 1] = (nor[i * 3 + 1] as number) / l;
    nor[i * 3 + 2] = (nor[i * 3 + 2] as number) / l;
    const t = (p[1] - yMin) / (yMax - yMin || 1);
    const c = hslToRgb((h0 + hSpan * t + 0.03 * Math.sin(p[0] * 6)) % 1, 0.7, 0.35 + 0.3 * t);
    colA[i * 3] = c[0];
    colA[i * 3 + 1] = c[1];
    colA[i * 3 + 2] = c[2];
  }
  const idxA = new Uint16Array(idx);
  const fb = n * 12;
  const idxBytes = idxA.byteLength;
  const binLen = Math.ceil((fb * 3 + idxBytes) / 4) * 4;
  const gltf = {
    asset: { version: '2.0', generator: 'moonpie-mock' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'asset' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 }, indices: 3, material: 0, mode: 4 }] }],
    materials: [{ name: 'vertex-colour', doubleSided: true, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.8 } }],
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: fb, target: 34962 },
      { buffer: 0, byteOffset: fb, byteLength: fb, target: 34962 },
      { buffer: 0, byteOffset: fb * 2, byteLength: fb, target: 34962 },
      { buffer: 0, byteOffset: fb * 3, byteLength: idxBytes, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: n, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: n, type: 'VEC3' },
      { bufferView: 3, componentType: 5123, count: idxA.length, type: 'SCALAR' },
    ],
  };
  let json = JSON.stringify(gltf);
  while (json.length % 4 !== 0) json += ' ';
  const jsonBytes = new TextEncoder().encode(json);
  const total = 12 + 8 + jsonBytes.byteLength + 8 + binLen;
  const bytes = new Uint8Array(total);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x46546c67, true); // "glTF"
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonBytes.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true); // "JSON"
  bytes.set(jsonBytes, 20);
  const bo = 20 + jsonBytes.byteLength;
  dv.setUint32(bo, binLen, true);
  dv.setUint32(bo + 4, 0x004e4942, true); // "BIN\0"
  const u8 = (a: Float32Array | Uint16Array): Uint8Array => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  bytes.set(u8(posA), bo + 8);
  bytes.set(u8(nor), bo + 8 + fb);
  bytes.set(u8(colA), bo + 8 + fb * 2);
  bytes.set(u8(idxA), bo + 8 + fb * 3);
  return { bytes, vertices: n, faces: idx.length / 3 };
}
