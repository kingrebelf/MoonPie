import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { ArrowLeft, Box, Download, Film, Image as ImageIcon, Lock, Music2, Volume2 } from 'lucide-react';
import { LazyGlbViewer } from '@moonpie/ui/media';
import type { PublicShare, PublicShareItem } from '@moonpie/shared';
import { ShareError, clock, endsText, lineAt, lyricLines, shareClient, type ShareProblem } from './client';
import './share.css';

/**
 * A file address the page can hand to `<img>`, `<audio>`, `<video>` or the 3D viewer. The real server answers these
 * addresses directly. The in-app mock only answers `fetch`, so in mock mode the file is fetched and given as an object URL.
 */
const MOCK = import.meta.env.VITE_MOCK === '1';
function useFile(url: string | null): string | undefined {
  const [src, setSrc] = useState<string | undefined>(MOCK ? undefined : (url ?? undefined));
  useEffect(() => {
    if (!MOCK) return setSrc(url ?? undefined);
    if (!url) return setSrc(undefined);
    let alive = true;
    let made: string | null = null;
    void fetch(url).then((res) => (res.ok ? res.blob() : null)).then((blob) => {
      if (!blob || !alive) return;
      made = URL.createObjectURL(blob);
      setSrc(made);
    });
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url]);
  return src;
}

const KIND_WORD: Record<PublicShareItem['kind'], string> = { image: 'a picture', cutout: 'a picture', '3d': 'a 3D model', sound: 'a sound', music: 'a song', video: 'a video' };
const KIND_ICON = { image: ImageIcon, audio: Music2, video: Film, model: Box } as const;

const PROBLEM: Record<Exclude<ShareProblem, 'passcode' | 'wrong_passcode'>, { title: string; text: string }> = {
  not_found: { title: 'This link does not work', text: 'It may have ended, been switched off, or been copied incompletely. Ask the person who sent it for a new one.' },
  locked: { title: 'Too many wrong passcodes', text: 'This link is locked for a few minutes. Try again later.' },
  busy: { title: 'Too many requests', text: 'Wait a moment, then reload the page.' },
  offline: { title: 'The server did not answer', text: 'It may be restarting. Try again in a minute.' },
};

function Shell({ children, foot }: { children: React.ReactNode; foot?: string }) {
  return (
    <div className="sp">
      <main className="sp-main">{children}</main>
      <footer className="sp-foot"><span className="sp-moon" aria-hidden /> Shared from a private Moon-Pie{foot ? ` · ${foot}` : ''}</footer>
    </div>
  );
}

/** Lyrics that scroll with the song: the line being sung is bright and kept in the middle. */
function Lyrics({ lyrics, audio, duration }: { lyrics: string; audio: HTMLAudioElement | null; duration: number | null }) {
  const lines = useMemo(() => lyricLines(lyrics), [lyrics]);
  const [active, setActive] = useState(-1);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!audio) return undefined;
    const tick = () => setActive(lineAt(lines, audio.currentTime, Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (duration ?? 0)));
    audio.addEventListener('timeupdate', tick);
    audio.addEventListener('seeked', tick);
    return () => {
      audio.removeEventListener('timeupdate', tick);
      audio.removeEventListener('seeked', tick);
    };
  }, [audio, lines, duration]);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>('[data-on="1"]');
    if (el && box.current) box.current.scrollTo({ top: el.offsetTop - box.current.clientHeight / 2 + el.clientHeight / 2, behavior: 'smooth' });
  }, [active]);
  return (
    <div className="sp-lyrics" ref={box} aria-label="Lyrics">
      {lines.map((line, index) => (line.tag ? <p key={index} className="sp-lyrics__tag">{line.text}</p> : <p key={index} data-on={index === active ? '1' : '0'} data-sung={active > index ? '1' : '0'}>{line.text}</p>))}
    </div>
  );
}

function Viewer({ token, ticket, item, download }: { token: string; ticket: string | null; item: PublicShareItem; download: boolean }) {
  const url = (what: Parameters<typeof shareClient.file>[2]) => shareClient.file(token, item.id, what, ticket);
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const media = useFile(item.media === 'model' ? null : url('media'));
  const model = useFile(item.media === 'model' ? url('model') : null);
  const poster = useFile(item.media === 'video' && item.has_thumb ? url('poster') : null);
  const cover = useFile(item.media === 'audio' && (item.has_cover || item.has_thumb) ? url(item.has_cover ? 'cover' : 'thumb') : null);
  const facts = [KIND_WORD[item.kind], item.duration_s && item.media !== 'image' && item.media !== 'model' ? clock(item.duration_s) : '', item.media === 'image' && item.width && item.height ? `${item.width} × ${item.height}` : ''].filter(Boolean).join(', ');
  return (
    <article className={`sp-view sp-view--${item.media}`} data-testid="share-item">
      {item.media === 'image' && <img className="sp-picture" src={media} alt={item.title} />}
      {item.media === 'video' && <video className="sp-video" src={media} poster={poster} controls playsInline preload="metadata" />}
      {item.media === 'model' && <div className="sp-model">{model ? <LazyGlbViewer src={model} height={460} autoRotate label={item.title} /> : <span className="sp-spin" aria-hidden />}</div>}
      {item.media === 'audio' && (
        <div className="sp-song">
          <div className="sp-cover">{cover ? <img className={item.has_cover ? undefined : 'sp-cover__wave'} src={cover} alt="" /> : <Volume2 size={56} aria-hidden />}</div>
          <div className="sp-song__side">
            <h1>{item.title}</h1>
            <p className="sp-facts">{facts}</p>
            <audio ref={setAudio} src={media} controls preload="metadata" />
            {item.lyrics && <Lyrics lyrics={item.lyrics} audio={audio} duration={item.duration_s} />}
          </div>
        </div>
      )}
      {item.media !== 'audio' && <header className="sp-head"><h1>{item.title}</h1><p className="sp-facts">{facts}</p></header>}
      <div className="sp-under">
        {download && <a className="sp-btn" href={url('download')} download data-testid="share-download"><Download size={16} aria-hidden /> Download</a>}
        {item.licence_note && <small>{item.licence_note}</small>}
      </div>
    </article>
  );
}

function Tile({ token, ticket, item, onOpen }: { token: string; ticket: string | null; item: PublicShareItem; onOpen(): void }) {
  const Icon = KIND_ICON[item.media];
  const picture = useFile(item.has_cover ? shareClient.file(token, item.id, 'cover', ticket) : item.has_thumb ? shareClient.file(token, item.id, 'thumb', ticket) : null);
  return (
    <button type="button" className="sp-tile" onClick={onOpen}>
      <span className="sp-tile__pic">{picture ? <img src={picture} alt="" loading="lazy" /> : <Icon size={34} aria-hidden />}</span>
      <span className="sp-tile__name"><Icon size={13} aria-hidden /> {item.title}</span>
    </button>
  );
}

export function SharePage({ token }: { token: string | null }) {
  const [share, setShare] = useState<PublicShare | null>(null);
  const [problem, setProblem] = useState<ShareProblem | null>(token ? null : 'not_found');
  const [ticket, setTicket] = useState<string | null>(null);
  const [passcode, setPasscode] = useState('');
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);

  const load = useCallback((withTicket: string | null) => {
    if (!token) return;
    shareClient.open(token, withTicket).then(
      (data) => {
        setShare(data);
        setProblem(null);
        document.title = `${data.title} · shared from a Moon-Pie`;
      },
      (e: unknown) => setProblem(e instanceof ShareError ? e.problem : 'offline'),
    );
  }, [token]);
  useEffect(() => load(null), [load]);

  const unlock = (event: FormEvent) => {
    event.preventDefault();
    if (!token || !passcode) return;
    setBusy(true);
    shareClient.unlock(token, passcode).then(
      (answer) => {
        setTicket(answer.ticket);
        setPasscode('');
        load(answer.ticket);
      },
      (e: unknown) => setProblem(e instanceof ShareError ? e.problem : 'offline'),
    ).finally(() => setBusy(false));
  };

  if (problem === 'passcode' || problem === 'wrong_passcode') {
    return (
      <Shell>
        <form className="sp-card sp-gate" onSubmit={unlock}>
          <Lock size={28} aria-hidden />
          <h1>This link needs a passcode</h1>
          <p>The person who shared it has the passcode.</p>
          <input className="sp-input" type="password" autoFocus autoComplete="off" value={passcode} onChange={(e) => setPasscode(e.target.value)} aria-label="Passcode" placeholder="Passcode" maxLength={200} />
          {problem === 'wrong_passcode' && <p className="sp-wrong" role="alert">That passcode is not right.</p>}
          <button className="sp-btn sp-btn--primary" type="submit" disabled={busy || !passcode}>Open</button>
        </form>
      </Shell>
    );
  }
  if (problem) return <Shell><div className="sp-card sp-gate"><h1>{PROBLEM[problem].title}</h1><p>{PROBLEM[problem].text}</p></div></Shell>;
  if (!share || !token) return <Shell><div className="sp-card sp-gate"><span className="sp-spin" aria-hidden /><p>Opening…</p></div></Shell>;

  const foot = endsText(share.expires_at);
  const single = share.kind === 'job' ? share.items[0] : share.items.find((item) => item.id === opened);
  if (share.items.length === 0) return <Shell foot={foot}><div className="sp-card sp-gate"><h1>{share.title}</h1><p>There is nothing in this collection yet.</p></div></Shell>;
  if (single) {
    return (
      <Shell foot={foot}>
        {share.kind === 'collection' && <button type="button" className="sp-back" onClick={() => setOpened(null)}><ArrowLeft size={15} aria-hidden /> {share.title}</button>}
        <div className="sp-card"><Viewer key={single.id} token={token} ticket={ticket} item={single} download={share.allow_download} /></div>
      </Shell>
    );
  }
  return (
    <Shell foot={foot}>
      <header className="sp-head sp-head--top"><h1>{share.title}</h1><p className="sp-facts">{share.items.length} {share.items.length === 1 ? 'thing' : 'things'}{share.truncated ? ' (the newest ones)' : ''}</p></header>
      <div className="sp-grid" data-testid="share-grid">{share.items.map((item) => <Tile key={item.id} token={token} ticket={ticket} item={item} onOpen={() => setOpened(item.id)} />)}</div>
    </Shell>
  );
}
