/**
 * The Studio's job queue (progress, place in queue, cancel) and gallery (the key's jobs from `GET /v1/jobs`, with
 * kind filter, search, favourites, "show only" (done / failed) and sort), the viewers of `@moonpie/ui/media` for a
 * result, downloads, 3D exports and "Send to session" (also by dragging a tile onto a session in the dock that
 * appears while dragging). Each tile also has Details, Rename, Run again and, for songs, "Sing in a library voice"
 * (dialogs in GalleryDialogs.tsx). "Select" (or Ctrl-click a tile) picks several to delete, star or save at once.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertTriangle,
  ArrowDownAZ,
  ArrowDownWideNarrow,
  ArrowUpDown,
  ArrowUpNarrowWide,
  AudioLines,
  Binary,
  Blend,
  Box,
  ChartScatter,
  CheckCheck,
  Circle,
  CircleCheck,
  CircleX,
  Clock,
  Dices,
  Combine,
  Crop,
  Download,
  FastForward,
  FileCode,
  FolderInput,
  Gamepad2,
  ImagePlus,
  Images,
  Info,
  Languages,
  Layers,
  Layers3,
  LayoutGrid,
  ListChecks,
  MessagesSquare,
  MicVocal,
  MoreHorizontal,
  PencilLine,
  Printer,
  RotateCcw,
  Maximize2,
  Scissors,
  Search,
  ShieldAlert,
  SkipForward,
  SlidersHorizontal,
  Split,
  Sparkles,
  SquareCheckBig,
  Smartphone,
  SquareDashedMousePointer,
  Star,
  StarOff,
  Terminal,
  Trash2,
  WandSparkles,
  X,
  ImageUp,
  User,
  Users,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Badge, Button, Dialog, EmptyScene, EmptyState, IconButton, IconTile, Input, JobStateIcon, KindIcon, Menu, Segmented, Select, Skeleton, Tooltip, useConfirm, type EmptySceneName, type ModelKind } from '@moonpie/ui';
import { AsciiArtDialog, ImageEditor, ImageLightbox, LazyGlbViewer, VideoPlayer, WaveformPlayer, type ImageEditSave, type LightboxImage } from '@moonpie/ui/media';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { JobView } from '../../../shared/media';
import { MEDIA_DRAG_TYPE, canSplitSong, isActiveJob, songCommercialUse, songExtraFiles } from '../../../shared/media';
import { EMPTY_SELECTION, TAB_OF_KIND, bulkSummary, clickSelect, filterShown, presetSelect, pruneSelection, rerunRequest, sortJobs, type GalleryOwner, type GalleryShow, type GallerySort, type SelectPreset, type Selection } from '../../../shared/gallery';
import { BulkDeleteDialog, DetailsDialog, RenameDialog, SingDialog } from './GalleryDialogs';
import { TranslateJobDialog, canTranslate } from './translate';
import { MixerDialog } from './music-mixer';
import './gallery.css';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { jobFileUrl } from './blobs';
import { sendJobToSession } from './bus';
import { CallbackBadge } from './CallbackBadge';
import { JobThumb, coverVersion } from './JobThumb';
import { SongStems } from './stems';
import { SongPlayer } from './SongLyrics';
import { titleOf } from './parts';
import { JobTrim, canTrimJob } from './trim';
import { ExtendClipDialog, chainOf, joinChain, partOf } from './videoExtend';

/** The stored picture's size (the crop numbers of the image editor are in its pixels). */
function sizeOfJob(j: JobView): { width: number; height: number } | null {
  const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const width = n(j.metadata['width']) ?? n(j.params['width']);
  const height = n(j.metadata['height']) ?? n(j.params['height']);
  return width && height ? { width, height } : null;
}
import { exportMenuFormats } from '../../../shared/export3d';
import { upscaleChoices } from '@moonpie/shared';
import type { AsciiRequest } from '@moonpie/shared';

/** One icon per 3D export format in the "Export as …" menu (the same set as the web Studio's workbench). */
const FORMAT_ICONS: Record<string, LucideIcon> = { gltf: FileCode, fbx: Gamepad2, obj: Layers3, usdz: Smartphone, blend: Blend, stl: Printer, ply: ChartScatter, npz: Binary };

const KIND_LABEL: Record<string, string> = { image: 'Image', cutout: 'Cutout', '3d': '3D model', sound: 'Sound', music: 'Song', video: 'Video', voice: 'Speech', avatar: 'Avatar' };

/* -------------------------------------------------------------- queue */

function stateLabel(j: JobView): string {
  if (j.state === 'queued') return j.queue_position ? `#${j.queue_position} in queue` : 'Queued';
  if (j.state === 'loading') return 'Loading the model';
  if (j.state === 'running') return `Generating · ${Math.round((j.progress ?? 0) * 100)} %`;
  return j.state;
}

export function JobQueue({ jobs, onCancel }: { jobs: JobView[]; onCancel: (j: JobView) => void }) {
  if (jobs.length === 0) return null;
  return (
    <section className="sd-queue" aria-label="Queue" data-testid="studio-queue">
      <h4 className="sd-sec">
        <IconTile icon={Clock} tone="gold" size="xs" /> In the oven <Badge size="sm">{jobs.length}</Badge>
      </h4>
      <ul>
        {jobs.map((j) => (
          <li key={j.id} className="sd-qitem" data-testid="studio-queue-item" data-state={j.state}>
            <span className="sd-qitem__thumb">
              <JobThumb jobId={j.id} kind={j.kind} hasThumb={false} alt="" size="md" />
            </span>
            <div className="sd-qitem__main">
              <div className="row">
                <span className="truncate sd-qitem__title">{titleOf(j)}</span>
                <span className="grow" />
                <span className="muted small mp-num sd-qitem__state">
                  <JobStateIcon state={j.state} size="xs" /> {stateLabel(j)}
                </span>
              </div>
              <div className={`sd-bar${j.state !== 'running' ? ' is-indet' : ''}`} role="progressbar" aria-valuemin={0} aria-valuemax={100} {...(j.state === 'running' ? { 'aria-valuenow': Math.round((j.progress ?? 0) * 100) } : {})}>
                <span style={{ transform: `scaleX(${j.state === 'running' ? Math.max(0.03, j.progress ?? 0) : 0.3})` }} />
              </div>
              {(j.waiting_reason || j.message) && <div className="muted tiny truncate">{j.waiting_reason || j.message}</div>}
            </div>
            <Tooltip content="Cancel">
              <IconButton label="Cancel job" variant="ghost" size="sm" onClick={() => onCancel(j)} data-testid="studio-cancel">
                <X size={15} />
              </IconButton>
            </Tooltip>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------------------ viewer */

function useJobUrl(job: JobView | null, which: 'result' | 'glb' | 'video' | 'audio' | 'poster'): { src: string | null; error: string | null } {
  const [state, setState] = useState<{ src: string | null; error: string | null }>({ src: null, error: null });
  useEffect(() => {
    setState({ src: null, error: null });
    if (!job) return;
    let live = true;
    jobFileUrl(job.id, which).then(
      (src) => live && setState({ src, error: null }),
      (e: unknown) => live && setState({ src: null, error: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [job?.id, which]); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}

/** A 3D model, sound, speech or video in a dialog (pictures use the lightbox). */
export function JobViewer({ job, onClose, onChanged }: { job: JobView | null; onClose: () => void; /** A new clip was saved (refresh the gallery). */ onChanged?: () => void }) {
  const which = job?.kind === '3d' ? 'glb' : job?.kind === 'video' ? 'video' : 'result';
  const file = useJobUrl(job, which);
  const title = job ? titleOf(job) : '';
  return (
    <Dialog open={!!job} onClose={onClose} title={title} description={job ? `${KIND_LABEL[job.kind] ?? job.kind} · ${job.id}` : undefined} width={job?.kind === '3d' ? 860 : 720}>
      <div className="sd-viewer" data-testid="studio-viewer" data-kind={job?.kind}>
        {file.error ? (
          <p className="muted">Could not load it: {file.error}</p>
        ) : !file.src ? (
          <Skeleton height={job?.kind === '3d' ? 440 : 120} radius={12} />
        ) : job?.kind === '3d' ? (
          <LazyGlbViewer src={file.src} height={440} label={title} />
        ) : job?.kind === 'video' ? (
          <VideoPlayer src={file.src} title={title} autoPlay />
        ) : job?.kind === 'music' ? (
          <SongView job={job} src={file.src} title={title} />
        ) : (
          <WaveformPlayer src={file.src} title={title} />
        )}
        {file.src && canTrimJob(job) && job && <JobTrim key={job.id} job={job} src={file.src} onSaved={() => onChanged?.()} />}
      </div>
    </Dialog>
  );
}

/** A song: the player, what its licence allows, the style line and the lyrics it was sung from. */
function SongView({ job, src, title }: { job: JobView; src: string; title: string }) {
  const commercial = songCommercialUse(job);
  const style = typeof job.params?.prompt === 'string' ? job.params.prompt : '';
  const lyrics = job.params?.instrumental === true ? '' : typeof job.params?.lyrics === 'string' ? job.params.lyrics : '';
  const licence = typeof job.params?.license === 'string' ? job.params.license : '';
  return (
    <div className="sd-song" data-testid="studio-song">
      {coverVersion(job as { kind: string; cover?: unknown }) && (
        <div className="sd-song__cover">
          <JobThumb jobId={job.id} kind="music" hasThumb={false} alt={`Cover of ${title}`} cover={coverVersion(job as { kind: string; cover?: unknown })} />
        </div>
      )}
      <SongPlayer job={job} src={src} title={title} lyrics={lyrics} />
      <div className="row">
        {commercial === false ? (
          <Badge tone="warn" size="sm" data-testid="studio-song-licence">
            Personal use only
          </Badge>
        ) : commercial === true ? (
          <Badge tone="ok" size="sm" data-testid="studio-song-licence">
            Commercial use allowed
          </Badge>
        ) : null}
        {licence && <span className="muted tiny">{licence}</span>}
        {job.params?.instrumental === true && <span className="muted tiny">Instrumental</span>}
      </div>
      <SongStems job={job} />
      {style && <p className="muted small">{style}</p>}
    </div>
  );
}

/* ----------------------------------------------------------- sessions */

function useLocalSessions() {
  const sessions = useApp((s) => s.sessions);
  // While the Studio is incognito its results may go only to incognito sessions (an ordinary one would keep them).
  const incognito = useApp((s) => s.studioIncognito.on);
  return useMemo(
    () =>
      Object.values(sessions)
        .filter((s) => !s.archived && s.origin === 'local' && (!incognito || s.incognito))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 12),
    [sessions, incognito],
  );
}

/** Pick the session a result is copied into. */
export function SendToSessionDialog({ job, onClose }: { job: JobView | null; onClose: () => void }) {
  const list = useLocalSessions();
  const incognito = useApp((s) => s.studioIncognito.on);
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <Dialog open={!!job} onClose={onClose} title="Send to a session" description="The file is saved into the session's folder under media/ and named in its message box." width={560}>
      {list.length === 0 ? (
        incognito ? (
          <EmptyState compact title="No incognito session open" description="While the Studio is incognito, results go only to incognito sessions. Start one in Sessions (New incognito session)." />
        ) : (
          <EmptyState compact title="No sessions yet" description="Start a session in Sessions first." />
        )
      ) : (
        <ul className="sd-sesslist" data-testid="studio-session-list">
          {list.map((s) => (
            <li key={s.id}>
              <button
                type="button"
                className="sd-sess"
                disabled={!!busy}
                onClick={() => {
                  if (!job) return;
                  setBusy(s.id);
                  void sendJobToSession(job.id, s.id, job.kind).finally(() => {
                    setBusy(null);
                    onClose();
                  });
                }}
                data-testid="studio-session-option"
              >
                <MessagesSquare size={15} />
                <span className="truncate grow">{s.title}</span>
                <span className="muted small truncate">{s.envLabel}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

/** While a tile is dragged: the recent sessions as drop targets. */
function SessionDock({ visible }: { visible: boolean }) {
  const list = useLocalSessions();
  const [over, setOver] = useState<string | null>(null);
  if (!visible || list.length === 0) return null;
  return (
    <div className="sd-dock" data-testid="studio-dock">
      <span className="sd-dock__title">Drop into a session</span>
      {list.slice(0, 6).map((s) => (
        <div
          key={s.id}
          className={`sd-dock__item${over === s.id ? ' is-over' : ''}`}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes(MEDIA_DRAG_TYPE)) {
              e.preventDefault();
              setOver(s.id);
            }
          }}
          onDragLeave={() => setOver(null)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(null);
            const [jobId, kind = 'image'] = e.dataTransfer.getData(MEDIA_DRAG_TYPE).split('|');
            if (jobId) void sendJobToSession(jobId, s.id, kind);
          }}
          data-testid="studio-dock-item"
        >
          <MessagesSquare size={14} />
          <span className="truncate">{s.title}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ gallery */

export interface GalleryFilters {
  kind: string;
  q: string;
  favorites: boolean;
  /** Show only: everything, finished ones, or failed and cancelled ones. */
  show: GalleryShow;
  sort: GallerySort;
}
export const DEFAULT_GALLERY_FILTERS: GalleryFilters = { kind: '', q: '', favorites: false, show: 'all', sort: 'newest' };

export interface GalleryProps {
  jobs: JobView[] | null;
  error: string | null;
  kinds: string[];
  filters: GalleryFilters;
  onFilters: (f: GalleryFilters) => void;
  onChanged: () => void;
  onHandoff: (action: 'reference' | 'source' | 'load' | 'edit', job: JobView, tab?: string) => void;
  /** New jobs made from the gallery (Run again, Sing in a library voice): into the queue. */
  onAdopt?: (jobs: JobView[]) => void;
  /** The server has the upscaler (`upscale` in GET /v1/capabilities): pictures get Upscale 2x / 4x / 8x. */
  canUpscale?: boolean;
  exportFormats: string[];
  emptyTitle: string;
  emptyText: string;
  /** The scene of the empty gallery (the tab's kind). */
  emptyScene?: EmptySceneName;
  /**
   * "Only mine" / "Everyone" (docs/API.md): offered when the key may see every account's jobs (`canSeeAll`, an admin
   * key). Without it, or for any other key, nothing is shown: the server lists the key's own work.
   */
  owner?: { value: GalleryOwner; canSeeAll: boolean; onChange: (view: GalleryOwner) => void };
}

/** The "Only mine" / "Everyone" switch of the gallery. */
export function OwnerSwitch({ value, canSeeAll, onChange }: { value: GalleryOwner; canSeeAll: boolean; onChange: (view: GalleryOwner) => void }) {
  if (!canSeeAll) return null;
  return (
    <span data-testid="studio-owner-filter">
      <Segmented<GalleryOwner>
        size="sm"
        aria-label="Whose generations"
        value={value}
        onChange={onChange}
        options={[
          { value: 'me', label: 'Only mine', icon: <User size={13} />, title: 'Only what this account made' },
          { value: 'all', label: 'Everyone', icon: <Users size={13} />, title: "Every account's generations" },
        ]}
      />
    </span>
  );
}

const SORT_OPTIONS: { value: GallerySort; label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'name', label: 'Name A to Z' },
];
const SORT_ICON: Record<GallerySort, ReactNode> = { newest: <ArrowDownWideNarrow size={13} />, oldest: <ArrowUpNarrowWide size={13} />, name: <ArrowDownAZ size={13} /> };

export function Gallery({ jobs, error, kinds, filters, onFilters, onChanged, onHandoff, onAdopt, canUpscale = false, exportFormats, emptyTitle, emptyText, emptyScene = 'no-media', owner }: GalleryProps) {
  const confirm = useConfirm();
  const toast = useApp((s) => s.toast);
  const incognitoOn = useApp((s) => s.studioIncognito.on);
  const [viewing, setViewing] = useState<JobView | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [sending, setSending] = useState<JobView | null>(null);
  const [details, setDetails] = useState<JobView | null>(null);
  const [renaming, setRenaming] = useState<JobView | null>(null);
  const [singing, setSinging] = useState<JobView | null>(null);
  const [translating, setTranslating] = useState<JobView | null>(null);
  // The stem mixer of a song (music-mixer.tsx).
  const [mixing, setMixing] = useState<JobView | null>(null);
  const [editing, setEditing] = useState<JobView | null>(null);
  const [asciiOf, setAsciiOf] = useState<JobView | null>(null);
  const [extending, setExtending] = useState<JobView | null>(null);
  const [dragging, setDragging] = useState(false);
  const [favs, setFavs] = useState<Record<string, boolean>>({});
  const [names, setNames] = useState<Record<string, string | null>>({});
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [selecting, setSelecting] = useState(false);
  const [sel, setSel] = useState<Selection>(EMPTY_SELECTION);
  const [confirmBulk, setConfirmBulk] = useState<JobView[] | null>(null);
  const [bulkBusy, setBulkBusy] = useState<string | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [q, setQ] = useState(filters.q);

  // Local edits (a star, a new name, a delete) show at once; the next reload brings the server's word.
  useEffect(() => {
    setGone(new Set());
    setNames({});
  }, [jobs]);
  const done = useMemo(
    () =>
      (jobs ?? [])
        .filter((j) => !isActiveJob(j) && !gone.has(j.id))
        .map((j) => {
          const fav = favs[j.id];
          const name = names[j.id];
          return fav === undefined && name === undefined ? j : { ...j, ...(fav !== undefined ? { favorite: fav } : {}), ...(name !== undefined ? { name } : {}) };
        }),
    [jobs, gone, favs, names],
  );
  const shown = useMemo(() => sortJobs(filterShown(done, filters.show), filters.sort), [done, filters.show, filters.sort]);
  const order = useMemo(() => shown.map((j) => j.id), [shown]);
  useEffect(() => setSel((s) => pruneSelection(s, order)), [order]);
  const selected = useMemo(() => shown.filter((j) => sel.ids.has(j.id)), [shown, sel]);

  const pictures = useMemo(() => shown.filter((j) => (j.kind === 'image' || j.kind === 'cutout') && j.state === 'succeeded'), [shown]);
  useEffect(() => {
    let live = true;
    for (const j of pictures) if (!urls[j.id]) void jobFileUrl(j.id, 'result').then((u) => live && setUrls((c) => ({ ...c, [j.id]: u })), () => {});
    return () => {
      live = false;
    };
  }, [pictures]); // eslint-disable-line react-hooks/exhaustive-deps
  const images: LightboxImage[] = pictures.map((j) => ({ src: urls[j.id] ?? '', alt: titleOf(j), caption: <b>{titleOf(j)}</b>, transparent: j.kind === 'cutout' }));

  const open = (j: JobView) => {
    if (j.state !== 'succeeded') return setDetails(j);
    if (j.kind === 'image' || j.kind === 'cutout') setLightbox(pictures.findIndex((p) => p.id === j.id));
    else setViewing(j);
  };
  const act = async (fn: () => Promise<unknown>, title: string) => {
    try {
      await fn();
    } catch (e) {
      toast('danger', title, errorMessage(e));
    }
  };
  /** The same job again with the inputs the server kept; a server without `/rerun` (or a voice job) loads the form. */
  const again = (j: JobView, seed?: 'random') =>
    void act(async () => {
      const res = await call('studio.rerun', { jobId: j.id, ...(seed ? { seed } : {}) });
      if (res.fallback) {
        // Run again: rebuild the request from the job's settings (or fill the form when it needs an upload).
        if (!seed) return rerun(j);
        onHandoff('load', j, TAB_OF_KIND[j.kind]);
        toast('info', 'Check the form', `${res.message} Its settings are back in the form.`);
        return;
      }
      onAdopt?.([res]);
      toast('ok', seed ? 'New take queued' : 'Running it again', `${titleOf(j)} · same inputs, nothing to upload`);
      onChanged();
    }, 'Could not run it again');
  /** A bigger copy of a picture (POST /v1/images/upscale): a new image job beside it. */
  const upscale = (j: JobView, scale: number) =>
    void act(async () => {
      const res = await call('studio.upscale', { job_id: j.id, scale });
      onAdopt?.(res.jobs);
      toast('ok', `Upscaling ${scale}x`, `${titleOf(j)} · the bigger copy appears beside it`);
      onChanged();
    }, 'Could not upscale');
  const favorite = (j: JobView) => {
    const next = !(favs[j.id] ?? j.favorite);
    setFavs((f) => ({ ...f, [j.id]: next }));
    void act(async () => {
      await call('studio.favorite', { jobId: j.id, favorite: next });
      onChanged();
    }, 'Could not change the star');
  };
  const download = (j: JobView, format?: string, name?: string) =>
    void act(async () => {
      const res = await call('studio.download', { jobId: j.id, ...(format ? { format } : {}), ...(name ? { which: 'file' as const, name } : {}) });
      if (res.path) toast('ok', incognitoOn ? 'Saved to the temporary folder (deleted when incognito ends)' : 'Saved', res.path);
    }, 'Could not save the file');
  const removeOne = async (j: JobView) => {
    if (!(await confirm({ title: `Delete "${j.name ?? KIND_LABEL[j.kind] ?? j.kind}"?`, description: 'It is deleted from the server with its files. This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return;
    void act(async () => {
      await call('studio.remove', { jobId: j.id });
      setGone((g) => new Set([...g, j.id]));
      onChanged();
    }, 'Could not delete it');
  };
  const rerun = (j: JobView) => {
    const req = rerunRequest(j);
    const tab = TAB_OF_KIND[j.kind];
    if (!req.kind || req.uploads) {
      if (req.uploads) toast('info', 'Add it again, then make', `The server keeps a job's settings, not its uploads. The form is filled in and waits for ${req.uploads}.`);
      onHandoff('load', j, tab);
      return;
    }
    void act(async () => {
      const made = await call('studio.create', { kind: req.kind!, body: req.body });
      onAdopt?.(made.jobs?.length ? made.jobs : [made]);
      toast('ok', 'Running it again', titleOf(j));
    }, 'The server did not take that');
  };

  /* ------------------------------------------------------- selection */

  const startSelecting = (first?: string) => {
    setSelecting(true);
    if (first) setSel((s) => clickSelect(s, first, order));
  };
  const stopSelecting = () => {
    setSelecting(false);
    setSel(EMPTY_SELECTION);
  };
  const preset = (p: SelectPreset) => {
    setSelecting(true);
    setSel(presetSelect(shown, p, sel.ids));
  };
  /** Everything shown that is older than `days` days, leaving starred items out (they are kept on purpose). */
  const olderThan = (days: number) => {
    const cutoff = Date.now() / 1000 - days * 86_400;
    setSelecting(true);
    setSel({ ids: new Set(shown.filter((j) => !j.favorite && j.created_at < cutoff).map((j) => j.id)), anchor: null });
  };
  const bulk = async (label: string, fn: () => Promise<void>) => {
    setBulkBusy(label);
    try {
      await fn();
    } catch (e) {
      toast('danger', `Could not ${label}`, errorMessage(e));
    } finally {
      setBulkBusy(null);
    }
  };
  const bulkFavorite = (on: boolean) =>
    void bulk(on ? 'star them' : 'unstar them', async () => {
      const ids = selected.map((j) => j.id);
      setFavs((f) => ({ ...f, ...Object.fromEntries(ids.map((id) => [id, on])) }));
      const r = await call('studio.favoriteMany', { jobIds: ids, favorite: on });
      // The ones the server refused go back to how they were.
      const was = new Map(selected.map((j) => [j.id, j.favorite]));
      if (r.failed.length) setFavs((f) => ({ ...f, ...Object.fromEntries(r.failed.map((x) => [x.id, was.get(x.id) ?? !on])) }));
      toast(r.failed.length ? 'warn' : 'ok', bulkSummary(on ? 'Starred' : 'Unstarred', r));
      onChanged();
    });
  const bulkDownload = () =>
    void bulk('save them', async () => {
      const ok = selected.filter((j) => j.state === 'succeeded');
      if (!ok.length) return toast('info', 'Nothing to save', 'Failed and cancelled jobs have no file.');
      const r = await call('studio.downloadMany', { jobIds: ok.map((j) => j.id) });
      if (!r.folder) return;
      toast(r.failed.length ? 'warn' : 'ok', bulkSummary('Saved', r), incognitoOn ? `${r.folder} (deleted when incognito ends)` : r.folder);
    });
  const bulkDelete = async () => {
    const ids = (confirmBulk ?? []).map((j) => j.id);
    if (!ids.length) return;
    try {
      const r = await call('studio.removeMany', { jobIds: ids });
      setGone((g) => new Set([...g, ...r.done]));
      setSel((s) => ({ ids: new Set([...s.ids].filter((id) => !r.done.includes(id))), anchor: null }));
      toast(r.failed.length ? 'warn' : 'ok', bulkSummary('Deleted', r));
      setConfirmBulk(null);
      if (!r.failed.length) setSelecting(false);
      onChanged();
    } catch (e) {
      toast('danger', 'Could not delete them', errorMessage(e));
    }
  };

  // While selecting: Escape stops, Ctrl/Cmd+A selects every shown item, Delete asks to delete the selection.
  useEffect(() => {
    if (!selecting) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (e.key === 'Escape') stopSelecting();
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSel(presetSelect(shown, 'all'));
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selected.length) {
        e.preventDefault();
        setConfirmBulk(selected);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selecting, shown, selected]);

  // The image editor saves a new library image (`studio.derive`); the original stays.
  const saveEdit = async ({ body, download: dl }: ImageEditSave): Promise<void> => {
    if (!editing) return;
    const res = await call('studio.derive', { jobId: editing.id, ...body, ...(dl ? { download: dl } : {}) });
    onChanged();
    toast('ok', 'Saved as a new image', res.path ?? titleOf(res.job));
  };

  // "ASCII art" saves a new library image made on the server (`studio.ascii`); the original stays.
  const saveAscii = async (body: AsciiRequest): Promise<void> => {
    if (!asciiOf) return;
    const job = await call('studio.ascii', { jobId: asciiOf.id, ...body });
    onChanged();
    toast('ok', 'Saved as a new image', titleOf(job));
  };

  const kindOptions = [{ value: '', label: kinds.length > 1 ? 'All kinds here' : KIND_LABEL[kinds[0] ?? ''] ?? 'All' }, ...(kinds.length > 1 ? kinds.map((k) => ({ value: k, label: KIND_LABEL[k] ?? k })) : []), { value: '*', label: 'Every kind' }];
  const filtered = !!(filters.q || filters.favorites || filters.show !== 'all');
  const failedCount = shown.filter((j) => j.state === 'failed' || j.state === 'cancelled').length;
  const selectMenu = [
    { heading: 'Select' },
    { id: 'all', label: `Everything shown (${shown.length})`, icon: <CheckCheck size={15} />, onSelect: () => preset('all') },
    { id: 'failed', label: `Failed and cancelled (${failedCount})`, icon: <CircleX size={15} />, disabled: failedCount === 0, onSelect: () => preset('failed') },
    { id: 'unstarred', label: 'Everything not starred', icon: <StarOff size={15} />, onSelect: () => preset('unstarred') },
    { id: 'week', label: 'Older than a week', hint: 'Starred ones are left out', icon: <Clock size={15} />, onSelect: () => olderThan(7) },
    { id: 'month', label: 'Older than 30 days', hint: 'Starred ones are left out', icon: <Clock size={15} />, onSelect: () => olderThan(30) },
    { id: 'invert', label: 'Invert the selection', icon: <ArrowUpDown size={15} />, onSelect: () => preset('invert') },
    { id: 'none', label: 'Clear the selection', icon: <Circle size={15} />, onSelect: () => preset('none') },
  ];

  return (
    <section className={`sd-gallery${selecting ? ' is-selecting' : ''}`} aria-label="Gallery" data-testid="studio-gallery">
      <div className="sd-gallery__bar">
        <h4 className="sd-sec">
          <IconTile icon={Images} tone="ice" size="xs" /> Gallery {jobs && <Badge size="sm">{shown.length}</Badge>}
        </h4>
        <span className="grow" />
        <Select<string> size="sm" value={filters.kind} onChange={(kind) => onFilters({ ...filters, kind })} options={kindOptions} aria-label="Kind" data-testid="studio-kind-filter" />
        <Input
          size="sm"
          prefix={<Search size={13} />}
          placeholder="Search"
          value={q}
          onChange={(e) => {
            const v = e.target.value;
            setQ(v);
            if (searchTimer.current) clearTimeout(searchTimer.current);
            searchTimer.current = setTimeout(() => onFilters({ ...filters, q: v }), 300);
          }}
          className="sd-search"
          data-testid="studio-search"
        />
        <Tooltip content={filters.favorites ? 'Showing starred only' : 'Show starred only'}>
          <IconButton label="Starred only" variant={filters.favorites ? 'gold' : 'ghost'} size="sm" aria-pressed={filters.favorites} onClick={() => onFilters({ ...filters, favorites: !filters.favorites })} data-testid="studio-fav-filter">
            <Star size={15} fill={filters.favorites ? 'currentColor' : 'none'} />
          </IconButton>
        </Tooltip>
      </div>
      <div className="sd-gallery__bar sd-gallery__bar--sub">
        <span data-testid="studio-show-filter">
          <Segmented<GalleryShow>
            size="sm"
            aria-label="Show only"
            value={filters.show}
            onChange={(show) => onFilters({ ...filters, show })}
            options={[
              { value: 'all', label: 'All', icon: <LayoutGrid size={13} />, title: 'Everything' },
              { value: 'ok', label: 'Done', icon: <CircleCheck size={13} />, title: 'Only what finished' },
              { value: 'failed', label: 'Failed', icon: <CircleX size={13} />, title: 'Only what failed or was cancelled' },
            ]}
          />
        </span>
        {owner && !incognitoOn && <OwnerSwitch {...owner} />}
        <span className="grow" />
        <label className="sd-sort" title="Order of the gallery">
          {SORT_ICON[filters.sort]}
          <Select<GallerySort> size="sm" aria-label="Sort" value={filters.sort} onChange={(sort) => onFilters({ ...filters, sort })} options={SORT_OPTIONS} data-testid="studio-sort" />
        </label>
        <Tooltip content={selecting ? 'Stop selecting (Esc)' : 'Select several to delete, star or save them at once. Tip: Ctrl-click a tile.'}>
          <Button size="sm" variant={selecting ? 'primary' : 'ghost'} icon={<ListChecks size={14} />} aria-pressed={selecting} onClick={() => (selecting ? stopSelecting() : startSelecting())} data-testid="studio-select-mode" disabled={!shown.length && !selecting}>
            {selecting ? 'Done' : 'Select'}
          </Button>
        </Tooltip>
      </div>
      {selecting && (
        <div className="sd-selbar" role="toolbar" aria-label="Selected items" data-testid="studio-selbar">
          <span className="sd-selbar__count" data-testid="studio-sel-count">
            <SquareCheckBig size={15} /> {selected.length} selected
          </span>
          <Menu
            label="Select"
            align="start"
            trigger={
              <Button size="sm" variant="ghost" icon={<SquareDashedMousePointer size={14} />} data-testid="studio-sel-menu">
                Select…
              </Button>
            }
            items={selectMenu}
          />
          <span className="grow" />
          <Tooltip content="Star the selected items">
            <Button size="sm" variant="ghost" icon={<Star size={14} />} disabled={!selected.length || !!bulkBusy} onClick={() => bulkFavorite(true)} data-testid="studio-bulk-star">
              Star
            </Button>
          </Tooltip>
          <Tooltip content="Take the star off the selected items">
            <Button size="sm" variant="ghost" icon={<StarOff size={14} />} disabled={!selected.length || !!bulkBusy} onClick={() => bulkFavorite(false)} data-testid="studio-bulk-unstar">
              Unstar
            </Button>
          </Tooltip>
          <Tooltip content={incognitoOn ? 'Save them into the temporary folder' : 'Save their files into one folder you pick'}>
            <Button size="sm" variant="ghost" icon={<Download size={14} />} disabled={!selected.length || !!bulkBusy} loading={bulkBusy === 'save them'} onClick={bulkDownload} data-testid="studio-bulk-download">
              Save
            </Button>
          </Tooltip>
          <Tooltip content="Delete the selected items (Del)">
            <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={!selected.length || !!bulkBusy} onClick={() => setConfirmBulk(selected)} data-testid="studio-bulk-delete">
              Delete{selected.length ? ` ${selected.length}` : ''}
            </Button>
          </Tooltip>
          <IconButton label="Stop selecting" variant="ghost" size="sm" onClick={stopSelecting}>
            <X size={15} />
          </IconButton>
        </div>
      )}
      {error && !jobs ? (
        <EmptyState compact illustration={<EmptyScene name="error" />} artWidth={200} title="The gallery could not be read" description={error} />
      ) : !jobs ? (
        <div className="sd-grid">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} height={180} radius={14} />
          ))}
        </div>
      ) : shown.length === 0 ? (
        <EmptyState
          compact
          illustration={<EmptyScene name={filtered ? (filters.show === 'failed' ? 'all-done' : 'no-results') : emptyScene} />}
          artWidth={220}
          title={filtered ? (filters.show === 'failed' ? 'Nothing failed' : 'Nothing matches') : emptyTitle}
          description={filtered ? (filters.show === 'failed' ? 'Every job here finished. Nice.' : 'Try another search, or show every job.') : emptyText}
        />
      ) : (
        <div className="sd-grid">
          {shown.map((j) => {
            const fav = j.favorite;
            const ok = j.state === 'succeeded';
            const isPic = j.kind === 'image' || j.kind === 'cutout';
            const on = sel.ids.has(j.id);
            const canRerun = !!rerunRequest(j).kind;
            const items = [
              { id: 'details', label: 'Details', icon: <Info size={15} />, onSelect: () => setDetails(j) },
              ...(ok ? [{ id: 'send', label: 'Send to session…', icon: <FolderInput size={15} />, onSelect: () => setSending(j) }] : []),
              ...(ok ? [{ id: 'download', label: incognitoOn ? 'Save to the temporary folder' : 'Download…', icon: <Download size={15} />, onSelect: () => download(j) }] : []),
              ...(ok && j.kind === '3d' ? exportMenuFormats(exportFormats).map((f) => { const Icon = FORMAT_ICONS[f.id] ?? Box; return { id: `export-${f.id}`, label: `Export as ${f.label}…`, hint: f.hint, icon: <Icon size={15} />, onSelect: () => download(j, f.id) }; }) : []),
              ...(ok ? songExtraFiles(j).map((f) => ({ id: `file-${f.name}`, label: `Download ${f.label.toLowerCase()}…`, icon: <Download size={15} />, onSelect: () => download(j, undefined, f.name) })) : []),
              ...(ok && j.kind === 'music' ? [{ id: 'sing', label: 'Sing in a library voice…', icon: <MicVocal size={15} />, hint: 'Your cloned voices', onSelect: () => setSinging(j) }] : []),
              ...(canTranslate(j) ? [{ id: 'translate', label: 'Translate…', icon: <Languages size={15} />, hint: j.kind === 'music' ? 'The same song in another language' : 'The same clip in another language', onSelect: () => setTranslating(j) }] : []),
              ...(ok && j.kind === 'music' ? [{ id: 'mix', label: 'Mix stems…', icon: <SlidersHorizontal size={15} />, hint: 'Levels, EQ, balance; save as a new take', onSelect: () => setMixing(j) }] : []),
              ...(ok && j.kind === 'music' ? [{ id: 'style-ref', label: 'Use as style reference', icon: <AudioLines size={15} />, onSelect: () => onHandoff('reference', j, 'music') }] : []),
              ...(ok && isPic ? [{ id: 'edit', label: 'Crop, turn & resize…', icon: <Crop size={15} />, onSelect: () => setEditing(j) }] : []),
              ...(ok && isPic ? [{ id: 'ascii', label: 'ASCII art…', hint: 'Redraw it with characters', icon: <Terminal size={15} />, onSelect: () => setAsciiOf(j) }] : []),
              ...(ok && canSplitSong(j)
                ? [{ id: 'stems', label: 'Split vocals / backing', hint: 'Two files: the voice alone and the music alone', icon: <Split size={15} />, onSelect: () => void act(async () => {
                  await call('studio.musicStems', { job_id: j.id });
                  toast('ok', 'Splitting into vocals and backing track', 'It appears as a new song with both stems.');
                  onChanged();
                }, 'Could not split it') }]
                : []),
              ...(ok && j.kind === 'music' ? [
                { id: 'cover-upgrade', label: 'Upgrade cover', hint: 'The same picture, bigger and sharper', icon: <ImageUp size={15} />, onSelect: () => void act(async () => { await call('studio.musicCover', { job_id: j.id, action: 'upgrade' }); toast('ok', 'Upgrading the cover', 'It shows on the song when it is done.'); }, 'Could not upgrade the cover') },
                { id: 'cover-new', label: 'New cover', hint: 'Paint a fresh one', icon: <ImagePlus size={15} />, onSelect: () => void act(async () => { await call('studio.musicCover', { job_id: j.id, action: 'new' }); toast('ok', 'Painting a new cover', 'It shows on the song in a few seconds.'); }, 'Could not paint a new cover') },
              ] : []),
              ...(ok && j.kind === 'music' ? [{ id: 'edit-song', label: 'Edit song…', hint: 'Repaint a part, make a cover or extend it', icon: <WandSparkles size={15} />, onSelect: () => onHandoff('edit', j, 'music') }] : []),
              ...(ok && isPic ? [{ id: 'ref', label: 'Use as reference', icon: <ImagePlus size={15} />, onSelect: () => onHandoff('reference', j, 'images') }] : []),
              ...(ok && j.kind === 'image' ? [{ id: 'cut', label: 'Cut out', icon: <Scissors size={15} />, onSelect: () => onHandoff('source', j, 'images') }] : []),
              ...(ok && isPic && canUpscale ? upscaleChoices(sizeOfJob(j)?.width ?? null, sizeOfJob(j)?.height ?? null).map((c) => ({ id: `upscale-${c.scale}`, label: `Upscale ${c.label}`, hint: c.hint, icon: <Maximize2 size={15} />, onSelect: () => upscale(j, c.scale) })) : []),
              ...(ok && (isPic || j.kind === 'video') ? [{ heading: 'Send to' }] : []),
              ...(ok && isPic ? [{ id: '3d', label: 'Make 3D', hint: 'Turn the picture into a 3D model', icon: <Box size={15} />, onSelect: () => onHandoff('source', j, '3d') }] : []),
              ...(ok && isPic ? [{ id: 'video', label: 'Animate (video)', hint: 'The clip begins on this picture', icon: <Layers size={15} />, onSelect: () => onHandoff('source', j, 'video') }] : []),
              ...(ok && j.kind === 'video' ? [{ id: 'next-clip', label: 'Continue the clip', hint: 'Its last frame starts the next clip', icon: <SkipForward size={15} />, onSelect: () => onHandoff('source', j, 'video') }] : []),
              ...(ok && j.kind === 'video' ? [{ id: 'extend', label: 'Extend this clip…', icon: <FastForward size={15} />, onSelect: () => setExtending(j) }] : []),
              ...(ok && j.kind === 'video' && !incognitoOn && chainOf(j, done).length > 1 ? [{ id: 'join', label: `Join parts 1-${chainOf(j, done).length} into one video`, icon: <Combine size={15} />, onSelect: () => void joinChain(chainOf(j, done), (tone, title, body) => toast(tone, title, body), onChanged) }] : []),
              { separator: true as const },
              ...(canRerun ? [{ id: 'rerun', label: 'Run again', icon: <RotateCcw size={15} />, hint: 'Same settings and inputs, nothing to upload', onSelect: () => again(j) }] : []),
              ...(canRerun && j.kind !== 'cutout' && j.model !== 'image-upscale' ? [{ id: 'again-seed', label: 'Run with a new seed', hint: 'Same inputs, a different take', icon: <Dices size={15} />, onSelect: () => again(j, 'random') }] : []),
              { id: 'load', label: 'Load settings', icon: <Sparkles size={15} />, onSelect: () => onHandoff('load', j) },
              { id: 'rename', label: 'Rename…', icon: <PencilLine size={15} />, onSelect: () => setRenaming(j) },
              { id: 'select', label: on ? 'Unselect' : 'Select', icon: <ListChecks size={15} />, onSelect: () => startSelecting(j.id) },
              { separator: true as const },
              { id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => void removeOne(j) },
            ];
            return (
              <article
                key={j.id}
                className={`sd-tile${j.kind === 'cutout' ? ' is-cutout' : ''}${on ? ' is-selected' : ''}`}
                data-testid="studio-tile"
                data-kind={j.kind}
                data-state={j.state}
                data-selected={on || undefined}
                draggable={ok && !selecting}
                onDragStart={(e) => {
                  e.dataTransfer.setData(MEDIA_DRAG_TYPE, `${j.id}|${j.kind}`);
                  e.dataTransfer.effectAllowed = 'copy';
                  setDragging(true);
                }}
                onDragEnd={() => setDragging(false)}
              >
                <button
                  type="button"
                  className="sd-tile__pic"
                  onClick={(e) => {
                    if (selecting) setSel((s) => clickSelect(s, j.id, order, e.shiftKey));
                    else if (e.ctrlKey || e.metaKey) startSelecting(j.id);
                    else open(j);
                  }}
                  aria-label={selecting ? `${on ? 'Unselect' : 'Select'} ${titleOf(j)}` : ok ? `View ${titleOf(j)}` : `Details of ${titleOf(j)}`}
                  aria-pressed={selecting ? on : undefined}
                  data-testid="studio-tile-open"
                >
                  <JobThumb jobId={j.id} kind={j.kind} hasThumb={j.has_thumb} alt={titleOf(j)} cover={coverVersion(j as { kind: string; cover?: unknown })} />
                  {selecting && (
                    <span className="sd-tile__check" aria-hidden data-testid="studio-tile-check">
                      {on ? <CircleCheck size={22} /> : <Circle size={22} />}
                    </span>
                  )}
                  {ok && songCommercialUse(j) === false && (
                    <Tooltip content="Made with LeVo 2: personal, research and education use only">
                      <span className="sd-tile__licence" data-testid="studio-tile-personal">
                        <ShieldAlert size={12} /> Personal use only
                      </span>
                    </Tooltip>
                  )}
                  {ok && j.kind === 'video' && partOf(j) && (
                    <span className="sd-tile__part" data-testid="studio-tile-part">
                      <FastForward size={11} /> Part {partOf(j)}
                    </span>
                  )}
                  {!ok && (
                    <span className="sd-tile__state">
                      <AlertTriangle size={12} /> {j.state === 'failed' ? (j.error?.message ?? 'Failed') : 'Cancelled'}
                    </span>
                  )}
                </button>
                <div className="sd-tile__foot">
                  <KindIcon kind={j.kind} size="xs" className="sd-tile__kind" />
                  <div className="sd-tile__text">
                    <span className="truncate sd-tile__name" title={titleOf(j)}>
                      {titleOf(j)}
                    </span>
                    <span className="muted tiny sd-tile__meta">
                      {KIND_LABEL[j.kind] ?? j.kind} · {formatRelativeTime(j.created_at * 1000)}
                    </span>
                  </div>
                  <CallbackBadge job={j} />
                  <IconButton label={fav ? 'Unstar' : 'Star'} variant="ghost" size="sm" onClick={() => favorite(j)} aria-pressed={fav} data-testid="studio-fav">
                    <Star size={15} fill={fav ? 'currentColor' : 'none'} className={fav ? 'sd-star' : undefined} />
                  </IconButton>
                  <Menu
                    label={`Actions for ${titleOf(j)}`}
                    trigger={
                      <IconButton label="More" variant="ghost" size="sm" data-testid="studio-tile-menu">
                        <MoreHorizontal size={15} />
                      </IconButton>
                    }
                    items={items}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}
      <ImageEditor
        open={!!editing}
        onClose={() => setEditing(null)}
        src={editing ? (urls[editing.id] ?? null) : null}
        size={editing ? sizeOfJob(editing) : null}
        transparent={editing?.kind === 'cutout'}
        sourceName={editing ? titleOf(editing) : ''}
        onSave={saveEdit}
        errorText={errorMessage}
      />
      <AsciiArtDialog
        open={!!asciiOf}
        onClose={() => setAsciiOf(null)}
        src={asciiOf ? (urls[asciiOf.id] ?? null) : null}
        size={asciiOf ? sizeOfJob(asciiOf) : null}
        sourceName={asciiOf ? titleOf(asciiOf) : ''}
        onSave={saveAscii}
        errorText={errorMessage}
      />
      <ImageLightbox
        images={images}
        index={lightbox !== null && images[lightbox]?.src ? lightbox : null}
        onIndexChange={setLightbox}
        label="Picture viewer"
        actions={(i) => {
          const j = pictures[i];
          if (!j) return null;
          return (
            <>
              <button type="button" className="mp-lbx__act" onClick={() => (setLightbox(null), setSending(j))}>
                <FolderInput size={13} /> Send to session
              </button>
              <button type="button" className="mp-lbx__act" onClick={() => download(j)}>
                <Download size={13} /> Download
              </button>
              <button type="button" className="mp-lbx__act" onClick={() => (setLightbox(null), setEditing(j))} data-testid="studio-edit-image">
                <Crop size={13} /> Crop, turn &amp; resize
              </button>
              <button type="button" className="mp-lbx__act" onClick={() => (setLightbox(null), onHandoff('source', j, '3d'))}>
                <Box size={13} /> Make 3D
              </button>
              <button type="button" className="mp-lbx__act" onClick={() => (setLightbox(null), setDetails(j))}>
                <Info size={13} /> Details
              </button>
            </>
          );
        }}
      />
      <JobViewer job={viewing} onClose={() => setViewing(null)} onChanged={onChanged} />
      <SendToSessionDialog job={sending} onClose={() => setSending(null)} />
      <DetailsDialog job={details} onClose={() => setDetails(null)} actions={{ rename: setRenaming, rerun, load: (j) => onHandoff('load', j, TAB_OF_KIND[j.kind]), remove: removeOne, translate: setTranslating }} />
      <DetailsDialog job={details} onClose={() => setDetails(null)} actions={{ rename: setRenaming, rerun, load: (j) => onHandoff('load', j, TAB_OF_KIND[j.kind]), remove: removeOne, mix: setMixing }} />
      <RenameDialog
        job={renaming}
        onClose={() => setRenaming(null)}
        onRenamed={(j) => {
          setNames((n) => ({ ...n, [j.id]: j.name }));
          onChanged();
        }}
      />
      <SingDialog song={singing} onClose={() => setSinging(null)} onMade={(made) => onAdopt?.(made)} />
      <TranslateJobDialog job={translating} onClose={() => setTranslating(null)} onMade={(made) => (toast('ok', 'Translation started', 'It appears next to the original when it is ready.'), onAdopt?.(made), onChanged())} />
      <MixerDialog jobId={mixing?.id ?? null} title={mixing ? titleOf(mixing) : ''} canWrite={!incognitoOn} onClose={() => setMixing(null)} onRendered={(made) => onAdopt?.(made)} />
      <BulkDeleteDialog jobs={confirmBulk} onClose={() => setConfirmBulk(null)} onConfirm={bulkDelete} />
      <ExtendClipDialog job={extending} onClose={() => setExtending(null)} onDone={(title) => (toast('ok', 'Continuation queued', title), onChanged())} />
      <SessionDock visible={dragging} />
    </section>
  );
}


export { KIND_LABEL as STUDIO_KIND_LABEL };
export type { ModelKind };
