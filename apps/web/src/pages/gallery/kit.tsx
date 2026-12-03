import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import clsx from 'clsx';
import { Reveal, Skeleton } from '@moonpie/ui';

/* ---------------- Section list (order is the page order and the nav order) ---------------- */
export const SECTIONS = [
  { id: 'brand', label: 'Brand', blurb: 'The mark, the wordmark and the files that ship with the app.' },
  { id: 'colour', label: 'Colour', blurb: 'Every colour token, read live from the page so both themes stay honest.' },
  { id: 'type', label: 'Type', blurb: 'Fraunces for display, Figtree for interface text, JetBrains Mono for anything a machine wrote.' },
  { id: 'foundations', label: 'Foundations', blurb: 'Spacing, corners, depth and the motion vocabulary.' },
  { id: 'icons', label: 'Icons', blurb: 'The bespoke duotone family, kind badges and the lucide glyphs the app leans on.' },
  { id: 'illustrations', label: 'Illustrations', blurb: 'Animated scenes for heroes, empty states and the moments in between.' },
  { id: 'kit', label: 'Visual kit', blurb: 'Icon tiles, kind and state icons, section headers, stat tiles, accents and the empty-state scenes. Usage in docs/VISUAL-KIT.md.' },
  { id: 'components', label: 'Components', blurb: 'Every primitive in its variants and states. Poke them; they all work.' },
  { id: 'markdown', label: 'Markdown and code', blurb: 'The streaming renderer used by chat and agents, plus code and diff blocks.' },
  { id: 'charts', label: 'Charts', blurb: 'The telemetry kit, fed by a seeded generator that ticks once a second while this section is on screen.' },
  { id: 'media', label: 'Media', blurb: 'Players for generated sound, video and 3D, fed by the mock generators.' },
] as const;
export type SectionId = (typeof SECTIONS)[number]['id'];

/* ---------------- Section frame ---------------- */
export function GalSection({ id, children, aside }: { id: SectionId; children: ReactNode; aside?: ReactNode }) {
  const index = SECTIONS.findIndex((s) => s.id === id);
  const meta = SECTIONS[index];
  return (
    <section className="gal-section" id={`gal-${id}`} data-gal-section={id} aria-labelledby={`gal-h-${id}`}>
      <Reveal>
        <header className="gal-section__head">
          <span className="gal-section__no mp-num" aria-hidden>
            {String(index + 1).padStart(2, '0')}
          </span>
          <div className="mp-grow">
            <h2 className="gal-section__title" id={`gal-h-${id}`}>
              {meta?.label}
            </h2>
            <p className="gal-section__blurb">{meta?.blurb}</p>
          </div>
          {aside && <div className="gal-section__aside">{aside}</div>}
        </header>
      </Reveal>
      {children}
    </section>
  );
}

/** A sub-heading inside a section. */
export function Sub({ title, children, note }: { title: string; note?: ReactNode; children?: ReactNode }) {
  return (
    <div className="gal-sub">
      <h3 className="gal-sub__title">{title}</h3>
      {note && <span className="gal-sub__note">{note}</span>}
      {children && <div className="gal-sub__actions">{children}</div>}
    </div>
  );
}

/* ---------------- Specimen ---------------- */
export interface SpecimenProps {
  /** Component or token name, set in monospace. */
  name: string;
  note?: ReactNode;
  /** Controls in the header (replay, toggles). */
  actions?: ReactNode;
  /** Grid columns to span on wide screens: 1 (default), 2, 3 or the full row. */
  span?: 1 | 2 | 3 | 'full';
  /** `center` centres the content, `stack` lays it out as a column, `flush` removes the padding. */
  layout?: 'row' | 'center' | 'stack' | 'flush';
  /** `sky` paints the page gradient behind the specimen; `inset` uses the sunken surface. */
  stage?: 'card' | 'sky' | 'inset';
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}
export function Specimen({ name, note, actions, span = 1, layout = 'row', stage = 'card', className, style, children }: SpecimenProps) {
  return (
    <figure className={clsx('gal-spec', span !== 1 && `gal-spec--${span}`, `gal-spec--${stage}`, className)} style={style}>
      <figcaption className="gal-spec__head">
        <code className="gal-spec__name">{name}</code>
        {note && <span className="gal-spec__note">{note}</span>}
        {actions && <span className="gal-spec__actions">{actions}</span>}
      </figcaption>
      <div className={clsx('gal-spec__body', `gal-spec__body--${layout}`)}>{children}</div>
    </figure>
  );
}

/** Responsive specimen grid. `min` is the smallest column width in px. */
export function SpecGrid({ children, min = 320, className }: { children: ReactNode; min?: number; className?: string }) {
  return (
    <div className={clsx('gal-grid', className)} style={{ '--gal-min': `${min}px` } as CSSProperties}>
      {children}
    </div>
  );
}

/** A labelled cell inside a specimen: the thing on top, a small caption under it. */
export function Cell({ label, sub, children, className }: { label: ReactNode; sub?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={clsx('gal-cell', className)}>
      <div className="gal-cell__art">{children}</div>
      <div className="gal-cell__label">{label}</div>
      {sub && <div className="gal-cell__sub">{sub}</div>}
    </div>
  );
}

/** A captioned row of variants. */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="gal-row">
      <span className="gal-row__label">{label}</span>
      <div className="gal-row__items">{children}</div>
    </div>
  );
}

/* ---------------- Hooks ---------------- */
/** True while the element intersects the viewport (with a margin). Used to pause tickers off screen. */
export function useInView<T extends Element>(margin = '120px'): [RefObject<T | null>, boolean] {
  const ref = useRef<T | null>(null);
  const [inView, setInView] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      const e = entries[entries.length - 1];
      if (e) setInView(e.isIntersecting);
    }, { rootMargin: margin });
    io.observe(el);
    return () => io.disconnect();
  }, [margin]);
  return [ref, inView];
}

/** Placeholder shown while a lazy section module loads. */
export function SectionFallback({ rows = 2 }: { rows?: number }) {
  return (
    <div className="gal-grid" aria-busy="true" style={{ '--gal-min': '320px' } as CSSProperties}>
      {Array.from({ length: rows * 3 }, (_, i) => (
        <div key={i} className="gal-spec gal-spec--card">
          <div className="gal-spec__head">
            <Skeleton width={120} height={12} />
          </div>
          <div className="gal-spec__body gal-spec__body--stack">
            <Skeleton height={16} width="70%" />
            <Skeleton height={90} radius={12} />
          </div>
        </div>
      ))}
    </div>
  );
}

/* ---------------- Colour maths (WCAG 2.x) ---------------- */
export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** Parse a computed CSS colour (`rgb()`, `rgba()`, `color(srgb …)`, or `#hex`). */
export function parseColor(input: string): Rgba | null {
  const s = input.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(s)?.[1];
  if (hex) {
    const full = hex.length <= 4 ? hex.split('').map((c) => c + c).join('') : hex;
    const n = (i: number) => parseInt(full.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: full.length === 8 ? n(6) / 255 : 1 };
  }
  const srgb = /^color\(srgb\s+([\d.e-]+)\s+([\d.e-]+)\s+([\d.e-]+)(?:\s*\/\s*([\d.e-]+%?))?\)$/i.exec(s);
  if (srgb) {
    const a = srgb[4] == null ? 1 : srgb[4].endsWith('%') ? parseFloat(srgb[4]) / 100 : parseFloat(srgb[4]);
    return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a };
  }
  const m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (!m?.[1]) return null;
  const parts = m[1].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const alpha = parts[3];
  const a = alpha == null ? 1 : alpha.endsWith('%') ? parseFloat(alpha) / 100 : parseFloat(alpha);
  return { r: parseFloat(parts[0] ?? '0'), g: parseFloat(parts[1] ?? '0'), b: parseFloat(parts[2] ?? '0'), a: Number.isFinite(a) ? a : 1 };
}

export function toHex(c: Rgba): string {
  const h = (v: number) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0');
  return `#${h(c.r)}${h(c.g)}${h(c.b)}`.toUpperCase();
}

/** Composite a translucent colour over an opaque backdrop. */
export function over(fg: Rgba, bg: Rgba): Rgba {
  return { r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 };
}

export function luminance(c: Rgba): number {
  const f = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

/** WCAG contrast ratio of `fg` on the opaque `bg` (alpha in `fg` is composited first). */
export function contrastRatio(fg: Rgba, bg: Rgba): number {
  const a = luminance(fg.a < 1 ? over(fg, bg) : fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
