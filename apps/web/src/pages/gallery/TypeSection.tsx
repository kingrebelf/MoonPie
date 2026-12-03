import { useLayoutEffect, useState, type CSSProperties } from 'react';
import { SpecGrid, Specimen, Sub } from './kit';

const SIZES = ['6xl', '5xl', '4xl', '3xl', '2xl', 'xl', 'lg', 'md', 'sm', 'xs', '2xs'] as const;
const USE: Record<(typeof SIZES)[number], string> = {
  '6xl': 'Hero numerals',
  '5xl': 'Landing headline',
  '4xl': 'h1',
  '3xl': 'Stat values',
  '2xl': 'h2, section titles',
  xl: 'h3, dialog titles',
  lg: 'Lead paragraph',
  md: 'Interface default',
  sm: 'Secondary text, tables',
  xs: 'Captions, badges',
  '2xs': 'Eyebrows, axis labels',
};
const SAMPLE = 'A warm slice of the night sky';
const UI_WEIGHTS = [400, 500, 600, 650, 700, 800] as const;
const DISPLAY_WEIGHTS = [400, 480, 560, 620, 700] as const;
const MONO_WEIGHTS = [400, 500, 600, 700] as const;

function useTextSizes(): Record<string, number> {
  const [px, setPx] = useState<Record<string, number>>({});
  useLayoutEffect(() => {
    const cs = getComputedStyle(document.documentElement);
    const base = parseFloat(cs.fontSize) || 16;
    const out: Record<string, number> = {};
    for (const s of SIZES) {
      const raw = cs.getPropertyValue(`--mp-text-${s}`).trim();
      out[s] = raw.endsWith('rem') ? parseFloat(raw) * base : parseFloat(raw);
    }
    setPx(out);
  }, []);
  return px;
}

export function TypeSection() {
  const px = useTextSizes();
  return (
    <>
      <SpecGrid min={300}>
        <Specimen name="--mp-font-display" note="Fraunces Variable, SOFT 100" layout="stack">
          <div className="gal-face mp-display">
            <span className="gal-face__ag">Ag</span>
            <span className="gal-face__alpha">ABCDEFGHIJKLM<br />nopqrstuvwxyz<br />0123456789 &amp;?!</span>
          </div>
          <div className="gal-weights mp-display">
            {DISPLAY_WEIGHTS.map((w) => <span key={w} style={{ fontWeight: w }}>Moon-Pie <i className="mp-num">{w}</i></span>)}
          </div>
          <p className="gal-usage">Headings h1 to h3, wordmark, empty-state titles, hero numbers. Never body copy.</p>
        </Specimen>
        <Specimen name="--mp-font-ui" note="Figtree Variable" layout="stack">
          <div className="gal-face" style={{ fontFamily: 'var(--mp-font-ui)' }}>
            <span className="gal-face__ag" style={{ fontWeight: 650 }}>Ag</span>
            <span className="gal-face__alpha">ABCDEFGHIJKLM<br />nopqrstuvwxyz<br />0123456789 &amp;?!</span>
          </div>
          <div className="gal-weights">
            {UI_WEIGHTS.map((w) => <span key={w} style={{ fontWeight: w }}>Moon-Pie <i className="mp-num">{w}</i></span>)}
          </div>
          <p className="gal-usage">Everything you read and press: labels, body, buttons, tables.</p>
        </Specimen>
        <Specimen name="--mp-font-mono" note="JetBrains Mono Variable" layout="stack">
          <div className="gal-face" style={{ fontFamily: 'var(--mp-font-mono)' }}>
            <span className="gal-face__ag" style={{ fontWeight: 600 }}>Ag</span>
            <span className="gal-face__alpha">ABCDEFGHIJKLM<br />nopqrstuvwxyz<br />0123456789 {'{}[]=>'}</span>
          </div>
          <div className="gal-weights" style={{ fontFamily: 'var(--mp-font-mono)' }}>
            {MONO_WEIGHTS.map((w) => <span key={w} style={{ fontWeight: w }}>mp_live_ <i className="mp-num">{w}</i></span>)}
          </div>
          <p className="gal-usage">Model ids, keys, paths, code, anything copied into a terminal.</p>
        </Specimen>
      </SpecGrid>

      <Sub title="Scale" note="Eleven steps; 14 px is the interface default" />
      <SpecGrid min={300}>
        <Specimen name="--mp-text-*" note="display face from 2xl up, interface face below" span="full" layout="flush">
          <div className="gal-scale">
            {SIZES.map((s, i) => (
              <div key={s} className="gal-scale__row">
                <div className="gal-scale__meta">
                  <code>{`text-${s}`}</code>
                  <span className="mp-num">{px[s] != null ? `${px[s]} px` : ''}</span>
                  <span className="gal-scale__use">{USE[s]}</span>
                </div>
                <div className={i < 5 ? 'gal-scale__sample mp-display' : 'gal-scale__sample'} style={{ fontSize: `var(--mp-text-${s})`, fontWeight: i < 5 ? 560 : 500 } as CSSProperties}>
                  {SAMPLE}
                </div>
              </div>
            ))}
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Numerals and paragraphs" />
      <SpecGrid min={300}>
        <Specimen name=".mp-num" note="tabular figures keep columns still" layout="stack">
          <div className="gal-numerals">
            <div>
              <span className="mp-eyebrow">Proportional</span>
              <span>1,111.11</span><span>8,888.88</span><span>4,207.10</span>
            </div>
            <div className="mp-num">
              <span className="mp-eyebrow">Tabular</span>
              <span>1,111.11</span><span>8,888.88</span><span>4,207.10</span>
            </div>
          </div>
          <p className="gal-usage">Use <code>.mp-num</code> on every number that updates or sits in a column: meters, tables, timers, token counts.</p>
        </Specimen>
        <Specimen name="Body copy" note="text-md, 1.5 line height, ink 1 and ink 2" layout="stack">
          <p>
            Moon-Pie keeps your models warm on four cards and hands each request to whichever has room. When a queue grows, a neighbour
            lends its GPU and gives it back afterwards.
          </p>
          <p className="mp-dim">
            Secondary copy uses ink 2. It explains, qualifies and never shouts: “Swaps take about forty seconds for a language model.”
          </p>
          <p className="mp-muted" style={{ fontSize: 'var(--mp-text-sm)' }}>Ink 3 at text-sm is for captions, hints and timestamps such as “Updated 2 minutes ago”.</p>
        </Specimen>
        <Specimen name="Headings and helpers" layout="stack">
          <span className="mp-eyebrow">.mp-eyebrow · Pool status</span>
          <h1 style={{ fontSize: 'var(--mp-text-3xl)' }}>Four cards, all warm</h1>
          <h2>Queues by model</h2>
          <h3>Loaded right now</h3>
          <h4>Card heading (h4, interface face)</h4>
          <span className="mp-display mp-grad-text" style={{ fontSize: 'var(--mp-text-3xl)', fontWeight: 600 }}>.mp-grad-text</span>
          <span className="mp-truncate" style={{ maxWidth: 220 }}>.mp-truncate shortens a long model name like qwen3.8-27b-instruct-uncensored</span>
        </Specimen>
      </SpecGrid>
    </>
  );
}
