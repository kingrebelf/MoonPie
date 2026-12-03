/** Browse Hugging Face: curated collections first, then search; a card opens the detail drawer; active downloads on top. */
import { useEffect, useState } from 'react';
import clsx from 'clsx';
import { CheckCircle2, CloudDownload, Download, Gauge, Heart, Lock, Pause, Play, Search, Trash2 } from 'lucide-react';
import {
  HUB_DATASET_SORTS, HUB_FORMAT_LABEL, HUB_TASKS, HUB_TASK_LABEL, SUITED_LABEL,
  type Dataset, type DatasetDownloadsView, type HubCurated, type HubDatasetCard, type HubSearchResult,
} from '@moonpie/shared';
import { Badge, Button, Callout, IconButton, Input, Select, Skeleton } from '../../components/core';
import { formatBytes, formatNumber } from '../../lib/format';
import { SectionHeader } from '../../visual/SectionHeader';
import { DeleteDatasetDialog, MakerLogo, ProgressLine, usePoll, type LibCtx } from './common';
import { HubDetailDrawer } from './HubDetail';
import { downloadFraction, errText, etaText, isActiveDownload, speedText, throttleText } from './lib';
import type { LibraryInitial } from './LibraryScreen';

const SORT_LABEL: Record<(typeof HUB_DATASET_SORTS)[number], string> = { downloads: 'Most downloaded', trending: 'Trending', recent: 'Recently updated', likes: 'Most liked' };

export function HubBrowser({ ctx, datasets, onOpen, initial }: { ctx: LibCtx; datasets: Dataset[]; onOpen: (id: string) => void; initial?: LibraryInitial }) {
  const { lib } = ctx;
  const [curated, setCurated] = useState<HubCurated | null>(initial?.curated ?? null);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<string>('downloads');
  const [task, setTask] = useState<string>('');
  const [results, setResults] = useState<HubSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [open, setOpen] = useState<HubDatasetCard | null>(initial?.hub?.detail ?? null);
  const [downloads, setDownloads] = useState<DatasetDownloadsView | null>(initial?.downloads ?? null);
  const [removing, setRemoving] = useState<Dataset | null>(null);

  useEffect(() => {
    if (!lib) return;
    let live = true;
    lib.hub.curated().then((c) => live && setCurated(c), (e: unknown) => live && ctx.onError(errText(e)));
    return () => { live = false; };
  }, [lib]); // eslint-disable-line react-hooks/exhaustive-deps

  // Search as you type (debounced); nothing typed and no task: no search.
  useEffect(() => {
    if (!lib || (!q.trim() && !task)) {
      setResults(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      setSearching(true);
      lib.hub.search({ q: q.trim(), sort, ...(task ? { task } : {}), limit: 40 }).then(
        (r) => live && setResults(r),
        (e: unknown) => live && ctx.onError(errText(e)),
      ).finally(() => live && setSearching(false));
    }, 350);
    return () => { live = false; clearTimeout(timer); };
  }, [lib, q, sort, task]); // eslint-disable-line react-hooks/exhaustive-deps

  const pollDownloads = async () => { if (lib) setDownloads(await lib.downloads()); };
  usePoll(Boolean(lib), 1500, pollDownloads, [lib]);
  const active = downloads?.downloads.filter((d) => d.state !== 'done' && d.state !== 'cancelled') ?? [];
  const libIds = new Set(datasets.map((d) => d.id));
  const inLibrary = (c: HubDatasetCard) => c.in_library.filter((id) => libIds.has(id));

  return (
    <section className="tr-lib-section" data-testid="ds-browser">
      {active.length > 0 && (
        <div className="tr-card" data-testid="ds-downloads">
          <SectionHeader
            icon={CloudDownload}
            tone="gold"
            size="sm"
            as="h4"
            title="Downloads"
            subtitle={downloads?.limits ? <span className="tr-row"><Gauge size={12} aria-hidden /> Throttled to {throttleText(downloads.limits)}</span> : undefined}
          />
          <ul className="tr-lib-list">
            {active.map((d) => (
              <li key={d.dataset_id} className="tr-lib-dl" data-testid={`ds-dl-${d.dataset_id}`}>
                <div className="tr-grow">
                  <div className="tr-row">
                    <b className="mp-truncate">{d.name}</b>
                    <span className="tr-muted tr-mono">{d.repo}</span>
                  </div>
                  <ProgressLine
                    value={downloadFraction(d)}
                    label={d.state === 'paused' ? 'Paused' : d.state === 'failed' ? 'Failed' : d.state === 'converting' ? 'Converting to the library' : d.state === 'queued' ? 'Waiting for a connection' : 'Downloading'}
                    detail={
                      <>
                        {formatBytes(d.bytes)}{d.total ? ` of ${formatBytes(d.total)}` : ''}
                        {d.files_total > 1 ? ` · file ${Math.min(d.files_done + 1, d.files_total)} of ${d.files_total}` : ''}
                        {d.state === 'downloading' ? ` · ${speedText(d.speed_bps)} ${etaText(d.eta_s)}` : ''}
                        {d.error ? ` · ${d.error}` : ''}
                      </>
                    }
                  />
                </div>
                {isActiveDownload(d) ? (
                  <IconButton label="Pause" size="sm" disabled={!lib} onClick={() => void lib!.cancel(d.dataset_id).then((x) => { ctx.onChanged(x); void pollDownloads(); }, (e: unknown) => ctx.onError(errText(e)))}><Pause size={14} /></IconButton>
                ) : (
                  <IconButton label="Resume" size="sm" disabled={!lib} onClick={() => void lib!.resume(d.dataset_id).then((x) => { ctx.onChanged(x); void pollDownloads(); }, (e: unknown) => ctx.onError(errText(e)))}><Play size={14} /></IconButton>
                )}
                <IconButton label="Open" size="sm" onClick={() => onOpen(d.dataset_id)}><Download size={14} /></IconButton>
                <IconButton label="Remove" size="sm" disabled={!ctx.host} onClick={() => {
                  const ds = datasets.find((x) => x.id === d.dataset_id);
                  if (ds) setRemoving(ds);
                  else void ctx.host!.datasets.remove(d.dataset_id).then(() => { ctx.onChanged(); void pollDownloads(); }, (e: unknown) => ctx.onError(errText(e)));
                }}><Trash2 size={14} /></IconButton>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="tr-lib-filters">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search Hugging Face datasets (e.g. alpaca, ultrafeedback, captions)" aria-label="Search Hugging Face" prefix={<Search size={14} aria-hidden />} className="tr-grow" data-testid="hub-search" />
        <Select value={sort} onChange={setSort} aria-label="Sort" options={HUB_DATASET_SORTS.map((s) => ({ value: s, label: SORT_LABEL[s] }))} />
      </div>
      <div className="tr-chips" role="group" aria-label="Task">
        {HUB_TASKS.map((t) => (
          <button key={t} type="button" className={clsx('tr-chip', task === t && 'is-on')} aria-pressed={task === t} onClick={() => setTask(task === t ? '' : t)}>
            {HUB_TASK_LABEL[t]}
          </button>
        ))}
      </div>

      {results || searching ? (
        <div className="tr-lib-section" data-testid="hub-results">
          <SectionHeader icon={Search} tone="ice" size="sm" as="h4" title="Search results" subtitle={searching ? 'Searching…' : `${results?.results.length ?? 0} datasets`} />
          {searching && !results ? <CardSkeletons /> : (
            <ul className="tr-lib-hubcards">
              {results?.results.map((c) => <li key={c.id}><HubCard card={c} ctx={ctx} inLibrary={inLibrary(c)} onOpen={() => setOpen(c)} /></li>)}
            </ul>
          )}
        </div>
      ) : curated ? (
        <>
          {curated.errors.length > 0 && <Callout tone="info">Live numbers could not be read for some datasets; they show the built-in values.</Callout>}
          {curated.collections.map((col) => (
            <div key={col.id} className="tr-lib-section" data-testid={`hub-collection-${col.id}`}>
              <SectionHeader icon={CloudDownload} tone="gold" size="sm" as="h4" title={col.title} subtitle={col.blurb} />
              <ul className="tr-lib-hubcards">
                {col.items.map((c) => <li key={c.id}><HubCard card={c} ctx={ctx} inLibrary={inLibrary(c)} onOpen={() => setOpen(c)} /></li>)}
              </ul>
            </div>
          ))}
        </>
      ) : (
        <CardSkeletons />
      )}

      {removing && <DeleteDatasetDialog ds={removing} open onClose={() => setRemoving(null)} onDeleted={() => void pollDownloads()} ctx={ctx} />}
      <HubDetailDrawer
        card={open}
        ctx={ctx}
        onClose={() => setOpen(null)}
        onDownloaded={(ds) => { setOpen(null); ctx.onChanged(ds); void pollDownloads(); }}
        onOpenDataset={onOpen}
        inLibrary={open ? inLibrary(open) : []}
        initial={initial?.hub}
      />
    </section>
  );
}

function CardSkeletons() {
  return (
    <ul className="tr-lib-hubcards" aria-hidden>
      {Array.from({ length: 6 }, (_v, i) => <li key={i}><div className="tr-lib-hubcard"><Skeleton height={36} width={36} radius={10} /><Skeleton height={14} width="70%" /><Skeleton height={12} /><Skeleton height={12} width="50%" /></div></li>)}
    </ul>
  );
}

export function HubCard({ card, ctx, inLibrary, onOpen }: { card: HubDatasetCard; ctx: LibCtx; inLibrary: string[]; onOpen: () => void }) {
  return (
    <button type="button" className="tr-lib-hubcard" onClick={onOpen} data-testid={`hub-card-${card.id}`}>
      <span className="tr-lib-hubcard__head">
        <MakerLogo lib={ctx.lib} author={card.author} />
        <span className="tr-grow">
          <span className="tr-lib-hubcard__title mp-truncate">{card.title}</span>
          <span className="tr-lib-hubcard__repo mp-truncate tr-mono">{card.id}</span>
        </span>
        {card.gated && <span title="Gated: needs the server's Hugging Face token" className="tr-lib-lock"><Lock size={14} aria-label="Gated" /></span>}
      </span>
      {(card.note || card.blurb) && <span className="tr-lib-hubcard__blurb">{card.note ?? card.blurb}</span>}
      <span className="tr-lib-card__badges">
        {card.task && <Badge size="sm" tone="accent">{HUB_TASK_LABEL[card.task]}</Badge>}
        {card.format && <Badge size="sm" outline>{HUB_FORMAT_LABEL[card.format]}</Badge>}
        {inLibrary.length > 0 && <Badge size="sm" tone="ok" icon={<CheckCircle2 size={11} aria-hidden />}>In library</Badge>}
      </span>
      <span className="tr-lib-hubcard__facts">
        {card.rows != null && <span><b>{formatNumber(card.rows, 1)}</b> rows</span>}
        {card.bytes != null && <span><b>{formatBytes(card.bytes)}</b></span>}
        {card.license && <span>{card.license}</span>}
        {card.downloads != null && <span><Download size={11} aria-hidden /> {formatNumber(card.downloads, 1)}</span>}
        {card.likes != null && <span><Heart size={11} aria-hidden /> {formatNumber(card.likes, 1)}</span>}
      </span>
      {card.suited.length > 0 && (
        <span className="tr-lib-hubcard__suits">
          {card.suited.map((s) => <span key={s} className="tr-lib-suit">{SUITED_LABEL[s]}</span>)}
        </span>
      )}
    </button>
  );
}
