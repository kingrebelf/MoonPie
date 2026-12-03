import { useEffect, useId, useState, useRef, type DragEvent, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { ChevronDown, Dices, ImagePlus, Images, Layers, SlidersHorizontal, Upload, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Button, Dialog, EmptyScene, EmptyState, Field, IconButton, IconTile, Input, Segmented, Skeleton, Tooltip, useToast } from '@moonpie/ui';
import { api, useQuery } from '../../api';
import { AuthImg } from './blobs';
import { JobThumb } from './media';
import { fileToDataUrl, randomSeed, titleOf } from './util';
import type { Job } from './util';

/** A picture for a request: an upload (data URL) or a finished job in the gallery. */
export interface ImgSource {
  key: string;
  name: string;
  /** An upload: the file as a data URL (what the request carries). */
  dataUrl?: string;
  /** A library image: its job id and the API URLs of its thumbnail and full picture. */
  jobId?: string;
  thumbUrl?: string;
  fullUrl?: string;
  /** A library image that is already a cut-out (transparent background). */
  cutout?: boolean;
}

export const sourceOfJob = (job: Job): ImgSource => ({
  key: job.id, name: titleOf(job), jobId: job.id, cutout: job.kind === 'cutout' || job.metadata['has_alpha'] === true, thumbUrl: job.thumb_url ?? job.result_url ?? api.jobs.urls.result(job.id), fullUrl: job.result_url ?? api.jobs.urls.result(job.id),
});

/** The picture of a source as a data URL: the upload itself, or the library image fetched through the API. */
export async function dataOf(s: ImgSource): Promise<string> {
  if (s.dataUrl) return s.dataUrl;
  if (!s.fullUrl) throw new Error('That picture is no longer available.');
  return fileToDataUrl(await api.jobs.blob(s.fullUrl));
}

/** A form section label with a small icon tile in the tab's colour (the text stays the accessible name). */
export function Lbl({ icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span className="st-flabel">
      <IconTile icon={icon} size="xs" tone="var(--st-kind, var(--mp-violet))" />
      {children}
    </span>
  );
}

export function SourceThumb({ source }: { source: ImgSource }) {
  if (source.dataUrl) return <img src={source.dataUrl} alt={source.name} />;
  return <AuthImg src={source.thumbUrl} alt={source.name} fallback={<span className="st-thumb-wait" aria-hidden />} />;
}


export interface ImageDropProps {
  value: ImgSource[];
  onChange: (v: ImgSource[]) => void;
  max?: number;
  /** Shown inside the empty zone. */
  prompt?: string;
  /** Offer finished image jobs as a source. */
  gallery?: boolean;
  accept?: string;
  invalid?: boolean;
  compact?: boolean;
  /** Largest upload the route takes, in MiB (16 for images and 3D, 12 for video). */
  maxMb?: number;
}

/** Drop zone with thumbnails. Accepts files by click, drag and paste; optionally picks from the image gallery. */
export function ImageDrop({ value, onChange, max = 1, prompt = 'Drop a picture, paste, or browse', gallery, accept = 'image/*', invalid, compact, maxMb = 16 }: ImageDropProps) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [picking, setPicking] = useState(false);
  const room = max - value.length;

  const add = async (files: File[]) => {
    const ok: ImgSource[] = [];
    for (const f of files.slice(0, Math.max(0, room))) {
      if (!f.type.startsWith('image/')) {
        toast.toast({ title: 'That is not a picture', description: f.name, tone: 'warn' });
        continue;
      }
      if (f.size > maxMb * 1024 * 1024) {
        toast.toast({ title: 'Picture is too large', description: `${f.name} is over ${maxMb} MB.`, tone: 'warn' });
        continue;
      }
      try {
        const dataUrl = await fileToDataUrl(f);
        ok.push({ key: `${f.name}-${f.size}-${f.lastModified}-${ok.length}`, name: f.name, dataUrl });
      } catch {
        toast.toast({ title: 'Could not read that file', description: f.name, tone: 'danger' });
      }
    }
    if (files.length > room && room >= 0) toast.toast({ title: max === 1 ? 'One picture only' : `Up to ${max} pictures`, tone: 'info' });
    if (ok.length) onChange(max === 1 ? ok.slice(0, 1) : [...value, ...ok]);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    void add([...e.dataTransfer.files]);
  };

  return (
    <div
      className={`st-drop${over ? ' is-over' : ''}${invalid ? ' is-invalid' : ''}${compact ? ' st-drop--compact' : ''}${value.length ? ' has-items' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onPaste={(e) => {
        const files = [...e.clipboardData.files];
        if (files.length) { e.preventDefault(); void add(files); }
      }}
    >
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple={max > 1}
        className="mp-sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => { void add([...(e.target.files ?? [])]); e.target.value = ''; }}
      />
      {value.length > 0 && (
        <ul className="st-drop__items">
          <AnimatePresence initial={false}>
            {value.map((s) => (
              <motion.li key={s.key} className="st-drop__item" layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={{ type: 'spring', stiffness: 420, damping: 30 }}>
                <SourceThumb source={s} />
                {s.jobId && <span className="st-drop__tag">Gallery</span>}
                <button type="button" className="st-drop__remove" aria-label={`Remove ${s.name}`} onClick={() => onChange(value.filter((v) => v.key !== s.key))}>
                  <X size={12} aria-hidden />
                </button>
              </motion.li>
            ))}
          </AnimatePresence>
          {room > 0 && max > 1 && (
            <li>
              <button type="button" className="st-drop__more" onClick={() => input.current?.click()} aria-label="Add another picture">
                <ImagePlus size={18} aria-hidden />
              </button>
            </li>
          )}
        </ul>
      )}
      {value.length === 0 && (
        <button type="button" className="st-drop__zone" onClick={() => input.current?.click()}>
          <span className="st-drop__icon" aria-hidden><Upload size={18} /></span>
          <span className="st-drop__text">{prompt}</span>
          <span className="st-drop__sub">{max > 1 ? `Up to ${max} · PNG, JPEG or WebP · ${maxMb} MB each` : `PNG, JPEG or WebP · up to ${maxMb} MB`}</span>
        </button>
      )}
      {gallery && room > 0 && (
        <div className="st-drop__foot">
          <Button type="button" size="sm" variant="ghost" icon={<Images size={14} />} onClick={() => setPicking(true)}>
            Use an image from the gallery
          </Button>
        </div>
      )}
      {gallery && (
        <GalleryPicker
          open={picking}
          onClose={() => setPicking(false)}
          onPick={(job) => {
            setPicking(false);
            const src = sourceOfJob(job);
            onChange(max === 1 ? [src] : [...value.filter((v) => v.key !== src.key), src].slice(0, max));
          }}
        />
      )}
    </div>
  );
}

/** Finished pictures of the image library (generated and cutouts, newest first) to use as a source. */
export function GalleryPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (job: Job) => void }) {
  // Always the library: a source picture is only read, so an incognito job may start from a saved one.
  const q = useQuery('studio-picker-images', (signal) => api.jobs.images({ limit: 60 }, { signal, incognito: null }), { enabled: open });
  const ready = q.data?.images.filter((job) => job.state === 'succeeded') ?? [];
  return (
    <Dialog open={open} onClose={onClose} title="Pick from the gallery" description="Finished pictures and cutouts, newest first. Cutouts make the cleanest 3D models." width={720}>
      {q.loading ? (
        <div className="st-pick">
          {Array.from({ length: 8 }, (_, i) => <Skeleton key={i} height={120} radius={12} />)}
        </div>
      ) : q.error && !q.data ? (
        <EmptyState compact illustration={<EmptyScene name="offline" />} artWidth={180} title="The image library is not available here" description={q.error.message} />
      ) : ready.length === 0 ? (
        <EmptyState compact illustration={<EmptyScene name="image" />} artWidth={180} title="No pictures yet" description="Make one in the image studio first, or upload a file instead." />
      ) : (
        <div className="st-pick">
          {ready.map((job) => (
            <button key={job.id} type="button" className={`st-pick__item${job.kind === 'cutout' ? ' is-cutout' : ''}`} onClick={() => onPick(job)}>
              <JobThumb job={job} alt="" lazy={false} />
              <span className="st-pick__name mp-truncate">{titleOf(job)}</span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}

/** Seed input: empty means a new random seed per job. */
export function SeedField({ value, onChange, emptyHint = 'Empty picks a new seed every time.' }: { value: string; onChange: (v: string) => void; emptyHint?: string }) {
  const id = useId();
  const [spin, setSpin] = useState(0);
  return (
    <Field label="Seed" htmlFor={id} hint={value ? 'Same seed and settings give the same result.' : emptyHint}>
      <div className="st-seed">
        <Input id={id} inputMode="numeric" placeholder="Random" value={value} onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, '').slice(0, 10))} className="mp-num" />
        <Tooltip content="Roll a seed">
          <IconButton type="button" label="Randomise seed" onClick={() => { setSpin((s) => s + 1); onChange(String(randomSeed())); }}>
            <motion.span key={spin} className="st-seed__die" initial={spin ? { rotate: -200, scale: 0.7 } : false} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 300, damping: 14 }}>
              <Dices size={16} aria-hidden />
            </motion.span>
          </IconButton>
        </Tooltip>
        {value && (
          <IconButton type="button" label="Clear seed" variant="ghost" onClick={() => onChange('')}>
            <X size={15} aria-hidden />
          </IconButton>
        )}
      </div>
    </Field>
  );
}

export function Disclosure({ label = 'Advanced', summary, children, defaultOpen = false }: { label?: string; summary?: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const reduce = useReducedMotionConfig();
  const id = useId();
  return (
    <div className={`st-adv${open ? ' is-open' : ''}`}>
      <button type="button" className="st-adv__btn" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <IconTile icon={SlidersHorizontal} size="xs" variant={open ? 'solid' : 'soft'} tone="var(--st-kind, var(--mp-violet))" />
        <span>{label}</span>
        {summary && !open && <span className="st-adv__sum mp-truncate">{summary}</span>}
        <ChevronDown size={15} aria-hidden className="st-adv__chev" />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={id} className="st-adv__panel" initial={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }} animate={reduce ? { opacity: 1 } : { height: 'auto', opacity: 1 }} exit={reduce ? { opacity: 0 } : { height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="st-adv__in">{children}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const COUNTS = [1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }));
export function VariationsField({ value, onChange, noun }: { value: number; onChange: (n: number) => void; noun: string }) {
  return (
    <Field label={<Lbl icon={Layers}>Variations</Lbl>} hint={value > 1 ? `${value} ${noun}s, each with its own seed.` : `One ${noun}.`}>
      <Segmented aria-label="Variations" value={String(value)} onChange={(v) => onChange(Number(v))} options={COUNTS} />
    </Field>
  );
}

/** Number box with clamping on blur. */
export function NumberField({ label, value, onChange, min, max, step = 1, hint, suffix }: { label: string; value: number; onChange: (n: number) => void; min: number; max: number; step?: number; hint?: ReactNode; suffix?: ReactNode }) {
  const id = useId();
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const bad = text.trim() === '' || !Number.isFinite(Number(text)) || Number(text) < min || Number(text) > max;
  return (
    <Field label={label} htmlFor={id} hint={hint} error={bad ? `Between ${min} and ${max}.` : undefined}>
      <Input
        id={id}
        inputMode="decimal"
        className="mp-num"
        value={text}
        invalid={bad}
        suffix={suffix}
        onChange={(e) => {
          setText(e.target.value);
          const n = Number(e.target.value);
          if (e.target.value.trim() !== '' && Number.isFinite(n) && n >= min && n <= max) onChange(n);
        }}
        onBlur={() => {
          const n = Number(text);
          const c = Number.isFinite(n) && text.trim() !== '' ? Math.min(max, Math.max(min, Math.round(n / step) * step)) : value;
          onChange(c);
          setText(String(c));
        }}
      />
    </Field>
  );
}
