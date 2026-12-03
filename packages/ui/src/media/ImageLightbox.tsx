import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode, type WheelEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react';
import clsx from 'clsx';
import { isTopLayer, popLayer, pushLayer } from '../components/overlays';
import './cards.css';

export interface LightboxImage {
  src: string;
  alt?: string;
  /** Under the picture: a name, the prompt, sizes. */
  caption?: ReactNode;
  /** Checkerboard behind it (pictures with transparency). */
  transparent?: boolean;
}

export interface ImageLightboxProps {
  images: LightboxImage[];
  /** The picture shown; `null` closes the lightbox. */
  index: number | null;
  onIndexChange: (index: number | null) => void;
  /** Extra buttons in the toolbar for the picture shown. */
  actions?: (index: number) => ReactNode;
  /** Accessible name of the dialog. Default "Picture viewer". */
  label?: string;
}

const MAX_ZOOM = 6;

/**
 * Full-window picture viewer: wheel or buttons zoom, drag pans, arrow keys move through the set, Escape closes.
 * Rendered into `document.body`; nothing is rendered while `index` is null.
 */
export function ImageLightbox({ images, index, onIndexChange, actions, label = 'Picture viewer' }: ImageLightboxProps) {
  const open = index !== null && index >= 0 && index < images.length;
  const root = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ z: 1, x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const count = images.length;

  const go = useCallback((d: number) => {
    if (index === null || count < 2) return;
    onIndexChange((index + d + count) % count);
  }, [index, count, onIndexChange]);
  const zoom = useCallback((f: number) => setView((v) => {
    const z = Math.min(MAX_ZOOM, Math.max(1, v.z * f));
    return z === 1 ? { z, x: 0, y: 0 } : { ...v, z };
  }), []);

  useEffect(() => { setView({ z: 1, x: 0, y: 0 }); }, [index]);

  useEffect(() => {
    if (!open) return;
    const layer = pushLayer();
    const before = document.activeElement as HTMLElement | null;
    root.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (!isTopLayer(layer)) return;
      if (e.key === 'Escape') { e.preventDefault(); onIndexChange(null); }
      else if (e.key === 'ArrowRight') go(1);
      else if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === '+' || e.key === '=') zoom(1.4);
      else if (e.key === '-') zoom(1 / 1.4);
      else if (e.key === '0') setView({ z: 1, x: 0, y: 0 });
    };
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
      popLayer(layer);
      before?.focus?.();
    };
  }, [open, go, zoom, onIndexChange]);

  if (!open || typeof document === 'undefined') return null;
  const image = images[index] as LightboxImage;

  const onWheel = (e: WheelEvent): void => zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15);
  const onDown = (e: RPointerEvent): void => {
    if (view.z <= 1) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, ox: view.x, oy: view.y };
  };
  const onMove = (e: RPointerEvent): void => {
    const d = drag.current;
    if (!d) return;
    setView((v) => ({ ...v, x: d.ox + e.clientX - d.x, y: d.oy + e.clientY - d.y }));
  };
  const onUp = (): void => { drag.current = null; };

  return createPortal(
    <div ref={root} className="mp-lbx" role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} data-testid="media-lightbox">
      <div className="mp-lbx__bar">
        <span className="mp-lbx__count mp-num">{count > 1 ? `${index + 1} / ${count}` : ''}</span>
        <span className="mp-lbx__grow" />
        {actions?.(index)}
        <button type="button" className="mp-lbx__btn" aria-label="Zoom out" onClick={() => zoom(1 / 1.4)} disabled={view.z <= 1}><Minus size={16} /></button>
        <span className="mp-lbx__zoom mp-num">{Math.round(view.z * 100)} %</span>
        <button type="button" className="mp-lbx__btn" aria-label="Zoom in" onClick={() => zoom(1.4)} disabled={view.z >= MAX_ZOOM}><Plus size={16} /></button>
        <button type="button" className="mp-lbx__btn" aria-label="Close" onClick={() => onIndexChange(null)}><X size={18} /></button>
      </div>
      <div
        className={clsx('mp-lbx__stage', view.z > 1 && 'is-zoomed')}
        onWheel={onWheel}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
        onClick={(e) => { if (e.target === e.currentTarget) onIndexChange(null); }}
        onDoubleClick={() => (view.z > 1 ? setView({ z: 1, x: 0, y: 0 }) : zoom(2))}
      >
        <img
          className={clsx('mp-lbx__img', image.transparent && 'mp-media-checker')}
          src={image.src}
          alt={image.alt ?? ''}
          draggable={false}
          style={{ transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.z})` }}
        />
      </div>
      {count > 1 && (
        <>
          <button type="button" className="mp-lbx__nav mp-lbx__nav--prev" aria-label="Previous picture" onClick={() => go(-1)}><ChevronLeft size={22} /></button>
          <button type="button" className="mp-lbx__nav mp-lbx__nav--next" aria-label="Next picture" onClick={() => go(1)}><ChevronRight size={22} /></button>
        </>
      )}
      {image.caption && <div className="mp-lbx__caption">{image.caption}</div>}
    </div>,
    document.body,
  );
}
