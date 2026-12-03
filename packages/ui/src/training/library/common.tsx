/** Pieces the Dataset Library screens share: resolved image sources, logos, polling, the header, versions, exports, delete. */
import { useEffect, useMemo, useRef, useState, type DependencyList, type ReactNode, type SyntheticEvent } from 'react';
import clsx from 'clsx';
import { ArrowLeft, Download, FileDown, History, Image as ImageIcon, RotateCcw, Save, Text, Trash2 } from 'lucide-react';
import {
  DATASET_EXPORT_LABEL, DIFFUSION_TARGETS, type Dataset, type DatasetExportFile, type DatasetExportFormat, type DatasetExportRequest, type DatasetVersion,
} from '@moonpie/shared';
import { Badge, Button, Callout, ChipInput, Field, IconButton, Input, Meter, Select, Spinner, Switch, Textarea } from '../../components/core';
import { ModelLogo, type ModelLogoLoader } from '../../components/model-logo';
import { ConfirmDialog, Dialog } from '../../components/overlays';
import { formatBytes, formatRelativeTime } from '../../lib/format';
import { IconTile } from '../../visual/IconTile';
import { SectionHeader } from '../../visual/SectionHeader';
import type { LibraryHost } from '../library-host';
import { SOURCE_LABEL, type TrainingHost } from '../model';
import { NumberInput, SOURCE_ICON } from '../parts';
import { cleanTags, errText, libOf } from './lib';

/** What every library screen gets. `host` is null in tests / offline: nothing is called. */
export interface LibCtx {
  host: TrainingHost | null;
  lib: LibraryHost | null;
  onError(message: string): void;
  /** A dataset was made, changed or removed: upsert it and reload the list. */
  onChanged(ds?: Dataset): void;
}

/** An image source that may come as a promise (desktop: a blob URL from the main process). */
export function useSrc(get: () => string | Promise<string | null> | null, deps: DependencyList): string | null {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const value = useMemo(get, deps);
  const [resolved, setResolved] = useState<string | null>(typeof value === 'string' ? value : null);
  useEffect(() => {
    if (value == null || typeof value === 'string') {
      setResolved(value);
      return;
    }
    let live = true;
    value.then((v) => live && setResolved(v), () => live && setResolved(null));
    return () => {
      live = false;
    };
  }, [value]);
  return typeof value === 'string' ? value : resolved;
}

/** An <img> whose src may be a promise. */
export function Img({ get, deps, alt = '', className, onLoad }: { get: () => string | Promise<string | null> | null; deps: DependencyList; alt?: string; className?: string; onLoad?: (e: SyntheticEvent<HTMLImageElement>) => void }) {
  const src = useSrc(get, deps);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  if (!src || broken) return <span className={clsx('tr-lib-img--empty', className)} aria-hidden><ImageIcon size={18} /></span>;
  return <img src={src} alt={alt} className={className} loading="lazy" draggable={false} onError={() => setBroken(true)} onLoad={onLoad} />;
}

const loaders = new WeakMap<LibraryHost, ModelLogoLoader>();
/** One stable logo loader per host (ModelLogo caches per loader). */
export function logoLoader(lib: LibraryHost): ModelLogoLoader {
  let l = loaders.get(lib);
  if (!l) {
    l = async (name: string) => (await lib.hub.avatarSrc(name)) ?? null;
    loaders.set(lib, l);
  }
  return l;
}

export function MakerLogo({ lib, author, size = 36 }: { lib: LibraryHost | null; author: string; size?: number }) {
  return <ModelLogo family={author.toLowerCase()} name={author} maker={author} size={size} {...(lib ? { load: logoLoader(lib) } : {})} />;
}

/** Calls `fn` now and every `ms` while `on`; stops when unmounted. */
export function usePoll(on: boolean, ms: number, fn: () => Promise<unknown> | void, deps: DependencyList): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!on) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        await ref.current();
      } catch {
        /* the next tick tries again */
      }
      if (live) timer = setTimeout(() => void tick(), ms);
    };
    void tick();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, ms, ...deps]);
}

/** Runs an action with a busy flag; errors go to onError. */
export function useBusy(onError: (m: string) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const run = async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(key);
    try {
      return await fn();
    } catch (e) {
      onError(errText(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}

/** A progress bar with its words. */
export function ProgressLine({ value, label, detail, testId }: { value: number | null; label: string; detail?: ReactNode; testId?: string }) {
  return (
    <div className="tr-lib-progress" data-testid={testId}>
      <Meter value={value ?? undefined} label={label} />
      <span className="tr-muted">
        {label}
        {value != null && ` · ${Math.round(value * 100)}%`}
        {detail ? <> · {detail}</> : null}
      </span>
    </div>
  );
}

/** The background task of a dataset (captioning, checks, render, ingest). */
export function TaskLine({ ds }: { ds: Dataset }) {
  const task = libOf(ds).task;
  if (!task) return null;
  const label = { caption: 'Captioning', check: 'Checking images', export: 'Rendering an export', ingest: 'Adding files' }[task.kind];
  return <ProgressLine value={task.total ? task.done / task.total : null} label={`${label}: ${task.done.toLocaleString('en-US')} of ${task.total.toLocaleString('en-US')}`} detail={task.detail} testId="ds-task" />;
}

/* ------------------------------------------------------------------ delete (type the name) */

export function DeleteDatasetDialog({ ds, open, onClose, onDeleted, ctx }: { ds: Dataset; open: boolean; onClose: () => void; onDeleted: () => void; ctx: LibCtx }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) setTyped(''); }, [open]);
  const ok = typed.trim() === ds.name.trim();
  const go = async () => {
    if (!ctx.host || !ok) return;
    setBusy(true);
    try {
      await ctx.host.datasets.remove(ds.id);
      onClose();
      onDeleted();
      ctx.onChanged();
    } catch (e) {
      ctx.onError(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const lib = libOf(ds);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={`Delete "${ds.name}"?`}
      description="This is permanent: the rows, images, versions and exports are removed from the server. Runs that used it keep their results."
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="danger" icon={<Trash2 size={15} />} disabled={!ok || !ctx.host} loading={busy} onClick={() => void go()} data-testid="ds-delete-go">
            Delete for good
          </Button>
        </>
      }
    >
      <div className="tr-lib-stack" data-testid="ds-delete-confirm">
        <p className="tr-muted">
          {lib.modality === 'image' ? `${lib.images.toLocaleString('en-US')} images` : `${ds.rows.toLocaleString('en-US')} rows`} · {formatBytes(lib.disk_bytes || ds.bytes)} on disk
          {lib.version > 1 ? ` · ${lib.version} versions` : ''}
        </p>
        <Field label={<>Type <b>{ds.name}</b> to confirm</>}>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus spellCheck={false} onKeyDown={(e) => { if (e.key === 'Enter' && ok) void go(); }} />
        </Field>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ header: name, tags, description */

export function DatasetHeader({ ds, ctx, onBack, actions, tagSuggestions }: { ds: Dataset; ctx: LibCtx; onBack: () => void; actions?: ReactNode; tagSuggestions?: string[] }) {
  const lib = libOf(ds);
  const [name, setName] = useState(ds.name);
  const [tags, setTags] = useState(lib.tags);
  const [description, setDescription] = useState(lib.description);
  const [confirm, setConfirm] = useState(false);
  const { busy, run } = useBusy(ctx.onError);
  useEffect(() => { setName(ds.name); setTags(libOf(ds).tags); setDescription(libOf(ds).description); }, [ds.id, ds.name, ds.library?.tags, ds.library?.description]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = name.trim() !== ds.name || JSON.stringify(cleanTags(tags)) !== JSON.stringify(lib.tags) || description !== lib.description;
  const save = () => void run('save', async () => {
    if (!ctx.lib) return;
    ctx.onChanged(await ctx.lib.patch(ds.id, { name: name.trim() || ds.name, tags: cleanTags(tags), description }));
  });
  const Icon = lib.modality === 'image' ? ImageIcon : SOURCE_ICON[ds.source] ?? Text;
  return (
    <div className="tr-lib-head" data-testid="ds-detail-head">
      <div className="tr-dsdetail__head">
        <IconButton label="Back to the library" size="sm" className="tr-back" onClick={onBack}>
          <ArrowLeft size={16} />
        </IconButton>
        <IconTile icon={Icon} tone={lib.modality === 'image' ? 'orchid' : 'ice'} size="lg" />
        <div className="tr-grow">
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Dataset name" className="tr-dsdetail__name" maxLength={120} />
          <div className="tr-dsdetail__sub">
            {SOURCE_LABEL[ds.source] ?? ds.source}
            {lib.hub ? ` · ${lib.hub.repo}${lib.hub.config ? ` · ${lib.hub.config}` : ''} · ${lib.hub.split}` : ds.origin ? ` · ${ds.origin}` : ''} · v{lib.version} · {formatRelativeTime(ds.created_at * 1000)}
            {lib.hub?.license ? ` · ${lib.hub.license}` : ''}
          </div>
        </div>
        {actions}
        <IconButton label="Delete this dataset" variant="ghost" onClick={() => setConfirm(true)} disabled={!ctx.host} data-testid="ds-delete">
          <Trash2 size={16} />
        </IconButton>
      </div>
      <div className="tr-lib-headform">
        <Field label="Tags" optional>
          <ChipInput value={tags} onChange={setTags} placeholder="Add a tag and press Enter" aria-label="Tags" {...(tagSuggestions ? { suggestions: tagSuggestions } : {})} />
        </Field>
        <Field label="Description" optional>
          <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} placeholder="What it holds, where it came from, what it is for." />
        </Field>
        <div className="tr-row">
          <Button size="sm" variant="primary" icon={<Save size={14} />} disabled={!dirty || !ctx.lib} loading={busy === 'save'} onClick={save}>Save details</Button>
          {dirty && <span className="tr-muted">Unsaved changes</span>}
        </div>
      </div>
      <DeleteDatasetDialog ds={ds} open={confirm} onClose={() => setConfirm(false)} onDeleted={onBack} ctx={ctx} />
    </div>
  );
}

/* ------------------------------------------------------------------ versions */

export function VersionsPanel({ ds, ctx, initial }: { ds: Dataset; ctx: LibCtx; initial?: DatasetVersion[] }) {
  const [list, setList] = useState<DatasetVersion[] | null>(initial ?? null);
  const [note, setNote] = useState('');
  const [restore, setRestore] = useState<DatasetVersion | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const lib = libOf(ds);
  const load = async () => { if (ctx.lib) setList(await ctx.lib.versions(ds.id)); };
  useEffect(() => { void load().catch((e: unknown) => ctx.onError(errText(e))); }, [ds.id, lib.version]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <section className="tr-card" data-testid="ds-versions">
      <SectionHeader icon={History} tone="violet" size="sm" as="h4" title="Versions" subtitle={`Now at version ${lib.version}. A snapshot keeps this state so you can go back to it.`} />
      <div className="tr-row">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional), e.g. before cleaning" aria-label="Snapshot note" maxLength={200} className="tr-grow" />
        <Button size="sm" variant="primary" icon={<History size={14} />} disabled={!ctx.lib} loading={busy === 'snap'} onClick={() => void run('snap', async () => {
          await ctx.lib!.snapshot(ds.id, note.trim() || undefined);
          setNote('');
          await load();
          ctx.onChanged(await ctx.host!.datasets.get(ds.id));
        })}>
          Take a snapshot
        </Button>
      </div>
      {list == null ? (
        <Spinner size={16} />
      ) : list.length === 0 ? (
        <p className="tr-muted">No snapshots yet.</p>
      ) : (
        <ul className="tr-lib-list">
          {[...list].sort((a, b) => b.version - a.version).map((v) => (
            <li key={v.version} className="tr-lib-listrow" data-testid={`ds-version-${v.version}`}>
              <Badge size="sm" tone={v.version === lib.version ? 'accent' : 'neutral'}>v{v.version}</Badge>
              <span className="tr-grow">
                <span className="mp-truncate">{v.note || (v.auto ? 'Automatic, before a change' : 'Snapshot')}</span>
                <span className="tr-muted"> · {v.images ? `${v.images.toLocaleString('en-US')} images` : `${v.rows.toLocaleString('en-US')} rows`} · {formatBytes(v.bytes)} · {formatRelativeTime(v.created_at * 1000)}</span>
              </span>
              {v.auto && <Badge size="sm" outline>auto</Badge>}
              <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} disabled={!ctx.lib} onClick={() => setRestore(v)}>Restore</Button>
              <IconButton label={`Delete version ${v.version}`} size="sm" disabled={!ctx.lib || busy != null} onClick={() => void run(`drop${v.version}`, async () => { await ctx.lib!.dropVersion(ds.id, v.version); await load(); })}>
                <Trash2 size={14} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={restore != null}
        onClose={() => setRestore(null)}
        title={`Restore version ${restore?.version ?? ''}?`}
        description="The current state is snapshotted first, so this can be undone."
        confirmLabel="Restore"
        onConfirm={async () => {
          if (!ctx.lib || !restore) return;
          try {
            ctx.onChanged(await ctx.lib.restore(ds.id, restore.version));
            await load();
          } catch (e) {
            ctx.onError(errText(e));
          }
        }}
      />
    </section>
  );
}

/* ------------------------------------------------------------------ exports */

export function ExportsPanel({ ds, ctx, formats, image, initial, trigger }: { ds: Dataset; ctx: LibCtx; formats: readonly DatasetExportFormat[]; image?: boolean; initial?: DatasetExportFile[]; trigger?: string }) {
  const [list, setList] = useState<DatasetExportFile[] | null>(initial ?? null);
  const [req, setReq] = useState<Omit<DatasetExportRequest, 'format'> & { format: DatasetExportFormat }>({
    format: formats[0]!, target: 'flux', resolution: 1024, trigger: true, skip_flagged: true, instruction: 'Describe this image.',
  });
  const { busy, run } = useBusy(ctx.onError);
  const load = async () => { if (ctx.lib) setList(await ctx.lib.exports(ds.id)); };
  useEffect(() => { void load().catch((e: unknown) => ctx.onError(errText(e))); }, [ds.id]); // eslint-disable-line react-hooks/exhaustive-deps
  usePoll(Boolean(ctx.lib && list?.some((f) => f.state === 'rendering')), 2000, load, [ds.id]);
  const set = (p: Partial<typeof req>) => setReq((r) => ({ ...r, ...p }));
  const start = () => void run('start', async () => {
    if (!ctx.lib) return;
    const body: Partial<DatasetExportRequest> & { format: DatasetExportFormat } = { format: req.format };
    if (image) Object.assign(body, { target: req.target, resolution: req.resolution, trigger: req.trigger, skip_flagged: req.skip_flagged, ...(req.format === 'vlm' ? { instruction: req.instruction } : {}) });
    const f = await ctx.lib.exportStart(ds.id, body);
    setList((l) => [f, ...(l ?? []).filter((x) => x.file !== f.file)]);
  });
  return (
    <section className="tr-card" data-testid="ds-exports">
      <SectionHeader icon={FileDown} tone="mint" size="sm" as="h4" title="Export" subtitle="Write the dataset as a file for other tools. Files stay here until you delete them." />
      <div className="tr-formgrid">
        <Field label="Format">
          <Select<DatasetExportFormat> value={req.format} onChange={(f) => set({ format: f })} options={formats.map((f) => ({ value: f, label: DATASET_EXPORT_LABEL[f] }))} />
        </Field>
        {image && (req.format === 'diffusion' || req.format === 'images_zip') && (
          <>
            <Field label="Trainer">
              <Select value={req.target} onChange={(v) => set({ target: v as DatasetExportRequest['target'] })} options={DIFFUSION_TARGETS.map((t) => ({ value: t, label: t === 'flux' ? 'FLUX' : t === 'sdxl' ? 'SDXL' : 'SD 1.5' }))} />
            </Field>
            <Field label="Resolution">
              <NumberInput label="Resolution" value={req.resolution} min={256} max={2048} step={64} onChange={(v) => set({ resolution: Math.round(v / 64) * 64 })} suffix="px" />
            </Field>
          </>
        )}
        {image && req.format === 'vlm' && (
          <Field label="User turn for caption rows">
            <Input value={req.instruction} onChange={(e) => set({ instruction: e.target.value })} maxLength={2000} />
          </Field>
        )}
      </div>
      {image && (
        <div className="tr-row">
          <Switch checked={req.trigger} onChange={(v) => set({ trigger: v })} label={`Put the trigger word first${trigger ? ` (${trigger})` : ''}`} />
          <Switch checked={req.skip_flagged} onChange={(v) => set({ skip_flagged: v })} label="Leave out flagged and excluded images" />
        </div>
      )}
      <div className="tr-row">
        <Button variant="primary" size="sm" icon={<FileDown size={14} />} disabled={!ctx.lib || ds.state !== 'ready'} loading={busy === 'start'} onClick={start} data-testid="ds-export-start">Export</Button>
      </div>
      {list && list.length > 0 && (
        <ul className="tr-lib-list">
          {list.map((f) => (
            <li key={f.file} className="tr-lib-listrow" data-testid={`ds-export-${f.file}`}>
              <IconTile icon={FileDown} tone="mint" size="sm" />
              <span className="tr-grow">
                <span className="mp-truncate tr-mono">{f.file}</span>
                <span className="tr-muted"> · {DATASET_EXPORT_LABEL[f.format]?.split(' (')[0] ?? f.format} · {f.state === 'ready' ? formatBytes(f.bytes) : f.state} · {formatRelativeTime(f.created_at * 1000)}</span>
                {f.error && <span className="tr-problem"> {f.error}</span>}
              </span>
              {f.state === 'rendering' && <Spinner size={14} />}
              <Button size="sm" variant="ghost" icon={<Download size={14} />} disabled={!ctx.lib || f.state !== 'ready'} onClick={() => void run(`save${f.file}`, async () => ctx.lib!.exportSave(ds.id, f))}>Download</Button>
              <IconButton label={`Delete ${f.file}`} size="sm" disabled={!ctx.lib} onClick={() => void run(`rm${f.file}`, async () => { await ctx.lib!.exportRemove(ds.id, f.file); setList((l) => (l ?? []).filter((x) => x.file !== f.file)); })}>
                <Trash2 size={14} />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      {list && list.length === 0 && <p className="tr-muted">No exports yet.</p>}
    </section>
  );
}

/** A plain error line under a form. */
export function Problems({ list }: { list: readonly string[] }) {
  if (!list.length) return null;
  return <Callout tone="warn">{list.length === 1 ? list[0] : <ul className="tr-plain">{list.map((p) => <li key={p}>{p}</li>)}</ul>}</Callout>;
}
