/**
 * "Make video" on a song (Lyric Video, docs/LYRIC-VIDEO.md): pick a style, watch the preview play at once in the
 * browser (the same lines and layout the server renders), choose shape, font and colour, and render.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AudioLines, Captions, Clapperboard, Ear, Film, Info, PencilLine } from 'lucide-react';
import { Badge, Button, Callout, Dialog, DialogClose, Input, Segmented, Select, Skeleton, Switch, Textarea, formatSeconds, useToast } from '@moonpie/ui';
import {
  LYRIC_TIMING_WORDS, LYRIC_VIDEO_ACCENTS, LYRIC_VIDEO_FONTS, LYRIC_VIDEO_LIMITS, LYRIC_VIDEO_STYLE_INFO,
  type JobView, type LyricLine, type LyricVideoAccent, type LyricVideoFont, type LyricVideoOptions, type LyricVideoShape, type LyricVideoStyle,
} from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../../api';
import { lyricVideoApi } from '../../../api/endpoints/workflows-media';
import { useBlobUrl } from '../../studio/blobs';
import { errorText } from '../../studio/util';
import type { WorkflowTarget } from '../media-host';
import { defaultSettings, frameAt, previewBox, renderEstimate, sceneRows, setLineStart, setLineText, toRequest, waveWindow, type LyricSettings } from './model';
import './lyric-video.css';

const STYLE_ICON: Record<LyricVideoStyle, ReactNode> = { karaoke: <Captions size={18} />, visualiser: <AudioLines size={18} />, music_video: <Clapperboard size={18} /> };
const STYLE_TONE: Record<LyricVideoStyle, string> = { karaoke: 'var(--mp-rose)', visualiser: 'var(--mp-aurora-1)', music_video: 'var(--mp-violet)' };
const WAVE_BARS = 72;
/** The colour of a word not sung yet, as in the rendered video. */
const UNSUNG = '#fff'; // colour-ok: the rendered video's own fixed colour

/** The frame at its real size, scaled to fit: what is drawn here is what the renderer draws. */
function Preview({ options, settings, lines, time, cover, peaks }: { options: LyricVideoOptions; settings: LyricSettings; lines: LyricLine[]; time: number; cover: string | null; peaks: number[] }) {
  const holder = useRef<HTMLDivElement | null>(null);
  const [room, setRoom] = useState({ width: 320, height: 520 });
  useLayoutEffect(() => {
    const el = holder.current;
    if (!el) return undefined;
    const measure = (): void => setRoom({ width: el.clientWidth, height: el.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const film = settings.style === 'music_video';
  const hasCover = cover !== null && !film;
  const box = useMemo(() => previewBox(settings, lines, cover !== null), [settings, lines, cover]);
  const frame = frameAt(lines, time, settings.style, options.sections);
  const scale = Math.min(room.width / box.width, room.height / box.height) || 0.2;
  const accent = LYRIC_VIDEO_ACCENTS[settings.accent];
  const { layout, size } = box;
  const small = Math.round(size * 0.56);
  const offset = Math.round(size * 1.28 + small * 0.9);
  const block = (y: number, fontSize: number): CSSProperties => ({ left: layout.lyrics.x - layout.lyrics.width / 2, width: layout.lyrics.width, top: y, fontSize, fontFamily: box.fontCss });
  const grow = 1 + 0.1 * Math.min(1, options.duration > 0 ? time / options.duration : 0);
  const sectionIndex = frame.section ? options.sections.findIndex((s) => s.key === frame.section?.key) : -1;
  const showWords = settings.style !== 'visualiser' || settings.showLyrics;
  return (
    <div className="lv-stage" ref={holder}>
      <div className="lv-frame-wrap" style={{ width: box.width * scale, height: box.height * scale }}>
        <div className={`lv-frame lv-frame--${settings.style}`} style={{ width: box.width, height: box.height, transform: `scale(${scale})` }} data-testid="lyric-preview" data-shape={settings.shape} data-style={settings.style}>
          {hasCover ? <img className="lv-bg" src={cover} alt="" style={{ transform: `scale(${1.25 * grow})` }} /> : <div className={`lv-bg lv-bg--night${film ? ` lv-bg--scene-${(Math.max(0, sectionIndex) % 4) + 1}` : ''}`} style={{ transform: `scale(${grow})` }} />}
          <div className="lv-shade" />
          {film && frame.section && <span className="lv-scene" style={{ fontSize: Math.round(size * 0.42) }}><Film size={Math.round(size * 0.42)} aria-hidden /> Scene for “{frame.section.label}”, painted and animated when you render</span>}
          {hasCover && layout.card && <img className="lv-card" src={cover} alt="" style={{ left: layout.card.x - layout.card.size / 2, top: layout.card.y - layout.card.size / 2, width: layout.card.size, height: layout.card.size, borderRadius: layout.card.size * 0.06 }} />}
          {settings.style === 'visualiser' && layout.wave && (
            <div className="lv-wave" style={{ left: layout.wave.x, top: layout.wave.y, width: layout.wave.width, height: layout.wave.height }} aria-hidden>
              {waveWindow(peaks, options.duration, time, WAVE_BARS).map((value, i) => <span key={i} style={{ height: `${Math.max(2, value * 100)}%`, background: accent }} />)}
            </div>
          )}
          {settings.showTitle && settings.title && (
            <div className="lv-title" style={{ left: layout.title.x, top: layout.title.y, fontSize: layout.title.size, opacity: settings.style === 'visualiser' ? 1 : 0.78 }}>{settings.title}</div>
          )}
          {settings.showTitle && settings.title && frame.intro && settings.style !== 'visualiser' && <div className="lv-line lv-line--intro" style={{ ...block(layout.lyrics.y, Math.round(size * 1.15)), fontFamily: LYRIC_VIDEO_FONTS.fraunces.css }}>{settings.title}</div>}
          {showWords && frame.above && <div className="lv-line lv-line--dim" style={block(layout.lyrics.y - offset, small)}>{frame.above}</div>}
          {showWords && frame.current && (
            <div className="lv-line lv-line--sung" style={block(layout.lyrics.y, size)} data-testid="lyric-current">
              {frame.current.map((word, i) => (
                <span key={i} style={word.sung >= 1 ? { color: accent } : word.sung <= 0 ? undefined : { backgroundImage: `linear-gradient(90deg, ${accent} ${word.sung * 100}%, ${UNSUNG} ${word.sung * 100}%)`, WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent' }}>{word.text}{i < (frame.current?.length ?? 0) - 1 ? ' ' : ''}</span>
              ))}
            </div>
          )}
          {showWords && frame.below && <div className="lv-line lv-line--dim" style={block(layout.lyrics.y + offset, small)}>{frame.below}</div>}
        </div>
      </div>
    </div>
  );
}

function Body({ target, options, onClose, onMade }: { target: WorkflowTarget; options: LyricVideoOptions; onClose: () => void; onMade?: ((job: JobView) => void) | undefined }) {
  const toast = useToast();
  const [settings, setSettings] = useState<LyricSettings>(() => defaultSettings(options));
  const [edited, setEdited] = useState<LyricLine[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [prompts, setPrompts] = useState<Record<string, string>>({});
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audio = useBlobUrl(api.jobs.urls.audio(options.job_id, 'mp3'));
  const cover = useBlobUrl(options.cover_url ? `${options.cover_url}${options.cover_url.includes('?') ? '&' : '?'}size=1024` : null);
  const peaksQ = useQuery(['lyric-video-peaks', options.job_id], (signal) => api.jobs.peaks(options.job_id, 1200, { signal }), { enabled: settings.style === 'visualiser' });
  const lines = edited ?? options.lines;
  const set = <K extends keyof LyricSettings>(key: K, value: LyricSettings[K]): void => setSettings((s) => ({ ...s, [key]: value }));

  // The preview follows the song: a frame clock while it plays, the audio element's own events when it is moved.
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return undefined;
    let raf = 0;
    const tick = (): void => {
      setTime(el.currentTime);
      if (!el.paused) raf = requestAnimationFrame(tick);
    };
    const start = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(tick);
    };
    const moved = (): void => setTime(el.currentTime);
    el.addEventListener('play', start);
    el.addEventListener('seeked', moved);
    el.addEventListener('timeupdate', moved);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener('play', start);
      el.removeEventListener('seeked', moved);
      el.removeEventListener('timeupdate', moved);
    };
  }, [audio.src]);

  const style = options.styles.find((s) => s.id === settings.style);
  const scenes = useMemo(() => sceneRows(options.sections, prompts), [options.sections, prompts]);
  const listen = async (): Promise<void> => {
    setListening(true);
    setError(null);
    try {
      await lyricVideoApi.listen(options.job_id);
      invalidateQueries('lyric-video');
    } catch (e) {
      setError(errorText(e));
    } finally {
      setListening(false);
    }
  };
  const render = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const made = await lyricVideoApi.render(target.id, toRequest(settings, { editedLines: edited, prompts, sections: options.sections, songTitle: options.title }));
      toast.toast({ tone: 'ok', title: settings.style === 'music_video' ? 'Music video started' : 'Rendering the video', description: `“${made.name ?? 'The video'}” appears in the Library next to the song when it is ready.` });
      invalidateQueries('lyric-video');
      onMade?.(made);
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const blocked = !style?.available && !(settings.style === 'karaoke' && options.can_transcribe);
  return (
    <div className="lv" data-testid="lyric-dialog">
      <div className="lv__left">
        <div className="lv-styles" role="radiogroup" aria-label="Style">
          {options.styles.map((s) => (
            <button key={s.id} type="button" role="radio" aria-checked={settings.style === s.id} className={`lv-style${settings.style === s.id ? ' is-on' : ''}${s.available || (s.id === 'karaoke' && options.can_transcribe) ? '' : ' is-locked'}`} style={{ ['--lv-tone' as string]: STYLE_TONE[s.id] }} onClick={() => set('style', s.id)} data-testid={`lyric-style-${s.id}`}>
              <span className="lv-style__icon" aria-hidden>{STYLE_ICON[s.id]}</span>
              <b>{s.label}</b>
              <small>{s.available || (s.id === 'karaoke' && options.can_transcribe) ? s.hint : s.reason}</small>
            </button>
          ))}
        </div>

        <div className="lv-row">
          <span className="lv-row__label">Shape</span>
          <Segmented<LyricVideoShape> size="sm" value={settings.shape} onChange={(shape) => set('shape', shape)} options={options.shapes.map((shape) => ({ value: shape.id, label: shape.label }))} aria-label="Shape" />
          <span className="lv-row__label">Font</span>
          <div className="lv-row__font"><Select<LyricVideoFont> size="sm" value={settings.font} onChange={(font) => set('font', font)} options={options.fonts.map((font) => ({ value: font.id, label: font.label }))} aria-label="Font" /></div>
        </div>
        <div className="lv-row">
          <span className="lv-row__label">Colour</span>
          <div className="lv-swatches" role="radiogroup" aria-label="Highlight colour">
            {(Object.keys(options.accents) as LyricVideoAccent[]).map((accent) => (
              <button key={accent} type="button" role="radio" aria-checked={settings.accent === accent} aria-label={accent} title={accent} className={`lv-swatch${settings.accent === accent ? ' is-on' : ''}`} style={{ background: options.accents[accent] }} onClick={() => set('accent', accent)} />
            ))}
          </div>
          <Switch checked={settings.showTitle} onChange={(on) => set('showTitle', on)} label="Title" />
          {settings.style === 'visualiser' && lines.length > 0 && <Switch checked={settings.showLyrics} onChange={(on) => set('showLyrics', on)} label="Sung line" />}
        </div>
        {settings.showTitle && <Input value={settings.title} maxLength={LYRIC_VIDEO_LIMITS.title} aria-label="Title on the video" onChange={(e) => set('title', e.target.value)} />}

        {!options.instrumental && (
          <section className="lv-lines">
            <header>
              <span><Info size={13} aria-hidden /> {edited ? LYRIC_TIMING_WORDS.edited : LYRIC_TIMING_WORDS[options.timing]} {lines.length > 0 && `${lines.length} lines.`}</span>
              {options.can_transcribe && !lines.length && <Button size="sm" variant="outline" icon={<Ear size={13} />} loading={listening} onClick={() => void listen()} data-testid="lyric-listen">Listen for the words</Button>}
              {lines.length > 0 && <Button size="sm" variant="ghost" icon={<PencilLine size={13} />} onClick={() => setEditing((on) => !on)} data-testid="lyric-edit">{editing ? 'Done' : 'Edit lines'}</Button>}
            </header>
            {listening && <p className="lv__hint">Listening to the vocals and lining the words up. This takes a moment.</p>}
            {editing && (
              <ol className="lv-edit" data-testid="lyric-lines">
                {lines.map((line, index) => (
                  <li key={index} className={time >= line.start && time <= line.end ? 'is-now' : undefined}>
                    <input type="number" step={0.1} min={0} max={options.duration} value={line.start} aria-label={`Start of line ${index + 1}, seconds`} onChange={(e) => setEdited(setLineStart(lines, index, Number(e.target.value), options.duration))} />
                    <Input value={line.text} maxLength={LYRIC_VIDEO_LIMITS.line_chars} aria-label={`Words of line ${index + 1}`} onChange={(e) => setEdited(setLineText(lines, index, e.target.value))} />
                  </li>
                ))}
              </ol>
            )}
            {edited && <Button size="sm" variant="ghost" onClick={() => setEdited(null)}>Back to the song's own lines</Button>}
          </section>
        )}

        {settings.style === 'music_video' && style?.available && (
          <section className="lv-scenes" data-testid="lyric-scenes">
            <h4>Scenes <small>{scenes.length} of at most {options.max_scenes}. Leave one empty and the language model writes it.</small></h4>
            <ol>
              {scenes.map((scene) => (
                <li key={scene.key}>
                  <div className="lv-scenes__head"><b>{scene.label}</b><small className="mp-num">{formatSeconds(scene.seconds)}</small><small className="mp-truncate">{scene.text.split('\n')[0]}</small></div>
                  <Textarea rows={2} value={scene.prompt} maxLength={LYRIC_VIDEO_LIMITS.scene_prompt} placeholder="What the scene shows: the place, the light, the mood" aria-label={`Scene for ${scene.label}`} onChange={(e) => setPrompts((all) => ({ ...all, [scene.key]: e.target.value }))} />
                </li>
              ))}
            </ol>
          </section>
        )}
        {options.license_note && <Callout tone="warn" title="Personal use only">{options.license_note}</Callout>}
        {error && <Callout tone="danger" title="That did not work">{error}</Callout>}
      </div>

      <div className="lv__right">
        <Preview options={options} settings={settings} lines={lines} time={time} cover={cover.src ?? null} peaks={peaksQ.data?.peaks ?? []} />
        {audio.src ? (
          // eslint-disable-next-line jsx-a11y/media-has-caption
          <audio ref={audioRef} src={audio.src} controls className="lv-audio" data-testid="lyric-audio" />
        ) : audio.error ? <p className="lv__hint">Could not load the song: {errorText(audio.error)}</p> : <Skeleton height={40} radius={20} />}
        <p className="lv__hint">Press play: the preview is what will be rendered.</p>
      </div>

      <footer className="lv__foot">
        <span className="lv__sum">{blocked ? style?.reason : `${LYRIC_VIDEO_STYLE_INFO[settings.style].label}, ${options.shapes.find((s) => s.id === settings.shape)?.width} × ${options.shapes.find((s) => s.id === settings.shape)?.height}: ${renderEstimate(options.duration, settings.style, scenes.length)}.`}</span>
        <DialogClose />
        <Button variant="primary" icon={<Film size={15} />} loading={busy} disabled={blocked || listening} onClick={() => void render()} data-testid="lyric-render">Render</Button>
      </footer>
    </div>
  );
}

export interface LyricVideoDialogProps {
  target: WorkflowTarget | null;
  onClose: () => void;
  /** The new video's job, as soon as it is queued. */
  onMade?: (job: JobView) => void;
}

export function LyricVideoDialog({ target, onClose, onMade }: LyricVideoDialogProps) {
  const q = useQuery(['lyric-video', target?.id ?? ''], (signal) => lyricVideoApi.options(target?.id ?? '', { signal }), { enabled: !!target });
  const options = target && q.data?.job_id === target.id ? q.data : null;
  return (
    <Dialog
      open={!!target} onClose={onClose} width={1040} className="lv-dialog"
      title={<span className="lv-titlebar"><span className="lv-titlebar__icon"><Captions size={17} aria-hidden /></span>Make video{target && <small> · {target.name}{options?.duration ? ` (${formatSeconds(options.duration)})` : ''}</small>}{options && options.videos.length > 0 && <Badge size="sm" tone="neutral" outline>{options.videos.length} made already</Badge>}</span>}
    >
      {!target ? null : q.error ? (
        <Callout tone="danger" title="Could not open this song">{errorText(q.error)}</Callout>
      ) : !options ? (
        <div className="lv lv--loading"><Skeleton height={300} radius={16} /><Skeleton height={300} radius={16} /></div>
      ) : !options.available ? (
        <Callout tone="warn" title="A video cannot be made from this song">{options.reason}</Callout>
      ) : (
        <Body key={options.job_id} target={target} options={options} onClose={onClose} onMade={onMade} />
      )}
    </Dialog>
  );
}

export default LyricVideoDialog;
