import { memo, useCallback, useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, Box, Cpu, Crop, Download, Expand, FastForward, Film, ImagePlus, Info, KeyRound, Languages, Mic, MoreHorizontal, Music2, PencilLine, Ratio, RotateCcw, Scissors, Search, ShieldAlert, ShieldCheck, Split, Star, Terminal, Timer, Trash2, Triangle, Wand2, X, SlidersHorizontal } from 'lucide-react';
import { StemsBadge, StemsPlayers, canSplit, isStemsJob } from './stems';
import {
  Badge, Button, EmptyScene, EmptySearch, EmptyState, ErrorCrumbs, IconButton, Input, JobStateIcon, JobStateTag, KindIcon, Menu, Segmented, Select, Skeleton, Tooltip,
  formatBytes, formatInt, formatRelativeTime, formatSeconds,
} from '@moonpie/ui';
import type { EmptySceneName, MenuEntry } from '@moonpie/ui';
import { api } from '../../api';
import { AuthImg } from './blobs';
import { JobAudio, JobModel, JobThumb, JobVideo } from './media';
import { ExportPanel } from './ExportPanel';
import { SongPlayer } from './SongPlayer';
import { CoverArt, CoverStudio } from './song-cover';
import { aspectOf, bytesOf, durationOf, filesOf, ms, num, promptOf, sizeOf, titleOf } from './util';
import type { Job, ResultFile } from './util';
import type { StudioKind } from './kinds';
import { SequenceTag, canExtend } from './videoExtend';
import { SendToButton, againEntries, sendToEntries } from './sendTo';
import { UpscaleButton } from './upscale';
import type { SendTarget } from './sendTo';
import type { RerunRequest } from '../../api';
import { SongEditButton, songEditEntries } from './music-edit';
import { canTranslate } from './translate';
import { WorkflowCardButton, workflowMenuEntries } from '../workflows/media-dialogs';
import type { MusicEditMode } from '@moonpie/shared';
import { BulkBar, SelectMark, SelectToggle } from '../library/bulk';
import { SelectionContext, useSelection } from '../library/selection';

export interface GalleryActions {
  /** Open the shared job drawer. */
  details(job: Job): void;
  /** Open the image lightbox. */
  view(job: Job): void;
  remove(job: Job): void;
  retry(job: Job): void;
  download(job: Job, file?: ResultFile): void | Promise<unknown>;
  to3d(job: Job): void;
  cutout(job: Job): void;
  /** A bigger copy of a finished picture (upscale.tsx); absent when the server has no upscaler. */
  upscale?(job: Job, scale: number): void;
  /** Crop, turn, flip or resize a picture into a new one (the image editor). */
  edit?(job: Job): void;
  /** Redraw a picture as photorealistic ASCII art, a new image (AsciiArt.tsx). */
  ascii?(job: Job): void;
  reference(job: Job): void;
  /** Sing a finished song again in a voice of the caller's library. */
  voice?(job: Job): void;
  /** Split a finished song into vocals and backing track (stems.tsx). */
  stems?(job: Job): void;
  /** Open the stem mixer of a finished song (music-mixer.tsx). */
  mix?(job: Job): void;
  /** Open the song editor (repaint a part, make a cover, extend) on a finished song. */
  editSong?(job: Job, mode?: MusicEditMode): void;
  /** A new clip or song in another language (translate.tsx). */
  translate?(job: Job): void;
  /** Fill the form with the settings of this job. */
  load?(job: Job): void;
  /** A new clip that carries on where this video ends (videoExtend.tsx). */
  extend?(job: Job): void;
  /** Ask for a new name (a small dialog). */
  rename(job: Job): void;
  favorite(job: Job, on: boolean): void;
  /** Ids of the starred jobs of this tab (`JobView.favorite`). */
  favorites: ReadonlySet<string>;
  canWrite: boolean;
  /** The 3D studio can be reached from here (and the caller may use it). */
  has3d: boolean;
  /** Run the job again with its stored inputs (`POST /v1/jobs/{id}/rerun`), optionally with a new seed. */
  again?(job: Job, change?: RerunRequest): void;
  /** Hand a finished result to another studio (start frame, avatar look, 3D, next clip). */
  sendTo?(job: Job, to: SendTarget): void;
  /** The destinations this Studio can reach (`sendTo`). */
  reachable?: ReadonlySet<SendTarget>;
  /** Mass actions: drop these from the list (deleted on the server). Without it the gallery reloads. */
  forget?(ids: string[]): void;
  /** Mass actions: the server changed this job (favourite, tags). */
  patch?(job: Job): void;
  /** Load the list again. */
  refresh?(): void;
}

type StateFilter = 'all' | 'succeeded' | 'failed' | 'starred';
type Sort = 'newest' | 'oldest' | 'name';
type TypeFilter = 'all' | 'image' | 'cutout';

export interface GalleryProps {
  tab: StudioKind;
  /** The "Only mine" / "Everyone" switch (null for accounts that only ever see their own). */
  ownerToggle?: ReactNode;
  /** Finished jobs (succeeded, failed, cancelled). */
  jobs: Job[];
  /** How many finished and active jobs the server has for this tab (may exceed what is loaded). */
  total: number;
  loaded: number;
  loading: boolean;
  error: Error | null;
  fresh: ReadonlySet<string>;
  actions: GalleryActions;
  onRetryLoad: () => void;
}

const enter = (i: number, fresh: boolean) =>
  fresh
    ? { initial: false as const }
    : { initial: { opacity: 0, y: 14 }, animate: { opacity: 1, y: 0 }, transition: { delay: Math.min(i, 14) * 0.035, duration: 0.32, ease: [0.2, 0.8, 0.2, 1] as const } };

/**
 * Tiles are memoised (UI-12): a progress event of an active job, or a keystroke in the search, must not draw 200
 * finished tiles again, and every drawn `motion.li` with a layout id is measured by Motion. `i` only sets the
 * entrance delay, which plays on mount, so a tile whose index moved does not need drawing again.
 */
export function sameTile<P extends { i: number }>(prev: Readonly<P>, next: Readonly<P>): boolean {
  for (const key of Object.keys(next) as (keyof P)[]) if (key !== 'i' && !Object.is(prev[key], next[key])) return false;
  return Object.keys(prev).length === Object.keys(next).length;
}

function menuFor(job: Job, a: GalleryActions): MenuEntry[] {
  const files = filesOf(job);
  const items: MenuEntry[] = [{ id: 'details', label: 'Details', icon: <Info size={15} />, onSelect: () => a.details(job) }];
  if (files.length) {
    items.push({ heading: 'Download' });
    for (const f of files) items.push({ id: `dl-${f.id}`, label: f.label, hint: f.hint, icon: <Download size={15} />, onSelect: () => a.download(job, f) });
  }
  if (a.canWrite) {
    items.push({ separator: true });
    items.push({ id: 'rename', label: 'Rename', icon: <PencilLine size={15} />, onSelect: () => a.rename(job) });
    if (job.state !== 'succeeded') items.push({ id: 'retry', label: 'Run again', icon: <RotateCcw size={15} />, onSelect: () => a.retry(job) });
    else if (a.again) items.push(...againEntries(job, a.again));
    if (job.kind === 'music' && job.state === 'succeeded') {
      if (a.load) { const load = a.load; items.push({ id: 'reuse', label: 'Reuse settings', hint: 'Style, lyrics and seed back in the form', icon: <RotateCcw size={15} />, onSelect: () => load(job) }); }
      items.push({ id: 'reference', label: 'Use as style reference', hint: 'A new song that sounds like this one', icon: <Music2 size={15} />, onSelect: () => a.reference(job) });
      if (a.voice && job.params['instrumental'] !== true) { const voice = a.voice; items.push({ id: 'voice', label: 'Sing in a library voice', hint: 'The same song, sung by a voice you added', icon: <Mic size={15} />, onSelect: () => voice(job) }); }
      if (a.mix) { const mix = a.mix; items.push({ id: 'mix', label: 'Mix stems…', hint: 'Vocal and backing levels, EQ, balance; save as a new take', icon: <SlidersHorizontal size={15} />, onSelect: () => mix(job) }); }
      if (a.stems && canSplit(job)) { const stems = a.stems; items.push({ id: 'stems', label: 'Split vocals / backing', hint: 'Two files: the voice alone and the music alone', icon: <Split size={15} />, onSelect: () => stems(job) }); }
      if (a.editSong) items.push(...songEditEntries(job, a.editSong));
    }
    if (a.translate && canTranslate(job)) { const translate = a.translate; items.push({ id: 'translate', label: 'Translate…', hint: job.kind === 'music' ? 'The same song sung in another language' : 'The same clip in another language, same voice', icon: <Languages size={15} />, onSelect: () => translate(job) }); }
    items.push(...workflowMenuEntries(job));
    if (a.extend && canExtend(job)) { const extend = a.extend; items.push({ id: 'extend', label: 'Extend this clip', hint: 'A new clip that carries on from the end', icon: <FastForward size={15} />, onSelect: () => extend(job) }); }
    if (a.sendTo && a.reachable) {
      const send = sendToEntries(job, a.reachable, a.sendTo);
      if (send.length) items.push({ separator: true }, ...send, { separator: true });
    }
    items.push({ id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => a.remove(job) });
  }
  return items;
}

const MoreMenu = ({ job, a }: { job: Job; a: GalleryActions }) => (
  <Menu label={`Actions for ${titleOf(job)}`} trigger={<IconButton label={`Actions for ${titleOf(job)}`} size="sm" variant="ghost"><MoreHorizontal size={16} /></IconButton>} items={menuFor(job, a)} />
);

/** A job that did not finish: the error and a way to run it again. */
function Unfinished({ job, a, className = '' }: { job: Job; a: GalleryActions; className?: string }) {
  const failed = job.state === 'failed';
  return (
    <div className={`st-fail st-fail--${job.state} ${className}`}>
      <div className="st-fail__head">
        <JobStateIcon state={job.state} tile size="sm" className="st-fail__icon" />
        <b className="mp-truncate">{titleOf(job)}</b>
        <JobStateTag state={job.state} size="sm">{failed ? 'Failed' : 'Cancelled'}</JobStateTag>
      </div>
      <p className="st-fail__msg">{failed ? job.error?.message ?? 'The job stopped with an error.' : 'Cancelled before it finished.'}</p>
      <div className="st-fail__foot">
        <span className="mp-dim">{formatRelativeTime(ms(job.finished_at ?? job.created_at))}</span>
        <span className="mp-grow" />
        <Button size="sm" variant="ghost" onClick={() => a.details(job)}>Details</Button>
        {a.canWrite && <Button size="sm" variant="outline" icon={<RotateCcw size={13} />} onClick={() => a.retry(job)}>Retry</Button>}
        {a.canWrite && <IconButton data-testid="job-delete" size="sm" variant="ghost" label={`Delete ${titleOf(job)}`} onClick={() => a.remove(job)}><Trash2 size={14} /></IconButton>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- images

const ImageTile = memo(function ImageTile({ job, i, fresh, a }: { job: Job; i: number; fresh: boolean; a: GalleryActions }) {
  const ok = job.state === 'succeeded';
  const ar = ok ? Math.max(0.56, Math.min(2.2, aspectOf(job))) : 1.25;
  const title = titleOf(job);
  const size = sizeOf(job);
  const starred = job.favorite;
  return (
    <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} className="st-tile" style={{ ['--ar' as string]: ar }} {...enter(i, fresh)} exit={{ opacity: 0, scale: 0.9 }}><SelectMark id={job.id} title={titleOf(job)} />
      {ok ? (
        <div className={`st-img${job.kind === 'cutout' ? ' st-checker' : ''}`}>
          <button type="button" data-testid="image-open" className="st-img__open" onClick={() => a.view(job)} aria-label={`Open ${title}`}>
            <JobThumb job={job} />
          </button>
          {job.kind === 'cutout' && <span className="st-img__tag"><Scissors size={11} aria-hidden /> Cutout</span>}
          {job.model === 'image-upscale' && <span className="st-img__tag" data-testid="upscaled-tag"><Expand size={11} aria-hidden /> Upscaled</span>}
          {job.op === 'ascii' && <span className="st-img__tag" data-testid="ascii-tag"><Terminal size={11} aria-hidden /> ASCII</span>}
          {(a.canWrite || starred) && (
            <button type="button" className={`st-img__star${starred ? ' is-on' : ''}`} aria-pressed={starred} disabled={!a.canWrite} aria-label={starred ? `Remove ${title} from favourites` : `Add ${title} to favourites`} onClick={() => a.favorite(job, !starred)}>
              <Star size={14} fill={starred ? 'currentColor' : 'none'} aria-hidden />
            </button>
          )}
          <div className="st-img__cap">
            <span className="mp-truncate">{title}</span>
            {size && <small className="mp-num">{size.width}×{size.height}</small>}
          </div>
          <div className="st-img__acts">
            <Tooltip content="Download"><button type="button" aria-label={`Download ${title}`} onClick={() => a.download(job)}><Download size={14} /></button></Tooltip>
            {a.canWrite && a.has3d && <Tooltip content="Send to 3D"><button type="button" aria-label={`Send ${title} to 3D`} onClick={() => a.to3d(job)}><Box size={14} /></button></Tooltip>}
            {a.canWrite && a.edit && <Tooltip content="Crop, turn or resize"><button type="button" data-testid="image-edit" aria-label={`Crop, turn or resize ${title}`} onClick={() => a.edit?.(job)}><Crop size={14} /></button></Tooltip>}
            {a.canWrite && a.ascii && <Tooltip content="ASCII art"><button type="button" data-testid="image-ascii" aria-label={`Redraw ${title} as ASCII art`} onClick={() => a.ascii?.(job)}><Terminal size={14} /></button></Tooltip>}
            {a.canWrite && job.kind === 'image' && <Tooltip content="Remove background"><button type="button" aria-label={`Remove the background of ${title}`} onClick={() => a.cutout(job)}><Scissors size={14} /></button></Tooltip>}
            {a.canWrite && a.upscale && <UpscaleButton job={job} upscale={a.upscale} />}
            {a.canWrite && <Tooltip content="Use as reference"><button type="button" aria-label={`Use ${title} as a reference`} onClick={() => a.reference(job)}><ImagePlus size={14} /></button></Tooltip>}
            {a.canWrite && a.sendTo && a.reachable && <SendToButton job={job} reachable={a.reachable} send={a.sendTo} />}
            <Tooltip content="Details"><button type="button" aria-label={`Details of ${title}`} onClick={() => a.details(job)}><Info size={14} /></button></Tooltip>
            {a.canWrite && <Tooltip content="Delete"><button type="button" className="is-danger" aria-label={`Delete ${title}`} onClick={() => a.remove(job)}><Trash2 size={14} /></button></Tooltip>}
          </div>
        </div>
      ) : (
        <Unfinished job={job} a={a} className="st-fail--tile" />
      )}
    </motion.li>
  );
}, sameTile);

// ---------------------------------------------------------------- 3D

const AssetCard = memo(function AssetCard({ job, i, fresh, a, selected, onSelect }: { job: Job; i: number; fresh: boolean; a: GalleryActions; selected: boolean; onSelect: (id: string) => void }) {
  if (job.state !== 'succeeded') {
    return <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} {...enter(i, fresh)} exit={{ opacity: 0, scale: 0.9 }}><SelectMark id={job.id} title={titleOf(job)} /><Unfinished job={job} a={a} /></motion.li>;
  }
  const title = titleOf(job);
  const faces = num(job.metadata['faces']);
  return (
    <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} className={`st-asset${selected ? ' is-on' : ''}`} {...enter(i, fresh)} exit={{ opacity: 0, scale: 0.9 }}><SelectMark id={job.id} title={titleOf(job)} />
      <button type="button" data-testid="asset-open" className="st-asset__stage" onClick={() => onSelect(job.id)} aria-pressed={selected} aria-label={`View ${title} in 3D`}>
        <span className="st-asset__floor" aria-hidden />
        {/* The thumbnail is the viewer's own snapshot, stored the first time someone opens the model; `has_thumb` says whether there is one to ask for. */}
        <AuthImg src={job.has_thumb ? (job.thumb_url ?? api.jobs.urls.assetThumb(job.id)) : null} alt="" loading="lazy" draggable={false} fallback={<span className="st-asset__blank" aria-hidden><KindIcon kind="3d" size="xl" variant="solid" /></span>} />
        <span className="st-asset__hint"><Box size={13} aria-hidden /> {selected ? 'On the turntable' : 'View in 3D'}</span>
      </button>
      <div className="st-asset__info">
        <div className="mp-grow" style={{ minWidth: 0 }}>
          <b className="mp-truncate">{title}</b>
          <small className="st-asset__meta mp-num">
            {faces !== null && <span><Triangle size={11} aria-hidden /> {formatInt(faces)} faces</span>}
            <span><Cpu size={11} aria-hidden /> {String(job.params['engine'] ?? job.model)}</span>
            <span>{formatRelativeTime(ms(job.finished_at ?? job.created_at))}</span>
          </small>
        </div>
        <MoreMenu job={job} a={a} />
      </div>
    </motion.li>
  );
}, sameTile);

function AssetStage({ job, a, onClose }: { job: Job; a: GalleryActions; onClose: () => void }) {
  const files = filesOf(job);
  const faces = num(job.metadata['faces']);
  const vertices = num(job.metadata['vertices']);
  const [bench, setBench] = useState(false);
  return (
    <motion.div data-testid="asset-stage" className="st-stage" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}>
      <div className="st-stage__in">
        <div className="st-stage__view">
          <JobModel key={job.id} job={job} height={400} canThumb={a.canWrite} hasThumb={job.has_thumb} />
        </div>
        <aside className="st-stage__side">
          <div className="st-stage__head">
            <div style={{ minWidth: 0 }}>
              <div className="mp-eyebrow">On the turntable</div>
              <h3 className="mp-truncate">{titleOf(job)}</h3>
            </div>
            <IconButton label="Close the 3D viewer" size="sm" variant="ghost" onClick={onClose}><X size={16} /></IconButton>
          </div>
          <dl className="st-stage__stats">
            <div><dt>Vertices</dt><dd className="mp-num">{formatInt(vertices)}</dd></div>
            <div><dt>Faces</dt><dd className="mp-num">{formatInt(faces)}</dd></div>
            <div><dt>Raw mesh</dt><dd className="mp-num">{formatBytes(bytesOf(job))}</dd></div>
            <div><dt>Seed</dt><dd className="mp-num">{String(job.params['seed'] ?? '—')}</dd></div>
          </dl>
          <div className="st-stage__acts">
            {files.map((f, i) => (
              <Button key={f.id} variant={i === 0 ? 'primary' : 'outline'} icon={<Download size={15} />} onClick={() => a.download(job, f)}>
                {i === 0 ? 'Download GLB' : f.label}
              </Button>
            ))}
            <Button variant="ghost" icon={<Info size={15} />} onClick={() => a.details(job)}>Details</Button>
          </div>
          <Button variant={bench ? 'gold' : 'outline'} active={bench} icon={<Wand2 size={15} />} aria-expanded={bench} onClick={() => setBench((v) => !v)} title="FBX, OBJ, USDZ, STL and more; PBR textures, fewer faces, parts">
            {bench ? 'Hide the workbench' : 'Export & parts…'}
          </Button>
          <p className="st-stage__tip">Drag to turn, scroll to zoom. The buttons on the viewer toggle spin, wireframe and full screen.</p>
        </aside>
      </div>
      {bench && <ExportPanel key={job.id} job={job} canWrite={a.canWrite} onClose={() => setBench(false)} />}
    </motion.div>
  );
}

// ---------------------------------------------------------------- sound and voice

const AudioRow = memo(function AudioRow({ job, i, fresh, a, voice }: { job: Job; i: number; fresh: boolean; a: GalleryActions; voice: boolean }) {
  if (job.state !== 'succeeded') {
    return <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} {...enter(i, fresh)} exit={{ opacity: 0 }}><SelectMark id={job.id} title={titleOf(job)} /><Unfinished job={job} a={a} /></motion.li>;
  }
  const title = titleOf(job);
  const when = formatRelativeTime(ms(job.finished_at ?? job.created_at));
  return (
    <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} className={`st-arow${voice ? ' st-arow--voice' : ''}`} {...enter(i, fresh)} exit={{ opacity: 0 }}><SelectMark id={job.id} title={titleOf(job)} />
      <div className="st-arow__head">
        <KindIcon kind={job.kind} size="md" className="st-arow__icon" />
        <div className="st-arow__titles">
          <b className="mp-truncate">{voice ? (job.name ?? String(job.params['voice_name'] ?? job.params['voice'] ?? 'Voice')) : title}</b>
          {voice ? <small>{(num(job.params['speed']) ?? 1).toFixed(2)}× · {String(job.params['response_format'] ?? '')} · {when}</small> : <small className="mp-truncate">{job.name ? promptOf(job) : when}</small>}
        </div>
        <div className="st-arow__meta">
          {!voice && <Badge size="sm" tone="neutral" icon={<Cpu size={11} />}>{job.params['engine'] === 'sa3' ? 'Stable Audio 3' : 'MOSS'}</Badge>}
          <span className="st-arow__stat mp-num mp-dim"><Timer size={12} aria-hidden /> {formatSeconds(durationOf(job))}</span>
          {!voice && job.name && <span className="mp-dim st-arow__when">{when}</span>}
        </div>
        <Tooltip content={voice ? 'Download' : 'Download WAV'}><IconButton size="sm" variant="ghost" label={`Download ${title}`} onClick={() => a.download(job)}><Download size={15} /></IconButton></Tooltip>
        <MoreMenu job={job} a={a} />
      </div>
      {voice && <blockquote className="st-arow__quote">{promptOf(job)}</blockquote>}
      <JobAudio job={job} compact />
    </motion.li>
  );
}, sameTile);

// ---------------------------------------------------------------- music

/** What a song's licence allows, as a small badge: the Studio never lets a non-commercial take pass unmarked. */
export function LicenceBadge({ job }: { job: Job }) {
  const commercial = job.params['commercial_use'] !== false;
  return (
    <Tooltip content={commercial ? 'Made with ACE-Step (MIT licence): you may use this song commercially.' : 'Made with LeVo 2 (Tencent licence): personal, research and education use only. Not for commercial or production use.'}>
      <span><Badge size="sm" tone={commercial ? 'ok' : 'warn'} icon={commercial ? <ShieldCheck size={11} /> : <ShieldAlert size={11} />}>{commercial ? 'Commercial OK' : 'Personal use only'}</Badge></span>
    </Tooltip>
  );
}

/** The song's cover on its card; a click opens the cover studio (upgrade, change, upload, album). */
function SongCoverButton({ job, canWrite }: { job: Job; canWrite: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <CoverArt job={job} onOpen={() => setOpen(true)} />
      {open && <CoverStudio job={job} open={open} onClose={() => setOpen(false)} canWrite={canWrite} />}
    </>
  );
}

const SongRow = memo(function SongRow({ job, i, fresh, a }: { job: Job; i: number; fresh: boolean; a: GalleryActions }) {
  if (job.state !== 'succeeded') {
    return <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} {...enter(i, fresh)} exit={{ opacity: 0 }}><SelectMark id={job.id} title={titleOf(job)} /><Unfinished job={job} a={a} /></motion.li>;
  }
  const title = titleOf(job);
  const when = formatRelativeTime(ms(job.finished_at ?? job.created_at));
  const style = typeof job.params['prompt'] === 'string' ? job.params['prompt'] : '';
  const lyrics = typeof job.metadata['lyrics'] === 'string' && job.metadata['lyrics'] ? job.metadata['lyrics'] : typeof job.params['lyrics'] === 'string' ? job.params['lyrics'] : '';
  const instrumental = job.params['instrumental'] === true;
  const bpm = num(job.metadata['bpm']) ?? num(job.params['bpm']);
  const key = typeof job.metadata['key'] === 'string' && job.metadata['key'] ? job.metadata['key'] : typeof job.params['key'] === 'string' ? job.params['key'] : '';
  const mp3 = filesOf(job).find((f) => f.id === 'mp3');
  return (
    <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} className="st-arow st-song" {...enter(i, fresh)} exit={{ opacity: 0 }}><SelectMark id={job.id} title={titleOf(job)} />
      <div className="st-song__body">
      <SongCoverButton job={job} canWrite={a.canWrite} />
      <div className="st-song__main">
      <div className="st-arow__head">
        <div className="st-arow__titles">
          <b className="mp-truncate">{title}</b>
          <small className="mp-truncate">{style || (instrumental ? 'Instrumental' : 'Song')} · {when}</small>
        </div>
        <div className="st-arow__meta">
          {!(isStemsJob(job) && job.params['source'] === 'upload') && <LicenceBadge job={job} />}
          {isStemsJob(job) ? <StemsBadge job={job} /> : <Badge size="sm" tone="neutral" icon={<Cpu size={11} />}>{job.params['engine'] === 'levo' ? 'LeVo 2' : 'ACE-Step'}</Badge>}
          {bpm !== null && <span className="st-arow__stat mp-num mp-dim"><Activity size={12} aria-hidden /> {bpm} BPM</span>}
          {key && <span className="st-arow__stat mp-dim"><KeyRound size={12} aria-hidden /> {key}</span>}
          <span className="st-arow__stat mp-num mp-dim"><Timer size={12} aria-hidden /> {formatSeconds(durationOf(job))}</span>
        </div>
        {a.canWrite && a.editSong && <SongEditButton job={job} onEdit={(j) => a.editSong?.(j)} />}
        <WorkflowCardButton job={job} canWrite={a.canWrite} />
        <Tooltip content="Download MP3"><IconButton size="sm" variant="ghost" label={`Download ${title}`} onClick={() => a.download(job, mp3)}><Download size={15} /></IconButton></Tooltip>
        <MoreMenu job={job} a={a} />
      </div>
      <SongPlayer job={job} compact title={title} lyrics={instrumental ? '' : lyrics} />
      </div>
      </div>
      <StemsPlayers job={job} />
    </motion.li>
  );
}, sameTile);

// ---------------------------------------------------------------- video

const ClipCard = memo(function ClipCard({ job, i, fresh, a }: { job: Job; i: number; fresh: boolean; a: GalleryActions }) {
  if (job.state !== 'succeeded') {
    return <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} {...enter(i, fresh)} exit={{ opacity: 0, scale: 0.9 }}><SelectMark id={job.id} title={titleOf(job)} /><Unfinished job={job} a={a} /></motion.li>;
  }
  const title = titleOf(job);
  const size = sizeOf(job);
  const lastFrame = filesOf(job).find((f) => f.id === 'last-frame');
  return (
    <motion.li data-testid="gallery-item" data-job-id={job.id} data-state={job.state} data-kind={job.kind} layout="position" layoutId={`st-job-${job.id}`} className={`st-clip st-clip--${job.kind}`} {...enter(i, fresh)} exit={{ opacity: 0, scale: 0.9 }}><SelectMark id={job.id} title={titleOf(job)} />
      <div className="st-clip__media">
        <JobVideo job={job} />
        <SequenceTag job={job} />
        <button type="button" className="st-clip__expand" onClick={() => a.details(job)} aria-label={`Open ${title}`}><Expand size={14} aria-hidden /></button>
      </div>
      <div className="st-clip__info">
        <div className="st-clip__titles">
          <b className="mp-truncate">{title}</b>
          {job.name && <small className="st-clip__prompt">{promptOf(job)}</small>}
        </div>
        <div className="st-clip__meta">
          <span className="st-clip__stat mp-num"><Timer size={12} aria-hidden /> {formatSeconds(durationOf(job))}</span>
          {size && <span className="st-clip__stat mp-num"><Ratio size={12} aria-hidden /> {size.width}×{size.height}</span>}
          <span className="st-clip__stat mp-num"><Film size={12} aria-hidden /> {String(job.params['fps'] ?? 16)} fps</span>
          <span className="mp-grow" />
          <WorkflowCardButton job={job} canWrite={a.canWrite} />
          {a.canWrite && a.extend && canExtend(job) && <Tooltip content="Extend this clip"><IconButton size="sm" variant="ghost" label={`Extend ${title}`} data-testid="clip-extend" onClick={() => a.extend?.(job)}><FastForward size={15} /></IconButton></Tooltip>}
          {lastFrame && <Tooltip content="Download last frame"><IconButton size="sm" variant="ghost" label={`Download the last frame of ${title}`} onClick={() => a.download(job, lastFrame)}><Download size={15} /></IconButton></Tooltip>}
          {a.canWrite && a.sendTo && a.reachable && <SendToButton job={job} reachable={a.reachable} send={a.sendTo} size={15} />}
          <MoreMenu job={job} a={a} />
        </div>
      </div>
    </motion.li>
  );
}, sameTile);

// ---------------------------------------------------------------- the gallery

/** The empty gallery of each tab gets the scene of its own medium. */
const EMPTY_SCENE: Partial<Record<StudioKind['id'], EmptySceneName>> = { images: 'image', '3d': '3d', sound: 'music', music: 'music', video: 'video', voice: 'voice' };

function GallerySkeleton({ id }: { id: string }) {
  if (id === 'sound' || id === 'voice' || id === 'music') return <div className="st-rows">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} height={104} radius={16} />)}</div>;
  return <div className="st-skel">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} height={i % 3 === 0 ? 220 : 180} radius={16} />)}</div>;
}

export function Gallery({ tab, jobs, total, loaded, loading, error, fresh, actions, onRetryLoad, ownerToggle }: GalleryProps) {
  const [query, setQuery] = useState('');
  const [state, setState] = useState<StateFilter>('all');
  const [sort, setSort] = useState<Sort>('newest');
  const [type, setType] = useState<TypeFilter>('all');
  const [stage, setStage] = useState<string | null>(null);

  // Typing stays responsive: the list filters with the deferred query, after the input has been drawn.
  const deferredQuery = useDeferredValue(query);
  const shown = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    let list = jobs.filter((j) => (state === 'all' ? true : state === 'starred' ? j.favorite : state === 'succeeded' ? j.state === 'succeeded' : j.state !== 'succeeded'));
    if (tab.id === 'images' && type !== 'all') list = list.filter((j) => j.kind === type);
    if (q) list = list.filter((j) => `${j.name ?? ''} ${promptOf(j)} ${j.id}`.toLowerCase().includes(q));
    if (sort === 'oldest') list = [...list].reverse();
    else if (sort === 'name') list = [...list].sort((a, b) => titleOf(a).localeCompare(titleOf(b)));
    return list;
  }, [jobs, deferredQuery, state, sort, type, tab.id, actions.favorites]);

  const order = useMemo(() => shown.map((j) => j.id), [shown]);
  const selection = useSelection(order);
  const onDeleted = (ids: string[]) => (actions.forget ? actions.forget(ids) : actions.refresh?.());
  const onUpdated = (changed: Job[]) => {
    if (actions.patch) for (const j of changed) actions.patch(j);
    else actions.refresh?.();
  };

  const toggleStage = useCallback((id: string) => setStage((s) => (s === id ? null : id)), []);
  const staged = stage ? jobs.find((j) => j.id === stage && j.state === 'succeeded') : undefined;
  const failedCount = jobs.filter((j) => j.state !== 'succeeded').length;
  const filtered = query.trim() !== '' || state !== 'all' || type !== 'all';

  let body: ReactNode;
  if (loading) body = <GallerySkeleton id={tab.id} />;
  else if (error && jobs.length === 0) {
    body = <EmptyState illustration={<ErrorCrumbs />} artWidth={220} title="The gallery did not load" description={error.message} action={<Button onClick={onRetryLoad} icon={<RotateCcw size={15} />}>Try again</Button>} />;
  } else if (jobs.length === 0) {
    body = <EmptyState className="st-gallery__empty" illustration={<EmptyScene name={EMPTY_SCENE[tab.id] ?? 'no-media'} />} artWidth={280} title={tab.emptyTitle} description={tab.emptyText} />;
  } else if (shown.length === 0) {
    body = (
      <EmptyState
        compact
        illustration={<EmptySearch />}
        artWidth={200}
        title="Nothing matches"
        description="No result fits that search and filter."
        action={<Button variant="outline" onClick={() => { setQuery(''); setState('all'); setType('all'); }}>Clear filters</Button>}
      />
    );
  } else if (tab.id === 'images') {
    body = (
      <ul className="st-wall">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((j, i) => <ImageTile key={j.id} job={j} i={i} fresh={fresh.has(j.id)} a={actions} />)}
        </AnimatePresence>
      </ul>
    );
  } else if (tab.id === '3d') {
    body = (
      <ul className="st-assets">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((j, i) => <AssetCard key={j.id} job={j} i={i} fresh={fresh.has(j.id)} a={actions} selected={staged?.id === j.id} onSelect={toggleStage} />)}
        </AnimatePresence>
      </ul>
    );
  } else if (tab.id === 'music') {
    body = (
      <ul className="st-rows">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((j, i) => <SongRow key={j.id} job={j} i={i} fresh={fresh.has(j.id)} a={actions} />)}
        </AnimatePresence>
      </ul>
    );
  } else if (tab.id === 'sound' || tab.id === 'voice') {
    body = (
      <ul className="st-rows">
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((j, i) => <AudioRow key={j.id} job={j} i={i} fresh={fresh.has(j.id)} a={actions} voice={tab.id === 'voice'} />)}
        </AnimatePresence>
      </ul>
    );
  } else {
    body = (
      <ul className={`st-clips st-clips--${tab.id}`}>
        <AnimatePresence initial={false} mode="popLayout">
          {shown.map((j, i) => <ClipCard key={j.id} job={j} i={i} fresh={fresh.has(j.id)} a={actions} />)}
        </AnimatePresence>
      </ul>
    );
  }

  return (
    <SelectionContext.Provider value={selection}>
    <section data-testid="studio-gallery" data-count={jobs.length} className={`st-gallery${selection.on ? ' lib-selmode' : ''}`} aria-label={`${tab.label} gallery`}>
      <header className="st-gallery__bar">
        <h2>
          <KindIcon kind={tab.kind} size="sm" className="st-gallery__icon" />
          Gallery
          {!loading && <span className="st-gallery__n mp-num">{filtered ? `${shown.length} of ${jobs.length}` : jobs.length}</span>}
        </h2>
        <div className="st-gallery__filters">
          {ownerToggle}
          <Input
            size="sm"
            className="st-gallery__search"
            prefix={<Search size={14} aria-hidden />}
            placeholder="Search by prompt or name"
            aria-label="Search the gallery"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            suffix={query ? <button type="button" className="st-clear" aria-label="Clear search" onClick={() => setQuery('')}><X size={13} /></button> : undefined}
          />
          {tab.id === 'images' && (
            <Segmented size="sm" aria-label="Type" value={type} onChange={setType} options={[{ value: 'all', label: 'All' }, { value: 'image', label: 'Generated' }, { value: 'cutout', label: 'Cutouts' }]} />
          )}
          <Select<StateFilter>
            size="sm"
            aria-label="State"
            value={state}
            onChange={setState}
            options={[{ value: 'all', label: 'Any state' }, { value: 'succeeded', label: 'Finished' }, { value: 'failed', label: `Failed or cancelled${failedCount ? ` (${failedCount})` : ''}` }, { value: 'starred' as const, label: `Favourites${actions.favorites.size ? ` (${actions.favorites.size})` : ''}` }]}
          />
          <Select<Sort> size="sm" aria-label="Sort" value={sort} onChange={setSort} options={[{ value: 'newest', label: 'Newest first' }, { value: 'oldest', label: 'Oldest first' }, { value: 'name', label: 'Name A to Z' }]} />
          <SelectToggle selection={selection} disabled={loading || jobs.length === 0} />
        </div>
      </header>
      {tab.id === '3d' && <AnimatePresence initial={false}>{staged && <AssetStage key="stage" job={staged} a={actions} onClose={() => setStage(null)} />}</AnimatePresence>}
      {body}
      <BulkBar items={shown} selection={selection} canWrite={actions.canWrite} onDeleted={onDeleted} onUpdated={onUpdated} onChanged={actions.refresh} />
      {!loading && total > loaded && <p className="st-gallery__more">Showing the newest {loaded} of {total}. Older results are still on the server: find them all in the Library, or use Select to clear out what you no longer need.</p>}
    </section>
    </SelectionContext.Provider>
  );
}
