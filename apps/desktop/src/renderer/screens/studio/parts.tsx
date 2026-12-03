/** Form pieces of the Studio: picture drop zones (files, or gallery items by drag or picker), seed, variations. */
import { useEffect, useId, useState, useRef, type DragEvent, type ReactNode } from 'react';
import { ChevronDown, Dices, ImagePlus, Images, Upload, X } from 'lucide-react';
import { Button, Dialog, EmptyGallery, EmptyState, Field, IconButton, Input, Segmented, Skeleton, Tooltip } from '@moonpie/ui';
import type { JobView } from '../../../shared/media';
import { MEDIA_DRAG_TYPE } from '../../../shared/media';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { JobThumb } from './JobThumb';

/** A picture for a request: an upload (data URL) or a finished job of the gallery. */
export interface ImgSource {
  key: string;
  name: string;
  dataUrl?: string;
  jobId?: string;
  cutout?: boolean;
  kind?: string;
  /** A video's last frame instead of its first (the next clip starts where this one ended). */
  frame?: 'last';
}

export const titleOf = (job: Pick<JobView, 'name' | 'params' | 'id'> & { kind?: string }): string => {
  const p = job.params ?? {};
  const prompt = typeof p.prompt === 'string' ? p.prompt : typeof p.input === 'string' ? p.input : '';
  if (job.name || prompt) return job.name || prompt;
  const kind = (job as { kind?: string }).kind;
  const noun = kind === '3d' ? '3D model' : kind === 'cutout' ? 'Cutout' : kind === 'sound' ? 'Sound' : kind === 'music' ? 'Song' : kind === 'voice' ? 'Speech' : kind === 'video' ? 'Clip' : 'Picture';
  return `${noun} ${job.id.slice(-6)}`;
};

export const sourceOfJob = (job: JobView): ImgSource => ({ key: job.id, name: titleOf(job), jobId: job.id, cutout: job.kind === 'cutout' || job.metadata?.has_alpha === true, kind: job.kind });

/** What a request carries for a picture: the upload, or a reference main replaces with the job's result. */
export const payloadOf = (s: ImgSource): string => s.dataUrl ?? `moonpie-job:${s.jobId}${s.frame === 'last' ? '#last' : ''}`;

/** The last frame of a finished video, as a picture for the next clip. */
export const lastFrameOfJob = (job: JobView): ImgSource => ({ key: `${job.id}#last`, name: `${titleOf(job)} (last frame)`, jobId: job.id, kind: job.kind, frame: 'last' });

export const randomSeed = (): number => Math.floor(Math.random() * 2_147_483_647);

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}

export function SourceThumb({ source }: { source: ImgSource }) {
  if (source.dataUrl) return <img src={source.dataUrl} alt={source.name} />;
  if (source.jobId) return <JobThumb jobId={source.jobId} kind={source.kind ?? 'image'} hasThumb alt={source.name} />;
  return null;
}

export interface ImageDropProps {
  value: ImgSource[];
  onChange: (v: ImgSource[]) => void;
  max?: number;
  prompt?: string;
  gallery?: boolean;
  invalid?: boolean;
  compact?: boolean;
  maxMb?: number;
  testId?: string;
}

/** Drop zone with thumbnails: files by click, drop or paste, and finished pictures of the gallery (drag or pick). */
export function ImageDrop({ value, onChange, max = 1, prompt = 'Drop a picture, paste, or browse', gallery = true, invalid, compact, maxMb = 16, testId }: ImageDropProps) {
  const toast = useApp((s) => s.toast);
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [picking, setPicking] = useState(false);
  const room = max - value.length;

  const put = (list: ImgSource[]) => onChange(max === 1 ? list.slice(-1) : [...value.filter((v) => !list.some((n) => n.key === v.key)), ...list].slice(0, max));

  const add = async (files: File[]) => {
    const ok: ImgSource[] = [];
    for (const f of files.slice(0, Math.max(1, room))) {
      if (!f.type.startsWith('image/')) {
        toast('warn', 'That is not a picture', f.name);
        continue;
      }
      if (f.size > maxMb * 1024 * 1024) {
        toast('warn', 'Picture is too large', `${f.name} is over ${maxMb} MB.`);
        continue;
      }
      ok.push({ key: `${f.name}-${f.size}-${f.lastModified}-${ok.length}`, name: f.name, dataUrl: await fileToDataUrl(f) });
    }
    if (ok.length) put(ok);
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const job = e.dataTransfer.getData(MEDIA_DRAG_TYPE);
    if (job) {
      const [id, kind] = job.split('|');
      if (id && (kind === 'image' || kind === 'cutout')) put([{ key: id, name: id, jobId: id, kind, cutout: kind === 'cutout' }]);
      else toast('info', 'Pictures only', 'Drop a picture or cutout from the gallery here.');
      return;
    }
    void add([...e.dataTransfer.files]);
  };

  return (
    <div
      className={`sd-drop${over ? ' is-over' : ''}${invalid ? ' is-invalid' : ''}${compact ? ' sd-drop--compact' : ''}`}
      data-testid={testId}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onPaste={(e) => {
        const files = [...e.clipboardData.files];
        if (files.length) {
          e.preventDefault();
          void add(files);
        }
      }}
    >
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp" multiple={max > 1} hidden onChange={(e) => (void add([...(e.target.files ?? [])]), (e.target.value = ''))} data-testid={testId ? `${testId}-file` : undefined} />
      {value.length > 0 && (
        <ul className="sd-drop__items">
          {value.map((s) => (
            <li key={s.key} className="sd-drop__item">
              <SourceThumb source={s} />
              {s.jobId && <span className="sd-drop__tag">Gallery</span>}
              <button type="button" className="sd-drop__remove" aria-label={`Remove ${s.name}`} onClick={() => onChange(value.filter((v) => v.key !== s.key))}>
                <X size={12} />
              </button>
            </li>
          ))}
          {room > 0 && max > 1 && (
            <li>
              <button type="button" className="sd-drop__more" onClick={() => input.current?.click()} aria-label="Add another picture">
                <ImagePlus size={18} />
              </button>
            </li>
          )}
        </ul>
      )}
      {value.length === 0 && (
        <button type="button" className="sd-drop__zone" onClick={() => input.current?.click()}>
          <Upload size={18} />
          <span className="sd-drop__text">{prompt}</span>
          <span className="sd-drop__sub">{max > 1 ? `Up to ${max} · PNG, JPEG or WebP · ${maxMb} MB each` : `PNG, JPEG or WebP · up to ${maxMb} MB`} · or drag one from the gallery</span>
        </button>
      )}
      {gallery && room > 0 && (
        <div className="sd-drop__foot">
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
            put([sourceOfJob(job)]);
          }}
        />
      )}
    </div>
  );
}

/** Finished pictures and cutouts of the key, newest first. */
export function GalleryPicker({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (job: JobView) => void }) {
  const [jobs, setJobs] = useState<JobView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let live = true;
    call('studio.jobs', { kind: 'image,cutout', state: 'succeeded', limit: 60 }).then(
      (r) => live && setJobs(r.jobs),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [open]);
  return (
    <Dialog open={open} onClose={onClose} title="Pick from the gallery" description="Finished pictures and cutouts, newest first. Cutouts make the cleanest 3D models." width={720}>
      {!jobs && !error ? (
        <div className="sd-pick">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} height={120} radius={12} />
          ))}
        </div>
      ) : error ? (
        <EmptyState compact illustration={<EmptyGallery />} artWidth={160} title="The gallery could not be read" description={error} />
      ) : jobs!.length === 0 ? (
        <EmptyState compact illustration={<EmptyGallery />} artWidth={160} title="No pictures yet" description="Make one in the Images tab first, or upload a file instead." />
      ) : (
        <div className="sd-pick">
          {jobs!.map((job) => (
            <button key={job.id} type="button" className={`sd-pick__item${job.kind === 'cutout' ? ' is-cutout' : ''}`} onClick={() => onPick(job)}>
              <JobThumb jobId={job.id} kind={job.kind} hasThumb={job.has_thumb} alt="" />
              <span className="sd-pick__name truncate">{titleOf(job)}</span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}

export function SeedField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <Field label="Seed" htmlFor={id} hint={value ? 'Same seed and settings give the same result.' : 'Empty picks a new seed every time.'}>
      <div className="sd-seed">
        <Input id={id} inputMode="numeric" placeholder="Random" value={value} onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, '').slice(0, 10))} className="mp-num" data-testid="studio-seed" />
        <Tooltip content="Roll a seed">
          <IconButton type="button" label="Randomise seed" onClick={() => onChange(String(randomSeed()))}>
            <Dices size={16} />
          </IconButton>
        </Tooltip>
        {value && (
          <IconButton type="button" label="Clear seed" variant="ghost" onClick={() => onChange('')}>
            <X size={15} />
          </IconButton>
        )}
      </div>
    </Field>
  );
}

export function Disclosure({ label = 'Advanced', summary, children }: { label?: string; summary?: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`sd-adv${open ? ' is-open' : ''}`}>
      <button type="button" className="sd-adv__btn" aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid="studio-advanced">
        <ChevronDown size={15} className="sd-adv__chev" />
        <span>{label}</span>
        {summary && !open && <span className="sd-adv__sum truncate">{summary}</span>}
      </button>
      {open && <div className="sd-adv__in">{children}</div>}
    </div>
  );
}

const COUNTS = [1, 2, 3, 4].map((n) => ({ value: String(n), label: String(n) }));
export function VariationsField({ value, onChange, noun }: { value: number; onChange: (n: number) => void; noun: string }) {
  return (
    <Field label="Variations" hint={value > 1 ? `${value} ${noun}s, each with its own seed.` : `One ${noun}.`}>
      <Segmented aria-label="Variations" value={String(value)} onChange={(v) => onChange(Number(v))} options={COUNTS} />
    </Field>
  );
}

/** Number box that clamps on blur. */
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

/** Tiles for a shape choice (image size, video aspect). */
export function ShapeTiles<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: readonly { id: T; label: string; w: number; h: number; sub?: string }[]; label: string }) {
  return (
    <div className="sd-shapes" role="radiogroup" aria-label={label}>
      {options.map((o) => {
        const on = o.id === value;
        const r = o.w && o.h ? o.w / o.h : 0;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={on} className={`sd-shape${on ? ' is-on' : ''}`} onClick={() => onChange(o.id)}>
            <span className="sd-shape__box" aria-hidden>
              {r ? <i style={{ width: r >= 1 ? 24 : 24 * r, height: r >= 1 ? 24 / r : 24 }} /> : <i className="sd-shape__custom" />}
            </span>
            <span className="sd-shape__label">{o.label}</span>
            {o.sub && <span className="sd-shape__sub mp-num">{o.sub}</span>}
          </button>
        );
      })}
    </div>
  );
}
