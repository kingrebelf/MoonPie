import { useId, type CSSProperties } from 'react';
import clsx from 'clsx';
import {
  GLITCH_CYAN, GLITCH_RED, MARK_EDGE, MARK_GLITCH_BARS, MARK_OUTLINE, MARK_PADS, MARK_TONES, MARK_TRACES, MARK_TUBE, MARK_TUBE_2, TILE_EDGE,
  type MarkTone,
} from './mark';

export type { MarkTone } from './mark';

export interface LogoProps {
  size?: number;
  /** `tile` draws the dark rounded square (app icon); `bare` draws only the neon pie. */
  variant?: 'tile' | 'bare';
  /** `idle`: the neon hums softly. `loading`: a spark runs along the tube. `still`: no motion. */
  state?: 'idle' | 'loading' | 'still';
  /**
   * Colour of the neon. Left unset, the mark follows the active palette (the --mp-logo-* variables in brand.css:
   * amber for Moon-Pie and the warm palettes, cyan for the blue ones, magenta for the pink ones, green for the green
   * ones, the red/cyan glitch for Neon Circuit, the accent for custom themes).
   */
  tone?: MarkTone;
  className?: string;
  title?: string;
  style?: CSSProperties;
}

const A = MARK_TONES.amber;
/** Paint of one role, through the palette's variable with the amber brand colour as fallback. */
const paint = {
  neon: `var(--mp-logo-neon, ${A.neon})`,
  glow: `var(--mp-logo-neon-glow, ${A.glow})`,
  core: `var(--mp-logo-neon-core, ${A.core})`,
  tile: `var(--mp-logo-tile, ${A.tile})`,
};

function toneStyle(tone: MarkTone | undefined): Record<string, string | number> {
  if (!tone) return {};
  const t = MARK_TONES[tone];
  return {
    '--mp-logo-neon': t.neon, '--mp-logo-neon-glow': t.glow, '--mp-logo-neon-core': t.core, '--mp-logo-tile': t.tile, '--mp-logo-ink': t.ink,
    '--mp-logo-glitch': tone === 'glitch' ? 1 : 0,
  };
}

/**
 * The Moon-Pie mark: a bitten moon-pie drawn as a neon tube, after the owner's "neon circuit" artwork. Geometry is in
 * mark.ts, shared with the static SVG masters (brand/moonpie-mark.svg and the favicon/app icons rendered from it).
 *
 * Under 40 px the mark drops the blur, the second tube and the inner edge and draws heavier lines, so it stays a clear
 * bitten ring; the circuit traces on the tile appear from 56 px. Motion is CSS (opacity, and the dash offset of one
 * small spark while loading) and is removed under prefers-reduced-motion.
 */
export function Logo({ size = 32, variant = 'tile', state = 'idle', tone, className, title = 'Moon-Pie', style }: LogoProps) {
  const uid = useId().replace(/:/g, '');
  const id = (n: string) => `${n}-${uid}`;
  const url = (n: string) => `url(#${id(n)})`;
  const small = size < 40;
  const tile = variant === 'tile';
  // Line widths in mark units (128 across the tile). Small sizes use heavier lines and no blur.
  const w = small ? { glow: 11, line: 6.4, core: 2.6, tube: 5, tubeCore: 2 } : { glow: 6, line: 2.6, core: 1, tube: 2.8, tubeCore: 1.1 };
  const tubes = small ? [MARK_TUBE] : [MARK_TUBE, MARK_TUBE_2];
  const lines = (stroke: string, a: number, b: number, extra?: string) => (
    <>
      <path d={MARK_OUTLINE} stroke={stroke} strokeWidth={a} className={extra} />
      {tubes.map((d) => <path key={d.slice(0, 12)} d={d} stroke={stroke} strokeWidth={b} className={extra} />)}
    </>
  );
  // The bare mark crops to the pie and its glow; the tile keeps the whole square. Small tiles zoom in on the pie
  // a little, like the favicon, so a 22 px title-bar icon is not mostly margin.
  const viewBox = tile ? '0 0 128 128' : '22 22 84 84';
  const zoom = tile && small ? 'translate(64 64) scale(1.3) translate(-64 -64)' : undefined;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={viewBox}
      width={size}
      height={size}
      // Without a title the mark is decoration (a name next to it says what it is): hidden from assistive tech.
      {...(title ? { role: 'img', 'aria-label': title } : { 'aria-hidden': true, focusable: 'false' })}
      className={clsx('mp-logo', `mp-logo--${state}`, `mp-logo--${variant}`, small && 'mp-logo--small', tone && `mp-logo--tone-${tone}`, className)}
      style={{ ...toneStyle(tone), ...style } as CSSProperties}
    >
      <defs>
        {tile && (
          <radialGradient id={id('night')} cx="50%" cy="48%" r="72%">
            <stop offset="0" style={{ stopColor: paint.tile }} /><stop offset="1" stopColor={TILE_EDGE} />
          </radialGradient>
        )}
        {!small && (
          <filter id={id('blur')} x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="3.2" /></filter>
        )}
        {tile && size >= 56 && <clipPath id={id('tile')}><rect width="128" height="128" rx="29" /></clipPath>}
      </defs>
      {tile && <rect width="128" height="128" rx="29" fill={url('night')} />}
      {tile && size >= 56 && (
        <g clipPath={url('tile')} fill="none" stroke={paint.neon} strokeOpacity=".22" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" className="mp-logo__board">
          <path d={MARK_TRACES} />
          {MARK_PADS.map(([x, y]) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.7" />)}
        </g>
      )}
      <g fill="none" strokeLinecap="round" strokeLinejoin="round" transform={zoom}>
        <g className="mp-logo__glow" {...(small ? { opacity: 0.35 } : { filter: url('blur'), opacity: 0.75 })}>{lines(paint.glow, w.glow, w.glow)}</g>
        {!small && <path className="mp-logo__edge" d={MARK_EDGE} stroke={paint.neon} strokeOpacity=".42" strokeWidth="1.1" />}
        <g className="mp-logo__tube">{lines(paint.neon, w.line, w.tube)}</g>
        <g className="mp-logo__glitch" style={{ opacity: 'calc(var(--mp-logo-glitch, 0) * 0.8)' }}>
          <g className="mp-logo__glitch-r" transform="translate(-1.4 0)">{lines(GLITCH_RED, w.line * 0.7, w.tube * 0.6)}</g>
          <g className="mp-logo__glitch-c" transform="translate(1.4 .4)">{lines(GLITCH_CYAN, w.line * 0.7, w.tube * 0.6)}</g>
          {!small && (
            <g strokeWidth="1.1" opacity=".85">
              {MARK_GLITCH_BARS.map(([x, y, len], i) => <path key={i} d={`M${x} ${y}h${len}`} stroke={i % 2 ? GLITCH_CYAN : GLITCH_RED} />)}
            </g>
          )}
        </g>
        <g className="mp-logo__core">{lines(paint.core, w.core, w.tubeCore)}</g>
        {state === 'loading' && (
          // pathLength makes the spark the same share of the tube at every size.
          <path className="mp-logo__spark" d={MARK_TUBE} pathLength={100} stroke={paint.core} strokeWidth={w.tube + 0.6} strokeDasharray="12 88" />
        )}
      </g>
    </svg>
  );
}

export interface WordmarkProps {
  size?: number;
  className?: string;
  /** Show the mark to the left of the name. */
  withMark?: boolean;
  state?: LogoProps['state'];
  tagline?: string;
}
/** "Moon-Pie" set in the display face; the hyphen is a little marshmallow band. */
export function Wordmark({ size = 22, className, withMark = true, state = 'idle', tagline }: WordmarkProps) {
  return (
    <span className={clsx('mp-wordmark', className)} style={{ fontSize: size }}>
      {withMark && <Logo size={Math.round(size * 1.55)} state={state} title="" />}
      <span className="mp-wordmark__text">
        <span className="mp-wordmark__name">
          <span className="mp-sr-only">Moon-Pie</span>
          <span aria-hidden>Moon</span>
          <span className="mp-wordmark__dash" aria-hidden />
          <span aria-hidden>Pie</span>
        </span>
        {tagline && <span className="mp-wordmark__tag">{tagline}</span>}
      </span>
    </span>
  );
}

/**
 * The owner's painted neon artwork (the mark on its circuit board, brand/art/*.webp, 384 px, 9 to 18 KB each) for
 * large brand spots such as the About page. The picture is a CSS background chosen by the palette in brand.css, so a
 * page downloads only the one it shows, and only when a LogoArt is on screen. High Contrast and custom themes, which
 * have no painting of their own, show the vector Logo instead.
 */
export function LogoArt({ size = 96, title = 'Moon-Pie', className }: { size?: number; title?: string; className?: string }) {
  return (
    <span
      className={clsx('mp-logo-art', className)}
      style={{ width: size, height: size }}
      {...(title ? { role: 'img', 'aria-label': title } : { 'aria-hidden': true })}
    >
      <Logo size={size} state="still" title="" className="mp-logo-art__vector" />
    </span>
  );
}

/** Centered full-area loader: the logo in its loading state with a caption. */
export function LogoLoader({ label = 'Warming the oven…', size = 72 }: { label?: string; size?: number }) {
  return (
    <div className="mp-logoloader" role="status">
      <Logo size={size} state="loading" variant="bare" title="" />
      <span>{label}</span>
    </div>
  );
}
