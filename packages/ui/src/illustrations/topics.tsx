/*
 * Topic spot scenes (480x320): one per studio and area, for empty states such as "no songs yet" or "no sessions".
 * Same frame, light and cast as empties.tsx; night colours go through --mp-il-* (see paint.ts).
 */
import type { ReactElement } from 'react';
import { C, MoonPie, PieSide, Sparkle, Spot, delay, u, useIllusId, type IllustrationProps } from './shared';

const SHADOW = 'var(--mp-il-07061a, #07061a)';
const DEEP = 'var(--mp-il-1d1950, #1d1950)';
const INK = 'var(--mp-il-2b2566, #2b2566)';
const DUSK = 'var(--mp-il-3d3688, #3d3688)';
const SLATE = 'var(--mp-il-4a418f, #4a418f)';
const SIDE = 'var(--mp-il-6a5fc0, #6a5fc0)';
const RIM = 'var(--mp-il-8f85e8, #8f85e8)';
const WIRE = 'var(--mp-il-8177c9, #8177c9)';

/** An eighth note, head at (x, y). */
function Note({ x, y, fill, s = 1, d = 0 }: { x: number; y: number; fill: string; s?: number; d?: number }): ReactElement {
  return (
    <g className="mp-il-float" style={delay(d)}>
      <g transform={`translate(${x} ${y}) scale(${s})`}>
        <ellipse cx="0" cy="0" rx="8" ry="6" transform="rotate(-22)" fill={fill} />
        <path d="M7 -2V-32c7 2 13 8 12 17" stroke={fill} strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" />
      </g>
    </g>
  );
}

/** A toothed gear centred on (0, 0). */
function gearPath(outer: number, inner: number, teeth: number): string {
  const pts: string[] = [];
  const step = (Math.PI * 2) / teeth;
  for (let i = 0; i < teeth; i++) {
    const a = i * step;
    const corners = [
      [inner, a - step * 0.5],
      [inner, a - step * 0.28],
      [outer, a - step * 0.18],
      [outer, a + step * 0.18],
      [inner, a + step * 0.28],
    ] as const;
    for (const [r, t] of corners) pts.push(`${(r * Math.cos(t)).toFixed(1)} ${(r * Math.sin(t)).toFixed(1)}`);
  }
  return `M${pts.join('L')}Z`;
}

/** Music: the moon-pie spinning as a record, a tone arm and floating notes. */
export function EmptyMusic(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-music" {...props} back={<circle cx="236" cy="160" r="122" fill={u(p, 'glow')} className="mp-il-pulse" />}>
      <ellipse cx="236" cy="258" rx="96" ry="8" fill={SHADOW} opacity="0.35" />
      <circle cx="236" cy="164" r="84" fill={DEEP} />
      <circle cx="236" cy="164" r="84" stroke={RIM} strokeOpacity="0.7" strokeWidth="2.5" />
      <g stroke={WIRE} strokeOpacity="0.45" strokeWidth="1.4">
        <circle cx="236" cy="164" r="72" />
        <circle cx="236" cy="164" r="62" />
        <circle cx="236" cy="164" r="52" />
        <circle cx="236" cy="164" r="42" />
      </g>
      <path d="M180 112a76 76 0 0 1 46-26" stroke="#fff" strokeOpacity="0.32" strokeWidth="5" strokeLinecap="round" />
      <path d="M296 214a76 76 0 0 1-34 26" stroke="#fff" strokeOpacity="0.16" strokeWidth="4" strokeLinecap="round" />
      <circle cx="236" cy="164" r="31" fill={u(p, 'gold')} />
      <g className="mp-il-spin">
        <MoonPie p={p} x={236} y={164} r={21} />
      </g>
      <circle cx="236" cy="164" r="3.2" fill={C.cream} />
      {/* tone arm */}
      <circle cx="338" cy="84" r="13" fill={u(p, 'metal')} />
      <circle cx="338" cy="84" r="5" fill={SLATE} />
      <path d="M338 84L326 150L292 186" stroke={u(p, 'metal')} strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="276" y="180" width="22" height="13" rx="4" transform="rotate(-40 287 186)" fill={C.rose} />
      <Note x={372} y={168} fill={C.gold} />
      <Note x={128} y={110} fill={C.mint} s={0.8} d={1.6} />
      <Note x={150} y={236} fill={C.violet} s={0.7} d={3} />
      <Sparkle x={378} y={226} r={7} fill={C.cream} d={0.8} />
      <Sparkle x={182} y={66} r={6} fill={C.gold} d={2.2} />
    </Spot>
  );
}

/** Voice: a studio microphone with sound rings. */
export function EmptyVoice(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-voice" ground {...props} back={<circle cx="240" cy="132" r="110" fill={u(p, 'glow')} />}>
      <MoonPie p={p} x={132} y={96} r={19} />
      <g className="mp-il-pulse">
        <path d="M176 92a74 74 0 0 0 0 86M150 72a106 106 0 0 0 0 126" stroke={C.violet} strokeWidth="4" strokeLinecap="round" opacity="0.75" />
        <path d="M304 92a74 74 0 0 1 0 86M330 72a106 106 0 0 1 0 126" stroke={C.gold} strokeWidth="4" strokeLinecap="round" opacity="0.75" />
      </g>
      <ellipse cx="240" cy="250" rx="58" ry="7" fill={SHADOW} opacity="0.4" />
      <path d="M240 186v52" stroke={u(p, 'metal')} strokeWidth="7" strokeLinecap="round" />
      <ellipse cx="240" cy="242" rx="42" ry="9" fill={u(p, 'vio')} />
      <path d="M200 120v14a40 40 0 0 0 80 0v-14" stroke={u(p, 'metal')} strokeWidth="6" strokeLinecap="round" />
      <g className="mp-il-float">
        <rect x="212" y="62" width="56" height="100" rx="28" fill={u(p, 'metal')} />
        <rect x="244" y="62" width="24" height="100" rx="12" fill={SIDE} opacity="0.25" />
        <g stroke={WIRE} strokeWidth="2" strokeLinecap="round" opacity="0.7">
          <path d="M222 82h36M218 94h44M218 106h44M218 118h44" />
          <path d="M228 70v42M240 66v46M252 70v42" />
        </g>
        <rect x="210" y="126" width="60" height="9" rx="4.5" fill={u(p, 'gold')} />
        <path d="M222 72a22 22 0 0 1 10-6" stroke="#fff" strokeWidth="3" strokeLinecap="round" opacity="0.85" />
      </g>
      <Sparkle x={344} y={60} r={8} fill={C.cream} d={1} />
      <Sparkle x={366} y={212} r={6} fill={C.mint} d={2} />
      <Sparkle x={118} y={208} r={5} fill={C.rose} d={0.4} />
    </Spot>
  );
}

/** 3D: an isometric cube with its vertices picked out, a gizmo and the pie in orbit. */
export function Empty3d(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  const verts: [number, number][] = [[240, 96], [304, 128], [240, 160], [176, 128], [176, 200], [240, 232], [304, 200]];
  return (
    <Spot p={p} name="empty-3d" ground {...props} back={<circle cx="240" cy="160" r="116" fill={u(p, 'glow')} />}>
      <ellipse cx="240" cy="246" rx="82" ry="8" fill={SHADOW} opacity="0.4" />
      <ellipse cx="240" cy="166" rx="128" ry="36" transform="rotate(-10 240 166)" stroke={C.gold} strokeWidth="2" strokeDasharray="4 7" opacity="0.7" />
      <g className="mp-il-float">
        <path d="M240 96L304 128L240 160L176 128Z" fill="var(--mp-il-b9acff, #b9acff)" />
        <path d="M176 128L240 160V232L176 200Z" fill={u(p, 'vio')} />
        <path d="M240 160L304 128V200L240 232Z" fill={SLATE} />
        <path d="M240 96L304 128L240 160L176 128ZM240 160V232M176 128V200L240 232L304 200V128" stroke={C.cream} strokeOpacity="0.55" strokeWidth="2" strokeLinejoin="round" />
        <path d="M176 200L240 168L304 200M240 96V168" stroke={C.cream} strokeOpacity="0.28" strokeWidth="1.5" strokeDasharray="3 5" />
        <path d="M212 124l28-14 28 14" stroke="#fff" strokeOpacity="0.5" strokeWidth="2.5" strokeLinecap="round" />
        {verts.map(([x, y], i) => (
          <rect key={i} x={x - 3.5} y={y - 3.5} width="7" height="7" rx="1.5" fill={C.cream} stroke={SLATE} strokeWidth="1.2" />
        ))}
      </g>
      <g className="mp-il-bob">
        <MoonPie p={p} x={358} y={112} r={20} />
      </g>
      {/* axis gizmo */}
      <g strokeWidth="3.4" strokeLinecap="round">
        <path d="M126 236h30" stroke={C.rose} />
        <path d="M126 236v-30" stroke={C.mint} />
        <path d="M126 236l-16 12" stroke={C.ice} />
      </g>
      <circle cx="158" cy="236" r="3.6" fill={C.rose} />
      <circle cx="126" cy="204" r="3.6" fill={C.mint} />
      <circle cx="108" cy="249" r="3.6" fill={C.ice} />
      <Sparkle x={152} y={84} r={7} fill={C.cream} d={1.3} />
      <Sparkle x={362} y={210} r={6} fill={C.gold} d={2.4} />
    </Spot>
  );
}

/** Video: a clapperboard snapping open over a curling film strip. */
export function EmptyVideo(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  const strip = 'M96 236C170 250 214 200 250 150S330 70 396 96';
  return (
    <Spot
      p={p}
      name="empty-video"
      {...props}
      back={
        <>
          <circle cx="250" cy="170" r="118" fill={u(p, 'warm')} opacity="0.55" />
          <path d={strip} stroke={DUSK} strokeWidth="30" strokeLinecap="round" />
          <path d={strip} stroke={C.cream} strokeOpacity="0.16" strokeWidth="16" strokeDasharray="16 7" />
          <path d={strip} transform="translate(0 -11)" stroke={C.cream} strokeOpacity="0.55" strokeWidth="3.5" strokeDasharray="3 7" />
          <path d={strip} transform="translate(0 11)" stroke={C.cream} strokeOpacity="0.55" strokeWidth="3.5" strokeDasharray="3 7" />
        </>
      }
    >
      <ellipse cx="252" cy="250" rx="86" ry="8" fill={SHADOW} opacity="0.4" />
      <rect x="176" y="140" width="152" height="100" rx="12" fill={u(p, 'choc')} />
      <rect x="176" y="140" width="152" height="100" rx="12" stroke={C.chocHi} strokeOpacity="0.6" strokeWidth="2" />
      <path d="M194 172h62M194 192h92M194 212h46" stroke={C.cream} strokeWidth="4.5" strokeLinecap="round" opacity="0.75" />
      <circle cx="298" cy="208" r="17" fill={u(p, 'gold')} />
      <path d="M293 199v18l14-9z" fill={C.chocDeep} />
      {/* fixed bar */}
      <rect x="176" y="122" width="152" height="20" rx="5" fill={C.cream} />
      <path d="M196 122h18l-12 20h-18zM236 122h18l-12 20h-18zM276 122h18l-12 20h-18zM316 122h12v4l-10 16h-16z" fill={C.chocDeep} />
      {/* clapper */}
      <g className="mp-il-sway" style={{ transformOrigin: '0% 100%' }}>
        <g transform="rotate(-16 178 118)">
          <rect x="176" y="98" width="152" height="20" rx="5" fill={C.cream} />
          <path d="M184 98h18l-12 20h-14zM224 98h18l-12 20h-18zM264 98h18l-12 20h-18zM304 98h18l-12 20h-18z" fill={C.chocDeep} />
        </g>
      </g>
      <circle cx="180" cy="120" r="5" fill={u(p, 'metal')} />
      <Sparkle x={360} y={168} r={8} fill={C.gold} d={0.6} />
      <Sparkle x={140} y={112} r={7} fill={C.cream} d={1.8} />
      <Sparkle x={346} y={238} r={5} fill={C.rose} d={2.6} />
    </Spot>
  );
}

/** Image: a framed night scene on an easel, with a palette and a brush. */
export function EmptyImage(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="empty-image"
      ground
      {...props}
      back={<circle cx="240" cy="148" r="112" fill={u(p, 'glow')} />}
      defs={
        <clipPath id={`${p}canvas`}>
          <rect x="172" y="96" width="136" height="100" rx="6" />
        </clipPath>
      }
    >
      <ellipse cx="240" cy="256" rx="84" ry="7" fill={SHADOW} opacity="0.4" />
      <path d="M240 70L182 254M240 70L298 254" stroke={u(p, 'choc')} strokeWidth="7" strokeLinecap="round" />
      <path d="M240 84V246" stroke={C.chocDeep} strokeWidth="5" strokeLinecap="round" />
      <g className="mp-il-float">
        <rect x="166" y="90" width="148" height="112" rx="10" fill={u(p, 'gold')} />
        <g clipPath={u(p, 'canvas')}>
          <rect x="172" y="96" width="136" height="100" fill={u(p, 'sky')} />
          <circle cx="280" cy="122" r="13" fill={C.cream} />
          <circle cx="280" cy="122" r="24" fill={u(p, 'warm')} opacity="0.6" />
          <g fill={C.cream}>
            <circle cx="194" cy="112" r="1.4" />
            <circle cx="226" cy="106" r="1.1" />
            <circle cx="248" cy="126" r="1.2" />
          </g>
          <path d="M172 196L208 146L232 170L262 134L308 196Z" fill={u(p, 'vio')} />
          <path d="M172 196L200 172L222 186L248 164L282 196Z" fill={SLATE} />
          <path d="M262 134L270 145L262 143L256 148Z" fill={C.cream} opacity="0.85" />
        </g>
        <path d="M176 100h44" stroke="#fff" strokeOpacity="0.35" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      <rect x="158" y="200" width="164" height="9" rx="4.5" fill={u(p, 'choc')} />
      {/* palette */}
      <g transform="translate(118 222) rotate(-12)">
        <path d="M-30 0c0-14 14-22 32-22s30 8 30 20c0 9-9 10-14 9-6-1-9 4-5 9 3 5-2 9-12 9-18 0-31-11-31-25z" fill={u(p, 'mal')} />
        <circle cx="-14" cy="-8" r="4.5" fill={C.rose} />
        <circle cx="2" cy="-13" r="4.5" fill={C.gold} />
        <circle cx="16" cy="-9" r="4.5" fill={C.mint} />
        <circle cx="-16" cy="8" r="4.5" fill={C.ice} />
      </g>
      {/* brush */}
      <g transform="translate(352 186) rotate(30)">
        <rect x="-4" y="-6" width="8" height="58" rx="4" fill={C.rose} />
        <rect x="-5" y="-18" width="10" height="14" rx="2" fill={u(p, 'metal')} />
        <path d="M-5-18c0-10 3-16 5-22 2 6 5 12 5 22z" fill={u(p, 'gold')} />
      </g>
      <Sparkle x={366} y={104} r={8} fill={C.cream} d={0.9} />
      <Sparkle x={132} y={98} r={6} fill={C.gold} d={2.1} />
    </Spot>
  );
}

/** Agents: a little robot holding out a moon-pie, waiting for its first task. */
export function EmptyAgents(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-agents" ground {...props} back={<circle cx="248" cy="150" r="116" fill={u(p, 'glow')} />}>
      <MoonPie p={p} x={136} y={92} r={18} />
      <ellipse cx="248" cy="250" rx="70" ry="7" fill={SHADOW} opacity="0.4" />
      <g className="mp-il-bob">
        {/* antenna */}
        <path d="M248 88V66" stroke={u(p, 'metal')} strokeWidth="4" strokeLinecap="round" />
        <Sparkle x={248} y={58} r={9} fill={C.gold} />
        {/* arms */}
        <path d="M204 176c-14 6-22 18-24 32" stroke={u(p, 'metal')} strokeWidth="11" strokeLinecap="round" />
        <path d="M292 176c14 2 26 8 34 16" stroke={u(p, 'metal')} strokeWidth="11" strokeLinecap="round" />
        <PieSide p={p} x={340} y={182} s={0.62} rot={-8} />
        {/* body */}
        <rect x="202" y="150" width="92" height="80" rx="22" fill={u(p, 'metal')} />
        <rect x="256" y="150" width="38" height="80" rx="19" fill={SIDE} opacity="0.22" />
        <circle cx="248" cy="186" r="12" fill={u(p, 'gold')} />
        <path d="M242 186h12M248 180v12" stroke={C.chocDeep} strokeWidth="2.6" strokeLinecap="round" />
        <path d="M222 212h52" stroke={WIRE} strokeWidth="3" strokeLinecap="round" opacity="0.6" />
        {/* head */}
        <rect x="194" y="86" width="108" height="68" rx="26" fill={u(p, 'metal')} />
        <rect x="208" y="100" width="80" height="40" rx="18" fill={INK} />
        <g fill={C.ice} className="mp-il-pulse">
          <rect x="226" y="111" width="11" height="17" rx="5.5" />
          <rect x="259" y="111" width="11" height="17" rx="5.5" />
        </g>
        <path d="M204 104a22 22 0 0 1 14-12" stroke="#fff" strokeWidth="3" strokeLinecap="round" opacity="0.85" />
        <rect x="186" y="110" width="10" height="22" rx="5" fill={C.rose} />
        <rect x="300" y="110" width="10" height="22" rx="5" fill={C.rose} />
      </g>
      <Sparkle x={362} y={92} r={7} fill={C.cream} d={1.4} />
      <Sparkle x={150} y={214} r={6} fill={C.mint} d={2.6} />
    </Spot>
  );
}

/** Tools and settings: turning gears, a wrench and a row of sliders. */
export function EmptyTools(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="empty-tools"
      ground
      {...props}
      back={<circle cx="226" cy="150" r="112" fill={u(p, 'glow')} />}
      defs={
        <mask id={`${p}jaw`} maskUnits="userSpaceOnUse" x="-40" y="-40" width="80" height="160">
          <rect x="-40" y="-40" width="80" height="160" fill="#fff" />
          <rect x="-7" y="-34" width="14" height="26" rx="2" fill="#000" />
        </mask>
      }
    >
      <ellipse cx="238" cy="252" rx="104" ry="8" fill={SHADOW} opacity="0.4" />
      <g transform="translate(208 144)">
        <g className="mp-il-orbit">
          <path d={gearPath(62, 50, 12)} fill={u(p, 'vio')} />
          <circle r="22" fill="var(--mp-il-1b1845, #1b1845)" />
          <circle r="22" stroke={C.cream} strokeOpacity="0.4" strokeWidth="2" />
        </g>
      </g>
      <g transform="translate(300 98)">
        <g className="mp-il-orbit-rev">
          <path d={gearPath(32, 24, 8)} fill={u(p, 'gold')} />
          <circle r="10" fill={C.chocDeep} />
        </g>
      </g>
      <path d="M172 104a56 56 0 0 1 34-20" stroke="#fff" strokeOpacity="0.4" strokeWidth="4" strokeLinecap="round" />
      {/* wrench */}
      <g transform="translate(262 150) rotate(-38)">
        <g mask={`url(#${p}jaw)`}>
          <circle cx="0" cy="-12" r="22" fill={u(p, 'metal')} />
          <rect x="-8" y="0" width="16" height="104" rx="8" fill={u(p, 'metal')} />
        </g>
        <rect x="-2" y="18" width="4" height="70" rx="2" fill={SIDE} opacity="0.35" />
      </g>
      {/* sliders */}
      <g strokeLinecap="round">
        <path d="M120 206h64M120 224h64M120 242h64" stroke={WIRE} strokeWidth="4" opacity="0.7" />
        <circle cx="166" cy="206" r="6.5" fill={C.gold} />
        <circle cx="134" cy="224" r="6.5" fill={C.mint} />
        <circle cx="152" cy="242" r="6.5" fill={C.rose} />
      </g>
      <Sparkle x={358} y={190} r={8} fill={C.cream} d={1.1} />
      <Sparkle x={134} y={86} r={6} fill={C.gold} d={2.3} />
    </Spot>
  );
}

/** Sessions: a stack of terminal windows with a blinking cursor. */
export function EmptySessions(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-sessions" {...props} back={<circle cx="250" cy="160" r="118" fill={u(p, 'glow')} />}>
      <MoonPie p={p} x={128} y={92} r={18} />
      <ellipse cx="252" cy="256" rx="98" ry="8" fill={SHADOW} opacity="0.35" />
      <g className="mp-il-float" style={delay(1.5)}>
        <rect x="204" y="66" width="172" height="112" rx="14" fill={DUSK} />
        <rect x="204" y="66" width="172" height="112" rx="14" stroke={RIM} strokeOpacity="0.4" strokeWidth="1.5" />
        <path d="M222 82h28" stroke={C.cream} strokeWidth="4" strokeLinecap="round" opacity="0.35" />
      </g>
      <g className="mp-il-float">
        <rect x="146" y="112" width="200" height="130" rx="14" fill={DEEP} />
        <path d="M146 126a14 14 0 0 1 14-14h172a14 14 0 0 1 14 14v12H146z" fill={INK} />
        <rect x="146" y="112" width="200" height="130" rx="14" stroke={RIM} strokeOpacity="0.65" strokeWidth="2" />
        <circle cx="164" cy="126" r="4.5" fill={C.rose} />
        <circle cx="180" cy="126" r="4.5" fill={C.gold} />
        <circle cx="196" cy="126" r="4.5" fill={C.mint} />
        <path d="M166 162l12 9-12 9" stroke={C.gold} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        <rect x="188" y="161" width="12" height="20" rx="2" fill={C.cream} className="mp-il-blink" />
        <path d="M166 202h96M166 220h60" stroke={WIRE} strokeWidth="4" strokeLinecap="round" opacity="0.55" />
      </g>
      <Sparkle x={370} y={214} r={8} fill={C.gold} d={0.7} />
      <Sparkle x={124} y={196} r={6} fill={C.cream} d={1.9} />
      <Sparkle x={390} y={90} r={5} fill={C.mint} d={2.8} />
    </Spot>
  );
}
