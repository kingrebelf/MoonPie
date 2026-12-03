/**
 * Showrunner (`/workflows/showrunner`, docs/SHOWRUNNER.md): a premise, a length, a look and a cast become a storyboard
 * you can edit; Roll camera makes every shot; the timeline assembles them into a film you can nudge and export.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  ArrowLeft, ArrowRight, Camera, ChevronDown, ChevronUp, Clapperboard, Download, Film as FilmIcon, ImagePlus, Moon, Music, Pause, Play, Plus, RefreshCw, Scissors, Sparkles,
  Square, Subtitles, Trash2, UserRound, Volume2,
} from 'lucide-react';
import { Badge, Button, Callout, EmptyState, Field, Input, Menu, Meter, Segmented, Select, Skeleton, Slider, Spinner, Switch, Textarea, useConfirm, useToast } from '@moonpie/ui';
import { FILM_LIMITS, filmShotCount, formatFilmTime } from '@moonpie/shared';
import type { CastCharacter, Film, FilmAspect, FilmCreateRequest, FilmLength, FilmMix, FilmMode, FilmNarrator, FilmResolution, FilmShotInput, FilmShotView, FilmSummary } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../../api';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { AuthImg, useBlobUrl } from '../../studio/blobs';
import { errorText } from '../../studio/util';
import { castApi } from '../cast/api';
import { castFace } from '../cast/logic';
import { filmsApi } from './api';
import { STATUS_WORDS, clockTime, filmFacts, isBusy, moveShot, nudgeBody, progressLine, rollEstimate, shotBadge, shotsBody, tonight, trackBlocks } from './logic';
import './showrunner.css';

const LOOKS = ['gouache storybook', 'watercolour picture book', '3D animated film still', 'black and white film noir', 'paper cut-out stop motion', 'cinematic photograph, golden hour'];
const LENGTHS: { value: string; label: string }[] = [{ value: '30', label: '30 s' }, { value: '60', label: '60 s' }, { value: '120', label: '2 min' }];

/** A clip or the finished film: a video player (the mock answers with an animated picture, shown as a picture). */
function Clip({ url, poster, autoPlay, className, label }: { url: string | null; poster?: string | null; autoPlay?: boolean; className?: string; label: string }) {
  const video = useBlobUrl(url);
  const still = useBlobUrl(poster ?? null);
  if (!url) return <div className={`sr-clip sr-clip--blank ${className ?? ''}`} aria-hidden>{still.src && <img src={still.src} alt="" />}</div>;
  if (video.error) return <div className={`sr-clip sr-clip--blank ${className ?? ''}`} role="alert">{errorText(video.error)}</div>;
  if (!video.src) return <div className={`sr-clip sr-clip--blank ${className ?? ''}`}>{still.src ? <img src={still.src} alt="" /> : <Spinner size={18} />}</div>;
  if (video.blob?.type.startsWith('image/')) return <div className={`sr-clip ${className ?? ''}`}><img src={video.src} alt={label} /></div>;
  return <div className={`sr-clip ${className ?? ''}`}><video src={video.src} {...(still.src ? { poster: still.src } : {})} controls playsInline autoPlay={autoPlay} loop={autoPlay} muted={autoPlay} aria-label={label} data-testid="film-video" /></div>;
}

/** A small play button for a line or a sound. */
function Listen({ url, label }: { url: string | null; label: string }) {
  const [on, setOn] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  useEffect(() => () => audio.current?.pause(), []);
  if (!url) return null;
  const toggle = (): void => {
    if (on) {
      audio.current?.pause();
      setOn(false);
      return;
    }
    setOn(true);
    void api.jobs.blob(url).then((blob) => {
      const src = URL.createObjectURL(blob);
      const element = new Audio(src);
      audio.current = element;
      element.onended = () => { URL.revokeObjectURL(src); setOn(false); };
      return element.play();
    }).catch(() => setOn(false));
  };
  return <button type="button" className="sr-listen" onClick={toggle} aria-label={`${on ? 'Stop' : 'Play'} ${label}`}>{on ? <Pause size={12} /> : <Play size={12} />}</button>;
}

// ---- a new film ---------------------------------------------------------------------------------------------------

function NewFilm({ cast, voices, preCast, onMade, onCancel }: { cast: CastCharacter[]; voices: { value: string; label: string }[]; preCast: string | null; onMade: (film: Film) => void; onCancel: (() => void) | null }) {
  const { has } = useAuth();
  const canFilm = true;
  const [premise, setPremise] = useState('');
  const [length, setLength] = useState<FilmLength>(60);
  const [style, setStyle] = useState('');
  const [score, setScore] = useState('');
  const [mode, setMode] = useState<FilmMode>('film');
  const [aspect, setAspect] = useState<FilmAspect>('16:9');
  const [resolution, setResolution] = useState<FilmResolution>('480p');
  const [members, setMembers] = useState<string[]>(preCast ? [preCast] : []);
  const [narrator, setNarrator] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const withVoice = cast.filter((c) => c.voice?.usable);
  const toggle = (id: string): void => setMembers((list) => (list.includes(id) ? list.filter((x) => x !== id) : list.length >= FILM_LIMITS.cast ? list : [...list, id]));
  const create = async (): Promise<void> => {
    if (premise.trim().length < 8) { setError('Write the premise: a sentence or a paragraph about the film.'); return; }
    setBusy(true);
    setError(null);
    try {
      const who: FilmNarrator = narrator.startsWith('cast:') ? { character: narrator.slice(5) } : narrator ? { voice: narrator } : {};
      const body: FilmCreateRequest = { premise: premise.trim(), length, mode, aspect, resolution, cast: members, narrator: who, ...(style.trim() ? { style: style.trim() } : {}), ...(score.trim() ? { score: score.trim() } : {}) };
      onMade(await filmsApi.create(body));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="sr-new" aria-label="New film">
      <h2><Sparkles size={16} aria-hidden /> New film</h2>
      <Field label="Premise" hint="One paragraph: who, where, what happens. The storyboard is written from it.">
        <Textarea rows={4} value={premise} maxLength={FILM_LIMITS.premise} autoFocus placeholder="A small tin robot keeps a lighthouse. One evening a lost boat knocks at the door…" onChange={(e) => setPremise(e.target.value)} data-testid="film-premise" />
      </Field>
      <div className="sr-new__row">
        <Field label="Length"><Segmented aria-label="Length" value={String(length)} onChange={(v) => setLength(Number(v) as FilmLength)} options={LENGTHS} /></Field>
        <Field label="Shots"><Segmented<FilmMode> aria-label="Shots" value={mode} onChange={setMode} options={[{ value: 'film', label: 'Moving shots' }, { value: 'animatic', label: 'Animatic' }]} /></Field>
        <Field label="Shape"><Segmented<FilmAspect> aria-label="Shape" value={aspect} onChange={setAspect} options={[{ value: '16:9', label: 'Wide' }, { value: '9:16', label: 'Tall' }, { value: '1:1', label: 'Square' }]} /></Field>
        <Field label="Resolution"><Segmented<FilmResolution> aria-label="Resolution" value={resolution} onChange={setResolution} options={[{ value: '480p', label: '480p' }, { value: '720p', label: '720p' }]} /></Field>
      </div>
      <p className="sr-note">{filmShotCount(length)} shots. {rollEstimate(length, mode)}{mode === 'animatic' ? '' : ' An animatic (a slow pan over each picture) takes minutes and can be filmed later.'}</p>
      <div className="sr-new__row sr-new__row--2">
        <Field label="Look" optional hint="The style of every picture.">
          <Input value={style} maxLength={FILM_LIMITS.style} list="sr-looks" placeholder="gouache storybook" onChange={(e) => setStyle(e.target.value)} data-testid="film-style" />
          <datalist id="sr-looks">{LOOKS.map((look) => <option key={look} value={look} />)}</datalist>
        </Field>
        <Field label="Score" optional hint="Instrumental music under the film. Empty: the storyboard suggests one.">
          <Input value={score} maxLength={FILM_LIMITS.score} placeholder="slow piano, sea wind" onChange={(e) => setScore(e.target.value)} />
        </Field>
      </div>
      {cast.length > 0 && (
        <Field label="Cast" optional hint={`Up to ${FILM_LIMITS.cast} characters. Their pictures keep them looking the same in every shot.`}>
          <div className="sr-cast-pick" role="group" aria-label="Cast">
            {cast.map((c) => {
              const face = castFace(c);
              const on = members.includes(c.id);
              return (
                <button key={c.id} type="button" className={`sr-cast-chip${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => toggle(c.id)} data-testid={`film-cast-${c.id}`}>
                  <span className="sr-cast-chip__face">{face ? <AuthImg src={face} alt="" /> : <UserRound size={14} aria-hidden />}</span>{c.name}
                </button>
              );
            })}
          </div>
        </Field>
      )}
      {has('voice') && (
        <Field label="Narrator" hint="Who tells the story: a character of your cast, or a voice.">
          <Select<string> value={narrator} onChange={setNarrator} aria-label="Narrator" data-testid="film-narrator" options={[{ value: '', label: 'The default voice' }, ...withVoice.map((c) => ({ value: `cast:${c.id}`, label: `${c.name} (character)` })), ...voices]} />
        </Field>
      )}
      <div className="sr-actions">
        <Button type="button" variant="primary" icon={<Clapperboard size={15} />} loading={busy} disabled={!canFilm} onClick={() => void create()} data-testid="film-create">Write the storyboard</Button>
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
      </div>
      {error && <Callout tone="danger">{error}</Callout>}
    </section>
  );
}

// ---- the storyboard -------------------------------------------------------------------------------------------------

interface ShotCardProps {
  film: Film;
  shot: FilmShotView;
  editable: boolean;
  selected: boolean;
  busy: boolean;
  onSelect: () => void;
  onChange: (change: Partial<FilmShotInput>) => void;
  onCommit: () => void;
  onRedraw: () => void;
  onRetake: () => void;
  onMove: (by: -1 | 1) => void;
  onDelete: () => void;
}

function ShotCard({ film, shot, editable, selected, busy, onSelect, onChange, onCommit, onRedraw, onRetake, onMove, onDelete }: ShotCardProps) {
  const [open, setOpen] = useState(false);
  const badge = shotBadge(film, shot);
  const take = shot.takes[shot.takes.length - 1];
  const filming = take && (take.state === 'waiting' || take.state === 'working');
  const drawing = shot.keyframe.state === 'waiting' || shot.keyframe.state === 'working';
  return (
    <article className={`sr-shot${selected ? ' is-on' : ''}`} data-testid={`film-shot-${shot.index + 1}`}>
      <button type="button" className="sr-shot__pic" onClick={onSelect} aria-label={`Shot ${shot.index + 1}: show on the timeline`}>
        {shot.keyframe.url ? <AuthImg src={shot.keyframe.url} alt="" loading="lazy" lazy fallback={<Skeleton height="100%" radius={0} />} /> : <span className="sr-shot__blank" aria-hidden><ImagePlus size={22} /></span>}
        <span className="sr-shot__n">{shot.index + 1}</span>
        <Badge size="sm" tone={badge.tone} className="sr-shot__badge">{badge.label}</Badge>
        {(filming || drawing) && <span className="sr-shot__bar"><i style={{ width: `${Math.round((filming ? take.progress : shot.keyframe.progress) * 100)}%` }} /></span>}
      </button>
      <div className="sr-shot__body">
        <Textarea className="sr-shot__line" rows={2} value={shot.narration} maxLength={FILM_LIMITS.narration} disabled={!editable} placeholder="A silent shot" aria-label={`Narration of shot ${shot.index + 1}`} onChange={(e) => onChange({ narration: e.target.value })} onBlur={onCommit} data-testid={`film-line-${shot.index + 1}`} />
        <div className="sr-shot__tools">
          <span className="sr-shot__len">{shot.length.toFixed(1)} s</span>
          <Listen url={shot.voice.url} label={`the narration of shot ${shot.index + 1}`} />
          <button type="button" className="sr-linkbtn" onClick={() => setOpen((v) => !v)} aria-expanded={open}>{open ? <ChevronUp size={13} /> : <ChevronDown size={13} />} picture and camera</button>
        </div>
        {open && (
          <div className="sr-shot__more">
            <Field label="Picture"><Textarea rows={3} value={shot.picture} maxLength={FILM_LIMITS.picture} disabled={!editable} onChange={(e) => onChange({ picture: e.target.value })} onBlur={onCommit} /></Field>
            <Field label="Camera" optional><Input value={shot.motion} maxLength={FILM_LIMITS.motion} disabled={!editable} placeholder="slow push in" onChange={(e) => onChange({ motion: e.target.value })} onBlur={onCommit} /></Field>
            <Field label="Sound" optional><Input value={shot.sound} maxLength={FILM_LIMITS.sound} disabled={!editable} placeholder="a knock on a wooden door" onChange={(e) => onChange({ sound: e.target.value })} onBlur={onCommit} /></Field>
            {film.cast.length > 0 && (
              <div className="sr-shot__cast" role="group" aria-label="Who is in the shot">
                {film.cast.filter((member) => member.available).map((member) => {
                  const on = shot.cast.includes(member.id);
                  return <button key={member.id} type="button" className={`sr-cast-chip sr-cast-chip--sm${on ? ' is-on' : ''}`} aria-pressed={on} disabled={!editable} onClick={() => { onChange({ cast: on ? shot.cast.filter((id) => id !== member.id) : [...shot.cast, member.id] }); setTimeout(onCommit, 0); }}>{member.name}</button>;
                })}
              </div>
            )}
            <div className="sr-shot__actions">
              <Button type="button" size="sm" variant="outline" icon={<RefreshCw size={13} />} disabled={busy || drawing || !shot.picture.trim()} onClick={onRedraw}>{shot.keyframe.url ? 'Redo picture' : 'Draw picture'}</Button>
              {film.mode === 'film' && shot.keyframe.state === 'ready' && shot.takes.length > 0 && <Button type="button" size="sm" variant="outline" icon={<Camera size={13} />} disabled={busy || !!filming} onClick={onRetake}>New take</Button>}
              {editable && (
                <>
                  <Button type="button" size="sm" variant="ghost" icon={<ArrowLeft size={13} />} disabled={shot.index === 0} onClick={() => onMove(-1)} aria-label="Move earlier" />
                  <Button type="button" size="sm" variant="ghost" icon={<ArrowRight size={13} />} disabled={shot.index === film.shots.length - 1} onClick={() => onMove(1)} aria-label="Move later" />
                  <Button type="button" size="sm" variant="ghost" icon={<Trash2 size={13} />} disabled={film.shots.length <= 1} onClick={onDelete} aria-label="Delete the shot" />
                </>
              )}
            </div>
            {shot.keyframe.error && <p className="sr-error" role="alert">{shot.keyframe.error}</p>}
            {take?.error && <p className="sr-error" role="alert">{take.error}</p>}
            {take?.verdict && !take.verdict.ok && <p className="sr-error">Dailies check: {take.verdict.reason}</p>}
          </div>
        )}
      </div>
    </article>
  );
}

// ---- the timeline ---------------------------------------------------------------------------------------------------

function Timeline({ film, selected, onSelect, onNudge, onMix, onRetake, busy }: { film: Film; selected: string | null; onSelect: (id: string) => void; onNudge: (shotId: string, change: Pick<FilmShotInput, 'hold' | 'offset' | 'take'>) => void; onMix: (mix: Partial<FilmMix>) => void; onRetake: (shotId: string) => void; busy: boolean }) {
  const blocks = useMemo(() => trackBlocks(film), [film]);
  const shot = film.shots.find((entry) => entry.id === selected) ?? null;
  const pct = (value: number): string => `${(value * 100).toFixed(3)}%`;
  const take = shot ? shot.takes[shot.take] : null;
  // Sliders show the value being dragged; the server gets it when the drag ends.
  const [draft, setDraft] = useState<{ id: string; hold?: number; offset?: number } | null>(null);
  const [mixDraft, setMixDraft] = useState<Partial<FilmMix>>({});
  useEffect(() => setMixDraft({}), [film.mix]);
  useEffect(() => setDraft(null), [film.updated_at, selected]);
  const hold = draft && shot && draft.id === shot.id && draft.hold !== undefined ? draft.hold : (shot?.hold ?? 0);
  const offset = draft && shot && draft.id === shot.id && draft.offset !== undefined ? draft.offset : (shot?.offset ?? 0);
  const mix = { ...film.mix, ...mixDraft };
  const commitMix = (change: Partial<FilmMix>): void => { setMixDraft((m) => ({ ...m, ...change })); onMix(change); };
  return (
    <section className="sr-timeline" aria-label="Timeline" data-testid="film-timeline">
      <header className="sr-timeline__head">
        <h3>Timeline <small>0:00 – {formatFilmTime(film.seconds)}</small></h3>
        <span className="sr-note">Click a shot to swap its take or move its cut.</span>
      </header>
      <div className="sr-tracks">
        <div className="sr-track"><span className="sr-track__name"><FilmIcon size={13} aria-hidden /> Picture</span>
          <div className="sr-track__lane">
            {film.shots.map((entry, index) => {
              const block = blocks[index] as (typeof blocks)[number];
              const filmed = entry.takes.some((t) => t.state === 'ready') && film.mode === 'film';
              return (
                <button key={entry.id} type="button" className={`sr-block sr-block--pic${filmed ? ' is-filmed' : ''}${entry.id === selected ? ' is-on' : ''}`} style={{ left: pct(block.left), width: pct(block.width) }} onClick={() => onSelect(entry.id)} aria-label={`Shot ${index + 1}, ${entry.length.toFixed(1)} seconds`} aria-pressed={entry.id === selected}>
                  {entry.keyframe.url && <AuthImg src={entry.keyframe.url} alt="" loading="lazy" lazy />}
                  <b>{index + 1}</b>
                </button>
              );
            })}
          </div>
        </div>
        <div className="sr-track"><span className="sr-track__name"><Volume2 size={13} aria-hidden /> Narration</span>
          <div className="sr-track__lane">
            {film.shots.map((entry, index) => {
              const block = blocks[index] as (typeof blocks)[number];
              if (!entry.narration.trim()) return null;
              return <span key={entry.id} className={`sr-block sr-block--voice${entry.voice.state === 'ready' ? ' is-ready' : ''}`} style={{ left: pct(block.voiceLeft), width: pct(block.voiceWidth) }} title={entry.narration} />;
            })}
          </div>
        </div>
        <div className="sr-track"><span className="sr-track__name"><Music size={13} aria-hidden /> Score</span>
          <div className="sr-track__lane">
            {film.score.trim() ? <span className={`sr-block sr-block--score${film.music.state === 'ready' ? ' is-ready' : ''}`} style={{ left: 0, width: '100%' }}>{film.score}{film.music.state === 'failed' ? ' (not made)' : ''}</span> : <span className="sr-track__none">no score</span>}
          </div>
        </div>
        <div className="sr-track"><span className="sr-track__name"><AudioWave /> Sound</span>
          <div className="sr-track__lane">
            {film.shots.map((entry, index) => {
              const block = blocks[index] as (typeof blocks)[number];
              if (!entry.sound.trim()) return null;
              return <span key={entry.id} className={`sr-block sr-block--sfx${entry.sfx.state === 'ready' ? ' is-ready' : ''}`} style={{ left: pct(block.left), width: pct(Math.min(block.width, 0.14)) }} title={entry.sound}>{entry.sound}</span>;
            })}
          </div>
        </div>
      </div>
      <div className="sr-timeline__panels">
        <div className="sr-nudge" aria-label="The selected shot">
          {shot ? (
            <>
              <h4><Scissors size={14} aria-hidden /> Shot {shot.index + 1} <small>{shot.length.toFixed(1)} s · starts at {formatFilmTime(shot.start)}</small></h4>
              <div className="sr-nudge__body">
                <Clip url={take?.url ?? null} poster={shot.keyframe.url} autoPlay label={`Take ${take?.n ?? 1} of shot ${shot.index + 1}`} className="sr-nudge__clip" />
                <div className="sr-nudge__controls">
                  {shot.takes.length > 0 ? (
                    <Field label="Take on the timeline">
                      <Segmented aria-label="Take" size="sm" value={String(shot.take)} onChange={(v) => onNudge(shot.id, { take: Number(v) })} options={shot.takes.map((t, index) => ({ value: String(index), label: `Take ${t.n}${t.state === 'ready' ? '' : t.state === 'failed' ? ' (failed)' : ' …'}` }))} />
                    </Field>
                  ) : <p className="sr-note">{film.mode === 'film' ? 'Not filmed yet: the timeline pans over the picture.' : 'An animatic pans slowly over the picture.'}</p>}
                  <Slider label="Hold the cut" value={hold} min={-2} max={5} step={0.1} format={(v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} s`} onChange={(v) => { setDraft({ id: shot.id, hold: v, offset }); }} />
                  {take && <Slider label="Start into the clip" value={offset} min={0} max={3} step={0.1} format={(v) => `${v.toFixed(1)} s`} onChange={(v) => setDraft({ id: shot.id, hold, offset: v })} />}
                  <div className="sr-actions">
                    <Button type="button" size="sm" variant="primary" disabled={!draft || draft.id !== shot.id || busy} onClick={() => onNudge(shot.id, { hold, offset })} data-testid="film-nudge-apply">Apply</Button>
                    {film.mode === 'film' && shot.keyframe.state === 'ready' && <Button type="button" size="sm" variant="outline" icon={<Camera size={13} />} disabled={busy || shot.takes.some((t) => t.state === 'waiting' || t.state === 'working')} onClick={() => onRetake(shot.id)}>New take</Button>}
                  </div>
                </div>
              </div>
            </>
          ) : <p className="sr-note">Pick a shot on the Picture track.</p>}
        </div>
        <div className="sr-mix" aria-label="Levels">
          <h4><Volume2 size={14} aria-hidden /> Levels</h4>
          <Slider label="Narration" value={mix.narration} min={0} max={1.5} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => commitMix({ narration: v })} />
          <Slider label="Score" value={mix.music} min={0} max={1.5} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => commitMix({ music: v })} />
          <Slider label="Sound" value={mix.sound} min={0} max={1.5} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => commitMix({ sound: v })} />
          <Slider label="Cross-fade" value={mix.crossfade} min={0} max={FILM_LIMITS.crossfade_max_s} step={0.1} format={(v) => (v === 0 ? 'hard cuts' : `${v.toFixed(1)} s`)} onChange={(v) => commitMix({ crossfade: v })} />
          <Switch checked={mix.duck} onChange={(duck) => commitMix({ duck })} label="Lower music under the voice" />
          <Switch checked={mix.subtitles} onChange={(subtitles) => commitMix({ subtitles })} label="Subtitles in the picture" />
        </div>
      </div>
    </section>
  );
}

function AudioWave() {
  return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M2 10v3M6 6v11M10 3v18M14 8v7M18 5v13M22 10v3" /></svg>;
}

// ---- one film -------------------------------------------------------------------------------------------------------

function FilmView({ id, onBack, onGone }: { id: string; onBack: () => void; onGone: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [fast, setFast] = useState(true);
  const q = useQuery(['film', id], (signal) => filmsApi.get(id, signal), { refreshMs: fast ? 2000 : 15000 });
  const film = q.data;
  const [local, setLocal] = useState<Record<string, Partial<FilmShotInput>>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ style?: string; score?: string }>({});
  const mixTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingMix = useRef<Partial<FilmMix>>({});
  const busyFilm = film ? isBusy(film) : true;
  useEffect(() => setFast(busyFilm), [busyFilm]);
  useEffect(() => () => { if (mixTimer.current) clearTimeout(mixTimer.current); }, []);

  if (q.error && !film) return <Callout tone="danger" title="The film could not be loaded" action={<Button size="sm" onClick={onBack}>All films</Button>}>{errorText(q.error)}</Callout>;
  if (!film) return <Skeleton height={420} radius={18} />;

  const editable = ['storyboard', 'done', 'failed', 'cancelled', 'scheduled'].includes(film.status);
  const shots: FilmShotView[] = film.shots.map((shot) => ({ ...shot, ...(local[shot.id] as Partial<FilmShotView> | undefined) }));
  const status = STATUS_WORDS[film.status];
  const set = (_next: Film): void => invalidateQueries('films');
  const act = async (name: string, fn: () => Promise<Film | void>, done?: string): Promise<boolean> => {
    setBusy(name);
    setError(null);
    try {
      const next = await fn();
      if (next) set(next);
      await q.refetch();
      if (done) toast.toast({ tone: 'ok', title: done });
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const dirtyShots = Object.keys(local).length > 0;
  const commit = (list: FilmShotView[] = shots): void => {
    if (!dirtyShots && list === shots) return;
    void act('save', async () => {
      const next = await filmsApi.update(id, { shots: shotsBody(list) });
      setLocal({});
      return next;
    });
  };
  const replace = (list: FilmShotView[]): void => commit(list);
  const roll = (startAt?: number): Promise<boolean> => act('roll', async () => {
    if (dirtyShots) await filmsApi.update(id, { shots: shotsBody(shots) });
    setLocal({});
    return filmsApi.roll(id, startAt ? { start_at: startAt } : {});
  }, startAt ? `Rolls at ${clockTime(startAt)}: you can close this page` : 'Rolling');
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: `Delete “${film.title}”?`, description: 'The storyboard, its pictures and takes are removed. A finished film stays in your video library.', confirmLabel: 'Delete', danger: true }))) return;
    if (await act('delete', async () => { await filmsApi.remove(id); })) onGone();
  };
  const mixLater = (change: Partial<FilmMix>): void => {
    pendingMix.current = { ...pendingMix.current, ...change };
    if (mixTimer.current) clearTimeout(mixTimer.current);
    mixTimer.current = setTimeout(() => {
      const mix = pendingMix.current;
      pendingMix.current = {};
      void act('mix', () => filmsApi.update(id, { mix }));
    }, 500);
  };
  const canRoll = ['storyboard', 'failed', 'cancelled', 'done', 'scheduled'].includes(film.status) && film.shots.length > 0;
  const canExport = ['storyboard', 'done', 'failed', 'cancelled'].includes(film.status) && film.shots.length > 0 && film.shots.every((shot) => shot.keyframe.state === 'ready');
  const working = film.status === 'filming' || film.status === 'assembling' || film.status === 'scheduled';
  const unfilmed = film.mode === 'film' ? film.progress.shots - film.progress.filmed : film.progress.shots - film.progress.pictures;
  const rollLabel = film.status === 'done' && unfilmed === 0 ? 'Roll again' : film.status === 'cancelled' || film.status === 'failed' ? 'Carry on' : 'Roll camera';

  return (
    <div className="sr-film" data-testid="film-view">
      <header className="sr-film__head">
        <button type="button" className="sr-linkbtn" onClick={onBack}><ArrowLeft size={13} /> All films</button>
        <div className="sr-film__title">
          <Input className="sr-film__name" value={title ?? film.title} maxLength={FILM_LIMITS.title} aria-label="Title" disabled={!editable} onChange={(e) => setTitle(e.target.value)} onBlur={() => { if (title !== null && title.trim() && title !== film.title) void act('title', () => filmsApi.update(id, { title: title.trim() })); setTitle(null); }} />
          <Badge tone={status.tone} dot pulse={busyFilm}>{film.status === 'scheduled' && film.start_at ? `Rolls at ${clockTime(film.start_at)}` : status.label}</Badge>
          <span className="sr-film__facts">{filmFacts(film)}</span>
        </div>
        <div className="sr-film__actions">
          {working ? (
            <Button variant="outline" icon={<Square size={14} />} loading={busy === 'stop'} onClick={() => void act('stop', () => filmsApi.cancel(id))} data-testid="film-stop">{film.status === 'scheduled' ? 'Do not roll' : 'Stop'}</Button>
          ) : (
            <>
              <Button variant="primary" icon={<Clapperboard size={15} />} loading={busy === 'roll'} disabled={!canRoll || film.status === 'writing'} onClick={() => void roll()} data-testid="film-roll">{rollLabel}</Button>
              <Menu label="Roll later" align="end" trigger={<Button variant="outline" icon={<Moon size={14} />} disabled={!canRoll || film.status === 'writing'} data-testid="film-roll-later">Tonight</Button>} items={[
                { heading: 'Start filming while you sleep' },
                ...[22, 23, 0, 1].map((hour) => ({ id: `at-${hour}`, label: `At ${String(hour).padStart(2, '0')}:00`, detail: hour === 23 ? 'watch it at breakfast' : undefined, onSelect: () => void roll(tonight(hour)) })),
              ]} />
            </>
          )}
          <Button variant={film.cut_stale || (!film.cut && canExport) ? 'gold' : 'outline'} icon={<Scissors size={14} />} loading={busy === 'export'} disabled={!canExport} onClick={() => void act('export', () => filmsApi.assemble(id))} data-testid="film-export">{film.cut ? 'Export again' : film.mode === 'film' && unfilmed > 0 ? 'Preview animatic' : 'Export MP4'}</Button>
          <Menu label="More" align="end" trigger={<Button variant="ghost" aria-label="More">⋯</Button>} items={[
            { id: 'rewrite', label: 'Write the storyboard again', detail: 'From the premise; pictures and takes are dropped', icon: <Sparkles size={14} />, disabled: !editable, onSelect: () => void (async () => { if (await confirm({ title: 'Write the storyboard again?', description: 'Every shot, its picture and its takes are replaced by a new storyboard.', confirmLabel: 'Write again', danger: true })) void act('rewrite', () => filmsApi.rewrite(id)); })() },
            { id: 'mode', label: film.mode === 'film' ? 'Make it an animatic' : 'Make it moving shots', detail: film.mode === 'film' ? 'Pan over the pictures, no video model' : 'Animate every shot with the video model', icon: <FilmIcon size={14} />, disabled: !editable, onSelect: () => void act('mode', () => filmsApi.update(id, { mode: (film.mode === 'film' ? 'animatic' : 'film') as FilmMode })) },
            { separator: true },
            { id: 'delete', label: 'Delete the film', danger: true, icon: <Trash2 size={14} />, onSelect: () => void remove() },
          ]} />
        </div>
      </header>

      <div className="sr-meta">
        <span><b>Narrator</b>{film.narrator_name ?? 'the default voice'}</span>
        <label><b>Look</b><input value={meta.style ?? film.style} disabled={!editable} placeholder="none" maxLength={FILM_LIMITS.style} onChange={(e) => setMeta((m) => ({ ...m, style: e.target.value }))} onBlur={() => { if (meta.style !== undefined && meta.style !== film.style) void act('style', () => filmsApi.update(id, { style: meta.style ?? '' })); setMeta((m) => ({ score: m.score })); }} /></label>
        <label><b>Score</b><input value={meta.score ?? film.score} disabled={!editable} placeholder="no music" maxLength={FILM_LIMITS.score} onChange={(e) => setMeta((m) => ({ ...m, score: e.target.value }))} onBlur={() => { if (meta.score !== undefined && meta.score !== film.score) void act('score', () => filmsApi.update(id, { score: meta.score ?? '' })); setMeta((m) => ({ style: m.style })); }} /></label>
        {film.cast.length > 0 && <span><b>Cast</b>{film.cast.map((member) => member.name).join(', ')}</span>}
        <span className="sr-meta__progress"><b>{progressLine(film)}</b>{film.message && <em>{film.message}</em>}</span>
      </div>
      {film.status === 'filming' && film.progress.clips_total > 0 && <Meter value={film.progress.clips_done / film.progress.clips_total} label="Clips filmed" />}
      {error && <Callout tone="danger">{error}</Callout>}
      {film.status === 'failed' && film.message && <Callout tone="danger" title="The film stopped">{film.message}</Callout>}
      {film.notes.map((note) => <Callout key={note} tone="info">{note}</Callout>)}

      {film.status === 'writing' ? (
        <div className="sr-writing"><Spinner size={20} /> <span>Writing the storyboard: {filmShotCount(film.length)} shots from your premise…</span></div>
      ) : (
        <>
          {film.cut && (
            <section className="sr-cut" aria-label="The film">
              <Clip url={film.cut.url} poster={film.cut.poster_url} label={film.title} className="sr-cut__clip" />
              <div className="sr-cut__side">
                <h3>{film.title}</h3>
                <p className="sr-note">{formatFilmTime(film.cut.seconds)} · in your video library</p>
                {film.cut_stale && <Callout tone="warn">The timeline changed since this cut. Export again to see it.</Callout>}
                <div className="sr-actions">
                  <Button size="sm" variant="outline" icon={<Download size={13} />} onClick={() => void api.jobs.blob(film.cut!.url).then((blob) => saveBlob(blob, `${film.title}.mp4`)).catch((e: unknown) => setError(errorText(e)))}>Download MP4</Button>
                  {film.cut.subtitles_url && <Button size="sm" variant="ghost" icon={<Subtitles size={13} />} onClick={() => void api.jobs.blob(film.cut!.subtitles_url as string).then((blob) => saveBlob(blob, `${film.title}.srt`)).catch((e: unknown) => setError(errorText(e)))}>Subtitles (.srt)</Button>}
                </div>
              </div>
            </section>
          )}
          <section className="sr-board" aria-label="Storyboard">
            <header className="sr-board__head">
              <h3>Storyboard</h3>
              <span className="sr-note">{editable ? 'Edit any line; changes are saved when you leave the field.' : 'Locked while the film is made. The timeline can still be nudged.'}{busy === 'save' ? ' Saving…' : ''}</span>
            </header>
            <div className="sr-grid">
              {shots.map((shot, index) => (
                <ShotCard key={shot.id} film={film} shot={shot} editable={editable} selected={selected === shot.id} busy={busy !== null}
                  onSelect={() => setSelected(shot.id)}
                  onChange={(change) => setLocal((all) => ({ ...all, [shot.id]: { ...all[shot.id], ...change } }))}
                  onCommit={() => commit()}
                  onRedraw={() => void act('redraw', async () => { if (dirtyShots) { await filmsApi.update(id, { shots: shotsBody(shots) }); setLocal({}); } return filmsApi.redraw(id, shot.id); })}
                  onRetake={() => void act('retake', () => filmsApi.retake(id, shot.id), `Filming shot ${index + 1} again`)}
                  onMove={(by) => replace(moveShot(shots, index, by))}
                  onDelete={() => replace(shots.filter((entry) => entry.id !== shot.id))}
                />
              ))}
              {editable && film.shots.length < FILM_LIMITS.shots && (
                <button type="button" className="sr-shot sr-shot--add" onClick={() => void act('add', () => filmsApi.update(id, { shots: [...shotsBody(shots), { narration: '', picture: film.premise.slice(0, 200), motion: 'slow push in' }] }))} data-testid="film-add-shot"><Plus size={20} /> Add a shot</button>
              )}
            </div>
          </section>
          {film.shots.length > 0 && (
            <Timeline film={{ ...film, shots }} selected={selected ?? film.shots[0]?.id ?? null} busy={busy !== null} onSelect={setSelected}
              onNudge={(shotId, change) => void act('nudge', () => filmsApi.update(id, { shots: nudgeBody(film.shots, shotId, change) }))}
              onMix={mixLater}
              onRetake={(shotId) => void act('retake', () => filmsApi.retake(id, shotId), 'Filming the shot again')}
            />
          )}
        </>
      )}
    </div>
  );
}

function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'film';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---- the page -------------------------------------------------------------------------------------------------------

function FilmCard({ film, onOpen }: { film: FilmSummary; onOpen: () => void }) {
  const status = STATUS_WORDS[film.status];
  return (
    <button type="button" className="sr-card" onClick={onOpen} data-testid={`film-card-${film.id}`}>
      <span className="sr-card__pic">{film.poster_url ? <AuthImg src={film.poster_url} alt="" loading="lazy" lazy /> : <Clapperboard size={28} aria-hidden />}</span>
      <span className="sr-card__body">
        <b>{film.title}</b>
        <small>{formatFilmTime(film.seconds)} · {film.shots} shots{film.mode === 'animatic' ? ' · animatic' : ''}</small>
        <Badge size="sm" tone={status.tone} dot>{film.status === 'scheduled' && film.start_at ? `Rolls at ${clockTime(film.start_at)}` : film.status === 'filming' ? `Filming ${film.filmed}/${film.shots}` : status.label}</Badge>
      </span>
    </button>
  );
}

export default function ShowrunnerPage() {
  const { has } = useAuth();
  const [search, setSearch] = useSearchParams();
  const open = search.get('film');
  const preCast = search.get('cast');
  const [adding, setAdding] = useState(preCast !== null);
  const films = useQuery(['films'], (signal) => filmsApi.list(signal), { refreshMs: 10_000, enabled: !open });
  const cast = useQuery(['cast-list'], (signal) => castApi.list(signal), { enabled: has('images') && !open });
  const voices = useQuery(['cast-voices'], (signal) => api.studio.voices.list({ signal }), { enabled: has('voice') && !open });
  const voiceOptions = useMemo(() => [
    ...(voices.data?.library ?? []).filter((v) => v.owner !== 'other').map((v) => ({ value: v.id, label: `${v.name} (${v.type === 'clone' ? 'cloned voice' : 'blend'})` })),
    ...(voices.data?.data ?? []).filter((v) => !v.alias_of).map((v) => ({ value: v.id, label: `${v.name ?? v.id}${v.gender ? ` · ${v.gender}` : ''}${v.language ? ` · ${v.language}` : ''}` })),
  ], [voices.data]);
  const go = (id: string | null): void => setSearch((p) => {
    const next = new URLSearchParams(p);
    next.delete('cast');
    if (id) next.set('film', id);
    else next.delete('film');
    return next;
  });
  const list = films.data?.data ?? [];
  const showNew = adding || (!films.loading && !films.error && list.length === 0);

  return (
    <Page title="Showrunner" icon={<Clapperboard size={20} />} width="wide" description="One paragraph in, a narrated short film out: storyboard, moving shots, voice, score and sound, on one timeline."
      actions={!open && list.length > 0 && !adding ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)} data-testid="film-new">New film</Button> : undefined}>
      {open ? (
        <FilmView key={open} id={open} onBack={() => go(null)} onGone={() => { invalidateQueries('films'); go(null); }} />
      ) : films.error ? (
        <Callout tone="danger" title="The films could not be loaded">{errorText(films.error)}</Callout>
      ) : films.loading ? (
        <Skeleton height={320} radius={18} />
      ) : (
        <div className="sr-home">
          {showNew && <NewFilm cast={cast.data?.data ?? []} voices={voiceOptions} preCast={preCast && /^cast_[a-z0-9]{12}$/.test(preCast) ? preCast : null} onCancel={list.length ? () => setAdding(false) : null} onMade={(film) => { setAdding(false); invalidateQueries('films'); go(film.id); }} />}
          {list.length > 0 ? (
            <section aria-label="Your films">
              <h2 className="sr-home__title">Your films <small>{list.length} of {films.data?.limit || '∞'}</small></h2>
              <div className="sr-cards">{list.map((film) => <FilmCard key={film.id} film={film} onOpen={() => go(film.id)} />)}</div>
            </section>
          ) : !showNew ? <EmptyState title="No film yet" description="Write a premise to start the first one." /> : null}
        </div>
      )}
    </Page>
  );
}
