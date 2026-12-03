/* State spot scenes (480x320): errors, offline, 404, setup, downloads, success, tunnel. */
import type { CSSProperties, ReactElement } from 'react';
import { Bakery, C, Cloud, MoonPie, Parcel, PieSide, Rocket, Sparkle, Spot, Steam, delay, dur, starPoints, u, useIllusId, type IllustrationProps } from './shared';

/** Error boundary: a moon-pie snapped in two, crumbs everywhere. */
export function ErrorCrumbs(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="error-crumbs" ground {...props} back={<circle cx="240" cy="190" r="110" fill={u(p, 'glow')} opacity="0.7" />}>
      <ellipse cx="240" cy="246" rx="104" ry="8" fill="var(--mp-il-07061a, #07061a)" opacity="0.45" />
      {/* marshmallow strands across the break */}
      <g stroke={u(p, 'mal')} strokeLinecap="round">
        <path d="M222 200c8 9 22 9 32 1" strokeWidth="5" />
        <path d="M224 192c10 3 20 2 28-3" strokeWidth="3" />
      </g>
      {/* left half */}
      <g transform="translate(232 204) rotate(-9)">
        <path d="M-75 14c0-3 3-4 9-4H5l-10 12 7 16c-42 0-77-8-77-24z" fill="#553120" />
        <path d="M-66-6H4l-8 8 9 8h-71a8 8 0 0 1 0-16z" fill={u(p, 'mal')} />
        <path d="M-75-12c0-22 31-34 69-34l9 12-11 12L4-6h-70c-6 0-9-2-9-6z" fill={u(p, 'choc')} />
        <path d="M-60-24c10-10 26-15 44-16" stroke={C.chocHi} strokeWidth="3.5" strokeLinecap="round" opacity="0.7" />
        <g fill={C.chocDark} opacity="0.4">
          <circle cx="-40" cy="-20" r="3" />
          <circle cx="-20" cy="-30" r="2.3" />
          <circle cx="-48" cy="24" r="2.5" />
        </g>
        <path d="M-30 9c1 6 5 6 6 0z" fill="#f0d9b6" />
      </g>
      {/* right half */}
      <g transform="translate(250 200) rotate(12)">
        <path d="M75 14c0-3-3-4-9-4H18L8 22l7 16c40 0 60-8 60-24z" fill="#553120" />
        <path d="M66-6H17L9 2l9 8h48a8 8 0 0 0 0-16z" fill={u(p, 'mal')} />
        <path d="M75-12c0-22-31-34-67-34l8 12L5-22 17-6h49c6 0 9-2 9-6z" fill={u(p, 'choc')} />
        <path d="M22-38c14 1 28 6 38 14" stroke={C.chocHi} strokeWidth="3" strokeLinecap="round" opacity="0.45" />
        <g fill={C.chocDark} opacity="0.4">
          <circle cx="44" cy="-22" r="2.8" />
          <circle cx="30" cy="26" r="2.4" />
        </g>
        <path d="M40 9c1 7 6 7 7 0z" fill="#f0d9b6" />
      </g>
      {/* impact marks */}
      <g stroke={C.gold} strokeWidth="3.5" strokeLinecap="round">
        <path d="M240 142v-16M218 148l-9-13M263 147l9-13" />
      </g>
      {/* crumbs */}
      <g fill={C.choc}>
        <path d="M150 238l7-5 5 6-6 4zM318 236l8-3 3 7-8 2zM196 250l5-3 4 4-5 3z" />
        <circle cx="172" cy="246" r="2.5" />
        <circle cx="300" cy="250" r="3" />
        <circle cx="342" cy="244" r="2" />
        <circle cx="132" cy="246" r="1.8" />
      </g>
      <g fill={C.chocHi}>
        <path d="M184 150l7-3 3 7-7 3z" className="mp-il-float" />
        <path d="M292 132l6 4-4 6-6-4z" className="mp-il-float" style={delay(2)} />
        <circle cx="166" cy="186" r="3" className="mp-il-float" style={delay(3.2)} />
        <circle cx="320" cy="176" r="2.5" className="mp-il-float" style={delay(1.2)} />
        <circle cx="206" cy="118" r="2" className="mp-il-float" style={delay(4)} />
      </g>
      <Sparkle x={330} y={104} r={7} fill={C.rose} d={0.8} />
      <Sparkle x={146} y={120} r={5} fill={C.cream} d={2} />
    </Spot>
  );
}

/** Offline: a satellite whose signal no longer reaches home. */
export function OfflineSatellite(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="offline-satellite"
      flip
      {...props}
      back={<circle cx="140" cy="232" r="70" fill={u(p, 'glow')} opacity="0.8" />}
      defs={
        <linearGradient id={`${p}sol`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8fd0ff" />
          <stop offset="1" stopColor="#3f66d8" />
        </linearGradient>
      }
    >
      <MoonPie p={p} x={140} y={232} r={32} />
      <g className="mp-il-bob">
        <g transform="translate(252 166) rotate(-20)">
          {/* signal */}
          <g strokeLinecap="round" strokeWidth="4">
            <path d="M-12.3-66.3A16 16 0 0 1 12.3-66.3" stroke={C.cream} className="mp-il-blink" />
            <path d="M-23-77.3A30 30 0 0 1 23-77.3" stroke={C.cream} strokeOpacity="0.6" strokeDasharray="7 9" className="mp-il-blink" style={delay(0.3)} />
            <path d="M-33.7-88.3A44 44 0 0 1-14-99.5M14-99.5A44 44 0 0 1 33.7-88.3" stroke={C.cream} strokeOpacity="0.3" strokeDasharray="2 9" />
          </g>
          <g transform="translate(0 -112)">
            <circle r="15" fill="#3a1830" />
            <circle r="15" stroke={C.rose} strokeWidth="3" />
            <path d="M-6-6l12 12M6-6L-6 6" stroke={C.rose} strokeWidth="3.5" strokeLinecap="round" />
          </g>
          {/* panels */}
          <path d="M-36 0h72" stroke={C.metal} strokeWidth="5" />
          <g>
            <rect x="-98" y="-18" width="62" height="36" rx="4" fill={u(p, 'sol')} />
            <path d="M-98 0h62M-77.3-18v36M-56.7-18v36" stroke="var(--mp-il-1b1845, #1b1845)" strokeOpacity="0.55" strokeWidth="1.8" />
            <rect x="36" y="-18" width="62" height="36" rx="4" fill={u(p, 'sol')} />
            <path d="M36 0h62M56.7-18v36M77.3-18v36" stroke="var(--mp-il-1b1845, #1b1845)" strokeOpacity="0.55" strokeWidth="1.8" />
            <path d="M-94-14h20M40-14h20" stroke="#fff" strokeOpacity="0.6" strokeWidth="2" strokeLinecap="round" />
          </g>
          {/* dish */}
          <path d="M0-26v-22" stroke={C.metal} strokeWidth="3" strokeLinecap="round" />
          <path d="M-20-44a20 14 0 0 0 40 0z" fill={u(p, 'mal')} />
          <path d="M-20-44a20 14 0 0 0 40 0c-8 6-32 6-40 0z" fill="var(--mp-il-d8bfe9, #d8bfe9)" opacity="0.6" />
          <circle cx="0" cy="-52" r="3.5" fill={C.rose} />
          {/* body */}
          <rect x="-26" y="-28" width="52" height="54" rx="10" fill={u(p, 'metal')} />
          <rect x="6" y="-28" width="20" height="54" rx="10" fill="var(--mp-il-6a5fc0, #6a5fc0)" opacity="0.22" />
          <rect x="-26" y="8" width="52" height="7" fill={u(p, 'gold')} />
          <circle cx="-4" cy="-8" r="10" fill="var(--mp-il-2b2566, #2b2566)" />
          <circle cx="-4" cy="-8" r="7" fill={C.ice} />
          <path d="M-8-11a5 5 0 0 1 4.5-3" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="14" cy="-16" r="2.8" fill={C.rose} className="mp-il-blink" />
          <path d="M-12 26l-5 12M12 26l5 12" stroke={C.metal} strokeWidth="3" strokeLinecap="round" />
        </g>
      </g>
      <Sparkle x={356} y={206} r={7} fill={C.gold} d={1} />
      <Sparkle x={130} y={120} r={5} fill={C.mint} d={2.3} />
    </Spot>
  );
}

/** 404: a crater where the pie should be. */
export function NotFoundCrater(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="not-found-crater" ground {...props} back={<circle cx="240" cy="148" r="104" fill={u(p, 'glow')} opacity="0.75" />}>
      {/* crater */}
      <ellipse cx="240" cy="254" rx="92" ry="19" fill="var(--mp-il-7168c9, #7168c9)" />
      <ellipse cx="240" cy="251" rx="92" ry="17" fill="var(--mp-il-8f85e8, #8f85e8)" />
      <ellipse cx="240" cy="254" rx="76" ry="12.5" fill="var(--mp-il-100e2e, #100e2e)" />
      <path d="M164 254a76 12.5 0 0 1 152 0c-20-7-132-7-152 0z" fill="var(--mp-il-07061a, #07061a)" opacity="0.7" />
      <g fill="var(--mp-il-8f85e8, #8f85e8)">
        <ellipse cx="150" cy="262" rx="7" ry="3" />
        <ellipse cx="338" cy="258" rx="5" ry="2.3" />
      </g>
      {/* crumb trail */}
      <g fill={C.choc}>
        <circle cx="326" cy="246" r="3" />
        <circle cx="342" cy="250" r="2.4" />
        <circle cx="358" cy="252" r="2" />
        <circle cx="372" cy="256" r="1.6" />
        <path d="M306 240l6-3 3 6-6 3z" />
      </g>
      {/* the missing pie */}
      <g className="mp-il-float">
        <g transform="translate(240 150) scale(1.3) translate(-62 -66)" stroke={C.cream} strokeWidth="2" strokeLinecap="round" strokeDasharray="5 5" opacity="0.85">
          <path d="M101.9 68.8A40 40 0 1 1 67 26.3A9 9 0 0 0 77.6 35.9A15 15 0 0 0 93.4 54.9A11 11 0 0 0 101.9 68.8Z" fill="#fff3dc" fillOpacity="0.07" />
          <circle cx="40" cy="50" r="3" strokeDasharray="2 3" />
          <circle cx="44" cy="90" r="2.5" strokeDasharray="2 3" />
          <circle cx="82" cy="88" r="3" strokeDasharray="2 3" />
        </g>
        <path d="M229 136a12 12 0 1 1 18 10.5c-4.5 2.5-6 5-6 9.5" stroke={u(p, 'gold')} strokeWidth="6" strokeLinecap="round" />
        <circle cx="241" cy="172" r="4" fill={u(p, 'gold')} />
      </g>
      <path d="M240 212v20" stroke={C.cream} strokeOpacity="0.35" strokeWidth="2" strokeDasharray="2 6" strokeLinecap="round" />
      <Sparkle x={336} y={110} r={8} fill={C.gold} d={0.5} />
      <Sparkle x={146} y={126} r={6} fill={C.mint} d={1.9} />
    </Spot>
  );
}

/** First-run setup: the oven is on and the first pie is baking. */
export function SetupOven(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="setup-oven" ground flip {...props} back={<circle cx="240" cy="190" r="118" fill={u(p, 'warm')} opacity="0.5" className="mp-il-pulse" />}>
      <MoonPie p={p} x={130} y={96} r={17} />
      {/* flue and steam */}
      <rect x="276" y="86" width="18" height="30" rx="2" fill="#6a4029" />
      <rect x="272" y="80" width="26" height="8" rx="4" fill={C.cream2} />
      <Steam x={285} y={72} s={1.3} />
      <ellipse cx="240" cy="248" rx="96" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.45" />
      <rect x="180" y="232" width="18" height="14" rx="4" fill="var(--mp-il-6a5fc0, #6a5fc0)" />
      <rect x="282" y="232" width="18" height="14" rx="4" fill="var(--mp-il-6a5fc0, #6a5fc0)" />
      {/* body */}
      <rect x="164" y="108" width="152" height="130" rx="18" fill={u(p, 'mal')} />
      <path d="M286 108h12a18 18 0 0 1 18 18v94a18 18 0 0 1-18 18h-12z" fill="var(--mp-il-8f7fd0, #8f7fd0)" opacity="0.25" />
      <path d="M164 146v-20a18 18 0 0 1 18-18h116a18 18 0 0 1 18 18v20z" fill={u(p, 'vio')} />
      <path d="M180 114h70" stroke="#fff" strokeOpacity="0.55" strokeWidth="2.5" strokeLinecap="round" />
      <g>
        <circle cx="188" cy="128" r="8" fill={u(p, 'gold')} />
        <circle cx="212" cy="128" r="8" fill={u(p, 'gold')} />
        <path d="M188 128v-5M212 128l4-3" stroke="#7a4a12" strokeWidth="2.2" strokeLinecap="round" />
      </g>
      <rect x="240" y="119" width="62" height="18" rx="9" fill="var(--mp-il-17143a, #17143a)" />
      <g fill={C.mint}>
        <circle cx="252" cy="128" r="3" />
        <circle cx="264" cy="128" r="3" />
        <circle cx="276" cy="128" r="3" className="mp-il-blink" />
      </g>
      <circle cx="288" cy="128" r="3" fill="var(--mp-il-4a418f, #4a418f)" />
      {/* door */}
      <rect x="178" y="156" width="124" height="72" rx="12" fill="var(--mp-il-2b2566, #2b2566)" />
      <rect x="190" y="166" width="100" height="44" rx="9" fill={u(p, 'win')} />
      <path d="M194 199h92" stroke="#b0602a" strokeWidth="2" strokeLinecap="round" />
      <PieSide p={p} x={240} y={186} s={0.72} />
      <Steam x={240} y={170} s={0.6} color="#fff3c4" />
      <rect x="190" y="166" width="100" height="44" rx="9" fill={u(p, 'warm')} className="mp-il-pulse" />
      <path d="M198 172h30" stroke="#fff" strokeOpacity="0.7" strokeWidth="2.5" strokeLinecap="round" />
      <rect x="204" y="215" width="72" height="7" rx="3.5" fill={u(p, 'gold')} />
      {/* bowl and whisk */}
      <path d="M118 226l-8-30" stroke={C.metal} strokeWidth="3" strokeLinecap="round" />
      <path d="M110 196c-6-8-4-16 2-18 6 2 6 12-2 18z" stroke={C.metal} strokeWidth="2" />
      <path d="M100 224h46c0 14-9 22-23 22s-23-8-23-22z" fill={u(p, 'vio')} />
      <path d="M100 224h46" stroke={C.cream} strokeWidth="4" strokeLinecap="round" />
      <Sparkle x={356} y={130} r={8} fill={C.gold} d={0.3} />
      <Sparkle x={346} y={214} r={5} fill={C.cream} d={1.7} />
    </Spot>
  );
}

/** Downloads: a rocket hauling a parcel through the clouds. */
export function DownloadRocket(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="download-rocket"
      {...props}
      back={
        <>
          <circle cx="262" cy="140" r="116" fill={u(p, 'glow')} opacity="0.75" />
          <Cloud p={p} x={330} y={262} s={0.9} far d={6} />
          <Cloud p={p} x={160} y={240} s={0.8} />
        </>
      }
    >
      <MoonPie p={p} x={126} y={88} r={18} />
      {/* speed lines */}
      <g stroke="var(--mp-il-a79bff, #a79bff)" strokeLinecap="round" strokeWidth="3">
        <path d="M150 172l-26 16M176 196l-34 21M136 148l-16 10" className="mp-il-shimmer" />
      </g>
      <g className="mp-il-bob">
        {/* cords */}
        <path d="M296 126l-16 62M262 146l18 42" stroke={C.cream} strokeWidth="2" strokeLinecap="round" />
        <Rocket p={p} x={262} y={120} s={2} rot={58} />
        {/* parcel */}
        <g className="mp-il-sway">
          <Parcel x={280} y={218} />
        </g>
      </g>
      <Sparkle x={356} y={96} r={9} fill={C.gold} />
      <Sparkle x={200} y={70} r={5} fill={C.cream} d={1.5} />
      <Sparkle x={372} y={190} r={5} fill={C.mint} d={2.6} />
    </Spot>
  );
}

const CONFETTI: readonly (readonly [number, number, number, string])[] = [
  [150, 96, 20, C.mint], [176, 62, -30, C.rose], [300, 58, 40, C.ice], [346, 150, -15, C.orchid],
  [128, 160, 50, C.gold], [366, 204, 25, C.mint], [118, 214, -40, C.orchid], [258, 44, 10, C.gold],
];

/** Success: a celebratory slice with a star on top. */
export function SuccessSlice(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="success-slice"
      flip
      {...props}
      back={
        <>
          <circle cx="240" cy="170" r="130" fill={u(p, 'warm')} opacity="0.4" className="mp-il-pulse" />
          <circle cx="240" cy="170" r="120" fill={u(p, 'glow')} />
        </>
      }
      defs={
        <linearGradient id={`${p}ok`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#a9f5df" />
          <stop offset="1" stopColor="#27b99a" />
        </linearGradient>
      }
    >
      {CONFETTI.map(([x, y, r, c], i) => (
        <g key={i} className="mp-il-float" style={delay(i * 0.7)}>
          <rect x={x - 5} y={y - 2} width="10" height="4.5" rx="2.2" fill={c} transform={`rotate(${r} ${x} ${y})`} />
        </g>
      ))}
      {/* plate */}
      <ellipse cx="240" cy="252" rx="92" ry="8" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
      <ellipse cx="240" cy="240" rx="100" ry="16" fill={u(p, 'mal')} />
      <ellipse cx="240" cy="238" rx="72" ry="9.5" fill="var(--mp-il-d8bfe9, #d8bfe9)" opacity="0.5" />
      {/* slice: rim, cut face layers, top */}
      <path d="M300 184q20-10 24-28v48q-4 18-24 28z" fill="#3f2318" />
      <path d="M160 176l140 8v48l-140-8z" fill="#5a3521" />
      <path d="M160 181l140 8v14l-140-8z" fill="#d99a48" />
      <path d="M160 209l140 8v10l-140-8z" fill="#d99a48" />
      <path d="M160 195l140 8v14l-140-8z" fill={u(p, 'mal')} />
      <path d="M196 211.5c1 9 8 9 9 .5zM252 214.5c1 7 7 7 8 .5z" fill="#f0d9b6" />
      <g fill="#b0702f" opacity="0.7">
        <circle cx="186" cy="189" r="1.3" />
        <circle cx="226" cy="192" r="1.3" />
        <circle cx="270" cy="195" r="1.3" />
        <circle cx="206" cy="218" r="1.3" />
        <circle cx="280" cy="222" r="1.3" />
      </g>
      <path d="M160 176l140 8q20-10 24-28z" fill={u(p, 'choc')} />
      <path d="M176 175l112 4" stroke={C.chocHi} strokeWidth="3" strokeLinecap="round" opacity="0.6" />
      {/* star topper */}
      <path d="M262 172v-44" stroke={C.cream} strokeWidth="3" strokeLinecap="round" />
      <g className="mp-il-breathe">
        <polygon points={starPoints(262, 112, 22, 10)} fill={u(p, 'gold')} stroke={u(p, 'gold')} strokeWidth="5" strokeLinejoin="round" />
        <path d="M252 106l5-8" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" opacity="0.8" />
      </g>
      {/* done seal */}
      <g className="mp-il-float" style={delay(2)}>
        <circle cx="338" cy="108" r="21" fill={u(p, 'ok')} />
        <circle cx="338" cy="108" r="21" stroke="#fff" strokeOpacity="0.5" strokeWidth="1.5" />
        <path d="M328 108.5l7 7 13-14" stroke="#0d3b33" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <Sparkle x={196} y={120} r={12} fill={C.cream} pop />
      <Sparkle x={148} y={196} r={8} fill={C.gold} d={0.7} pop />
      <Sparkle x={356} y={176} r={9} fill={C.cream} d={1.3} pop />
      <Sparkle x={318} y={60} r={6} fill={C.gold} d={1.9} pop />
      <Sparkle x={214} y={72} r={6} fill={C.rose} d={0.4} pop />
    </Spot>
  );
}

/** Tunnel settings: a wormhole carrying pies from the bakery out to the world. */
export function TunnelWormhole(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  const travel = (tx: number, ty: number, d: number): CSSProperties => ({ ...delay(d), '--mp-il-tx': `${tx}px`, '--mp-il-ty': `${ty}px` }) as CSSProperties;
  const ring = 'translate(262 160) rotate(16) scale(0.5 1)';
  return (
    <Spot
      p={p}
      name="tunnel-wormhole"
      {...props}
      back={
        <>
          <circle cx="262" cy="160" r="100" fill={u(p, 'glow')} className="mp-il-pulse" />
          <circle cx="366" cy="118" r="52" fill={u(p, 'glow')} opacity="0.7" />
        </>
      }
      defs={
        <>
          <radialGradient id={`${p}hole`}>
            <stop offset="0" stopColor="var(--mp-il-05041a, #05041a)" />
            <stop offset="0.6" stopColor="var(--mp-il-1b1560, #1b1560)" />
            <stop offset="1" stopColor="var(--mp-il-6552e6, #6552e6)" />
          </radialGradient>
          <radialGradient id={`${p}earth`} cx="0.35" cy="0.3" r="0.8">
            <stop offset="0" stopColor="#a5dcff" />
            <stop offset="1" stopColor="#3564d8" />
          </radialGradient>
          <linearGradient id={`${p}ring`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#6ee7c8" />
            <stop offset="0.5" stopColor="#7cc4ff" />
            <stop offset="1" stopColor="#c79bff" />
          </linearGradient>
          <clipPath id={`${p}ec`}>
            <circle cx="366" cy="118" r="36" />
          </clipPath>
        </>
      }
    >
      {/* the world */}
      <circle cx="366" cy="118" r="36" fill={u(p, 'earth')} />
      <g clipPath={u(p, 'ec')}>
        <g fill={C.mint} opacity="0.9">
          <path d="M338 96c8-8 20-10 26-4 4 5-2 9-8 12-5 3-4 10-11 11-7 0-11-11-7-19z" />
          <path d="M372 122c8-4 18-2 22 5 3 7-3 14-10 18-8 4-14-2-15-9-1-6-1-11 3-14z" />
          <path d="M384 88c6-2 12 0 16 5l-6 7c-5 1-11-2-12-6z" />
        </g>
        <path d="M366 82a36 36 0 0 1 0 72a48 48 0 0 0 0-72z" fill="var(--mp-il-1b1845, #1b1845)" opacity="0.3" />
      </g>
      <path d="M342 100a30 30 0 0 1 14-12" stroke="#fff" strokeOpacity="0.7" strokeWidth="3" strokeLinecap="round" />
      {/* asteroid and bakery */}
      <g transform="translate(22 0)">
      <path d="M72 226c4-12 22-20 54-20 34 0 58 6 66 18 6 10-4 24-22 32-22 9-56 9-78-2-16-8-24-18-20-28z" fill={u(p, 'gnd')} />
      <path d="M74 224c6-11 22-18 52-18 34 0 56 6 65 17" stroke="var(--mp-il-8f85e8, #8f85e8)" strokeOpacity="0.8" strokeWidth="2" strokeLinecap="round" />
      <g fill="var(--mp-il-1d1950, #1d1950)" opacity="0.5">
        <ellipse cx="104" cy="240" rx="10" ry="4" />
        <ellipse cx="152" cy="250" rx="13" ry="4" />
        <ellipse cx="170" cy="232" rx="6" ry="2.5" />
      </g>
      <Bakery p={p} x={126} y={212} s={0.68} />
      </g>
      {/* wormhole: far rim, throat, route, near rim */}
      <g transform={ring}>
        <circle r="64" fill={u(p, 'hole')} />
        <path d="M0-64A64 64 0 0 0 0 64" stroke={u(p, 'ring')} strokeWidth="9" strokeLinecap="round" />
        <g className="mp-il-orbit" style={dur(18)}>
          <circle r="48" stroke={C.ice} strokeOpacity="0.55" strokeWidth="3" strokeDasharray="20 18" strokeLinecap="round" />
        </g>
        <g className="mp-il-orbit-rev" style={dur(12)}>
          <circle r="31" stroke={C.orchid} strokeOpacity="0.6" strokeWidth="3" strokeDasharray="10 14" strokeLinecap="round" />
        </g>
        <circle r="14" stroke={C.mint} strokeOpacity="0.5" strokeWidth="2.5" />
      </g>
      <path d="M200 190C226 182 244 168 262 160S306 140 330 130" stroke={C.cream} strokeOpacity="0.75" strokeWidth="2.5" strokeDasharray="1 9" strokeLinecap="round" />
      {[0, 3].map((d) => (
        <g key={d} className="mp-il-travel" style={travel(124, -56, d)}>
          <circle cx="206" cy="187" r="8" fill={u(p, 'pie')} />
          <rect x="197" y="185" width="18" height="4.5" rx="2.2" fill={C.cream} />
        </g>
      ))}
      <g transform={ring}>
        <path d="M0-64A64 64 0 0 1 0 64" stroke={u(p, 'ring')} strokeWidth="9" strokeLinecap="round" />
        <path d="M6-63A64 64 0 0 1 40-50" stroke="#fff" strokeOpacity="0.8" strokeWidth="3" strokeLinecap="round" />
      </g>
      <Sparkle x={290} y={66} r={8} fill={C.gold} />
      <Sparkle x={216} y={258} r={6} fill={C.mint} d={1.2} />
      <Sparkle x={340} y={212} r={7} fill={C.cream} d={2.1} />
    </Spot>
  );
}
