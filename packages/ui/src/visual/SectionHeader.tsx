import type { CSSProperties, ReactElement, ReactNode } from 'react';
import clsx from 'clsx';
import { IconTile, type IconLike, type IconTileSize } from './IconTile';
import type { ToneValue } from './tones';
import './visual.css';

export interface SectionHeaderProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** Small uppercase line above the title. */
  eyebrow?: ReactNode;
  icon?: IconLike | ReactNode;
  tone?: ToneValue;
  /** Buttons or filters on the right; they wrap under the title on a phone. */
  actions?: ReactNode;
  /** Heading level of the title. Default h2. */
  as?: 'h1' | 'h2' | 'h3' | 'h4';
  /** `lg` for a page section, `md` (default) for a panel, `sm` inside a card. */
  size?: 'sm' | 'md' | 'lg';
  id?: string;
  className?: string;
  style?: CSSProperties;
}

const TILE: Record<NonNullable<SectionHeaderProps['size']>, IconTileSize> = { sm: 'sm', md: 'md', lg: 'lg' };

/** Icon tile + title + subtitle (+ actions): the head of a page section, panel or card. */
export function SectionHeader({ title, subtitle, eyebrow, icon, tone = 'violet', actions, as: H = 'h2', size = 'md', id, className, style }: SectionHeaderProps): ReactElement {
  return (
    <header className={clsx('mp-sechead', `mp-sechead--${size}`, className)} style={style}>
      {icon != null && <IconTile icon={icon} tone={tone} size={TILE[size]} />}
      <div className="mp-sechead__text">
        {eyebrow && <div className="mp-sechead__eyebrow">{eyebrow}</div>}
        <H className="mp-sechead__title" id={id}>
          {title}
        </H>
        {subtitle && <p className="mp-sechead__sub">{subtitle}</p>}
      </div>
      {actions && <div className="mp-sechead__actions">{actions}</div>}
    </header>
  );
}
