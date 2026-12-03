import './charts.css';
import { useCallback, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { Maximize2 } from 'lucide-react';

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/* ------------------------------------------------------------------ Legend */

export interface LegendItem {
  id: string;
  label: string;
  color: string;
  /** Shown after the label in ink (never in the series colour). */
  value?: ReactNode;
  /** `hatch` and `soft` are secondary encodings used by MemoryStack / SwapTimeline. */
  variant?: 'solid' | 'soft' | 'hatch' | 'line';
  hidden?: boolean;
}

export interface ChartLegendProps {
  items: LegendItem[];
  /** When given, items become toggle buttons. */
  onToggle?: (id: string) => void;
  align?: 'start' | 'end' | 'between';
  compact?: boolean;
  className?: string;
}

export function ChartLegend({ items, onToggle, align = 'start', compact, className }: ChartLegendProps) {
  if (items.length === 0) return null;
  return (
    <ul className={cx('mp-ch-legend', `mp-ch-legend--${align}`, compact && 'mp-ch-legend--compact', className)}>
      {items.map((it) => {
        const body = (
          <>
            <span
              className={cx('mp-ch-swatch', `mp-ch-swatch--${it.variant ?? 'solid'}`)}
              style={{ '--mp-ch-c': it.color } as CSSProperties}
              aria-hidden
            />
            <span className="mp-ch-legend-label">{it.label}</span>
            {it.value != null && <span className="mp-ch-legend-value">{it.value}</span>}
          </>
        );
        return (
          <li key={it.id} className={cx('mp-ch-legend-item', it.hidden && 'is-hidden')}>
            {onToggle ? (
              <button
                type="button"
                className="mp-ch-legend-btn"
                aria-pressed={!it.hidden}
                title={it.hidden ? `Show ${it.label}` : `Hide ${it.label}`}
                onClick={() => onToggle(it.id)}
              >
                {body}
              </button>
            ) : (
              body
            )}
          </li>
        );
      })}
    </ul>
  );
}

/* ----------------------------------------------------------------- Tooltip */

export interface TooltipRow {
  label: string;
  value: ReactNode;
  color?: string;
  variant?: LegendItem['variant'];
  emphasis?: boolean;
}

export interface ChartTooltipProps {
  /** Position in px relative to the nearest `.mp-ch-root`. */
  x: number;
  y: number;
  visible: boolean;
  title?: ReactNode;
  rows?: TooltipRow[];
  children?: ReactNode;
  /** Width of the container, used to flip the tooltip to the left of the pointer near the right edge. */
  containerWidth?: number;
}

/** Floating tooltip. Positioned with a transform only, so moving it never causes layout. */
export function ChartTooltip({ x, y, visible, title, rows, children, containerWidth }: ChartTooltipProps) {
  const flip = containerWidth != null && x > containerWidth * 0.58;
  return (
    <div
      className={cx('mp-ch-tip', visible && 'is-visible', flip && 'is-flipped')}
      style={{ transform: `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)` }}
      role="presentation"
    >
      <div className="mp-ch-tip-body">
        {title != null && <div className="mp-ch-tip-title">{title}</div>}
        {rows?.map((r, i) => (
          <div key={i} className={cx('mp-ch-tip-row', r.emphasis && 'is-emphasis')}>
            {r.color && (
              <span
                className={cx('mp-ch-swatch', `mp-ch-swatch--${r.variant ?? 'solid'}`)}
                style={{ '--mp-ch-c': r.color } as CSSProperties}
                aria-hidden
              />
            )}
            <span className="mp-ch-tip-label">{r.label}</span>
            <span className="mp-ch-tip-value">{r.value}</span>
          </div>
        ))}
        {children}
      </div>
    </div>
  );
}

export interface HoverTip<T> {
  tip: { x: number; y: number; width: number; data: T } | null;
  /** Show the tooltip at the pointer position of `e`, relative to the container. */
  show: (e: MouseEvent | { clientX: number; clientY: number }, data: T) => void;
  hide: () => void;
  containerRef: React.RefObject<HTMLDivElement | null>;
}

/** Hover state for SVG/HTML charts: pointer position relative to a container plus a data payload. */
export function useHoverTip<T>(): HoverTip<T> {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [tip, setTip] = useState<HoverTip<T>['tip']>(null);
  const show = useCallback((e: { clientX: number; clientY: number }, data: T) => {
    const el = containerRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setTip({ x: e.clientX - r.left, y: e.clientY - r.top, width: r.width, data });
  }, []);
  const hide = useCallback(() => setTip(null), []);
  return { tip, show, hide, containerRef };
}

/* ------------------------------------------------------------------- Frame */

export interface ChartFrameProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Leading icon in the header. */
  icon?: ReactNode;
  /** Headline value shown at the right of the title row (hero number). */
  value?: ReactNode;
  /** Controls at the far right of the header (range buttons, toggles). */
  actions?: ReactNode;
  /** When given, an expand-to-fullscreen button is rendered. */
  onExpand?: () => void;
  expandLabel?: string;
  footer?: ReactNode;
  /** `plain` drops the card chrome (for use inside an existing card). */
  variant?: 'card' | 'plain';
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

/** Card chrome for a chart: title, subtitle, headline value, actions, expand button. */
export function ChartFrame({
  title,
  subtitle,
  icon,
  value,
  actions,
  onExpand,
  expandLabel = 'Expand to full screen',
  footer,
  variant = 'card',
  className,
  style,
  children,
}: ChartFrameProps) {
  const hasHead = title != null || subtitle != null || value != null || actions != null || onExpand != null;
  return (
    <section className={cx('mp-ch-frame', `mp-ch-frame--${variant}`, className)} style={style}>
      {hasHead && (
        <header className="mp-ch-frame-head">
          {icon && <span className="mp-ch-frame-icon">{icon}</span>}
          <div className="mp-ch-frame-titles">
            {title != null && <h3 className="mp-ch-frame-title">{title}</h3>}
            {subtitle != null && <p className="mp-ch-frame-sub">{subtitle}</p>}
          </div>
          {value != null && <div className="mp-ch-frame-value">{value}</div>}
          {(actions != null || onExpand) && (
            <div className="mp-ch-frame-actions">
              {actions}
              {onExpand && (
                <button type="button" className="mp-ch-iconbtn" onClick={onExpand} aria-label={expandLabel} title={expandLabel}>
                  <Maximize2 size={14} aria-hidden />
                </button>
              )}
            </div>
          )}
        </header>
      )}
      <div className="mp-ch-frame-body">{children}</div>
      {footer != null && <footer className="mp-ch-frame-foot">{footer}</footer>}
    </section>
  );
}

/** Visually hidden content for screen readers (table fallbacks). */
export function SrOnly({ children, as: Tag = 'div' }: { children: ReactNode; as?: 'div' | 'span' }) {
  return <Tag className="mp-ch-sr">{children}</Tag>;
}
