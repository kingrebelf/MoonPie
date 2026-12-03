/* Hero scenes (960x640): the moonlit bakery and the orbiting model moons. */
import type { ReactElement } from 'react';
import { kindMeta, productIcons, type ModelKind } from '../icons';
import { Bakery, C, Cloud, MoonPie, Parcel, PieSide, Rocket, Scene, Sparkle, Stars, Steam, delay, dur, scatter, u, useIllusId, type IllustrationProps } from './shared';

const HERO_STARS = /*#__PURE__*/ scatter(7, 90, 960, 430);
const ORBIT_STARS = /*#__PURE__*/ scatter(23, 80, 960, 640);

function Panel({ p }: { p: string }): ReactElement {
  return (
    <>
      <clipPath id={`${p}panel`}>
        <rect width="960" height="640" rx="36" />
      </clipPath>
      <radialGradient id={`${p}hsky`} cx="0.64" cy="0.46" r="0.85">
        <stop offset="0" stopColor="var(--mp-il-3d3690, #3d3690)" />
        <stop offset="0.45" stopColor="var(--mp-il-1e1a4e, #1e1a4e)" />
        <stop offset="1" stopColor="var(--mp-il-0a0922, #0a0922)" />
      </radialGradient>
      <filter id={`${p}blur`} x="-10%" y="-60%" width="120%" height="220%">
        <feGaussianBlur stdDeviation="18" />
      </filter>
    </>
  );
}

function Aurora({ p, opacity = 1 }: { p: string; opacity?: number }): ReactElement {
  return (
    <g filter={u(p, 'blur')} opacity={opacity}>
      <path d="M-40 150C120 60 260 200 420 120S700 40 1000 130v50C720 110 600 190 430 180S140 150-40 230z" fill={u(p, 'aur')} opacity="0.5" className="mp-il-shimmer" />
      <path d="M-40 56C160 6 300 106 480 56S800-14 1000 46v36C800 36 640 106 480 96S160 56-40 106z" fill={u(p, 'aur')} opacity="0.34" className="mp-il-shimmer" style={delay(4)} />
      <path d="M-40 268C140 220 280 300 420 262S640 220 760 250v22C640 250 560 290 420 292S140 262-40 304z" fill={u(p, 'aur')} opacity="0.22" className="mp-il-shimmer" style={delay(7)} />
    </g>
  );
}

const BULBS: readonly (readonly [number, number, string])[] = [
  [433, 355, C.gold], [468, 372, C.mint], [504, 379, C.rose], [539, 378, C.gold],
];

/** Login and setup hero: the bakery on its asteroid, the moon-pie planet rising behind it. */
export function HeroMoonlitBakery(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Scene
      p={p}
      name="hero-moonlit-bakery"
      w={960}
      h={640}
      {...props}
      defs={
        <>
          <Panel p={p} />
          <linearGradient id={`${p}hill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--mp-il-5148a8, #5148a8)" />
            <stop offset="1" stopColor="var(--mp-il-1a1648, #1a1648)" />
          </linearGradient>
        </>
      }
    >
      <g clipPath={u(p, 'panel')}>
        <rect width="960" height="640" fill={u(p, 'hsky')} />
        <Aurora p={p} />
        <Stars pts={HERO_STARS} />
        <Sparkle x={76} y={64} r={9} />
        <Sparkle x={560} y={52} r={7} d={1.3} />
        <Sparkle x={890} y={210} r={10} fill={C.gold} d={2.1} />
        <Sparkle x={300} y={104} r={6} fill={C.mint} d={0.7} />

        {/* graham-cracker moon */}
        <g className="mp-il-float" style={delay(2)}>
          <circle cx="420" cy="92" r="46" fill={u(p, 'warm')} opacity="0.35" />
          <circle cx="420" cy="92" r="27" fill={u(p, 'gold')} />
          <path d="M420 65a27 27 0 0 1 0 54a36 36 0 0 0 0-54z" fill="#a8641c" opacity="0.4" transform="rotate(32 420 92)" />
          <g fill="#c98529" opacity="0.6">
            <circle cx="410" cy="84" r="5" />
            <circle cx="426" cy="102" r="3.5" />
            <circle cx="404" cy="103" r="2.5" />
          </g>
        </g>
        {/* small ringed planet */}
        <g transform="translate(866 96) rotate(-20)">
          <ellipse rx="26" ry="7" stroke={C.ice} strokeOpacity="0.6" strokeWidth="2.5" />
          <circle r="13" fill={u(p, 'vio')} />
          <path d="M-25.5-1.5A26 7 0 0 0 25.5-1.5" stroke={C.ice} strokeWidth="2.5" strokeLinecap="round" transform="translate(0 1.5)" />
        </g>

        {/* the moon-pie planet */}
        <circle cx="684" cy="268" r="360" fill={u(p, 'glow')} className="mp-il-pulse" />
        <g transform="translate(684 268) rotate(13)">
          <path d="M-286 0A286 92 0 0 1 286 0" stroke={u(p, 'mal')} strokeWidth="8" strokeOpacity="0.4" />
          <path d="M-262 0A262 80 0 0 1 262 0" stroke={C.gold} strokeWidth="3" strokeOpacity="0.3" />
        </g>
        <MoonPie p={p} x={684} y={268} r={188} />
        <g transform="translate(684 268) rotate(13)">
          <path d="M-286 0A286 92 0 0 0 286 0" stroke="var(--mp-il-07061a, #07061a)" strokeOpacity="0.22" strokeWidth="12" transform="translate(0 10)" />
          <path d="M-286 0A286 92 0 0 0 286 0" stroke={u(p, 'mal')} strokeWidth="9" strokeLinecap="round" />
          <path d="M-262 0A262 80 0 0 0 262 0" stroke={C.gold} strokeWidth="3.5" strokeOpacity="0.85" strokeLinecap="round" />
          <circle cx="-150" cy="78" r="10" fill={u(p, 'gold')} className="mp-il-float" />
        </g>

        <Cloud p={p} x={64} y={360} s={1.3} far d={5} />
        {/* far ridge */}
        <path d="M470 640V540C600 482 800 494 960 536v104z" fill="var(--mp-il-2c2770, #2c2770)" />
        <path d="M470 540C600 482 800 494 960 536" stroke="var(--mp-il-6f66c8, #6f66c8)" strokeOpacity="0.6" strokeWidth="2" />
        <Cloud p={p} x={880} y={478} s={1.5} />

        {/* delivery rocket and its trail */}
        <path d="M160 180C204 222 186 284 126 312S46 380 26 452" stroke={C.cream} strokeOpacity="0.5" strokeWidth="3" strokeDasharray="1 12" strokeLinecap="round" />
        <g className="mp-il-bob">
          <path d="M102 132l-20 62M116 156l-32 38" stroke={C.cream} strokeWidth="1.8" strokeLinecap="round" />
          <Rocket p={p} x={116} y={136} s={1.8} rot={-48} />
          <Parcel x={82} y={217} s={0.8} />
        </g>

        {/* asteroid */}
        <path d="M0 640V548C90 500 210 462 350 456 520 448 700 500 960 590v50z" fill={u(p, 'hill')} />
        <path d="M0 548C90 500 210 462 350 456 520 448 700 500 960 590" stroke="var(--mp-il-9a90f0, #9a90f0)" strokeOpacity="0.75" strokeWidth="2.5" />
        <g fill="var(--mp-il-141040, #141040)" opacity="0.5">
          <ellipse cx="640" cy="566" rx="46" ry="10" />
          <ellipse cx="820" cy="612" rx="30" ry="7" />
          <ellipse cx="236" cy="590" rx="52" ry="10" />
          <ellipse cx="560" cy="616" rx="22" ry="5" />
          <ellipse cx="52" cy="590" rx="26" ry="6" />
        </g>
        <g fill="var(--mp-il-7168c9, #7168c9)">
          <path d="M676 512l10-12 14 4 6 12-8 6h-16z" />
          <path d="M624 498l7-7 9 3 2 8-6 4h-9z" />
        </g>
        <ellipse cx="280" cy="480" rx="180" ry="20" fill={u(p, 'warm')} opacity="0.45" />
        <g fill="var(--mp-il-9a90f0, #9a90f0)" opacity="0.6">
          <ellipse cx="338" cy="492" rx="17" ry="5" />
          <ellipse cx="364" cy="520" rx="21" ry="6" />
          <ellipse cx="402" cy="554" rx="26" ry="7.5" />
          <ellipse cx="454" cy="598" rx="32" ry="9" />
        </g>

        {/* a second rocket parked on the ridge */}
        <ellipse cx="772" cy="528" rx="34" ry="6" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
        <Rocket p={p} x={772} y={500} s={1.3} flame={false} trim={C.mint} />

        {/* cooling table */}
        <g transform="translate(-18 6)">
          <ellipse cx="112" cy="506" rx="62" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
          <path d="M74 476l-8 30M150 476l8 30" stroke="#b0702f" strokeWidth="6" strokeLinecap="round" />
          <rect x="56" y="466" width="112" height="12" rx="5" fill={u(p, 'gold')} />
          <PieSide p={p} x={86} y={455} s={0.56} />
          <PieSide p={p} x={128} y={455} s={0.56} />
          <PieSide p={p} x={107} y={436} s={0.56} />
          <Steam x={107} y={420} s={0.8} />
        </g>

        {/* bakery */}
        <circle cx="246" cy="410" r="200" fill={u(p, 'warm')} opacity="0.3" />
        <circle cx="224" cy="194" r="10" fill="var(--mp-il-e9e2ff, #e9e2ff)" className="mp-il-steam" />
        <circle cx="240" cy="166" r="14" fill="var(--mp-il-b9b0ec, #b9b0ec)" className="mp-il-steam" style={delay(1.3)} />
        <circle cx="234" cy="130" r="18" fill="var(--mp-il-8a80d0, #8a80d0)" className="mp-il-steam" style={delay(2.6)} />
        <Bakery p={p} x={280} y={464} s={1.9} />

        {/* lamp and string lights */}
        <path d="M398 330Q486 404 574 368" stroke="var(--mp-il-17123a, #17123a)" strokeWidth="2" />
        {BULBS.map(([x, y, c], i) => (
          <g key={i}>
            <circle cx={x} cy={y} r="12" fill={u(p, 'warm')} opacity="0.6" />
            <circle cx={x} cy={y} r="4.5" fill={c} className="mp-il-twinkle" style={delay(i * 0.8)} />
          </g>
        ))}
        <ellipse cx="574" cy="478" rx="22" ry="4" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
        <path d="M574 476V374" stroke="var(--mp-il-17123a, #17123a)" strokeWidth="6" strokeLinecap="round" />
        <path d="M572.5 472V378" stroke="var(--mp-il-7168c9, #7168c9)" strokeWidth="2" strokeLinecap="round" />
        <rect x="563" y="470" width="22" height="8" rx="3" fill="var(--mp-il-17123a, #17123a)" />
        <circle cx="574" cy="352" r="60" fill={u(p, 'warm')} opacity="0.7" className="mp-il-pulse" />
        <path d="M562 370l4-30h16l4 30z" fill={u(p, 'win')} />
        <path d="M558 340h32l-6-10h-20zM560 370h28v5h-28z" fill="var(--mp-il-17123a, #17123a)" />

        <Sparkle x={500} y={500} r={6} fill={C.gold} d={1.7} />
        <Sparkle x={880} y={590} r={7} d={0.4} />
      </g>
      <rect x="0.75" y="0.75" width="958.5" height="638.5" rx="35.3" stroke="var(--mp-il-a79bff, #a79bff)" strokeOpacity="0.25" strokeWidth="1.5" />
    </Scene>
  );
}

type MoonSpec = { kind: ModelKind; orbit: number; angle: number; r: number };
const TILT = -16;
const SQUASH = 0.34;
const ORBITS: readonly { rx: number; seconds: number }[] = [
  { rx: 205, seconds: 38 },
  { rx: 300, seconds: 58 },
  { rx: 392, seconds: 84 },
];
const MOONS: readonly MoonSpec[] = [
  { kind: 'llm', orbit: 0, angle: 20, r: 32 },
  { kind: 'image', orbit: 0, angle: 205, r: 29 },
  { kind: 'cutout', orbit: 1, angle: 80, r: 29 },
  { kind: '3d', orbit: 1, angle: 168, r: 31 },
  { kind: 'sound', orbit: 1, angle: 300, r: 28 },
  { kind: 'video', orbit: 2, angle: 128, r: 30 },
  { kind: 'avatar', orbit: 2, angle: 350, r: 29 },
];

function OrbitMoons({ p }: { p: string }): ReactElement {
  return (
    <>
      {MOONS.map((m) => {
        const o = ORBITS[m.orbit];
        if (!o) return null;
        const Icon = productIcons[m.kind];
        const t = dur(o.seconds);
        return (
          <g key={m.kind} transform={`rotate(${m.angle})`}>
            <g className="mp-il-orbit" style={t}>
              <g transform={`translate(${o.rx} 0)`}>
                <g className="mp-il-orbit-rev" style={t}>
                  <g transform={`rotate(${-m.angle}) scale(1 ${+(1 / SQUASH).toFixed(4)}) rotate(${-TILT})`}>
                    <circle r={m.r * 1.9} fill={u(p, 'glow')} opacity="0.55" />
                    <circle r={m.r} fill={u(p, `k${m.kind}`)} />
                    <path d={`M0 ${-m.r}A${m.r} ${m.r} 0 0 1 0 ${m.r}A${m.r * 1.5} ${m.r * 1.5} 0 0 0 0 ${-m.r}Z`} fill="var(--mp-il-17123a, #17123a)" opacity="0.18" transform="rotate(-38)" />
                    <path d={`M${-m.r * 0.62} ${-m.r * 0.36}A${m.r * 0.72} ${m.r * 0.72} 0 0 1 ${-m.r * 0.2} ${-m.r * 0.69}`} stroke="#fff" strokeOpacity="0.75" strokeWidth="2.2" strokeLinecap="round" />
                    <Icon x={-m.r * 0.6} y={-m.r * 0.6} size={m.r * 1.2} color="var(--mp-il-1a1338, #1a1338)" accent="#fffaf0" style={{ color: 'var(--mp-il-1a1338, #1a1338)' }} />
                  </g>
                </g>
              </g>
            </g>
          </g>
        );
      })}
    </>
  );
}

/** A moon-pie planet with one model moon per kind on tilted elliptical orbits. */
export function HeroOrbit(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  const frame = `translate(480 320) rotate(${TILT})`;
  return (
    <Scene
      p={p}
      name="hero-orbit"
      w={960}
      h={640}
      {...props}
      defs={
        <>
          <Panel p={p} />
          <clipPath id={`${p}front`}>
            <rect x="-520" y="0" width="1040" height="700" />
          </clipPath>
          {MOONS.map((m) => (
            <linearGradient key={m.kind} id={`${p}k${m.kind}`} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor={kindMeta[m.kind].from} />
              <stop offset="1" stopColor={kindMeta[m.kind].to} />
            </linearGradient>
          ))}
        </>
      }
    >
      <g clipPath={u(p, 'panel')}>
        <rect width="960" height="640" fill={u(p, 'hsky')} />
        <Aurora p={p} opacity={0.7} />
        <Stars pts={ORBIT_STARS} />
        <Sparkle x={96} y={92} r={9} />
        <Sparkle x={850} y={540} r={10} fill={C.gold} d={1.5} />
        <Sparkle x={820} y={86} r={6} fill={C.mint} d={0.8} />
        <Sparkle x={130} y={520} r={7} fill={C.rose} d={2.2} />
        <circle cx="480" cy="320" r="300" fill={u(p, 'glow')} className="mp-il-pulse" />
        {/* far side of the orbits */}
        <g transform={frame} stroke="var(--mp-il-b3a8ff, #b3a8ff)" strokeWidth="1.6" strokeDasharray="2 7" strokeLinecap="round" strokeOpacity="0.4">
          {ORBITS.map((o) => (
            <path key={o.rx} d={`M${-o.rx} 0A${o.rx} ${+(o.rx * SQUASH).toFixed(1)} 0 0 1 ${o.rx} 0`} />
          ))}
        </g>
        <g transform={`${frame} scale(1 ${SQUASH})`}>
          <OrbitMoons p={p} />
        </g>
        <g className="mp-il-float">
          <MoonPie p={p} x={480} y={320} r={112} />
        </g>
        {/* near side */}
        <g transform={frame} stroke="var(--mp-il-cfc8ff, #cfc8ff)" strokeWidth="1.8" strokeLinecap="round" strokeOpacity="0.6">
          {ORBITS.map((o) => (
            <path key={o.rx} d={`M${-o.rx} 0A${o.rx} ${+(o.rx * SQUASH).toFixed(1)} 0 0 0 ${o.rx} 0`} />
          ))}
        </g>
        <g transform={`${frame} scale(1 ${SQUASH})`}>
          <g clipPath={u(p, 'front')}>
            <OrbitMoons p={p} />
          </g>
        </g>
      </g>
      <rect x="0.75" y="0.75" width="958.5" height="638.5" rx="35.3" stroke="var(--mp-il-a79bff, #a79bff)" strokeOpacity="0.25" strokeWidth="1.5" />
    </Scene>
  );
}
