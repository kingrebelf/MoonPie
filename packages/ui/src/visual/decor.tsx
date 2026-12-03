/*
 * Decorative accents for card and page backgrounds: soft gradient blobs and small moon / pie / orbit / sparkle motifs.
 * All paint comes from theme tokens, so they work on every palette, dark and light. Always aria-hidden and
 * pointer-events: none; the host needs `position: relative` (add the `mp-decor-host` class, which also clips).
 * Any motion is a slow drift that stops under reduced motion.
 */
import { useId, type CSSProperties, type ReactElement } from 'react';
import clsx from 'clsx';
import { toneColor, toneStyle, type ToneValue } from './tones';
import './visual.css';

export type DecorVariant = 'blobs' | 'moon' | 'pie' | 'orbit' | 'sparkles';
export type DecorPlacement = 'top-right' | 'top-left' | 'bottom-right' | 'bottom-left' | 'center' | 'fill';

function sparkle(x: number, y: number, r: number): string {
  const k = +(r * 0.22).toFixed(2);
  return `M${x} ${y - r}C${x + k} ${y - k} ${x + k} ${y - k} ${x + r} ${y}C${x + k} ${y + k} ${x + k} ${y + k} ${x} ${y + r}C${x - k} ${y + k} ${x - k} ${y + k} ${x - r} ${y}C${x - k} ${y - k} ${x - k} ${y - k} ${x} ${y - r}Z`;
}

/** A crescent moon with a dashed orbit and two sparkles. 120x120. */
export function MoonAccent({ className, style }: { className?: string; style?: CSSProperties }): ReactElement {
  return (
    <svg viewBox="0 0 120 120" className={clsx('mp-accent-svg', className)} style={style} aria-hidden focusable="false" fill="none">
      <ellipse cx="60" cy="64" rx="52" ry="18" transform="rotate(-18 60 64)" stroke="var(--_tone, var(--mp-violet))" strokeOpacity="0.45" strokeWidth="1.4" strokeDasharray="3 5" />
      <path d="M66 26a34 34 0 1 0 28 52a28 28 0 1 1-28-52z" fill="var(--mp-gold)" opacity="0.9" />
      <path d="M58 34a26 26 0 0 0-18 18" stroke="var(--mp-cream)" strokeOpacity="0.55" strokeWidth="3" strokeLinecap="round" />
      <circle cx="52" cy="66" r="3" fill="var(--mp-gold-strong)" opacity="0.6" />
      <circle cx="64" cy="82" r="2.2" fill="var(--mp-gold-strong)" opacity="0.6" />
      <path d={sparkle(98, 26, 7)} fill="var(--_tone, var(--mp-violet))" className="mp-accent-twinkle" />
      <path d={sparkle(22, 94, 5)} fill="var(--mp-gold)" className="mp-accent-twinkle" style={{ animationDelay: '-1.6s' }} />
      <circle cx="104" cy="96" r="2" fill="var(--_tone, var(--mp-violet))" opacity="0.7" />
    </svg>
  );
}

/** The moon-pie: chocolate planet, marshmallow equator, a bite out of the top right, and a ring. 120x120. */
export function PieAccent({ className, style }: { className?: string; style?: CSSProperties }): ReactElement {
  const id = `mpd${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  return (
    <svg viewBox="0 0 120 120" className={clsx('mp-accent-svg', className)} style={style} aria-hidden focusable="false" fill="none">
      <defs>
        <radialGradient id={`${id}p`} cx="0.34" cy="0.28" r="0.85">
          <stop offset="0" stopColor="var(--mp-choc)" />
          <stop offset="1" stopColor="var(--mp-choc-deep)" />
        </radialGradient>
        <mask id={`${id}m`} maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="120">
          <rect width="120" height="120" fill="white" />
          <circle cx="84" cy="34" r="12" fill="black" />
          <circle cx="94" cy="48" r="8" fill="black" />
        </mask>
      </defs>
      <path d="M14 78c20 16 76 10 94-16" stroke="var(--_tone, var(--mp-violet))" strokeOpacity="0.5" strokeWidth="2" strokeLinecap="round" />
      <g mask={`url(#${id}m)`}>
        <circle cx="60" cy="60" r="32" fill={`url(#${id}p)`} />
        <rect x="27" y="55" width="66" height="11" rx="5.5" fill="var(--mp-cream)" />
        <path d="M36 40a28 28 0 0 1 16-11" stroke="var(--mp-cream)" strokeOpacity="0.4" strokeWidth="3" strokeLinecap="round" />
      </g>
      <path d="M106 62C92 92 34 96 14 78" stroke="var(--_tone, var(--mp-violet))" strokeOpacity="0.8" strokeWidth="2.4" strokeLinecap="round" />
      <path d={sparkle(100, 24, 6)} fill="var(--mp-gold)" className="mp-accent-twinkle" />
      <circle cx="20" cy="30" r="2.2" fill="var(--_tone, var(--mp-violet))" opacity="0.7" />
    </svg>
  );
}

/** Concentric dashed orbits with travelling dots. 160x160. */
export function OrbitAccent({ className, style }: { className?: string; style?: CSSProperties }): ReactElement {
  return (
    <svg viewBox="0 0 160 160" className={clsx('mp-accent-svg', className)} style={style} aria-hidden focusable="false" fill="none">
      <g stroke="var(--_tone, var(--mp-violet))" strokeWidth="1.3">
        <circle cx="80" cy="80" r="74" strokeOpacity="0.18" />
        <circle cx="80" cy="80" r="54" strokeOpacity="0.28" strokeDasharray="2 6" />
        <circle cx="80" cy="80" r="34" strokeOpacity="0.4" />
      </g>
      <circle cx="80" cy="80" r="12" fill="var(--_tone, var(--mp-violet))" opacity="0.28" />
      <g className="mp-accent-orbit">
        <circle cx="134" cy="80" r="4.5" fill="var(--mp-gold)" />
        <circle cx="26" cy="80" r="3" fill="var(--_tone, var(--mp-violet))" />
      </g>
      <circle cx="80" cy="6" r="3" fill="var(--mp-aurora-1)" opacity="0.8" />
      <circle cx="46" cy="52" r="2.4" fill="var(--mp-gold)" opacity="0.8" />
    </svg>
  );
}

/** A cluster of four-point sparkles. 120x80. */
export function SparkleAccent({ className, style }: { className?: string; style?: CSSProperties }): ReactElement {
  return (
    <svg viewBox="0 0 120 80" className={clsx('mp-accent-svg', className)} style={style} aria-hidden focusable="false">
      <path d={sparkle(30, 30, 14)} fill="var(--_tone, var(--mp-violet))" className="mp-accent-twinkle" />
      <path d={sparkle(76, 20, 8)} fill="var(--mp-gold)" className="mp-accent-twinkle" style={{ animationDelay: '-1.1s' }} />
      <path d={sparkle(92, 58, 10)} fill="var(--mp-aurora-3)" className="mp-accent-twinkle" style={{ animationDelay: '-2.2s' }} />
      <circle cx="54" cy="62" r="2.4" fill="var(--mp-gold)" opacity="0.7" />
      <circle cx="108" cy="12" r="2" fill="var(--_tone, var(--mp-violet))" opacity="0.7" />
    </svg>
  );
}

export interface GlowBlobsProps {
  /** Main blob colour. Default violet. */
  tone?: ToneValue;
  /** Second blob colour. Default gold. */
  tone2?: ToneValue;
  /** How strong the wash is, 0..1. Default 1. */
  intensity?: number;
  className?: string;
  style?: CSSProperties;
}

/** Two or three blurred gradient blobs that fill their host: behind a hero, a page head or a feature card. */
export function GlowBlobs({ tone = 'violet', tone2 = 'gold', intensity = 1, className, style }: GlowBlobsProps): ReactElement {
  const s = toneStyle(tone, { ...style, ['--_tone2' as string]: toneColor(tone2), ['--_k' as string]: String(Math.max(0, Math.min(1, intensity))) } as CSSProperties);
  return (
    <div className={clsx('mp-blobs', className)} style={s} aria-hidden>
      <span className="mp-blobs__a" />
      <span className="mp-blobs__b" />
      <span className="mp-blobs__c" />
    </div>
  );
}

export interface DecorProps {
  variant?: DecorVariant;
  tone?: ToneValue;
  placement?: DecorPlacement;
  /** Width of the motif in px (ignored for blobs). Default 120. */
  size?: number;
  /** Default 0.9 for motifs, 1 for blobs. Lower it behind dense content. */
  opacity?: number;
  className?: string;
}

const MOTIFS = { moon: MoonAccent, pie: PieAccent, orbit: OrbitAccent, sparkles: SparkleAccent } as const;

/** Drop one accent into a corner of a `mp-decor-host` (a card, a page head). Content stays on top. */
export function Decor({ variant = 'blobs', tone = 'violet', placement = 'top-right', size = 120, opacity, className }: DecorProps): ReactElement {
  if (variant === 'blobs') return <GlowBlobs tone={tone} className={clsx('mp-decor', className)} style={opacity != null ? { opacity } : undefined} />;
  const Motif = MOTIFS[variant];
  return (
    <div className={clsx('mp-decor', `mp-decor--${placement}`, className)} style={toneStyle(tone, { width: size, opacity: opacity ?? 0.9 })} aria-hidden>
      <Motif />
    </div>
  );
}
