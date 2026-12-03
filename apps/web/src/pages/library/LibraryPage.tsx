/**
 * The Library: every generation of every kind in one place (docs/LIBRARY.md). Filter by kind, date, favourite,
 * collection, tag and text; pick many at once and delete, star, tag, collect or download them as a zip.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle, ArrowUpRight, CalendarDays, ChevronLeft, ChevronRight, Expand, Cpu, Download, FolderOpen, HardDrive, Layers, Library as LibraryIcon, MoreHorizontal, PencilLine, Plus, RotateCcw, Search, Share2, Sparkles, Star, Tag, Trash2, X,
} from 'lucide-react';
import {
  Badge, Button, Checkbox, ChipInput, ConfirmDialog, Drawer, EmptyScene, EmptyState, Field, IconButton, IconTile, Input, JobStateTag, Kbd, KindIcon, Menu, Select, Skeleton, StatTile,
  formatBytes, formatDateTime, formatInt, formatRelativeTime, kindMeta, useToast,
} from '@moonpie/ui';
import { api, invalidateQueries, useQuery } from '../../api';
import type { Collection, JobKind, LibraryJob, LibraryQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { OwnerToggle } from '../../components/OwnerToggle';
import { useOwnerView, type OwnerViewState } from '../../app/ownerView';
import { AuthImg } from '../studio/blobs';
import { TAB_OF } from '../studio/kinds';
import { JobPreview } from '../studio/media';
import { Lightbox } from '../studio/Lightbox';
import type { GalleryActions } from '../studio/Gallery';
import { downloadFile, errorText, filesOf, ms, promptOf, titleOf } from '../studio/util';
import '../studio/studio.css';
import { BulkBar, CollectionDialog, CollectionGlyph, SelectMark, SelectToggle } from './bulk';
import { SelectionContext, useSelection } from './selection';
import { DATE_PRESETS, LIBRARY_KINDS, PAGE_SIZE, queryFor, type DatePreset, type LibraryFilters } from './filters';
import { isPicture, positionLabel, stepIn, typingIn } from './browse';
import { ShareButton, ShareDialog } from '../workflows/share-slices/ShareDialog';
import { SHARE_JOB_KINDS } from '../../api';
import './library.css';

const STATES = [
  { value: 'any', label: 'Any state' },
  { value: 'succeeded', label: 'Finished' },
  { value: 'failed', label: 'Failed or cancelled' },
  { value: 'active', label: 'Still running' },
] as const;
const SORTS = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A to Z' },
  { value: 'size', label: 'Biggest first' },
] as const;

/** Filters live in the address, so a view can be bookmarked and Back works. */
function useFilters(): [LibraryFilters, (patch: Partial<LibraryFilters>) => void, OwnerViewState] {
  const [search, setSearch] = useSearchParams();
  const owner = useOwnerView('library');
  const filters = useMemo<LibraryFilters>(() => ({
    kinds: (search.get('kind') ?? '').split(',').filter((k): k is JobKind => (LIBRARY_KINDS as readonly string[]).includes(k)),
    q: search.get('q') ?? '',
    date: (DATE_PRESETS.find((d) => d.value === search.get('date'))?.value ?? 'any') as DatePreset,
    state: (STATES.find((s) => s.value === search.get('state'))?.value ?? 'any') as LibraryFilters['state'],
    sort: (SORTS.find((s) => s.value === search.get('sort'))?.value ?? 'newest') as LibraryFilters['sort'],
    favorites: search.get('favorites') === '1',
    collection: search.get('collection'),
    tag: search.get('tag'),
    owner: owner.view,
  }), [search, owner.view]);
  const update = useCallback((patch: Partial<LibraryFilters>) => {
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      const set = (key: string, value: string | null | undefined) => (value ? next.set(key, value) : next.delete(key));
      if ('kinds' in patch) set('kind', patch.kinds?.join(','));
      if ('q' in patch) set('q', patch.q);
      if ('date' in patch) set('date', patch.date === 'any' ? null : patch.date);
      if ('state' in patch) set('state', patch.state === 'any' ? null : patch.state);
      if ('sort' in patch) set('sort', patch.sort === 'newest' ? null : patch.sort);
      if ('favorites' in patch) set('favorites', patch.favorites ? '1' : null);
      if ('collection' in patch) set('collection', patch.collection);
      if ('tag' in patch) set('tag', patch.tag);
      // An older bookmark's `mine=1` is dropped: the toggle remembers the choice now.
      next.delete('mine');
      return next;
    }, { replace: true });
    if (patch.owner) owner.setView(patch.owner);
  }, [setSearch, owner]);
  return [filters, update, owner];
}

/** The listing, page by page ("Show more" appends), started again when the filters change. */
function useLibraryList(query: LibraryQuery) {
  const key = JSON.stringify(query);
  const [state, setState] = useState<{ key: string; jobs: LibraryJob[]; total: number; loading: boolean; error: Error | null; more: boolean }>({ key: '', jobs: [], total: 0, loading: true, error: null, more: false });
  const abort = useRef<AbortController | null>(null);
  const load = useCallback((offset: number) => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setState((s) => ({ ...s, key, loading: offset === 0 ? true : s.loading, more: offset > 0, error: null }));
    api.media.list({ ...query, limit: PAGE_SIZE, offset }, { signal: ctl.signal }).then(
      (page) => setState((s) => ({ key, jobs: offset === 0 ? page.jobs : [...s.jobs, ...page.jobs.filter((j) => !s.jobs.some((x) => x.id === j.id))], total: page.total, loading: false, error: null, more: false })),
      (e: unknown) => {
        if (ctl.signal.aborted) return;
        setState((s) => ({ ...s, loading: false, more: false, error: e instanceof Error ? e : new Error(String(e)) }));
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    load(0);
    return () => abort.current?.abort();
  }, [load]);
  const drop = useCallback((ids: string[]) => setState((s) => ({ ...s, jobs: s.jobs.filter((j) => !ids.includes(j.id)), total: Math.max(0, s.total - ids.length) })), []);
  const merge = useCallback((changed: LibraryJob[]) => setState((s) => ({ ...s, jobs: s.jobs.map((j) => changed.find((c) => c.id === j.id) ?? j) })), []);
  return { ...state, reload: () => load(0), loadMore: () => load(state.jobs.length), drop, merge };
}

export default function LibraryPage() {
  const { has } = useAuth();
  const toast = useToast();
  const canWrite = has('images') || has('sound') || has('video') || has('3d');
  const [filters, setFilters, owner] = useFilters();
  const [draft, setDraft] = useState(filters.q);
  const [open, setOpen] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [editing, setEditing] = useState<Collection | null>(null);
  const [sharing, setSharing] = useState<Collection | null>(null);
  const [dropping, setDropping] = useState<Collection | null>(null);
  const query = useMemo(() => queryFor(filters), [filters]);
  const list = useLibraryList(query);
  const summary = useQuery(['media-summary', filters.owner], (signal) => api.media.summary({ owner: filters.owner }, { signal }));
  const cols = useQuery(['media-collections'], (signal) => api.media.collections.list({ signal }));
  const collections = cols.data?.collections ?? [];
  const current = filters.collection ? collections.find((c) => c.id === filters.collection) ?? null : null;

  // Typing searches after a short pause.
  useEffect(() => {
    const t = setTimeout(() => { if (draft !== filters.q) setFilters({ q: draft }); }, 300);
    return () => clearTimeout(t);
  }, [draft, filters.q, setFilters]);

  const order = useMemo(() => list.jobs.map((j) => j.id), [list.jobs]);
  const selection = useSelection(order);
  const refreshCounts = () => {
    invalidateQueries('media-summary');
    invalidateQueries('media-collections');
  };
  const onDeleted = (ids: string[]) => {
    list.drop(ids);
    if (open && ids.includes(open)) setOpen(null);
    refreshCounts();
  };
  const onUpdated = (jobs: LibraryJob[]) => {
    list.merge(jobs);
    refreshCounts();
  };
  const onChanged = () => {
    refreshCounts();
    list.reload();
  };

  const opened = open ? list.jobs.find((j) => j.id === open) ?? null : null;

  // UI-F05: ←/→ (and the drawer's buttons) step through the results; past the last loaded one the next page loads.
  const [viewing, setViewing] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<LibraryJob | null>(null);
  const wantNext = useRef<string | null>(null);
  const step = useCallback((delta: -1 | 1) => {
    const r = stepIn(order, open, delta, list.total);
    if ('to' in r) setOpen(r.to);
    else if ('more' in r && !list.more) {
      wantNext.current = open;
      list.loadMore();
    }
  }, [order, open, list]);
  useEffect(() => {
    const from = wantNext.current;
    if (!from || list.more) return;
    wantNext.current = null;
    const next = order[order.indexOf(from) + 1];
    if (next && open === from) setOpen(next);
  }, [order, list.more, open]);
  useEffect(() => {
    if (!opened) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || typingIn(e.target)) return;
      // A confirm dialog over the drawer owns the keyboard.
      if (document.querySelector('.mp-dialog')) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [opened, step]);
  // The full-screen viewer replaces the drawer while it is open (both are modal) and hands back the picture it ended on.
  const pictures = useMemo(() => list.jobs.filter(isPicture), [list.jobs]);
  const viewFull = (id: string) => {
    setOpen(null);
    setViewing(id);
  };
  const onViewer = (id: string | null) => {
    if (id === null && viewing) setOpen(viewing);
    setViewing(id);
  };
  const viewerActions = useMemo<GalleryActions>(() => {
    const none = () => undefined;
    return {
      details: (job) => setOpen(job.id),
      view: (job) => setViewing(job.id),
      remove: (job) => setDeleting(job as LibraryJob),
      download: (job, file) => {
        const f = file ?? filesOf(job)[0];
        if (f) void downloadFile(f.url, titleOf(job), f.ext).catch((e: unknown) => toast.toast({ tone: 'danger', title: 'Download failed', description: errorText(e) }));
      },
      favorite: (job) => star(job as LibraryJob),
      favorites: new Set(list.jobs.filter((j) => j.favorite).map((j) => j.id)),
      canWrite,
      has3d: false,
      // The Studio's tools are not offered here (Lightbox `tools={false}`); "Open in the Studio" in the drawer has them.
      retry: none, to3d: none, cutout: none, reference: none, rename: none,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.jobs, canWrite, toast]);
  const kindCounts = summary.data?.kinds ?? {};
  const filtered = filters.kinds.length > 0 || !!filters.q || filters.date !== 'any' || filters.state !== 'any' || filters.favorites || !!filters.tag;

  const star = (job: LibraryJob) => {
    list.merge([{ ...job, favorite: !job.favorite }]);
    api.media.bulkUpdate({ ids: [job.id], favorite: !job.favorite }).then((r) => onUpdated(r.jobs), (e: unknown) => {
      list.merge([job]);
      toast.toast({ tone: 'danger', title: 'Could not change the favourite', description: errorText(e) });
    });
  };

  const side = (
    <aside className="lib-side" aria-label="Library views">
      <div className="lib-side__group lib-side__group--scroll">
        <button type="button" className={`lib-nav${!filters.collection && !filters.favorites ? ' is-on' : ''}`} onClick={() => setFilters({ collection: null, favorites: false })}>
          <IconTile icon={Layers} size="sm" tone="violet" variant={!filters.collection && !filters.favorites ? 'solid' : 'soft'} /> Everything <span className="lib-nav__n mp-num">{formatInt(summary.data?.total ?? 0)}</span>
        </button>
        <button type="button" className={`lib-nav${filters.favorites && !filters.collection ? ' is-on' : ''}`} onClick={() => setFilters({ collection: null, favorites: true })}>
          <IconTile icon={Star} size="sm" tone="gold" variant={filters.favorites && !filters.collection ? 'solid' : 'soft'} /> Favourites <span className="lib-nav__n mp-num">{formatInt(summary.data?.favorites ?? 0)}</span>
        </button>
        <button type="button" className={`lib-nav${filters.state === 'failed' ? ' is-on' : ''}`} onClick={() => setFilters({ collection: null, favorites: false, state: filters.state === 'failed' ? 'any' : 'failed' })}>
          <IconTile icon={AlertTriangle} size="sm" tone="danger" variant={filters.state === 'failed' ? 'solid' : 'soft'} /> Failed <span className="lib-nav__n mp-num">{formatInt(summary.data?.failed ?? 0)}</span>
        </button>
      </div>
      <div className="lib-side__group">
        <div className="lib-side__head">
          <span className="mp-eyebrow">Collections</span>
          {canWrite && <IconButton size="sm" variant="ghost" label="New collection" onClick={() => setMaking(true)}><Plus size={15} /></IconButton>}
        </div>
        <div className="lib-side__group lib-side__group--scroll">
          {collections.length === 0 && !cols.loading && <p className="lib-side__hint"><FolderOpen size={14} aria-hidden /> <span>Group results from any studio into albums. Select some, then Collect.</span></p>}
          {collections.map((c) => (
            <button key={c.id} type="button" className={`lib-nav${filters.collection === c.id ? ' is-on' : ''}`} onClick={() => setFilters({ collection: filters.collection === c.id ? null : c.id, favorites: false })}>
              <CollectionGlyph color={c.color} icon={c.icon} size={26} />
              <span className="mp-truncate">{c.name}</span>
              <span className="lib-nav__n mp-num">{c.count}</span>
            </button>
          ))}
        </div>
      </div>
      {(summary.data?.tags.length ?? 0) > 0 && (
        <div className="lib-side__group">
          <div className="lib-side__head"><span className="mp-eyebrow">Tags</span></div>
          <div className="lib-tags" style={{ padding: '0 6px' }}>
            {summary.data?.tags.slice(0, 40).map((t) => (
              <button key={t.tag} type="button" className={`lib-tag${filters.tag === t.tag ? ' is-on' : ''}`} aria-pressed={filters.tag === t.tag} onClick={() => setFilters({ tag: filters.tag === t.tag ? null : t.tag })}>
                <Tag size={11} aria-hidden /> {t.tag} <small className="mp-num">{t.count}</small>
              </button>
            ))}
          </div>
        </div>
      )}
    </aside>
  );

  let body;
  if (list.loading && list.jobs.length === 0) {
    body = <ul className="lib-grid">{Array.from({ length: 12 }, (_, i) => <li key={i}><Skeleton height={210} radius={16} /></li>)}</ul>;
  } else if (list.error && list.jobs.length === 0) {
    body = <EmptyState illustration={<EmptyScene name="error" />} artWidth={240} title="The library did not load" description={list.error.message} action={<Button icon={<RotateCcw size={15} />} onClick={list.reload}>Try again</Button>} />;
  } else if (list.jobs.length === 0) {
    body = filtered || filters.collection
      ? <EmptyState compact illustration={<EmptyScene name="no-results" />} artWidth={220} title="Nothing matches" description={current ? `${current.name} has nothing that fits these filters yet.` : 'No result fits these filters.'} action={<Button variant="outline" icon={<X size={14} />} onClick={() => { setDraft(''); setFilters({ kinds: [], q: '', date: 'any', state: 'any', favorites: false, tag: null }); }}>Clear filters</Button>} />
      : <EmptyState illustration={<EmptyScene name="no-media" />} artWidth={280} title="Nothing made yet" description="Everything you make in the Studio (pictures, 3D models, sounds, songs, videos and voices) shows up here." action={<Link to="/studio"><Button variant="primary" icon={<ArrowUpRight size={15} />}>Open the Studio</Button></Link>} />;
  } else {
    body = (
      <ul className="lib-grid" data-testid="library-grid">
        <AnimatePresence initial={false} mode="popLayout">
          {list.jobs.map((job, i) => <LibraryCard key={job.id} job={job} i={i} collections={collections} canWrite={canWrite} onOpen={() => setOpen(job.id)} onStar={() => star(job)} />)}
        </AnimatePresence>
      </ul>
    );
  }

  return (
    <Page
      width="wide"
      className="lib-page"
      eyebrow="Create"
      title="Library"
      icon={<IconTile icon={LibraryIcon} size="lg" tone="ice" variant="solid" />}
      description="Everything you have made, from every studio, in one place. Pick many at once to tidy up."
      actions={canWrite ? <Button variant="outline" icon={<Plus size={15} />} onClick={() => setMaking(true)}>New collection</Button> : undefined}
    >
      <SelectionContext.Provider value={selection}>
        <div className={`lib st-root${selection.on ? ' lib-selmode' : ''}`}>
          <div className="lib-stats">
            <StatTile icon={Layers} tone="violet" label="Results" value={summary.data ? formatInt(summary.data.total) : '…'} sub={`${Object.keys(kindCounts).length} kinds`} />
            <StatTile icon={HardDrive} tone="ice" label="Space used" value={summary.data ? formatBytes(summary.data.bytes) : '…'} sub="Result files on the server" />
            <StatTile icon={Star} tone="gold" label="Favourites" value={summary.data ? formatInt(summary.data.favorites) : '…'} sub="Starred results" />
            <StatTile icon={FolderOpen} tone="orchid" label="Collections" value={summary.data ? formatInt(summary.data.collections) : '…'} sub={summary.data?.tags.length ? `${summary.data.tags.length} tags` : 'Albums of results'} />
          </div>
          <div className="lib-body">
            {side}
            <div className="lib-main">
              {current && (
                <div className="lib-hero">
                  <CollectionGlyph color={current.color} icon={current.icon} size={48} />
                  <div className="mp-grow" style={{ minWidth: 0 }}>
                    <h2 className="mp-truncate">{current.name}</h2>
                    <p>{current.count} {current.count === 1 ? 'result' : 'results'} · made {formatRelativeTime(ms(current.created_at))}</p>
                  </div>
                  {canWrite && (
                    <Menu label={`Actions for ${current.name}`} trigger={<IconButton label={`Actions for ${current.name}`} variant="ghost"><MoreHorizontal size={18} /></IconButton>} items={[
                      { id: 'share', label: 'Share this collection', hint: 'A link to a read-only page', icon: <Share2 size={15} />, onSelect: () => setSharing(current) },
                      { id: 'edit', label: 'Rename, colour and icon', icon: <PencilLine size={15} />, onSelect: () => setEditing(current) },
                      { id: 'delete', label: 'Delete this collection', hint: 'Its results stay in the library', icon: <Trash2 size={15} />, danger: true, onSelect: () => setDropping(current) },
                    ]} />
                  )}
                </div>
              )}
              <div className="lib-bar">
                <Input
                  size="sm"
                  className="lib-bar__search"
                  prefix={<Search size={14} aria-hidden />}
                  placeholder="Search prompts, names and tags"
                  aria-label="Search the library"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  suffix={draft ? <button type="button" className="st-clear" aria-label="Clear search" onClick={() => setDraft('')}><X size={13} /></button> : undefined}
                />
                {/* Library Brain (the workflow): the same words searched in descriptions and tags a model wrote about every result. */}
                <Link className="mp-btn mp-btn--sm" data-testid="library-brain-link" to={`/workflows/library-brain${draft.trim() ? `?q=${encodeURIComponent(draft.trim())}` : ''}`} title="Library Brain: find results by what is in them, not only by their prompts">
                  <Sparkles size={14} aria-hidden /> By description
                </Link>
                <Select size="sm" aria-label="When" value={filters.date} onChange={(v) => setFilters({ date: v as DatePreset })} options={DATE_PRESETS.map((d) => ({ value: d.value, label: d.label }))} />
                <Select size="sm" aria-label="State" value={filters.state} onChange={(v) => setFilters({ state: v as LibraryFilters['state'] })} options={STATES.map((s) => ({ value: s.value, label: s.label }))} />
                <Select size="sm" aria-label="Sort" value={filters.sort} onChange={(v) => setFilters({ sort: v as LibraryFilters['sort'] })} options={SORTS.map((s) => ({ value: s.value, label: s.label }))} />
                <OwnerToggle value={filters.owner} canSeeAll={owner.canSeeAll} onChange={(v) => setFilters({ owner: v })} />
                <SelectToggle selection={selection} disabled={list.jobs.length === 0} />
              </div>
              <div className="lib-kinds" role="group" aria-label="Kinds">
                {LIBRARY_KINDS.filter((k) => (kindCounts[k] ?? 0) > 0 || filters.kinds.includes(k)).map((k) => {
                  const on = filters.kinds.includes(k);
                  return (
                    <button key={k} type="button" aria-pressed={on} className={`lib-kind${on ? ' is-on' : ''}`} style={{ ['--lib-k' as string]: kindMeta[k].color }} onClick={() => setFilters({ kinds: on ? filters.kinds.filter((x) => x !== k) : [...filters.kinds, k] })}>
                      <KindIcon kind={k} size="xs" variant={on ? 'solid' : 'soft'} /> {kindMeta[k].label} <small className="mp-num">{formatInt(kindCounts[k] ?? 0)}</small>
                    </button>
                  );
                })}
                {filters.tag && <Badge tone="info" icon={<Tag size={11} />}>{filters.tag} <button type="button" className="st-clear" aria-label="Clear the tag filter" onClick={() => setFilters({ tag: null })}><X size={11} /></button></Badge>}
                <span className="mp-grow" />
                <span className="mp-dim mp-num" style={{ fontSize: 'var(--mp-text-sm)', alignSelf: 'center' }}>{list.loading ? 'Loading…' : `${formatInt(list.total)} shown by these filters`}</span>
              </div>
              {body}
              {list.jobs.length < list.total && (
                <div className="lib-more">
                  <Button variant="outline" loading={list.more} icon={<CalendarDays size={15} />} onClick={list.loadMore}>Show {Math.min(PAGE_SIZE, list.total - list.jobs.length)} more ({formatInt(list.total - list.jobs.length)} left)</Button>
                </div>
              )}
              <BulkBar items={list.jobs} selection={selection} canWrite={canWrite} inCollection={current} tagSuggestions={summary.data?.tags.map((t) => t.tag) ?? []} onDeleted={onDeleted} onUpdated={onUpdated} onChanged={onChanged} />
            </div>
          </div>
        </div>
      </SelectionContext.Provider>

      <Drawer open={!!opened} onClose={() => setOpen(null)} width={520} title={opened ? <span className="lib-dtitle"><KindIcon kind={opened.kind} size="sm" /> {kindMeta[opened.kind].label}</span> : 'Result'}>
        {opened && (
          <>
            <nav className="lib-browse" aria-label="Browse the results" data-testid="library-browse">
              <IconButton label="Previous result" size="sm" variant="ghost" disabled={order.indexOf(opened.id) <= 0} onClick={() => step(-1)}><ChevronLeft size={16} /></IconButton>
              <span className="lib-browse__pos mp-num" aria-live="polite">{positionLabel(order, opened.id, list.total)}</span>
              <IconButton label="Next result" size="sm" variant="ghost" loading={list.more && wantNext.current === opened.id} disabled={'stay' in stepIn(order, opened.id, 1, list.total)} onClick={() => step(1)}><ChevronRight size={16} /></IconButton>
              <span className="lib-browse__hint mp-dim" aria-hidden><Kbd>←</Kbd><Kbd>→</Kbd></span>
              {isPicture(opened) && <Button size="sm" variant="outline" icon={<Expand size={14} />} data-testid="library-fullscreen" onClick={() => viewFull(opened.id)}>Full screen</Button>}
            </nav>
            <Details key={opened.id} job={opened} collections={collections} canWrite={canWrite} onUpdated={onUpdated} onDeleted={onDeleted} suggestions={summary.data?.tags.map((t) => t.tag) ?? []} />
          </>
        )}
      </Drawer>
      <Lightbox jobs={pictures} id={viewing} onChange={onViewer} actions={viewerActions} tools={false} />
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        danger
        title={`Delete ${deleting ? titleOf(deleting) : ''}?`}
        description="It and its files are removed from the server. This cannot be undone."
        confirmLabel="Delete"
        onConfirm={async () => {
          const job = deleting;
          if (!job) return;
          try {
            const r = await api.media.bulkDelete([job.id], { cancelActive: true });
            if (r.deleted.length) {
              if (viewing === job.id) {
                const i = pictures.findIndex((p) => p.id === job.id);
                setViewing(pictures[i + 1]?.id ?? pictures[i - 1]?.id ?? null);
              }
              onDeleted(r.deleted);
              toast.toast({ tone: 'ok', title: 'Deleted', description: titleOf(job) });
            } else toast.toast({ tone: 'warn', title: 'Not deleted', description: 'It was already gone.' });
          } catch (e) {
            toast.toast({ tone: 'danger', title: 'Could not delete', description: errorText(e) });
          }
        }}
      />
      {sharing && <ShareDialog open target={{ type: 'collection', id: sharing.id, title: sharing.name }} onClose={() => setSharing(null)} />}
      <CollectionDialog open={making || !!editing} editing={editing} onClose={() => { setMaking(false); setEditing(null); }} onSaved={(c) => { refreshCounts(); if (!editing) setFilters({ collection: c.id, favorites: false }); }} />
      <ConfirmDialog
        open={!!dropping}
        onClose={() => setDropping(null)}
        danger
        title={`Delete the collection ${dropping?.name ?? ''}?`}
        description="Only the collection goes. The results in it stay in the library."
        confirmLabel="Delete collection"
        onConfirm={async () => {
          if (!dropping) return;
          try {
            await api.media.collections.remove(dropping.id);
            setFilters({ collection: null });
            refreshCounts();
            toast.toast({ tone: 'ok', title: `Deleted ${dropping.name}` });
          } catch (e) {
            toast.toast({ tone: 'danger', title: 'Could not delete the collection', description: errorText(e) });
          }
        }}
      />
    </Page>
  );
}

/** The picture of a result without a thumbnail (sounds, songs, voices, unsnapped models): its kind, big, on a glow. */
function KindPoster({ kind }: { kind: JobKind }) {
  return (
    <span className="lib-poster" aria-hidden>
      <KindIcon kind={kind} size="xl" variant="solid" />
    </span>
  );
}

function LibraryCard({ job, i, collections, canWrite, onOpen, onStar }: { job: LibraryJob; i: number; collections: Collection[]; canWrite: boolean; onOpen(): void; onStar(): void }) {
  const title = titleOf(job);
  // A song shows its cover art (docs/MUSIC.md "Cover art") instead of its waveform when it has one.
  const cover = job.kind === 'music' ? (job as unknown as { cover?: { url?: string | null } }).cover : undefined;
  const thumb = cover?.url ? `${cover.url}&size=512` : job.has_thumb ? (job.thumb_url ?? null) : null;
  const inCols = collections.filter((c) => job.collections?.includes(c.id));
  return (
    <motion.li
      layout
      data-testid="gallery-item"
      data-job-id={job.id}
      data-kind={job.kind}
      data-state={job.state}
      className="lib-card"
      style={{ ['--lib-k' as string]: kindMeta[job.kind].color }}
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0, transition: { delay: Math.min(i, 16) * 0.025, duration: 0.28 } }}
      exit={{ opacity: 0, scale: 0.9 }}
    >
      <SelectMark id={job.id} title={title} />
      <button type="button" className="lib-card__open" onClick={onOpen} aria-label={`Open ${title}`}>
        <span className="lib-card__pic">
          {thumb ? <AuthImg src={thumb} alt="" loading="lazy" draggable={false} fallback={<KindPoster kind={job.kind} />} /> : <KindPoster kind={job.kind} />}
          <span className="lib-card__kind"><KindIcon kind={job.kind} size="sm" variant="solid" label={kindMeta[job.kind].label} /></span>
          {job.state !== 'succeeded' && (
            <span className="lib-card__state"><JobStateTag state={job.state} size="sm">{job.state === 'failed' ? 'Failed' : job.state === 'cancelled' ? 'Cancelled' : 'Running'}</JobStateTag></span>
          )}
        </span>
      </button>
      {(canWrite || job.favorite) && (
        <button type="button" className={`lib-card__star${job.favorite ? ' is-on' : ''}`} disabled={!canWrite} aria-pressed={job.favorite} aria-label={job.favorite ? `Remove ${title} from favourites` : `Add ${title} to favourites`} onClick={onStar}>
          <Star size={14} fill={job.favorite ? 'currentColor' : 'none'} aria-hidden />
        </button>
      )}
      <div className="lib-card__info">
        <b className="mp-truncate">{title}</b>
        <small className="lib-card__meta mp-num">
          <span>{formatRelativeTime(ms(job.created_at))}</span>
          {job.files.length > 0 && <span><HardDrive size={11} aria-hidden /> {formatBytes(job.files.reduce((s, f) => s + (f.bytes ?? 0), 0))}</span>}
        </small>
        {(inCols.length > 0 || (job.tags?.length ?? 0) > 0) && (
          <div className="lib-card__tags">
            {inCols.length > 0 && <span className="lib-card__cols">{inCols.slice(0, 3).map((c) => <CollectionGlyph key={c.id} color={c.color} icon={c.icon} size={16} />)}</span>}
            {job.tags?.slice(0, 3).map((t) => <span key={t}><Tag size={9} aria-hidden /> {t}</span>)}
          </div>
        )}
      </div>
    </motion.li>
  );
}

function Details({ job, collections, canWrite, suggestions, onUpdated, onDeleted }: { job: LibraryJob; collections: Collection[]; canWrite: boolean; suggestions: string[]; onUpdated(jobs: LibraryJob[]): void; onDeleted(ids: string[]): void }) {
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const files = filesOf(job);
  const tags = job.tags ?? [];
  const setTags = (next: string[]) => {
    const add = next.filter((t) => !tags.includes(t));
    const remove = tags.filter((t) => !next.includes(t));
    if (!add.length && !remove.length) return;
    api.media.bulkUpdate({ ids: [job.id], add_tags: add, remove_tags: remove }).then((r) => onUpdated(r.jobs), (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not change the tags', description: errorText(e) }));
  };
  const toggleCollection = (c: Collection, on: boolean) => {
    (on ? api.media.collections.add(c.id, [job.id]) : api.media.collections.take(c.id, [job.id])).then(
      () => {
        onUpdated([{ ...job, collections: on ? [...(job.collections ?? []), c.id] : (job.collections ?? []).filter((x) => x !== c.id) }]);
      },
      (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not change the collection', description: errorText(e) }),
    );
  };
  return (
    <div className="lib-drawer st-root">
      <div className="lib-drawer__pic"><JobPreview job={job} /></div>
      <div>
        <h3 style={{ margin: 0 }} className="mp-truncate">{titleOf(job)}</h3>
        <small className="mp-dim lib-drawer__meta"><Cpu size={12} aria-hidden /> {job.model} · {formatDateTime(ms(job.created_at))}{job.files.length ? ` · ${formatBytes(job.files.reduce((s, f) => s + (f.bytes ?? 0), 0))}` : ''}</small>
      </div>
      {promptOf(job) && <p className="lib-drawer__prompt">{promptOf(job)}</p>}
      {job.state === 'failed' && job.error && <p className="lib-confirm__warn"><AlertTriangle size={14} aria-hidden /> {job.error.message}</p>}
      <div className="lib-drawer__acts">
        {files[0] && <Button variant="primary" icon={<Download size={15} />} onClick={() => void downloadFile(files[0]!.url, titleOf(job), files[0]!.ext).catch((e: unknown) => toast.toast({ tone: 'danger', title: 'Download failed', description: errorText(e) }))}>Download</Button>}
        <Link to={`/studio/${TAB_OF[job.kind]}?job=${encodeURIComponent(job.id)}`}><Button variant="outline" icon={<ArrowUpRight size={15} />}>Open in the Studio</Button></Link>
        {canWrite && job.state === 'succeeded' && (SHARE_JOB_KINDS as readonly string[]).includes(job.kind) && <ShareButton target={{ type: 'job', id: job.id, title: titleOf(job) }} />}
        {canWrite && <Button variant="danger" icon={<Trash2 size={15} />} onClick={() => setConfirm(true)}>Delete</Button>}
      </div>
      {canWrite && (
        <Field label="Tags" hint="Short words to find it by later. Press Enter after each one.">
          <ChipInput value={tags} onChange={setTags} placeholder="Add a tag" validate={(v) => v.length <= 40} suggestions={suggestions} aria-label="Tags" />
        </Field>
      )}
      {canWrite && collections.length > 0 && (
        <Field label="In collections">
          <div className="lib-drawer__cols">
            {collections.map((c) => (
              <Checkbox key={c.id} checked={job.collections?.includes(c.id) ?? false} onChange={(on) => toggleCollection(c, on)} label={<span className="lib-dtitle" style={{ gap: 8 }}><CollectionGlyph color={c.color} icon={c.icon} size={20} /> {c.name}</span>} />
            ))}
          </div>
        </Field>
      )}
      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        danger
        title={`Delete ${titleOf(job)}?`}
        description="It and its files are removed from the server. This cannot be undone."
        confirmLabel="Delete"
        onConfirm={async () => {
          try {
            const r = await api.media.bulkDelete([job.id], { cancelActive: true });
            if (r.deleted.length) {
              onDeleted(r.deleted);
              toast.toast({ tone: 'ok', title: 'Deleted', description: titleOf(job) });
            } else toast.toast({ tone: 'warn', title: 'Not deleted', description: r.busy.length ? 'It is still running.' : 'It was already gone.' });
          } catch (e) {
            toast.toast({ tone: 'danger', title: 'Could not delete', description: errorText(e) });
          }
        }}
      />
    </div>
  );
}
