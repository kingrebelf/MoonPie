/**
 * Oven Window (`/oven`, docs/OVEN-WINDOW.md): a full-screen, living view of what the box is baking, for a spare
 * monitor, a tablet or the TV. One oven per GPU glows warmer as the card heats up; through each window you see the
 * model and the job inside with its progress; waiting jobs sit on trays; finished results slide onto the shelf, and
 * when nothing is baking the screen drifts through your favourites.
 *
 * Read-only. It listens to one server-sent stream (`/api/oven/events`), which the server composes from the pool's
 * events and the job events for this viewer; nothing here polls the pool, and nothing here can change anything.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link } from 'react-router';
import { ArrowLeft, Expand, EyeOff, Images, Shrink } from 'lucide-react';
import { useTheme } from '@moonpie/ui';
import { ovenSummary } from '@moonpie/shared';
import type { OvenGpu, OvenJob, OvenView } from '@moonpie/shared';
import { ApiError, api, isAbortError } from '../../api';
import type { LibraryJob } from '../../api';
import { useAuth } from '../../app/auth';
import { useBlobUrl } from '../studio/blobs';
import { KIND_NOUN, clockText, finishedSince, glowColor, isIdle, ovenFace, ownJobIds, retryDelay } from './model';
import type { SceneKind } from './model';
import { OvenScene } from './scenes';
import './oven.css';

type FeedStatus = 'connecting' | 'live' | 'reconnecting' | 'off' | 'denied';

const prefs = {
  get(key: string): boolean {
    try {
      return localStorage.getItem(`moonpie.oven.${key}`) === '1';
    } catch {
      return false;
    }
  },
  set(key: string, on: boolean): void {
    try {
      localStorage.setItem(`moonpie.oven.${key}`, on ? '1' : '0');
    } catch {
      /* storage is optional */
    }
  },
};

/** The live view: one stream, reconnected with a growing pause when it drops. */
function useOvenFeed(enabled: boolean): { view: OvenView | null; status: FeedStatus; message: string } {
  const [state, setState] = useState<{ view: OvenView | null; status: FeedStatus; message: string }>({ view: null, status: 'connecting', message: '' });
  useEffect(() => {
    if (!enabled) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const connect = async (): Promise<void> => {
      try {
        for await (const message of api.oven.events({ signal: stop.signal })) {
          if (message.event === 'oven') {
            attempt = 0;
            setState({ view: message.data, status: 'live', message: '' });
          } else if (message.event === 'off') {
            setState((s) => ({ ...s, status: 'off', message: message.data.message }));
            return;
          }
        }
      } catch (e) {
        if (stop.signal.aborted || isAbortError(e)) return;
        if (e instanceof ApiError && e.status === 404) return setState((s) => ({ ...s, status: 'off', message: e.message }));
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return setState((s) => ({ ...s, status: 'denied', message: e.message }));
      }
      if (stop.signal.aborted) return;
      // The stream ended or failed: keep what is on screen and try again (1, 2, 4 ... 30 s).
      setState((s) => ({ ...s, status: 'reconnecting' }));
      timer = setTimeout(() => void connect(), retryDelay(attempt++) * 1000);
    };
    void connect();
    return () => {
      stop.abort();
      if (timer) clearTimeout(timer);
    };
  }, [enabled]);
  return state;
}

function Ring({ value }: { value: number | null }) {
  if (value === null) return null;
  const r = 44;
  const c = 2 * Math.PI * r;
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className="ov-ring" role="img" aria-label={`${pct} percent`}>
      <svg viewBox="0 0 100 100" aria-hidden>
        <circle cx="50" cy="50" r={r} fill="none" stroke="var(--ov-scene-scrim)" strokeWidth="9" />
        <circle cx="50" cy="50" r={r} fill="none" stroke="var(--ov-glow)" strokeWidth="7" strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - pct / 100)} transform="rotate(-90 50 50)" />
      </svg>
      <span className="mp-num">{pct}</span>
    </div>
  );
}

function Oven({ gpu, still }: { gpu: OvenGpu; still: boolean }) {
  const face = ovenFace(gpu);
  const style = { '--ov-glow': glowColor(gpu.heat), '--ov-heat': String(gpu.heat) } as CSSProperties;
  return (
    <article className={`ov-oven ov-oven--${face.state}`} style={style} data-testid="oven" data-gpu={gpu.index} data-state={face.state} data-scene={face.scene} aria-label={`GPU ${gpu.index}: ${face.title}, ${face.line}`}>
      <header className="ov-oven__head">
        <span className="ov-oven__gpu mp-num">GPU {gpu.index}</span>
        <span className="ov-oven__temp mp-num">{gpu.temp_c !== null ? `${Math.round(gpu.temp_c)}°C` : gpu.util_pct !== null ? `${Math.round(gpu.util_pct)}%` : ''}</span>
      </header>
      <div className="ov-oven__window">
        <OvenScene kind={face.scene} still={still || face.state === 'ready' || face.state === 'empty'} />
        <div className="ov-oven__glass" aria-hidden />
        <Ring value={face.progress} />
        {face.more > 0 && <span className="ov-oven__more mp-num">+{face.more}</span>}
      </div>
      <footer className="ov-oven__foot">
        <strong className="ov-oven__title" data-testid="oven-title">{face.title}</strong>
        <span className="ov-oven__line">{face.line}</span>
        <span className="ov-oven__bar" aria-hidden><i style={{ width: `${face.progress === null ? (face.state === 'baking' || face.state === 'warming' ? 100 : 0) : Math.round(face.progress * 100)}%` }} className={face.progress === null && (face.state === 'baking' || face.state === 'warming') ? 'ov-oven__bar--busy' : ''} /></span>
      </footer>
    </article>
  );
}

function Tray({ job }: { job: OvenJob }) {
  return (
    <li className="ov-tray" data-testid="oven-tray" data-mine={job.mine ? '1' : '0'}>
      <span className="ov-tray__scene"><OvenScene kind={job.kind as SceneKind} still /></span>
      <span className="ov-tray__text">
        <b>{job.mine && job.title ? job.title : KIND_NOUN[job.kind] ?? 'a job'}</b>
        <small>{job.model_title}{job.position ? ` · #${job.position}` : ''}</small>
      </span>
    </li>
  );
}

function ShelfItem({ job, pictures, fresh }: { job: LibraryJob; pictures: boolean; fresh: boolean }) {
  const picture = useBlobUrl(pictures && job.has_thumb ? (job.thumb_url ?? null) : null);
  const title = job.name || (typeof job.params['prompt'] === 'string' ? (job.params['prompt'] as string) : '') || KIND_NOUN[job.kind as keyof typeof KIND_NOUN] || job.kind;
  return (
    <li className={`ov-shelf__item${fresh ? ' ov-shelf__item--fresh' : ''}`} data-testid="oven-shelf-item" title={title}>
      {picture.src ? <img src={picture.src} alt="" /> : <OvenScene kind={job.kind as SceneKind} still />}
      {!pictures && <span className="ov-shelf__name">{title}</span>}
    </li>
  );
}

/** While nothing is baking: one favourite at a time, drifting slowly (a still picture under reduced motion). */
function Favourites({ items, still }: { items: LibraryJob[]; still: boolean }) {
  const [at, setAt] = useState(0);
  useEffect(() => {
    if (items.length < 2) return;
    const timer = setInterval(() => setAt((n) => (n + 1) % items.length), 14_000);
    return () => clearInterval(timer);
  }, [items.length]);
  const job = items[at % Math.max(1, items.length)];
  const picture = useBlobUrl(job?.has_thumb ? (job.thumb_url ?? null) : null);
  if (!job || !picture.src) return null;
  return (
    <figure className={`ov-fav${still ? ' ov-fav--still' : ''}`} data-testid="oven-favourite" key={job.id}>
      <img src={picture.src} alt="" />
      <figcaption>From your favourites{job.name ? ` · ${job.name}` : ''}</figcaption>
    </figure>
  );
}

export default function OvenPage() {
  const { has } = useAuth();
  const allowed = has('monitor:read');
  const library = has('images') || has('3d') || has('sound') || has('video') || has('avatar') || has('voice');
  const { view, status, message } = useOvenFeed(allowed);
  const { motionConfig } = useTheme();
  const still = motionConfig === 'always' || (motionConfig === 'user' && typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true);

  const [namesOnly, setNamesOnly] = useState(() => prefs.get('namesOnly'));
  const pictures = (view?.pictures ?? true) && !namesOnly;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(timer);
  }, []);

  // ---- the shelf: the newest finished results, read again when one of the viewer's jobs leaves the ovens --------
  const [shelf, setShelf] = useState<LibraryJob[]>([]);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const [favourites, setFavourites] = useState<LibraryJob[]>([]);
  const shelfIds = useRef<Set<string> | null>(null);
  const loadShelf = useCallback(async () => {
    if (!library) return;
    try {
      const page = await api.media.list({ state: 'succeeded', sort: 'newest', limit: 9, owner: 'me' });
      const known = shelfIds.current;
      setFresh(new Set(known ? page.jobs.filter((job) => !known.has(job.id)).map((job) => job.id) : []));
      shelfIds.current = new Set(page.jobs.map((job) => job.id));
      setShelf(page.jobs);
    } catch {
      /* the shelf is decoration: an error leaves it as it is */
    }
  }, [library]);
  useEffect(() => {
    void loadShelf();
  }, [loadShelf]);
  const own = useMemo(() => ownJobIds(view), [view]);
  const ownBefore = useRef<string[]>([]);
  useEffect(() => {
    const done = finishedSince(ownBefore.current, own);
    ownBefore.current = own;
    if (!done.length) return;
    // The result is listed a moment after the job leaves the oven.
    const timer = setTimeout(() => void loadShelf(), 1200);
    return () => clearTimeout(timer);
  }, [own, loadShelf]);
  const idle = isIdle(view);
  useEffect(() => {
    if (!idle || !library || !pictures) return;
    let alive = true;
    api.media.list({ favorites: true, state: 'succeeded', kind: 'image,cutout,video,3d', limit: 24, owner: 'me' }).then((page) => alive && setFavourites(page.jobs.filter((job) => job.has_thumb)), () => undefined);
    return () => {
      alive = false;
    };
  }, [idle, library, pictures]);

  // ---- wall mode: full screen, the screen kept awake, the controls out of the way ------------------------------
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [quiet, setQuiet] = useState(false);
  useEffect(() => {
    const onChange = (): void => setFull(document.fullscreenElement !== null);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  useEffect(() => {
    // Keep a wall screen on while the page is visible, where the browser can.
    let lock: { release(): Promise<void> } | null = null;
    const ask = (): void => {
      const wake = (navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock;
      if (document.visibilityState === 'visible') void wake?.request('screen').then((l) => (lock = l), () => undefined);
    };
    ask();
    document.addEventListener('visibilitychange', ask);
    return () => {
      document.removeEventListener('visibilitychange', ask);
      void lock?.release().catch(() => undefined);
    };
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const wake = (): void => {
      setQuiet(false);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setQuiet(true), 5000);
    };
    wake();
    window.addEventListener('pointermove', wake);
    window.addEventListener('keydown', wake);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener('pointermove', wake);
      window.removeEventListener('keydown', wake);
    };
  }, []);
  const toggleFull = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void root.current?.requestFullscreen?.().catch(() => undefined);
  };

  const power = view?.power_w;
  return (
    <div ref={root} className={`ov${still ? ' ov--still' : ''}${quiet ? ' ov--quiet' : ''}`} data-testid="oven-root" data-status={status} data-pictures={pictures ? '1' : '0'} data-idle={idle ? '1' : '0'}>
      <div className="ov__drift">
        <header className="ov__head">
          <h1>In the oven</h1>
          <p className="ov__meta mp-num" data-testid="oven-summary">
            {clockText(now)}{typeof power === 'number' ? ` · ${Math.round(power)} W` : ''}{view ? ` · ${ovenSummary(view)}` : ''}
          </p>
          {status === 'reconnecting' && <span className="ov__status" role="status">reconnecting…</span>}
          <span className="ov__grow" />
          <div className="ov__tools">
            <Link className="ov-btn" to="/workflows/oven-window" aria-label="Leave the Oven Window"><ArrowLeft size={15} aria-hidden /> Leave</Link>
            <button type="button" className="ov-btn" aria-pressed={!pictures} disabled={view?.pictures === false} title={view?.pictures === false ? 'The owner set every screen to names only' : 'Names only: no pictures on this screen'} onClick={() => { prefs.set('namesOnly', !namesOnly); setNamesOnly(!namesOnly); }} data-testid="oven-names-only">
              {pictures ? <EyeOff size={15} aria-hidden /> : <Images size={15} aria-hidden />} {pictures ? 'Names only' : 'Show pictures'}
            </button>
            <button type="button" className="ov-btn" onClick={toggleFull} data-testid="oven-wall">{full ? <Shrink size={15} aria-hidden /> : <Expand size={15} aria-hidden />} {full ? 'Leave wall mode' : 'Wall mode'}</button>
          </div>
        </header>

        {!allowed || status === 'denied' ? (
          <p className="ov__note" role="alert">This account cannot open the Oven Window{message ? `: ${message}` : '.'}</p>
        ) : status === 'off' ? (
          <p className="ov__note" role="status" data-testid="oven-off">The Oven Window is switched off on this server. An owner can switch it on under Settings, Generators.</p>
        ) : !view ? (
          <div className="ov__ovens" aria-busy="true">{[0, 1, 2, 3].map((n) => <div key={n} className="ov-oven ov-oven--loading" />)}</div>
        ) : (
          <>
            <section className="ov__ovens" style={{ '--ov-count': String(Math.max(1, view.gpus.length)) } as CSSProperties} aria-label="GPUs">
              {view.gpus.map((gpu) => <Oven key={gpu.index} gpu={gpu} still={still} />)}
              {view.gpus.length === 0 && <p className="ov__note">No GPU is in the pool.</p>}
            </section>
            {view.trays.length > 0 && (
              <section className="ov__trays" aria-label="Waiting jobs">
                <h2>On trays</h2>
                <ul>{view.trays.slice(0, 8).map((job) => <Tray key={job.key} job={job} />)}</ul>
                {view.trays.length > 8 && <span className="ov__more mp-num">+{view.trays.length - 8} more</span>}
              </section>
            )}
            {idle && pictures && favourites.length > 0 && <Favourites items={favourites} still={still} />}
            {idle && !(pictures && favourites.length > 0) && <p className="ov__idle" data-testid="oven-idle">Nothing is baking. The ovens are {view.gpus.some((gpu) => gpu.models.length > 0) ? 'warm and ready' : 'cool'}.</p>}
            {shelf.length > 0 && (
              <section className="ov__shelf" aria-label="Finished results">
                <h2>Shelf</h2>
                <ul>{shelf.map((job) => <ShelfItem key={job.id} job={job} pictures={pictures} fresh={fresh.has(job.id)} />)}</ul>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
