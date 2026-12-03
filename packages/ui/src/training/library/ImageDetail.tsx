/** One image dataset: header, the grid with bulk tools, uploads, checks and buckets, tools, exports, versions. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Info } from 'lucide-react';
import { IMAGE_DATASET_KINDS, IMAGE_EXPORTS, IMAGE_KIND_LABEL, type Dataset, type DatasetImage, type DatasetImagePatch, type DatasetImagesPage, type ImageDatasetKind, type ImageFlag } from '@moonpie/shared';
import { Button, Callout, Field, Select } from '../../components/core';
import { Tabs, tabPanelProps } from '../../components/data';
import { formatBytes } from '../../lib/format';
import { DatasetHeader, ExportsPanel, TaskLine, VersionsPanel, useBusy, usePoll, type LibCtx } from './common';
import { IMAGE_PAGE, ImageGrid, type ImageFilter } from './ImageGrid';
import { BulkBar, CaptionButton, CaptionDialog, ChecksPanel, type BulkTarget } from './ImageTools';
import { ImageUpload } from './ImageUpload';
import { clickSelect, errText, libOf } from './lib';
import type { LibraryInitial } from './LibraryScreen';
import { Lightbox } from './Lightbox';
import { ToolsPanel } from './ToolsPanel';

type ImageTab = 'images' | 'add' | 'checks' | 'tools' | 'export' | 'versions';
const IMAGE_TABS: readonly ImageTab[] = ['images', 'add', 'checks', 'tools', 'export', 'versions'];

export function ImageDetail({ ds, ctx, onBack, tagSuggestions, initial }: { ds: Dataset; ctx: LibCtx; onBack: () => void; tagSuggestions?: string[]; initial?: LibraryInitial }) {
  const lib = libOf(ds);
  const kind: ImageDatasetKind = lib.image_kind ?? 'caption';
  const [tab, setTab] = useState<ImageTab>(IMAGE_TABS.includes(initial?.detailTab as ImageTab) ? (initial!.detailTab as ImageTab) : lib.images === 0 ? 'add' : 'images');
  const [filter, setFilter] = useState<ImageFilter>({ q: '', flag: '', split: '' });
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<DatasetImagesPage | null>(initial?.images ?? null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allSelected, setAllSelected] = useState(false);
  const anchor = useRef<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [captioning, setCaptioning] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { busy, run } = useBusy(ctx.onError);

  useEffect(() => {
    if (!ctx.lib) return;
    let live = true;
    setLoading(true);
    ctx.lib.images(ds.id, { offset, limit: IMAGE_PAGE, ...(filter.q ? { q: filter.q } : {}), ...(filter.flag ? { flag: filter.flag } : {}), ...(filter.split ? { split: filter.split } : {}) })
      .then((p) => live && setPage(p), (e: unknown) => live && ctx.onError(errText(e)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [ctx.lib, ds.id, offset, filter, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  // While a task runs (captioning, checks, ingest), follow the dataset; when it ends, read the page again.
  const running = Boolean(lib.task) || ds.state === 'importing' || ds.state === 'downloading';
  usePoll(Boolean(ctx.host) && running, 2000, async () => { if (ctx.host) ctx.onChanged(await ctx.host.datasets.get(ds.id)); }, [ds.id]);
  const wasRunning = useRef(running);
  useEffect(() => {
    if (wasRunning.current && !running) setReload((n) => n + 1);
    wasRunning.current = running;
  }, [running]);
  // Captions arrive while captioning: refresh the page now and then.
  usePoll(Boolean(ctx.lib) && lib.task?.kind === 'caption' && tab === 'images', 6000, () => setReload((n) => n + 1), [ds.id]);

  const images = page?.images ?? [];
  const order = useMemo(() => images.map((i) => i.id), [images]);
  const setFilterReset = (f: ImageFilter) => { setFilter(f); setOffset(0); setSelected(new Set()); setAllSelected(false); };
  const selectClick = useCallback((id: string, e: { shiftKey: boolean }) => {
    setAllSelected(false);
    setSelected((s) => clickSelect(order, s, anchor.current, id, e.shiftKey ? 'range' : 'toggle'));
    anchor.current = id;
  }, [order]);
  const replaceImage = useCallback((img: DatasetImage) => setPage((p) => (p ? { ...p, images: p.images.map((x) => (x.id === img.id ? img : x)) } : p)), []);
  const patch = useCallback((img: DatasetImage, p: DatasetImagePatch) => {
    if (!ctx.lib) return;
    replaceImage({ ...img, ...(p.caption !== undefined ? { caption: p.caption } : {}), ...(p.tags ? { tags: p.tags } : {}) });
    ctx.lib.patchImage(ds.id, img.id, p).then(replaceImage, (e: unknown) => { ctx.onError(errText(e)); replaceImage(img); });
  }, [ctx, ds.id, replaceImage]);

  const target: BulkTarget = allSelected ? { all: true } : selected.size ? { ids: [...selected] } : { all: true };
  const sample = images.find((i) => selected.has(i.id)) ?? images[0] ?? null;
  const openIdx = open ? images.findIndex((i) => i.id === open) : -1;
  const tabs = [
    { id: 'images' as const, label: 'Images', count: lib.images },
    { id: 'add' as const, label: 'Add images' },
    { id: 'checks' as const, label: 'Checks & crops' },
    { id: 'tools' as const, label: 'Tools' },
    { id: 'export' as const, label: 'Export' },
    { id: 'versions' as const, label: 'Versions' },
  ];
  const flagged = Object.values(page?.flags ?? {}).reduce((n, v) => n + (v ?? 0), 0);

  return (
    <div className="tr-lib-detail">
      <DatasetHeader ds={ds} ctx={ctx} onBack={onBack} tagSuggestions={tagSuggestions} actions={<CaptionButton onClick={() => setCaptioning(true)} disabled={!ctx.lib || lib.images === 0 || Boolean(lib.task)} />} />
      <Callout tone="info" icon={<Info size={17} aria-hidden />}>
        The studio trains language models, so image sets are not used in a run here. Export the <b>Diffusion LoRA kit</b> for FLUX / SDXL trainers, or the <b>VLM set</b> for a vision fine-tune.
      </Callout>
      {ds.state === 'failed' && <Callout tone="danger" title="Something went wrong">{ds.error ?? 'No details.'}</Callout>}
      <TaskLine ds={ds} />
      <div className="tr-dsdetail__stats">
        <span><b>{lib.images.toLocaleString('en-US')}</b> images</span>
        <span><b>{formatBytes(lib.disk_bytes || ds.bytes)}</b> on disk</span>
        {flagged > 0 && <span><b>{flagged.toLocaleString('en-US')}</b> flags</span>}
        {page?.trigger && <span>trigger <b className="tr-mono">{page.trigger}</b></span>}
        <span className="tr-lib-kind">
          <Field label="Kind">
            <Select<ImageDatasetKind> size="sm" value={kind} disabled={!ctx.lib || busy === 'kind'} onChange={(v) => void run('kind', async () => ctx.onChanged(await ctx.lib!.patch(ds.id, { image_kind: v })))} options={IMAGE_DATASET_KINDS.map((k) => ({ value: k, label: IMAGE_KIND_LABEL[k] }))} />
          </Field>
        </span>
      </div>
      <Tabs<ImageTab> id="ds-image-tabs" aria-label="Image dataset" tabs={tabs} value={tab} onChange={setTab} />
      <div {...tabPanelProps('ds-image-tabs', tab)} className="tr-lib-tabpanel">
        {tab === 'images' && (
          <div className="tr-lib-stack">
            {note && <Callout tone="ok" action={<Button size="sm" variant="ghost" onClick={() => setNote(null)}>OK</Button>}>{note}</Callout>}
            <BulkBar
              ds={ds}
              ctx={ctx}
              target={target}
              total={page?.total ?? lib.images}
              trigger={page?.trigger ?? ''}
              template={page?.caption_template ?? ''}
              sample={sample}
              onDone={(changed, what) => { setNote(`${what} ${changed.toLocaleString('en-US')} image${changed === 1 ? '' : 's'} changed.`); setSelected(new Set()); setAllSelected(false); setReload((n) => n + 1); }}
            />
            <ImageGrid
              dsId={ds.id}
              ctx={ctx}
              page={page}
              loading={loading}
              kind={kind}
              filter={filter}
              onFilter={setFilterReset}
              offset={offset}
              onOffset={(o) => { setOffset(o); }}
              selected={selected}
              allSelected={allSelected}
              onSelectClick={selectClick}
              onSelectPage={(on) => { setAllSelected(false); setSelected((s) => { const n = new Set(s); for (const id of order) if (on) n.add(id); else n.delete(id); return n; }); }}
              onSelectAll={() => { setAllSelected(true); setSelected(new Set()); }}
              onClear={() => { setAllSelected(false); setSelected(new Set()); }}
              onPatch={patch}
              onOpen={(img) => setOpen(img.id)}
            />
          </div>
        )}
        {tab === 'add' && <ImageUpload ds={ds} ctx={ctx} onDone={() => setReload((n) => n + 1)} />}
        {tab === 'checks' && <ChecksPanel ds={ds} ctx={ctx} flags={page?.flags ?? {}} onFilterFlag={(f: ImageFlag) => { setFilterReset({ q: '', split: '', flag: f }); setTab('images'); }} onDone={() => setReload((n) => n + 1)} />}
        {tab === 'tools' && <ToolsPanel ds={ds} ctx={ctx} image />}
        {tab === 'export' && <ExportsPanel ds={ds} ctx={ctx} formats={IMAGE_EXPORTS} image initial={initial?.exports} trigger={page?.trigger} />}
        {tab === 'versions' && <VersionsPanel ds={ds} ctx={ctx} initial={initial?.versions} />}
      </div>
      <Lightbox
        dsId={ds.id}
        ctx={ctx}
        img={openIdx >= 0 ? images[openIdx]! : null}
        kind={kind}
        onClose={() => setOpen(null)}
        {...(openIdx > 0 ? { onPrev: () => setOpen(images[openIdx - 1]!.id) } : {})}
        {...(openIdx >= 0 && openIdx < images.length - 1 ? { onNext: () => setOpen(images[openIdx + 1]!.id) } : {})}
        onSaved={replaceImage}
      />
      <CaptionDialog open={captioning} onClose={() => setCaptioning(false)} ds={ds} ctx={ctx} selected={[...selected]} />
    </div>
  );
}
