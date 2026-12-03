/*
 * One icon and one colour per media kind and per job state, so a song, a failed job or a queued render looks the
 * same on every page. Kind hues are the fixed identity colours of `kindMeta` (the same as KindBadge); state tones
 * come from `statusTone`, so they match StatusPill.
 */
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import clsx from 'clsx';
import {
  Aperture,
  AudioWaveform,
  Ban,
  Bot,
  Box,
  BrainCircuit,
  CircleCheck,
  CirclePause,
  CircleX,
  Clapperboard,
  Clock,
  File,
  FileText,
  Globe,
  GraduationCap,
  Hourglass,
  Image,
  LoaderCircle,
  MessageCircle,
  Mic,
  Music,
  ScanFace,
  Scissors,
  Split,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { statusTone } from '../components/core';
import { kindMeta } from '../icons/KindBadge';
import { IconTile, ICON_TILE_PX, type IconTileProps, type IconTileSize } from './IconTile';
import { fromStatusTone, toneStyle, type AccentTone, type ToneValue } from './tones';
import './visual.css';

export type VisualKind = keyof typeof kindMeta | 'chat' | 'agent' | 'text' | 'file';

export interface KindVisual {
  label: string;
  icon: LucideIcon;
  tone: ToneValue;
}

export const kindVisuals: Record<VisualKind, KindVisual> = {
  llm: { label: 'Language', icon: BrainCircuit, tone: kindMeta.llm.color },
  chat: { label: 'Chat', icon: MessageCircle, tone: kindMeta.llm.color },
  agent: { label: 'Agent', icon: Bot, tone: kindMeta.avatar.color },
  image: { label: 'Image', icon: Image, tone: kindMeta.image.color },
  cutout: { label: 'Cutout', icon: Scissors, tone: kindMeta.cutout.color },
  '3d': { label: '3D', icon: Box, tone: kindMeta['3d'].color },
  sound: { label: 'Sound', icon: AudioWaveform, tone: kindMeta.sound.color },
  music: { label: 'Music', icon: Music, tone: kindMeta.music.color },
  video: { label: 'Video', icon: Clapperboard, tone: kindMeta.video.color },
  avatar: { label: 'Avatar', icon: ScanFace, tone: kindMeta.avatar.color },
  voice: { label: 'Voice', icon: Mic, tone: kindMeta.voice.color },
  decisions: { label: 'Decisions', icon: Split, tone: kindMeta.decisions.color },
  train: { label: 'Training', icon: GraduationCap, tone: kindMeta.train.color },
  render: { label: 'Render', icon: Aperture, tone: kindMeta.render.color },
  external: { label: 'External', icon: Globe, tone: kindMeta.external.color },
  text: { label: 'Text', icon: FileText, tone: 'neutral' },
  file: { label: 'File', icon: File, tone: 'neutral' },
};

export const visualKinds = /*#__PURE__*/ Object.keys(kindVisuals) as VisualKind[];

/** Kind aliases used across the app (studio ids, result kinds) onto a visual kind. */
const KIND_ALIASES: Record<string, VisualKind> = {
  images: 'image',
  img: 'image',
  model: '3d',
  mesh: '3d',
  glb: '3d',
  audio: 'sound',
  sfx: 'sound',
  song: 'music',
  songs: 'music',
  speech: 'voice',
  tts: 'voice',
  stt: 'voice',
  movie: 'video',
  agents: 'agent',
  session: 'agent',
  language: 'llm',
  training: 'train',
  finetune: 'train',
};

/** The visual of a kind, tolerant of plurals and aliases; unknown kinds read as a file. */
export function kindVisual(kind: string): KindVisual {
  const k = kind.toLowerCase();
  if (Object.hasOwn(kindVisuals, k)) return kindVisuals[k as VisualKind];
  if (Object.hasOwn(KIND_ALIASES, k)) return kindVisuals[KIND_ALIASES[k]!];
  return kindVisuals.file;
}

export interface KindIconProps extends Omit<IconTileProps, 'icon' | 'tone'> {
  kind: VisualKind | (string & {});
  /** Draw only the glyph in the kind colour, no tile. */
  bare?: boolean;
}

/** The kind's lucide glyph in its colour, in a tile by default. Decorative unless `label` is set. */
export function KindIcon({ kind, bare, size = 'md', label, className, style, ...rest }: KindIconProps): ReactElement {
  const v = kindVisual(kind);
  if (bare) {
    const Icon = v.icon;
    return (
      <span className={clsx('mp-kind-glyph', className)} style={toneStyle(v.tone, style)} role={label ? 'img' : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : true}>
        <Icon size={ICON_TILE_PX[size].icon} aria-hidden />
      </span>
    );
  }
  return <IconTile icon={v.icon} tone={v.tone} size={size} label={label} className={className} style={style} {...rest} />;
}

export interface KindTagProps {
  kind: VisualKind | (string & {});
  /** Text; defaults to the kind's label. */
  children?: ReactNode;
  size?: 'sm' | 'md';
  className?: string;
  style?: CSSProperties;
}

/** A pill with the kind's icon and name, tinted in its colour. */
export function KindTag({ kind, children, size = 'md', className, style }: KindTagProps): ReactElement {
  const v = kindVisual(kind);
  const Icon = v.icon;
  return (
    <span className={clsx('mp-vtag', size === 'sm' && 'mp-vtag--sm', className)} style={toneStyle(v.tone, style)}>
      <Icon size={size === 'sm' ? 12 : 14} aria-hidden />
      {children ?? v.label}
    </span>
  );
}

/* ---------------- job states ---------------- */

export interface StateVisual {
  icon: LucideIcon;
  tone: AccentTone;
  /** The icon turns (only without reduced motion). */
  spin?: boolean;
}

const STATE_ICONS: Record<string, Omit<StateVisual, 'tone'>> = {
  queued: { icon: Clock },
  waiting: { icon: Hourglass },
  pending: { icon: Clock },
  loading: { icon: LoaderCircle, spin: true },
  starting: { icon: LoaderCircle, spin: true },
  running: { icon: LoaderCircle, spin: true },
  generating: { icon: LoaderCircle, spin: true },
  working: { icon: LoaderCircle, spin: true },
  succeeded: { icon: CircleCheck },
  done: { icon: CircleCheck },
  completed: { icon: CircleCheck },
  ok: { icon: CircleCheck },
  failed: { icon: CircleX },
  error: { icon: CircleX },
  cancelled: { icon: Ban },
  canceled: { icon: Ban },
  paused: { icon: CirclePause },
  degraded: { icon: TriangleAlert },
  warn: { icon: TriangleAlert },
};
const EXTRA_TONES: Record<string, AccentTone> = { succeeded: 'ok', done: 'ok', completed: 'ok', pending: 'gold', canceled: 'neutral' };

/** Icon and tone of a job or run state (queued, running, succeeded, failed, cancelled, paused ...). */
export function jobStateVisual(state: string): StateVisual {
  const s = state.toLowerCase();
  const base = Object.hasOwn(STATE_ICONS, s) ? STATE_ICONS[s]! : { icon: Clock };
  const tone = Object.hasOwn(EXTRA_TONES, s) ? EXTRA_TONES[s]! : fromStatusTone(statusTone(s));
  return { ...base, tone };
}

export interface JobStateIconProps {
  state: string;
  size?: IconTileSize;
  /** Draw in a tile instead of a bare glyph. */
  tile?: boolean;
  label?: string;
  className?: string;
}

/** The state's glyph in its tone (a spinner for running states, still under reduced motion). */
export function JobStateIcon({ state, size = 'sm', tile, label, className }: JobStateIconProps): ReactElement {
  const v = jobStateVisual(state);
  const glyph = <v.icon size={ICON_TILE_PX[size].icon} aria-hidden className={v.spin ? 'mp-spin-soft' : undefined} />;
  if (tile) return <IconTile icon={glyph} tone={v.tone} size={size} label={label} className={className} />;
  return (
    <span className={clsx('mp-kind-glyph', className)} style={toneStyle(v.tone)} role={label ? 'img' : undefined} aria-label={label || undefined} aria-hidden={label ? undefined : true}>
      {glyph}
    </span>
  );
}

/** A pill with the state's icon and word, e.g. "Running", "Failed". */
export function JobStateTag({ state, children, size = 'md', className }: { state: string; children?: ReactNode; size?: 'sm' | 'md'; className?: string }): ReactElement {
  const v = jobStateVisual(state);
  const text = children ?? state.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return (
    <span className={clsx('mp-vtag', size === 'sm' && 'mp-vtag--sm', className)} style={toneStyle(v.tone)}>
      <v.icon size={size === 'sm' ? 12 : 14} aria-hidden className={v.spin ? 'mp-spin-soft' : undefined} />
      {text}
    </span>
  );
}
