import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** Number of validated categorical slots. A 9th series folds into "Other". */
export const SERIES_COUNT = 8;

/** CSS colour for categorical slot i (0-based). Fixed order, never cycled. */
export function seriesColor(i: number): string {
  return i >= 0 && i < SERIES_COUNT ? `var(--mp-series-${i + 1})` : 'var(--mp-series-other)';
}

/**
 * Stable colour-by-entity mapper: the same id always gets the same slot for the lifetime of the mapper, in order of
 * first appearance (or the order of `known`). Colour follows the entity, never its rank.
 */
export function createColorMap(known: readonly string[] = []): (id: string) => string {
  const slots = new Map<string, number>();
  known.forEach((id) => {
    if (!slots.has(id)) slots.set(id, slots.size);
  });
  return (id: string) => {
    let s = slots.get(id);
    if (s === undefined) {
      s = slots.size;
      slots.set(id, s);
    }
    return seriesColor(s);
  };
}

export interface ChartTokens {
  series: string[];
  other: string;
  surface: string;
  grid: string;
  axis: string;
  cross: string;
  ink1: string;
  ink2: string;
  ink3: string;
  ok: string;
  warn: string;
  danger: string;
  info: string;
  heat: string[];
  fontUi: string;
  fontMono: string;
}

const FALLBACK: ChartTokens = {
  series: ['#9085e9', '#e66767', '#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#0ca30c'],
  other: '#6c6791',
  surface: '#15132f',
  grid: 'rgba(190,180,255,0.08)',
  axis: '#948eb8',
  cross: 'rgba(251,243,228,0.5)',
  ink1: '#fbf3e4',
  ink2: '#c9c2e0',
  ink3: '#948eb8',
  ok: '#4fd6a0',
  warn: '#f2bd6b',
  danger: '#ff7d8a',
  info: '#7cc4ff',
  heat: ['#1b1840', '#33297a', '#5a48c2', '#9085e9', '#f2bd6b'],
  fontUi: 'system-ui, sans-serif',
  fontMono: 'ui-monospace, monospace',
};

/** Resolve the chart tokens to concrete colours (for canvas). Safe without a DOM. */
export function readTokens(el?: Element | null): ChartTokens {
  if (typeof window === 'undefined' || typeof getComputedStyle === 'undefined') return FALLBACK;
  const cs = getComputedStyle(el ?? document.documentElement);
  const v = (name: string, fb: string) => cs.getPropertyValue(name).trim() || fb;
  return {
    series: FALLBACK.series.map((fb, i) => v(`--mp-series-${i + 1}`, fb)),
    other: v('--mp-series-other', FALLBACK.other),
    surface: v('--mp-chart-surface', FALLBACK.surface),
    grid: v('--mp-chart-grid', FALLBACK.grid),
    axis: v('--mp-chart-axis', FALLBACK.axis),
    cross: v('--mp-chart-cross', FALLBACK.cross),
    ink1: v('--mp-ink-1', FALLBACK.ink1),
    ink2: v('--mp-ink-2', FALLBACK.ink2),
    ink3: v('--mp-ink-3', FALLBACK.ink3),
    ok: v('--mp-ok', FALLBACK.ok),
    warn: v('--mp-warn', FALLBACK.warn),
    danger: v('--mp-danger', FALLBACK.danger),
    info: v('--mp-info', FALLBACK.info),
    heat: FALLBACK.heat.map((fb, i) => v(`--mp-heat-${i}`, fb)),
    fontUi: v('--mp-font-ui', FALLBACK.fontUi),
    fontMono: v('--mp-font-mono', FALLBACK.fontMono),
  };
}

/** Resolve a CSS colour that may be `var(--token)` (with optional fallback) to a concrete value. */
export function resolveColor(color: string, el?: Element | null): string {
  const m = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(color.trim());
  if (!m) return color;
  if (typeof window === 'undefined') return m[2] ?? color;
  const val = getComputedStyle(el ?? document.documentElement).getPropertyValue(m[1] as string).trim();
  if (val) return val.startsWith('var(') ? resolveColor(val, el) : val;
  return m[2] ? resolveColor(m[2], el) : color;
}

/** Add alpha to a concrete colour (#rgb, #rrggbb, rgb(), rgba()). Other syntaxes are returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  const c = color.trim();
  if (c.startsWith('#')) {
    let hex = c.slice(1);
    if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((ch) => ch + ch).join('');
    if (hex.length >= 6) {
      const n = parseInt(hex.slice(0, 6), 16);
      return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
    }
  }
  const m = /^rgba?\(([^)]+)\)$/.exec(c);
  if (m) {
    const parts = (m[1] as string).split(/[,\s/]+/).filter(Boolean);
    if (parts.length >= 3) {
      const base = parts.length >= 4 ? parseFloat(parts[3] as string) : 1;
      return `rgba(${parts[0]},${parts[1]},${parts[2]},${(Number.isFinite(base) ? base : 1) * alpha})`;
    }
  }
  return c;
}

// One observer for the whole page: theme flips are rare, charts are many.
const listeners = new Set<() => void>();
let observer: MutationObserver | null = null;
let media: MediaQueryList | null = null;
const notify = () => listeners.forEach((l) => l());

/** Call `cb` when the theme (data-theme on <html>, or the OS scheme) changes. Returns unsubscribe. */
export function onThemeChange(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  listeners.add(cb);
  if (!observer && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(notify);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-palette', 'class', 'style'] });
    media = window.matchMedia?.('(prefers-color-scheme: dark)') ?? null;
    media?.addEventListener?.('change', notify);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = null;
      media?.removeEventListener?.('change', notify);
      media = null;
    }
  };
}

/** Resolved chart tokens, re-resolved when the theme changes. `version` bumps on every change. */
export function useChartTheme(ref?: RefObject<Element | null>): ChartTokens & { version: number } {
  const [state, setState] = useState(() => ({ ...FALLBACK, version: 0 }));
  const v = useRef(0);
  useIsoLayoutEffect(() => {
    const read = () => setState({ ...readTokens(ref?.current), version: ++v.current });
    read();
    return onThemeChange(read);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return state;
}

export const useIsoLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** True when the user asked for reduced motion. Live-updates if the setting changes. */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (!mq) return;
    const on = () => setReduced(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

/** Element content-box size via ResizeObserver. */
export function useSize<T extends Element>(ref: RefObject<T | null>): { width: number; height: number } {
  const [size, setSize] = useState({ width: 0, height: 0 });
  useIsoLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = (w: number, h: number) =>
      setSize((s) => (Math.abs(s.width - w) < 0.5 && Math.abs(s.height - h) < 0.5 ? s : { width: w, height: h }));
    const rect = el.getBoundingClientRect();
    apply(rect.width, rect.height);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const e = entries[0];
      if (e) apply(e.contentRect.width, e.contentRect.height);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return size;
}
