import { isValidElement, type ComponentType, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import clsx from 'clsx';
import { toneStyle, type ToneValue } from './tones';
import './visual.css';

/** A lucide icon, a product icon, or anything else that takes `size`. */
export type IconLike = ComponentType<{ size?: number | string; className?: string; 'aria-hidden'?: boolean | 'true' }>;

export type IconTileSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';
export const ICON_TILE_PX: Record<IconTileSize, { box: number; icon: number }> = {
  xs: { box: 20, icon: 12 },
  sm: { box: 26, icon: 15 },
  md: { box: 34, icon: 18 },
  lg: { box: 44, icon: 22 },
  xl: { box: 60, icon: 28 },
};

/** Render an icon given as a component (`Music`) or as an element (`<Music size={18} />`). */
export function renderIcon(icon: IconLike | ReactNode, size: number): ReactNode {
  if (icon == null || typeof icon === 'boolean' || typeof icon === 'string' || typeof icon === 'number' || isValidElement(icon) || Array.isArray(icon)) return icon as ReactNode;
  const Icon = icon as IconLike;
  return <Icon size={size} aria-hidden />;
}

export interface IconTileProps {
  icon: IconLike | ReactNode;
  /** Accent tone (theme token name) or a CSS colour. Default violet. */
  tone?: ToneValue;
  size?: IconTileSize;
  /** `soft` tinted glass (default), `solid` filled gradient, `outline` line only, `ghost` icon colour only. */
  variant?: 'soft' | 'solid' | 'outline' | 'ghost';
  /** Round instead of rounded-square. */
  round?: boolean;
  /** Accessible name. Without it the tile is decorative. */
  label?: string;
  className?: string;
  style?: CSSProperties;
}

/** A rounded, tinted square holding an icon: card headers, nav, list rows, stat tiles. */
export function IconTile({ icon, tone = 'violet', size = 'md', variant = 'soft', round, label, className, style }: IconTileProps): ReactElement {
  const px = ICON_TILE_PX[size];
  return (
    <span
      className={clsx('mp-tile', `mp-tile--${size}`, `mp-tile--${variant}`, round && 'mp-tile--round', className)}
      style={toneStyle(tone, style)}
      role={label ? 'img' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      {renderIcon(icon, px.icon)}
    </span>
  );
}
