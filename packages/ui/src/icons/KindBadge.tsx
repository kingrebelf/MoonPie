import { useId, type ReactElement } from 'react';
import { Icon3d, IconAvatar, IconCutout, IconDecisions, IconExternal, IconTrain, IconRender, IconImage, IconLlm, IconMusic, IconSound, IconVideo, IconVoice, type IconComponent } from './ProductIcons';

export type ModelKind = 'llm' | 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'video' | 'avatar' | 'voice' | 'decisions' | 'train' | 'render' | 'external';

export type KindMeta = {
  label: string;
  /** The kind's fixed hue (hex). Safe to use for text accents, chart series, rings. */
  color: string;
  /** Lighter and deeper stops of the badge gradient. */
  from: string;
  to: string;
};

export const kindMeta: Record<ModelKind, KindMeta> = {
  llm: { label: 'Language', color: '#9d8cff', from: '#c3b8ff', to: '#7a67f0' },
  image: { label: 'Image', color: '#f47fb0', from: '#ffb3cd', to: '#de4f93' },
  cutout: { label: 'Cutout', color: '#8fd3ff', from: '#c4ebff', to: '#56aeea' },
  '3d': { label: '3D', color: '#f2bd6b', from: '#ffe0a3', to: '#e59c30' },
  sound: { label: 'Sound', color: '#6ee7c8', from: '#a9f5df', to: '#27b99a' },
  music: { label: 'Music', color: '#ff8fa3', from: '#ffc4ce', to: '#e8587a' },
  video: { label: 'Video', color: '#ff9d5c', from: '#ffc79a', to: '#ee6f31' },
  avatar: { label: 'Avatar', color: '#c79bff', from: '#e6cdff', to: '#a765ea' },
  voice: { label: 'Voice', color: '#7fa8ff', from: '#b5cdff', to: '#4674e6' },
  decisions: { label: 'Decisions', color: '#b9dc5c', from: '#e2f5a6', to: '#86b832' },
  train: { label: 'Training', color: '#3ec6e0', from: '#9ae8f5', to: '#1597b8' },
  render: { label: 'Render', color: '#e8c547', from: '#f7e49a', to: '#c99a14' },
  external: { label: 'External', color: '#a7a3bd', from: '#d3d0e2', to: '#827e9b' },
};

export const modelKinds = /*#__PURE__*/ Object.keys(kindMeta) as ModelKind[];

// Only the kind glyphs, so a KindBadge does not pull the whole productIcons registry into a bundle.
const KIND_ICONS: Record<ModelKind, IconComponent> = {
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
};

export type KindBadgeProps = {
  kind: ModelKind;
  /** Pixel size of the square tile. Default 32. */
  size?: number;
  className?: string;
  /** Accessible name; defaults to the kind's label. Pass '' to make the badge decorative. */
  title?: string;
};

/** A rounded-square gradient tile holding the kind's icon, in the kind's fixed hue. */
export function KindBadge({ kind, size = 32, className, title }: KindBadgeProps): ReactElement {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const meta = kindMeta[kind];
  const Icon: IconComponent = KIND_ICONS[kind];
  const label = title ?? meta.label;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 40 40"
      width={size}
      height={size}
      className={className ? `mp-kind-badge ${className}` : 'mp-kind-badge'}
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <defs>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={meta.from} />
          <stop offset="1" stopColor={meta.to} />
        </linearGradient>
        <radialGradient id={`${id}h`} cx="0.25" cy="0.12" r="0.8">
          <stop offset="0" stopColor="#fff" stopOpacity="0.55" />
          <stop offset="0.6" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <rect width="40" height="40" rx="11.5" fill={`url(#${id}g)`} />
      <rect width="40" height="40" rx="11.5" fill={`url(#${id}h)`} />
      <rect x=".6" y=".6" width="38.8" height="38.8" rx="11" fill="none" stroke="#fff" strokeOpacity=".35" strokeWidth="1.2" />
      <Icon x={8} y={8} size={24} color="#1a1338" accent="#fffaf0" style={{ color: '#1a1338' }} />
    </svg>
  );
}
