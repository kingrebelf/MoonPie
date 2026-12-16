import { aboutGpuTime } from '@moonpie/shared';
import type { MoonlightJobKind } from '@moonpie/shared';
import { moonlightApi, tonight, wishLabel } from '../workflows/moonlight-shift/api';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { LayoutGroup, motion } from 'motion/react';
import { EyeOff, Lock, Plus, X } from 'lucide-react';
import { Button, ConfirmDialog, Dialog, EmptyState, Field, IconButton, Input, KindBadge, NotFoundCrater, Tooltip, kindMeta, useModal, useToast } from '@moonpie/ui';
import { api, invalidateQueries, setActiveIncognito, useQuery } from '../../api';
import type { JobKind, RerunRequest, Scope } from '../../api';
import { AvatarPanel } from './AvatarPanel';
import { DecisionsPanel } from './DecisionsPanel';
import { TrainingPanel } from './TrainingPanel';
import { Gallery } from './Gallery';
import { IncognitoBar } from './IncognitoBar';
import { useOwnerView } from '../../app/ownerView';
import { OwnerToggle } from '../../components/OwnerToggle';
import { StudioIncognito, noteIncognitoResults, useStudioIncognito } from './incognito';
import { JobDrawer } from './JobDrawer';
import { JobQueue } from './JobQueue';
import { Lightbox } from './Lightbox';
import { ImageEditor } from './ImageEditor';
import { AsciiArt } from './AsciiArt';
import { VoiceStudioForm, VoiceTakes } from './voice';
import { useVideoExtend } from './videoExtend';
import { StudioForm } from './forms';
import type { Estimate, FormCtx, Handoff } from './forms';
import { KINDS, TAB_OF } from './kinds';
import type { StudioKind, StudioTabId } from './kinds';
import { PAGE, useStudioJobs } from './useStudioJobs';
import { SEND_TARGETS, pictureFileName, rerunFallsBack } from './sendTo';
import type { SendTarget } from './sendTo';
import { errorText, isActive, requestOf, shortEta, submitJob, titleOf } from './util';
import type { Body, Job } from './util';
import { useStableList } from './stableList';
import { StudioTranslate } from './translate';
import { WorkflowDialogs } from '../workflows/media-dialogs';
import { setWorkflowHost } from '../workflows/media-host';
import { MixerDialog } from './music-mixer';
import { useStudioActions } from './useStudioActions';
import './studio.css';

/** What the Studio needs from whatever hosts it: the app shell with its router and session, or the focused entry. */
export interface StudioHost {
  /** Tabs that exist here, in order. The focused entry has one. */
  tabs: readonly StudioTabId[];
  /** Does the caller hold this scope? The server asks for a tab's scope on every one of its routes. */
  has(scope: Scope): boolean;
  /** Words for "you lack the scope", e.g. "your role" or "this API key". */
  who: string;
  goTab(id: StudioTabId): void;
  /** The job whose drawer is open (kept in the URL by both hosts). */
  job: string | null;
  setJob(id: string | null): void;
  /** Mount of the generator API, for the curl examples: '' or '/api/studio'. */
  apiPrefix: string;
  /** The server's own avatar page exists at `/avatar/` (full listeners). */
  avatarPage: boolean;
}

export interface StudioChrome {
  tab: StudioKind;
  /** Tab strip; null when the host has a single tab. */
  tabs: ReactNode;
  children: ReactNode;
  /** The Incognito badge for the header while this tab is in incognito, else null. */
  incognito: ReactNode;
}

/** The header badge of a studio tab in incognito. */
export function IncognitoBadge() {
  return (
    <Tooltip content="Incognito: results of this tab are kept apart from your library and deleted when you leave incognito or close the tab.">
      <span className="mp-incognito-badge" data-testid="studio-incognito-badge"><EyeOff size={13} aria-hidden /> <span>Incognito</span></span>
    </Tooltip>
  );
}

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const fn = () => setOn(m.matches);
    fn();
    m.addEventListener('change', fn);
    return () => m.removeEventListener('change', fn);
  }, [query]);
  return on;
}

function KindTabs({ host, active }: { host: StudioHost; active: StudioTabId }) {
  return (
    <nav className="st-tabs" aria-label="Studio">
      {host.tabs.map((id) => {
        const k = KINDS[id];
        const on = id === active;
        const allowed = host.has(k.scope);
        return (
          <button key={id} type="button" className={`st-tab${on ? ' is-on' : ''}${allowed ? '' : ' is-locked'}`} aria-current={on ? 'page' : undefined} title={allowed ? undefined : `Not available for ${host.who}`} onClick={() => host.goTab(id)} style={{ ['--st-kind' as string]: kindMeta[k.kind].color }}>
            <KindBadge kind={k.kind} size={26} title="" className="st-tab__badge" />
            <span>{k.label}</span>
            {!allowed && <Lock size={12} aria-hidden className="st-tab__lock" />}
            {on && <motion.span layoutId="st-tab-line" className="st-tab__line" transition={{ type: 'spring', stiffness: 460, damping: 38 }} />}
          </button>
        );
      })}
    </nav>
  );
}

function RenameDialog({ job, onClose, onSave }: { job: Job | null; onClose: () => void; onSave: (job: Job, name: string) => Promise<string | null> }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (job) { setName(job.name ?? ''); setError(null); }
  }, [job]);
  const save = async () => {
    if (!job) return;
    setBusy(true);
    const failure = await onSave(job, name);
    setBusy(false);
    if (failure) setError(failure);
    else onClose();
  };
  return (
    <Dialog
      open={!!job}
      onClose={onClose}
      title="Rename"
      description="The name is shown in the gallery and used for the file names of downloads. Leave it empty to go back to the prompt."
      width={440}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => void save()}>Save</Button></>}
    >
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Field label="Name" error={error ?? undefined} hint={`${name.length} / 80`}>
          <Input value={name} maxLength={80} autoFocus invalid={!!error} placeholder={job ? titleOf({ ...job, name: null }) : ''} onChange={(e) => setName(e.target.value)} />
        </Field>
      </form>
    </Dialog>
  );
}

/** The Studio of one tab: form, live queue, gallery, viewers. `chrome` wraps it in the host's page frame. */
export function StudioView({ tabId, host, chrome }: { tabId: StudioTabId; host: StudioHost; chrome: (parts: StudioChrome) => ReactNode }) {
  const tab = KINDS[tabId];
  const meta = kindMeta[tab.kind];
  const allowed = host.has(tab.scope);
  // Foley and Lyric Video exist in the app, not on a focused single-studio page; their card buttons ask this.
  setWorkflowHost({ enabled: host.apiPrefix === '', has: host.has });
  const isAvatar = tabId === 'avatar';
  const isVoice = tabId === 'voice';
  const isDecisions = tabId === 'decisions';
  const isTraining = tabId === 'train';
  // Tabs with a panel of their own: no job queue, gallery, form or incognito.
  const ownPanel = isDecisions || isTraining;
  const toast = useToast();
  const narrow = useMedia('(max-width: 1020px)');

  // Incognito of this tab: while on, every `/v1/*` request of the page carries its session (the forms, the voice
  // and avatar panels, file fetches), and the job list asks for it explicitly. Set before the children's effects run.
  const canIncognito = allowed && !ownPanel;
  const incognito = useStudioIncognito(tab.id);
  const session = canIncognito ? incognito : null;
  useLayoutEffect(() => {
    setActiveIncognito(session);
    return () => setActiveIncognito(null);
  }, [session]);

  // "Only mine" (everyone's default) or "Everyone" (the owner and admins), remembered per tab and account. Signed in
  // with a key (the focused studio page) the server's `can_see_all` says whether the choice is offered.
  const [serverCanSeeAll, setServerCanSeeAll] = useState(false);
  const owner = useOwnerView(tab.id, serverCanSeeAll);
  const store = useStudioJobs(tab.id, tab.jobKinds, allowed && !isAvatar && !ownPanel, session, owner.view);
  useEffect(() => {
    if (store.canSeeAll) setServerCanSeeAll(true);
  }, [store.canSeeAll]);
  const { jobs, track, patch, forget, refetch } = store;
  const active = useMemo(() => jobs.filter(isActive), [jobs]);
  // Progress events of active jobs make a new `jobs` array every time; the finished ones keep their identity, so these
  // stay the same arrays and the gallery is not drawn again for each event (UI-12).
  const finished = useStableList(useMemo(() => jobs.filter((j) => !isActive(j)), [jobs])) as Job[];
  const pictures = useStableList(useMemo(() => finished.filter((j) => j.state === 'succeeded' && (j.kind === 'image' || j.kind === 'cutout')), [finished])) as Job[];

  const library = host.has('images') && (host.tabs.includes('images') || host.apiPrefix === '');
  // Every job says whether it is starred (`favorite`), whatever its kind. Keyed by the ids, so `actions` keeps its
  // identity while only progress changes.
  const favoriteKey = jobs.filter((j) => j.favorite).map((j) => j.id).join('\n');
  const favorites = useMemo<ReadonlySet<string>>(() => new Set(favoriteKey ? favoriteKey.split('\n') : []), [favoriteKey]);

  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Job | null>(null);
  const [renaming, setRenaming] = useState<Job | null>(null);
  // The stem mixer of a song (music-mixer.tsx).
  const [mixing, setMixing] = useState<Job | null>(null);
  const [editing, setEditing] = useState<Job | null>(null);
  const [asciiOf, setAscii] = useState<Job | null>(null);
  const [handoff, setHandoff] = useState<(Handoff & { target: StudioTabId }) | null>(null);
  const [visited, setVisited] = useState<StudioTabId[]>([tabId]);
  const nonce = useRef(0);
  useEffect(() => setVisited((v) => (v.includes(tabId) ? v : [...v, tabId])), [tabId]);
  useEffect(() => setLightbox(null), [tabId]);

  const drawerId = host.job;
  const setDrawer = host.setJob;

  // The phone sheet is a modal (UI-37): focus moves into it and is trapped there, Escape closes it through the overlay
  // layer stack (so Escape in a menu inside closes only the menu), the page behind does not scroll, and focus goes
  // back to "New <noun>" when it closes.
  const sheetOpen = narrow && sheet;
  const sheetRef = useRef<HTMLElement>(null);
  const closeSheet = useCallback(() => setSheet(false), []);
  useModal(sheetOpen, closeSheet, sheetRef);

  const adopt = useCallback(async (make: () => Promise<Job[]>): Promise<string | null> => {
    setBusy(true);
    try {
      const made = await make();
      track(made);
      const first = made[0];
      const n = made.length;
      toast.toast({
        tone: 'ok',
        title: n > 1 ? `${n} jobs queued` : first?.state === 'queued' && first.queue_position && first.queue_position > 1 ? `Queued at position ${first.queue_position}` : 'Job queued',
        description: first ? (first.waiting_reason ?? titleOf(first)) : undefined,
      });
      setSheet(false);
      return null;
    } catch (e) {
      return errorText(e);
    } finally {
      setBusy(false);
    }
  }, [track, toast]);
  const submit = useCallback(async (kind: JobKind, body: Body): Promise<string | null> => {
    // The moon button beside Create: the request becomes a wish for tonight's Moonlight Shift instead of a job now.
    if (tonight.take()) {
      try {
        const wish = await moonlightApi.addWish({ text: wishLabel(kind, body), request: { type: 'job', kind: kind as MoonlightJobKind, body } });
        toast.toast({ tone: 'ok', title: 'On tonight\'s wish list', description: `${aboutGpuTime(wish.estimate.gpu_s).replace(/^./, (c) => c.toUpperCase())} of GPU time. It is on Workflows → Moonlight Shift; the result waits there in the morning.` });
        setSheet(false);
        return null;
      } catch (e) {
        return errorText(e);
      }
    }
    return adopt(async () => (await submitJob(kind, body, { incognito: session })).jobs);
  }, [adopt, session, toast]);
  useEffect(() => {
    if (session) noteIncognitoResults(session, jobs.length);
  }, [session, jobs.length]);

  const give = useCallback((target: StudioTabId, action: Handoff['action'], job: Job, mode?: string) => {
    nonce.current += 1;
    setHandoff({ nonce: nonce.current, action, job, target, ...(mode ? { mode } : {}) });
    setVisited((v) => (v.includes(target) ? v : [...v, target]));
    setSheet(true);
  }, []);

  const estimate = useMemo<Estimate>(() => {
    const done = finished.filter((j) => j.state === 'succeeded' && j.started_at !== null && j.finished_at !== null).slice(0, 12);
    const avg = done.length ? done.reduce((s, j) => s + ((j.finished_at ?? 0) - (j.started_at ?? 0)), 0) / done.length : null;
    const each = avg ? `about ${shortEta(avg)} each lately` : undefined;
    if (store.loading) return { text: 'Checking the queue…', tone: 'wait' };
    if (active.length === 0) return { text: 'Nothing of yours is waiting here', ...(each ? { detail: each } : {}), tone: 'ok' };
    const reason = active.find((j) => j.waiting_reason)?.waiting_reason;
    return { text: `${active.length} of your jobs ${active.length === 1 ? 'is' : 'are'} still in the oven`, ...(reason ? { detail: reason } : avg ? { detail: `about ${shortEta(active.length * avg)} until a new one starts` } : {}), tone: 'wait' };
  }, [finished, active, store.loading]);

  const video = useVideoExtend({ adopt, track, session, openJob: setDrawer });
  const has3d = host.tabs.includes('3d') && host.has('3d');
  // Where "Send to" can hand a result: the tabs this host has and the caller may use. A new avatar look is saved, so
  // not from incognito.
  const reachable = useMemo<ReadonlySet<SendTarget>>(() => {
    const out = new Set<SendTarget>();
    if (allowed && host.tabs.includes('video') && host.has('video')) out.add('video').add('next-video');
    if (allowed && host.tabs.includes('avatar') && host.has('avatar') && !session) out.add('avatar');
    if (allowed && has3d) out.add('3d');
    return out;
  }, [allowed, host, has3d, session]);

  /** The old way to run a job again: its settings back in the form, which waits for any upload it needs. */
  const fillForm = useCallback((job: Job, why?: string) => {
    const { body, uploads } = requestOf(job);
    if (uploads || why) {
      toast.toast({ tone: 'info', title: uploads ? 'Add the picture again' : 'Check the form', description: why ?? `The server keeps the settings of a job, not its uploads. The form is filled in and waits for ${uploads}.` });
      setDrawer(null);
      if (TAB_OF[job.kind] !== tabId) host.goTab(TAB_OF[job.kind]);
      give(TAB_OF[job.kind], 'load', job);
      return;
    }
    void submit(job.kind, body).then((failure) => { if (failure) toast.toast({ tone: 'danger', title: 'The server did not take that', description: failure }); });
  }, [toast, setDrawer, tabId, host, give, submit]);

  /** `POST /v1/jobs/{id}/rerun`: the same job (or a new seed) with the inputs the server kept. */
  const again = useCallback((job: Job, change?: RerunRequest) => {
    api.jobs.rerun(job.id, change ?? {}, { incognito: session }).then(
      (made) => {
        track(made.jobs?.length ? made.jobs : [made]);
        toast.toast({ tone: 'ok', title: change?.seed === 'random' ? 'New take queued' : 'Running it again', description: `${titleOf(job)} · same inputs, nothing to upload` });
      },
      (e: unknown) => {
        if (rerunFallsBack(e)) {
          const why = e instanceof Error && e.message && !/not found|unknown job/i.test(e.message) ? e.message : undefined;
          fillForm(job, (job.kind === 'voice' || job.kind === 'avatar') ? undefined : why);
          return;
        }
        toast.toast({ tone: 'danger', title: 'Could not run it again', description: errorText(e) });
      },
    );
  }, [session, track, toast, fillForm]);

  /** Hand a finished result to another studio. */
  const sendTo = useCallback((job: Job, to: SendTarget) => {
    if (to === 'avatar') {
      const url = job.result_url ?? api.jobs.urls.result(job.id);
      void (async () => {
        try {
          const picture = await api.jobs.blob(url);
          await api.studio.avatar.addLook(picture, pictureFileName(job), titleOf(job).slice(0, 40));
          invalidateQueries('avatar');
          toast.toast({ tone: 'ok', title: 'Added as an avatar look', description: `${titleOf(job)}: pick it under Look in the Avatar tab.` });
        } catch (e) {
          toast.toast({ tone: 'danger', title: 'Could not add the look', description: errorText(e) });
        }
      })();
      return;
    }
    const target: StudioTabId = to === '3d' ? '3d' : 'video';
    if (target !== tabId) host.goTab(target);
    give(target, 'source', job);
    toast.toast({ tone: 'ok', title: `Sent to ${SEND_TARGETS[to].label}`, description: titleOf(job) });
  }, [toast, tabId, host, give]);
  const goTab = host.goTab;

  // What the gallery, the drawer and the lightbox can do with a job (useStudioActions.ts).
  // Upscale (upscale.tsx): offered when the server lists the upscaler and this credential may make images.
  const caps = useQuery('studio-capabilities', (signal) => api.studio.capabilities({ signal }), { refreshMs: 30_000, enabled: tabId === 'images' });
  const canUpscale = allowed && tabId === 'images' && !!caps.data?.generators.some((g) => g.kind === 'upscale' && g.allowed && g.state !== 'failed');
  const upscale = useCallback((job: Job, scale: number) => {
    void adopt(async () => (await api.studio.upscale({ image_id: job.id, scale }, { incognito: session })).jobs).then((failure) => {
      if (failure) toast.toast({ tone: 'danger', title: 'Could not upscale', description: failure });
      else toast.toast({ tone: 'ok', title: `Upscaling ${scale}x`, description: `${titleOf(job)} · the bigger copy appears beside it` });
    });
  }, [adopt, session, toast]);
  const actions = useStudioActions({ allowed, has3d, favorites, setDrawer, setLightbox, setConfirm, setRenaming, setEditing, setAscii, setMixing, patch, adopt, again, sendTo, reachable, goTab, give, submit, upscale: canUpscale ? upscale : null, tabId, refetch, video, forget, drawerId, lightbox });

  const removeNow = async () => {
    const job = confirm;
    if (!job) return;
    try {
      // A job that is still queued or running answers 409 to DELETE: cancel it first.
      if (isActive(job)) await api.jobs.cancel(job.id);
      await api.jobs.remove(job.id);
      if (lightbox === job.id) {
        const i = pictures.findIndex((p) => p.id === job.id);
        setLightbox(pictures[i + 1]?.id ?? pictures[i - 1]?.id ?? null);
      }
      forget(job.id);
      if (drawerId === job.id) setDrawer(null);
      invalidateQueries('studio-picker-images');
      toast.toast({ title: 'Deleted', description: titleOf(job) });
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not delete', description: errorText(e) });
      void refetch();
    }
    setConfirm(null);
  };

  const savedEdit = (made: Job) => {
    track([made]);
    invalidateQueries('studio-picker-images');
    toast.toast({ tone: 'ok', title: 'Saved as a new image', description: titleOf(made) });
  };

  const saveName = async (job: Job, name: string): Promise<string | null> => {
    try {
      patch(await api.jobs.update(job.id, { name: name.trim() || null }));
      void refetch();
      return null;
    } catch (e) {
      return errorText(e);
    }
  };

  const tabs = host.tabs.length > 1 ? <KindTabs host={host} active={tabId} /> : null;
  const badge = session ? <IncognitoBadge /> : null;
  const bar = canIncognito ? <IncognitoBar tab={tab.id} session={session} jobs={jobs} noun={tab.noun} /> : null;
  const kindVars = { ['--st-kind' as string]: meta.color, ['--st-from' as string]: meta.from, ['--st-to' as string]: meta.to };

  if (!allowed) {
    return chrome({
      tab,
      tabs,
      incognito: null,
      children: (
        <div className="st-root" style={kindVars}>
          <EmptyState
            illustration={<NotFoundCrater />}
            artWidth={240}
            title={`The ${tab.title.toLowerCase()} is not available for ${host.who}`}
            description={`Everything here needs the "${tab.scope}" permission, which ${host.who} does not have. ${host.apiPrefix ? 'Use a key that has it.' : 'Owners and operators can use the studios; a viewer can watch the monitor.'}`}
          />
        </div>
      ),
    });
  }

  if (isAvatar) {
    return chrome({
      tab, tabs, incognito: badge,
      children: <div className={`st-root${session ? ' st-root--incognito' : ''}`} style={kindVars}>{bar}<AvatarPanel canUse={allowed} legacyPage={host.avatarPage} incognito={session} /></div>,
    });
  }
  if (isDecisions) {
    return chrome({ tab, tabs, incognito: null, children: <div className="st-root" style={kindVars}><span className="st-hair" aria-hidden /><DecisionsPanel canUse={allowed} /></div> });
  }
  if (isTraining) {
    return chrome({ tab, tabs, incognito: null, children: <div className="st-root" style={kindVars}><span className="st-hair" aria-hidden /><TrainingPanel canUse={allowed} /></div> });
  }

  const denyReason = `Not available for ${host.who}: it needs the "${tab.scope}" permission.`;
  const ctx: FormCtx = { submit, adopt, busy, estimate, handoff: null, canCreate: allowed, denyReason, library, tonight: host.apiPrefix === '' && !session };
  const known = drawerId ? jobs.find((j) => j.id === drawerId) : undefined;
  const side = (
    <aside
      ref={sheetRef}
      className={`st-side${sheetOpen ? ' is-open' : ''}`}
      aria-label={`New ${tab.noun}`}
      inert={narrow && !sheet}
      {...(narrow ? { role: 'dialog', 'aria-modal': true, tabIndex: -1 } : {})}
    >
      <div className="st-side__card">
        <header className="st-side__head">
          <span className="st-side__grab" aria-hidden />
          <KindBadge kind={tab.kind} size={28} title="" />
          <h2>New {tab.noun}</h2>
          {narrow && <IconButton label="Close the form" size="sm" variant="ghost" onClick={() => setSheet(false)}><X size={16} /></IconButton>}
        </header>
        <div className="st-side__scroll">
          {visited.filter((k) => k !== 'avatar' && k !== 'decisions' && k !== 'train' && host.tabs.includes(k)).map((k) => (
            <div key={k} hidden={k !== tabId}>
              {k === 'voice' ? (
                <VoiceStudioForm canCreate={allowed} denyReason={denyReason} onTake={() => { setSheet(false); void refetch(); }} />
              ) : (
                <StudioForm kind={k} ctx={{ ...ctx, handoff: handoff?.target === k ? handoff : null }} />
              )}
            </div>
          ))}
        </div>
      </div>
    </aside>
  );

  return chrome({
    tab,
    tabs,
    incognito: badge,
    children: (
      <StudioIncognito.Provider value={session}>
        <div className={`st-root${session ? ' st-root--incognito' : ''}`} style={kindVars}>
          <span className="st-hair" aria-hidden />
          {bar}
          <LayoutGroup id="studio">
            <div className="st-layout">
              {!narrow && side}

              <div className="st-main">
                {narrow && (
                  <Button variant="gold" size="lg" block icon={<Plus size={18} />} className="st-open-sheet" onClick={() => setSheet(true)}>
                    New {tab.noun}
                  </Button>
                )}
                {isVoice && <VoiceTakes />}
                {!isVoice && <JobQueue jobs={active} fresh={store.fresh} color={meta.color} canCancel={allowed} onOpen={actions.details} onCancel={actions.cancel} noun={tab.noun} />}
                <Gallery key={tab.id} tab={tab} jobs={finished} total={store.total} loaded={Math.min(PAGE, jobs.length)} loading={store.loading} error={store.error} fresh={store.fresh} actions={actions} onRetryLoad={() => void refetch()} ownerToggle={session ? null : <OwnerToggle value={owner.view} canSeeAll={owner.canSeeAll} onChange={owner.setView} />} />
              </div>
            </div>
          </LayoutGroup>
        </div>

        {/* On narrow screens the form is a bottom sheet above the shell's tab bar, so it lives on the body. */}
        {narrow && createPortal(
          <div className="st-root st-sheet-root" style={kindVars}>
            <div className={`st-sheet-veil${sheetOpen ? ' is-open' : ''}`} onClick={() => setSheet(false)} aria-hidden />
            {side}
          </div>,
          document.body,
        )}
        <Lightbox jobs={pictures} id={lightbox} onChange={setLightbox} actions={actions} />
        <JobDrawer id={drawerId} known={known} apiPrefix={host.apiPrefix} onClose={() => setDrawer(null)} actions={actions} />
        <RenameDialog job={renaming} onClose={() => setRenaming(null)} onSave={saveName} />
        <MixerDialog jobId={mixing?.id ?? null} title={mixing ? titleOf(mixing) : ''} canWrite={actions.canWrite} onClose={() => setMixing(null)}
          onSplit={mixing ? () => { const job = mixing; setMixing(null); actions.stems?.(job); } : undefined}
          onRendered={(id) => { void api.jobs.get(id).then((j) => track([j as Job])).catch(() => void refetch()); }} />
        <ImageEditor job={editing} onClose={() => setEditing(null)} onSaved={savedEdit} />
        <AsciiArt job={asciiOf} onClose={() => setAscii(null)} onSaved={savedEdit} />
        <StudioTranslate onMade={() => void refetch()} />
        {host.apiPrefix === '' && <WorkflowDialogs onMade={(job) => { track([job as Job]); void refetch(); }} />}
        {video.dialog}
        <ConfirmDialog
          open={!!confirm}
          onClose={() => setConfirm(null)}
          onConfirm={removeNow}
          danger
          confirmLabel={confirm && isActive(confirm) ? 'Cancel and delete' : 'Delete'}
          title={confirm && isActive(confirm) ? 'Cancel and delete this job?' : `Delete this ${confirm ? KINDS[TAB_OF[confirm.kind]].noun : 'result'}?`}
          description={confirm ? `"${titleOf(confirm)}" and its files are removed from the server. This cannot be undone.` : undefined}
        />
        <span className="mp-sr-only" aria-live="polite">{active.length ? `${active.length} jobs in progress` : ''}</span>
      </StudioIncognito.Provider>
    ),
  });
}
