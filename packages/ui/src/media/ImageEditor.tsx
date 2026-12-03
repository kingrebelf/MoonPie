/**
 * The image editor dialog shared by the web Studio and the desktop app: crop with shape presets (drag box and exact
 * numbers), rotate and flip, resize, and the download format, with a live preview. It does not talk to a server: the
 * host loads the picture (`src`, an object or data URL, so the canvas may read it) and saves the edit in `onSave`
 * (`POST /v1/images/{id}/derive` with `save.body`, then a download in `save.download` when asked).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import {
  ArrowLeftRight, ArrowRight, ArrowUpDown, Check, Crop, Download, FileImage, Link2, Maximize2, RotateCcw, RotateCw, Save, Scaling, Undo2, Unlink2,
} from 'lucide-react';
import { Button, Callout, Field, Input, Slider } from '../components/core';
import { Dialog } from '../components/overlays';
import { LogoLoader } from '../brand';
import {
  ASPECTS, EMPTY_EDIT, MAX_SIDE, MIN_SIDE, baseSize, body, clampBox, cropRatio, describe, dragCrop, fitAspect, linked, outputSize, previewPlan, problem, scaled, turn,
} from './image-edit';
import type { AspectPreset, Box, DeriveBody, EditState, Handle, Size } from './image-edit';
import './image-editor.css';

export type ImageEditFormat = 'png' | 'jpg' | 'webp';

export interface ImageEditSave {
  /** The body of `POST /v1/images/{id}/derive`: only what changes, plus the name. */
  body: DeriveBody;
  /** Also download the new image in this format (PNG is the stored file itself). */
  download: { format: ImageEditFormat; quality: number } | null;
}

export interface ImageEditorProps {
  open: boolean;
  onClose: () => void;
  /** The picture as an object or data URL; null while it loads. */
  src: string | null;
  /** Why the picture could not be loaded. */
  loadError?: string | null;
  /** The stored picture's size (crop numbers are in its pixels); defaults to the loaded file's own size. */
  size?: Size | null;
  /** The picture has transparency (a cutout): checkerboard behind it, a warning for JPEG. */
  transparent?: boolean;
  /** Name of the source picture; the new one defaults to "<name> (edited)". */
  sourceName: string;
  /** Save the edit; throw to show the reason in the dialog. The dialog closes when it resolves. */
  onSave: (save: ImageEditSave) => Promise<void>;
  /** Plain words for a thrown error (default: its message). */
  errorText?: (e: unknown) => string;
}

type Tool = 'crop' | 'turn' | 'resize' | 'format';

const TOOLS: readonly { id: Tool; label: string; hint: string; icon: ReactNode }[] = [
  { id: 'crop', label: 'Crop', hint: 'Cut to a shape', icon: <Crop size={18} /> },
  { id: 'turn', label: 'Turn & flip', hint: 'Rotate or mirror', icon: <RotateCw size={18} /> },
  { id: 'resize', label: 'Resize', hint: 'Bigger or smaller', icon: <Scaling size={18} /> },
  { id: 'format', label: 'Format', hint: 'PNG, JPEG or WebP', icon: <FileImage size={18} /> },
];

const FORMATS: readonly { id: ImageEditFormat; label: string; hint: string }[] = [
  { id: 'png', label: 'PNG', hint: 'Lossless, keeps transparency' },
  { id: 'jpg', label: 'JPEG', hint: 'Smaller, no transparency' },
  { id: 'webp', label: 'WebP', hint: 'Smallest, good quality' },
];

const PERCENTS = [25, 50, 100, 150, 200] as const;
const CORNERS: readonly Handle[] = ['nw', 'ne', 'sw', 'se'];
const EDGES: readonly Handle[] = ['n', 's', 'e', 'w'];
const fallbackError = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A small drawn rectangle of the preset's shape: easier to pick than a ratio written out. */
export function AspectGlyph({ preset, source }: { preset: AspectPreset; source: Size }) {
  const r = preset.ratio === null ? null : preset.ratio === 'source' ? source.width / source.height : preset.ratio;
  const w = r === null ? 18 : r >= 1 ? 20 : Math.max(8, Math.round(20 * r));
  const h = r === null ? 14 : r >= 1 ? Math.max(8, Math.round(20 / r)) : 20;
  return (
    <svg width="22" height="22" viewBox="0 0 22 22" aria-hidden className="mp-ied__glyph">
      <rect x={(22 - w) / 2} y={(22 - h) / 2} width={w} height={h} rx="2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray={r === null ? '3 2' : undefined} />
    </svg>
  );
}

/** The letter F turned and mirrored like the result: shows at a glance which way the picture will face. */
export function OrientationGlyph({ edit }: { edit: Pick<EditState, 'rotate' | 'flipX' | 'flipY'> }) {
  // CSS applies the right-most function first: rotate, then flip, the server's order.
  const transform = `scale(${edit.flipX ? -1 : 1}, ${edit.flipY ? -1 : 1}) rotate(${edit.rotate}deg)`;
  return (
    <div className="mp-ied__orient" aria-hidden>
      <span>F</span>
      <ArrowRight size={14} />
      <span className="mp-ied__orient-after" style={{ transform }}>F</span>
    </div>
  );
}

/** Crop, turn, flip and resize a picture into a new one. */
export function ImageEditor({ open, onClose, src, loadError, size, transparent = false, sourceName, onSave, errorText = fallbackError }: ImageEditorProps) {
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [natural, setNatural] = useState<Size | null>(null);
  const source: Size = size ?? natural ?? { width: 1024, height: 1024 };

  const [tool, setTool] = useState<Tool>('crop');
  const [edit, setEdit] = useState<EditState>(EMPTY_EDIT);
  const [aspect, setAspect] = useState<string>('free');
  const [lock, setLock] = useState(true);
  const [format, setFormat] = useState<ImageEditFormat>('png');
  const [quality, setQuality] = useState(92);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'download'>(null);
  const [error, setError] = useState<string | null>(null);

  // A fresh start each time it opens.
  useEffect(() => {
    if (!open) return;
    setTool('crop'); setEdit(EMPTY_EDIT); setAspect('free'); setLock(true); setFormat('png'); setQuality(92); setError(null); setBusy(null);
    setName(`${sourceName} (edited)`.slice(0, 80));
  }, [open, sourceName]);

  // The picture as an element, for the canvas preview.
  useEffect(() => {
    setImg(null);
    setNatural(null);
    if (!src) return;
    const el = new Image();
    el.onload = () => { setImg(el); setNatural({ width: el.naturalWidth || 1, height: el.naturalHeight || 1 }); };
    el.src = src;
    return () => { el.onload = null; };
  }, [src]);

  const preset = ASPECTS.find((a) => a.id === aspect) ?? (ASPECTS[0] as AspectPreset);
  const ratio = cropRatio(preset, source, edit.rotate);
  const base = baseSize(source, edit);
  const out = outputSize(source, edit);
  const issue = problem(source, edit);
  const request = body(source, edit, name);
  const changes = describe(source, edit);

  // A locked resize follows the crop and the rotation.
  useEffect(() => {
    setEdit((e) => {
      if (!lock || e.width === null) return e;
      const next = linked(baseSize(source, e), 'width', e.width);
      return next.height === e.height ? e : { ...e, height: next.height };
    });
  }, [base.width, base.height, lock]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickAspect = (p: AspectPreset) => {
    setAspect(p.id);
    const r = cropRatio(p, source, edit.rotate);
    if (r !== null) setEdit((e) => ({ ...e, crop: fitAspect(source, r) }));
  };
  const rotate = (by: number) => {
    setEdit((e) => {
      const r = turn(e.rotate, by);
      const cr = cropRatio(preset, source, r);
      // A fixed shape is the shape of the result: turning sideways needs a crop of the other shape.
      return { ...e, rotate: r, crop: cr !== null && preset.ratio !== 'source' ? fitAspect(source, cr) : e.crop };
    });
  };
  const setCrop = useCallback((box: Box | null) => setEdit((e) => ({ ...e, crop: box ? clampBox(box, source) : null })), [source.width, source.height]); // eslint-disable-line react-hooks/exhaustive-deps
  const setSide = (side: 'width' | 'height', raw: string) => {
    const v = raw === '' ? null : Math.round(Number(raw));
    if (v === null || !Number.isFinite(v)) { setEdit((e) => ({ ...e, width: null, height: null })); return; }
    setEdit((e) => (lock ? { ...e, ...linked(baseSize(source, e), side, v) } : { ...e, width: e.width ?? out.width, height: e.height ?? out.height, [side]: v }));
  };
  const scaleTo = (pct: number) => {
    if (pct === 100) { setEdit((e) => ({ ...e, width: null, height: null })); return; }
    setEdit((e) => ({ ...e, ...scaled(baseSize(source, e), pct / 100) }));
  };

  const save = async (download: boolean) => {
    if (!request || issue || busy) return;
    setBusy(download ? 'download' : 'save');
    setError(null);
    try {
      await onSave({ body: request, download: download ? { format, quality } : null });
      setBusy(null);
      onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(null);
    }
  };

  const fmt = FORMATS.find((f) => f.id === format) ?? (FORMATS[0] as (typeof FORMATS)[number]);
  const cantSave = !request || !!issue;

  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onClose}
      className="mp-ied-dialog"
      title={<span className="mp-ied__title"><Crop size={18} aria-hidden /> Edit image</span>}
      description="Crop, turn, flip or resize. The original stays as it is: the result is saved as a new image in your library."
      width={1100}
      footer={
        <>
          <Button variant="ghost" icon={<Undo2 size={15} />} disabled={!request || !!busy} onClick={() => { setEdit(EMPTY_EDIT); setAspect('free'); }} className="mp-ied__reset">Start over</Button>
          <Button variant="ghost" onClick={onClose} disabled={!!busy}>Cancel</Button>
          <Button variant="outline" icon={<Download size={15} />} loading={busy === 'download'} disabled={cantSave || (!!busy && busy !== 'download')} onClick={() => void save(true)} data-testid="image-edit-save-download" title="Save the new image, then download it">Save & download {fmt.label}</Button>
          <Button variant="primary" icon={<Save size={15} />} loading={busy === 'save'} disabled={cantSave || (!!busy && busy !== 'save')} onClick={() => void save(false)} data-testid="image-edit-save" title={request ? 'Keep the result as a new image in your library' : 'Make a change first'}>Save as new image</Button>
        </>
      }
    >
      <div className="mp-ied" data-testid="image-editor">
        <div className={`mp-ied__stage${transparent ? ' is-transparent' : ''}`}>
          {!img ? (
            <div className="mp-ied__wait">{loadError ? <Callout tone="danger" title="Could not load the picture">{loadError}</Callout> : <LogoLoader size={44} label="Loading the picture…" />}</div>
          ) : tool === 'crop' ? (
            <CropStage src={img.src} source={source} crop={edit.crop} ratio={ratio} onChange={setCrop} />
          ) : (
            <Preview img={img} source={source} natural={natural ?? source} edit={edit} />
          )}
          <div className="mp-ied__dims mp-num" aria-live="polite">
            <span title="The picture now">{source.width} × {source.height}</span>
            <ArrowRight size={13} aria-hidden />
            <strong className={issue ? 'is-bad' : undefined} title="The new picture">{out.width} × {out.height}</strong>
          </div>
          {tool === 'crop' && <div className="mp-ied__tip">Drag the box to move it, its corners to resize it. Arrow keys nudge it (Shift: 10 px).</div>}
        </div>

        <div className="mp-ied__panel">
          <div className="mp-ied__tools" role="tablist" aria-label="Editing tools">
            {TOOLS.map((t) => (
              <button key={t.id} type="button" role="tab" aria-selected={tool === t.id} className={`mp-ied__tool${tool === t.id ? ' is-on' : ''}`} onClick={() => setTool(t.id)} data-testid={`image-edit-tool-${t.id}`}>
                <span className="mp-ied__tool-icon">{t.icon}</span>
                <span className="mp-ied__tool-label">{t.label}</span>
                <small>{t.hint}</small>
              </button>
            ))}
          </div>

          <div className="mp-ied__body" role="tabpanel">
            {tool === 'crop' && (
              <>
                <h4 className="mp-eyebrow">Shape</h4>
                <div className="mp-ied__aspects" role="radiogroup" aria-label="Crop shape">
                  {ASPECTS.map((p) => (
                    <button key={p.id} type="button" role="radio" aria-checked={aspect === p.id} className={`mp-ied__opt${aspect === p.id ? ' is-on' : ''}`} onClick={() => pickAspect(p)} title={p.ratio === null ? 'Any shape' : p.ratio === 'source' ? "The picture's own shape" : `Width to height ${p.label}`}>
                      <AspectGlyph preset={p} source={source} />
                      <span>{p.label}</span>
                    </button>
                  ))}
                </div>
                <h4 className="mp-eyebrow">Box in pixels</h4>
                <div className="mp-ied__grid4">
                  {(['x', 'y', 'w', 'h'] as const).map((k) => {
                    const box = edit.crop ?? { x: 0, y: 0, w: source.width, h: source.height };
                    const label = { x: 'Left', y: 'Top', w: 'Width', h: 'Height' }[k];
                    return (
                      <Field key={k} label={label}>
                        <BoxNumber value={box[k]} onCommit={(v) => { setAspect('free'); setCrop({ ...box, [k]: v }); }} testId={`image-edit-crop-${k}`} />
                      </Field>
                    );
                  })}
                </div>
                <Button size="sm" variant="ghost" icon={<Maximize2 size={14} />} disabled={!edit.crop} onClick={() => { setAspect('free'); setCrop(null); }}>Whole picture</Button>
              </>
            )}

            {tool === 'turn' && (
              <>
                <h4 className="mp-eyebrow">Rotate</h4>
                <div className="mp-ied__pair">
                  <Button icon={<RotateCcw size={16} />} onClick={() => rotate(-90)} data-testid="image-edit-rotate-left">Left 90°</Button>
                  <Button icon={<RotateCw size={16} />} onClick={() => rotate(90)} data-testid="image-edit-rotate-right">Right 90°</Button>
                </div>
                <h4 className="mp-eyebrow">Flip</h4>
                <div className="mp-ied__pair">
                  <Button active={edit.flipX} aria-pressed={edit.flipX} icon={<ArrowLeftRight size={16} />} onClick={() => setEdit((e) => ({ ...e, flipX: !e.flipX }))}>Left-right</Button>
                  <Button active={edit.flipY} aria-pressed={edit.flipY} icon={<ArrowUpDown size={16} />} onClick={() => setEdit((e) => ({ ...e, flipY: !e.flipY }))}>Top-bottom</Button>
                </div>
                <OrientationGlyph edit={edit} />
                <p className="mp-ied__hint">Turned {edit.rotate}° clockwise{edit.flipX ? ', mirrored' : ''}{edit.flipY ? ', upside down' : ''}.</p>
              </>
            )}

            {tool === 'resize' && (
              <>
                <h4 className="mp-eyebrow">Quick size</h4>
                <div className="mp-ied__chips">
                  {PERCENTS.map((pct) => {
                    const target = scaled(base, pct / 100);
                    const on = pct === 100 ? edit.width === null && edit.height === null : edit.width === target.width && edit.height === target.height;
                    return <button key={pct} type="button" className={`mp-ied__opt mp-ied__chip${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => scaleTo(pct)}>{pct}%</button>;
                  })}
                </div>
                <h4 className="mp-eyebrow">Exact size</h4>
                <div className="mp-ied__size">
                  <Field label="Width" hint="px">
                    <Input type="number" inputMode="numeric" min={MIN_SIDE} max={MAX_SIDE} value={edit.width ?? out.width} onChange={(e) => setSide('width', e.target.value)} data-testid="image-edit-width" />
                  </Field>
                  <button type="button" className={`mp-ied__lock${lock ? ' is-on' : ''}`} aria-pressed={lock} aria-label="Keep the proportions" title={lock ? 'Keep the proportions: on' : 'Keep the proportions: off'} onClick={() => setLock((l) => !l)}>
                    {lock ? <Link2 size={16} /> : <Unlink2 size={16} />}
                  </button>
                  <Field label="Height" hint="px">
                    <Input type="number" inputMode="numeric" min={MIN_SIDE} max={MAX_SIDE} value={edit.height ?? out.height} onChange={(e) => setSide('height', e.target.value)} data-testid="image-edit-height" />
                  </Field>
                </div>
                <p className="mp-ied__hint">Each side from {MIN_SIDE} to {MAX_SIDE} pixels. Making a picture bigger does not add detail.</p>
              </>
            )}

            {tool === 'format' && (
              <>
                <h4 className="mp-eyebrow">Download as</h4>
                <div className="mp-ied__formats" role="radiogroup" aria-label="Download format">
                  {FORMATS.map((f) => (
                    <button key={f.id} type="button" role="radio" aria-checked={format === f.id} className={`mp-ied__opt mp-ied__format${format === f.id ? ' is-on' : ''}`} onClick={() => setFormat(f.id)}>
                      <FileImage size={20} aria-hidden />
                      <strong>{f.label}</strong>
                      <small>{f.hint}</small>
                    </button>
                  ))}
                </div>
                {format !== 'png' && <Slider label="Quality" value={quality} min={40} max={100} onChange={setQuality} format={(v) => `${v}`} />}
                {format === 'jpg' && transparent && <Callout tone="warn">JPEG has no transparency: the see-through parts turn white.</Callout>}
                <p className="mp-ied__hint">The new image is kept in your library as PNG. “Save & download” also gives you a {fmt.label} copy.</p>
              </>
            )}
          </div>

          <Field label="Name of the new image" hint={`${name.length} / 80`}>
            <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder={`${sourceName} (edited)`} />
          </Field>

          <div className="mp-ied__changes" aria-live="polite">
            {changes.length ? changes.map((c) => <span key={c} className="mp-ied__change"><Check size={12} aria-hidden /> {c}</span>) : <span className="mp-ied__none">No changes yet: pick a tool above.</span>}
          </div>
          {issue && <Callout tone="warn">{issue}</Callout>}
          {error && <Callout tone="danger" title="Could not save">{error}</Callout>}
        </div>
      </div>
    </Dialog>
  );
}

/**
 * A crop number typed freely and applied on Enter or when the field loses focus: applying each keystroke would snap
 * "5" to the 16 px minimum before "500" could be typed.
 */
function BoxNumber({ value, onCommit, testId }: { value: number; onCommit: (v: number) => void; testId: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const v = Math.round(Number(draft));
    setDraft(null);
    if (draft.trim() !== '' && Number.isFinite(v) && v !== value) onCommit(Math.max(0, v));
  };
  return (
    <Input
      type="number"
      inputMode="numeric"
      min={0}
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape' && draft !== null) { e.stopPropagation(); setDraft(null); } }}
      data-testid={testId}
    />
  );
}

/** The source picture with a draggable crop box (in source pixels) and the outside dimmed. */
function CropStage({ src, source, crop, ratio, onChange }: { src: string; source: Size; crop: Box | null; ratio: number | null; onChange: (box: Box) => void }) {
  const stage = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<Size>({ width: 0, height: 0 });
  const drag = useRef<{ handle: Handle; x: number; y: number; start: Box } | null>(null);
  const box = crop ?? { x: 0, y: 0, w: source.width, h: source.height };

  useLayoutEffect(() => {
    const el = stage.current;
    if (!el) return;
    const measure = () => {
      // Room for the handles, which stick out of the box by half their size.
      const k = Math.min((el.clientWidth - 24) / source.width, (el.clientHeight - 24) / source.height);
      setFit({ width: Math.max(1, Math.floor(source.width * k)), height: Math.max(1, Math.floor(source.height * k)) });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [source.width, source.height]);

  const down = (handle: Handle) => (e: RPointerEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { handle, x: e.clientX, y: e.clientY, start: box };
  };
  const move = (e: RPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || !fit.width) return;
    const k = source.width / fit.width;
    onChange(dragCrop(d.start, d.handle, (e.clientX - d.x) * k, (e.clientY - d.y) * k, source, ratio));
  };
  const up = () => { drag.current = null; };
  const key = (e: RKeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 10 : 1;
    const d = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, [number, number]>)[e.key];
    if (!d) return;
    e.preventDefault();
    onChange(dragCrop(box, 'move', d[0], d[1], source, ratio));
  };

  const pct = (v: number, of: number) => `${(v / of) * 100}%`;
  const handles = ratio === null ? [...CORNERS, ...EDGES] : CORNERS;
  return (
    <div className="mp-ied__fit" ref={stage}>
      <div className="mp-ied__crop" style={{ width: fit.width, height: fit.height }} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <img src={src} alt="" draggable={false} />
        <div
          className="mp-ied__box"
          role="group"
          tabIndex={0}
          aria-label={`Crop box: ${box.w} by ${box.h} pixels at ${box.x}, ${box.y}. Arrow keys move it.`}
          style={{ left: pct(box.x, source.width), top: pct(box.y, source.height), width: pct(box.w, source.width), height: pct(box.h, source.height) }}
          onPointerDown={down('move')}
          onKeyDown={key}
          data-testid="image-edit-crop-box"
        >
          <span className="mp-ied__thirds" aria-hidden />
          {handles.map((h) => <span key={h} className={`mp-ied__handle mp-ied__handle--${h}`} onPointerDown={down(h)} aria-hidden />)}
          <span className="mp-ied__boxsize mp-num" aria-hidden>{box.w} × {box.h}</span>
        </div>
      </div>
    </div>
  );
}

/** The result drawn on a canvas: crop, rotate, flip and the new proportions, as the server will make it. */
function Preview({ img, source, natural, edit }: { img: HTMLImageElement; source: Size; natural: Size; edit: EditState }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext('2d');
    if (!el || !ctx) return;
    const plan = previewPlan(source, edit, 900);
    el.width = plan.width;
    el.height = plan.height;
    ctx.clearRect(0, 0, plan.width, plan.height);
    ctx.save();
    ctx.translate(plan.width / 2, plan.height / 2);
    ctx.scale(plan.scaleX, plan.scaleY);
    ctx.rotate(plan.radians);
    ctx.imageSmoothingQuality = 'high';
    // The file need not be at the recorded size (a stand-in drawing, a scaled preview): map the box onto it.
    const kx = natural.width / source.width;
    const ky = natural.height / source.height;
    ctx.drawImage(img, plan.crop.x * kx, plan.crop.y * ky, plan.crop.w * kx, plan.crop.h * ky, -plan.dw / 2, -plan.dh / 2, plan.dw, plan.dh);
    ctx.restore();
  }, [img, source.width, source.height, natural.width, natural.height, edit]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="mp-ied__fit">
      <canvas ref={canvas} className="mp-ied__canvas" data-testid="image-edit-preview" aria-label="Preview of the new image" role="img" />
    </div>
  );
}
