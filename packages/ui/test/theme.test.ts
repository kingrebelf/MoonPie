import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { buildPalettesCss, buildSwatchesModule } from '../src/theme/build';
import {
  DEFAULT_THEME, THEME_FILE_KIND, customVariants, exportTheme, importTheme, listPalettes, normalizeChoice, parseChoice, themeFileName,
  type ThemeChoice,
} from '../src/theme/choice';
import { CVD_KINDS, contrast, deltaE, ensureContrast, gamutMap, hexToOklch, lch, mix, normalizeHex, oklchToHex, oklchToRgbRaw, parseHex, simulateCvd } from '../src/theme/color';
import { generatePalette, readContrast, type PaletteTokens } from '../src/theme/generate';
import { MOONPIE_DARK, MOONPIE_LIGHT, TOKEN_NAMES } from '../src/theme/moonpie';
import { BUILT_IN_PALETTE_IDS, builtInRecipe, builtInVariants, listBuiltInPalettes } from '../src/theme/palettes';
import { BUILT_IN_SWATCHES } from '../src/theme/palettes.generated';
import { LEGACY_SERIES_RULES, SERIES_RULES, tuneSeries, validateSeries } from '../src/theme/series';
import { THEME_STORAGE_KEY, createThemeStore, memoryStorage, resolveMode, resolveReducedMotion, tokensToStyle, type ThemeRemote } from '../src/theme/store';

const here = import.meta.dirname;
const MODES = ['dark', 'light'] as const;
const seriesOf = (t: PaletteTokens): string[] => [1, 2, 3, 4, 5, 6, 7, 8].map((i) => t[`series-${i}` as keyof PaletteTokens] as string);

/* ---------------- colour maths ---------------- */

describe('colour maths', () => {
  it('round-trips sRGB through OKLCH', () => {
    for (const hex of ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#ffff00', '#9d8cff', '#f2bd6b', '#808080', '#123456']) {
      expect(oklchToHex(hexToOklch(hex)), hex).toBe(hex);
    }
  });

  it('matches reference OKLCH values', () => {
    // Reference: Björn Ottosson's OKLab, as CSS Color 4 computes it.
    const red = hexToOklch('#ff0000');
    expect(red.l).toBeCloseTo(0.628, 3);
    expect(red.c).toBeCloseTo(0.2577, 3);
    expect(red.h).toBeCloseTo(29.23, 1);
    const blue = hexToOklch('#0000ff');
    expect(blue.l).toBeCloseTo(0.452, 3);
    expect(blue.h).toBeCloseTo(264.05, 1);
    expect(hexToOklch('#ffffff').l).toBeCloseTo(1, 4);
    expect(hexToOklch('#ffffff').c).toBeLessThan(0.0005);
  });

  it('maps out-of-gamut colours by reducing chroma, keeping lightness and hue', () => {
    const wild = { l: 0.7, c: 0.4, h: 150 };
    const raw = oklchToRgbRaw(wild);
    expect(Math.min(raw.r, raw.g, raw.b) < 0 || Math.max(raw.r, raw.g, raw.b) > 1).toBe(true);
    const mapped = gamutMap(wild);
    for (const ch of [mapped.r, mapped.g, mapped.b]) {
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(1);
    }
    const back = hexToOklch(oklchToHex(wild));
    expect(back.l).toBeCloseTo(0.7, 1);
    expect(Math.abs(back.h - 150)).toBeLessThan(4);
    expect(back.c).toBeLessThan(0.4);
    expect(back.c).toBeGreaterThan(0.15);
    expect(lch(1.4, 0.3, 20)).toBe('#ffffff');
    expect(lch(-1, 0.3, 20)).toBe('#000000');
    expect(lch(Number.NaN, Number.NaN, Number.NaN)).toBe('#000000');
  });

  it('parses and rejects hex input', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex(' #A1B2C3 ')).toBe('#a1b2c3');
    for (const junk of ['red', '#12', '#12345', '#1234567', 'rgb(1,2,3)', '', null, undefined, 12, {}, '#ggg', 'url(x)']) expect(normalizeHex(junk), String(junk)).toBeNull();
    expect(parseHex('nope')).toBeNull();
  });

  it('computes WCAG contrast', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(mix('#ffffff', '#000000', 0.5)).toBe('#808080');
  });

  it('ensureContrast corrects in the right direction and leaves passing colours alone', () => {
    expect(ensureContrast('#fbf3e4', '#131130', 4.5)).toBe('#fbf3e4');
    for (const [fg, bg] of [['#333355', '#131130'], ['#ffff00', '#ffffff'], ['#808080', '#000000'], ['#808080', '#ffffff'], ['#000000', '#000000'], ['#ffffff', '#ffffff']] as const) {
      for (const min of [3, 4.5, 7]) {
        const out = ensureContrast(fg, bg, min);
        expect(contrast(out, bg), `${fg} on ${bg} to ${min}`).toBeGreaterThanOrEqual(min);
      }
    }
    // Hue survives the correction.
    const y = hexToOklch(ensureContrast('#ffff00', '#ffffff', 4.5));
    expect(Math.abs(y.h - hexToOklch('#ffff00').h)).toBeLessThan(6);
    // Several backgrounds at once.
    const multi = ensureContrast('#5a5a8a', ['#0a0920', '#131130', '#1a1740'], 4.5);
    for (const bg of ['#0a0920', '#131130', '#1a1740']) expect(contrast(multi, bg)).toBeGreaterThanOrEqual(4.5);
  });

  it('simulates colour-vision deficiency', () => {
    for (const kind of CVD_KINDS) {
      // Greys stay grey (within rounding), and the simulation is not the identity for saturated colours.
      expect(deltaE(simulateCvd('#808080', kind), '#808080')).toBeLessThan(2.5);
      expect(simulateCvd('#ffffff', kind)).toBe('#ffffff');
    }
    // Red and green collapse towards each other for deuteranopes, not for normal vision.
    const normal = deltaE('#e03030', '#30a030');
    const deutan = deltaE(simulateCvd('#e03030', 'deuteranopia'), simulateCvd('#30a030', 'deuteranopia'));
    expect(deutan).toBeLessThan(normal * 0.5);
  });
});

/* ---------------- generated files ---------------- */

describe('generated files', () => {
  it('moonpie.ts mirrors tokens.css', () => {
    const css = readFileSync(resolve(here, '../src/styles/tokens.css'), 'utf8');
    const block = (sel: string): Record<string, string> => {
      const start = css.indexOf(sel);
      expect(start, sel).toBeGreaterThanOrEqual(0);
      const out: Record<string, string> = {};
      for (const m of css.slice(start, css.indexOf('\n}', start)).matchAll(/--mp-([a-z0-9-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
      return out;
    };
    const dark = block(":root[data-theme='dark'] {");
    const light = { ...dark, ...block(":root[data-theme='light'] {") };
    const deref = (set: Record<string, string>, name: string): string => {
      const v = set[name]!;
      const m = /^var\(--mp-([a-z0-9-]+)\)$/.exec(v);
      return m ? set[m[1]!]! : v;
    };
    for (const name of TOKEN_NAMES) {
      expect(MOONPIE_DARK[name], `dark ${name}`).toBe(deref(dark, name));
      expect(MOONPIE_LIGHT[name], `light ${name}`).toBe(deref(light, name));
    }
  });

  it('palettes.css and palettes.generated.ts match the recipes (UPDATE_PALETTES=1 rewrites them)', () => {
    const cssPath = resolve(here, '../src/theme/palettes.css');
    const tsPath = resolve(here, '../src/theme/palettes.generated.ts');
    const css = buildPalettesCss();
    const ts = buildSwatchesModule();
    if (process.env.UPDATE_PALETTES === '1') {
      writeFileSync(cssPath, css);
      writeFileSync(tsPath, ts);
    }
    expect(readFileSync(cssPath, 'utf8') === css, 'palettes.css is stale: run UPDATE_PALETTES=1 npm test -w @moonpie/ui').toBe(true);
    expect(readFileSync(tsPath, 'utf8') === ts, 'palettes.generated.ts is stale: run UPDATE_PALETTES=1 npm test -w @moonpie/ui').toBe(true);
  });

  it('the swatch table covers every built-in palette', () => {
    if (process.env.UPDATE_PALETTES === '1') return; // the module was imported before the rewrite
    for (const id of BUILT_IN_PALETTE_IDS) {
      const v = builtInVariants(id)!;
      const row = (BUILT_IN_SWATCHES as Record<string, { dark: readonly string[]; light: readonly string[] }>)[id];
      expect(row, id).toBeDefined();
      expect(row!.dark[0]).toBe(v.dark.bg);
      expect(row!.light[2]).toBe(v.light.accent);
    }
  });

  it('only emits values old Chromium understands (hex, rgba, gradients, shadows, numbers)', () => {
    const css = buildPalettesCss();
    expect(css).not.toMatch(/oklch|oklab|color-mix|color\(|lab\(|lch\(|hsl|NaN|undefined|Infinity/);
    for (const id of BUILT_IN_PALETTE_IDS) {
      for (const mode of MODES) {
        for (const [k, v] of Object.entries(tokensToStyle(builtInVariants(id)![mode]))) {
          expect(v, `${id} ${mode} ${k}`).toMatch(/^(#[0-9a-f]{6}|rgba\(\d+, \d+, \d+, [\d.]+\)|[\d.]+|(linear|radial)-gradient\(.+\)|0 .+)$/);
        }
      }
    }
  });
});

/* ---------------- built-in palettes ---------------- */

describe('built-in palettes', () => {
  it('lists at least 14 named palettes with descriptions and swatches, Moon-Pie first', () => {
    const list = listBuiltInPalettes();
    expect(list.length).toBeGreaterThanOrEqual(14);
    expect(list[0]!.id).toBe('moonpie');
    expect(new Set(list.map((p) => p.id)).size).toBe(list.length);
    expect(new Set(list.map((p) => p.name)).size).toBe(list.length);
    for (const want of ['moonpie', 'aurora', 'strawberry', 'blueberry', 'mint-chip', 'salted-caramel', 'red-velvet', 'lavender-haze', 'matcha', 'ocean', 'sunset', 'graphite', 'midnight', 'high-contrast']) {
      expect(list.some((p) => p.id === want), want).toBe(true);
    }
    for (const p of list) {
      expect(p.description.length, p.id).toBeGreaterThan(10);
      for (const mode of MODES) for (const c of p.swatches[mode]) expect(c, `${p.id} ${mode}`).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it('Moon-Pie is the stylesheet, untouched', () => {
    expect(builtInRecipe('moonpie')).toBeNull();
    expect(builtInVariants('moonpie')!.dark).toEqual(MOONPIE_DARK);
    expect(builtInVariants('moonpie')!.light).toEqual(MOONPIE_LIGHT);
    expect(buildPalettesCss()).not.toContain(":root[data-palette='moonpie']");
  });

  it('palettes are visibly different from each other', () => {
    for (const mode of MODES) {
      const sig = BUILT_IN_PALETTE_IDS.map((id) => builtInVariants(id)![mode]);
      for (let i = 0; i < sig.length; i++) {
        for (let j = i + 1; j < sig.length; j++) {
          const a = sig[i]!;
          const b = sig[j]!;
          const d = deltaE(a.accent, b.accent) + deltaE(a.bg, b.bg) + deltaE(a.gold, b.gold);
          expect(d, `${BUILT_IN_PALETTE_IDS[i]} vs ${BUILT_IN_PALETTE_IDS[j]} (${mode})`).toBeGreaterThan(8);
        }
      }
    }
  });

  it('Midnight is true black at night and near-white by day', () => {
    const m = builtInVariants('midnight')!;
    expect(m.dark.bg).toBe('#000000');
    expect(m.dark['sky-0']).toBe('#000000');
    expect(hexToOklch(m.light['surface-1']).l).toBeGreaterThan(0.99);
    expect(hexToOklch(m.light.bg).l).toBeGreaterThan(0.96);
  });

  describe.each(BUILT_IN_PALETTE_IDS.flatMap((id) => MODES.map((mode) => [id, mode] as const)))('%s, %s', (id, mode) => {
    const t = builtInVariants(id)![mode];
    const aaa = builtInRecipe(id)?.contrast === 'aaa';
    const T = aaa ? 7 : 4.5;
    const legacy = id === 'moonpie';

    it('defines every token', () => {
      for (const name of TOKEN_NAMES) expect(t[name], name).toBeTruthy();
    });

    it(`text reaches ${T}:1`, () => {
      for (const ink of ['ink-1', 'ink-2', 'ink-3'] as const) {
        for (const bg of ['bg', 'surface-1', 'surface-2'] as const) {
          // Moon-Pie's original quiet ink on raised paper is 4.87:1, on the page 4.63:1: both pass.
          expect(contrast(t[ink], t[bg]), `${ink} on ${bg}`).toBeGreaterThanOrEqual(T);
        }
      }
      if (aaa) for (const ink of ['ink-1', 'ink-2', 'ink-3'] as const) expect(contrast(t[ink], t['surface-3']), `${ink} on surface-3`).toBeGreaterThanOrEqual(7);
    });

    it('accent text, text on the accent and the second accent read', () => {
      expect(contrast(t.accent, t['surface-1']), 'accent on surface-1').toBeGreaterThanOrEqual(T);
      expect(contrast(t.accent, t.bg), 'accent on bg').toBeGreaterThanOrEqual(T);
      expect(contrast(t['ink-on-accent'], t.accent), 'on-accent on accent').toBeGreaterThanOrEqual(T);
      expect(contrast(t['ink-on-accent'], t['accent-strong']), 'on-accent on accent-strong').toBeGreaterThanOrEqual(T);
      expect(contrast(t.gold, t['surface-1']), 'gold on surface-1').toBeGreaterThanOrEqual(T);
      expect(contrast(t.focus, t['surface-1']), 'focus ring on surface-1').toBeGreaterThanOrEqual(3);
      expect(contrast(t.focus, t.bg), 'focus ring on bg').toBeGreaterThanOrEqual(3);
      // The accent names resolve to the same colours as the brand names components still use.
      expect(t.accent).toBe(t.violet);
      expect(t['accent-strong']).toBe(t['violet-strong']);
    });

    it('status colours reach 3:1 (7:1 in High Contrast)', () => {
      for (const s of ['ok', 'warn', 'danger', 'info', 'idle'] as const) expect(contrast(t[s], t['surface-1']), s).toBeGreaterThanOrEqual(aaa ? 7 : 3);
    });

    it('chart series are separated for normal and colour-deficient vision and stand out from the chart surface', () => {
      const rules = legacy ? LEGACY_SERIES_RULES : aaa ? { ...SERIES_RULES, minContrast: 4.5 } : SERIES_RULES;
      const report = validateSeries(seriesOf(t), t['chart-surface'], rules);
      expect(report.issues, JSON.stringify(report.issues.slice(0, 3))).toEqual([]);
      expect(new Set(seriesOf(t)).size).toBe(8);
      expect(contrast(t['chart-axis'], t['chart-surface'])).toBeGreaterThanOrEqual(4.5);
    });
  });
});

/* ---------------- the generator ---------------- */

const NASTY: Record<string, { accent: string; accent2?: string; tint?: string }> = {
  'pure yellow': { accent: '#ffff00' },
  'pure black': { accent: '#000000' },
  'pure white': { accent: '#ffffff' },
  'mid grey': { accent: '#808080' },
  'pure red, green second, blue tint': { accent: '#ff0000', accent2: '#00ff00', tint: '#0000ff' },
  'neon green on a magenta tint': { accent: '#39ff14', accent2: '#ff00ff', tint: '#ff00ff' },
  'all black': { accent: '#000000', accent2: '#000000', tint: '#000000' },
  'all white': { accent: '#ffffff', accent2: '#ffffff', tint: '#ffffff' },
  'grey with a yellow tint': { accent: '#777777', accent2: '#888888', tint: '#ffff00' },
  'navy': { accent: '#000080', accent2: '#800000' },
  'typical: teal': { accent: '#14b8a6' },
  'typical: orange with a slate tint': { accent: '#f97316', accent2: '#38bdf8', tint: '#64748b' },
};

describe('generatePalette', () => {
  describe.each(Object.entries(NASTY).flatMap(([name, input]) => MODES.map((mode) => [name, mode, input] as const)))('%s, %s', (_name, mode, input) => {
    const t = generatePalette(input)[mode];

    it('body text always reaches 4.5:1', () => {
      for (const ink of ['ink-1', 'ink-2', 'ink-3'] as const) {
        for (const bg of ['bg', 'surface-1', 'surface-2'] as const) expect(contrast(t[ink], t[bg]), `${ink} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrast(t['ink-1'], t['surface-1'])).toBeGreaterThanOrEqual(7);
    });

    it('accent on surfaces and text on the accent are corrected', () => {
      for (const r of readContrast(t)) expect(r.ratio, r.label).toBeGreaterThanOrEqual(r.min);
      for (const s of ['ok', 'warn', 'danger', 'info'] as const) expect(contrast(t[s], t['surface-1']), s).toBeGreaterThanOrEqual(3);
    });

    it('series pass the validator', () => {
      const report = validateSeries(seriesOf(t), t['chart-surface']);
      expect(report.issues, JSON.stringify(report.issues.slice(0, 3))).toEqual([]);
    });

    it('surfaces stay dark in dark mode and light in light mode, and every value is sRGB', () => {
      const l = hexToOklch(t.bg).l;
      if (mode === 'dark') expect(l).toBeLessThan(0.3);
      else expect(l).toBeGreaterThan(0.9);
      for (const [k, v] of Object.entries(tokensToStyle(t))) expect(v, k).not.toMatch(/NaN|undefined|oklch/);
    });
  });

  it('keeps the hue of a chromatic accent', () => {
    for (const hex of ['#14b8a6', '#f97316', '#e11d48', '#3b82f6']) {
      const want = hexToOklch(hex).h;
      for (const mode of MODES) {
        const got = hexToOklch(generatePalette({ accent: hex })[mode].accent).h;
        expect(Math.min(Math.abs(got - want), 360 - Math.abs(got - want)), `${hex} ${mode}`).toBeLessThan(10);
      }
    }
  });

  it('is deterministic and falls back on junk input', () => {
    expect(generatePalette({ accent: '#14b8a6' })).toEqual(generatePalette({ accent: '#14b8a6' }));
    const junk = generatePalette({ accent: 'javascript:alert(1)', accent2: 'x', tint: '}{' } as never);
    expect(junk.dark.accent).toMatch(/^#[0-9a-f]{6}$/);
    expect(junk).toEqual(generatePalette({ accent: '#9d8cff' }));
  });

  it('second accent and tint change the result', () => {
    const a = generatePalette({ accent: '#14b8a6' });
    const b = generatePalette({ accent: '#14b8a6', accent2: '#ff00aa' });
    const c = generatePalette({ accent: '#14b8a6', tint: '#804000' });
    expect(b.dark.gold).not.toBe(a.dark.gold);
    expect(c.dark.bg).not.toBe(a.dark.bg);
    expect(Math.abs(hexToOklch(c.dark.bg).h - hexToOklch('#804000').h)).toBeLessThan(12);
  });

  it('AAA recipes hold 7:1', () => {
    for (const mode of MODES) {
      const t = generatePalette({ accent: '#ffff00', contrast: 'aaa' })[mode];
      for (const r of readContrast(t, 'aaa')) expect(r.ratio, `${mode} ${r.label}`).toBeGreaterThanOrEqual(7);
    }
  });
});

/* ---------------- series ---------------- */

describe('series validator', () => {
  it('rejects sets that are too close, too faint, or confusable', () => {
    const base = seriesOf(MOONPIE_DARK as unknown as PaletteTokens);
    expect(validateSeries(base, '#15132f', LEGACY_SERIES_RULES).ok).toBe(true);
    const twins = [...base];
    twins[1] = twins[0]!;
    expect(validateSeries(twins, '#15132f').issues.some((i) => i.rule === 'minPairNormal' && i.slots.join() === '0,1')).toBe(true);
    const faint = [...base];
    faint[2] = '#1a1838';
    expect(validateSeries(faint, '#15132f').issues.some((i) => i.rule === 'minContrast' && i.slots[0] === 2)).toBe(true);
    // Equal-lightness red and green: fine for normal vision, confusable for deuteranopes.
    const rg = validateSeries(['#d0453c', '#5f8f00'], '#ffffff', { ...SERIES_RULES, minPairCvd: 12 });
    expect(rg.issues.some((i) => i.vision === 'normal')).toBe(false);
    expect(rg.issues.some((i) => i.vision === 'deuteranopia')).toBe(true);
  });

  it('tunes the base set to pass on awkward surfaces', () => {
    for (const mode of MODES) {
      const base = seriesOf((mode === 'dark' ? MOONPIE_DARK : MOONPIE_LIGHT) as unknown as PaletteTokens);
      for (const surface of mode === 'dark' ? ['#000000', '#15132f', '#262626', '#2a1010'] : ['#ffffff', '#fffdf8', '#f3e9d6', '#e9ebf0']) {
        const tuned = tuneSeries(base, surface);
        expect(validateSeries(tuned, surface).issues, `${mode} ${surface}`).toEqual([]);
        // Slot identity survives: hue stays within 24 degrees of the base.
        tuned.forEach((hex, i) => {
          const d = Math.abs(hexToOklch(hex).h - hexToOklch(base[i]!).h);
          expect(Math.min(d, 360 - d), `${surface} slot ${i + 1}`).toBeLessThanOrEqual(25);
        });
      }
    }
  });
});

/* ---------------- choice, import, export ---------------- */

describe('theme choice', () => {
  it('normalises junk to the defaults and never throws', () => {
    for (const junk of [null, undefined, 1, 'x', [], [1, 2], { mode: 7, palette: {}, fontScale: 'big', custom: 'no' }, { custom: [null, 1, { id: '../x', accent: '#fff' }, { id: 'ok1', accent: 'red' }] }]) {
      expect(normalizeChoice(junk)).toEqual({ ...DEFAULT_THEME, custom: [] });
    }
    expect(parseChoice('{nope')).toBeNull();
    expect(parseChoice('"str"')).toBeNull();
    expect(parseChoice(null)).toBeNull();
  });

  it('keeps valid fields, clamps numbers, drops unknown palettes and extra keys', () => {
    const c = normalizeChoice({
      mode: 'system', palette: 'custom:abc123', background: 'off', circuit: 'off', motion: 'reduced', density: 'compact', radius: 'sharp', fontScale: 500, updated_at: 42.9, evil: '<script>',
      custom: [{ id: 'abc123', name: '  My\u0000 theme  ', accent: '#ABC', accent2: 'bad', tint: '#112233', extra: 1 }, { id: 'abc123', accent: '#000000' }],
    });
    expect(c).toEqual({
      v: 1, mode: 'system', palette: 'custom:abc123', background: 'off', circuit: 'off', motion: 'reduced', density: 'compact', radius: 'sharp', fontScale: 120, updated_at: 42,
      custom: [{ id: 'abc123', name: 'My theme', accent: '#aabbcc', tint: '#112233' }],
    });
    expect(normalizeChoice({ palette: 'custom:gone' }).palette).toBe('moonpie');
    expect(normalizeChoice({ palette: 'nope' }).palette).toBe('moonpie');
    expect(normalizeChoice({ fontScale: 10 }).fontScale).toBe(90);
    // Choices saved before the circuit option existed, or with junk in it, show the traces.
    expect(normalizeChoice({ palette: 'ocean' }).circuit).toBe('on');
    expect(normalizeChoice({ circuit: 'url(x)' }).circuit).toBe('on');
    expect(normalizeChoice({ custom: Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, accent: '#123456' })) }).custom.length).toBe(24);
    expect(JSON.stringify(c).length).toBeLessThan(600);
  });

  it('lists built-ins and custom themes together', () => {
    const list = listPalettes([{ id: 'abc123', name: 'Mine', accent: '#14b8a6' }]);
    expect(list.at(-1)).toMatchObject({ id: 'custom:abc123', name: 'Mine', custom: true });
    expect(list.at(-1)!.swatches.dark[2]).toBe(customVariants({ accent: '#14b8a6' }).dark.accent);
  });

  it('a full set of custom themes stays far below the 16 KB account limit', () => {
    const custom = Array.from({ length: 24 }, (_, i) => ({ id: `id${i}`, name: 'A fairly long theme name, forty chars max!', accent: '#123456', accent2: '#abcdef', tint: '#fedcba' }));
    expect(JSON.stringify(normalizeChoice({ custom })).length).toBeLessThan(6000);
  });
});

describe('theme files', () => {
  it('exports a small versioned JSON file and imports it back', () => {
    const text = exportTheme({ name: 'Sea glass', accent: '#14B8A6', accent2: '#f97316' });
    const file = JSON.parse(text) as Record<string, unknown>;
    expect(file).toEqual({ kind: THEME_FILE_KIND, version: 1, name: 'Sea glass', accent: '#14b8a6', accent2: '#f97316' });
    expect(text.length).toBeLessThan(200);
    expect(importTheme(text)).toEqual({ ok: true, theme: { name: 'Sea glass', accent: '#14b8a6', accent2: '#f97316' } });
    expect(themeFileName('Sea glass!')).toBe('sea-glass.moonpie-theme.json');
    expect(themeFileName('../../etc/passwd')).toBe('etc-passwd.moonpie-theme.json');
    expect(themeFileName('')).toBe('theme.moonpie-theme.json');
  });

  it('rejects junk safely', () => {
    const ok = { kind: THEME_FILE_KIND, version: 1, name: 'x', accent: '#123456' };
    const bad: unknown[] = [
      '', 'not json', '[]', 'null', '42', '"text"', '{}',
      JSON.stringify({ ...ok, kind: 'other' }),
      JSON.stringify({ ...ok, version: 2 }),
      JSON.stringify({ ...ok, version: '1' }),
      JSON.stringify({ ...ok, accent: 'red' }),
      JSON.stringify({ ...ok, accent: '#12345' }),
      JSON.stringify({ ...ok, accent: undefined }),
      JSON.stringify({ ...ok, accent2: 'url(javascript:alert(1))' }),
      JSON.stringify({ ...ok, tint: 12 }),
      JSON.stringify({ ...ok, name: { toString: 'x' } }),
      JSON.stringify({ ...ok, name: 'x'.repeat(5000) }),
      123, null, undefined, {},
    ];
    for (const text of bad) {
      const r = importTheme(text);
      expect(r.ok, String(text).slice(0, 60)).toBe(false);
      if (!r.ok) expect(r.error.length).toBeGreaterThan(5);
    }
  });

  it('never passes anything through except a cleaned name and normalised colours', () => {
    const r = importTheme(JSON.stringify({ kind: THEME_FILE_KIND, version: 1, name: '<img src=x onerror=1>\u0007\n  spaced   out', accent: '#ABCDEF', tokens: { bg: 'url(evil)' }, __proto__: { polluted: true }, css: '} body { display:none' }));
    expect(r).toEqual({ ok: true, theme: { name: '<img src=x onerror=1> spaced out', accent: '#abcdef' } });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    if (r.ok) expect(Object.keys(r.theme).sort()).toEqual(['accent', 'name']);
  });
});

/* ---------------- store ---------------- */

describe('theme store', () => {
  it('reads, changes and persists through the storage adapter', () => {
    const storage = memoryStorage();
    let t = 1000;
    const store = createThemeStore({ storage, root: null, now: () => (t += 10) });
    expect(store.get()).toEqual({ ...DEFAULT_THEME, custom: [] });
    const seen: string[] = [];
    const off = store.subscribe(() => seen.push(store.get().palette));
    store.set({ palette: 'aurora', mode: 'light' });
    expect(store.get().palette).toBe('aurora');
    expect(store.resolvedMode()).toBe('light');
    expect(store.get().updated_at).toBe(1010);
    expect(seen).toEqual(['aurora']);
    const saved = JSON.parse(storage.read()!) as ThemeChoice & { boot: { bg: string[]; vars?: unknown } };
    expect(saved.palette).toBe('aurora');
    expect(saved.boot.bg).toEqual([builtInVariants('aurora')!.dark.bg, builtInVariants('aurora')!.light.bg]);
    expect(saved.boot.vars).toBeUndefined();
    off();
    store.set({ palette: 'nonsense' });
    expect(store.get().palette).toBe('moonpie');
    expect(seen).toEqual(['aurora']);
    // A second store on the same storage starts from the saved choice.
    expect(createThemeStore({ storage, root: null }).get().mode).toBe('light');
    store.destroy();
  });

  it('caches the generated variables of a custom palette for the boot script', () => {
    const storage = memoryStorage();
    const store = createThemeStore({ storage, root: null });
    store.set({ custom: [{ id: 'abc123', name: 'Mine', accent: '#14b8a6' }], palette: 'custom:abc123' });
    const saved = JSON.parse(storage.read()!) as { boot: { vars: Record<string, string>[] } };
    expect(saved.boot.vars).toHaveLength(2);
    expect(saved.boot.vars[0]!['--mp-accent']).toBe(customVariants({ accent: '#14b8a6' }).dark.accent);
    // Deleting the active custom theme falls back to Moon-Pie.
    store.set({ custom: [] });
    expect(store.get().palette).toBe('moonpie');
  });

  it('migrates nothing it cannot read and survives a broken storage', () => {
    const store = createThemeStore({ storage: { read: () => '{"mode":"light","palette":5}', write: () => { throw new Error('full'); } }, root: null });
    expect(store.get().mode).toBe('light');
    expect(store.get().palette).toBe('moonpie');
  });

  it('page-only overlay is not saved', () => {
    const storage = memoryStorage(JSON.stringify({ mode: 'dark', palette: 'ocean', updated_at: 5 }));
    const store = createThemeStore({ storage, root: null, overlay: { mode: 'light' } });
    expect(store.get().mode).toBe('light');
    store.set({ density: 'compact' });
    expect((JSON.parse(storage.read()!) as ThemeChoice).mode).toBe('dark');
    expect(store.get().mode).toBe('light');
    store.set({ mode: 'system' });
    expect((JSON.parse(storage.read()!) as ThemeChoice).mode).toBe('system');
  });

  it('resolves system mode and motion', () => {
    expect(resolveMode('system', { dark: true })).toBe('dark');
    expect(resolveMode('system', { dark: false })).toBe('light');
    expect(resolveMode('light', { dark: true })).toBe('light');
    expect(resolveReducedMotion({ motion: 'system' }, { reducedMotion: true })).toBe(true);
    expect(resolveReducedMotion({ motion: 'full' }, { reducedMotion: true })).toBe(false);
    expect(resolveReducedMotion({ motion: 'reduced' }, { reducedMotion: false })).toBe(true);
  });

  function fakeRemote(initial: unknown): ThemeRemote & { value: unknown; saves: number; fail: boolean } {
    const r = {
      value: initial,
      saves: 0,
      fail: false,
      async load(): Promise<unknown> {
        if (r.fail) throw new Error('offline');
        return r.value;
      },
      async save(theme: ThemeChoice): Promise<void> {
        if (r.fail) throw new Error('offline');
        r.saves++;
        r.value = JSON.parse(JSON.stringify(theme));
      },
    };
    return r;
  }

  it('on connect the newer side wins', async () => {
    // The account is newer: it replaces the local choice and is written to local storage.
    const storage = memoryStorage(JSON.stringify({ palette: 'ocean', updated_at: 100 }));
    const store = createThemeStore({ storage, root: null });
    const remote = fakeRemote({ palette: 'matcha', mode: 'light', updated_at: 200, junk: true });
    await store.setRemote(remote);
    expect(store.get().palette).toBe('matcha');
    expect((JSON.parse(storage.read()!) as ThemeChoice).palette).toBe('matcha');
    expect(remote.saves).toBe(0);

    // The local choice is newer: it is pushed.
    const store2 = createThemeStore({ storage: memoryStorage(JSON.stringify({ palette: 'sunset', updated_at: 300 })), root: null });
    await store2.setRemote(remote);
    expect(store2.get().palette).toBe('sunset');
    expect(remote.saves).toBe(1);
    expect((remote.value as ThemeChoice).palette).toBe('sunset');
    expect(remote.value).not.toHaveProperty('boot');

    // An untouched default never overwrites the account, and an empty account does not reset a default.
    const store3 = createThemeStore({ storage: memoryStorage(), root: null });
    const empty = fakeRemote(null);
    await store3.setRemote(empty);
    expect(empty.saves).toBe(0);
    expect(store3.get().palette).toBe('moonpie');
  });

  it("prefer: 'remote' lets a saved account choice beat a newer local one, but an empty account changes nothing", async () => {
    const store = createThemeStore({ storage: memoryStorage(JSON.stringify({ palette: 'sunset', updated_at: 900 })), root: null });
    const remote = fakeRemote({ palette: 'matcha', updated_at: 100 });
    await store.setRemote(remote, { prefer: 'remote' });
    expect(store.get().palette).toBe('matcha');
    expect(remote.saves).toBe(0);
    const store2 = createThemeStore({ storage: memoryStorage(JSON.stringify({ palette: 'sunset', updated_at: 900 })), root: null });
    const empty = fakeRemote(null);
    await store2.setRemote(empty, { prefer: 'remote' });
    expect(store2.get().palette).toBe('sunset');
    expect(empty.saves).toBe(0);
  });

  it('debounces remote writes and tolerates a failing remote', async () => {
    vi.useFakeTimers();
    try {
      const remote = fakeRemote(null);
      const store = createThemeStore({ storage: memoryStorage(), root: null, remote, debounceMs: 500 });
      store.set({ palette: 'aurora' });
      store.set({ palette: 'ocean' });
      store.set({ palette: 'matcha' });
      expect(remote.saves).toBe(0);
      await vi.advanceTimersByTimeAsync(499);
      expect(remote.saves).toBe(0);
      await vi.advanceTimersByTimeAsync(2);
      expect(remote.saves).toBe(1);
      expect((remote.value as ThemeChoice).palette).toBe('matcha');

      remote.fail = true;
      store.set({ palette: 'sunset' });
      await vi.advanceTimersByTimeAsync(600);
      expect(store.get().palette).toBe('sunset'); // the local choice stands
      remote.fail = false;
      await store.flush();
      expect((remote.value as ThemeChoice).palette).toBe('sunset');

      remote.fail = true;
      await expect(store.sync()).resolves.toBeUndefined();
      await expect(store.setRemote(null)).resolves.toBeUndefined();
      store.set({ palette: 'ocean' });
      await vi.advanceTimersByTimeAsync(1000);
      expect((remote.value as ThemeChoice).palette).toBe('sunset'); // disconnected: nothing sent
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ---------------- boot script ---------------- */

describe('theme-boot.js', () => {
  const file = resolve(here, '../src/theme/theme-boot.js');
  const source = readFileSync(file, 'utf8');

  function boot(stored: unknown, opts: { search?: string; systemLight?: boolean; legacy?: string; throwStorage?: boolean } = {}) {
    const attrs: Record<string, string> = {};
    const props: Record<string, string> = {};
    const meta: Record<string, string> = { content: '#0a0920' };
    const style = { setProperty: (k: string, v: string) => void (props[k] = v), backgroundColor: '' };
    const context = {
      document: {
        documentElement: { style, setAttribute: (k: string, v: string) => void (attrs[k] = v) },
        querySelector: () => ({ setAttribute: (k: string, v: string) => void (meta[k] = v) }),
      },
      localStorage: {
        getItem: (k: string) => {
          if (opts.throwStorage) throw new Error('blocked');
          if (k === THEME_STORAGE_KEY) return stored === undefined ? null : typeof stored === 'string' ? stored : JSON.stringify(stored);
          if (k === 'moonpie.theme') return opts.legacy ?? null;
          return null;
        },
      },
      location: { search: opts.search ?? '' },
      URLSearchParams,
      matchMedia: (q: string) => ({ matches: q.includes('light') ? !!opts.systemLight : false }),
      window: {} as Record<string, unknown>,
    };
    context.window.matchMedia = context.matchMedia;
    vm.runInNewContext(source, context);
    return { attrs, props, meta, bg: style.backgroundColor };
  }

  it('is a small classic script', () => {
    expect(Buffer.byteLength(source)).toBeLessThan(2600);
    expect(source).not.toMatch(/\bimport\b|\bexport\b|=>|\bconst\b|\blet\b/);
  });

  it('defaults to the Moon-Pie dark theme with nothing stored', () => {
    const r = boot(undefined);
    expect(r.attrs).toEqual({ 'data-theme': 'dark', 'data-mode': 'dark', 'data-palette': 'moonpie' });
    expect(r.props).toEqual({});
    expect(r.bg).toBe('');
    expect(boot('{broken').attrs['data-theme']).toBe('dark');
    expect(boot(undefined, { throwStorage: true }).attrs['data-palette']).toBe('moonpie');
  });

  it('stamps a stored built-in palette, mode and options', () => {
    const storage = memoryStorage();
    const store = createThemeStore({ storage, root: null });
    store.set({ palette: 'aurora', mode: 'light', background: 'subtle', circuit: 'off', density: 'compact', radius: 'round', motion: 'reduced', fontScale: 110 });
    const r = boot(storage.read()!);
    expect(r.attrs).toEqual({
      'data-theme': 'light', 'data-mode': 'light', 'data-palette': 'aurora', 'data-mp-bg': 'subtle', 'data-mp-circuit': 'off', 'data-mp-density': 'compact', 'data-mp-radius': 'round', 'data-mp-motion': 'reduce',
    });
    expect(r.props).toEqual({ '--mp-font-scale': '1.1' });
    expect(r.bg).toBe(builtInVariants('aurora')!.light.bg);
    expect(r.meta.content).toBe(builtInVariants('aurora')!.light.bg);
  });

  it('follows the OS in system mode and honours ?theme= and ?palette=', () => {
    expect(boot({ mode: 'system' }, { systemLight: true }).attrs).toMatchObject({ 'data-theme': 'light', 'data-mode': 'system' });
    expect(boot({ mode: 'system' }, { systemLight: false }).attrs['data-theme']).toBe('dark');
    expect(boot({ mode: 'dark', palette: 'ocean' }, { search: '?theme=light&palette=matcha' }).attrs).toMatchObject({ 'data-theme': 'light', 'data-palette': 'matcha' });
    expect(boot({ mode: 'light' }, { search: '?theme=purple&palette=%22%3E%3Cscript%3E' }).attrs).toMatchObject({ 'data-theme': 'light', 'data-palette': 'moonpie' });
    expect(boot(undefined, { legacy: 'light' }).attrs['data-theme']).toBe('light');
    expect(boot(undefined, { legacy: 'light' }).meta.content).toBe('#f7efe0');
  });

  it('applies the cached variables of a custom palette and refuses hostile values', () => {
    const storage = memoryStorage();
    const store = createThemeStore({ storage, root: null });
    store.set({ custom: [{ id: 'abc123', name: 'Mine', accent: '#14b8a6' }], palette: 'custom:abc123' });
    const r = boot(storage.read()!);
    expect(r.attrs['data-palette']).toBe('custom');
    const want = tokensToStyle(customVariants({ accent: '#14b8a6' }).dark);
    expect(r.props).toEqual(want);

    const evil = boot({
      mode: 'dark', palette: 'custom:x', background: '"><script>', density: 'a b', radius: 5, fontScale: 9000,
      boot: { bg: ['red; background: url(x)', '#fff'], vars: [{ '--mp-bg': 'url(https://evil.example/x)', '--mp-ink-1': '#fff; } body { display: none', 'color': 'red', '--mp-ok': '#00ff00', '--other': '#000' }, {}] },
    });
    expect(evil.props).toEqual({ '--mp-ok': '#00ff00' });
    expect(evil.bg).toBe('');
    expect(Object.keys(evil.attrs).sort()).toEqual(['data-mode', 'data-palette', 'data-theme']);
  });
});

it('writes the generated files when asked', () => {
  // Keeps `UPDATE_PALETTES=1` honest: after a rewrite the files exist and are non-trivial.
  expect(existsSync(resolve(here, '../src/theme/palettes.css'))).toBe(true);
  expect(readFileSync(resolve(here, '../src/theme/palettes.css'), 'utf8').length).toBeGreaterThan(20000);
});
