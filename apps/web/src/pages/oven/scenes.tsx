/**
 * What is drawn behind an oven's glass: one small scene per kind of work, in the visual kit's flat style. Motion is
 * CSS only (`oven.css`), paused under reduced motion. Decoration: every scene is `aria-hidden`.
 */
import type { ReactNode } from 'react';
import type { SceneKind } from './model';

const SKY: Record<SceneKind, [string, string]> = {
  image: ['#2b2f8f', '#151238'], cutout: ['#3a2a7a', '#151238'], '3d': ['#17524f', '#0e2330'], music: ['#1f5a3c', '#132a26'], sound: ['#24507a', '#111a36'],
  video: ['#6a2350', '#24102e'], avatar: ['#2a3e9a', '#141238'], voice: ['#5a2f7a', '#1b1136'], train: ['#5a4320', '#22160f'], chat: ['#2a2f86', '#14123a'],
  empty: ['#1a1840', '#0c0b23'], warming: ['#6a3a1c', '#24120f'],
};

function Stars() {
  return (
    <g fill="#fff3dc" opacity="0.7">
      <circle cx="22" cy="18" r="1" /><circle cx="64" cy="30" r="0.8" /><circle cx="98" cy="14" r="1.1" /><circle cx="40" cy="46" r="0.7" /><circle cx="108" cy="52" r="0.8" />
    </g>
  );
}

const SCENES: Record<SceneKind, ReactNode> = {
  image: (
    <>
      <Stars />
      <circle className="ov-s-float" cx="92" cy="34" r="13" fill="#fff3dc" />
      <g fill="#0d0b26">
        <rect x="8" y="92" width="26" height="68" /><rect x="38" y="70" width="24" height="90" /><rect x="66" y="100" width="22" height="60" /><rect x="92" y="82" width="22" height="78" />
      </g>
      <g className="ov-s-twinkle" fill="#f2bd6b">
        <rect x="14" y="102" width="4" height="5" /><rect x="46" y="82" width="4" height="5" /><rect x="52" y="104" width="4" height="5" /><rect x="98" y="94" width="4" height="5" /><rect x="72" y="112" width="4" height="5" />
      </g>
    </>
  ),
  cutout: (
    <>
      <rect x="26" y="40" width="68" height="84" rx="8" fill="none" stroke="#c9beff" strokeWidth="2" strokeDasharray="6 5" className="ov-s-dash" />
      <circle cx="60" cy="70" r="14" fill="#f2bd6b" /><path d="M36 122c2-22 46-22 48 0z" fill="#f2bd6b" />
    </>
  ),
  '3d': (
    <>
      <ellipse cx="60" cy="132" rx="34" ry="7" fill="#000" opacity="0.28" />
      <g className="ov-s-bob">
        <path d="M60 44l34 18-34 18-34-18z" fill="#ffd98a" /><path d="M26 62l34 18v40L26 102z" fill="#e8a23c" /><path d="M94 62L60 80v40l34-18z" fill="#b8771c" />
      </g>
    </>
  ),
  music: (
    <>
      <g className="ov-s-spin" style={{ transformOrigin: '60px 84px' }}>
        <circle cx="60" cy="84" r="40" fill="#120f2c" /><circle cx="60" cy="84" r="30" fill="none" stroke="#3a3570" strokeWidth="1.5" /><circle cx="60" cy="84" r="22" fill="none" stroke="#3a3570" strokeWidth="1.5" />
        <circle cx="60" cy="84" r="12" fill="#f2bd6b" /><circle cx="60" cy="84" r="3" fill="#120f2c" /><rect x="58" y="46" width="4" height="8" fill="#3a3570" />
      </g>
    </>
  ),
  sound: (
    <g fill="#7cc4ff">
      {[18, 32, 46, 60, 74, 88, 102].map((x, i) => <rect key={x} className="ov-s-bar" style={{ animationDelay: `${i * -0.21}s`, transformOrigin: `${x}px 86px` }} x={x - 4} y="56" width="8" height="60" rx="4" />)}
    </g>
  ),
  video: (
    <>
      <rect x="18" y="58" width="84" height="56" rx="6" fill="#120f2c" /><path d="M52 74l22 12-22 12z" fill="#ff9fb2" />
      <g className="ov-s-slide" fill="#ff9fb2" opacity="0.8">{[0, 1, 2, 3, 4, 5, 6, 7].map((i) => <rect key={i} x={10 + i * 18} y="124" width="10" height="8" rx="2" />)}</g>
      <g fill="#ff9fb2" opacity="0.8">{[0, 1, 2, 3, 4, 5].map((i) => <rect key={i} x={12 + i * 18} y="40" width="10" height="8" rx="2" />)}</g>
    </>
  ),
  avatar: (
    <>
      <path d="M22 160c2-34 74-34 76 0z" fill="#e9dcc3" /><circle cx="60" cy="78" r="26" fill="#f3dfc0" /><path d="M34 74c0-34 52-34 52 0-10-12-42-12-52 0z" fill="#5a3320" />
      <circle cx="51" cy="80" r="2.6" fill="#2a160d" /><circle cx="69" cy="80" r="2.6" fill="#2a160d" /><ellipse className="ov-s-talk" cx="60" cy="92" rx="6" ry="3" fill="#b8553c" style={{ transformOrigin: '60px 92px' }} />
    </>
  ),
  voice: (
    <>
      <rect x="48" y="40" width="24" height="50" rx="12" fill="#c79bff" /><path d="M38 78c0 30 44 30 44 0" fill="none" stroke="#c79bff" strokeWidth="4" strokeLinecap="round" /><rect x="58" y="100" width="4" height="18" fill="#c79bff" /><rect x="44" y="118" width="32" height="5" rx="2.5" fill="#c79bff" />
      <g className="ov-s-pulse" fill="none" stroke="#fff3dc" strokeWidth="2" strokeLinecap="round" opacity="0.7"><path d="M26 54c-6 10-6 22 0 32" /><path d="M94 54c6 10 6 22 0 32" /></g>
    </>
  ),
  train: (
    <>
      <path d="M14 126h92" stroke="#6b5a3a" strokeWidth="2" /><path d="M14 126V44" stroke="#6b5a3a" strokeWidth="2" />
      <path className="ov-s-draw" d="M18 60c12 30 22 40 36 46s30 10 50 12" fill="none" stroke="#f2bd6b" strokeWidth="3.5" strokeLinecap="round" pathLength="100" />
    </>
  ),
  chat: (
    <>
      <rect x="14" y="48" width="64" height="34" rx="12" fill="#9d8cff" /><path d="M26 82l-4 12 14-12z" fill="#9d8cff" />
      <rect x="44" y="94" width="62" height="32" rx="12" fill="#fff3dc" /><path d="M94 126l6 10-16-10z" fill="#fff3dc" />
      <g fill="#120f2c">{[0, 1, 2].map((i) => <circle key={i} className="ov-s-dot" style={{ animationDelay: `${i * 0.18}s` }} cx={62 + i * 13} cy="110" r="3.4" />)}</g>
      <g fill="#fff3dc" opacity="0.85"><rect x="24" y="58" width="40" height="4" rx="2" /><rect x="24" y="68" width="28" height="4" rx="2" /></g>
    </>
  ),
  empty: (
    <>
      <g stroke="#3a3570" strokeWidth="2">{[70, 96, 122].map((y) => <path key={y} d={`M14 ${y}h92`} />)}</g>
      <ellipse cx="60" cy="92" rx="26" ry="5" fill="none" stroke="#4a4585" strokeWidth="2" strokeDasharray="4 5" />
    </>
  ),
  warming: (
    <>
      <g stroke="#7a4a2a" strokeWidth="2">{[70, 96].map((y) => <path key={y} d={`M14 ${y}h92`} />)}</g>
      <g className="ov-s-flame">
        {[30, 60, 90].map((x, i) => <path key={x} style={{ animationDelay: `${i * -0.4}s`, transformOrigin: `${x}px 140px` }} d={`M${x} 106c10 12 12 20 8 28a9 9 0 0 1-16 0c-4-8-2-14 8-28z`} fill={i === 1 ? '#ffd98a' : '#f2a03c'} />)}
      </g>
    </>
  ),
};

/** The scene of one kind of work, sized by its container (viewBox 120 x 160). */
export function OvenScene({ kind, still = false }: { kind: SceneKind; still?: boolean }) {
  const [top, bottom] = SKY[kind] ?? SKY.empty;
  const id = `ov-sky-${kind}`;
  return (
    <svg className={`ov-scene${still ? ' ov-scene--still' : ''}`} viewBox="0 0 120 160" preserveAspectRatio="xMidYMid slice" aria-hidden focusable="false" data-scene={kind}>
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={top} /><stop offset="1" stopColor={bottom} /></linearGradient>
      </defs>
      <rect width="120" height="160" fill={`url(#${id})`} />
      {SCENES[kind] ?? SCENES.empty}
    </svg>
  );
}
