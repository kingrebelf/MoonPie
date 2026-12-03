/**
 * Library Brain (docs/LIBRARY-BRAIN.md): search the Library by describing what you are after. Shows what the indexer
 * has looked at, the tags it added, results from every studio with the reason each one matched, and its suggestions
 * (collections, near-duplicates, the weekly reel). Everything it wrote can be edited or removed here.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { BrainCircuit, Check, Clapperboard, Copy, Eye, EyeOff, FolderPlus, Library, PencilLine, RefreshCw, Search, Sparkles, Tag, Trash2, X } from 'lucide-react';
import {
  Badge, Button, Callout, ConfirmDialog, Dialog, Drawer, EmptyState, IconButton, Input, KindIcon, Menu, Skeleton, Spinner, Switch, Textarea, Tooltip, formatRelativeTime, kindMeta, useToast,
} from '@moonpie/ui';
import type { BrainItem, BrainResult, BrainSuggestions } from '@moonpie/shared';
import { invalidateQueries, useQuery } from '../../../api';
import type { JobKind, LibraryJob } from '../../../api';
import { brain } from '../../../api/endpoints/brain';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { AuthImg, useBlobUrl } from '../../studio/blobs';
import { JobPreview } from '../../studio/media';
import { errorText, promptOf, titleOf } from '../../studio/util';
import '../../studio/studio.css';
import '../../library/library.css';
import { EXAMPLES, progressPercent, progressText, resultLine, stateText, whyTone } from './logic';
import './brain.css';

const asJob = (job: BrainResult['job']): LibraryJob => job as unknown as LibraryJob;

function Thumb({ job }: { job: LibraryJob }) {
  const cover = job.kind === 'music' ? (job as unknown as { cover?: { url?: string | null } }).cover : undefined;
  const thumb = cover?.url ? `${cover.url}&size=512` : job.has_thumb ? (job.thumb_url ?? null) : null;
  const poster = <span className="lib-poster" aria-hidden><KindIcon kind={job.kind} size="xl" variant="solid" /></span>;
  return thumb ? <AuthImg src={thumb} alt="" loading="lazy" draggable={false} fallback={poster} /> : poster;
}

function ResultCard({ result, onOpen }: { result: BrainResult; onOpen(): void }) {
  const job = asJob(result.job);
  const title = titleOf(job);
  return (
    <li className="lib-card lb-card" data-testid="brain-result" data-job-id={job.id} data-kind={job.kind} style={{ ['--lib-k' as string]: kindMeta[job.kind].color }}>
      <button type="button" className="lib-card__open" onClick={onOpen} aria-label={`Open ${title}`}>
        <span className="lib-card__pic">
          <Thumb job={job} />
          <span className="lib-card__kind"><KindIcon kind={job.kind} size="sm" variant="solid" label={kindMeta[job.kind].label} /></span>
        </span>
      </button>
      <div className="lib-card__info">
        <b className="mp-truncate">{title}</b>
        <small className="lb-card__why"><Badge size="sm" tone={whyTone(result.why.kind)}>{result.why.text}</Badge></small>
      </div>
    </li>
  );
}

function ReelPlayer() {
  const media = useBlobUrl(brain.reelVideoUrl);
  if (media.error) return <p className="lb-note">The reel could not be loaded. {errorText(media.error)}</p>;
  if (!media.src) return <Skeleton height={300} radius={14} />;
  // The mock server has no video encoder and answers with a picture.
  if (media.blob?.type.startsWith('image/')) return <img className="lb-reel" src={media.src} alt="Your reel" />;
  // eslint-disable-next-line jsx-a11y/media-has-caption
  return <video className="lb-reel" src={media.src} controls autoPlay playsInline />;
}

function Details({ id, job, canWrite, onSearch, onOpen, onChanged }: { id: string; job: LibraryJob | null; canWrite: boolean; onSearch(q: string): void; onOpen(result: BrainResult): void; onChanged(): void }) {
  const toast = useToast();
  const item = useQuery(['brain-item', id], (signal) => brain.item(id, { signal }));
  const similar = useQuery(['brain-similar', id], (signal) => brain.similar(id, { signal }));
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setEditing(false), [id]);
  const data = item.data;
  const act = async (work: () => Promise<BrainItem>, failed: string): Promise<void> => {
    setBusy(true);
    try {
      await work();
      invalidateQueries('brain-item');
      invalidateQueries('brain-similar');
      onChanged();
    } catch (e) {
      toast.error(failed, errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="lb-drawer st-root">
      {job && <div className="lib-drawer__pic"><JobPreview job={job} /></div>}
      {job && <h3 className="lb-drawer__title">{titleOf(job)}</h3>}
      {job && promptOf(job) && promptOf(job) !== titleOf(job) && <p className="lb-drawer__prompt">{promptOf(job)}</p>}

      <section className="lb-block" aria-label="What it wrote">
        <header>
          <span className="mp-eyebrow">{data?.description_by === 'you' ? 'Your description' : 'What it wrote'}</span>
          {data && <small className="mp-dim">{data.state === 'looked' ? `${data.source === 'picture' ? 'seen in the picture' : data.source === 'frames' ? 'seen in video frames' : data.source === 'preview' ? 'seen in its preview' : data.source === 'words' ? 'read from its words' : 'from its prompt'}${data.model ? ` · ${data.model}` : ''}` : data.state === 'failed' ? 'it could not be looked at' : 'not looked at yet'}</small>}
        </header>
        {item.loading && !data && <Skeleton height={52} radius={10} />}
        {data && !editing && (
          <>
            {data.description ? <p className="lb-desc" data-testid="brain-description">“{data.description}”</p> : <p className="lb-note">{data.state === 'waiting' ? 'The indexer has not reached this result yet. It works when the model is idle.' : data.state === 'failed' ? (data.error ?? 'The model gave no description.') : 'No description.'}</p>}
            {canWrite && (
              <div className="lb-block__acts">
                <Button size="sm" variant="ghost" icon={<PencilLine size={14} />} onClick={() => { setDraft(data.description); setEditing(true); }}>{data.description ? 'Edit' : 'Write one'}</Button>
                {data.description && <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={busy} onClick={() => void act(() => brain.clearDescription(id), 'The description was not deleted')}>Delete</Button>}
                <Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} loading={busy} onClick={() => void act(() => brain.look(id), 'It could not be looked at')}>{data.state === 'looked' ? 'Look again' : 'Look now'}</Button>
              </div>
            )}
          </>
        )}
        {data && editing && (
          <>
            <Textarea rows={3} value={draft} maxLength={1000} onChange={(e) => setDraft(e.target.value)} aria-label="Description" />
            <div className="lb-block__acts">
              <Button size="sm" variant="primary" disabled={busy} onClick={() => void act(() => brain.describe(id, draft), 'The description was not saved').then(() => setEditing(false))}>Save</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
              <small className="mp-dim">A description you write is never overwritten.</small>
            </div>
          </>
        )}
      </section>

      {data && (data.auto_tags.length > 0 || (job?.tags?.length ?? 0) > 0) && (
        <section className="lb-block" aria-label="Tags">
          {data.auto_tags.length > 0 && (
            <>
              <header><span className="mp-eyebrow">Tags it added</span><small className="mp-dim">keep one to make it yours, or remove it</small></header>
              <ul className="lb-tags">
                {data.auto_tags.map((tag) => (
                  <li key={tag} className="lb-tag lb-tag--auto">
                    <button type="button" className="lb-tag__name" onClick={() => onSearch(tag)}><Sparkles size={11} aria-hidden /> {tag}</button>
                    {canWrite && <Tooltip content="Keep as one of my tags"><button type="button" aria-label={`Keep the tag ${tag}`} disabled={busy} onClick={() => void act(() => brain.keepTag(id, tag), 'The tag was not kept')}><Check size={12} /></button></Tooltip>}
                    {canWrite && <Tooltip content="Remove (it will not be added again)"><button type="button" aria-label={`Remove the tag ${tag}`} disabled={busy} onClick={() => void act(() => brain.removeTag(id, tag), 'The tag was not removed')}><X size={12} /></button></Tooltip>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {(job?.tags?.length ?? 0) > 0 && (
            <>
              <header><span className="mp-eyebrow">Your tags</span><small className="mp-dim">never changed by the indexer</small></header>
              <ul className="lb-tags">{job?.tags?.map((tag) => <li key={tag} className="lb-tag"><button type="button" className="lb-tag__name" onClick={() => onSearch(tag)}><Tag size={11} aria-hidden /> {tag}</button></li>)}</ul>
            </>
          )}
        </section>
      )}
      {data?.heard && (
        <section className="lb-block" aria-label="Its words">
          <header><span className="mp-eyebrow">Its words</span></header>
          <p className="lb-note">{data.heard}</p>
        </section>
      )}

      <section className="lb-block" aria-label="More like this">
        <header><span className="mp-eyebrow">More like this</span>{similar.data?.mode === 'meaning' && <small className="mp-dim">by meaning</small>}</header>
        {similar.loading && !similar.data && <Skeleton height={70} radius={10} />}
        {similar.data && similar.data.results.length === 0 && <p className="lb-note">Nothing alike yet. It finds more as more of your Library is looked at.</p>}
        <ul className="lb-similar">
          {similar.data?.results.slice(0, 8).map((r) => (
            <li key={r.job.id}>
              <button type="button" onClick={() => onOpen(r)} title={titleOf(asJob(r.job))} data-testid="brain-similar">
                <span className="lb-similar__pic"><Thumb job={asJob(r.job)} /></span>
                <small className="mp-truncate">{titleOf(asJob(r.job))}</small>
              </button>
            </li>
          ))}
        </ul>
      </section>
      <div className="lb-block__acts">
        <Link className="mp-btn mp-btn--sm" to={`/library?q=${encodeURIComponent(job ? titleOf(job).slice(0, 40) : '')}`}><Library size={14} aria-hidden /> Open in the Library</Link>
      </div>
    </div>
  );
}

function Suggestions({ data, canWrite, onChanged, onOpenJob }: { data: BrainSuggestions; canWrite: boolean; onChanged(): void; onOpenJob(job: LibraryJob): void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [dupes, setDupes] = useState(false);
  const [reelOpen, setReelOpen] = useState(false);
  const reel = useQuery(['brain-reel'], (signal) => brain.reel({ signal }), { refreshMs: data.reel.state === 'making' ? 1500 : 0 });
  const live = reel.data ?? data.reel;
  const run = async (key: string, work: () => Promise<unknown>, failed: string, done?: string): Promise<void> => {
    setBusy(key);
    try {
      await work();
      if (done) toast.ok(done);
      onChanged();
    } catch (e) {
      toast.error(failed, errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const nothing = data.collections.length === 0 && data.duplicates.length === 0 && live.available < 2 && live.state === 'none';
  return (
    <section className="lb-panel" aria-label="Suggestions">
      <header className="lb-panel__head"><h2><Sparkles size={15} aria-hidden /> Suggested</h2></header>
      {nothing && <p className="lb-note">Suggestions appear as tags build up: collections to make, pictures that look the same, a reel of what you starred.</p>}
      <ul className="lb-suggest">
        {data.collections.map((c) => (
          <li key={c.key} data-testid="brain-suggest-collection">
            <FolderPlus size={15} aria-hidden />
            <span><b>Collection “{c.name}”</b><small>{c.count} results tagged {c.tag}</small></span>
            {canWrite && <Button size="sm" loading={busy === c.key} onClick={() => void run(c.key, () => brain.acceptCollection(c.tag), 'The collection was not made', `Collection “${c.name}” made`)}>Make</Button>}
            <IconButton size="sm" variant="ghost" label={`Dismiss the suggestion ${c.name}`} onClick={() => void run(c.key, () => brain.dismiss(c.key), 'It could not be dismissed')}><X size={14} /></IconButton>
          </li>
        ))}
        {data.duplicates.length > 0 && (
          <li data-testid="brain-suggest-duplicates">
            <Copy size={15} aria-hidden />
            <span><b>{data.duplicate_count} near-{data.duplicate_count === 1 ? 'duplicate' : 'duplicates'}</b><small>pictures that look the same</small></span>
            <Button size="sm" onClick={() => setDupes(true)}>Review</Button>
          </li>
        )}
        {(live.available >= 2 || live.state !== 'none') && (
          <li data-testid="brain-suggest-reel">
            <Clapperboard size={15} aria-hidden />
            <span>
              <b>{live.state === 'ready' ? 'Your reel is ready' : live.state === 'making' ? 'Cutting your reel…' : 'A reel of what you starred'}</b>
              <small>{live.state === 'ready' ? `${live.items} results, ${Math.round(live.seconds ?? 0)} s, made ${formatRelativeTime((live.made_at ?? 0) * 1000)}` : live.state === 'failed' ? (live.error ?? 'It could not be made') : `${live.available} starred pictures and videos, with a tune`}</small>
            </span>
            {live.state === 'making' ? <Spinner size={16} /> : (
              <>
                {live.state === 'ready' && <Button size="sm" variant="primary" onClick={() => setReelOpen(true)}>Watch</Button>}
                {canWrite && live.available >= 2 && <Button size="sm" loading={busy === 'reel'} onClick={() => void run('reel', async () => { await brain.makeReel(); invalidateQueries('brain-reel'); }, 'The reel could not be started')}>{live.state === 'ready' ? 'Cut a new one' : 'Cut it'}</Button>}
              </>
            )}
          </li>
        )}
      </ul>
      <Dialog open={dupes} onClose={() => setDupes(false)} width={760} title="Pictures that look the same" description="Each row is one picture kept more than once. Open one to look closer or to delete it in the Library; dismiss a row if they are meant to be separate.">
        <div className="lb-dupes">
          {data.duplicates.map((group) => (
            <div key={group.key} className="lb-dupes__row">
              <ul>
                {group.jobs.map((raw) => {
                  const job = raw as unknown as LibraryJob;
                  return (
                    <li key={job.id}>
                      <button type="button" onClick={() => { setDupes(false); onOpenJob(job); }}>
                        <span className="lb-similar__pic"><Thumb job={job} /></span>
                        <small className="mp-truncate">{titleOf(job)}</small>
                        <small className="mp-dim">{kindMeta[job.kind].label} · {formatRelativeTime(job.created_at * 1000)}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
              <Button size="sm" variant="ghost" onClick={() => void run(group.key, () => brain.dismiss(group.key), 'It could not be dismissed')}>Not duplicates</Button>
            </div>
          ))}
          {data.duplicates.length === 0 && <p className="lb-note">Nothing left to review.</p>}
        </div>
      </Dialog>
      <Dialog open={reelOpen} onClose={() => setReelOpen(false)} width={900} title="Your reel" description="Cut from your starred results on this server.">
        {reelOpen && <ReelPlayer />}
      </Dialog>
    </section>
  );
}

export default function LibraryBrainPage() {
  const { has } = useAuth();
  const toast = useToast();
  const canUse = has('images') || has('sound') || has('video') || has('3d') || has('voice') || has('avatar');
  const [search, setSearch] = useSearchParams();
  const q = search.get('q') ?? '';
  const kind = search.get('kind') ?? '';
  const [draft, setDraft] = useState(q);
  const [open, setOpen] = useState<{ id: string; job: LibraryJob | null } | null>(null);
  const [forgetting, setForgetting] = useState(false);

  const status = useQuery(['brain-status'], (signal) => brain.status({ signal }), { enabled: canUse, refreshMs: 4000 });
  const found = useQuery(['brain-search', q, kind], (signal) => brain.search({ q, ...(kind ? { kind } : {}), limit: 60 }, { signal }), { enabled: canUse && q.trim().length > 0 });
  const suggestions = useQuery(['brain-suggestions'], (signal) => brain.suggestions({ signal }), { enabled: canUse && status.data?.enabled === true });

  const go = (next: string, nextKind = ''): void => {
    setDraft(next);
    setSearch((prev) => {
      const params = new URLSearchParams(prev);
      if (next.trim()) params.set('q', next.trim());
      else params.delete('q');
      if (nextKind) params.set('kind', nextKind);
      else params.delete('kind');
      return params;
    }, { replace: true });
  };
  // Typing searches after a short pause.
  useEffect(() => {
    const timer = setTimeout(() => { if (draft.trim() !== q) go(draft, kind); }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const refresh = (): void => {
    invalidateQueries('brain-status');
    invalidateQueries('brain-search');
    invalidateQueries('brain-suggestions');
  };
  const setMine = async (mine: boolean): Promise<void> => {
    try {
      await brain.prefs({ mine });
      refresh();
      toast.ok(mine ? 'The indexer may look at your results again' : 'The indexer will not look at your results');
    } catch (e) {
      toast.error('That could not be changed', errorText(e));
    }
  };
  const setWeekly = async (weekly: boolean): Promise<void> => {
    try {
      await brain.prefs({ weekly_reel: weekly });
      refresh();
    } catch (e) {
      toast.error('That could not be changed', errorText(e));
    }
  };
  const forget = async (): Promise<void> => {
    try {
      const { forgotten } = await brain.forget();
      refresh();
      toast.ok(`Forgot what it wrote about ${forgotten} ${forgotten === 1 ? 'result' : 'results'}`, 'Descriptions you wrote yourself were kept.');
    } catch (e) {
      toast.error('It could not be forgotten', errorText(e));
    }
  };

  const s = status.data;
  const results = found.data?.results ?? [];
  const kindsFound = useMemo(() => Object.entries(found.data?.kinds ?? {}).sort((a, b) => b[1] - a[1]) as [JobKind, number][], [found.data]);

  if (!canUse) {
    return (
      <Page title="Library Brain" icon={<BrainCircuit size={20} />}>
        <EmptyState icon={BrainCircuit} title="Your account has no Library" description="Library Brain searches what you made in the studios. Ask the owner of this server for a studio permission." />
      </Page>
    );
  }

  return (
    <Page
      title="Library Brain" icon={<BrainCircuit size={20} />} width="wide"
      description="Find anything you ever made by describing it. In idle moments a model looks at your Library and learns what is in it."
      actions={s && (
        <div className="lb-status" data-testid="brain-status" data-state={s.state}>
          <span className="lb-status__bar" aria-hidden><span style={{ width: `${progressPercent(s)}%` }} /></span>
          <span className="lb-status__text"><b className="mp-num">{progressText(s)}</b><small>{stateText(s)}</small></span>
          <Menu
            label="Library Brain options"
            trigger={<IconButton size="sm" variant="ghost" label="Library Brain options">{s.mine ? <Eye size={16} /> : <EyeOff size={16} />}</IconButton>}
            items={[
              { id: 'again', label: 'Check for new results', onSelect: refresh },
              { id: 'forget', label: 'Forget what it wrote about my results…', danger: true, onSelect: () => setForgetting(true) },
            ]}
          />
        </div>
      )}
    >
      {s && !s.enabled && <Callout tone="warn" title="Library Brain is off on this server">{s.note} The owner can turn it on in Settings, under Generators.</Callout>}
      <div className="lb-layout">
        <aside className="lb-side">
          <section className="lb-panel" aria-label="Tags it added">
            <header className="lb-panel__head"><h2><Tag size={15} aria-hidden /> Tags it added</h2></header>
            {status.loading && !s && <Skeleton height={140} radius={10} />}
            {s && s.tags.length === 0 && <p className="lb-note">{s.mine ? 'None yet. Tags appear as your results are looked at.' : 'Looking is off for your results.'}</p>}
            <ul className="lb-taglist" data-testid="brain-tags">
              {s?.tags.slice(0, 24).map((t) => (
                <li key={t.tag}>
                  <button type="button" className={clsx(q.toLowerCase() === t.tag && 'is-on')} onClick={() => go(t.tag)}>
                    <span>{t.tag}</span><b className="mp-num">{t.count}</b>
                  </button>
                </li>
              ))}
            </ul>
          </section>
          {suggestions.data && <Suggestions data={suggestions.data} canWrite onChanged={refresh} onOpenJob={(job) => setOpen({ id: job.id, job })} />}
          {s?.enabled && (
            <section className="lb-panel" aria-label="Your privacy">
              <header className="lb-panel__head"><h2><Eye size={15} aria-hidden /> Yours to switch off</h2></header>
              <Switch checked={s.mine} onChange={(on) => void setMine(on)} label="Let the model look at my results" description="It all stays on this server. Off: only your prompts, names, words and tags are searched." />
              <Switch checked={s.weekly_reel} onChange={(on) => void setWeekly(on)} label="Cut a reel of my starred results each week" />
              <p className="lb-note">{s.note}{s.model ? ` Model: ${s.model}${s.model_loaded ? ' (in memory)' : ' (not loaded)'}.` : ''} Incognito results are never looked at.</p>
            </section>
          )}
        </aside>

        <div className="lb-main">
          <div className="lb-search">
            <Search size={18} aria-hidden />
            <Input
              data-testid="brain-search" value={draft} placeholder="Describe what you are looking for: “blue robot with a watering can”" aria-label="Describe what you are looking for"
              onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') go(draft, kind); }}
            />
            {draft && <IconButton size="sm" variant="ghost" label="Clear the search" onClick={() => go('')}><X size={16} /></IconButton>}
          </div>
          {!q && (
            <div className="lb-hero">
              <p>Results come from every studio at once: pictures, cut-outs, 3D, video, songs, sounds and speech. Not just from prompts that happen to contain the words.</p>
              <div className="lb-examples">
                <span className="mp-dim">Try</span>
                {EXAMPLES.map((example) => <button key={example} type="button" className="lb-chip" onClick={() => go(example)}>{example}</button>)}
              </div>
            </div>
          )}
          {q && (
            <div className="lb-found" aria-live="polite">
              <b data-testid="brain-count">{found.data ? resultLine(found.data) : 'Searching…'}</b>
              {kindsFound.length > 1 && (
                <span className="lb-found__kinds">
                  <button type="button" className={clsx('lb-chip', !kind && 'is-on')} onClick={() => go(q)}>All</button>
                  {kindsFound.map(([k, n]) => <button key={k} type="button" className={clsx('lb-chip', kind === k && 'is-on')} onClick={() => go(q, k)}>{kindMeta[k]?.label ?? k} <b className="mp-num">{n}</b></button>)}
                </span>
              )}
              {kind && kindsFound.length <= 1 && <button type="button" className="lb-chip is-on" onClick={() => go(q)}>{kindMeta[kind as JobKind]?.label ?? kind} <X size={12} aria-hidden /></button>}
            </div>
          )}
          {q && found.loading && !found.data && <ul className="lib-grid">{Array.from({ length: 8 }, (_, i) => <li key={i}><Skeleton height={210} radius={16} /></li>)}</ul>}
          {q && found.error && <Callout tone="danger" title="The search failed">{errorText(found.error)}</Callout>}
          {q && found.data && results.length === 0 && (
            <EmptyState
              icon={Search} title="Nothing matches that yet"
              description={s && s.looked < s.total ? `${s.total - s.looked} of your results have not been looked at yet; they are found by their prompts and names for now.` : 'Try other words, or fewer of them.'}
            />
          )}
          {results.length > 0 && (
            <ul className="lib-grid" data-testid="brain-results">
              {results.map((r) => <ResultCard key={r.job.id} result={r} onOpen={() => setOpen({ id: r.job.id, job: asJob(r.job) })} />)}
            </ul>
          )}
        </div>
      </div>

      <Drawer open={open !== null} onClose={() => setOpen(null)} width={520} title={open?.job ? <span className="lib-dtitle"><KindIcon kind={open.job.kind} size="sm" /> {kindMeta[open.job.kind].label}</span> : 'Result'}>
        {open && <Details id={open.id} job={open.job} canWrite onSearch={(tag) => { setOpen(null); go(tag); }} onOpen={(r) => setOpen({ id: r.job.id, job: asJob(r.job) })} onChanged={refresh} />}
      </Drawer>
      <ConfirmDialog
        open={forgetting} onClose={() => setForgetting(false)} danger confirmLabel="Forget it" title="Forget what it wrote?"
        description="Every description and tag the indexer wrote about your results is deleted. Your own tags and the descriptions you wrote stay. If looking is still on, it will look at them again later."
        onConfirm={() => { setForgetting(false); void forget(); }}
      />
    </Page>
  );
}
