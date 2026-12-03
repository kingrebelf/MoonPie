/* Empty-state spot scenes (480x320). */
import type { ReactElement } from 'react';
import { C, Cloud, MoonPie, Rocket, Sparkle, Spot, delay, sparkPath, starPoints, u, useIllusId, type IllustrationProps } from './shared';

/** Empty chat: a marshmallow speech cloud waiting for the first message. */
export function EmptyChat(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-chat" {...props} back={<circle cx="232" cy="160" r="120" fill={u(p, 'glow')} />}>
      <MoonPie p={p} x={124} y={92} r={21} />
      <g className="mp-il-float" style={delay(2)}>
        <path d="M306 74h52a14 14 0 0 1 14 14v22a14 14 0 0 1-14 14h-6l4 16-20-16h-30a14 14 0 0 1-14-14V88a14 14 0 0 1 14-14z" fill={u(p, 'vio')} />
        <path d="M310 92h44M310 106h28" stroke={C.cream} strokeWidth="4" strokeLinecap="round" opacity="0.8" />
      </g>
      <g className="mp-il-float">
        <ellipse cx="226" cy="252" rx="70" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.35" />
        <path d="M150 198a34 34 0 0 1-6-66a46 46 0 0 1 84-22a38 38 0 0 1 68 22a32 32 0 0 1 6 62c-3 2.5-6 4-10 4h-90l-30 26 6-26z" fill={u(p, 'mal')} />
        <path d="M150 198a34 34 0 0 1-26-27c22 13 44 15 70 15h72c24 0 44-6 58-22a32 32 0 0 1-22 30c-3 2.5-6 4-10 4h-90l-30 26 6-26z" fill="var(--mp-il-d8bfe9, #d8bfe9)" opacity="0.45" />
        <path d="M134 150a26 26 0 0 1 17-14M172 106a34 34 0 0 1 26-8" stroke="#fff" strokeWidth="4" strokeLinecap="round" opacity="0.9" />
        <Sparkle x={186} y={156} r={12} fill={C.violetDeep} pop />
        <Sparkle x={226} y={156} r={12} fill={C.goldDeep} d={0.5} pop />
        <Sparkle x={266} y={156} r={12} fill={C.violetDeep} d={1} pop />
      </g>
      <circle cx="322" cy="222" r="7" fill={u(p, 'mal')} />
      <circle cx="340" cy="240" r="4" fill={u(p, 'mal')} opacity="0.85" />
      <Sparkle x={356} y={176} r={7} fill={C.gold} d={1.2} />
      <Sparkle x={150} y={236} r={5} fill={C.mint} d={2.1} />
    </Spot>
  );
}

/** Empty queue: a bare cooling rack under the moon. */
export function EmptyQueue(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  const wires = [1, 2, 3, 4, 5, 6, 7];
  return (
    <Spot
      p={p}
      name="empty-queue"
      ground
      {...props}
      back={
        <>
          <circle cx="322" cy="98" r="74" fill={u(p, 'glow')} className="mp-il-pulse" />
          <Cloud p={p} x={150} y={104} s={0.62} far />
        </>
      }
    >
      <MoonPie p={p} x={322} y={98} r={34} />
      <ellipse cx="248" cy="246" rx="112" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
      {/* back legs */}
      <path d="M170 200v34M326 200v34" stroke="var(--mp-il-8177c9, #8177c9)" strokeWidth="4" strokeLinecap="round" />
      {/* rack top */}
      <path d="M166 194h164l24 30H142z" fill="#fff" fillOpacity="0.07" />
      <g stroke={C.metal} strokeWidth="1.8" strokeLinecap="round" opacity="0.85">
        {wires.map((i) => (
          <path key={i} d={`M${166 + i * 20.5} 194L${142 + i * 26.5} 224`} />
        ))}
      </g>
      <path d="M166 194h164l24 30H142z" stroke={u(p, 'metal')} strokeWidth="4" strokeLinejoin="round" />
      <path d="M148 226v18M348 226v20" stroke={u(p, 'metal')} strokeWidth="4.5" strokeLinecap="round" />
      {/* where the pies would be */}
      <g stroke={C.cream} strokeWidth="1.8" strokeDasharray="3 5" strokeLinecap="round" opacity="0.6">
        <ellipse cx="192" cy="209" rx="21" ry="6.5" />
        <ellipse cx="248" cy="209" rx="21" ry="6.5" />
        <ellipse cx="304" cy="209" rx="21" ry="6.5" />
      </g>
      <g fill={C.choc}>
        <circle cx="238" cy="212" r="2" />
        <circle cx="255" cy="206" r="1.5" />
        <circle cx="246" cy="208" r="1.2" />
      </g>
      <Sparkle x={248} y={160} r={9} fill={C.gold} />
      <Sparkle x={206} y={138} r={5} fill={C.cream} d={1.6} />
    </Spot>
  );
}

/** Empty projects: a workbench with a rolling pin, cookie cutters and a rocket blueprint. */
export function EmptyProjects(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot
      p={p}
      name="empty-projects"
      ground
      flip
      {...props}
      defs={
        <linearGradient id={`${p}bp`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4f86e8" />
          <stop offset="1" stopColor="#2c4fb0" />
        </linearGradient>
      }
    >
      {/* blueprint */}
      <g className="mp-il-float">
        <g transform="rotate(-5 236 106)">
          <rect x="158" y="52" width="160" height="106" rx="7" fill={u(p, 'bp')} />
          <path d="M158 78.5h160M158 105h160M158 131.5h160M198 52v106M238 52v106M278 52v106" stroke="#fff" strokeOpacity="0.14" />
          <g stroke={C.cream} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M238 66c9 9 13 21 13 34v26h-26v-26c0-13 4-25 13-34z" />
            <path d="M225 108c-9 5-12 13-11 22l11-7M251 108c9 5 12 13 11 22l-11-7" />
            <circle cx="238" cy="96" r="5.5" />
            <path d="M232 132v10M238 132v14M244 132v10" strokeDasharray="1 4" />
          </g>
          <g stroke={C.ice} strokeWidth="1.2" strokeLinecap="round" opacity="0.9">
            <path d="M276 66v60M272 66h8M272 126h8M178 140h34M178 136v8M212 136v8" />
            <path d="M174 70h26M174 78h18" strokeWidth="2.4" opacity="0.7" />
          </g>
          <circle cx="238" cy="56" r="4.5" fill={u(p, 'gold')} />
        </g>
      </g>
      {/* bench */}
      <ellipse cx="240" cy="246" rx="116" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
      <path d="M152 194l-10 50h13l9-50zM328 194l10 50h-13l-9-50z" fill="#b0702f" />
      <path d="M150 224h180" stroke="#b0702f" strokeWidth="6" strokeLinecap="round" />
      <rect x="124" y="180" width="232" height="16" rx="6" fill={u(p, 'gold')} />
      <rect x="124" y="190" width="232" height="6" rx="3" fill="#b0702f" opacity="0.55" />
      <path d="M134 184.5h150" stroke="#fff" strokeOpacity="0.5" strokeWidth="2" strokeLinecap="round" />
      {/* rolling pin */}
      <g transform="rotate(-7 196 168)">
        <rect x="150" y="164" width="92" height="8" rx="4" fill={C.choc} />
        <rect x="166" y="158" width="60" height="20" rx="10" fill={u(p, 'mal')} />
        <rect x="166" y="170" width="60" height="8" rx="4" fill="var(--mp-il-d8bfe9, #d8bfe9)" opacity="0.45" />
        <path d="M176 163h34" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      {/* cookie cutters and a cut-out star */}
      <polygon points={starPoints(282, 166, 16, 7.5)} fill="#fff" fillOpacity="0.08" stroke={u(p, 'metal')} strokeWidth="3.5" strokeLinejoin="round" />
      <ellipse cx="326" cy="172" rx="14" ry="7" fill="#fff" fillOpacity="0.08" stroke={u(p, 'metal')} strokeWidth="3.5" />
      <polygon points={starPoints(252, 172, 8, 3.8)} fill={u(p, 'mal')} stroke={u(p, 'mal')} strokeWidth="2" strokeLinejoin="round" />
      <Sparkle x={352} y={110} r={8} fill={C.gold} d={0.8} />
      <Sparkle x={128} y={150} r={5} fill={C.mint} d={2} />
    </Spot>
  );
}

function Frame({ p, w, h, paint, children }: { p: string; w: number; h: number; paint: string; children?: ReactElement }): ReactElement {
  return (
    <>
      <rect x={-w / 2} y={-h / 2} width={w} height={h} rx="9" fill={paint} />
      <rect x={-w / 2} y={h / 2 - 12} width={w} height="12" rx="6" fill="var(--mp-il-3d2f9c, #3d2f9c)" opacity="0.18" />
      <rect x={-w / 2 + 11} y={-h / 2 + 11} width={w - 22} height={h - 22} rx="4" fill="var(--mp-il-100e2e, #100e2e)" />
      <rect x={-w / 2 + 11} y={-h / 2 + 11} width={w - 22} height={h - 22} rx="4" stroke="var(--mp-il-07061a, #07061a)" strokeOpacity="0.5" strokeWidth="2" />
      <path d={`M${-w / 2 + 8} ${-h / 2 + 5}h${w * 0.4}`} stroke="#fff" strokeOpacity="0.65" strokeWidth="2.5" strokeLinecap="round" />
      {children}
      <rect x={-w / 2 + 11} y={-h / 2 + 11} width={w - 22} height={h - 22} rx="4" fill={u(p, 'glow')} opacity="0.35" />
    </>
  );
}

/** Empty gallery: picture frames drifting in space, nothing in them yet. */
export function EmptyGallery(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-gallery" {...props} back={<circle cx="220" cy="160" r="120" fill={u(p, 'glow')} opacity="0.8" />}>
      <MoonPie p={p} x={136} y={78} r={15} />
      <g className="mp-il-float" style={delay(1.5)}>
        <g transform="translate(322 104) rotate(9)">
          <Frame p={p} w={96} h={78} paint={u(p, 'mal')}>
            <path d="M-30 20l16-18 12 12 8-8 22 16" stroke={C.cream} strokeOpacity="0.55" strokeWidth="1.8" strokeDasharray="3 4" strokeLinecap="round" strokeLinejoin="round" />
          </Frame>
        </g>
      </g>
      <g className="mp-il-float" style={delay(3.4)}>
        <g transform="translate(330 218) rotate(-6)">
          <Frame p={p} w={78} h={64} paint={u(p, 'vio')}>
            <circle r="10" stroke={C.cream} strokeOpacity="0.55" strokeWidth="1.8" strokeDasharray="3 4" />
          </Frame>
        </g>
      </g>
      <g className="mp-il-float">
        <g transform="translate(196 168) rotate(-7)">
          <ellipse cx="6" cy="76" rx="62" ry="6" fill="var(--mp-il-07061a, #07061a)" opacity="0.3" />
          <Frame p={p} w={150} h={116} paint={u(p, 'gold')}>
            <g stroke={C.cream} strokeOpacity="0.6" strokeWidth="2" strokeDasharray="4 5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M-58 38l28-32 20 20 14-14 34 30" />
              <circle cx="30" cy="-18" r="11" />
            </g>
          </Frame>
        </g>
      </g>
      <Sparkle x={262} y={62} r={9} fill={C.gold} />
      <Sparkle x={130} y={236} r={6} fill={C.mint} d={1.1} />
      <Sparkle x={270} y={256} r={5} fill={C.cream} d={2.2} />
      <Sparkle x={376} y={160} r={5} fill={C.rose} d={0.6} />
    </Spot>
  );
}

/** Empty API keys: a key ring with a moon-pie fob and one lonely key. */
export function EmptyKeys(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-keys" flip {...props} back={<circle cx="270" cy="130" r="124" fill={u(p, 'glow')} opacity="0.55" />}>
      <path d={sparkPath(240, 52, 13)} fill={u(p, 'gold')} />
      <g className="mp-il-sway">
        <path d="M240 56v22" stroke={C.metal} strokeWidth="3" strokeLinecap="round" />
        {/* key */}
        <g transform="rotate(-24 262 124)">
          <path fillRule="evenodd" d="M262 104a20 20 0 0 1 8 38.3V216l-8 8-8-8v-12h-9v-10h9v-8h-12v-10h12v-37.7A20 20 0 0 1 262 104zm0 9a8 8 0 1 0 0 16 8 8 0 0 0 0-16z" fill={u(p, 'metal')} />
          <path d="M266 144v72l-4 4" stroke="var(--mp-il-6a5fc0, #6a5fc0)" strokeOpacity="0.4" strokeWidth="3" strokeLinecap="round" />
          <path d="M250 112a14 14 0 0 1 10-4" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
        </g>
        {/* fob chain */}
        <g stroke={u(p, 'gold')} strokeWidth="3">
          <ellipse cx="222" cy="126" rx="4" ry="7" transform="rotate(32 222 126)" />
          <ellipse cx="214" cy="139" rx="4" ry="7" transform="rotate(26 214 139)" />
        </g>
        <MoonPie p={p} x={196} y={192} r={46} />
        <circle cx="208" cy="150" r="5" fill={C.night} stroke={u(p, 'gold')} strokeWidth="3" />
        {/* ring */}
        <circle cx="240" cy="104" r="27" stroke={u(p, 'gold')} strokeWidth="6" />
        <path d="M219 92a24 24 0 0 1 18-12" stroke="#fff" strokeOpacity="0.8" strokeWidth="2" strokeLinecap="round" />
      </g>
      <Sparkle x={336} y={110} r={9} fill={C.cream} d={0.4} />
      <Sparkle x={140} y={112} r={6} fill={C.mint} d={1.7} />
      <Sparkle x={350} y={226} r={6} fill={C.gold} d={2.4} />
    </Spot>
  );
}

/** Empty fleet: a launch pad with small rockets waiting for orders. */
export function EmptyFleet(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-fleet" ground {...props} back={<circle cx="240" cy="200" r="96" fill={u(p, 'glow')} opacity="0.7" />}>
      <MoonPie p={p} x={338} y={84} r={20} />
      {/* gantry */}
      <g stroke="var(--mp-il-8177c9, #8177c9)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <path d="M122 248V118M140 246V118" />
        <path d="M122 232l18-20-18-20 18-20-18-20 18-20-18-12h18" strokeWidth="2" />
        <path d="M140 164h70" />
        <path d="M140 150l22 14" strokeWidth="2" />
      </g>
      <rect x="116" y="110" width="30" height="9" rx="3" fill="var(--mp-il-8177c9, #8177c9)" />
      <circle cx="131" cy="102" r="14" fill={u(p, 'warm')} className="mp-il-blink" />
      <circle cx="131" cy="103" r="5" fill={C.rose} />
      {/* pad */}
      <ellipse cx="240" cy="250" rx="116" ry="7" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
      <path d="M156 232h168l12 14H144z" fill="var(--mp-il-3a3380, #3a3380)" />
      <rect x="152" y="224" width="176" height="10" rx="4" fill="var(--mp-il-7168c9, #7168c9)" />
      <rect x="152" y="224" width="176" height="4" rx="2" fill="var(--mp-il-a79bff, #a79bff)" opacity="0.7" />
      <g fill={C.gold}>
        <path d="M166 236h10l-5 8h-10zM196 236h10l-5 8h-10zM226 236h10l-5 8h-10zM256 236h10l-5 8h-10zM286 236h10l-5 8h-10z" />
      </g>
      <Rocket p={p} x={184} y={203} s={1.05} flame={false} trim={C.mint} />
      <Rocket p={p} x={300} y={203} s={1.05} flame={false} trim={C.gold} />
      <Rocket p={p} x={242} y={188} s={1.75} flame={false} />
      <g fill="var(--mp-il-b9b0f0, #b9b0f0)" className="mp-il-pulse">
        <circle cx="216" cy="222" r="7" />
        <circle cx="270" cy="222" r="8" />
        <circle cx="206" cy="226" r="4" />
        <circle cx="282" cy="226" r="4.5" />
      </g>
      <Sparkle x={196} y={112} r={8} fill={C.gold} />
      <Sparkle x={300} y={146} r={5} fill={C.cream} d={1.8} />
    </Spot>
  );
}

/** Empty search: a telescope trained on a star that is not there yet. */
export function EmptySearch(props: IllustrationProps): ReactElement {
  const p = useIllusId();
  return (
    <Spot p={p} name="empty-search" ground flip {...props} back={<circle cx="338" cy="84" r="46" fill={u(p, 'warm')} opacity="0.6" className="mp-il-pulse" />}>
      <MoonPie p={p} x={132} y={92} r={18} />
      <path d="M276 132l44-34" stroke={C.cream} strokeOpacity="0.4" strokeWidth="2" strokeDasharray="2 7" strokeLinecap="round" />
      <Sparkle x={338} y={84} r={17} fill={u(p, 'gold')} pop />
      <Sparkle x={366} y={118} r={6} fill={C.cream} d={1} />
      <Sparkle x={304} y={62} r={5} fill={C.mint} d={2} />
      <circle cx="372" cy="70" r="2" fill={C.cream} />
      <circle cx="318" cy="118" r="1.6" fill={C.cream} />
      {/* tripod */}
      <ellipse cx="222" cy="248" rx="62" ry="6" fill="var(--mp-il-07061a, #07061a)" opacity="0.4" />
      <path d="M222 190l-34 56M222 190l34 56M222 190v52" stroke={u(p, 'metal')} strokeWidth="4.5" strokeLinecap="round" />
      <path d="M201 224h42" stroke="var(--mp-il-8177c9, #8177c9)" strokeWidth="3" strokeLinecap="round" />
      {/* tube */}
      <g transform="rotate(-36 222 182)">
        <rect x="150" y="174" width="18" height="16" rx="3" fill="#4a2c1c" />
        <rect x="164" y="168" width="78" height="28" rx="5" fill={u(p, 'vio')} />
        <rect x="164" y="186" width="78" height="10" rx="5" fill="var(--mp-il-2b2566, #2b2566)" opacity="0.35" />
        <rect x="236" y="163" width="46" height="38" rx="6" fill={u(p, 'mal')} />
        <rect x="236" y="189" width="46" height="12" rx="6" fill="var(--mp-il-d8bfe9, #d8bfe9)" opacity="0.5" />
        <rect x="278" y="160" width="9" height="44" rx="4.5" fill={u(p, 'gold')} />
        <rect x="196" y="168" width="7" height="28" fill={u(p, 'gold')} />
        <path d="M172 173h18M244 169h26" stroke="#fff" strokeOpacity="0.8" strokeWidth="2.5" strokeLinecap="round" />
      </g>
      <circle cx="222" cy="186" r="9" fill={u(p, 'gold')} />
      <circle cx="222" cy="186" r="3.5" fill="#b0702f" />
    </Spot>
  );
}
