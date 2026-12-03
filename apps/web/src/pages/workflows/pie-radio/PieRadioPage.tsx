/**
 * Pie Radio (`/workflows/pie-radio`, docs/PIE-RADIO.md): pick a station and it plays Library songs that fit, a host
 * speaks between songs, and new songs are composed in the background. The queue lives on the server; this page is
 * its player: one audio element, a check-in every few seconds while it plays, and "next" when a track ends.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { Disc3, Mic, Music, Pause, Pencil, Play, Plus, Radio, Send, SkipForward, Sparkles, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react';
import { Badge, Button, Callout, Dialog, EmptyState, Field, IconButton, Input, Meter, Segmented, Select, Skeleton, Slider, Switch, Textarea, useConfirm, useToast } from '@moonpie/ui';
import type { RadioInfo, RadioItem, RadioPreset, RadioQueue, RadioStation, RadioStationInput } from '@moonpie/shared';
import { ApiError, invalidateQueries, useQuery } from '../../../api';
import { Page } from '../../../components/Page';
import { playableUrl, releaseUrl } from '../radio-slice-media';
import { clock, radioApi, shareWords, sourcesOf, styleChips } from './api';
import './radio.css';

const KEYS = { info: 'radio-info', stations: 'radio-stations' } as const;
const POLL_MS = 5000;
const message = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : 'Something went wrong');

// ---- the player ----------------------------------------------------------------------------------------------------

interface PlayerState {
  queue: RadioQueue | null;
  playing: boolean;
  /** Seconds into the current track, and its length when the browser knows it. */
  position: number;
  duration: number | null;
  error: string | null;
}

/**
 * Plays one station. `tune(id)` starts it (call it from a click, so the browser allows sound); the hook then follows
 * the server's queue: it plays what is "now", tells the server when that ended or was skipped, and checks in while
 * it plays so the station stays on air.
 */
function usePlayer() {
  const [stationId, setStationId] = useState<string | null>(null);
  const [state, setState] = useState<PlayerState>({ queue: null, playing: false, position: 0, duration: null, error: null });
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const advanceRef = useRef<(reason: 'ended' | 'skip') => Promise<void>>(async () => undefined);
  const live = useRef({ stationId: null as string | null, itemId: null as string | null, sources: [] as string[], index: 0, wantPlay: false, advancing: false });

  /** Point the element at source `index` of the current item, and play it when the station is playing. */
  const load = useCallback((index: number): void => {
    const ref = live.current;
    const audio = audioRef.current;
    const url = ref.sources[index];
    const item = ref.itemId;
    if (!audio || !url) return;
    ref.index = index;
    void playableUrl(url)
      .then((src) => {
        // The queue moved on while this was loading.
        if (live.current.itemId !== item || live.current.index !== index || audioRef.current !== audio) return releaseUrl(src);
        releaseUrl(audio.src);
        audio.src = src;
        if (live.current.wantPlay) void audio.play().catch(() => setState((s) => ({ ...s, playing: false })));
      })
      .catch(() => void advanceRef.current('skip'));
  }, []);

  const apply = useCallback((queue: RadioQueue): void => {
    const now = queue.now;
    const ref = live.current;
    setState((s) => ({ ...s, queue, error: null }));
    const audio = audioRef.current;
    if (!audio) return;
    if (!now) {
      ref.itemId = null;
      audio.removeAttribute('src');
      return;
    }
    if (now.id === ref.itemId) return;
    ref.itemId = now.id;
    ref.sources = sourcesOf(now);
    ref.index = 0;
    setState((s) => ({ ...s, position: 0, duration: now.duration_s }));
    audio.pause();
    load(0);
  }, [load]);

  const advance = useCallback(async (reason: 'ended' | 'skip'): Promise<void> => {
    const ref = live.current;
    if (!ref.stationId || !ref.itemId || ref.advancing) return;
    ref.advancing = true;
    try {
      apply(await radioApi.next(ref.stationId, ref.itemId, reason));
    } catch (error) {
      setState((s) => ({ ...s, error: message(error) }));
    } finally {
      ref.advancing = false;
    }
  }, [apply]);
  advanceRef.current = advance;

  // One audio element for the page's lifetime.
  useEffect(() => {
    const audio = new Audio();
    audio.preload = 'auto';
    audioRef.current = audio;
    const onEnded = (): void => {
      const ref = live.current;
      // A host break is two files: the jingle, then the line.
      if (ref.index + 1 < ref.sources.length) return load(ref.index + 1);
      void advance('ended');
    };
    const onError = (): void => {
      // A file that will not play is skipped rather than leaving the station silent.
      if (live.current.itemId && audio.src) void advance('skip');
    };
    const onTime = (): void => setState((s) => ({ ...s, position: audio.currentTime, duration: Number.isFinite(audio.duration) && live.current.sources.length === 1 ? audio.duration : s.duration }));
    const onPlay = (): void => setState((s) => ({ ...s, playing: true }));
    const onPause = (): void => setState((s) => ({ ...s, playing: audio.ended || live.current.wantPlay ? s.playing : false }));
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.addEventListener('timeupdate', onTime);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    return () => {
      audio.pause();
      releaseUrl(audio.src);
      audio.removeAttribute('src');
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.removeEventListener('timeupdate', onTime);
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audioRef.current = null;
    };
  }, [advance, load]);

  // The check-in: while playing it keeps the station on air; paused, it only watches the queue.
  useEffect(() => {
    if (!stationId) return undefined;
    let stopped = false;
    const check = async (): Promise<void> => {
      try {
        const queue = await radioApi.queue(stationId, live.current.wantPlay);
        if (!stopped && live.current.stationId === stationId) apply(queue);
      } catch (error) {
        if (!stopped) setState((s) => ({ ...s, error: message(error) }));
      }
    };
    void check();
    const timer = setInterval(() => void check(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [stationId, apply]);

  const tune = useCallback((id: string): void => {
    const ref = live.current;
    const audio = audioRef.current;
    if (ref.stationId !== id) {
      audio?.pause();
      ref.stationId = id;
      ref.itemId = null;
      ref.sources = [];
      setState({ queue: null, playing: false, position: 0, duration: null, error: null });
      setStationId(id);
    }
    ref.wantPlay = true;
    // Inside the click: start (or resume) right away when a track is already loaded.
    if (audio?.src && ref.itemId) void audio.play().catch(() => undefined);
    else setState((s) => ({ ...s, playing: true }));
  }, []);

  const pause = useCallback((): void => {
    live.current.wantPlay = false;
    audioRef.current?.pause();
    setState((s) => ({ ...s, playing: false }));
  }, []);

  const stop = useCallback((): void => {
    pause();
    live.current.stationId = null;
    live.current.itemId = null;
    setStationId(null);
    setState({ queue: null, playing: false, position: 0, duration: null, error: null });
  }, [pause]);

  return { stationId, state, tune, pause, stop, skip: () => advance('skip'), apply };
}

// ---- station editor --------------------------------------------------------------------------------------------------

type Draft = Pick<RadioStationInput, 'name' | 'style' | 'vocals' | 'new_share' | 'jingle' | 'color'> & { host: RadioStationInput['host'] };
const BLANK: Draft = { name: '', style: '', vocals: 'instrumental', new_share: 0.5, jingle: true, color: 'violet', host: { enabled: true, name: 'Captain Biscuit', voice: 'af_heart', every: 3, say_time: true, mention_activity: false } };

function StationDialog({ info, station, preset, onClose, onSaved }: { info: RadioInfo; station: RadioStation | null; preset: RadioPreset | null; onClose: () => void; onSaved: (station: RadioStation) => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() => (station ? { name: station.name, style: station.style, vocals: station.vocals, new_share: station.new_share, jingle: station.jingle, color: station.color, host: station.host } : preset ? { ...BLANK, name: preset.name, style: preset.style, vocals: preset.vocals, color: preset.color } : BLANK));
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof Draft>(key: K, value: Draft[K]): void => setDraft((d) => ({ ...d, [key]: value }));
  const host = <K extends keyof Draft['host']>(key: K, value: Draft['host'][K]): void => setDraft((d) => ({ ...d, host: { ...d.host, [key]: value } }));
  const valid = draft.name.trim().length > 0 && draft.style.trim().length > 1;
  const voices = info.voices.some((v) => v.id === draft.host.voice) ? info.voices : [{ id: draft.host.voice, name: draft.host.voice }, ...info.voices];

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      onSaved(station ? await radioApi.update(station.id, draft) : await radioApi.create(draft));
      invalidateQueries(KEYS.stations);
      onClose();
    } catch (error) {
      toast.error('Could not save the station', message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open onClose={onClose} width={620} title={station ? `Edit ${station.name}` : 'New station'} description="Describe the sound. The station plays Library songs that fit it and composes new ones in the same style."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!valid} onClick={() => void save()} data-testid="radio-save-station">{station ? 'Save' : 'Create station'}</Button></>}
    >
      <div className="rad-form">
        <Field label="Name"><Input value={draft.name} maxLength={60} onChange={(e) => set('name', e.target.value)} placeholder="Lo-fi bakery" data-testid="radio-name" /></Field>
        <Field label="Sound" hint="Genre, mood, instruments, tempo. Commas between the parts."><Textarea rows={2} value={draft.style} maxLength={400} onChange={(e) => set('style', e.target.value)} placeholder="lo-fi hip hop, warm keys, soft drums, 70-85 bpm" data-testid="radio-style" /></Field>
        <Field label="Singing in new songs">
          <Segmented value={draft.vocals} onChange={(v) => set('vocals', v)} options={[{ value: 'instrumental', label: 'Instrumental' }, { value: 'mixed', label: 'Some sung' }, { value: 'songs', label: 'Sung' }]} />
        </Field>
        <Slider label="New music" value={Math.round(draft.new_share * 100)} min={0} max={100} step={10} onChange={(v) => set('new_share', v / 100)} format={(v) => `${shareWords(v / 100)} (${v}%)`} disabled={!info.can_compose} />
        {!info.can_compose && <p className="rad-hint">{info.compose_why_not}</p>}
        <Switch checked={draft.host.enabled} onChange={(v) => host('enabled', v)} label="A host speaks between songs" description={info.can_speak ? 'Names the song, says the time, introduces what is next.' : 'The voice model is not available here, so the host stays quiet.'} />
        {draft.host.enabled && (
          <div className="rad-form__host">
            <Field label="Host's name"><Input value={draft.host.name} maxLength={40} onChange={(e) => host('name', e.target.value)} /></Field>
            <Field label="Voice"><Select value={draft.host.voice} onChange={(v) => host('voice', v)} options={voices.map((v) => ({ value: v.id, label: v.name }))} /></Field>
            <Slider label="Talks" value={draft.host.every} min={1} max={8} onChange={(v) => host('every', v)} format={(v) => (v === 1 ? 'after every song' : `every ${v} songs`)} />
            <Switch checked={draft.host.say_time} onChange={(v) => host('say_time', v)} label="Says the time" />
            <Switch checked={draft.host.mention_activity} onChange={(v) => host('mention_activity', v)} label="Mentions what finished on the server" description="Your finished videos, 3D models and training runs. Leave it off where other people can hear." />
            <Switch checked={draft.jingle} onChange={(v) => set('jingle', v)} label="Station jingle before the host" description={info.can_jingle ? 'A four-second sting, made once for this station.' : 'Needs Stable Audio, which is not installed here.'} disabled={!info.can_jingle} />
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ---- the queue --------------------------------------------------------------------------------------------------------

function QueueRow({ item }: { item: RadioItem }) {
  const Icon = item.type === 'break' ? Mic : item.state === 'composing' ? Sparkles : Music;
  return (
    <li className={clsx('rad-row', `rad-row--${item.type}`, item.state === 'composing' && 'is-composing')} data-testid={`radio-item-${item.type}`}>
      <span className="rad-row__icon" aria-hidden><Icon size={16} /></span>
      <div className="rad-row__body">
        <div className="rad-row__title">{item.title}</div>
        {item.type === 'break' && item.text ? <p className="rad-row__quote">“{item.text}”</p> : <div className="rad-row__sub">{item.subtitle}</div>}
        {item.state === 'composing' && <Meter value={item.progress} label={`Composing ${item.title}`} />}
      </div>
      {item.state === 'composing' ? <Badge size="sm" tone="accent" pulse dot>composing</Badge> : item.type === 'song' && item.duration_s ? <span className="rad-row__time mp-num">{clock(item.duration_s)}</span> : <Badge size="sm" tone={item.state === 'ready' ? 'ok' : 'neutral'}>{item.state === 'ready' ? 'ready' : 'soon'}</Badge>}
    </li>
  );
}

function NowPlaying({ station, player, info, onEdit }: { station: RadioStation; player: ReturnType<typeof usePlayer>; info: RadioInfo; onEdit: () => void }) {
  const toast = useToast();
  const [wish, setWish] = useState('');
  const [asking, setAsking] = useState(false);
  const { queue, playing, position, duration, error } = player.state;
  const now = queue?.now ?? null;
  const [coverFailed, setCoverFailed] = useState<string | null>(null);

  const vote = async (value: 'up' | 'down'): Promise<void> => {
    if (!now?.job_id || now.type !== 'song') return;
    try {
      player.apply(await radioApi.vote(station.id, now.job_id, now.vote === value ? null : value));
      if (value === 'down' && now.vote !== 'down') await player.skip();
    } catch (e) {
      toast.error('Could not save your vote', message(e));
    }
  };
  const ask = async (): Promise<void> => {
    if (wish.trim().length < 2) return;
    setAsking(true);
    try {
      player.apply(await radioApi.request(station.id, wish.trim()));
      setWish('');
      toast.ok('Request taken', 'It plays next as soon as it is composed.');
    } catch (e) {
      toast.error('Could not take the request', message(e));
    } finally {
      setAsking(false);
    }
  };

  const length = duration ?? now?.duration_s ?? null;
  const showCover = now?.cover_url && coverFailed !== now.id;
  return (
    <section className={clsx('rad-player', `rad-tone--${station.color}`)} aria-label={`Now playing on ${station.name}`}>
      <header className="rad-player__head">
        <div>
          <div className="mp-eyebrow">Pie Radio</div>
          <h2>{station.name}</h2>
        </div>
        <div className="rad-player__headright">
          {playing ? <Badge tone="danger" dot pulse data-testid="radio-on-air">on air</Badge> : <Badge tone="neutral">paused</Badge>}
          <IconButton label="Edit station" variant="ghost" size="sm" onClick={onEdit}><Pencil size={15} /></IconButton>
        </div>
      </header>

      {!queue ? (
        <Skeleton height={160} radius={18} />
      ) : !now ? (
        <EmptyState
          compact icon={<Disc3 size={28} />} title={queue.composing.length ? 'Composing your first songs' : 'Nothing to play yet'}
          description={queue.composing.length ? 'This station has no Library songs that it can play yet. The first new song starts as soon as it is ready.' : (queue.compose_note ?? 'Make a few songs in the Music studio, or let the station compose some.')}
          action={<Link className="mp-btn mp-btn--sm" to="/studio/music">Open the Music studio</Link>}
        />
      ) : (
        <div className="rad-now" data-testid="radio-now">
          <div className={clsx('rad-now__art', now.type === 'break' && 'is-break', playing && now.type === 'song' && 'is-spinning')} aria-hidden>
            {showCover ? <img src={now.cover_url as string} alt="" onError={() => setCoverFailed(now.id)} /> : now.type === 'break' ? <Mic size={34} /> : <Disc3 size={44} />}
          </div>
          <div className="rad-now__body">
            <div className="rad-now__title" data-testid="radio-now-title">{now.title}</div>
            <div className="rad-now__sub">{now.subtitle}</div>
            {now.type === 'break' && now.text && <p className="rad-now__quote">“{now.text}”</p>}
            {now.type === 'song' && now.style && <div className="rad-chips">{styleChips(now.style, 4).map((chip) => <span key={chip} className="rad-chip">{chip}</span>)}</div>}
            <div className="rad-now__bar" role="progressbar" aria-label="Position in the track" aria-valuemin={0} aria-valuemax={Math.round(length ?? 0)} aria-valuenow={Math.round(position)}>
              <span style={{ width: `${length ? Math.min(100, (position / length) * 100) : 0}%` }} />
            </div>
            <div className="rad-now__times mp-num"><span>{clock(position)}</span><span>{clock(length)}</span></div>
          </div>
        </div>
      )}

      <div className="rad-controls">
        <IconButton label={now?.vote === 'down' ? 'Remove thumbs down' : 'Thumbs down: skip it and never play it here again'} variant="ghost" active={now?.vote === 'down'} disabled={now?.type !== 'song'} onClick={() => void vote('down')} data-testid="radio-down"><ThumbsDown size={18} /></IconButton>
        {playing
          ? <Button variant="primary" size="lg" icon={<Pause size={18} />} onClick={player.pause} data-testid="radio-pause">Pause</Button>
          : <Button variant="primary" size="lg" icon={<Play size={18} />} onClick={() => player.tune(station.id)} data-testid="radio-play">Play</Button>}
        <IconButton label="Skip" variant="ghost" disabled={!now} onClick={() => void player.skip()} data-testid="radio-skip"><SkipForward size={18} /></IconButton>
        <IconButton label={now?.vote === 'up' ? 'Remove thumbs up' : 'Thumbs up: more like this'} variant="ghost" active={now?.vote === 'up'} disabled={now?.type !== 'song'} onClick={() => void vote('up')} data-testid="radio-up"><ThumbsUp size={18} /></IconButton>
      </div>
      {error && <Callout tone="warn" title="The station did not answer">{error}</Callout>}

      {queue && (
        <>
          <h3 className="rad-h3">Up next</h3>
          {queue.next.length + queue.composing.length === 0 ? <p className="rad-hint">Nothing queued yet.</p> : (
            <ul className="rad-queue" data-testid="radio-queue">
              {queue.next.map((item) => <QueueRow key={item.id} item={item} />)}
              {queue.composing.map((item) => <QueueRow key={item.id} item={item} />)}
            </ul>
          )}
          {queue.widened && <p className="rad-hint">No Library song matches this sound yet, so the station plays from your whole Library.</p>}

          <form className="rad-request" onSubmit={(e) => { e.preventDefault(); void ask(); }}>
            <Input value={wish} maxLength={200} onChange={(e) => setWish(e.target.value)} placeholder="Request a song: something for rain…" aria-label="Request a song" disabled={!info.can_compose} data-testid="radio-request" />
            <Button type="submit" icon={<Send size={15} />} loading={asking} disabled={!info.can_compose || wish.trim().length < 2}>Request</Button>
          </form>

          <dl className="rad-facts">
            <div><dt>Sound</dt><dd><span className="rad-chips">{styleChips(station.style).map((chip) => <span key={chip} className="rad-chip">{chip}</span>)}</span></dd></div>
            {queue.station.taste && <div><dt>This station likes</dt><dd>{queue.station.taste}</dd></div>}
            <div><dt>Host</dt><dd>{station.host.enabled && info.can_speak ? `${station.host.name} talks ${station.host.every === 1 ? 'after every song' : `every ${station.host.every} songs`}` : 'no host'}</dd></div>
            <div><dt>New music</dt><dd>{shareWords(station.new_share)}</dd></div>
            <div><dt>Library</dt><dd>{queue.library_matches} {queue.library_matches === 1 ? 'song fits' : 'songs fit'} · {queue.station.likes} liked · {queue.station.plays} played</dd></div>
          </dl>
          <p className="rad-hint" data-testid="radio-compose-note">
            {queue.compose_note ?? (playing ? 'New songs are composed at low priority while you listen, and wait whenever someone needs the GPU.' : 'New songs are composed only while the station plays.')}
          </p>
        </>
      )}
    </section>
  );
}

// ---- the page ---------------------------------------------------------------------------------------------------------

export default function PieRadioPage() {
  const toast = useToast();
  const confirm = useConfirm();
  const info = useQuery(KEYS.info, (signal) => radioApi.info(signal));
  const stations = useQuery(KEYS.stations, (signal) => radioApi.stations(signal), { enabled: info.data?.enabled === true });
  const player = usePlayer();
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ station: RadioStation | null; preset: RadioPreset | null } | null>(null);

  const list = stations.data ?? [];
  const current = list.find((s) => s.id === (selected ?? player.stationId)) ?? null;

  const open = (station: RadioStation): void => {
    setSelected(station.id);
    player.tune(station.id);
  };
  const remove = async (station: RadioStation): Promise<void> => {
    if (!(await confirm({ title: `Delete ${station.name}?`, description: 'The station, its likes and its history go. Songs stay in your Library.', confirmLabel: 'Delete station', danger: true }))) return;
    try {
      if (player.stationId === station.id) player.stop();
      await radioApi.remove(station.id);
      if (selected === station.id) setSelected(null);
      invalidateQueries(KEYS.stations);
    } catch (error) {
      toast.error('Could not delete the station', message(error));
    }
  };

  return (
    <Page title="Pie Radio" icon={<Radio size={20} />} description="Your own stations: music from your Library that fits, a host between songs, and new songs composed while you listen." width="wide"
      actions={info.data?.enabled ? <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditing({ station: null, preset: null })} data-testid="radio-new">New station</Button> : undefined}>
      {info.loading && !info.data ? <Skeleton height={280} radius={18} /> : info.error ? (
        <Callout tone="danger" title="Pie Radio could not be loaded">{message(info.error)}</Callout>
      ) : !info.data?.enabled ? (
        <EmptyState icon={<Radio size={28} />} title="Pie Radio is turned off" description="The owner can turn it on under Settings → Generators → Pie Radio." />
      ) : (
        <div className="rad-layout">
          <aside className="rad-side">
            <h2 className="rad-h3">Your stations</h2>
            {stations.loading && !stations.data ? <Skeleton height={120} radius={14} /> : list.length === 0 ? <p className="rad-hint">No station yet. Start from one below, or describe your own.</p> : (
              <ul className="rad-stations" data-testid="radio-stations">
                {list.map((station) => {
                  const active = player.stationId === station.id;
                  return (
                    <li key={station.id} className={clsx('rad-station', `rad-tone--${station.color}`, current?.id === station.id && 'is-selected')}>
                      <button type="button" className="rad-station__main" onClick={() => open(station)} aria-label={`Tune in to ${station.name}`} data-testid={`radio-station-${station.name}`}>
                        <span className="rad-station__dot" aria-hidden>{active && player.state.playing ? <Disc3 size={18} className="rad-spin" /> : <Play size={16} />}</span>
                        <span className="rad-station__text">
                          <strong>{station.name}</strong>
                          <span>{styleChips(station.style, 3).join(' · ')}</span>
                        </span>
                      </button>
                      <IconButton label={`Delete ${station.name}`} variant="ghost" size="sm" onClick={() => void remove(station)}><Trash2 size={14} /></IconButton>
                    </li>
                  );
                })}
              </ul>
            )}
            <h2 className="rad-h3">Start from a preset</h2>
            <div className="rad-presets">
              {info.data.presets.map((preset) => (
                <button key={preset.id} type="button" className={clsx('rad-preset', `rad-tone--${preset.color}`)} onClick={() => setEditing({ station: null, preset })} data-testid={`radio-preset-${preset.id}`}>
                  <strong>{preset.name}</strong>
                  <span>{preset.blurb}</span>
                </button>
              ))}
            </div>
          </aside>
          <div className="rad-main">
            {current ? <NowPlaying key={current.id} station={current} player={player} info={info.data} onEdit={() => setEditing({ station: current, preset: null })} /> : (
              <EmptyState icon={<Radio size={30} />} title="Pick a station" description="Music starts at once from the songs in your Library that fit. Thumbs up and down steer what it plays and what it composes next." />
            )}
          </div>
        </div>
      )}
      {editing && info.data && (
        <StationDialog info={info.data} station={editing.station} preset={editing.preset} onClose={() => setEditing(null)} onSaved={(station) => { if (!editing.station) open(station); }} />
      )}
    </Page>
  );
}
