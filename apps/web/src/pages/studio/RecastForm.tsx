/**
 * The Recast mode of the Video studio (docs/RECAST.md): upload a video with a person in it and 1 to 4 pictures of a
 * new character; the clip comes back with that character making the same movements, and optionally speaking in a
 * voice of your library. `/studio/video?mode=recast` opens it (the Workflows card links there).
 */
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Clapperboard, Film, Mic2, MonitorPlay, PersonStanding, Sparkles, Trees, UserRound, Users, X } from 'lucide-react';
import { RECAST_CONSENT_TEXT, RECAST_LIMITS, planRecastPieces, recastEstimateS, RECAST_FPS } from '@moonpie/shared';
import type { RecastBackground, RecastInfo } from '@moonpie/shared';
import { Button, Callout, Field, Input, Segmented, Select, Slider, Textarea } from '@moonpie/ui';
// The consent box alone: the whole avatar studio stays in its own lazily loaded chunk.
import { ConsentCheck } from '@moonpie/ui/avatar-studio/consent';
import { api, useQuery } from '../../api';
import { recastProblem, recastVideoProblem } from '../../api/endpoints/recast';
import { Disclosure, ImageDrop, Lbl, SeedField, dataOf } from './formParts';
import type { ImgSource } from './formParts';
import { GenerateBar, NameField, useSubmit } from './forms';
import type { FormCtx } from './forms';
import './recast.css';

export type VideoMode = 'create' | 'recast';

/** The mode the page opens in: `?mode=recast` (read from the address itself; the focused studio page has no router). */
export function initialVideoMode(search: string = typeof location === 'undefined' ? '' : location.search): VideoMode {
  try {
    return new URLSearchParams(search).get('mode') === 'recast' ? 'recast' : 'create';
  } catch {
    return 'create';
  }
}

/** Create | Recast on top of the Video form. */
export function VideoModes({ ctx, create }: { ctx: FormCtx; create: ReactNode }) {
  const [mode, setMode] = useState<VideoMode>(initialVideoMode);
  return (
    <div className="st-video-modes">
      <Segmented
        aria-label="What to make"
        className="st-mode"
        value={mode}
        onChange={setMode}
        options={[{ value: 'create', label: 'Create a clip' }, { value: 'recast', label: 'Recast a video' }]}
      />
      {mode === 'recast' ? <RecastForm ctx={ctx} /> : create}
    </div>
  );
}

const minutes = (seconds: number): string => (seconds < 90 ? `about ${Math.max(1, Math.round(seconds / 10) * 10)} s` : seconds < 5400 ? `about ${Math.round(seconds / 60)} min` : `about ${(seconds / 3600).toFixed(1)} h`);

/** What a recast of `seconds` will take, in words (the form's estimate line). */
export function recastEstimateText(seconds: number, opts: { quality: 'fast' | 'quality'; resolution: '480p' | '720p'; voice: boolean; overlap?: number }): { text: string; detail: string } {
  const pieces = planRecastPieces(Math.max(1, Math.round(seconds * RECAST_FPS)), opts.overlap ?? 5).pieces.length;
  const pair = recastEstimateS(seconds, { ...opts, gpus: 2 });
  return { text: `${minutes(pair)} on two GPUs`, detail: `${pieces} ${pieces === 1 ? 'part' : 'parts'} of up to 5 s, made one after the other` };
}

async function blobOf(source: ImgSource): Promise<Blob> {
  const response = await fetch(await dataOf(source));
  return response.blob();
}

interface Picked {
  file: File;
  url: string;
  seconds: number | null;
}

function SourceVideo({ value, onChange, maxSeconds }: { value: Picked | null; onChange: (v: Picked | null) => void; maxSeconds: number }) {
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const pick = (file: File | undefined): void => {
    if (!file) return;
    const why = recastVideoProblem(file);
    setProblem(why);
    if (why) return;
    if (value) URL.revokeObjectURL(value.url);
    onChange({ file, url: URL.createObjectURL(file), seconds: null });
  };
  const clear = (): void => {
    if (value) URL.revokeObjectURL(value.url);
    onChange(null);
  };
  return (
    <div className={`st-drop rc-source${value ? ' has-items' : ''}${over ? ' is-over' : ''}`} data-testid="recast-source"
      onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files[0]); }}>
      <input ref={input} type="file" accept="video/*,.mkv,.mov" hidden onChange={(e) => { pick(e.target.files?.[0]); e.target.value = ''; }} />
      {value ? (
        <div className="rc-source__picked">
          <video src={value.url} muted playsInline controls preload="metadata"
            onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (Number.isFinite(d) && value.seconds === null) onChange({ ...value, seconds: d }); }} />
          <div className="rc-source__meta">
            <strong title={value.file.name}>{value.file.name}</strong>
            <span className="mp-dim">
              {value.seconds !== null ? `${value.seconds.toFixed(1)} s` : 'reading…'} · {(value.file.size / (1024 * 1024)).toFixed(1)} MB
            </span>
            {value.seconds !== null && value.seconds > maxSeconds + 0.05 && <span className="rc-source__cut">Only the first {maxSeconds} s are recast.</span>}
            <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={clear}>Remove</Button>
          </div>
        </div>
      ) : (
        <button type="button" className="st-drop__zone" onClick={() => input.current?.click()}>
          <Film size={22} aria-hidden />
          <span>Drop the video to recast, or browse</span>
          <span className="mp-dim">MP4, MOV, WebM or MKV, up to {RECAST_LIMITS.upload_mb} MB. One person works best.</span>
        </button>
      )}
      {problem && <p className="rc-source__problem" role="alert">{problem}</p>}
    </div>
  );
}

const FALLBACK: RecastInfo = { enabled: true, available: true, missing: [], engine: 'vace', max_seconds: 30, overlap_frames: 5, voice_swap: true, limits: RECAST_LIMITS, backgrounds: ['keep', 'new'], consent_required: true };

export function RecastForm({ ctx }: { ctx: FormCtx }) {
  const info = useQuery('recast-info', (signal) => api.recast.info({ signal }), { refreshMs: 60_000 });
  const voices = useQuery('recast-voices', (signal) => api.studio.voices.list({ signal }).catch(() => null), { refreshMs: 60_000 });
  const profiles = useQuery('recast-profiles', (signal) => api.avatarStudio.profiles.list({ signal }).catch(() => []), { refreshMs: 60_000 });
  const settings = info.data ?? FALLBACK;
  const [video, setVideo] = useState<Picked | null>(null);
  const [pictures, setPictures] = useState<ImgSource[]>([]);
  const [profile, setProfile] = useState('');
  const [prompt, setPrompt] = useState('');
  const [background, setBackground] = useState<RecastBackground>('keep');
  const [resolution, setResolution] = useState<'480p' | '720p'>('480p');
  const [quality, setQuality] = useState<'fast' | 'quality'>('fast');
  const [sound, setSound] = useState('keep'); // keep | none | a voice id
  const [similarity, setSimilarity] = useState(0.7);
  const [grow, setGrow] = useState(0.04);
  const [seed, setSeed] = useState('');
  const [negative, setNegative] = useState('');
  const [name, setName] = useState('');
  const [consent, setConsent] = useState(false);
  const [tried, setTried] = useState(false);
  const { error, adopt } = useSubmit(ctx);
  const promptId = useId();
  const negId = useId();
  useEffect(() => () => { if (video) URL.revokeObjectURL(video.url); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const clones = useMemo(() => (voices.data?.library ?? []).filter((v) => v.type === 'clone' && v.owner !== 'other'), [voices.data]);
  const looks = useMemo(() => (profiles.data ?? []).filter((p) => p.portrait_url || p.poster_url), [profiles.data]);
  const room = RECAST_LIMITS.references - (profile ? 1 : 0);
  const voice = sound !== 'keep' && sound !== 'none' ? sound : null;
  const problem = recastProblem({ video, references: pictures.length, avatar_profile: profile || null, consent });
  const seconds = Math.min(video?.seconds ?? 5, settings.max_seconds);
  const estimate = recastEstimateText(seconds, { quality, resolution, voice: !!voice, overlap: settings.overlap_frames });

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problem || !video) return;
    const ok = await adopt(async () => {
      const references = await Promise.all(pictures.slice(0, room).map(blobOf));
      const made = await api.recast.create({
        video: video.file, filename: video.file.name, references, avatar_profile: profile || null,
        prompt, negative_prompt: negative, background, resolution, quality, mask_grow: grow,
        ...(seed ? { seed: Number(seed) } : {}),
        ...(voice ? { voice, voice_similarity: similarity } : { audio: sound === 'none' ? 'none' : 'keep' }),
        consent, ...(name.trim() ? { name: name.trim() } : {}),
      });
      return made.jobs;
    });
    if (ok) setTried(false);
  };

  if (info.data && !info.data.available) {
    return (
      <Callout tone="warn" title="Recast is not available here">
        {info.data.enabled ? `These models are not installed on this server: ${info.data.missing.join(', ')}.` : 'It is turned off in the server settings (generators.recast.enabled).'}
      </Callout>
    );
  }

  return (
    <form className="st-form rc-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="recast-form">
      <p className="rc-lead">
        <PersonStanding size={15} aria-hidden /> The person in your video is replaced by a new character who makes the same movements. The scene, the camera and the timing stay.
      </p>
      <Field label={<Lbl icon={Film}>Video to recast</Lbl>} hint={`Up to ${settings.max_seconds} s. It is made again in parts of 5 s that continue from one another.`}>
        <SourceVideo value={video} onChange={setVideo} maxSeconds={settings.max_seconds} />
      </Field>
      <Field label={<Lbl icon={UserRound}>The new character</Lbl>} hint="1 to 4 pictures of the same character: face, full body, another angle. A plain background works best.">
        <ImageDrop value={pictures} onChange={setPictures} max={room} gallery={ctx.library} compact maxMb={12} prompt="Drop pictures of the new character" />
      </Field>
      {looks.length > 0 && (
        <Field label={<Lbl icon={Users}>Or an avatar profile</Lbl>} optional hint="Its portrait is used as the first picture.">
          <Select value={profile} onChange={setProfile} options={[{ value: '', label: 'None' }, ...looks.map((p) => ({ value: p.id, label: p.name }))]} />
        </Field>
      )}
      <Field label={<Lbl icon={Clapperboard}>Describe the character</Lbl>} optional htmlFor={promptId} hint="A few words help when the pictures leave something open: clothes, hair, age.">
        <Textarea id={promptId} rows={2} maxLength={RECAST_LIMITS.prompt} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="A woman with short red hair in a green raincoat" />
      </Field>
      <Field label={<Lbl icon={Trees}>Scene</Lbl>} hint={background === 'keep' ? 'Only the person is repainted; everything around stays as filmed.' : 'The whole picture is made new from the movement and your description.'}>
        <Segmented aria-label="Scene" value={background} onChange={setBackground} options={[{ value: 'keep', label: 'Keep the scene' }, { value: 'new', label: 'New scene' }]} />
      </Field>
      <Field label={<Lbl icon={Mic2}>Sound</Lbl>} hint={voice ? 'The dialogue is spoken in this voice at the same timing, so the lips still match. Music and background sound stay.' : sound === 'none' ? 'The result is silent.' : 'The original sound is kept as it is.'}>
        <Select
          value={sound}
          onChange={setSound}
          options={[
            { value: 'keep', label: 'Keep the original sound' },
            ...(settings.voice_swap ? clones.map((v) => ({ value: v.id, label: `Change the voice to ${v.name}` })) : []),
            { value: 'none', label: 'No sound' },
          ]}
        />
      </Field>
      {voice && <Slider label="How close to the new voice" value={similarity} onChange={setSimilarity} min={0} max={1} step={0.05} format={(v) => v.toFixed(2)} />}
      {settings.voice_swap && clones.length === 0 && <p className="rc-note mp-dim">To change the voice, clone one in the Voice tab first: recordings of a voice you may use.</p>}
      <div className="st-pair">
        <Field label={<Lbl icon={MonitorPlay}>Resolution</Lbl>}>
          <Segmented aria-label="Resolution" value={resolution} onChange={setResolution} options={[{ value: '480p', label: '480p' }, { value: '720p', label: '720p' }]} />
        </Field>
        <Field label={<Lbl icon={Sparkles}>Quality</Lbl>}>
          <Segmented aria-label="Quality" value={quality} onChange={setQuality} options={[{ value: 'fast', label: 'Fast' }, { value: 'quality', label: 'Quality' }]} />
        </Field>
      </div>
      <Disclosure summary={[`room around the person ${Math.round(grow * 100)}%`, `seed ${seed || 'random'}`].join(' · ')}>
        {background === 'keep' && (
          <Slider label="Room around the person" value={grow} onChange={setGrow} min={0} max={0.15} step={0.01} format={(v) => `${Math.round(v * 100)}% of the frame`} />
        )}
        <SeedField value={seed} onChange={setSeed} emptyHint="Empty picks a new seed; every part of one recast uses the same seed." />
        <Field label="Negative prompt" optional htmlFor={negId}>
          <Input id={negId} value={negative} maxLength={600} placeholder="blurry, extra fingers" onChange={(e) => setNegative(e.target.value)} />
        </Field>
        <NameField value={name} onChange={setName} />
      </Disclosure>
      <div className="rc-consent">
        <ConsentCheck checked={consent} onChange={setConsent} label={RECAST_CONSENT_TEXT} />
        <p className="mp-dim">The result is marked as AI-made inside the file. Do not use it to pass someone off as saying or doing what they did not.</p>
      </div>
      {tried && problem && <div data-testid="recast-problem" role="alert"><Callout tone="warn">{problem}</Callout></div>}
      <GenerateBar ctx={ctx} error={error} label="Recast video" icon={<PersonStanding size={17} />} estimate={{ text: estimate.text, detail: estimate.detail, tone: 'wait' }} />
    </form>
  );
}
