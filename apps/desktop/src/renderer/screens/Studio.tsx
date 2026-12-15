/**
 * Studio: make pictures, 3D models, sounds, video and speech on the connected Moon-Pie server without an agent.
 * A tab per installed generator the key may use, the request form on the left, the queue and the gallery of the
 * key's jobs on the right. Every call goes through main (main/studio.ts); see docs/DESKTOP.md "Studio".
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EyeOff, Palette, RefreshCw, Settings as SettingsIcon } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, EmptyScene, EmptyState, GlowBlobs, IconButton, KindIcon, LogoLoader, NightSky, SectionHeader, Switch, Tabs, Tooltip, kindVisual, type EmptySceneName } from '@moonpie/ui';
import { IncognitoBadge } from '../components/common';
import type { CapabilityEntry, JobView, StudioCreateKind, StudioTab } from '../../shared/media';
import { STUDIO_TAB_KINDS, STUDIO_TAB_LABEL, applyJobUpdate, capOf, deniedKinds, isActiveJob, studioTabs, waitText } from '../../shared/media';
import { call, errorMessage, onAppEvent } from '../lib/ipc';
import { latestOnly, serial } from '../lib/sequence';
import { activeServer, useApp } from '../lib/store';
import { useMediaCaps } from './studio/bus';
import { forgetBlob } from './studio/blobs';
import { AssetForm, ImageForm, SoundForm, VideoForm, type Estimate, type FormCtx, type Handoff } from './studio/forms';
import { DEFAULT_GALLERY_FILTERS, Gallery, JobQueue, type GalleryFilters } from './studio/Gallery';
import { mergeJobPages, ownerAccountKey, readOwnerView, stateQueriesOf, writeOwnerView, type GalleryOwner } from '../../shared/gallery';

const storageOrNull = (): Storage | null => (typeof localStorage === 'undefined' ? null : localStorage);
import { AvatarPanel, VoicePanel } from './studio/panels';
import { DecisionsPanel } from './studio/decisions';
import { TrainingPanel } from './studio/training';
import { AvatarVideoStudio } from './studio/avatar-studio';
import { MusicForm } from './studio/music';
import './studio/studio.css';

const MAIN_KIND: Record<Exclude<StudioTab, 'train'>, CapabilityEntry['kind']> = { images: 'image', '3d': '3d', sound: 'sound', music: 'music', video: 'video', voice: 'voice', avatar: 'avatar', decisions: 'decisions' };
/** Each tab's glyph in its kind's identity colour (the same hues as the gallery tiles and the web Studio). */
const TAB_ICON = Object.fromEntries([...Object.entries(MAIN_KIND), ['train', 'train']].map(([tab, kind]) => [tab, <KindIcon key={tab} kind={kind!} bare size="sm" />])) as Record<StudioTab, ReactNode>;
/** The empty-gallery scene of each tab. */
const EMPTY_SCENE: Record<StudioTab, EmptySceneName> = { images: 'image', '3d': '3d', sound: 'music', music: 'music', video: 'video', voice: 'voice', avatar: 'no-media', decisions: 'no-media', train: 'no-media' };
/** The scene of each reason the Studio cannot talk to the server. */
const DISCONNECTED_SCENE: Record<string, EmptySceneName> = { no_server: 'setup', no_scope: 'keys', bad_key: 'keys', no_route: 'tools', unreachable: 'offline' };
const BLURB: Record<StudioTab, string> = {
  images: 'Text to image in seconds, with up to four reference pictures. Cut out lifts a subject off its background.',
  '3d': 'A cut-out picture of one object in, a mesh out that you can turn around, download as GLB or export.',
  sound: 'Sound effects and ambience from a line of text, half a second to thirty seconds long.',
  music: 'Songs with lyrics, or instrumentals, up to ten minutes long. ACE-Step allows commercial use; LeVo 2 sings best but is for personal use only.',
  video: 'Clips of up to five seconds from text, a start image, keyframes or reference pictures.',
  voice: 'Speech from text. The line plays as soon as the server answers.',
  avatar: 'A talking face that answers in real time: its state and power.',
  decisions: 'Yes/no, pick-one and score questions about a text, answered in about a tenth of a second by OpenJev.',
  train: 'Teach a language model your data on the server GPUs: fine-tune, align, distil or build one from scratch.',
};
const EMPTY: Record<StudioTab, [string, string]> = {
  images: ['The gallery wall is bare', 'Describe a picture and it hangs here as soon as it is out of the oven.'],
  '3d': ['No models on the shelf yet', 'Drop in a picture of one object and turn it around here when it is done.'],
  sound: ['Quiet in here', 'Describe a sound and listen to it here.'],
  music: ['No songs yet', 'Describe a style, add lyrics if you like, and the takes play here.'],
  video: ['Nothing on the reel yet', 'Write a shot description and the first clip plays here.'],
  voice: ['No lines recorded', 'Lines you speak show up here.'],
  avatar: ['', ''],
  decisions: ['', ''],
  train: ['', ''],
};

export function estimateOf(entry: CapabilityEntry | null): Estimate {
  if (!entry) return { text: 'Not installed on this server', tone: 'cold' };
  if (entry.state === 'failed') return { text: `${entry.title} failed to load${entry.detail ? `: ${entry.detail}` : ''}`, tone: 'cold' };
  if (entry.state === 'ready') return { text: `${entry.title} is ready${entry.run_s ? ` · about ${waitText(entry.run_s).replace('~', '')} per job` : ''}`, tone: 'ok' };
  const w = waitText(entry.wait_s);
  return { text: `${entry.title} loads on first use${w ? `, ${w}` : ''}`, tone: 'wait' };
}

/** Jobs of the tab: the active ones (polled fast while there are any) and the gallery with its filters. */
function useStudioJobs(tab: StudioTab, filters: GalleryFilters, owner: GalleryOwner = 'me') {
  const kinds = STUDIO_TAB_KINDS[tab].join(',');
  const [queue, setQueue] = useState<JobView[]>([]);
  /** What the server said: may this key ask for everyone's jobs (an admin key). */
  const [canSeeAll, setCanSeeAll] = useState(false);
  const [gallery, setGallery] = useState<JobView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wake = useRef<() => void>(() => {});
  const lastActive = useRef(0);
  // A slow reply for an old filter must not overwrite a newer one.
  const gallerySeq = useRef(latestOnly());

  const loadGallery = useCallback(async () => {
    const seq = gallerySeq.current.start();
    const kind = filters.kind === '*' ? undefined : filters.kind || kinds;
    try {
      // The server filters by one state per request: "Failed" asks for the failed and the cancelled ones and joins them.
      const states = stateQueriesOf(filters.show);
      const ask = (state?: string) => call('studio.jobs', { ...(kind ? { kind } : {}), ...(filters.q ? { q: filters.q } : {}), ...(state ? { state } : {}), ...(filters.favorites ? { favorites: true } : {}), limit: 60, owner });
      const pages = await Promise.all(states.length ? states.map((s) => ask(s)) : [ask()]);
      if (!gallerySeq.current.isLatest(seq)) return;
      if (pages.some((r) => r.can_see_all === true)) setCanSeeAll(true);
      setGallery(pages.length === 1 ? pages[0]!.jobs : mergeJobPages(pages.map((r) => r.jobs), 60));
      setError(null);
    } catch (e) {
      if (gallerySeq.current.isLatest(seq)) setError(errorMessage(e));
    }
  }, [kinds, filters.kind, filters.q, filters.favorites, filters.show, owner]);

  useEffect(() => {
    setGallery(null);
    void loadGallery();
    const t = setInterval(() => void loadGallery(), 20_000);
    return () => clearInterval(t);
  }, [loadGallery]);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // One poll at a time: a wake-up while a poll is in flight runs it once more right after (no second chain).
    const tick = serial(async () => {
      if (!live) return;
      if (timer) clearTimeout(timer);
      timer = null;
      try {
        const r = await call('studio.jobs', { kind: kinds, limit: 30, owner });
        if (!live) return;
        const active = r.jobs.filter(isActiveJob);
        setQueue(active);
        // A job left the queue: show it in the gallery.
        if (active.length < lastActive.current) void loadGallery();
        lastActive.current = active.length;
        // Running jobs are followed over their event streams (`studio.job` app events below); the list is then only
        // re-read now and then as a safety net. Without streams (an older server) it is polled briskly instead.
        let streaming = 0;
        if (active.length) {
          try {
            streaming = (await call('studio.follow', { jobIds: active.map((j) => j.id) })).following.length;
          } catch {
            streaming = 0;
          }
        } else void call('studio.follow', { jobIds: [] }).catch(() => undefined);
        if (!live) return;
        timer = setTimeout(() => void tick(), !active.length ? 8000 : streaming >= active.length ? 10_000 : 2500);
      } catch {
        if (live) timer = setTimeout(() => void tick(), 8000);
      }
    });
    wake.current = () => {
      if (timer) clearTimeout(timer);
      void tick();
    };
    const off = onAppEvent((e) => {
      if (e.type !== 'studio.job') return;
      if (e.job) {
        // Finished: out of the queue, into the gallery.
        setQueue((q) => q.filter((j) => j.id !== e.jobId));
        lastActive.current = Math.max(0, lastActive.current - 1);
        void loadGallery();
        return;
      }
      setQueue((q) => q.map((j) => (j.id === e.jobId ? applyJobUpdate(j, e) : j)));
    });
    void tick();
    return () => {
      live = false;
      off();
      if (timer) clearTimeout(timer);
      void call('studio.follow', { jobIds: [] }).catch(() => undefined);
    };
  }, [kinds, loadGallery, owner]);

  const adopt = (jobs: JobView[]) => {
    setQueue((q) => [...jobs.filter((j) => !q.some((x) => x.id === j.id)), ...q]);
    lastActive.current += jobs.length;
    wake.current();
  };
  return { queue, gallery, error, canSeeAll, refresh: () => (void loadGallery(), wake.current()), adopt };
}

function Disconnected({ reason, error, onRetry }: { reason: string | null; error: string | null; onRetry: () => void }) {
  const go = useApp((s) => s.go);
  const title = reason === 'no_server' ? 'Connect a Moon-Pie server to use the Studio' : reason === 'no_scope' ? 'This key cannot use the generators' : reason === 'no_route' ? 'This server has no generators' : reason === 'bad_key' ? 'The server did not accept the key' : 'The server could not be reached';
  return (
    <div className="sd-empty" data-testid="studio-disconnected" data-reason={reason ?? ''}>
      <NightSky className="sd-empty__sky" density={5} shootingStars={false} local />
      <EmptyState
        illustration={<EmptyScene name={DISCONNECTED_SCENE[reason ?? ''] ?? 'offline'} />}
        title={title}
        description={
          <>
            {error && (reason === 'unreachable' || reason === 'bad_key') && <span className="block">{error}</span>}
            <span className="block">
              The Studio runs the server's generators. The API key needs the scope of each one you want: <code>images</code> (pictures and cutouts), <code>3d</code>, <code>sound</code> (sounds and songs), <code>video</code>, <code>voice</code> and <code>avatar</code>. An admin can add them under Keys in the server's web app.
            </span>
          </>
        }
        action={
          <div className="row">
            <Button variant="gold" icon={<SettingsIcon size={15} />} onClick={() => go('settings', 'servers')} data-testid="studio-open-settings">
              Settings → Server
            </Button>
            <Button icon={<RefreshCw size={15} />} onClick={onRetry}>
              Try again
            </Button>
          </div>
        }
      />
    </div>
  );
}

export default function StudioScreen() {
  const settings = useApp((s) => s.settings)!;
  const routeArg = useApp((s) => s.routeArg);
  const { view, refresh } = useMediaCaps(null);
  // Training is not in the capabilities list: the tab shows when the server answers `training.info` for this key.
  const [training, setTraining] = useState(false);
  const serverId = settings.activeServerId;
  useEffect(() => {
    let live = true;
    call('training.info').then(() => live && setTraining(true), () => live && setTraining(false));
    return () => { live = false; };
  }, [serverId, view?.connected]);
  const tabs = useMemo(() => studioTabs(view?.caps, { training }), [view?.caps, training]);
  const denied = useMemo(() => deniedKinds(view?.caps), [view?.caps]);
  const [tab, setTab] = useState<StudioTab | null>(null);
  const current: StudioTab | null = tab && tabs.includes(tab) ? tab : routeArg && tabs.includes(routeArg as StudioTab) ? (routeArg as StudioTab) : (tabs[0] ?? null);
  useEffect(() => {
    if (routeArg && tabs.includes(routeArg as StudioTab)) setTab(routeArg as StudioTab);
  }, [routeArg, tabs]);
  const server = activeServer(settings);
  const incognito = useApp((s) => s.studioIncognito);
  const toast = useApp((s) => s.toast);
  const [confirmOff, setConfirmOff] = useState(false);
  const [switching, setSwitching] = useState(false);
  const setIncognito = async (on: boolean) => {
    setSwitching(true);
    try {
      useApp.setState({ studioIncognito: await call('studio.incognito', { on }) });
      if (!on) forgetBlob('j:');
      if (on) toast('info', 'The Studio is incognito', 'What you make now is kept only until you turn incognito off or close the window.');
    } catch (e) {
      toast('danger', 'Could not change incognito', errorMessage(e));
    } finally {
      setSwitching(false);
    }
  };

  if (!view) {
    return (
      <div className="sd-loading">
        <LogoLoader label="Asking the server what it can make…" />
      </div>
    );
  }
  if (!view.connected || !view.caps || tabs.length === 0) {
    return <Disconnected reason={view.caps && tabs.length === 0 ? 'no_scope' : view.reason} error={view.caps && tabs.length === 0 ? 'This key holds none of the generator scopes of what this server has installed.' : view.error} onRetry={() => void refresh()} />;
  }

  return (
    <div className="studio" data-testid="studio" data-incognito={incognito.on || undefined}>
      <div className="studio__head mp-decor-host">
        <GlowBlobs tone="rose" tone2="violet" intensity={0.35} />
        <SectionHeader
          as="h2"
          size="lg"
          icon={Palette}
          tone="rose"
          className="studio__title"
          title={
            <span className="row">
              Studio {incognito.on && <IncognitoBadge data-testid="studio-incognito-badge" />}
            </span>
          }
          subtitle={
            <span className="studio__gens">
              <span>
                On {server?.name ?? 'the server'} · {view.caps.generators.filter((g) => g.allowed).length} generators
              </span>
              <span className="studio__genicons" aria-hidden>
                {view.caps.generators
                  .filter((g) => g.allowed)
                  .map((g) => (
                    <Tooltip key={g.kind} content={`${kindVisual(g.kind).label}: ${g.title}`}>
                      <span>
                        <KindIcon kind={g.kind} size="xs" />
                      </span>
                    </Tooltip>
                  ))}
              </span>
            </span>
          }
          actions={
            <>
              {denied.length > 0 && (
                <Tooltip content={`Installed but this key lacks the scope: ${denied.map((d) => `${STUDIO_TAB_LABEL[d.tab]} (${d.scope})`).join(', ')}`}>
                  <Badge tone="warn" size="sm" data-testid="studio-denied">
                    {denied.length} more need a scope
                  </Badge>
                </Tooltip>
              )}
              <Tooltip content={incognito.on ? 'Turning it off deletes what was made while incognito.' : 'Make things that are kept only until you turn this off or close the window: not in the gallery, not on the server, not on this computer.'}>
                <span className="studio__incognito" data-testid="studio-incognito-switch">
                  <Switch checked={incognito.on} disabled={switching} onChange={(on) => (on ? void setIncognito(true) : setConfirmOff(true))} label="Incognito" aria-label="Incognito" />
                </span>
              </Tooltip>
              <Tooltip content="Ask the server again">
                <IconButton label="Refresh" variant="ghost" size="sm" onClick={() => void refresh()}>
                  <RefreshCw size={15} />
                </IconButton>
              </Tooltip>
            </>
          }
        />
      </div>
      {incognito.on && (
        <div className="incognito-bar studio__incognito-bar" role="note" data-testid="studio-incognito-bar">
          <EyeOff size={15} />
          <span className="incognito-bar__text">
            <strong>Incognito.</strong> The gallery shows only what you make now. Pictures, sounds, voices and videos stay out of the server's library and are deleted when you turn incognito off, close the window or quit; saving a file puts it in a temporary folder that goes too
            {incognito.files ? ` (${incognito.files} file${incognito.files === 1 ? '' : 's'} there now)` : ''}. Saved voices cannot be made or deleted meanwhile.
          </span>
        </div>
      )}
      <ConfirmDialog
        open={confirmOff}
        onClose={() => setConfirmOff(false)}
        title="Turn incognito off?"
        description="Everything made while incognito is deleted: from the server and from the temporary folder on this computer. It cannot be brought back. Save what you want to keep somewhere else first."
        confirmLabel="Delete and turn off"
        danger
        onConfirm={() => {
          setConfirmOff(false);
          void setIncognito(false);
        }}
      />
      <Tabs<StudioTab>
        aria-label="Studio"
        className="studio__tabs"
        value={current!}
        onChange={(t) => setTab(t)}
        tabs={tabs.map((t) => ({ id: t, label: <span data-testid={`studio-tab-${t}`}>{STUDIO_TAB_LABEL[t]}</span>, icon: TAB_ICON[t] }))}
      />
      {current === 'decisions' && <DecisionsPanel serverUrl={server?.url ?? null} />}
      {current === 'train' && <TrainingPanel />}
      {current && current !== 'decisions' && current !== 'train' && <StudioTabView key={`${current}:${incognito.since ?? 'library'}`} tab={current} switchTab={setTab} entry={capOf(view.caps, MAIN_KIND[current]) ?? (current === 'images' ? capOf(view.caps, 'cutout') : null)} caps={view.caps} />}
    </div>
  );
}

function StudioTabView({ tab, entry, caps, switchTab }: { tab: Exclude<StudioTab, 'train'>; entry: CapabilityEntry | null; caps: NonNullable<ReturnType<typeof useMediaCaps>['view']>['caps']; switchTab: (t: StudioTab) => void }) {
  const toast = useApp((s) => s.toast);
  const [filters, setFilters] = useState<GalleryFilters>(DEFAULT_GALLERY_FILTERS);
  // "Only mine" (everyone's default) or "Everyone" (an admin key), remembered per tab, server and key.
  const server = useApp((s) => (s.settings ? activeServer(s.settings) : null));
  const account = ownerAccountKey(server);
  const [owner, setOwnerState] = useState<GalleryOwner>(() => readOwnerView(storageOrNull(), account, tab));
  useEffect(() => setOwnerState(readOwnerView(storageOrNull(), account, tab)), [account, tab]);
  const setOwner = (view: GalleryOwner): void => {
    setOwnerState(view);
    writeOwnerView(storageOrNull(), account, tab, view);
  };
  const jobs = useStudioJobs(tab, filters, owner);
  const [busy, setBusy] = useState(false);
  const [handoff, setHandoff] = useState<Handoff | null>(null);
  const [formats, setFormats] = useState<string[]>([]);

  useEffect(() => {
    if (tab !== '3d') return;
    call('studio.engines').then((r) => setFormats(r.formats ?? []), () => {});
  }, [tab]);

  const ctx: FormCtx = {
    busy,
    estimate: estimateOf(entry),
    handoff,
    canCreate: !!entry && entry.allowed,
    denyReason: entry ? `This key needs the ${entry.scope} scope.` : 'Not installed on this server.',
    limits: entry?.limits ?? {},
    adoptJobs: (made) => jobs.adopt(made),
    refresh: () => jobs.refresh(),
    async submit(kind: StudioCreateKind, body: Record<string, unknown>) {
      setBusy(true);
      try {
        const made = await call('studio.create', { kind, body });
        jobs.adopt(made.jobs?.length ? made.jobs : [made]);
        return null;
      } catch (e) {
        return errorMessage(e);
      } finally {
        setBusy(false);
      }
    },
  };

  const onHandoff = (action: Handoff['action'], job: JobView, to?: string) => {
    const next: Handoff = { nonce: Date.now(), action, job };
    if (to && to !== tab) {
      // Another tab's form: the hand-off waits for that tab's view to mount.
      queueHandoff(next);
      switchTab(to as StudioTab);
      return;
    }
    setHandoff(next);
  };
  useEffect(() => {
    const h = takeHandoff();
    if (h) setHandoff(h);
  }, []);

  const imageEngines = tab === 'images' ? (capOf(caps, 'image')?.engines ?? []).map((e) => ({ id: e.id, label: e.label, state: e.state })) : [];
  const soundEngines = tab === 'sound' ? (capOf(caps, 'sound')?.engines ?? []).map((e) => ({ id: e.id, label: e.label, state: e.state })) : [];
  const [emptyTitle, emptyText] = EMPTY[tab];
  return (
    <div className="studio__body" data-tab={tab}>
      <aside className="studio__form">
        <div className="studio__intro">
          <SectionHeader as="h3" size="md" icon={kindVisual(MAIN_KIND[tab]).icon} tone={kindVisual(MAIN_KIND[tab]).tone} title={STUDIO_TAB_LABEL[tab]} subtitle={BLURB[tab]} />
          {entry && (
            <span className="sd-state" data-tone={entry.state === 'ready' ? 'ready' : entry.state === 'failed' ? 'failed' : 'cold'} data-testid="studio-model-state">
              <span className="mchip__dot" /> {entry.title}
              {entry.licence ? <span className="muted"> · {entry.licence}</span> : null}
            </span>
          )}
        </div>
        {tab === 'images' && <ImageForm ctx={ctx} engines={imageEngines} />}
        {tab === '3d' && <AssetForm ctx={ctx} />}
        {tab === 'sound' && <SoundForm ctx={ctx} engines={soundEngines} />}
        {tab === 'music' && <MusicForm ctx={ctx} />}
        {tab === 'video' && <VideoForm ctx={ctx} />}
        {tab === 'voice' && <VoicePanel limits={entry?.limits ?? {}} defaults={entry?.defaults ?? {}} onMade={jobs.refresh} />}
        {tab === 'avatar' && <AvatarPanel />}
        {entry?.state === 'failed' && (
          <Callout tone="danger" title="The model failed to load">
            {entry.detail || 'Ask the server admin to look at the pool.'}
          </Callout>
        )}
      </aside>
      {tab === 'avatar' && (
        <section className="studio__side">
          <AvatarVideoStudio />
        </section>
      )}
      {tab !== 'avatar' && (
        <section className="studio__side">
          <JobQueue
            jobs={jobs.queue}
            onCancel={(j) =>
              void call('studio.cancel', { jobId: j.id })
                .then(() => jobs.refresh())
                .catch((e) => toast('danger', 'Could not cancel', errorMessage(e)))
            }
          />
          <Gallery
            jobs={jobs.gallery}
            error={jobs.error}
            kinds={STUDIO_TAB_KINDS[tab]}
            filters={filters}
            onFilters={setFilters}
            onChanged={jobs.refresh}
            onHandoff={onHandoff}
            onAdopt={jobs.adopt}
            canUpscale={tab === 'images' && !!capOf(caps, 'upscale')?.allowed && capOf(caps, 'upscale')?.state !== 'failed'}
            exportFormats={formats}
            emptyTitle={emptyTitle}
            emptyText={emptyText}
            emptyScene={EMPTY_SCENE[tab]}
            owner={{ value: owner, canSeeAll: jobs.canSeeAll, onChange: setOwner }}
          />
        </section>
      )}
    </div>
  );
}

/* A hand-off to another tab survives the switch (the tab view remounts). */
let carried: Handoff | null = null;
function queueHandoff(h: Handoff): void {
  carried = h;
}
function takeHandoff(): Handoff | null {
  const h = carried;
  carried = null;
  return h;
}
