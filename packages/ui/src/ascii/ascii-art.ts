/**
 * Photorealistic ASCII art in the browser: the same rules as the image worker's `ascii` op
 * (workers/image/ascii_art.py) and the same character atlas, fast enough to redraw a talking face 25 times a second.
 *
 * Each character cell of the picture is sampled in a 2 x 3 grid; the character whose own 2 x 3 coverage is nearest
 * (after sharpening the cell's shape) is drawn, its ink as bright as the cell, over a faint wash of the cell's colour.
 */
import { ASCII_COLUMNS, ASCII_CONTRAST, ASCII_PALETTE_RGB, type AsciiPalette } from '@moonpie/shared';
import { GLYPH_CHARS, GLYPH_COVERAGE, GLYPH_HEIGHT, GLYPH_WIDTH } from './glyphs';

export const GX = 2;
export const GY = 3;
const DIMS = GX * GY;
const GLOW = 0.16;
/** Shape lookups are cached on a grid of 8 steps per region (8^6 entries). */
const STEPS = 8;

export interface GlyphAtlas {
  chars: string;
  width: number;
  height: number;
  /** Coverage 0..1, character after character, row by row. */
  coverage: Float32Array;
  /** Shape vectors (6 per character), each region scaled so its densest character is 1. */
  shapes: Float32Array;
}

/** Coverage is drawn in 16 steps (indistinguishable from 256 at this size, and much faster). */
const LEVELS = 16;
/** Powers are read from tables of this many steps over 0..1. */
const POW_STEPS = 1024;

let atlas: GlyphAtlas | null = null;
let atlasSteps: Uint8Array | null = null;

function coverageSteps(a: GlyphAtlas): Uint8Array {
  if (atlasSteps) return atlasSteps;
  atlasSteps = new Uint8Array(a.coverage.length);
  for (let i = 0; i < a.coverage.length; i++) atlasSteps[i] = Math.round((a.coverage[i] as number) * LEVELS);
  return atlasSteps;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
/** An opaque RGBA pixel as one 32-bit word in the platform's byte order. */
function pack(r: number, g: number, b: number): number {
  // Every colour here is a mix of two colours inside 0..255, so rounding is all it needs.
  const R = (r + 0.5) | 0;
  const G = (g + 0.5) | 0;
  const B = (b + 0.5) | 0;
  return LITTLE_ENDIAN ? ((255 << 24) | (B << 16) | (G << 8) | R) >>> 0 : ((R << 24) | (G << 16) | (B << 8) | 255) >>> 0;
}

function decodeBase64(text: string): Uint8Array {
  if (typeof atob === 'function') {
    const raw = atob(text);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  return new Uint8Array((globalThis as unknown as { Buffer: { from(s: string, e: string): Uint8Array } }).Buffer.from(text, 'base64'));
}

/** The character atlas, decoded once. */
export function glyphAtlas(): GlyphAtlas {
  if (atlas) return atlas;
  const bytes = decodeBase64(GLYPH_COVERAGE);
  const n = GLYPH_CHARS.length;
  const w = GLYPH_WIDTH;
  const h = GLYPH_HEIGHT;
  const coverage = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) coverage[i] = (bytes[i] as number) / 255;
  const shapes = new Float32Array(n * DIMS);
  for (let g = 0; g < n; g++) {
    for (let gy = 0; gy < GY; gy++) {
      for (let gx = 0; gx < GX; gx++) {
        const y0 = pyRound((gy * h) / GY), y1 = pyRound(((gy + 1) * h) / GY);
        const x0 = pyRound((gx * w) / GX), x1 = pyRound(((gx + 1) * w) / GX);
        let sum = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += coverage[g * w * h + y * w + x] as number;
        shapes[g * DIMS + gy * GX + gx] = sum / ((y1 - y0) * (x1 - x0));
      }
    }
  }
  for (let d = 0; d < DIMS; d++) {
    let max = 1e-6;
    for (let g = 0; g < n; g++) max = Math.max(max, shapes[g * DIMS + d] as number);
    for (let g = 0; g < n; g++) shapes[g * DIMS + d] = (shapes[g * DIMS + d] as number) / max;
  }
  atlas = { chars: GLYPH_CHARS, width: w, height: h, coverage, shapes };
  return atlas;
}

/** Python's round(): halves to the even neighbour (the worker's cell boundaries). */
/** x ** exponent for x in 0..1, from a table (Math.pow is the slowest step of a frame otherwise). */
function powTable(exponent: number): Float32Array {
  const table = new Float32Array(POW_STEPS + 1);
  for (let i = 0; i <= POW_STEPS; i++) table[i] = (i / POW_STEPS) ** exponent;
  return table;
}
const LEVEL_POW = powTable(0.75);

function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (Math.abs(diff - 0.5) > 1e-9) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Columns and rows for a picture of `width` x `height` (characters are taller than wide). */
export function asciiGrid(width: number, height: number, columns: number): { columns: number; rows: number } {
  const a = glyphAtlas();
  const cols = Math.max(16, Math.min(Math.round(columns), ASCII_COLUMNS.max));
  const rows = Math.max(8, Math.round(cols * (height / Math.max(width, 1)) * (a.width / a.height)));
  return { columns: cols, rows };
}

export interface AsciiOptions {
  palette?: AsciiPalette;
  /** 1..3: how hard edges inside a cell are sharpened. */
  contrast?: number;
  /**
   * For moving pictures: a cell keeps the character it showed in the frame before unless another fits better by more
   * than this (squared distance of the shapes; about 0.05). Without it a slowly moving picture makes characters
   * flicker between two that fit nearly as well. 0 or absent: every frame stands alone (still pictures).
   */
  steady?: number;
}

/** Reusable state of one picture being redrawn again and again (the shape cache, the buffers). */
export class AsciiFrame {
  private cache = new Int16Array(STEPS ** DIMS).fill(-1);
  private cacheContrast = Number.NaN;
  private sharpen = powTable(ASCII_CONTRAST.default);
  private lum = new Float32Array(0);
  private readonly hist = new Uint32Array(256);
  picks = new Uint8Array(0);

  /**
   * `sample`: RGBA of the picture scaled to (columns * 2) x (rows * 3). `out`: RGBA of (columns * 8) x (rows * 14)
   * pixels, written in full (its byte offset must be a multiple of 4). Returns the characters picked, row by row.
   */
  draw(sample: Uint8ClampedArray, columns: number, rows: number, out: Uint8ClampedArray, options: AsciiOptions = {}): Uint8Array {
    const a = glyphAtlas();
    const palette = ASCII_PALETTE_RGB[options.palette ?? 'cyan'] ?? ASCII_PALETTE_RGB.cyan;
    const contrast = Math.max(ASCII_CONTRAST.min, Math.min(options.contrast ?? ASCII_CONTRAST.default, ASCII_CONTRAST.max));
    if (contrast !== this.cacheContrast) {
      this.cache.fill(-1);
      this.cacheContrast = contrast;
      this.sharpen = powTable(contrast);
    }
    const sw = columns * GX;
    const sh = rows * GY;
    const count = sw * sh;
    // Luminance and auto levels (1 % and 99 % of a 256-bin histogram).
    if (this.lum.length !== count) this.lum = new Float32Array(count);
    const lum = this.lum;
    const hist = this.hist;
    hist.fill(0);
    for (let i = 0; i < count; i++) {
      const v = (0.2126 * (sample[i * 4] as number) + 0.7152 * (sample[i * 4 + 1] as number) + 0.0722 * (sample[i * 4 + 2] as number)) / 255;
      lum[i] = v;
      hist[Math.min(255, Math.max(0, Math.round(v * 255)))]! += 1;
    }
    let lo = 0;
    let hi = 1;
    for (let acc = 0, b = 0; b < 256; b++) {
      acc += hist[b] as number;
      if (acc >= count * 0.01) { lo = b / 255; break; }
    }
    for (let acc = 0, b = 255; b >= 0; b--) {
      acc += hist[b] as number;
      if (acc >= count * 0.01) { hi = b / 255; break; }
    }
    // A flat picture (one grey) keeps its own brightness rather than being stretched to black.
    if (hi - lo < 0.05) { lo = 0; hi = 1; }
    const span = hi - lo;
    const light = palette.light === true;
    for (let i = 0; i < count; i++) {
      const v = Math.min(1, Math.max(0, ((lum[i] as number) - lo) / span));
      lum[i] = light ? 1 - v : v;
    }

    const steady = options.steady && options.steady > 0 && this.picks.length === columns * rows ? options.steady : 0;
    if (this.picks.length !== columns * rows) this.picks = new Uint8Array(columns * rows);
    const out32 = new Uint32Array(out.buffer, out.byteOffset, out.length >> 2);
    const steps = coverageSteps(a);
    const shades = new Uint32Array(LEVELS + 1);
    const sharpen = this.sharpen;
    const ow = columns * a.width;
    const bg = palette.bg;
    const cell = new Float32Array(DIMS);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        let peak = 0;
        let sum = 0;
        for (let gy = 0; gy < GY; gy++) {
          for (let gx = 0; gx < GX; gx++) {
            const v = lum[(r * GY + gy) * sw + c * GX + gx] as number;
            cell[gy * GX + gx] = v;
            peak = Math.max(peak, v);
            sum += v;
          }
        }
        const mean = sum / DIMS;
        // Sharpen the shape, then the nearest character (cached on a coarse grid of shapes).
        let key = 0;
        for (let d = 0; d < DIMS; d++) {
          const v = peak > 1e-6 ? (sharpen[(((cell[d] as number) / peak) * POW_STEPS + 0.5) | 0] as number) * peak : 0;
          cell[d] = v;
          key = key * STEPS + Math.min(STEPS - 1, Math.floor(v * STEPS));
        }
        let pick = this.cache[key] as number;
        if (pick < 0) {
          let best = Infinity;
          for (let g = 0; g < a.chars.length; g++) {
            let dist = 0;
            for (let d = 0; d < DIMS; d++) {
              const diff = (a.shapes[g * DIMS + d] as number) - (cell[d] as number);
              dist += diff * diff;
            }
            if (dist < best) { best = dist; pick = g; }
          }
          this.cache[key] = pick;
        }
        if (steady) {
          const before = this.picks[r * columns + c] as number;
          if (before !== pick) {
            let now = 0;
            let was = 0;
            for (let d = 0; d < DIMS; d++) {
              const v = cell[d] as number;
              const dn = (a.shapes[pick * DIMS + d] as number) - v;
              const dw = (a.shapes[before * DIMS + d] as number) - v;
              now += dn * dn;
              was += dw * dw;
            }
            if (was - now < steady) pick = before;
          }
        }
        this.picks[r * columns + c] = pick;
        // The ink: as bright as the cell (the palette's ink, or the picture's own colour).
        const level = Math.min(1, 0.22 + 0.95 * (LEVEL_POW[(mean * POW_STEPS + 0.5) | 0] as number));
        let ir: number, ig: number, ib: number;
        if (palette.ink) {
          ir = bg[0] + (palette.ink[0] - bg[0]) * level;
          ig = bg[1] + (palette.ink[1] - bg[1]) * level;
          ib = bg[2] + (palette.ink[2] - bg[2]) * level;
        } else {
          let sr = 0, sg = 0, sb = 0;
          for (let gy = 0; gy < GY; gy++) {
            for (let gx = 0; gx < GX; gx++) {
              const o = ((r * GY + gy) * sw + c * GX + gx) * 4;
              sr += sample[o] as number; sg += sample[o + 1] as number; sb += sample[o + 2] as number;
            }
          }
          const top = Math.max(sr, sg, sb, 1e-3);
          ir = (sr / top) * level * 255; ig = (sg / top) * level * 255; ib = (sb / top) * level * 255;
        }
        const glow = GLOW * mean;
        const ur = bg[0] + (ir - bg[0]) * glow, ug = bg[1] + (ig - bg[1]) * glow, ub = bg[2] + (ib - bg[2]) * glow;
        // The cell's colours for each coverage step, then one 32-bit write per pixel.
        for (let q = 0; q <= LEVELS; q++) {
          const k = q / LEVELS;
          shades[q] = pack(ur + (ir - ur) * k, ug + (ig - ug) * k, ub + (ib - ub) * k);
        }
        const base = pick * a.width * a.height;
        for (let y = 0; y < a.height; y++) {
          let o = (r * a.height + y) * ow + c * a.width;
          const row = base + y * a.width;
          for (let x = 0; x < a.width; x++, o++) out32[o] = shades[steps[row + x] as number] as number;
        }
      }
    }
    return this.picks;
  }
}

/** The characters picked by a frame as text, one line per row. */
export function asciiText(picks: Uint8Array, columns: number, rows: number): string {
  const { chars } = glyphAtlas();
  const lines: string[] = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < columns; c++) line += chars[picks[r * columns + c] as number];
    lines.push(line);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Draws a picture, a video or a canvas as ASCII art onto a canvas, again and again (the live avatar's ASCII feel,
 * the Studio's preview). The source is fitted like `object-fit: cover` into `aspect` (width / height).
 */
export class AsciiPainter {
  private frame = new AsciiFrame();
  private sample: HTMLCanvasElement | null = null;
  private image: ImageData | null = null;
  private fresh: HTMLCanvasElement | null = null;

  /**
   * `dissolve` (0..1, for moving pictures): how much of the new frame shows over the one before. Below 1 a character
   * that changes melts into the next over a few frames instead of popping; 1 or absent draws the frame as it is.
   */
  paint(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, target: HTMLCanvasElement, options: AsciiOptions & { columns?: number; aspect?: number; dissolve?: number }): { columns: number; rows: number } | null {
    if (!(sourceWidth > 0 && sourceHeight > 0)) return null;
    const aspect = options.aspect && options.aspect > 0 ? options.aspect : sourceWidth / sourceHeight;
    const a = glyphAtlas();
    const { columns, rows } = asciiGrid(aspect * 1000, 1000, options.columns ?? ASCII_COLUMNS.default);
    const sample = (this.sample ??= document.createElement('canvas'));
    if (sample.width !== columns * GX || sample.height !== rows * GY) {
      sample.width = columns * GX;
      sample.height = rows * GY;
    }
    const ctx = sample.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    // Cover: crop the source to the target's shape, centred.
    let sx = 0, sy = 0, sWidth = sourceWidth, sHeight = sourceHeight;
    if (sourceWidth / sourceHeight > aspect) {
      sWidth = sourceHeight * aspect;
      sx = (sourceWidth - sWidth) / 2;
    } else {
      sHeight = sourceWidth / aspect;
      sy = (sourceHeight - sHeight) / 2;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#000'; // colour-ok: see-through parts of the source count as black, like the server
    ctx.fillRect(0, 0, sample.width, sample.height);
    ctx.drawImage(source, sx, sy, sWidth, sHeight, 0, 0, sample.width, sample.height);
    const pixels = ctx.getImageData(0, 0, sample.width, sample.height).data;
    const ow = columns * a.width;
    const oh = rows * a.height;
    let resized = false;
    if (target.width !== ow || target.height !== oh) {
      target.width = ow;
      target.height = oh;
      resized = true;
    }
    if (!this.image || this.image.width !== ow || this.image.height !== oh) this.image = new ImageData(ow, oh);
    this.frame.draw(pixels, columns, rows, this.image.data, options);
    const out = target.getContext('2d');
    const dissolve = options.dissolve ?? 1;
    if (!out || dissolve >= 1 || resized) out?.putImageData(this.image, 0, 0);
    else {
      const fresh = (this.fresh ??= document.createElement('canvas'));
      if (fresh.width !== ow || fresh.height !== oh) {
        fresh.width = ow;
        fresh.height = oh;
      }
      fresh.getContext('2d')?.putImageData(this.image, 0, 0);
      out.globalAlpha = Math.max(0.05, dissolve);
      out.drawImage(fresh, 0, 0);
      out.globalAlpha = 1;
    }
    return { columns, rows };
  }

  /** The characters of the last paint. */
  text(columns: number, rows: number): string {
    return asciiText(this.frame.picks, columns, rows);
  }
}
