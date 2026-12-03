import { useLayoutEffect, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import { AlertTriangle, Check } from 'lucide-react';
import { Callout, Tooltip, copyText, useToast, type Theme } from '@moonpie/ui';
import { SpecGrid, Specimen, Sub, contrastRatio, over, parseColor, toHex, type Rgba } from './kit';

interface Group {
  title: string;
  note?: string;
  /** Show a WCAG ratio against --mp-surface-1 and flag anything under `min`. */
  contrast?: number;
  /** Surface the ratio is measured on. */
  on?: string;
  tokens: readonly string[];
  wide?: boolean;
}

const GROUPS: readonly Group[] = [
  { title: 'Surfaces', note: 'Page, cards, raised, popovers', tokens: ['--mp-bg', '--mp-surface-1', '--mp-surface-2', '--mp-surface-3', '--mp-surface-glass', '--mp-surface-inset', '--mp-overlay'] },
  { title: 'Sky and lines', note: 'Backdrop depths; hairlines, borders, strong borders', tokens: ['--mp-sky-0', '--mp-sky-1', '--mp-sky-2', '--mp-sky-3', '--mp-line-1', '--mp-line-2', '--mp-line-3'] },
  { title: 'Ink', note: 'Text. Ink 1 to 3 must reach 4.5:1; ink 4 is for decoration and disabled text only', contrast: 4.5, tokens: ['--mp-ink-1', '--mp-ink-2', '--mp-ink-3', '--mp-ink-4', '--mp-ink-on-accent'] },
  { title: 'Status', note: 'Reserved for state, always paired with an icon or a word. Checked at 4.5:1 because they also colour text', contrast: 4.5, tokens: ['--mp-ok', '--mp-warn', '--mp-danger', '--mp-info', '--mp-idle'] },
  { title: 'Status washes', note: 'Backgrounds behind status text', tokens: ['--mp-ok-soft', '--mp-warn-soft', '--mp-danger-soft', '--mp-info-soft', '--mp-idle-soft'] },
  { title: 'Brand', note: 'Violet night, graham gold, marshmallow, chocolate, aurora', tokens: ['--mp-violet', '--mp-violet-strong', '--mp-violet-soft', '--mp-gold', '--mp-gold-strong', '--mp-gold-soft', '--mp-cream', '--mp-cream-2', '--mp-choc', '--mp-choc-deep', '--mp-choc-dark', '--mp-aurora-1', '--mp-aurora-2', '--mp-aurora-3', '--mp-rose', '--mp-accent', '--mp-accent-strong', '--mp-focus'], wide: true },
];

const SERIES = ['--mp-series-1', '--mp-series-2', '--mp-series-3', '--mp-series-4', '--mp-series-5', '--mp-series-6', '--mp-series-7', '--mp-series-8', '--mp-series-other'] as const;
const SERIES_NAMES = ['violet', 'red', 'blue', 'orange', 'aqua', 'gold', 'magenta', 'green', 'other'] as const;
const HEAT = ['--mp-heat-0', '--mp-heat-1', '--mp-heat-2', '--mp-heat-3', '--mp-heat-4'] as const;
const CHART_MISC = ['--mp-chart-surface', '--mp-chart-grid', '--mp-chart-axis', '--mp-chart-cross'] as const;
const GRADIENTS = ['--mp-grad-brand', '--mp-grad-aurora', '--mp-grad-card', '--mp-grad-sky'] as const;

const ALL = [...GROUPS.flatMap((g) => g.tokens), ...SERIES, ...HEAT, ...CHART_MISC];

type Resolved = Record<string, Rgba | null>;

/** Resolve tokens to concrete colours through the browser, so `var()` chains and both themes are handled for us. */
function useResolved(theme: Theme): Resolved {
  const [map, setMap] = useState<Resolved>({});
  useLayoutEffect(() => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;width:0;height:0;visibility:hidden;pointer-events:none';
    document.body.appendChild(probe);
    const next: Resolved = {};
    for (const name of ALL) {
      probe.style.color = '';
      probe.style.color = `var(${name})`;
      next[name] = parseColor(getComputedStyle(probe).color);
    }
    probe.remove();
    setMap(next);
  }, [theme]);
  return map;
}

function describe(c: Rgba | null | undefined): string {
  if (!c) return '…';
  return c.a < 1 ? `${toHex(c)} · ${Math.round(c.a * 100)}%` : toHex(c);
}

function Ratio({ ratio, min }: { ratio: number; min: number }) {
  const pass = ratio >= min;
  return (
    <Tooltip content={pass ? `Passes ${min}:1 on the card surface` : `Below ${min}:1 on the card surface. Not for body text`}>
      <span className={clsx('gal-ratio', !pass && 'gal-ratio--fail')} tabIndex={0}>
        {pass ? <Check size={11} strokeWidth={3} aria-hidden /> : <AlertTriangle size={11} aria-hidden />}
        <span className="mp-num">{ratio.toFixed(2)}</span>
        <span className="mp-sr-only">{pass ? 'contrast passes' : 'contrast too low'}</span>
      </span>
    </Tooltip>
  );
}

function Swatch({ name, color, surface, min, index, caption }: { name: string; color: Rgba | null | undefined; surface: Rgba | null | undefined; min?: number; index?: number; caption?: string }) {
  const toast = useToast();
  const ratio = color && surface && min ? contrastRatio(color, surface) : null;
  const copy = () => {
    void copyText(`var(${name})`).then((ok) => {
      if (ok) toast.ok('Copied', <code>{`var(${name})`}</code>);
      else toast.error('Could not copy', 'Clipboard access was blocked.');
    });
  };
  return (
    <button type="button" className="gal-swatch" onClick={copy} title={`Copy var(${name})`}>
      <span className="gal-swatch__chip">
        <span className="gal-swatch__fill" style={{ background: `var(${name})` }} />
        {index != null && <span className="gal-swatch__index mp-num">{index}</span>}
      </span>
      <span className="gal-swatch__meta">
        <span className="gal-swatch__name">{name.replace('--mp-', '')}</span>
        <span className="gal-swatch__hex mp-num">{caption ? `${caption} · ` : ''}{describe(color)}</span>
      </span>
      {ratio != null && min != null && <Ratio ratio={ratio} min={min} />}
    </button>
  );
}

export function ColourSection({ theme }: { theme: Theme }) {
  const c = useResolved(theme);
  const surface = c['--mp-surface-1'];
  const chartSurface = c['--mp-chart-surface'];
  const failing = useMemo(() => {
    if (!surface) return [] as string[];
    return GROUPS.filter((g) => g.contrast).flatMap((g) => g.tokens.filter((t) => {
      const col = c[t];
      return col && t !== '--mp-ink-on-accent' && contrastRatio(col, surface) < (g.contrast ?? 0);
    }));
  }, [c, surface]);

  return (
    <>
      <Callout tone={failing.length ? 'warn' : 'ok'} title={`Resolved from the live ${theme} theme`}>
        Values are read with <code>getComputedStyle</code>, so what you see is what components get. Ratios are WCAG 2 contrast on <code>--mp-surface-1</code>;
        {failing.length
          ? <> below 4.5:1 here: {failing.map((f, i) => <span key={f}>{i > 0 && ', '}<code>{f.replace('--mp-', '')}</code></span>)}. Those are decoration-only tokens.</>
          : ' every text and status token clears 4.5:1.'}
        {' '}Select a swatch to copy its <code>var()</code>.
      </Callout>

      <SpecGrid min={300}>
        {GROUPS.map((g) => (
          <Specimen key={g.title} name={g.title} note={g.note} layout="flush" span={g.wide ? 'full' : g.title === 'Surfaces' ? 2 : 1}>
            <div className={clsx('gal-swatches', g.wide && 'gal-swatches--wide')}>
              {g.tokens.map((t) => {
                // Ink on accent sits on the accent colour, not on a card.
                const on = t === '--mp-ink-on-accent' ? c['--mp-accent'] : surface;
                return <Swatch key={t} name={t} color={c[t]} surface={on && surface ? (on.a < 1 ? over(on, surface) : on) : surface} min={g.contrast} />;
              })}
            </div>
          </Specimen>
        ))}
      </SpecGrid>

      <Sub title="Chart palette" note="Eight categorical slots in a fixed order, validated for colour-vision deficiency. Never reorder, never cycle; a ninth series folds into Other" />
      <SpecGrid min={300}>
        <Specimen name="--mp-series-1 … 8" note="ratio on --mp-chart-surface, 3:1 target for marks" span="full" layout="flush">
          <div className="gal-series" style={{ background: 'var(--mp-chart-surface)' } as CSSProperties}>
            {SERIES.map((t, i) => (
              <Swatch key={t} name={t} color={c[t]} surface={chartSurface} min={3} index={i < 8 ? i + 1 : undefined} caption={SERIES_NAMES[i]} />
            ))}
          </div>
        </Specimen>
        <Specimen name="--mp-heat-0 … 4" note="one-hue sequential ramp, gold at the top" span={2} layout="stack">
          <div className="gal-heat" role="img" aria-label="Heat ramp from low to high">
            {HEAT.map((t) => <span key={t} style={{ background: `var(${t})` }} />)}
          </div>
          <div className="gal-heat-labels">
            {HEAT.map((t) => <span key={t}><code>{t.replace('--mp-', '')}</code><span className="mp-num">{describe(c[t])}</span></span>)}
          </div>
          <div className="gal-heat gal-heat--smooth" aria-hidden style={{ background: `linear-gradient(90deg in oklab, ${HEAT.map((t) => `var(${t})`).join(', ')})` }} />
        </Specimen>
        <Specimen name="Chart chrome" note="surface, grid, axis, crosshair" layout="flush">
          <div className="gal-swatches">
            {CHART_MISC.map((t) => <Swatch key={t} name={t} color={c[t]} surface={chartSurface} min={t === '--mp-chart-axis' ? 4.5 : undefined} />)}
          </div>
        </Specimen>
      </SpecGrid>

      <Sub title="Gradients" />
      <div className="gal-grads">
        {GRADIENTS.map((g) => (
          <figure key={g} className="gal-grad">
            <div className="gal-grad__fill" style={{ background: `var(${g})` }} />
            <figcaption><code>{g}</code></figcaption>
          </figure>
        ))}
        <figure className="gal-grad">
          <div className="gal-grad__fill gal-grad__fill--text"><span className="mp-grad-text mp-display">Moonlit</span></div>
          <figcaption><code>.mp-grad-text</code></figcaption>
        </figure>
      </div>
    </>
  );
}
