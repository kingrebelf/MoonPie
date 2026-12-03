/** One picture, large: a crop editor (drag / resize, aspect presets, buckets, face and subject boxes), a mask brush, a control image. */
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import clsx from 'clsx';
import { Brush, ChevronLeft, ChevronRight, Crop as CropIcon, Eraser, Layers, RotateCcw, Save, SquareDashed, Trash2, Upload } from 'lucide-react';
import { aspectBuckets, cropFor, nearestBucket, type Crop, type DatasetImage, type ImageDatasetKind } from '@moonpie/shared';
import { Badge, Button, Callout, Checkbox, Segmented, Select, Slider } from '../../components/core';
import { Dialog } from '../../components/overlays';
import { Img, useBusy, useSrc, type LibCtx } from './common';
import { ASPECT_PRESETS, clampCrop, cropBox, dragCrop, errText, fitAspect, type CropHandle } from './lib';

type Mode = 'crop' | 'mask' | 'control';

export function Lightbox({ dsId, ctx, img, kind, onClose, onPrev, onNext, onSaved }: {
  dsId: string; ctx: LibCtx; img: DatasetImage | null; kind: ImageDatasetKind; onClose: () => void; onPrev?: () => void; onNext?: () => void; onSaved: (img: DatasetImage) => void;
}) {
  const [mode, setMode] = useState<Mode>('crop');
  return (
    <Dialog open={img != null} onClose={onClose} title={img?.name ?? 'Image'} description={img ? `${img.width}×${img.height}${img.bucket ? ` · bucket ${img.bucket.w}×${img.bucket.h}` : ''}` : undefined} width={1100} className="tr-lib-lightbox">
      {img && (
        <div className="tr-lib-stack" data-testid="ds-lightbox">
          <div className="tr-row">
            <Segmented<Mode> aria-label="Edit" value={mode} onChange={setMode} options={[
              { value: 'crop', label: 'Crop', icon: <CropIcon size={14} aria-hidden /> },
              { value: 'mask', label: 'Mask', icon: <SquareDashed size={14} aria-hidden /> },
              { value: 'control', label: kind === 'paired' ? 'Pair' : 'Control', icon: <Layers size={14} aria-hidden /> },
            ]} />
            <span className="tr-grow" />
            <Button size="sm" variant="ghost" icon={<ChevronLeft size={14} />} disabled={!onPrev} onClick={onPrev}>Previous</Button>
            <Button size="sm" variant="ghost" iconRight={<ChevronRight size={14} />} disabled={!onNext} onClick={onNext}>Next</Button>
          </div>
          {mode === 'crop' && <CropEditor key={img.id} dsId={dsId} ctx={ctx} img={img} onSaved={onSaved} />}
          {mode === 'mask' && <MaskPainter key={img.id} dsId={dsId} ctx={ctx} img={img} onSaved={onSaved} />}
          {mode === 'control' && <ControlPane key={img.id} dsId={dsId} ctx={ctx} img={img} kind={kind} onSaved={onSaved} />}
        </div>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ crop */

function CropEditor({ dsId, ctx, img, onSaved }: { dsId: string; ctx: LibCtx; img: DatasetImage; onSaved: (img: DatasetImage) => void }) {
  const W = img.width;
  const H = img.height;
  const [preset, setPreset] = useState<string>(img.bucket ? `${img.bucket.w}x${img.bucket.h}` : 'free');
  const [resolution, setResolution] = useState(1024);
  const buckets = aspectBuckets(resolution);
  const ratioOf = (id: string): number | null => {
    const p = ASPECT_PRESETS.find((x) => x.id === id);
    if (p) return p.ratio;
    const [w, h] = id.split('x').map(Number);
    return w && h ? w / h : null;
  };
  const ratio = ratioOf(preset);
  const initial = (): Crop => img.crop ?? (ratio ? cropFor(W, H, { w: ratio * 1000, h: 1000 }, img.face ?? img.subject, Boolean(img.face)) : { x: 0, y: 0, w: W, h: H });
  const [crop, setCrop] = useState<Crop>(initial);
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ handle: CropHandle; x: number; y: number; start: Crop; scale: number } | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const box = cropBox(crop, W, H);

  const choose = (id: string) => {
    setPreset(id);
    const r = ratioOf(id);
    if (r) setCrop((c) => fitAspect(c.w * c.h < W * H * 0.2 ? { x: 0, y: 0, w: W, h: H } : c, r, W, H));
  };
  const down = (handle: CropHandle) => (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = frame.current?.getBoundingClientRect();
    if (!rect || !rect.width) return;
    (e.target as Element).setPointerCapture?.(e.pointerId);
    drag.current = { handle, x: e.clientX, y: e.clientY, start: crop, scale: W / rect.width };
  };
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d) return;
    setCrop(dragCrop(d.start, d.handle, (e.clientX - d.x) * d.scale, (e.clientY - d.y) * d.scale, ratio, W, H));
  };
  const up = () => { drag.current = null; };
  const nudge = (e: ReactKeyboardEvent) => {
    const step = e.shiftKey ? 32 : 4;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key as 'ArrowLeft'];
    if (!d) return;
    e.preventDefault();
    setCrop((c) => dragCrop(c, 'move', d[0]!, d[1]!, ratio, W, H));
  };
  const save = (c: Crop | null) => void run('save', async () => {
    if (!ctx.lib) return;
    onSaved(await ctx.lib.patchImage(dsId, img.id, { crop: c ? clampCrop(c, W, H) : null }));
  });
  const auto = () => {
    const b = ratio ? { w: ratio * 1000, h: 1000 } : nearestBucket(W, H, buckets);
    setCrop(cropFor(W, H, b, img.face ?? img.subject, Boolean(img.face)));
    if (!ratio) setPreset(`${b.w}x${b.h}`);
  };

  return (
    <div className="tr-lib-cropwrap">
      <div className="tr-lib-cropframe" ref={frame} onPointerMove={move} onPointerUp={up} onPointerCancel={up} style={{ aspectRatio: `${W} / ${H}`, width: `min(100%, calc(70vh * ${(W / H).toFixed(4)}))` }} data-testid="ds-crop">
        <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'file', img.updated_at) : img.url)} deps={[ctx.lib, dsId, img.id, img.updated_at]} alt={img.name} className="tr-lib-cropimg" />
        {img.face && <span className="tr-lib-box tr-lib-box--face" style={cropBox(img.face, W, H)!} title="Face" />}
        {img.subject && <span className="tr-lib-box tr-lib-box--subject" style={cropBox(img.subject, W, H)!} title="Subject" />}
        {box && (
          <div className="tr-lib-croprect" style={box} onPointerDown={down('move')} tabIndex={0} role="group" aria-label={`Crop ${crop.w}×${crop.h} at ${crop.x},${crop.y}. Arrow keys move it.`} onKeyDown={nudge}>
            {(['nw', 'ne', 'sw', 'se'] as const).map((h) => <span key={h} className={`tr-lib-crophandle tr-lib-crophandle--${h}`} onPointerDown={down(h)} aria-hidden />)}
            <span className="tr-lib-cropsize">{crop.w}×{crop.h}</span>
          </div>
        )}
      </div>
      <div className="tr-lib-cropside">
        <b>Shape</b>
        <div className="tr-chips" role="group" aria-label="Aspect">
          {ASPECT_PRESETS.map((p) => (
            <button key={p.id} type="button" className={clsx('tr-chip', preset === p.id && 'is-on')} aria-pressed={preset === p.id} onClick={() => choose(p.id)}>{p.label}</button>
          ))}
        </div>
        <div className="tr-row">
          <Select size="sm" value={buckets.some((b) => `${b.w}x${b.h}` === preset) ? preset : ''} onChange={(v) => v && choose(v)} aria-label="Bucket" options={[{ value: '', label: 'A training bucket…' }, ...buckets.map((b) => ({ value: `${b.w}x${b.h}`, label: `${b.w}×${b.h}` }))]} />
          <Select size="sm" value={String(resolution)} onChange={(v) => setResolution(Number(v))} aria-label="Bucket resolution" options={['512', '768', '1024', '1280', '1536']} />
        </div>
        {(img.face || img.subject) && (
          <p className="tr-muted">
            {img.face && <Badge size="sm" tone="info">face</Badge>} {img.subject && <Badge size="sm" tone="accent">subject</Badge>} boxes from the vision model.
          </p>
        )}
        <div className="tr-lib-stack">
          <Button size="sm" variant="ghost" onClick={auto}>Centre on the {img.face ? 'face' : img.subject ? 'subject' : 'middle'}</Button>
          <Button size="sm" variant="ghost" onClick={() => setCrop({ x: 0, y: 0, w: W, h: H })}>Whole picture</Button>
          <Button size="sm" variant="primary" icon={<Save size={14} />} disabled={!ctx.lib} loading={busy === 'save'} onClick={() => save(crop)} data-testid="ds-crop-save">Save the crop</Button>
          <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} disabled={!ctx.lib || !img.crop} onClick={() => save(null)}>Reset (no crop)</Button>
        </div>
        <p className="tr-muted">Drag the box to move it, a corner to resize. Arrow keys move it (Shift: faster).</p>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ mask */

const MAX_MASK = 2048;
// The mask is data for the trainer, not a theme colour: white keeps a pixel, black drops it.
const MASK_ON = '#fff'; // colour-ok: mask pixel value
const MASK_OFF = '#000'; // colour-ok: mask pixel value

function MaskPainter({ dsId, ctx, img, onSaved }: { dsId: string; ctx: LibCtx; img: DatasetImage; onSaved: (img: DatasetImage) => void }) {
  const scale = Math.min(1, MAX_MASK / Math.max(img.width, img.height));
  const cw = Math.max(1, Math.round(img.width * scale));
  const ch = Math.max(1, Math.round(img.height * scale));
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState(48);
  const [erase, setErase] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [show, setShow] = useState(true);
  const last = useRef<{ x: number; y: number } | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const { busy, run } = useBusy(ctx.onError);
  const maskSrc = useSrc(() => (img.has_mask && ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'mask', img.updated_at) : null), [ctx.lib, dsId, img.id, img.has_mask, img.updated_at]);

  useEffect(() => {
    const c = canvas.current?.getContext('2d');
    if (!c) return;
    c.fillStyle = MASK_OFF;
    c.fillRect(0, 0, cw, ch);
    if (!maskSrc) return;
    const im = new Image();
    im.crossOrigin = 'anonymous';
    im.onload = () => c.drawImage(im, 0, 0, cw, ch);
    im.src = maskSrc;
  }, [maskSrc, cw, ch]);

  const at = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * cw, y: ((e.clientY - r.top) / r.height) * ch, k: cw / r.width };
  };
  const paint = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const c = canvas.current?.getContext('2d');
    if (!c) return;
    const p = at(e);
    c.strokeStyle = c.fillStyle = erase ? MASK_OFF : MASK_ON;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    c.lineWidth = size * p.k;
    c.beginPath();
    if (last.current) {
      c.moveTo(last.current.x, last.current.y);
      c.lineTo(p.x, p.y);
      c.stroke();
    } else {
      c.arc(p.x, p.y, (size * p.k) / 2, 0, Math.PI * 2);
      c.fill();
    }
    last.current = { x: p.x, y: p.y };
    setDirty(true);
  };
  const fill = (white: boolean) => {
    const c = canvas.current?.getContext('2d');
    if (!c) return;
    c.fillStyle = white ? MASK_ON : MASK_OFF;
    c.fillRect(0, 0, cw, ch);
    setDirty(true);
  };
  const save = () => void run('save', async () => {
    if (!ctx.lib || !canvas.current) return;
    const blob = await new Promise<Blob | null>((ok) => canvas.current!.toBlob(ok, 'image/png'));
    if (!blob) throw new Error('Could not draw the mask.');
    onSaved(await ctx.lib.putImageFile(dsId, img.id, 'mask', blob));
    setDirty(false);
  });

  return (
    <div className="tr-lib-cropwrap">
      <div className="tr-lib-cropframe" style={{ aspectRatio: `${img.width} / ${img.height}`, width: `min(100%, calc(70vh * ${(img.width / img.height).toFixed(4)}))` }} data-testid="ds-mask">
        <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'file', img.updated_at) : img.url)} deps={[ctx.lib, dsId, img.id, img.updated_at]} alt={img.name} className="tr-lib-cropimg" />
        <canvas
          ref={canvas}
          width={cw}
          height={ch}
          className={clsx('tr-lib-maskcanvas', !show && 'is-hidden')}
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); last.current = null; paint(e); }}
          onPointerMove={(e) => { if (e.buttons & 1) paint(e); }}
          onPointerUp={() => { last.current = null; }}
          aria-label="Mask: paint the subject white"
        />
      </div>
      <div className="tr-lib-cropside">
        <b>Mask</b>
        <p className="tr-muted">White is the subject the trainer focuses on; black is ignored (masked loss).</p>
        <div className="tr-row">
          <Button size="sm" variant={!erase ? 'outline' : 'ghost'} aria-pressed={!erase} icon={<Brush size={14} />} onClick={() => setErase(false)}>Paint</Button>
          <Button size="sm" variant={erase ? 'outline' : 'ghost'} aria-pressed={erase} icon={<Eraser size={14} />} onClick={() => setErase(true)}>Erase</Button>
        </div>
        <Slider label="Brush" min={4} max={200} value={size} onChange={setSize} format={(v) => `${v} px`} />
        <div className="tr-row">
          <Button size="sm" variant="ghost" onClick={() => fill(true)}>All white</Button>
          <Button size="sm" variant="ghost" onClick={() => fill(false)}>Clear</Button>
        </div>
        <Checkbox checked={show} onChange={setShow} label="Show the mask" />
        <Button size="sm" variant="primary" icon={<Save size={14} />} disabled={!ctx.lib || !dirty} loading={busy === 'save'} onClick={save} data-testid="ds-mask-save">Save the mask</Button>
        <Button size="sm" variant="ghost" icon={<Upload size={14} />} disabled={!ctx.lib} onClick={() => file.current?.click()}>Upload a mask</Button>
        <input ref={file} type="file" accept="image/*" hidden onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f && ctx.lib) void ctx.lib.putImageFile(dsId, img.id, 'mask', f).then(onSaved, (er: unknown) => ctx.onError(errText(er)));
        }} />
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={!ctx.lib || !img.has_mask} loading={busy === 'rm'} onClick={() => void run('rm', async () => onSaved(await ctx.lib!.removeImageFile(dsId, img.id, 'mask')))}>Remove the mask</Button>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ control / pair */

function ControlPane({ dsId, ctx, img, kind, onSaved }: { dsId: string; ctx: LibCtx; img: DatasetImage; kind: ImageDatasetKind; onSaved: (img: DatasetImage) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const { busy, run } = useBusy(ctx.onError);
  const word = kind === 'paired' ? 'before / control image' : 'control image';
  return (
    <div className="tr-lib-stack" data-testid="ds-control">
      {kind !== 'paired' && <Callout tone="info">A control image (a pose, depth or edge map, or the "before" picture) is exported beside this one for ControlNet and edit trainers.</Callout>}
      <div className="tr-lib-pairview">
        <figure>
          {img.has_control
            ? <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'control', img.updated_at) : null)} deps={[ctx.lib, dsId, img.id, img.updated_at]} alt={`The ${word}`} className="tr-lib-pairimg" />
            : <div className="tr-lib-pairempty">No {word} yet</div>}
          <figcaption>{kind === 'paired' ? 'Before / control' : 'Control'}</figcaption>
        </figure>
        <figure>
          <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'file', img.updated_at) : img.url)} deps={[ctx.lib, dsId, img.id, img.updated_at]} alt={img.name} className="tr-lib-pairimg" />
          <figcaption>Target</figcaption>
        </figure>
      </div>
      <div className="tr-row">
        <Button size="sm" variant="primary" icon={<Upload size={14} />} disabled={!ctx.lib} loading={busy === 'up'} onClick={() => file.current?.click()}>{img.has_control ? 'Replace' : 'Upload'} the {word}</Button>
        <input ref={file} type="file" accept="image/*" hidden onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void run('up', async () => onSaved(await ctx.lib!.putImageFile(dsId, img.id, 'control', f)));
        }} />
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={!ctx.lib || !img.has_control} loading={busy === 'rm'} onClick={() => void run('rm', async () => onSaved(await ctx.lib!.removeImageFile(dsId, img.id, 'control')))}>Remove it</Button>
      </div>
    </div>
  );
}
