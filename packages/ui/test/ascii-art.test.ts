import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ASCII_PALETTE_RGB } from '@moonpie/shared';
import { AsciiFrame, asciiGrid, asciiText, glyphAtlas } from '../src/ascii';
import { GLYPH_CHARS, GLYPH_COVERAGE, GLYPH_HEIGHT, GLYPH_WIDTH } from '../src/ascii/glyphs';

/** A sample picture of columns*2 x rows*3 from a function of (x, y) in 0..1 to a grey level 0..255. */
function sample(columns: number, rows: number, grey: (x: number, y: number) => number): Uint8ClampedArray {
  const w = columns * 2;
  const h = rows * 3;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = grey((x + 0.5) / w, (y + 0.5) / h);
    out.set([v, v, v, 255], (y * w + x) * 4);
  }
  return out;
}

describe('photorealistic ASCII art in the browser', () => {
  it('uses the very atlas the image worker reads', () => {
    const worker = JSON.parse(readFileSync(new URL('../../../workers/image/ascii_glyphs.json', import.meta.url), 'utf8'));
    expect({ chars: GLYPH_CHARS, width: GLYPH_WIDTH, height: GLYPH_HEIGHT, coverage: GLYPH_COVERAGE }).toEqual({ chars: worker.chars, width: worker.width, height: worker.height, coverage: worker.coverage });
    const a = glyphAtlas();
    expect(a.chars).toHaveLength(95);
    expect(Math.max(...a.coverage.slice(0, 8 * 14))).toBe(0);
  });

  it('sizes the grid from the picture (characters are 8 x 14)', () => {
    expect(asciiGrid(1000, 1000, 160)).toEqual({ columns: 160, rows: 91 });
    expect(asciiGrid(1600, 900, 120).rows).toBe(39);
  });

  it('leaves black as spaces, draws bright parts and follows edges by shape', () => {
    const cols = 40;
    const rows = 24;
    // Black left half, a bright diagonal half-plane on the right.
    const pic = sample(cols, rows, (x, y) => (x + y > 1.1 ? 230 : 0));
    const out = new Uint8ClampedArray(cols * 8 * rows * 14 * 4);
    const frame = new AsciiFrame();
    const picks = frame.draw(pic, cols, rows, out, { palette: 'cyan' });
    const text = asciiText(picks, cols, rows);
    const lines = text.trimEnd().split('\n');
    expect(lines).toHaveLength(rows);
    expect(lines[0]?.slice(0, 10)).toBe(' '.repeat(10));
    expect(lines[rows - 1]?.slice(-5)).not.toContain(' ');
    expect(/[/_.,'`]/.test(text)).toBe(true);
    // The top-left pixel is the palette's background.
    expect([...out.slice(0, 3)]).toEqual(ASCII_PALETTE_RGB.cyan.bg);
    // Ink is brighter in the bright part.
    const at = (px: number, py: number) => out[(py * cols * 8 + px) * 4 + 1] as number;
    let brightMax = 0;
    for (let y = (rows - 2) * 14; y < rows * 14; y++) for (let x = (cols - 3) * 8; x < cols * 8; x++) brightMax = Math.max(brightMax, at(x, y));
    expect(brightMax).toBeGreaterThan(200);
  });

  it('puts dense characters on the dark parts on paper, and keeps colours in colour mode', () => {
    const cols = 20;
    const rows = 10;
    const pic = sample(cols, rows, (x) => (x < 0.5 ? 0 : 255));
    const out = new Uint8ClampedArray(cols * 8 * rows * 14 * 4);
    const text = asciiText(new AsciiFrame().draw(pic, cols, rows, out, { palette: 'paper' }), cols, rows);
    const first = text.split('\n')[0] as string;
    expect(first.slice(0, 5)).not.toContain(' ');
    expect(first.slice(-5)).toBe('     ');
    const red = new Uint8ClampedArray(cols * 2 * rows * 3 * 4);
    for (let i = 0; i < red.length; i += 4) red.set([220, 20, 20, 255], i);
    const coloured = new Uint8ClampedArray(out.length);
    new AsciiFrame().draw(red, cols, rows, coloured, { palette: 'color' });
    let r = 0, g = 0;
    for (let i = 0; i < coloured.length; i += 4) { r += coloured[i] as number; g += coloured[i + 1] as number; }
    expect(r).toBeGreaterThan(g * 3);
  });
});
