import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Logo, LogoArt, LogoLoader, Wordmark } from '../src/brand';
import { MARK_OUTLINE, MARK_TONES, MARK_TUBE, type MarkTone } from '../src/brand/mark';
import { BUILT_IN_PALETTE_IDS } from '../src/theme/palettes';

const SRC = resolve(import.meta.dirname, '../src');
const ROOT = resolve(import.meta.dirname, '../../..');
const css = readFileSync(resolve(SRC, 'brand/brand.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The logo colour each built-in palette gets (docs/THEMES.md, "The logo in each palette"). */
const LOGO_OF: Record<string, MarkTone> = {
  moonpie: 'amber', 'salted-caramel': 'amber', sunset: 'amber', graphite: 'amber',
  ocean: 'cyan', blueberry: 'cyan', aurora: 'cyan', midnight: 'cyan',
  strawberry: 'magenta', 'red-velvet': 'magenta', 'lavender-haze': 'magenta',
  'mint-chip': 'green', matcha: 'green',
  'neon-circuit': 'glitch',
  'high-contrast': 'white',
};

/** The custom properties brand.css sets for one palette, or {} when it keeps the amber fallback. */
function logoVars(palette: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = m[1]!.split(',').map((s) => s.trim());
    if (!selectors.includes(`:root[data-palette='${palette}']`)) continue;
    for (const d of m[2]!.matchAll(/(--mp-logo-[a-z-]+):\s*([^;]+);/g)) out[d[1]!] = d[2]!.trim();
  }
  return out;
}

describe('Logo', () => {
  it('is an image named Moon-Pie, or decoration when its name is beside it', () => {
    const named = renderToStaticMarkup(<Logo size={64} />);
    expect(named).toMatch(/^<svg[^>]*role="img"[^>]*aria-label="Moon-Pie"/);
    const decor = renderToStaticMarkup(<Logo size={64} title="" />);
    expect(decor).toContain('aria-hidden="true"');
    expect(decor).not.toContain('role="img"');
    expect(renderToStaticMarkup(<Wordmark />)).toContain('Moon-Pie');
    expect(renderToStaticMarkup(<LogoLoader />)).toContain('role="status"');
  });

  it('draws the traced mark from mark.ts', () => {
    const out = renderToStaticMarkup(<Logo size={96} />);
    expect(out).toContain(`d="${MARK_OUTLINE}"`);
    expect(out).toContain(`d="${MARK_TUBE}"`);
  });

  it('drops the blur, the circuit and the fine lines at small sizes', () => {
    const small = renderToStaticMarkup(<Logo size={22} />);
    expect(small).not.toContain('<filter');
    expect(small).not.toContain('mp-logo__board');
    expect(small).not.toContain('mp-logo__edge');
    const medium = renderToStaticMarkup(<Logo size={44} />);
    expect(medium).toContain('<filter');
    expect(medium).not.toContain('mp-logo__board');
    expect(renderToStaticMarkup(<Logo size={72} />)).toContain('mp-logo__board');
    expect(renderToStaticMarkup(<Logo size={72} variant="bare" />)).not.toContain('mp-logo__board');
  });

  it('only loading shows the running spark', () => {
    expect(renderToStaticMarkup(<Logo state="loading" />)).toContain('mp-logo__spark');
    expect(renderToStaticMarkup(<Logo state="idle" />)).not.toContain('mp-logo__spark');
  });

  it('follows the palette through variables, with amber as the fallback; a tone pins it', () => {
    const out = renderToStaticMarkup(<Logo size={64} />);
    expect(out).toContain(`var(--mp-logo-neon, ${MARK_TONES.amber.neon})`);
    const pinned = renderToStaticMarkup(<Logo size={64} tone="magenta" />);
    expect(pinned).toContain(`--mp-logo-neon:${MARK_TONES.magenta.neon}`);
    expect(renderToStaticMarkup(<Logo tone="glitch" />)).toContain('--mp-logo-glitch:1');
  });

  it('LogoArt is a named image with the vector mark inside for palettes without a painting', () => {
    const out = renderToStaticMarkup(<LogoArt size={96} />);
    expect(out).toMatch(/^<span[^>]*role="img"[^>]*aria-label="Moon-Pie"/);
    expect(out).toContain('mp-logo-art__vector');
    // Every painting brand.css names exists and stays small.
    for (const m of css.matchAll(/url\('\.\/(art\/[a-z]+\.webp)'\)/g)) expect(statSync(resolve(SRC, 'brand', m[1]!)).size).toBeLessThan(24 * 1024);
  });

  it('two logos on one page do not share ids', () => {
    const out = renderToStaticMarkup(<><Logo size={64} /><Logo size={64} /></>);
    const ids = [...out.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('logo colour per palette', () => {
  it('every built-in palette has a logo colour', () => {
    expect([...BUILT_IN_PALETTE_IDS].sort()).toEqual(Object.keys(LOGO_OF).sort());
  });

  it.each(Object.entries(LOGO_OF))('%s shows the %s mark, with the colours of mark.ts', (palette, tone) => {
    const vars = logoVars(palette);
    if (tone === 'amber') {
      expect(vars).toEqual({});
      return;
    }
    const t = MARK_TONES[tone];
    expect(vars).toEqual({
      '--mp-logo-neon': t.neon, '--mp-logo-neon-glow': t.glow, '--mp-logo-neon-core': t.core, '--mp-logo-tile': t.tile, '--mp-logo-ink': t.ink,
      '--mp-logo-glitch': tone === 'glitch' ? '1' : '0',
    });
  });

  it('custom themes take their accent', () => {
    expect(logoVars('custom')['--mp-logo-neon']).toBe('var(--mp-accent)');
  });
});

describe('static brand files', () => {
  it('the SVG masters are built from the same geometry (apps/web/scripts/build-mark.mjs)', () => {
    for (const file of ['brand/moonpie-mark.svg', 'brand/moonpie-maskable.svg', 'brand/moonpie-mark-small.svg', 'brand/moonpie-mark-tiny.svg']) {
      expect(readFileSync(resolve(SRC, file), 'utf8'), file).toContain(MARK_OUTLINE);
    }
    expect(readFileSync(resolve(ROOT, 'brand/moonpie-mark.svg'), 'utf8')).toBe(readFileSync(resolve(SRC, 'brand/moonpie-mark.svg'), 'utf8'));
  });

  it('the circuit background is one small SVG tile', () => {
    expect(statSync(resolve(SRC, 'motion/circuit.svg')).size).toBeLessThan(4096);
    expect(readFileSync(resolve(SRC, 'motion/motion.css'), 'utf8')).toContain("url('./circuit.svg')");
    const theme = readFileSync(resolve(SRC, 'theme/theme.css'), 'utf8');
    expect(theme).toMatch(/data-mp-circuit='off'\] \.mp-sky__circuit,\s*:root\[data-palette='high-contrast'\] \.mp-sky__circuit \{ display: none; \}/);
    expect(theme).toContain('prefers-contrast: more');
    expect(theme).toContain('prefers-reduced-transparency: reduce');
  });
});
