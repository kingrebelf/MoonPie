/**
 * The Dataset Library (the studio's Datasets tab when the host has `library`): a switch between the library, the
 * Hugging Face browser and the builder, and one dataset's page (text rows or images).
 */
import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { CloudDownload, Database, FileText, Image as ImageIcon, LayoutGrid, List, Pause, Plus, Search, Trash2, User } from 'lucide-react';
import {
  DATASET_FORMATS, DATASET_FORMAT_LABEL, IMAGE_DATASET_KINDS, IMAGE_KIND_LABEL,
  type Dataset, type DatasetDownloadsView, type DatasetImagesPage, type DatasetExportFile, type DatasetTemplate, type DatasetVersion, type HubCurated, type HubDatasetDetail,
  type HubPreview, type TrainingInfo,
} from '@moonpie/shared';
import { Badge, Button, EmptyState, IconButton, Input, Segmented, Select } from '../../components/core';
import { formatBytes } from '../../lib/format';
import { IconTile } from '../../visual/IconTile';
import { SectionHeader } from '../../visual/SectionHeader';
import type { LibraryHost } from '../library-host';
import { SOURCE_LABEL, type DatasetRowsPage, type TrainingHost } from '../model';
import { FormatBadge } from '../parts';
import { DeleteDatasetDialog, ProgressLine, type LibCtx } from './common';
import { HubBrowser } from './HubBrowser';
import { ImageDetail } from './ImageDetail';
import { EMPTY_FILTER, downloadFraction, etaText, filterLibrary, libOf, speedText, tagCounts, type LibraryFilter } from './lib';
import { NewDataset } from './NewDataset';
import { TextDetail } from './TextDetail';
import './library.css';

export type LibraryMode = 'library' | 'browse' | 'new';

/** First paint without the host (tests). */
export interface LibraryInitial {
  curated?: HubCurated;
  downloads?: DatasetDownloadsView;
  tags?: { tag: string; count: number }[];
  templates?: DatasetTemplate[];
  rows?: DatasetRowsPage;
  images?: DatasetImagesPage;
  versions?: DatasetVersion[];
  exports?: DatasetExportFile[];
  hub?: { detail: HubDatasetDetail; preview?: HubPreview };
  detailTab?: string;
}

export interface DatasetLibraryProps {
  host: TrainingHost | null;
  lib: LibraryHost | null;
  info: TrainingInfo | null;
  datasets: Dataset[];
  selected: string | null;
  onSelect(id: string | null): void;
  onChanged(ds?: Dataset): void;
  onError(message: string): void;
  mode: LibraryMode;
  onMode(mode: LibraryMode): void;
  /** Open the New run tab with this (ready, text) dataset picked. */
  onUseInRun?(ds: Dataset): void;
  initial?: LibraryInitial;
}

export function DatasetLibrary(props: DatasetLibraryProps) {
  const { datasets, selected, onSelect, host, lib, onChanged, onError, mode, onMode } = props;
  const ctx: LibCtx = useMemo(() => ({ host, lib, onError, onChanged }), [host, lib, onError, onChanged]);
  const [tags, setTags] = useState<{ tag: string; count: number }[] | null>(props.initial?.tags ?? null);
  const tagKey = datasets.map((d) => (d.library?.tags ?? []).join(',')).join('|');
  useEffect(() => {
    if (!lib) return;
    let live = true;
    lib.tags().then((t) => live && setTags(t), () => {});
    return () => { live = false; };
  }, [lib, tagKey]);
  const allTags = tags ?? tagCounts(datasets);
  const current = selected ? datasets.find((d) => d.id === selected) ?? null : null;

  if (selected) {
    if (!current) {
      return (
        <div className="tr-lib">
          <EmptyState compact icon={Database} tone="ice" title={datasets.length ? 'That dataset was not found' : 'Loading…'} action={<Button onClick={() => onSelect(null)}>Back to the library</Button>} />
        </div>
      );
    }
    const back = () => onSelect(null);
    return (
      <div className="tr-lib" data-testid="ds-detail">
        {libOf(current).modality === 'image' ? (
          <ImageDetail key={current.id} ds={current} ctx={ctx} onBack={back} tagSuggestions={allTags.map((t) => t.tag)} initial={props.initial} />
        ) : (
          <TextDetail key={current.id} ds={current} ctx={ctx} onBack={back} datasets={datasets} onSelect={onSelect} onUseInRun={props.onUseInRun} tagSuggestions={allTags.map((t) => t.tag)} initial={props.initial} />
        )}
      </div>
    );
  }

  return (
    <div className="tr-lib">
      <div className="tr-lib-switch">
        <Segmented<LibraryMode>
          aria-label="Datasets"
          value={mode}
          onChange={onMode}
          options={[
            { value: 'library', label: 'Library', icon: <Database size={14} aria-hidden /> },
            { value: 'browse', label: 'Browse Hugging Face', icon: <CloudDownload size={14} aria-hidden /> },
            { value: 'new', label: 'New dataset', icon: <Plus size={14} aria-hidden /> },
          ]}
        />
      </div>
      {mode === 'library' && <LibraryGrid datasets={datasets} tags={allTags} ctx={ctx} onOpen={(id) => onSelect(id)} onBrowse={() => onMode('browse')} onNew={() => onMode('new')} />}
      {mode === 'browse' && <HubBrowser ctx={ctx} datasets={datasets} onOpen={(id) => onSelect(id)} initial={props.initial} />}
      {mode === 'new' && <NewDataset ctx={ctx} info={props.info} datasets={datasets} onOpen={(id) => onSelect(id)} initialTemplates={props.initial?.templates} />}
    </div>
  );
}

/* ------------------------------------------------------------------ the library grid */

const FORMAT_FILTERS = [
  { value: '', label: 'Any format' },
  ...DATASET_FORMATS.map((f) => ({ value: f, label: DATASET_FORMAT_LABEL[f] })),
  ...IMAGE_DATASET_KINDS.map((k) => ({ value: `image:${k}`, label: IMAGE_KIND_LABEL[k] })),
];

export function LibraryGrid({ datasets, tags, ctx, onOpen, onBrowse, onNew }: { datasets: Dataset[]; tags: { tag: string; count: number }[]; ctx: LibCtx; onOpen: (id: string) => void; onBrowse: () => void; onNew: () => void }) {
  const [filter, setFilter] = useState<LibraryFilter>(EMPTY_FILTER);
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [del, setDel] = useState<Dataset | null>(null);
  const shown = useMemo(() => filterLibrary(datasets, filter).sort((a, b) => b.created_at - a.created_at), [datasets, filter]);
  const set = (p: Partial<LibraryFilter>) => setFilter((f) => ({ ...f, ...p }));
  const disk = datasets.reduce((n, d) => n + (libOf(d).disk_bytes || d.bytes), 0);
  return (
    <section className="tr-lib-section" data-testid="ds-library">
      <SectionHeader
        icon={Database}
        tone="ice"
        size="sm"
        as="h3"
        title="Dataset Library"
        subtitle={`${datasets.length} dataset${datasets.length === 1 ? '' : 's'} · ${formatBytes(disk)} on disk. Everything stays here until you delete it.`}
        actions={
          <div className="tr-row">
            <IconButton label="Grid" size="sm" variant={layout === 'grid' ? 'outline' : 'ghost'} aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><LayoutGrid size={15} /></IconButton>
            <IconButton label="List" size="sm" variant={layout === 'list' ? 'outline' : 'ghost'} aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><List size={15} /></IconButton>
          </div>
        }
      />
      <div className="tr-lib-filters">
        <Input value={filter.q} onChange={(e) => set({ q: e.target.value })} placeholder="Search names, tags, descriptions, repos" aria-label="Search the library" prefix={<Search size={14} aria-hidden />} className="tr-grow" />
        <Select value={filter.modality} onChange={(v) => set({ modality: v as LibraryFilter['modality'] })} aria-label="Kind" options={[{ value: '', label: 'Text and images' }, { value: 'text', label: 'Text' }, { value: 'image', label: 'Images' }]} />
        <Select value={filter.format} onChange={(v) => set({ format: v })} aria-label="Format" options={FORMAT_FILTERS} />
      </div>
      {tags.length > 0 && (
        <div className="tr-chips" role="group" aria-label="Filter by tag">
          {tags.slice(0, 40).map((t) => {
            const on = filter.tags.includes(t.tag);
            return (
              <button key={t.tag} type="button" className={clsx('tr-chip', on && 'is-on')} aria-pressed={on} onClick={() => set({ tags: on ? filter.tags.filter((x) => x !== t.tag) : [...filter.tags, t.tag] })}>
                #{t.tag} <span className="tr-muted">{t.count}</span>
              </button>
            );
          })}
        </div>
      )}
      {datasets.length === 0 ? (
        <EmptyState
          icon={Database}
          tone="ice"
          title="The library is empty"
          description="Download a free dataset from Hugging Face (Unsloth's recommended sets are a good start), or make one by hand."
          action={<div className="tr-row"><Button variant="gold" icon={<CloudDownload size={15} />} onClick={onBrowse}>Browse Hugging Face</Button><Button icon={<Plus size={15} />} onClick={onNew}>New dataset</Button></div>}
        />
      ) : shown.length === 0 ? (
        <EmptyState compact icon={Search} tone="ice" title="Nothing matches" action={<Button size="sm" onClick={() => setFilter(EMPTY_FILTER)}>Clear the filters</Button>} />
      ) : (
        <ul className={clsx('tr-lib-cards', layout === 'list' && 'is-list')}>
          {shown.map((d) => (
            <li key={d.id}>
              <LibraryCard ds={d} ctx={ctx} onOpen={() => onOpen(d.id)} onDelete={() => setDel(d)} onTag={(t) => set({ tags: filter.tags.includes(t) ? filter.tags : [...filter.tags, t] })} />
            </li>
          ))}
        </ul>
      )}
      {del && <DeleteDatasetDialog ds={del} open onClose={() => setDel(null)} onDeleted={() => {}} ctx={ctx} />}
    </section>
  );
}

export function LibraryCard({ ds, ctx, onOpen, onDelete, onTag }: { ds: Dataset; ctx: LibCtx; onOpen: () => void; onDelete: () => void; onTag: (tag: string) => void }) {
  const lib = libOf(ds);
  const image = lib.modality === 'image';
  const dl = lib.download;
  return (
    <article className="tr-lib-card" data-testid={`ds-card-${ds.id}`}>
      <button type="button" className="tr-lib-card__open" onClick={onOpen} aria-label={`Open ${ds.name}`} />
      <div className="tr-lib-card__head">
        <IconTile icon={image ? ImageIcon : FileText} tone={image ? 'orchid' : 'ice'} size="md" label={image ? 'Images' : 'Text'} />
        <div className="tr-grow">
          <div className="tr-lib-card__name mp-truncate">{ds.name}</div>
          <div className="tr-lib-card__sub mp-truncate">{lib.hub?.repo ?? ds.origin ?? SOURCE_LABEL[ds.source] ?? ds.source}</div>
        </div>
        <IconButton label={`Delete ${ds.name}`} size="sm" className="tr-lib-card__del" onClick={onDelete} disabled={!ctx.host}>
          <Trash2 size={14} />
        </IconButton>
      </div>
      <div className="tr-lib-card__badges">
        {image ? <Badge size="sm" tone="accent">{IMAGE_KIND_LABEL[lib.image_kind ?? 'caption']}</Badge> : <FormatBadge format={ds.format} />}
        <Badge size="sm" outline>{SOURCE_LABEL[ds.source] ?? ds.source}</Badge>
        {lib.version > 1 && <Badge size="sm" outline>v{lib.version}</Badge>}
        {lib.hub?.gated && <Badge size="sm" tone="warn">gated</Badge>}
      </div>
      <div className="tr-lib-card__facts">
        <span><b>{(image ? lib.images : ds.rows).toLocaleString('en-US')}</b> {image ? 'images' : 'rows'}</span>
        <span><b>{formatBytes(lib.disk_bytes || ds.bytes)}</b> on disk</span>
        {(lib.account || ds.owner) && <span className="tr-lib-card__owner"><User size={11} aria-hidden /> {lib.account ?? ds.owner}</span>}
      </div>
      {dl && dl.state !== 'done' ? (
        <ProgressLine
          value={downloadFraction(dl)}
          label={dl.state === 'paused' ? 'Paused' : dl.state === 'failed' ? 'Download failed' : dl.state === 'converting' ? 'Converting' : dl.state === 'queued' ? 'Waiting' : 'Downloading'}
          detail={dl.state === 'downloading' ? `${speedText(dl.speed_bps)} ${etaText(dl.eta_s)}` : dl.error ?? undefined}
        />
      ) : ds.state !== 'ready' ? (
        <ProgressLine value={null} label={ds.state === 'paused' ? 'Paused' : ds.state === 'failed' ? (ds.error ?? 'Failed') : ds.state === 'downloading' ? 'Downloading' : ds.state === 'importing' ? 'Importing' : 'Writing'} />
      ) : lib.task ? (
        <ProgressLine value={lib.task.total ? lib.task.done / lib.task.total : null} label={lib.task.kind === 'caption' ? 'Captioning' : lib.task.kind === 'check' ? 'Checking' : lib.task.kind === 'export' ? 'Exporting' : 'Adding files'} />
      ) : null}
      {dl?.state === 'paused' && <span className="tr-muted"><Pause size={11} aria-hidden /> Resume it from Browse Hugging Face.</span>}
      {lib.tags.length > 0 && (
        <div className="tr-lib-card__tags">
          {lib.tags.slice(0, 6).map((t) => (
            <button key={t} type="button" className="tr-lib-tag" onClick={() => onTag(t)} aria-label={`Filter by ${t}`}>#{t}</button>
          ))}
        </div>
      )}
    </article>
  );
}
