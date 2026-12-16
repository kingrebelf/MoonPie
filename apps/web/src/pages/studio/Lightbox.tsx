import { useCallback, useEffect, useRef, useState, type PointerEvent as RPointerEvent, type WheelEvent } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { Box, ChevronLeft, ChevronRight, Crop, Download, ImagePlus, Info, Maximize2, Minus, PencilLine, Plus, Scissors, Star, Terminal, Trash2, X } from 'lucide-react';
import { Badge, Button, DescriptionList, IconButton, Kbd, LogoLoader, formatBytes, formatDateTime } from '@moonpie/ui';
import { useBlobUrl } from './blobs';
import type { GalleryActions } from './Gallery';
import { bytesOf, errorText, filesOf, ms, paramLabel, paramValue, promptOf, shownParams, sizeOf, titleOf } from './util';
import type { Job } from './util';
import { choicesFor } from './upscale';

export interface LightboxProps {
  /** Finished pictures in gallery order. */
  jobs: Job[];
  id: string | null;
  onChange: (id: string | null) => void;
  actions: GalleryActions;
  /** Offer the Studio's tools (3D, edit, cutout, reference, rename). The Library shows the viewer without them. */
  tools?: boolean;
}

const MAX_ZOOM = 6;

/** Full-screen picture viewer: wheel or pinch-free zoom, drag to pan, arrow keys to move through the gallery. */
export function Lightbox({ jobs, id, onChange, actions, tools = true }: LightboxProps) {
  const index = id ? jobs.findIndex((j) => j.id === id) : -1;
  const job = index >= 0 ? jobs[index] : undefined;
  const reduce = useReducedMotionConfig();
  const root = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  const view = useRef({ z: 1, x: 0, y: 0 });
  const drag = useRef<{ x: number; y: number; ox: number; oy: number; moved: boolean } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [dir, setDir] = useState(0);
  const last = useRef<HTMLElement | null>(null);

  const apply = useCallback((z: number, x: number, y: number, animate = false) => {
    const el = img.current;
    const zc = Math.min(MAX_ZOOM, Math.max(1, z));
    const max = el ? { x: (el.clientWidth * (zc - 1)) / 2, y: (el.clientHeight * (zc - 1)) / 2 } : { x: 0, y: 0 };
    const nx = Math.min(max.x, Math.max(-max.x, x));
    const ny = Math.min(max.y, Math.max(-max.y, y));
    view.current = { z: zc, x: nx, y: ny };
    if (el) {
      el.style.transition = animate ? 'transform 220ms cubic-bezier(.2,.8,.2,1)' : 'none';
      el.style.transform = `translate3d(${nx}px, ${ny}px, 0) scale(${zc})`;
    }
    setZoom((s) => (Math.abs(s - zc) > 0.001 ? zc : s));
  }, []);

  const go = useCallback((d: number) => {
    if (index < 0 || jobs.length < 2) return;
    const next = jobs[(index + d + jobs.length) % jobs.length];
    if (next) { setDir(d); onChange(next.id); }
  }, [index, jobs, onChange]);

  useEffect(() => { apply(1, 0, 0); }, [id, apply]);

  const open = !!job;
  useEffect(() => {
    if (!open) return;
    last.current = document.activeElement as HTMLElement | null;
    root.current?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
      last.current?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      // A confirm dialog on top owns the keyboard.
      if (document.querySelector('.mp-dialog')) return;
      if (e.key === 'Escape') { e.preventDefault(); onChange(null); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
      else if (e.key === '+' || e.key === '=') apply(view.current.z * 1.4, view.current.x, view.current.y, true);
      else if (e.key === '-') apply(view.current.z / 1.4, view.current.x, view.current.y, true);
      else if (e.key === '0') apply(1, 0, 0, true);
      else if (e.key === 'Tab') {
        // Keep focus inside the viewer.
        const f = root.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])');
        if (!f || f.length === 0) return;
        const first = f[0];
        const lastEl = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastEl?.focus(); }
        else if (!e.shiftKey && document.activeElement === lastEl) { e.preventDefault(); first?.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, go, onChange, apply]);

  const onWheel = (e: WheelEvent) => {
    const el = img.current;
    if (!el) return;
    const { z, x, y } = view.current;
    const nz = Math.min(MAX_ZOOM, Math.max(1, z * (e.deltaY < 0 ? 1.18 : 1 / 1.18)));
    const r = el.getBoundingClientRect();
    const cx = e.clientX - (r.left + r.width / 2);
    const cy = e.clientY - (r.top + r.height / 2);
    const k = nz / z;
    apply(nz, x - cx * (k - 1), y - cy * (k - 1));
  };
  const onDown = (e: RPointerEvent) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, ox: view.current.x, oy: view.current.y, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onMove = (e: RPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) d.moved = true;
    if (view.current.z > 1) apply(view.current.z, d.ox + dx, d.oy + dy);
  };
  const onUp = (e: RPointerEvent) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (view.current.z === 1 && d.moved && Math.abs(e.clientX - d.x) > 60) go(e.clientX < d.x ? 1 : -1);
  };
  const onDouble = () => (view.current.z > 1 ? apply(1, 0, 0, true) : apply(2.5, 0, 0, true));

  // The full picture, with the thumbnail (usually cached already) underneath while it loads.
  const full = useBlobUrl(job?.result_url ?? null);
  const thumb = useBlobUrl(job?.thumb_url ?? null);
  if (typeof document === 'undefined') return null;
  const params = job ? shownParams(job) : [];
  const size = job ? sizeOf(job) : null;
  const title = job ? titleOf(job) : '';
  const prompt = job ? promptOf(job) : '';
  const starred = job?.favorite ?? false;
  const shown = full.src ?? thumb.src;

  return createPortal(
    <AnimatePresence>
      {job && (
        <motion.div
          ref={root}
          key="lightbox"
          className="st-lb"
          data-testid="lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={`${title}, picture ${index + 1} of ${jobs.length}`}
          tabIndex={-1}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
        >
          <div className="st-lb__stage" onWheel={onWheel} onClick={(e) => { if (e.target === e.currentTarget) onChange(null); }}>
            <AnimatePresence mode="popLayout" custom={dir} initial={false}>
              <motion.div
                key={job.id}
                className={`st-lb__frame${zoom > 1 ? ' is-zoomed' : ''}`}
                custom={dir}
                initial={reduce ? { opacity: 0 } : { opacity: 0, x: dir * 60, scale: 0.97 }}
                animate={{ opacity: 1, x: 0, scale: 1 }}
                exit={reduce ? { opacity: 0 } : { opacity: 0, x: dir * -60, scale: 0.97 }}
                transition={{ type: 'spring', stiffness: 360, damping: 34 }}
                onPointerDown={onDown}
                onPointerMove={onMove}
                onPointerUp={onUp}
                onPointerCancel={onUp}
                onDoubleClick={onDouble}
              >
                {shown ? (
                  <img ref={img} data-testid="lightbox-image" data-full={full.src ? 'true' : 'false'} className={`${job.kind === 'cutout' ? 'st-checker' : ''}${full.src ? '' : ' is-preview'}`} src={shown} alt={prompt || title} draggable={false} onLoad={() => apply(view.current.z, view.current.x, view.current.y)} />
                ) : full.error ? (
                  <div className="st-lb__wait" role="alert">The picture could not be loaded. {errorText(full.error)}</div>
                ) : (
                  <div className="st-lb__wait"><LogoLoader label="Loading the picture…" size={56} /></div>
                )}
              </motion.div>
            </AnimatePresence>

            {jobs.length > 1 && (
              <>
                <button type="button" className="st-lb__nav st-lb__nav--prev" onClick={() => go(-1)} aria-label="Previous picture"><ChevronLeft size={22} /></button>
                <button type="button" className="st-lb__nav st-lb__nav--next" onClick={() => go(1)} aria-label="Next picture"><ChevronRight size={22} /></button>
              </>
            )}
            <div className="st-lb__zoom" role="toolbar" aria-label="Zoom">
              <button type="button" onClick={() => apply(view.current.z / 1.4, view.current.x, view.current.y, true)} disabled={zoom <= 1} aria-label="Zoom out"><Minus size={15} /></button>
              <button type="button" className="st-lb__pct mp-num" onClick={() => apply(1, 0, 0, true)} aria-label="Reset zoom">{Math.round(zoom * 100)}%</button>
              <button type="button" onClick={() => apply(view.current.z * 1.4, view.current.x, view.current.y, true)} disabled={zoom >= MAX_ZOOM} aria-label="Zoom in"><Plus size={15} /></button>
            </div>
            <button type="button" className="st-lb__x" onClick={() => onChange(null)} aria-label="Close"><X size={18} /></button>
            <div className="st-lb__count mp-num">{index + 1} / {jobs.length}</div>
          </div>

          <aside className="st-lb__side">
            <header className="st-lb__head">
              <div style={{ minWidth: 0 }}>
                <div className="mp-eyebrow">{job.kind === 'cutout' ? 'Cutout' : 'Image'}{job.gpu !== null ? ` · made on GPU ${job.gpu}` : ''}</div>
                <h3 className="mp-truncate">{title}</h3>
              </div>
              {(actions.canWrite || starred) && (
                <button type="button" className={`st-star${starred ? ' is-on' : ''}`} aria-pressed={starred} disabled={!actions.canWrite} aria-label={starred ? 'Remove from favourites' : 'Add to favourites'} title={starred ? 'Remove from favourites' : 'Add to favourites'} onClick={() => actions.favorite(job, !starred)}>
                  <Star size={17} fill={starred ? 'currentColor' : 'none'} aria-hidden />
                </button>
              )}
              <IconButton label="Close" onClick={() => onChange(null)}><X size={17} /></IconButton>
            </header>
            <div className="st-lb__body">
              {prompt && (
                <section>
                  <h4 className="mp-eyebrow">Prompt</h4>
                  <p className="st-lb__prompt">{prompt}</p>
                </section>
              )}
              <section>
                <h4 className="mp-eyebrow">Parameters</h4>
                <DescriptionList
                  className="st-dl"
                  items={[
                    ['Size', <span className="mp-num" key="s">{size ? `${size.width} × ${size.height}` : '—'}</span>],
                    ...params.filter(([k]) => k !== 'width' && k !== 'height' && k !== 'reference_ids').map(([k, v]) => [paramLabel(k), <span className="mp-num" key={k}>{paramValue(v)}</span>] as const),
                    ['File', <span className="mp-num" key="f">{formatBytes(bytesOf(job))}</span>],
                    ['Made', formatDateTime(ms(job.finished_at ?? job.created_at))],
                  ]}
                />
                {job.metadata['mock'] === true && <Badge tone="gold" size="sm" className="st-lb__mock">Mock picture</Badge>}
              </section>
              <section className="st-lb__acts">
                <Button variant="primary" block icon={<Download size={15} />} onClick={() => actions.download(job)}>Download PNG</Button>
                <div className="st-lb__row">
                  {filesOf(job).slice(1).map((f) => <Button key={f.id} size="sm" variant="outline" onClick={() => actions.download(job, f)}>{f.label}</Button>)}
                </div>
                {actions.canWrite && tools && (
                  <>
                    {actions.has3d && <Button block icon={<Box size={15} />} onClick={() => { onChange(null); actions.to3d(job); }}>Send to 3D</Button>}
                    {actions.edit && <Button block icon={<Crop size={15} />} data-testid="lightbox-edit" onClick={() => { onChange(null); actions.edit?.(job); }}>Crop, turn &amp; resize</Button>}
                    {actions.ascii && <Button block icon={<Terminal size={15} />} data-testid="lightbox-ascii" onClick={() => { onChange(null); actions.ascii?.(job); }}>ASCII art</Button>}
                    {job.kind === 'image' && <Button block icon={<Scissors size={15} />} onClick={() => { onChange(null); actions.cutout(job); }}>Remove background</Button>}
                    {actions.upscale && choicesFor(job).length > 0 && (
                      <div className="st-lb__upscale" role="group" aria-label="Upscale">
                        <span className="mp-eyebrow"><Maximize2 size={12} aria-hidden /> Upscale</span>
                        <div className="st-lb__row">
                          {choicesFor(job).map((c) => <Button key={c.scale} size="sm" variant="outline" title={c.hint} data-testid={`lightbox-upscale-${c.scale}`} onClick={() => { onChange(null); actions.upscale?.(job, c.scale); }}>{c.label}</Button>)}
                        </div>
                      </div>
                    )}
                    <Button block icon={<ImagePlus size={15} />} onClick={() => { onChange(null); actions.reference(job); }}>Use as reference</Button>
                    <Button block variant="outline" icon={<PencilLine size={15} />} onClick={() => actions.rename(job)}>Rename</Button>
                  </>
                )}
                <div className="st-lb__row">
                  <Button variant="ghost" icon={<Info size={15} />} onClick={() => { onChange(null); actions.details(job); }}>Job details</Button>
                  {actions.canWrite && <Button variant="ghost" className="st-danger" icon={<Trash2 size={15} />} onClick={() => actions.remove(job)}>Delete</Button>}
                </div>
              </section>
            </div>
            <footer className="st-lb__keys">
              <span><Kbd>←</Kbd><Kbd>→</Kbd> browse</span>
              <span><Kbd>+</Kbd><Kbd>-</Kbd> zoom</span>
              <span><Kbd>Esc</Kbd> close</span>
            </footer>
          </aside>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
