/*
 * Shared building blocks for the Moon-Pie illustrations: the scene frame, gradients, and the recurring cast
 * (moon-pie planet, rocket, marshmallow cloud, bakery, stars). Light always comes from the top left.
 *
 * Paint is on SVG attributes (so the scenes also render outside a browser); illustrations.css only animates.
 */
import { useId, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import './illustrations.css';

export type IllustrationProps = {
  className?: string;
  /** CSS width of the scene. Default 100% of the container; height follows the aspect ratio. */
  width?: number | string;
  /** Looping ambient motion. Default true; always off under prefers-reduced-motion. */
  animated?: boolean;
  /** Accessible name. Without it the scene is decorative (aria-hidden). */
  title?: string;
};

export type Illustration = (props: IllustrationProps) => ReactElement;

/** Fixed brand colours (the pie does not change with the theme). */
export const C = {
  choc: '#8a5a3c',
  chocHi: '#c98f66',
  chocDeep: '#4a2c1c',
  chocDark: '#2a160d',
  cream: '#fff8ea',
  cream2: '#f3dfc0',
  gold: '#f2bd6b',
  goldDeep: '#e8a23c',
  violet: 'var(--mp-il-9d8cff, #9d8cff)',
  violetDeep: 'var(--mp-il-6f5cf0, #6f5cf0)',
  orchid: '#c79bff',
  mint: '#6ee7c8',
  ice: '#7cc4ff',
  rose: '#ff9fb2',
  metal: 'var(--mp-il-cfc8f5, #cfc8f5)',
  night: 'var(--mp-il-14122f, #14122f)',
  stone: 'var(--mp-il-5c54b0, #5c54b0)',
} as const;

/** Unique, selector-safe id prefix for gradients and masks. */
export function useIllusId(): string {
  return `mp${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
}

/** Negative animation delay so loops start out of phase. */
export function delay(seconds: number): CSSProperties {
  return { animationDelay: `${-seconds}s` };
}

export function dur(seconds: number, delaySeconds = 0): CSSProperties {
  return { animationDuration: `${seconds}s`, animationDelay: `${-delaySeconds}s` };
}

/** Four-point sparkle path centred on (x, y). */
export function sparkPath(x: number, y: number, r: number): string {
  const k = +(r * 0.2).toFixed(2);
  return `M${x} ${y - r}C${x + k} ${y - k} ${x + k} ${y - k} ${x + r} ${y}C${x + k} ${y + k} ${x + k} ${y + k} ${x} ${y + r}C${x - k} ${y + k} ${x - k} ${y + k} ${x - r} ${y}C${x - k} ${y - k} ${x - k} ${y - k} ${x} ${y - r}Z`;
}

/** Five-point star polygon points. */
export function starPoints(cx: number, cy: number, outer: number, inner: number, rot = -90): string {
  const out: string[] = [];
  for (let i = 0; i < 10; i++) {
    const a = ((rot + i * 36) * Math.PI) / 180;
    const r = i % 2 === 0 ? outer : inner;
    out.push(`${(cx + r * Math.cos(a)).toFixed(1)},${(cy + r * Math.sin(a)).toFixed(1)}`);
  }
  return out.join(' ');
}

export type StarPoint = readonly [x: number, y: number, r: number];

/** Deterministic star field (same on server and client). */
export function scatter(seed: number, count: number, w: number, h: number, pad = 12): StarPoint[] {
  let s = seed >>> 0;
  const rnd = (): number => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pts: StarPoint[] = [];
  for (let i = 0; i < count; i++) {
    pts.push([
      Math.round(pad + rnd() * (w - pad * 2)),
      Math.round(pad + rnd() * (h - pad * 2)),
      +(0.7 + rnd() * rnd() * 1.6).toFixed(1),
    ]);
  }
  return pts;
}

export function Stars({ pts, fill = C.cream, opacity = 0.9 }: { pts: readonly StarPoint[]; fill?: string; opacity?: number }): ReactElement {
  return (
    <g fill={fill} opacity={opacity}>
      {pts.map(([x, y, r], i) => (
        <circle key={i} cx={x} cy={y} r={r} className={i % 3 === 0 ? 'mp-il-twinkle' : undefined} style={i % 3 === 0 ? delay((i * 0.37) % 3.2) : undefined} />
      ))}
    </g>
  );
}

export function Sparkle({ x, y, r, fill = C.cream, d = 0, opacity, pop }: { x: number; y: number; r: number; fill?: string; d?: number; opacity?: number; pop?: boolean }): ReactElement {
  return (
    <g opacity={opacity}>
      <path d={sparkPath(x, y, r)} fill={fill} className={pop ? 'mp-il-pop' : 'mp-il-twinkle'} style={delay(d)} />
    </g>
  );
}

/** Shared gradients. Reference with `url(#${p}name)` via `u(p, 'name')`. */
export function Defs({ p, children }: { p: string; children?: ReactNode }): ReactElement {
  return (
    <defs>
      <radialGradient id={`${p}sky`} cx="0.42" cy="0.22" r="0.95">
        <stop offset="0" stopColor="var(--mp-il-37327c, #37327c)" />
        <stop offset="0.5" stopColor="var(--mp-il-1b1845, #1b1845)" />
        <stop offset="1" stopColor="var(--mp-il-0c0b26, #0c0b26)" />
      </radialGradient>
      <radialGradient id={`${p}pie`} cx="0.34" cy="0.28" r="0.85">
        <stop offset="0" stopColor="#ad7652" />
        <stop offset="0.55" stopColor="#7c4d31" />
        <stop offset="1" stopColor="#40241a" />
      </radialGradient>
      <linearGradient id={`${p}choc`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#a36d48" />
        <stop offset="1" stopColor="#5a3521" />
      </linearGradient>
      <linearGradient id={`${p}mal`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#fffbf2" />
        <stop offset="1" stopColor="#f0d9b6" />
      </linearGradient>
      <linearGradient id={`${p}gold`} x1="0" y1="0" x2="0.4" y2="1">
        <stop offset="0" stopColor="#ffdf9c" />
        <stop offset="1" stopColor="#e39a34" />
      </linearGradient>
      <linearGradient id={`${p}vio`} x1="0" y1="0" x2="0.5" y2="1">
        <stop offset="0" stopColor="var(--mp-il-b9acff, #b9acff)" />
        <stop offset="1" stopColor="var(--mp-il-6552e6, #6552e6)" />
      </linearGradient>
      <linearGradient id={`${p}metal`} x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stopColor="#fbf8ff" />
        <stop offset="1" stopColor="var(--mp-il-b3a9e4, #b3a9e4)" />
      </linearGradient>
      <linearGradient id={`${p}gnd`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="var(--mp-il-554da6, #554da6)" />
        <stop offset="1" stopColor="var(--mp-il-241f58, #241f58)" />
      </linearGradient>
      <linearGradient id={`${p}aur`} x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stopColor="#6ee7c8" />
        <stop offset="0.38" stopColor="#7cc4ff" />
        <stop offset="0.7" stopColor="var(--mp-il-9d8cff, #9d8cff)" />
        <stop offset="1" stopColor="#c79bff" />
      </linearGradient>
      <linearGradient id={`${p}win`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#fff3c4" />
        <stop offset="0.55" stopColor="#ffc758" />
        <stop offset="1" stopColor="#f08f2c" />
      </linearGradient>
      <radialGradient id={`${p}glow`}>
        <stop offset="0" stopColor="#fff3dc" stopOpacity="0.5" />
        <stop offset="0.45" stopColor="var(--mp-il-c9b8ff, #c9b8ff)" stopOpacity="0.16" />
        <stop offset="1" stopColor="var(--mp-il-9d8cff, #9d8cff)" stopOpacity="0" />
      </radialGradient>
      <radialGradient id={`${p}warm`}>
        <stop offset="0" stopColor="#ffd27a" stopOpacity="0.75" />
        <stop offset="0.5" stopColor="#ffab4a" stopOpacity="0.22" />
        <stop offset="1" stopColor="#ff9a3c" stopOpacity="0" />
      </radialGradient>
      {children}
    </defs>
  );
}

export const u = (p: string, name: string): string => `url(#${p}${name})`;

type SceneProps = IllustrationProps & { p: string; name: string; w: number; h: number; defs?: ReactNode; children: ReactNode };

/** The <svg> frame every illustration shares. */
export function Scene({ p, name, w, h, className, width, animated = true, title, defs, children }: SceneProps): ReactElement {
  const cls = ['mp-illus', `mp-illus--${name}`, animated ? 'mp-illus--animated' : '', className ?? ''].filter(Boolean).join(' ');
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={`0 0 ${w} ${h}`}
      className={cls}
      style={width === undefined ? undefined : { width }}
      role={title ? 'img' : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
      focusable="false"
      fill="none"
    >
      {title ? <title>{title}</title> : null}
      <Defs p={p}>{defs}</Defs>
      {children}
    </svg>
  );
}

const BLOB = 'M88 158C80 86 146 34 238 30C332 26 404 74 408 152C412 232 352 290 248 292C148 294 96 230 88 158Z';
const BLOB_STARS: StarPoint[] = [
  [128, 112, 1.4], [162, 70, 1.1], [206, 56, 1.6], [264, 48, 1.1], [320, 64, 1.5], [358, 104, 1.2], [382, 152, 1.3],
  [116, 164, 1.1], [144, 204, 1], [344, 194, 1.1], [300, 98, 1], [186, 114, 1], [232, 88, 0.9], [372, 214, 1],
];

type SpotProps = IllustrationProps & {
  p: string;
  name: string;
  ground?: boolean;
  flip?: boolean;
  defs?: ReactNode;
  /** Glows, clouds and other backdrop pieces: drawn behind the ground and clipped to the sky window. */
  back?: ReactNode;
  children: ReactNode;
};

/**
 * Frame for the 480x320 spot scenes: a soft night-sky window with stars (so the scene reads on both the dark
 * and the cream theme), an optional moon-dust ground, and a few theme-coloured sparkles outside the window.
 */
export function Spot({ p, name, ground, flip, defs, back, children, ...rest }: SpotProps): ReactElement {
  const mirror = flip ? 'translate(480 0) scale(-1 1)' : undefined;
  return (
    <Scene
      p={p}
      name={name}
      w={480}
      h={320}
      {...rest}
      defs={
        <>
          <clipPath id={`${p}clip`}>
            <path d={BLOB} transform={mirror} />
          </clipPath>
          {defs}
        </>
      }
    >
      <path d={BLOB} transform={mirror} fill={u(p, 'sky')} />
      <path d={BLOB} transform={mirror} stroke="var(--mp-il-a79bff, #a79bff)" strokeOpacity="0.22" strokeWidth="1.5" />
      <g clipPath={u(p, 'clip')}>
        <Stars pts={BLOB_STARS} />
        {back}
        {ground ? (
          <>
            <path d="M60 262C150 232 330 232 420 262V300H60Z" fill={u(p, 'gnd')} />
            <path d="M60 262C150 232 330 232 420 262" stroke="var(--mp-il-8f85e8, #8f85e8)" strokeOpacity="0.7" strokeWidth="2" />
            <g fill="var(--mp-il-1d1950, #1d1950)" opacity="0.55">
              <ellipse cx="146" cy="268" rx="15" ry="4" />
              <ellipse cx="338" cy="272" rx="11" ry="3" />
              <ellipse cx="262" cy="282" rx="20" ry="4" />
            </g>
          </>
        ) : null}
      </g>
      <path d={sparkPath(58, 76, 8)} fill="var(--mp-gold, #f2bd6b)" className="mp-il-twinkle" />
      <path d={sparkPath(432, 244, 6.5)} fill="var(--mp-violet, #9d8cff)" className="mp-il-twinkle" style={delay(1.4)} />
      <circle cx="46" cy="216" r="2.6" fill="var(--mp-violet, #9d8cff)" opacity="0.7" />
      <circle cx="440" cy="82" r="2.8" fill="var(--mp-gold, #f2bd6b)" opacity="0.8" />
      <circle cx="74" cy="250" r="1.6" fill="var(--mp-ink-3, #948eb8)" />
      <circle cx="420" cy="52" r="1.6" fill="var(--mp-ink-3, #948eb8)" />
      {children}
    </Scene>
  );
}

/** The moon-pie planet from the logo: chocolate sphere, marshmallow equator, a bite out of the top right. */
export function MoonPie({ p, k = '', x, y, r, bite = true }: { p: string; k?: string; x: number; y: number; r: number; bite?: boolean }): ReactElement {
  const id = `${p}bite${k}`;
  return (
    <g transform={`translate(${x} ${y}) scale(${+(r / 40).toFixed(3)}) translate(-62 -66)`}>
      {bite ? (
        <mask id={id} maskUnits="userSpaceOnUse" x="10" y="14" width="110" height="104">
          <rect x="10" y="14" width="110" height="104" fill="#fff" />
          <circle cx="92" cy="40" r="15" fill="#000" />
          <circle cx="104" cy="58" r="11" fill="#000" />
          <circle cx="76" cy="27" r="9" fill="#000" />
        </mask>
      ) : null}
      <g mask={bite ? `url(#${id})` : undefined}>
        <circle cx="62" cy="66" r="40" fill={u(p, 'pie')} />
        <rect x="20" y="59" width="84" height="14" rx="7" fill={u(p, 'mal')} />
        <path d="M30 72c2 6 5 6 6 0zm18 0c1.5 7 5.5 7 7 0zm20 0c1.5 5 4.5 5 6 0z" fill="#f0d9b6" />
        <path d="M22 70h80" stroke="#d9bd94" strokeOpacity="0.5" strokeWidth="1.5" strokeLinecap="round" />
        <g fill={C.chocDark} opacity="0.45">
          <circle cx="46" cy="44" r="2.6" />
          <circle cx="64" cy="38" r="2" />
          <circle cx="52" cy="90" r="2.4" />
          <circle cx="74" cy="92" r="1.8" />
          <circle cx="36" cy="88" r="1.6" />
        </g>
        <path d="M33 47a34 34 0 0 1 21-14" stroke={C.chocHi} strokeWidth="3" strokeLinecap="round" opacity="0.6" />
      </g>
    </g>
  );
}

/** Side view of a moon-pie sandwich, 60 wide, resting on y = 18. */
export function PieSide({ p, x, y, s = 1, rot = 0 }: { p: string; x: number; y: number; s?: number; rot?: number }): ReactElement {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rot}) scale(${s})`}>
      <path d="M-30 9c0-3 2-4 5-4h50c3 0 5 1 5 4 0 6-12 9-30 9s-30-3-30-9z" fill="#5a3521" />
      <rect x="-27" y="-1.5" width="54" height="8" rx="4" fill={u(p, 'mal')} />
      <path d="M-30-5c0-10 12-15 30-15s30 5 30 15c0 3-2 5-5 5h-50c-3 0-5-2-5-5z" fill={u(p, 'choc')} />
      <path d="M-22-10c5-4.5 12-6.5 20-7" stroke={C.chocHi} strokeWidth="2" strokeLinecap="round" opacity="0.7" />
    </g>
  );
}

/** A small rocket pointing up; origin at the middle of the hull, 60 tall at s = 1. */
export function Rocket({ p, x, y, s = 1, rot = 0, flame = true, trim = C.rose }: { p: string; x: number; y: number; s?: number; rot?: number; flame?: boolean; trim?: string }): ReactElement {
  return (
    <g transform={`translate(${x} ${y}) rotate(${rot}) scale(${s})`}>
      {flame ? (
        <g className="mp-il-flame">
          <path d="M-5.5 15C-7 24-2.5 28 0 36 2.5 28 7 24 5.5 15Z" fill={u(p, 'gold')} />
          <path d="M-2.8 15C-3.5 20-1.2 22 0 27 1.2 22 3.5 20 2.8 15Z" fill={C.cream} />
        </g>
      ) : null}
      <path d="M-10.5 1C-18 5-20 12-19 19L-10.5 13ZM10.5 1C18 5 20 12 19 19L10.5 13Z" fill={trim} />
      <path d="M-6 12h12l-1 4.5h-10z" fill="var(--mp-il-4a418f, #4a418f)" />
      <path d="M0-30C8-22 11-12 11-2V12H-11V-2C-11-12-8-22 0-30Z" fill={u(p, 'metal')} />
      <path d="M0-30C8-22 11-12 11-2V12H4V-2C4-12 3-22 0-30Z" fill="var(--mp-il-6a5fc0, #6a5fc0)" opacity="0.28" />
      <path d="M0-30C4.4-25.6 7.3-20.6 9-15H-9C-7.3-20.6-4.4-25.6 0-30Z" fill={trim} />
      <circle cx="0" cy="-5" r="4.6" fill="var(--mp-il-2b2566, #2b2566)" />
      <circle cx="0" cy="-5" r="3.2" fill={C.ice} />
      <path d="M-1.8-6.5a2.4 2.4 0 0 1 2.3-1.4" stroke="#fff" strokeWidth="1" strokeLinecap="round" />
      <path d="M-11 6.5h22" stroke={trim} strokeWidth="2" />
    </g>
  );
}

/** Marshmallow cloud, about 100 wide, centred on (x, y). `far` clouds are dusk-violet and sit back in the sky. */
export function Cloud({ p, x, y, s = 1, far, d = 0 }: { p: string; x: number; y: number; s?: number; far?: boolean; d?: number }): ReactElement {
  return (
    <g className="mp-il-drift" style={delay(d)}>
      <g transform={`translate(${x} ${y}) scale(${s})`}>
        <path d="M-38 14a14 14 0 0 1 0-28a22 22 0 0 1 41-9a17 17 0 0 1 31 9a15 15 0 0 1 4 28z" fill={far ? 'var(--mp-il-5a52ae, #5a52ae)' : u(p, 'mal')} />
        <path d="M-38 14a14 14 0 0 1-12.5-8c18 4.5 72 4.5 100-1.500a15 15 0 0 1-11.5 9.500z" fill={far ? 'var(--mp-il-3d3688, #3d3688)' : 'var(--mp-il-cdb8e6, #cdb8e6)'} opacity={far ? 0.8 : 0.55} />
        <path d="M-22-20a16 16 0 0 1 14-8" stroke={far ? 'var(--mp-il-8f85e8, #8f85e8)' : '#fff'} strokeWidth="2.5" strokeLinecap="round" opacity="0.8" />
      </g>
    </g>
  );
}

/**
 * The bakery: a cream shopfront under a moon-pie dome roof with marshmallow icing. Origin at the middle of
 * the base; 124 wide and 130 tall at s = 1.
 */
export function Bakery({ p, x, y, s = 1 }: { p: string; x: number; y: number; s?: number }): ReactElement {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      <rect x="-40" y="-128" width="16" height="34" rx="2" fill="#6a4029" />
      <rect x="-43" y="-132" width="22" height="7" rx="3.5" fill={C.cream2} />
      <rect x="-52" y="-74" width="104" height="70" fill={u(p, 'mal')} />
      <rect x="24" y="-74" width="28" height="70" fill="var(--mp-il-8f7fd0, #8f7fd0)" opacity="0.26" />
      <path d="M-62-70C-62-98-34-116 0-116S62-98 62-70Z" fill={u(p, 'choc')} />
      <path d="M-62-70C-62-98-34-116 0-116 20-116 38-110 49-99 30-104 4-102-14-92-28-84-36-76-38-70Z" fill="#b57b54" opacity="0.35" />
      <path d="M-48-85C-38-100-21-108-3-109.5" stroke={C.chocHi} strokeWidth="3" strokeLinecap="round" opacity="0.7" />
      <g fill={C.chocDark} opacity="0.4">
        <circle cx="12" cy="-100" r="2.4" />
        <circle cx="34" cy="-88" r="2" />
        <circle cx="-8" cy="-88" r="1.8" />
      </g>
      <path d="M-64-75h128a5 5 0 0 1 0 10h-6c0 7-8 7-8 0h-16c0 9-9 9-9 0h-22c0 6-7 6-7 0h-18c0 10-9 10-9 0h-14c0 6-8 6-8 0h-11a5 5 0 0 1 0-10z" fill={u(p, 'mal')} />
      <rect x="-60" y="-6" width="120" height="8" rx="3" fill={C.stone} />
      <rect x="-60" y="-6" width="120" height="3" rx="1.5" fill="var(--mp-il-8f85e8, #8f85e8)" opacity="0.6" />
      {/* window */}
      <rect x="-43" y="-42" width="46" height="29" rx="4.5" fill={u(p, 'win')} stroke="#6a4029" strokeWidth="2.5" />
      <path d="M-20-42v29M-42-21.5h44" stroke="#6a4029" strokeWidth="1.8" />
      <g fill="#8a4a1c" opacity="0.75">
        <path d="M-38-22c0-4 3-6 7-6s7 2 7 6zM-16-22c0-4 3-6 7-6s7 2 7 6z" />
      </g>
      {/* awning */}
      <path d="M-45-56H5l6 11h-62z" fill={C.rose} />
      <path d="M-33-56h10l1.5 11h-13zM-11-56H-1l4.5 11h-13z" fill={C.cream} />
      <path d="M-51-45c0 6.5 10.3 6.5 10.3 0 0 6.5 10.4 6.5 10.4 0 0 6.5 10.3 6.5 10.3 0 0 6.5 10.4 6.5 10.4 0 0 6.5 10.3 6.5 10.3 0 0 6.5 10.3 6.5 10.3 0z" fill="#f47f9a" />
      {/* door */}
      <path d="M14-4v-33a12 12 0 0 1 24 0v33z" fill={u(p, 'vio')} stroke="var(--mp-il-3d2f9c, #3d2f9c)" strokeWidth="2" />
      <circle cx="26" cy="-34" r="5.2" fill={u(p, 'win')} stroke="var(--mp-il-3d2f9c, #3d2f9c)" strokeWidth="1.5" />
      <circle cx="33.5" cy="-19" r="1.7" fill={C.gold} />
      <rect x="10" y="-5" width="32" height="5" rx="2.5" fill="var(--mp-il-8f85e8, #8f85e8)" />
      {/* hanging sign */}
      <path d="M50-62h14M62-62v6" stroke="#6a4029" strokeWidth="2" strokeLinecap="round" />
      <circle cx="62" cy="-46" r="10" fill={u(p, 'mal')} stroke="#6a4029" strokeWidth="2" />
      <circle cx="62" cy="-46" r="5.5" fill={C.choc} />
      <rect x="55.5" y="-47.5" width="13" height="3" rx="1.5" fill={C.cream} />
      <circle cx="-20" cy="-27" r="46" fill={u(p, 'warm')} opacity="0.55" className="mp-il-pulse" />
    </g>
  );
}

/** Three curls of steam rising from (x, y). */
export function Steam({ x, y, s = 1, color = 'var(--mp-il-cfc8f5, #cfc8f5)' }: { x: number; y: number; s?: number; color?: string }): ReactElement {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`} stroke={color} strokeWidth="2.6" strokeLinecap="round">
      <path d="M-8 0c-4-5 4-8 0-14" className="mp-il-steam" />
      <path d="M0-3c-4-5 4-9 0-16" className="mp-il-steam" style={delay(1.3)} />
      <path d="M8 0c-4-5 4-8 0-14" className="mp-il-steam" style={delay(2.6)} />
    </g>
  );
}

/** A graham-brown parcel with a moon-pie sticker, hanging from a knot at (0, -29). About 56 wide. */
export function Parcel({ x, y, s = 1 }: { x: number; y: number; s?: number }): ReactElement {
  return (
    <g transform={`translate(${x} ${y}) scale(${s})`}>
      <circle cx="0" cy="-29" r="4" fill={C.cream} />
      <path d="M-28-16l28-10 28 10-28 10z" fill="#f6cf8e" />
      <path d="M-28-16l28 10v32l-28-10z" fill="#e0a758" />
      <path d="M28-16l-28 10v32l28-10z" fill="#c4873c" />
      <path d="M-14-21l28 10v32M14-21l-28 10" stroke={C.cream} strokeWidth="5" strokeOpacity="0.9" />
      <g transform="translate(-15 6) skewY(19.7)">
        <circle r="7.5" fill={C.choc} />
        <rect x="-9" y="-2" width="18" height="4" rx="2" fill={C.cream} />
      </g>
    </g>
  );
}
