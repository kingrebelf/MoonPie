/*
 * Moon-Pie product icons.
 *
 * A bespoke duotone family: 24x24 grid, 1.6px round strokes in currentColor, plus one accent shape per glyph
 * painted with --mp-icon-accent (graham gold by default). Pass `accent` to recolour the accent of one icon,
 * or set --mp-icon-accent on any ancestor.
 */
import type { CSSProperties, ReactElement, ReactNode, SVGProps } from 'react';
import './icons.css';

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'title'> & {
  /** Pixel size of the square icon. Default 20. */
  size?: number;
  className?: string;
  /** Accessible name. Without it the icon is decorative (aria-hidden). */
  title?: string;
  /** Accent colour (any CSS colour). Defaults to --mp-icon-accent, then --mp-gold. */
  accent?: string;
};

export type IconComponent = (props: IconProps) => ReactElement;

const A = 'var(--mp-icon-accent, var(--mp-gold))';

/** Accent wash: a soft filled shape behind or inside the line work. */
const wash = { fill: A, fillOpacity: 0.32, stroke: 'none' } as const;
/** Accent solid: small filled details (stars, dots). */
const solid = { fill: A, stroke: 'none' } as const;
/** Ink solid: small filled details in the line colour. */
const ink = { fill: 'currentColor', stroke: 'none' } as const;

/** Four-point sparkle centred on (x, y) with radius r. */
function spark(x: number, y: number, r: number): string {
  const k = r * 0.22;
  return (
    `M${x} ${y - r}C${x + k} ${y - k} ${x + k} ${y - k} ${x + r} ${y}` +
    `C${x + k} ${y + k} ${x + k} ${y + k} ${x} ${y + r}` +
    `C${x - k} ${y + k} ${x - k} ${y + k} ${x - r} ${y}` +
    `C${x - k} ${y - k} ${x - k} ${y - k} ${x} ${y - r}Z`
  );
}

function make(name: string, body: ReactNode): IconComponent {
  function Icon({ size = 20, className, title, accent, style, ...rest }: IconProps): ReactElement {
    const merged: CSSProperties | undefined = accent
      ? ({ ...style, '--mp-icon-accent': accent } as CSSProperties)
      : style;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className ? `mp-icon ${className}` : 'mp-icon'}
        style={merged}
        role={title ? 'img' : undefined}
        aria-label={title}
        aria-hidden={title ? undefined : true}
        focusable="false"
        {...rest}
      >
        {title ? <title>{title}</title> : null}
        {body}
      </svg>
    );
  }
  Icon.displayName = name;
  return Icon;
}

/* ------------------------------------------------------------------ model kinds */

/** Language model: a speech bubble holding a small constellation. */
export const IconLlm = /*#__PURE__*/ make(
  'IconLlm',
  <>
    <path {...wash} d="M5.2 4h13.6A2.7 2.7 0 0 1 21.5 6.7v7.6a2.7 2.7 0 0 1-2.7 2.7h-6.1L8 20.8V17H5.2a2.7 2.7 0 0 1-2.7-2.7V6.7A2.7 2.7 0 0 1 5.2 4z" />
    <path d="M5.2 4h13.6A2.7 2.7 0 0 1 21.5 6.7v7.6a2.7 2.7 0 0 1-2.7 2.7h-6.1L8 20.8V17H5.2a2.7 2.7 0 0 1-2.7-2.7V6.7A2.7 2.7 0 0 1 5.2 4z" />
    <path {...ink} d={spark(9.4, 10.5, 3.5)} />
    <path {...solid} d={spark(15.6, 8.3, 2)} />
    <circle {...ink} cx="16.2" cy="13.1" r="1" />
    <path d="M12.1 9.6l1.7-.6M12.2 11.4l2.6 1.1" strokeWidth={1} opacity={0.55} />
  </>,
);

/** Image generation: a picture frame with a moon over hills. */
export const IconImage = /*#__PURE__*/ make(
  'IconImage',
  <>
    <path {...wash} d="M3 16.2l4.4-4.3a1.6 1.6 0 0 1 2.2 0l3.6 3.5 1.5-1.4a1.6 1.6 0 0 1 2.2 0L21 17.9V17a2.7 2.7 0 0 1-2.7 2.7H5.7A2.7 2.7 0 0 1 3 17z" />
    <rect x="3" y="4.3" width="18" height="15.4" rx="2.7" />
    <path d="M3.2 16l4.2-4.1a1.6 1.6 0 0 1 2.2 0l5.6 5.5" />
    <path d="M13.4 15.2l1.3-1.2a1.6 1.6 0 0 1 2.2 0l3.9 3.7" />
    <path {...solid} d="M17.6 7.2a2.6 2.6 0 1 0 1.5 4.5 2.9 2.9 0 0 1-1.5-4.5z" />
  </>,
);

/** Background removal: a subject lifted out of a dashed marquee. */
export const IconCutout = /*#__PURE__*/ make(
  'IconCutout',
  <>
    <path d="M9.2 3.2H6.4a3.2 3.2 0 0 0-3.2 3.2v2.8M14.8 3.2h2.8a3.2 3.2 0 0 1 3.2 3.2v2.8M20.8 14.8v2.8a3.2 3.2 0 0 1-3.2 3.2M3.2 14.8v2.8a3.2 3.2 0 0 0 3.2 3.2" strokeDasharray="1.9 2.3" opacity={0.7} />
    <path {...wash} d="M6.6 20.8c.3-3.5 2.4-5.6 5.4-5.6s5.1 2.1 5.4 5.6z" />
    <circle {...wash} cx="12" cy="9.8" r="3.1" />
    <circle cx="12" cy="9.8" r="3.1" />
    <path d="M6.6 20.8c.3-3.5 2.4-5.6 5.4-5.6s5.1 2.1 5.4 5.6" />
    <path {...solid} d={spark(18.6, 5.4, 1.9)} />
  </>,
);

/** 3D generation: an isometric block with a lit top face. */
export const Icon3d = /*#__PURE__*/ make(
  'Icon3d',
  <>
    <path {...wash} d="M12 2.9l7.9 4.4L12 11.9 4.1 7.3z" />
    <path d="M12 2.9l7.9 4.4v9.4L12 21.1l-7.9-4.4V7.3z" />
    <path d="M4.3 7.4L12 11.9l7.7-4.5M12 11.9v9" />
  </>,
);

/** Sound effects and music: a waveform over a soft disc. */
export const IconSound = /*#__PURE__*/ make(
  'IconSound',
  <>
    <rect {...wash} x="2.6" y="6.2" width="18.8" height="11.6" rx="5.8" />
    <path d="M4.5 10.8v2.4M8.25 7.8v8.4M15.75 8.8v6.4M19.5 10.8v2.4" />
    <path d="M12 3.8v16.4" stroke={A} strokeWidth={2} />
  </>,
);

/** Songs: two beamed notes over a soft disc. */
export const IconMusic = /*#__PURE__*/ make(
  'IconMusic',
  <>
    <circle {...wash} cx="12" cy="12" r="8.6" />
    <path d="M9.2 16.6V6.9l9-2.1v9.6" />
    <path d="M9.2 9.6l9-2.1" stroke={A} strokeWidth={2} />
    <circle cx="7.1" cy="16.7" r="2.2" fill={A} stroke={A} />
    <circle cx="16.1" cy="14.5" r="2.2" fill={A} stroke={A} />
  </>,
);

/** Video generation: a strip of film with a play head. */
export const IconVideo = /*#__PURE__*/ make(
  'IconVideo',
  <>
    <rect x="2.8" y="4.6" width="18.4" height="14.8" rx="2.7" />
    <path d="M2.8 8.4h18.4M2.8 15.6h18.4" />
    <path d="M7 4.8v3.4M12 4.8v3.4M17 4.8v3.4M7 15.8v3.4M12 15.8v3.4M17 15.8v3.4" strokeWidth={1.3} opacity={0.7} />
    <path fill={A} stroke={A} strokeWidth={1.2} d="M10.7 10.3v3.4l3-1.7z" />
  </>,
);

/** Talking avatar: a friendly face with a voice spark. */
export const IconAvatar = /*#__PURE__*/ make(
  'IconAvatar',
  <>
    <circle {...wash} cx="11" cy="9.6" r="5.4" />
    <circle cx="11" cy="9.6" r="5.4" />
    <path d="M3.6 21c.7-3 3.4-4.7 7.4-4.7s6.7 1.7 7.4 4.7" />
    <path d="M9 8.7v1M13 8.7v1" strokeWidth={1.8} />
    <path d="M8.9 11.9c1.3 1.1 2.9 1.1 4.2 0" strokeWidth={1.3} />
    <path {...solid} d={spark(19.3, 5, 2.6)} />
  </>,
);

/** Voice (speech in and out): a microphone with sound marks. */
export const IconVoice = /*#__PURE__*/ make(
  'IconVoice',
  <>
    <rect {...wash} x="8.6" y="2.8" width="6.8" height="11.4" rx="3.4" />
    <rect x="8.6" y="2.8" width="6.8" height="11.4" rx="3.4" />
    <path d="M5.3 11.2a6.7 6.7 0 0 0 13.4 0M12 17.9v3.3M9 21.2h6" />
    <path d="M11 6.2h2M11 8.8h2" strokeWidth={1.2} opacity={0.6} />
    <path d="M2.6 6.8v2.4M21.4 6.8v2.4" stroke={A} />
  </>,
);

/** Decisions (OpenJev): a path that forks, the chosen branch ticked. */
export const IconDecisions = /*#__PURE__*/ make(
  'IconDecisions',
  <>
    <circle {...wash} cx="17.4" cy="6" r="3.6" />
    <path d="M12 20.4v-5.6c0-2.6-5.4-3.4-5.4-6.4" />
    <path d="M12 14.8c0-2.6 5.4-3.2 5.4-5.9" />
    <circle cx="6.6" cy="6.3" r="2.1" opacity={0.55} />
    <circle cx="17.4" cy="6" r="2.9" />
    <path d="M16 6.1l1 1 1.9-2.1" stroke={A} strokeWidth={1.7} />
    <circle {...ink} cx="12" cy="20.6" r="1.2" />
  </>,
);

/** Training: a graduation cap over a falling loss curve. */
export const IconTrain = /*#__PURE__*/ make(
  'IconTrain',
  <>
    <path {...wash} d="M12 3.6l8.6 4-8.6 4-8.6-4z" />
    <path d="M12 3.6l8.6 4-8.6 4-8.6-4z" />
    <path d="M7 9.9v3.3c0 1.3 2.2 2.4 5 2.4s5-1.1 5-2.4V9.9" />
    <path d="M20.6 7.6v4.6" />
    <path d="M3.6 20.4c2.2-3.1 4.1-.9 6.2-1.8s3.6-2.3 6-1.4 3.3.5 4.6-.6" stroke={A} strokeWidth={1.7} />
    <circle {...solid} cx="20.6" cy="12.6" r="1" />
  </>,
);

/** Render: a cube lit by a lamp, its rays falling on the lit face (Blender + Cycles on the GPUs). */
export const IconRender = /*#__PURE__*/ make(
  'IconRender',
  <>
    <path {...wash} d="M10 9.2l6-3 6 3-6 3z" />
    <path d="M10 9.2l6-3 6 3v6.6l-6 3-6-3z" />
    <path d="M10 9.2l6 3 6-3M16 12.2v6.6" />
    <circle cx="5" cy="5" r="1.9" stroke={A} />
    <path d="M6.9 6.6l2.4 2M5.4 7.6l.9 3.3M7.6 4.7l3.2.3" stroke={A} strokeWidth={1.4} />
    <path d="M3 20.6h7.4" />
  </>,
);

/** External provider: a link leaving the house toward a ringed planet. */
export const IconExternal = /*#__PURE__*/ make(
  'IconExternal',
  <>
    <path d="M10.5 6H7a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3v-3.3" />
    <path d="M8.5 15.5l4.3-4.3" />
    <path d="M9.8 10.8h3.4v3.4" />
    <circle {...wash} cx="17.8" cy="6.2" r="2.9" />
    <circle cx="17.8" cy="6.2" r="2.9" stroke={A} />
    <path d="M13.9 8.3c-.5-.9 1-2.4 3.3-3.4s4.4-1.1 4.7-.3" stroke={A} strokeWidth={1.2} />
  </>,
);

/* ------------------------------------------------------------------ concepts */

/** GPU: a graphics card with a spinning fan. */
export const IconGpu = /*#__PURE__*/ make(
  'IconGpu',
  <>
    <path d="M2.6 4.4v15.2" />
    <rect x="4.8" y="6" width="16.6" height="10.6" rx="2.3" />
    <circle {...wash} cx="10.6" cy="11.3" r="3.5" />
    <circle cx="10.6" cy="11.3" r="3.5" />
    <path d="M10.6 11.3c.2-1.3 1-2.2 2.3-2.5M10.6 11.3c1 .8 1.4 2 1 3.3M10.6 11.3c-1.2.5-2.4.2-3.3-.8" strokeWidth={1.2} />
    <circle {...solid} cx="10.6" cy="11.3" r="1" />
    <path d="M16.8 9.3h2M16.8 11.3h2M16.8 13.3h2" strokeWidth={1.3} opacity={0.7} />
    <path d="M7.4 16.8v2.6h7.2v-2.6" />
  </>,
);

/** Queue: jobs lined up, the head of the line glowing. */
export const IconQueue = /*#__PURE__*/ make(
  'IconQueue',
  <>
    <rect {...wash} x="3" y="3.6" width="18" height="6.6" rx="3.3" />
    <rect x="3" y="3.6" width="18" height="6.6" rx="3.3" />
    <path {...solid} d={spark(6.9, 6.9, 2.1)} />
    <path d="M10.8 6.9h6.6" />
    <path d="M4.2 14.3h.01M8.2 14.3h11.6" />
    <path d="M4.2 19.2h.01M8.2 19.2h7.6" opacity={0.6} />
  </>,
);

/** Agent: a little robot helper with a star antenna. */
export const IconAgent = /*#__PURE__*/ make(
  'IconAgent',
  <>
    <rect {...wash} x="4.8" y="8.2" width="14.4" height="11" rx="4.2" />
    <rect x="4.8" y="8.2" width="14.4" height="11" rx="4.2" />
    <path d="M12 8v-2.2" />
    <path {...solid} d={spark(12, 3.6, 2.3)} />
    <path d="M9.3 12.6v1.6M14.7 12.6v1.6" strokeWidth={2} />
    <path d="M10.2 16.5c1.1.6 2.5.6 3.6 0" strokeWidth={1.2} />
    <path d="M2.5 12.6v2.8M21.5 12.6v2.8" />
  </>,
);

const rocketPath = 'M0-5.2c1.9 1.5 2.9 3.5 2.9 6V4h-5.8V.8c0-2.5 1-4.5 2.9-6z';

/** Fleet: three little rockets flying in formation. */
export const IconFleet = /*#__PURE__*/ make(
  'IconFleet',
  <>
    <g transform="translate(12 8.3)">
      <path {...wash} d={rocketPath} />
      <path d={rocketPath} />
      <path d="M-2.9 1.6l-1.9 2.7M2.9 1.6l1.9 2.7" />
      <path d="M0 6.4v2" stroke={A} />
    </g>
    <g transform="translate(5.3 15.2) scale(.82)">
      <path d={rocketPath} />
      <path d="M-2.9 1.6l-1.9 2.7M2.9 1.6l1.9 2.7" />
      <path d="M0 6.4v2" stroke={A} />
    </g>
    <g transform="translate(18.7 15.2) scale(.82)">
      <path d={rocketPath} />
      <path d="M-2.9 1.6l-1.9 2.7M2.9 1.6l1.9 2.7" />
      <path d="M0 6.4v2" stroke={A} />
    </g>
  </>,
);

/** API key: the bow of the key is a bitten moon-pie. */
export const IconKey = /*#__PURE__*/ make(
  'IconKey',
  <>
    <path {...wash} d="M13.6 7a5.4 5.4 0 1 1-3.4-3.5 2.8 2.8 0 0 0 3.4 3.5z" />
    <path d="M13.6 7a5.4 5.4 0 1 1-3.4-3.5 2.8 2.8 0 0 0 3.4 3.5z" />
    <path d="M3.3 8.2h9.5" stroke={A} strokeWidth={2.2} />
    <path d="M12.3 12.4l8.3 8.3M16.9 17l-2.3 2.3M19.5 19.6l-1.7 1.7" />
  </>,
);

/** Project: a folder holding a spark of an idea. */
export const IconProject = /*#__PURE__*/ make(
  'IconProject',
  <>
    <path {...wash} d="M3 10.2h18v6.6a2.7 2.7 0 0 1-2.7 2.7H5.7A2.7 2.7 0 0 1 3 16.8z" />
    <path d="M3 7.2a2.7 2.7 0 0 1 2.7-2.7h3.2a2.2 2.2 0 0 1 1.7.8l1 1.2h6.7A2.7 2.7 0 0 1 21 9.2v7.6a2.7 2.7 0 0 1-2.7 2.7H5.7A2.7 2.7 0 0 1 3 16.8z" />
    <path d="M3.2 10.2h17.6" />
    <path {...solid} d={spark(12, 14.8, 2.9)} />
  </>,
);

/** Tunnel: a lit passage through the rock with a traveller in it. */
export const IconTunnel = /*#__PURE__*/ make(
  'IconTunnel',
  <>
    <path {...wash} d="M7.4 19.8v-7a4.6 4.6 0 0 1 9.2 0v7z" />
    <path d="M2.9 19.8v-7.3a9.1 9.1 0 0 1 18.2 0v7.3" />
    <path d="M7.4 19.8v-7a4.6 4.6 0 0 1 9.2 0v7" />
    <path d="M1.8 19.8h20.4" />
    <path d="M12 19.6v-1.7M12 15.3v-1.2" strokeWidth={1.3} opacity={0.7} />
    <path d="M5 8.7l1.5 1.1M19 8.7l-1.5 1.1M12 3.6v1.8" strokeWidth={1.2} opacity={0.5} />
  </>,
);

/** Power draw: a bolt with a charge field. */
export const IconPower = /*#__PURE__*/ make(
  'IconPower',
  <>
    <path {...wash} d="M13.3 2.8L5.8 13.2h5l-.9 8 7.9-10.6h-5.2z" />
    <path d="M13.3 2.8L5.8 13.2h5l-.9 8 7.9-10.6h-5.2z" />
    <path d="M3.2 8.1a9.4 9.4 0 0 1 2.7-3.4M20.8 15.9a9.4 9.4 0 0 1-2.7 3.4" stroke={A} />
  </>,
);

/** Moon-Pie: the logo reduced to one glyph. */
export const IconMoonPie = /*#__PURE__*/ make(
  'IconMoonPie',
  <>
    <path d="M3.2 10.7A8.5 8.5 0 0 1 14.8 4.7a3.4 3.4 0 0 0 4.6 4.6 8.5 8.5 0 0 1 .4 1.4" />
    <path d="M19.8 14.3a8.5 8.5 0 0 1-16.6 0" />
    <rect {...wash} x="2" y="10.7" width="19" height="3.6" rx="1.8" />
    <rect x="2" y="10.7" width="19" height="3.6" rx="1.8" stroke={A} />
    <circle {...ink} cx="8.2" cy="7.6" r="1" />
    <circle {...ink} cx="9.3" cy="17.6" r="1" />
    <circle {...ink} cx="14" cy="17.2" r=".8" />
    <path {...solid} d={spark(19.6, 4.3, 1.9)} />
  </>,
);

/** Orbit: a moon circling its planet. */
export const IconOrbit = /*#__PURE__*/ make(
  'IconOrbit',
  <>
    <g transform="rotate(-24 12 12)">
      <ellipse cx="12" cy="12" rx="9.8" ry="4.7" opacity={0.75} />
      <circle {...ink} cx="20.7" cy="14.1" r="1.7" />
    </g>
    <circle {...wash} cx="12" cy="12" r="3.3" fillOpacity={0.55} />
    <circle cx="12" cy="12" r="3.3" />
    <path d="M9 12.4h6" stroke={A} strokeWidth={1.3} />
  </>,
);

/** Swap: one model leaves the GPU as another takes its place. */
export const IconSwap = /*#__PURE__*/ make(
  'IconSwap',
  <>
    <rect {...wash} x="3" y="3" width="8.4" height="8.4" rx="2.4" />
    <rect x="3" y="3" width="8.4" height="8.4" rx="2.4" />
    <rect x="12.6" y="12.6" width="8.4" height="8.4" rx="2.4" strokeDasharray="2.4 2.2" />
    <path d="M14.6 4.6h1.7a3 3 0 0 1 3 3v2M17.3 7.8l2 2 2-2" />
    <path d="M9.4 19.4H7.7a3 3 0 0 1-3-3v-2M2.7 16.2l2-2 2 2" />
  </>,
);

/** Memory: a stick of VRAM. */
export const IconMemory = /*#__PURE__*/ make(
  'IconMemory',
  <>
    <path d="M2.6 8.2a2 2 0 0 1 2-2h14.8a2 2 0 0 1 2 2V15H13.3l-.9 1.2h-.8L10.7 15H2.6z" />
    <rect {...wash} x="5.1" y="8.6" width="3.4" height="4" rx=".9" />
    <rect {...wash} x="10.3" y="8.6" width="3.4" height="4" rx=".9" />
    <rect {...wash} x="15.5" y="8.6" width="3.4" height="4" rx=".9" />
    <rect x="5.1" y="8.6" width="3.4" height="4" rx=".9" strokeWidth={1.2} />
    <rect x="10.3" y="8.6" width="3.4" height="4" rx=".9" strokeWidth={1.2} />
    <rect x="15.5" y="8.6" width="3.4" height="4" rx=".9" strokeWidth={1.2} />
    <path d="M4.8 17.4v1.8M7.6 17.4v1.8M16.4 17.4v1.8M19.2 17.4v1.8" />
  </>,
);

/** Tokens: text cut into pieces. */
export const IconTokens = /*#__PURE__*/ make(
  'IconTokens',
  <>
    <rect {...wash} x="2.8" y="3.8" width="7.4" height="4.4" rx="2.2" />
    <rect x="2.8" y="3.8" width="7.4" height="4.4" rx="2.2" />
    <rect x="12.2" y="3.8" width="9" height="4.4" rx="2.2" />
    <rect x="2.8" y="9.8" width="10.6" height="4.4" rx="2.2" />
    <rect {...wash} x="15.4" y="9.8" width="5.8" height="4.4" rx="2.2" />
    <rect x="15.4" y="9.8" width="5.8" height="4.4" rx="2.2" />
    <rect {...wash} x="2.8" y="15.8" width="5.4" height="4.4" rx="2.2" />
    <rect x="2.8" y="15.8" width="5.4" height="4.4" rx="2.2" />
    <rect x="10.2" y="15.8" width="7.4" height="4.4" rx="2.2" strokeDasharray="1.6 2.3" opacity={0.7} />
  </>,
);

/** Thinking: a thought cloud with a spark inside. */
export const IconThinking = /*#__PURE__*/ make(
  'IconThinking',
  <>
    <path {...wash} d="M7.3 15.6a4.3 4.3 0 0 1-.6-8.56 5.6 5.6 0 0 1 10.5-.74A4.7 4.7 0 0 1 16.8 15.6z" />
    <path d="M7.3 15.6a4.3 4.3 0 0 1-.6-8.56 5.6 5.6 0 0 1 10.5-.74A4.7 4.7 0 0 1 16.8 15.6z" />
    <path {...solid} d={spark(12, 10.2, 3)} />
    <circle cx="6.8" cy="19" r="1.4" />
    <circle {...ink} cx="3.6" cy="21.3" r=".9" />
  </>,
);

/** Tool call: a wrench with a spark of work. */
export const IconTool = /*#__PURE__*/ make(
  'IconTool',
  <>
    <path {...wash} d="M15.2 6.5a1.3 1.3 0 0 0 0 1.8l.5.500a1.3 1.3 0 0 0 1.8 0l2.9-2.9a5.3 5.3 0 0 1-7 6.5l-6.5 6.5a2 2 0 0 1-2.8-2.8l6.5-6.5a5.3 5.3 0 0 1 6.5-7z" />
    <path d="M15.2 6.5a1.3 1.3 0 0 0 0 1.8l.5.500a1.3 1.3 0 0 0 1.8 0l2.9-2.9a5.3 5.3 0 0 1-7 6.5l-6.5 6.5a2 2 0 0 1-2.8-2.8l6.5-6.5a5.3 5.3 0 0 1 6.5-7z" />
    <path {...solid} d={spark(18.4, 17.6, 3)} />
  </>,
);

/** Shield: protection, with the lit side toward the moon. */
export const IconShield = /*#__PURE__*/ make(
  'IconShield',
  <>
    <path {...wash} d="M12 2.7l7.6 2.7v5.8c0 4.6-3 8.3-7.6 10.1z" />
    <path d="M12 2.7l7.6 2.7v5.8c0 4.6-3 8.3-7.6 10.1-4.6-1.8-7.6-5.5-7.6-10.1V5.4z" />
    <path d="M8.7 11.8l2.3 2.3 4.4-4.6" />
  </>,
);

/* ------------------------------------------------------------------ registry */

export const productIcons = {
  llm: IconLlm,
  image: IconImage,
  cutout: IconCutout,
  '3d': Icon3d,
  sound: IconSound,
  music: IconMusic,
  video: IconVideo,
  avatar: IconAvatar,
  voice: IconVoice,
  decisions: IconDecisions,
  train: IconTrain,
  render: IconRender,
  external: IconExternal,
  gpu: IconGpu,
  queue: IconQueue,
  agent: IconAgent,
  fleet: IconFleet,
  key: IconKey,
  project: IconProject,
  tunnel: IconTunnel,
  power: IconPower,
  moonpie: IconMoonPie,
  orbit: IconOrbit,
  swap: IconSwap,
  memory: IconMemory,
  tokens: IconTokens,
  thinking: IconThinking,
  tool: IconTool,
  shield: IconShield,
} as const satisfies Record<string, IconComponent>;

export type ProductIconId = keyof typeof productIcons;

export const productIconIds = /*#__PURE__*/ Object.keys(productIcons) as ProductIconId[];

/** Render a product icon by id: `<ProductIcon id="llm" />`. */
export function ProductIcon({ id, ...props }: IconProps & { id: ProductIconId }): ReactElement {
  const Cmp: IconComponent = productIcons[id];
  return <Cmp {...props} />;
}
