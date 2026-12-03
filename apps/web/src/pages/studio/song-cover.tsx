/**
 * Song cover art (docs/MUSIC.md "Cover art"): the picture on a song card, in the queue and in the song's details, and
 * the cover studio where it is upgraded, painted again, changed with a sentence, replaced by an upload, picked from
 * earlier versions, or shared by an album with its title drawn on it.
 */
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check, Disc3, Download, ImagePlus, Layers, Music2, RefreshCw, Sparkles, Upload, Wand2 } from 'lucide-react';
import { Badge, Button, Checkbox, Dialog, Field, Input, Select, Spinner, Switch, Tooltip, formatRelativeTime, useToast } from '@moonpie/ui';
import { COVER_QUALITY_SETTINGS, COVER_UPGRADE_QUALITIES, type CoverQuality, type CoverVersion, type SongCover } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../api';
import type { MusicCoverAnswer } from '../../api';
import { AuthImg } from './blobs';
import { errorText, titleOf } from './util';
import type { Job } from './util';
import './song-cover.css';

/** The cover fields of a song's job object, if it has any. */
export function coverOf(job: Job): SongCover | null {
  const raw = (job as unknown as { cover?: unknown }).cover;
  return raw && typeof raw === 'object' ? (raw as SongCover) : null;
}

/** A stable hue per song, for the placeholder while its cover is painted (or when it has none). */
function hueOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) % 360;
  return h;
}

/**
 * The song's cover, kept current while a version is being painted: the job list polls every few seconds at best, so
 * the card asks for its own cover more often until the picture is there (a draft takes a couple of seconds).
 */
export function useLiveCover(job: Job): SongCover | null {
  const listed = coverOf(job);
  const pending = !!listed?.pending;
  // Quick while the card has no picture yet; slower while a better version is on its way (it may wait for a song).
  const q = useQuery(['song-cover', job.id], (signal) => api.studio.musicCoverVersions(job.id, { signal }), { enabled: pending, refreshMs: pending ? (listed?.current ? 5000 : 1500) : 0 });
  const live = pending && q.data ? q.data : null;
  const done = !!live && !live.pending;
  useEffect(() => {
    // Painted: let the list catch up so every view of this song shows it.
    if (done) invalidateQueries('studio-jobs');
  }, [done]);
  return live ?? listed;
}

export interface CoverArtProps {
  job: Job;
  /** Rendered size in CSS pixels; the server sends a JPEG of twice that (for sharp screens). */
  size?: number;
  onOpen?: () => void;
  className?: string;
}

/** The cover as a square, with a "painting" shimmer while a version is on its way. */
export function CoverArt({ job, size = 112, onOpen, className = '' }: CoverArtProps) {
  const cover = useLiveCover(job);
  const px = size <= 64 ? 128 : size <= 128 ? 256 : 512;
  const thumb = cover?.url ? `${cover.url}&size=${px}` : null;
  const painting = !!cover?.pending;
  const style = { ['--cover-size' as string]: `${size}px`, ['--cover-hue' as string]: hueOf(job.id) } as CSSProperties;
  const fallback = <span className="st-cover__ph" aria-hidden><Music2 size={Math.round(size / 3)} /></span>;
  const label = cover?.current ? `Cover of ${titleOf(job)}${onOpen ? ': open the cover studio' : ''}` : painting ? `Painting a cover for ${titleOf(job)}` : `${titleOf(job)} has no cover${onOpen ? ': open the cover studio' : ''}`;
  const inner = (
    <>
      {thumb ? <AuthImg src={thumb} alt="" className="st-cover__img" fallback={fallback} draggable={false} /> : fallback}
      {painting && <span className="st-cover__paint" aria-hidden><Sparkles size={12} /> {cover?.current ? 'Updating' : 'Painting'}</span>}
    </>
  );
  const cls = `st-cover${painting ? ' is-painting' : ''}${cover?.current ? ' has-art' : ''} ${className}`;
  if (!onOpen) return <span className={cls} style={style} role="img" aria-label={label} data-testid="song-cover" data-cover={cover?.current ?? ''} data-pending={painting ? 'true' : 'false'}>{inner}</span>;
  return <button type="button" className={cls} style={style} onClick={onOpen} aria-label={label} data-testid="song-cover" data-cover={cover?.current ?? ''} data-pending={painting ? 'true' : 'false'}>{inner}</button>;
}

const ROLE_LABEL: Record<CoverVersion['role'], string> = { draft: 'Draft', upgrade: 'Upgraded', new: 'New', modify: 'Changed', upload: 'Your upload', album: 'Album' };

async function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

/** The quality of upgrades this browser asked for last (the Music form's "Cover art" settings). */
export const COVER_PREFS_KEY = 'moonpie.music.covers';
export interface CoverPrefs {
  auto: boolean;
  draft: 'tiny' | 'fast' | 'better';
  upgrade: 'standard' | 'high';
}
export const COVER_PREFS_DEFAULT: CoverPrefs = { auto: true, draft: 'fast', upgrade: 'high' };
export function readCoverPrefs(): CoverPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(COVER_PREFS_KEY) ?? 'null') as Partial<CoverPrefs> | null;
    return { ...COVER_PREFS_DEFAULT, ...(raw && typeof raw === 'object' ? raw : {}) };
  } catch {
    return COVER_PREFS_DEFAULT;
  }
}
export function writeCoverPrefs(prefs: CoverPrefs): void {
  try {
    localStorage.setItem(COVER_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // private mode: the defaults stay
  }
}

export interface CoverStudioProps {
  job: Job;
  open: boolean;
  onClose: () => void;
  canWrite: boolean;
}

/** Everything about one song's cover: the picture, its versions, and what can be done with it. */
export function CoverStudio({ job, open, onClose, canWrite }: CoverStudioProps) {
  const toast = useToast();
  const q = useQuery(['song-cover-full', job.id], (signal) => api.studio.musicCoverVersions(job.id, { signal }), { enabled: open, refreshMs: 1500 });
  const cover = q.data ?? coverOf(job);
  const versions = cover?.versions ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const shown = versions.find((v) => v.id === (picked ?? cover?.current)) ?? null;
  const [busy, setBusy] = useState<string | null>(null);
  const [instruction, setInstruction] = useState('');
  const [prompt, setPrompt] = useState('');
  const [quality, setQuality] = useState<CoverQuality>(() => readCoverPrefs().upgrade);
  const [albumOpen, setAlbumOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const ids = { instruction: useId(), prompt: useId() };
  const pending = !!cover?.pending;
  const album = cover?.album ?? null;
  const pendingWas = useRef(pending);
  useEffect(() => {
    // A version finished while the studio is open: show it.
    if (pendingWas.current && !pending) {
      setPicked(null);
      invalidateQueries('studio-jobs');
    }
    pendingWas.current = pending;
  }, [pending]);

  const run = async (what: string, call: () => Promise<MusicCoverAnswer>) => {
    setBusy(what);
    try {
      await call();
      setPicked(null);
      await q.refetch();
      invalidateQueries('studio-jobs');
      return true;
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'The cover could not be changed', description: errorText(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const act = (what: string, body: Parameters<typeof api.studio.musicCoverAction>[1]) => run(what, () => (album && what !== 'select' ? api.studio.musicAlbumCover(album.id, body) : api.studio.musicCoverAction(job.id, body)));

  const big = shown?.state === 'succeeded' ? `${shown.url}&size=1024` : null;
  const download = shown?.state === 'succeeded' ? `${shown.url}&download=1` : null;
  const busyAny = busy !== null || pending;

  return (
    <Dialog open={open} onClose={onClose} title={<span className="st-coverdlg__title"><Disc3 size={16} aria-hidden /> Cover art · {titleOf(job)}</span>} width={860} label={`Cover art of ${titleOf(job)}`}>
      <div className="st-coverdlg" data-testid="cover-studio">
        <div className="st-coverdlg__stage">
          <div className="st-coverdlg__art" style={{ ['--cover-hue' as string]: hueOf(job.id) } as CSSProperties}>
            {big ? <AuthImg key={big} src={big} alt={`Cover of ${titleOf(job)}`} fallback={<Spinner size={28} />} /> : <span className="st-cover__ph"><Music2 size={64} /></span>}
            {pending && <span className="st-coverdlg__wip"><Spinner size={16} /> Painting the next version…</span>}
          </div>
          {shown && (
            <div className="st-coverdlg__about">
              <Badge size="sm" tone={shown.id === cover?.current ? 'ok' : 'neutral'} icon={shown.id === cover?.current ? <Check size={11} /> : undefined}>{shown.id === cover?.current ? 'Current cover' : ROLE_LABEL[shown.role]}</Badge>
              {shown.width ? <span className="mp-dim mp-num">{shown.width}×{shown.height}</span> : null}
              {shown.prompt_by === 'llm' && <span className="mp-dim">prompt by the language model</span>}
              {shown.prompt && <p className="st-coverdlg__prompt" title={shown.prompt}>{shown.prompt}</p>}
              <span className="mp-grow" />
              {download && <a className="st-linkbtn" href="#" onClick={(e) => { e.preventDefault(); void api.jobs.blob(download).then((b) => { const u = URL.createObjectURL(b); const a = document.createElement('a'); a.href = u; a.download = `${titleOf(job)} cover`; a.click(); setTimeout(() => URL.revokeObjectURL(u), 4000); }, (err: unknown) => toast.error('Could not download the cover', errorText(err))); }}><Download size={13} aria-hidden /> Download</a>}
              {canWrite && shown.id !== cover?.current && shown.state === 'succeeded' && <Button size="sm" variant="outline" icon={<Check size={13} />} loading={busy === 'select'} onClick={() => void act('select', { action: 'select', version: shown.id })} data-testid="cover-use">Use this one</Button>}
            </div>
          )}
          {versions.length > 0 && (
            <ol className="st-coverdlg__versions" aria-label="Cover versions, oldest first" data-testid="cover-versions">
              {versions.map((v) => (
                <li key={v.id}>
                  <button type="button" className={`st-coverver${v.id === (picked ?? cover?.current) ? ' is-on' : ''}${v.id === cover?.current ? ' is-current' : ''}`} onClick={() => setPicked(v.id)} aria-pressed={v.id === (picked ?? cover?.current)} aria-label={`${ROLE_LABEL[v.role]} cover from ${formatRelativeTime(v.created_at * 1000)}${v.id === cover?.current ? ' (current)' : ''}`}>
                    {v.state === 'succeeded' ? <AuthImg src={v.thumb_url} alt="" fallback={<Spinner size={14} />} /> : v.state === 'failed' || v.state === 'cancelled' ? <span className="st-coverver__x">failed</span> : <Spinner size={14} />}
                    <small>{ROLE_LABEL[v.role]}</small>
                    {v.id === cover?.current && <span className="st-coverver__mark" aria-hidden><Check size={10} /></span>}
                  </button>
                </li>
              ))}
            </ol>
          )}
        </div>

        {canWrite && (
          <div className="st-coverdlg__side">
            {album && <p className="st-hint">Changes here apply to the whole album “{album.title}”.</p>}
            <div className="st-coverdlg__row">
              <Tooltip content="The same picture, bigger and sharper"><Button variant="primary" icon={<Wand2 size={14} />} disabled={!shown || shown.state !== 'succeeded' || busyAny} loading={busy === 'upgrade'} onClick={() => void act('upgrade', { action: 'upgrade', version: shown?.id, quality })} data-testid="cover-upgrade">Upgrade cover</Button></Tooltip>
              <Select<CoverQuality> aria-label="Upgrade quality" size="sm" value={quality} onChange={setQuality} options={COVER_UPGRADE_QUALITIES.map((k) => ({ value: k, label: COVER_QUALITY_SETTINGS[k].label }))} />
            </div>
            <Field label="Change it" htmlFor={ids.instruction} hint="Say what to change; the rest of the picture stays.">
              <div className="st-coverdlg__row">
                <Input id={ids.instruction} value={instruction} maxLength={500} placeholder="make it night time, add rain" onChange={(e) => setInstruction(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && instruction.trim().length > 1 && !busyAny) { e.preventDefault(); void act('modify', { action: 'modify', instruction, version: shown?.id }).then((ok) => ok && setInstruction('')); } }} data-testid="cover-instruction" />
                <Button variant="outline" icon={<Sparkles size={14} />} disabled={!shown || shown.state !== 'succeeded' || instruction.trim().length < 2 || busyAny} loading={busy === 'modify'} onClick={() => void act('modify', { action: 'modify', instruction, version: shown?.id }).then((ok) => ok && setInstruction(''))} data-testid="cover-modify">Modify</Button>
              </div>
            </Field>
            <Field label="New cover" htmlFor={ids.prompt} optional hint="A fresh picture. Leave empty to paint one from the song again.">
              <div className="st-coverdlg__row">
                <Input id={ids.prompt} value={prompt} maxLength={1500} placeholder="a lone pickup truck under a storm sky" onChange={(e) => setPrompt(e.target.value)} />
                <Button variant="outline" icon={<RefreshCw size={14} />} disabled={busyAny} loading={busy === 'new'} onClick={() => void act('new', { action: 'new', ...(prompt.trim() ? { prompt: prompt.trim() } : {}) })} data-testid="cover-new">New cover</Button>
              </div>
            </Field>
            <div className="st-coverdlg__row">
              <Button variant="ghost" icon={<Upload size={14} />} disabled={busy !== null} loading={busy === 'upload'} onClick={() => fileRef.current?.click()} data-testid="cover-upload">Upload my own</Button>
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (!f) return;
                if (f.size > 16 * 1024 * 1024) {
                  toast.toast({ tone: 'warn', title: 'Picture is too large', description: 'Covers can be up to 16 MB.' });
                  return;
                }
                void fileToDataUrl(f).then((image) => act('upload', { action: 'upload', image }));
              }} />
              <Button variant="ghost" icon={<Layers size={14} />} onClick={() => setAlbumOpen((o) => !o)} aria-expanded={albumOpen} data-testid="cover-album">{album ? 'Album' : 'Make an album'}</Button>
            </div>
            {albumOpen && <AlbumPanel job={job} album={album} onDone={() => { void q.refetch(); invalidateQueries('studio-jobs'); }} />}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** Group songs under one title and artist with a shared cover, or edit / leave the album. */
function AlbumPanel({ job, album, onDone }: { job: Job; album: SongCover['album']; onDone: () => void }) {
  const toast = useToast();
  const [title, setTitle] = useState(album?.title ?? (job.name ?? ''));
  const [artist, setArtist] = useState(album?.artist ?? '');
  const [overlay, setOverlay] = useState(album?.overlay ?? true);
  const [chosen, setChosen] = useState<Set<string>>(new Set([job.id]));
  const [busy, setBusy] = useState(false);
  const songsQ = useQuery(['album-songs'], (signal) => api.jobs.list({ kind: 'music', limit: 200, state: 'succeeded' }, { signal }), { enabled: !album });
  const songs = useMemo(() => (songsQ.data?.jobs ?? []).filter((s) => !coverOf(s as Job)?.album), [songsQ.data]);
  const ids = { title: useId(), artist: useId() };
  const save = async () => {
    setBusy(true);
    try {
      if (album) await api.studio.musicAlbumUpdate(album.id, { title: title.trim(), artist: artist.trim(), overlay });
      else await api.studio.musicAlbumCreate({ title: title.trim(), artist: artist.trim(), overlay, song_ids: [...chosen], cover_from: job.id });
      onDone();
      toast.toast({ tone: 'ok', title: album ? 'Album saved' : 'Album made', description: album ? undefined : `${chosen.size} song${chosen.size === 1 ? '' : 's'} share this cover.` });
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'The album could not be saved', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  const leave = async () => {
    if (!album) return;
    setBusy(true);
    try {
      await api.studio.musicAlbumDelete(album.id);
      onDone();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not ungroup the album', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="st-albumpanel" data-testid="album-panel">
      <div className="st-coverdlg__row">
        <Field label="Album title" htmlFor={ids.title}><Input id={ids.title} value={title} maxLength={80} onChange={(e) => setTitle(e.target.value)} data-testid="album-title" /></Field>
        <Field label="Artist" htmlFor={ids.artist} optional><Input id={ids.artist} value={artist} maxLength={80} onChange={(e) => setArtist(e.target.value)} data-testid="album-artist" /></Field>
      </div>
      <Switch checked={overlay} onChange={setOverlay} label="Write the title and artist on the cover" description="Drawn on the picture everywhere it shows, and in downloads." />
      {!album && (
        <div className="st-albumpanel__songs" aria-label="Songs on the album">
          {songsQ.loading && <Spinner size={14} />}
          {songs.map((s) => (
            <Checkbox key={s.id} checked={chosen.has(s.id)} disabled={s.id === job.id} onChange={(on) => setChosen((c) => { const n = new Set(c); if (on) n.add(s.id); else n.delete(s.id); return n; })} label={titleOf(s as Job)} />
          ))}
        </div>
      )}
      <div className="st-coverdlg__row">
        <Button variant="primary" icon={<ImagePlus size={14} />} disabled={!title.trim()} loading={busy} onClick={() => void save()} data-testid="album-save">{album ? 'Save album' : `Make album of ${chosen.size}`}</Button>
        {album && <Button variant="ghost" disabled={busy} onClick={() => void leave()}>Ungroup</Button>}
      </div>
    </div>
  );
}

/** A draft cover the form paints from the title, style and lyrics, shown next to them before the song exists. */
export function FormCover({ draft, onRetry }: { draft: { id: string; url: string | null; state: string } | null; onRetry?: () => void }) {
  if (!draft) return null;
  const failed = draft.state === 'failed' || draft.state === 'cancelled';
  return (
    <div className="st-formcover" data-testid="form-cover" data-state={draft.state}>
      <span className={`st-cover${draft.url ? ' has-art' : ' is-painting'}`} style={{ ['--cover-size' as string]: '64px', ['--cover-hue' as string]: hueOf(draft.id) } as CSSProperties}>
        {draft.url ? <AuthImg src={draft.url} alt="Draft cover" className="st-cover__img" /> : <span className="st-cover__ph" aria-hidden><Music2 size={20} /></span>}
        {!draft.url && !failed && <span className="st-cover__paint" aria-hidden><Sparkles size={11} /></span>}
      </span>
      <small className="mp-dim">{failed ? 'The draft cover failed.' : draft.url ? 'Draft cover: your songs will use it. Upgrade it from the song later.' : 'Painting a draft cover…'}</small>
      {failed && onRetry && <button type="button" className="st-linkbtn" onClick={onRetry}>Try again</button>}
    </div>
  );
}
