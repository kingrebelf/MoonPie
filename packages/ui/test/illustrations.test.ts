import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NIGHT, NIGHT_BEGIN, NIGHT_END, buildNightCss } from '../src/illustrations/paint';
import { hexToOklch } from '../src/theme/color';

const dir = resolve(import.meta.dirname, '../src/illustrations');
const SCENES = ['shared.tsx', 'heroes.tsx', 'empties.tsx', 'states.tsx', 'topics.tsx'];
const read = (name: string): string => readFileSync(resolve(dir, name), 'utf8');

describe('illustrations follow the palette', () => {
  it('illustrations.css carries the generated night block', () => {
    const file = resolve(dir, 'illustrations.css');
    const css = readFileSync(file, 'utf8');
    const from = css.indexOf(NIGHT_BEGIN);
    const to = css.indexOf(NIGHT_END);
    expect(from, 'begin marker').toBeGreaterThan(-1);
    expect(to, 'end marker').toBeGreaterThan(from);
    const next = css.slice(0, from) + buildNightCss() + css.slice(to + NIGHT_END.length);
    if (process.env.UPDATE_ILLUSTRATIONS === '1' && next !== css) writeFileSync(file, next);
    else expect(css).toBe(next);
  });

  it('every violet or indigo literal of a scene goes through a --mp-il variable', () => {
    const night = new Set<string>(NIGHT);
    for (const name of SCENES) {
      const source = read(name);
      // A bare literal is one that is not the fallback of a var().
      for (const m of source.matchAll(/(?<!, )#[0-9a-fA-F]{6}\b/g)) {
        const hex = m[0].toLowerCase();
        const { c, h } = hexToOklch(hex);
        const violet = c > 0.03 && h >= 270 && h <= 300;
        expect(night.has(hex) || violet, `${name}: ${hex} is a night colour: write it as var(--mp-il-${hex.slice(1)}, ${hex}) and list it in NIGHT`).toBe(false);
      }
      for (const m of source.matchAll(/var\(--mp-il-([0-9a-f]{6}), (#[0-9a-f]{6})\)/g)) {
        expect(m[2], name).toBe(`#${m[1]}`);
        expect(night.has(m[2]!), `${name}: ${m[2]} is used but not listed in NIGHT`).toBe(true);
      }
    }
  });

  it('every listed colour is used', () => {
    const all = SCENES.map(read).join('\n');
    for (const hex of NIGHT) expect(all.includes(`--mp-il-${hex.slice(1)},`), hex).toBe(true);
  });
});
