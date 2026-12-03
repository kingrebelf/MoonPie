/**
 * The Studio's Music tab (`POST /v1/music`, the web Studio's music form in apps/web/src/pages/studio/music.tsx): a
 * song or an instrumental from a style line and lyrics, with ACE-Step 1.5 XL (commercial use allowed, up to 10 min)
 * or LeVo 2 (best vocals, personal use only, up to 4.5 min). Lyrics can be written by the server's language model
 * (`studio.musicLyrics`); a finished song or an audio file can be the style reference. The non-commercial engine has
 * to be acknowledged once before it is used. Results land in the queue and gallery like every other kind.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { AudioLines, Music2, PenLine, ShieldAlert, ShieldCheck, Split, Upload, X } from 'lucide-react';
import { useApp } from '../../lib/store';
import { Button, Callout, Checkbox, Field, Input, Segmented, Select, Slider, Switch, Textarea } from '@moonpie/ui';
import type { MusicDelivery, MusicEngineId, MusicEngineInfo, MusicHarmony, MusicVoiceRange, MusicVoiceTone } from '@moonpie/shared';
import { MUSIC_DELIVERIES, MUSIC_HARMONIES, MUSIC_VOICE_RANGES, MUSIC_VOICE_TONES } from '@moonpie/shared';
import type { JobView, MusicEngineList } from '../../../shared/media';
import { songLength, songProblem } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { GenerateBar, NameField, useHandoff, useSubmit, type FormCtx } from './forms';
import { Disclosure, SeedField, VariationsField, titleOf } from './parts';
import { METERS, MUSIC_FALLBACK, insertSection, musicBody, toggleTag, type Meter } from './music-model';
import { SongEditPanel } from './music-edit';
import { GeneratorAvatar } from '../models/parts';

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const SECTIONS = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Bridge', 'Instrumental', 'Outro'] as const;
const STYLE_TAGS: { group: string; tags: string[] }[] = [
  { group: 'Genre', tags: ['pop', 'rock', 'hip hop', 'R&B', 'EDM', 'lo-fi', 'jazz', 'country', 'folk', 'metal', 'synthwave', 'cinematic', 'orchestral'] },
  { group: 'Mood', tags: ['upbeat', 'melancholic', 'dreamy', 'dark', 'epic', 'romantic', 'chill', 'energetic'] },
  { group: 'Sound', tags: ['acoustic guitar', 'piano', 'synth', '808 bass', 'strings', 'electric guitar', 'live drums', 'choir'] },
];
const IDEAS = ['upbeat indie pop, bright guitars, handclaps, female vocal', 'dark synthwave, driving bass, 80s drums, male vocal', 'warm acoustic folk, fingerpicked guitar, soft harmonies'];
const KEYS = ['', ...['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'].flatMap((n) => [`${n} major`, `${n} minor`])];
const REFERENCE_MAX = 24 * 1024 * 1024;
const ACK_KEY = 'moonpie.music.levo-ack';
const readAck = (): boolean => {
  try {
    return localStorage.getItem(ACK_KEY) === '1';
  } catch {
    return false;
  }
};
const writeAck = (on: boolean): void => {
  try {
    if (on) localStorage.setItem(ACK_KEY, '1');
    else localStorage.removeItem(ACK_KEY);
  } catch {
    /* kept for this window only */
  }
};
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('The file could not be read.'));
    r.readAsDataURL(file);
  });
}

/** Largest recording the server splits (`POST /v1/music/stems`). */
const SPLIT_MAX = 96 * 1024 * 1024;

/**
 * "Split a recording…": pick an audio file and the server separates it into vocals and backing track (a new song in
 * the gallery with both stems). Songs already in the gallery have "Split vocals / backing" in their menu.
 */
function SplitRecording() {
  const toast = useApp((s) => s.toast);
  const ref = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const split = async (file: File) => {
    if (file.size > SPLIT_MAX) return toast('danger', 'That file is too big', 'Recordings can be up to 96 MB: an MP3 or FLAC copy is usually much smaller.');
    setBusy(true);
    try {
      await call('studio.musicStems', { audio: await readDataUrl(file), filename: file.name });
      toast('ok', 'Splitting into vocals and backing track', `${file.name} appears as a new song with both stems.`);
    } catch (e) {
      toast('danger', 'Could not split it', errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="row" data-testid="studio-music-split">
      <Button type="button" size="sm" variant="outline" icon={<Split size={13} />} loading={busy} onClick={() => ref.current?.click()}>Split a recording…</Button>
      <input ref={ref} type="file" accept="audio/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void split(f); e.target.value = ''; }} />
      <small className="muted">Take the vocals out of any song, or pick “Split vocals / backing” on a song in the gallery.</small>
    </div>
  );
}

function EngineCard({ id, info, on, onPick }: { id: MusicEngineId; info: MusicEngineInfo | undefined; on: boolean; onPick: () => void }) {
  const f = MUSIC_FALLBACK[id];
  const commercial = info?.commercial_use ?? f.commercial;
  const state = info ? (info.state === 'ready' ? null : info.state === 'failed' ? 'Unavailable' : 'Loads on first use') : null;
  return (
    <button type="button" role="radio" aria-checked={on} className={`sd-model sd-model--logo${on ? ' is-on' : ''}`} onClick={onPick} data-testid={`studio-music-engine-${id}`}>
      <GeneratorAvatar kind="music" id={id} name={info?.label ?? f.label} size={28} kindBadge={false} className="sd-model__logo" />
      <b>{info?.label ?? f.label}</b>
      <small>{f.sub}</small>
      <small className={`sd-licence sd-licence--${commercial ? 'ok' : 'warn'}`}>
        {commercial ? <ShieldCheck size={12} aria-hidden /> : <ShieldAlert size={12} aria-hidden />} {commercial ? 'Commercial use allowed' : 'Personal use only'}
      </small>
      {state && <small>{state}</small>}
    </button>
  );
}

/** "Write for me": the server's language model drafts lyrics, a title and a style line. */
function LyricsWriter({ style, draft, onDone, onClose }: { style: string; draft: string; onDone: (r: { title: string; style: string; lyrics: string }) => void; onClose: () => void }) {
  const [idea, setIdea] = useState('');
  const [length, setLength] = useState<'short' | 'normal' | 'long'>('normal');
  const [language, setLanguage] = useState('English');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ideaId = useId();
  const run = async (keepDraft: boolean) => {
    setBusy(true);
    setError(null);
    try {
      onDone(await call('studio.musicLyrics', { idea: idea.trim(), style: style.trim(), language: language.trim() || 'English', length, ...(keepDraft && draft.trim() ? { draft } : {}) }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sd-vpanel" data-testid="studio-music-writer">
      <Field label="What is the song about?" htmlFor={ideaId} hint="A sentence is enough. The style is used too.">
        <Textarea id={ideaId} rows={2} value={idea} maxLength={1000} placeholder="A road trip at night with an old friend, windows down" onChange={(e) => setIdea(e.target.value)} />
      </Field>
      <div className="row">
        <Segmented
          size="sm"
          aria-label="Length"
          value={length}
          onChange={setLength}
          options={[
            { value: 'short', label: 'Short' },
            { value: 'normal', label: 'Full song' },
            { value: 'long', label: 'Long' },
          ]}
        />
        <Input aria-label="Language" value={language} maxLength={40} onChange={(e) => setLanguage(e.target.value)} />
      </div>
      {error && (
        <Callout tone="danger" title="No lyrics this time">
          {error}
        </Callout>
      )}
      <div className="row">
        <Button type="button" size="sm" variant="gold" loading={busy} icon={<PenLine size={14} />} onClick={() => void run(false)} data-testid="studio-music-write">
          Write lyrics
        </Button>
        {draft.trim() && (
          <Button type="button" size="sm" disabled={busy} onClick={() => void run(true)}>
            Finish mine
          </Button>
        )}
        <span className="grow" />
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );
}

export function MusicForm({ ctx }: { ctx: FormCtx }) {
  const [list, setList] = useState<MusicEngineList | null>(null);
  const [cloneVoices, setCloneVoices] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => call('studio.musicEngines').then((r) => live && setList(r), () => undefined);
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);
  // The library's cloned voices, for "Sing it in a library voice" (only when the server can do it).
  const canSwap = !!list?.voice_swap;
  useEffect(() => {
    if (!canSwap) return;
    let live = true;
    call('studio.voices').then(
      (r) => live && setCloneVoices(r.library.filter((v) => v.type === 'clone').map((v) => ({ id: v.id, name: v.owner === 'shared' ? `${v.name} (shared)` : v.name }))),
      () => live && setCloneVoices(null),
    );
    return () => {
      live = false;
    };
  }, [canSwap]);
  const engines = list?.engines ?? [];
  const [engine, setEngine] = useState<MusicEngineId | null>(null);
  const offered = (['ace', 'levo'] as const).filter((id) => !list || engines.length === 0 || engines.some((e) => e.id === id));
  const chosen: MusicEngineId = engine ?? list?.default ?? offered[0] ?? 'ace';
  const info = engines.find((e) => e.id === chosen);
  const commercial = info?.commercial_use ?? MUSIC_FALLBACK[chosen].commercial;
  const max = info?.max_seconds ?? MUSIC_FALLBACK[chosen].max;
  const [instrumental, setInstrumental] = useState(false);
  const [lyrics, setLyrics] = useState('');
  const [style, setStyle] = useState('');
  const [name, setName] = useState('');
  const [editSource, setEditSource] = useState<JobView | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [vocal, setVocal] = useState<'auto' | 'female' | 'male'>('auto');
  const [range, setRange] = useState<MusicVoiceRange>('auto');
  const [tones, setTones] = useState<MusicVoiceTone[]>([]);
  const [delivery, setDelivery] = useState<MusicDelivery>('auto');
  const [harmony, setHarmony] = useState<MusicHarmony>('auto');
  const [swap, setSwap] = useState<{ voice: string; similarity: number; pitch: 'auto' | -12 | 0 | 12; quality: 'fast' | 'high' } | null>(null);
  const [autoLength, setAutoLength] = useState(true);
  const [seconds, setSeconds] = useState(120);
  const [variations, setVariations] = useState(2);
  const [quality, setQuality] = useState<'fast' | 'high'>('high');
  const [weirdness, setWeirdness] = useState(0.5);
  const [influence, setInfluence] = useState(0.5);
  const [exclude, setExclude] = useState('');
  const [bpm, setBpm] = useState('');
  const [key, setKey] = useState('');
  const [meter, setMeter] = useState<Meter>('');
  const [seed, setSeed] = useState('');
  const [stems, setStems] = useState(false);
  const [normalize, setNormalize] = useState(true);
  const [reference, setReference] = useState<{ job: JobView } | { file: File } | null>(null);
  const [writer, setWriter] = useState(false);
  const [refError, setRefError] = useState<string | null>(null);
  const [ack, setAck] = useState(readAck);
  const [tried, setTried] = useState(false);
  const { error, send } = useSubmit(ctx);
  const lyricsRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const ids = { lyrics: useId(), style: useId(), exclude: useId(), bpm: useId() };
  useEffect(() => {
    if (seconds > max) setSeconds(max);
  }, [max, seconds]);
  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'reference') {
      setReference({ job: h.job });
      return;
    }
    if (h.action === 'edit') {
      if (h.job.kind === 'music') {
        setEditSource(h.job);
        setEditError(null);
      }
      return;
    }
    if (h.action !== 'load' || h.job.kind !== 'music') return;
    const p = h.job.params ?? {};
    if (p.engine === 'ace' || p.engine === 'levo') setEngine(p.engine);
    setInstrumental(p.instrumental === true);
    setLyrics(str(p.lyrics));
    setStyle(str(p.prompt));
    setVocal(p.vocal === 'female' || p.vocal === 'male' ? p.vocal : 'auto');
    setRange((MUSIC_VOICE_RANGES as readonly unknown[]).includes(p.voice_range) ? (p.voice_range as MusicVoiceRange) : 'auto');
    setTones(Array.isArray(p.voice_tone) ? (p.voice_tone as unknown[]).filter((t): t is MusicVoiceTone => (MUSIC_VOICE_TONES as readonly unknown[]).includes(t)).slice(0, 3) : []);
    setDelivery((MUSIC_DELIVERIES as readonly unknown[]).includes(p.delivery) ? (p.delivery as MusicDelivery) : 'auto');
    setHarmony((MUSIC_HARMONIES as readonly unknown[]).includes(p.harmony) ? (p.harmony as MusicHarmony) : 'auto');
    const s = numOrNull(p.seconds);
    setAutoLength(s === null);
    if (s !== null) setSeconds(s);
    setQuality(p.quality === 'fast' ? 'fast' : 'high');
    setWeirdness(numOrNull(p.weirdness) ?? 0.5);
    setInfluence(numOrNull(p.style_strength) ?? 0.5);
    setExclude(str(p.negative_prompt));
    setBpm(numOrNull(p.bpm) !== null ? String(p.bpm) : '');
    setKey(str(p.key));
    setMeter((METERS as readonly string[]).includes(str(p.time_signature)) ? (str(p.time_signature) as Meter) : '');
    setSeed(numOrNull(p.seed) !== null ? String(p.seed) : '');
    setStems(p.stems === true);
    setNormalize(p.normalize !== false);
    setName(h.job.name ?? '');
  });
  const needsAck = !commercial && !ack;
  const problem = songProblem({ engine: chosen, prompt: style, lyrics, instrumental, seconds: autoLength ? null : seconds, maxSeconds: max, bpm });
  const bpmBad = bpm !== '' && (!/^\d+$/.test(bpm) || Number(bpm) < 40 || Number(bpm) > 220);
  const shown = tried ? problem : null;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problem || needsAck) return;
    setRefError(null);
    let referenceAudio: string | null = null;
    if (reference && 'file' in reference) {
      if (reference.file.size > REFERENCE_MAX) return setRefError('The reference audio is larger than 24 MB.');
      try {
        referenceAudio = await readDataUrl(reference.file);
      } catch (err) {
        return setRefError(errorMessage(err));
      }
    }
    const body = musicBody({ engine: chosen, style, lyrics, instrumental, vocal, range, tones, delivery, harmony, swap, seconds: autoLength ? null : seconds, variations, quality, weirdness, influence, exclude, bpm, key, meter, seed, stems, canSplit: canSwap, normalize, name, referenceJobId: reference && 'job' in reference ? reference.job.id : null, referenceAudio });
    if (await send('music', () => body)) setTried(false);
  };
  const onSection = (s: string) => {
    const el = lyricsRef.current;
    const { text, caret } = insertSection(lyrics, el ? el.selectionStart : null, s);
    setLyrics(text);
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
  };
  const summary = `${quality === 'high' ? 'High quality' : 'Fast'} · weirdness ${Math.round(weirdness * 100)}%${bpm ? ` · ${bpm} BPM` : ''}${seed ? ` · seed ${seed}` : ''}`;
  return (
    <>
    {editSource && (
      // Outside the song form: Enter in the editor's fields must not create a new song.
      <SongEditPanel key={editSource.id} song={editSource} busy={ctx.busy} onClose={() => setEditSource(null)}
        available={list ? (list.engines ?? []).some((e) => e.id === 'ace' && e.state !== 'failed') : null}
        onSend={async (body) => {
          const failure = await ctx.submit('music-edit', body);
          if (failure === null) setEditSource(null);
          else setEditError(failure);
          return failure === null;
        }} />
    )}
    {editSource && editError && <Callout tone="danger" title="The server did not take that">{editError}</Callout>}
    <form className="sd-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="studio-form-music">
      <Field label="Model">
        <div className="sd-models" role="radiogroup" aria-label="Song model">
          {offered.map((id) => (
            <EngineCard key={id} id={id} info={engines.find((e) => e.id === id)} on={id === chosen} onPick={() => setEngine(id)} />
          ))}
        </div>
      </Field>
      {canSwap && <SplitRecording />}
      {!commercial && (
        <div data-testid="studio-music-licence">
          <Callout tone="warn" title="Personal use only">
            {info?.license_note || 'Personal, research and education use only. Not for commercial or production use (Tencent licence).'} Songs made with it are marked “Personal use only” in the gallery.
            <div style={{ marginTop: 8 }}>
              <Checkbox
                checked={ack}
                onChange={(on) => {
                  setAck(on);
                  writeAck(on);
                }}
                label="I understand and will not use these songs commercially."
              />
            </div>
          </Callout>
        </div>
      )}
      <Segmented
        aria-label="Song or instrumental"
        value={instrumental ? 'inst' : 'song'}
        onChange={(v) => setInstrumental(v === 'inst')}
        options={[
          { value: 'song', label: 'Song' },
          { value: 'inst', label: 'Instrumental' },
        ]}
      />
      {!instrumental && (
        <Field
          label="Lyrics"
          htmlFor={ids.lyrics}
          hint={chosen === 'levo' ? (lyrics.length > 2000 ? 'LeVo 2 reads about 2000 characters of lyrics at most: shorten them, or switch to ACE-Step.' : 'LeVo 2 sings exactly these lines.') : 'Leave empty and ACE-Step writes its own, or press Write for me.'}
          action={
            <span className="row">
              <span className={`sd-count mp-num${lyrics.length > 8000 ? ' is-over' : ''}`}>{lyrics.length} / 8000</span>
              <Button type="button" size="sm" variant="ghost" icon={<PenLine size={13} />} onClick={() => setWriter((w) => !w)} data-testid="studio-music-writer-open">
                Write for me
              </Button>
            </span>
          }
        >
          {writer && (
            <LyricsWriter
              style={style}
              draft={lyrics}
              onClose={() => setWriter(false)}
              onDone={(r) => {
                setLyrics(r.lyrics);
                if (r.style && !style.trim()) setStyle(r.style);
                if (r.title && !name.trim()) setName(r.title);
                setWriter(false);
              }}
            />
          )}
          <Textarea ref={lyricsRef} id={ids.lyrics} data-testid="studio-music-lyrics" rows={9} value={lyrics} placeholder={'[Verse]\nStreetlights hum a quiet tune\n…\n\n[Chorus]\n…'} onChange={(e) => setLyrics(e.target.value)} className="sd-lyrics" />
          <div className="sd-tags" aria-label="Insert a section">
            {SECTIONS.map((s) => (
              <button key={s} type="button" className="sd-chip" onClick={() => onSection(s)}>
                [{s}]
              </button>
            ))}
          </div>
        </Field>
      )}
      <Field label="Style of music" htmlFor={ids.style} error={shown ?? undefined} action={<span className={`sd-count mp-num${style.length > 1000 ? ' is-over' : ''}`}>{style.length} / 1000</span>}>
        <Textarea id={ids.style} data-testid="studio-prompt" rows={3} value={style} invalid={!!shown} placeholder="indie pop, upbeat, jangly guitars, warm female vocal" onChange={(e) => setStyle(e.target.value)} />
        {style.trim() === '' && (
          <div className="sd-ideas">
            {IDEAS.map((t) => (
              <button key={t} type="button" className="sd-idea" onClick={() => setStyle(t)}>
                {t.length > 38 ? `${t.slice(0, 36)}…` : t}
              </button>
            ))}
          </div>
        )}
        {STYLE_TAGS.map((g) => (
          <div key={g.group} className="sd-tags" aria-label={g.group}>
            <span className="sd-tags__group">{g.group}</span>
            {g.tags.map((t) => {
              const on = style.split(',').some((p) => p.trim().toLowerCase() === t.toLowerCase());
              return (
                <button key={t} type="button" aria-pressed={on} className={`sd-chip${on ? ' is-on' : ''}`} onClick={() => setStyle((s) => toggleTag(s, t))}>
                  {t}
                </button>
              );
            })}
          </div>
        ))}
      </Field>
      {!instrumental && (
        <Field label="Singer" hint="Everything on Auto lets the model choose. These steer the voice; they do not copy a real singer.">
          <Segmented
            aria-label="Voice"
            value={vocal}
            onChange={setVocal}
            options={[
              { value: 'auto', label: 'Any' },
              { value: 'female', label: 'Female' },
              { value: 'male', label: 'Male' },
            ]}
          />
          <div className="sd-singer" data-testid="music-singer">
            <Select<MusicVoiceRange> aria-label="Range" value={range} onChange={setRange} options={MUSIC_VOICE_RANGES.map((r) => ({ value: r, label: r === 'auto' ? 'Range: Auto' : cap(r) }))} />
            <Select<MusicDelivery> aria-label="Delivery" value={delivery} onChange={setDelivery} options={MUSIC_DELIVERIES.map((d) => ({ value: d, label: d === 'auto' ? 'Delivery: Auto' : cap(d) }))} />
            <Select<MusicHarmony> aria-label="Backing vocals" value={harmony} onChange={setHarmony} options={MUSIC_HARMONIES.map((h) => ({ value: h, label: h === 'auto' ? 'Backing vocals: Auto' : cap(h) }))} />
          </div>
          {list?.voice_swap && cloneVoices && cloneVoices.length > 0 && (
            <div className="sd-swap" data-testid="music-voice-swap">
              <span className="sd-tags__group">Sing it in a library voice</span>
              <Select<string> aria-label="Library voice" value={swap?.voice ?? ''} onChange={(id) => setSwap(id ? { voice: id, similarity: swap?.similarity ?? 0.7, pitch: swap?.pitch ?? 'auto', quality: swap?.quality ?? 'high' } : null)} options={[{ value: '', label: "Off: keep the model's singer" }, ...cloneVoices.map((v) => ({ value: v.id, label: v.name }))]} />
              {swap && (
                <>
                  <Slider label="Resemblance" value={swap.similarity} onChange={(v) => setSwap({ ...swap, similarity: v })} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
                  <div className="sd-singer">
                    <Select<string> aria-label="Pitch" value={String(swap.pitch)} onChange={(v) => setSwap({ ...swap, pitch: v === 'auto' ? 'auto' : (Number(v) as -12 | 0 | 12) })} options={[{ value: 'auto', label: 'Pitch: Auto (stays in key)' }, { value: '0', label: "Keep the melody's pitch" }, { value: '-12', label: 'An octave lower' }, { value: '12', label: 'An octave higher' }]} />
                    <Select<'fast' | 'high'> aria-label="Voice quality" value={swap.quality} onChange={(v) => setSwap({ ...swap, quality: v })} options={[{ value: 'high', label: 'High quality' }, { value: 'fast', label: 'Fast' }]} />
                  </div>
                  <p className="sd-hint">When each take is done it is sung again in this voice, as a second song next to it. Only use voices you have the right to use.</p>
                </>
              )}
            </div>
          )}
          <div className="sd-tags" aria-label="Voice tone">
            <span className="sd-tags__group">Tone</span>
            {MUSIC_VOICE_TONES.map((t) => {
              const on = tones.includes(t);
              const full = !on && tones.length >= 3;
              return (
                <button key={t} type="button" aria-pressed={on} disabled={full} title={full ? 'Up to 3 tones' : undefined} className={`sd-chip${on ? ' is-on' : ''}`} onClick={() => setTones((ts) => (on ? ts.filter((x) => x !== t) : [...ts, t]))}>
                  {t}
                </button>
              );
            })}
          </div>
        </Field>
      )}
      <Field label="Length" hint={autoLength ? 'The model sets the length from the lyrics.' : `Up to ${songLength(max)} with ${info?.label ?? MUSIC_FALLBACK[chosen].label}.`}>
        <Switch checked={autoLength} onChange={setAutoLength} label="Automatic" />
        {!autoLength && <Slider label="Length" value={seconds} onChange={setSeconds} min={10} max={max} step={5} format={songLength} />}
      </Field>
      <VariationsField value={variations} onChange={setVariations} noun="take" />
      <Field label="Style reference" optional hint="A song or sound whose feel the new song should follow." error={refError ?? undefined}>
        {reference ? (
          <div className="sd-refchip" data-testid="studio-music-reference">
            <AudioLines size={14} aria-hidden />
            <span className="truncate">{'job' in reference ? titleOf(reference.job) : reference.file.name}</span>
            <button type="button" className="sd-refchip__x" aria-label="Remove the reference" onClick={() => (setReference(null), setRefError(null))}>
              <X size={13} />
            </button>
          </div>
        ) : (
          <div className="row">
            <Button type="button" size="sm" icon={<Upload size={13} />} onClick={() => fileRef.current?.click()}>
              Upload audio
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept="audio/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) setReference({ file: f });
                e.target.value = '';
              }}
            />
            <small className="muted">or “Use as style reference” on a song below.</small>
          </div>
        )}
      </Field>
      <NameField value={name} onChange={setName} />
      <Disclosure summary={summary}>
        <Field label="Quality" hint={quality === 'high' ? 'Finished takes. Slower.' : 'Quick drafts to try ideas.'}>
          <Segmented
            aria-label="Quality"
            value={quality}
            onChange={setQuality}
            options={[
              { value: 'high', label: 'High' },
              { value: 'fast', label: 'Fast' },
            ]}
          />
        </Field>
        <Slider label="Weirdness" value={weirdness} onChange={setWeirdness} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
        <Slider label="Style influence" value={influence} onChange={setInfluence} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
        <Field label="Exclude styles" optional htmlFor={ids.exclude} hint="What the song should not sound like.">
          <Input id={ids.exclude} value={exclude} maxLength={300} placeholder="autotune, screaming, heavy distortion" onChange={(e) => setExclude(e.target.value)} />
        </Field>
        <div className="sd-pair">
          <Field label="BPM" optional htmlFor={ids.bpm} error={bpmBad ? '40 to 220.' : undefined}>
            <Input id={ids.bpm} inputMode="numeric" placeholder="Auto" value={bpm} onChange={(e) => setBpm(e.target.value.replace(/[^\d]/g, '').slice(0, 3))} />
          </Field>
          <Field label="Time" optional>
            <Select<Meter> aria-label="Time signature" value={meter} onChange={setMeter} options={METERS.map((m) => ({ value: m, label: m || 'Auto' }))} />
          </Field>
        </div>
        <Field label="Key" optional>
          <Select<string> aria-label="Key" value={key} onChange={setKey} options={KEYS.map((k) => ({ value: k, label: k || 'Auto' }))} />
        </Field>
        <SeedField value={seed} onChange={setSeed} />
        {!instrumental && (chosen === 'levo' || canSwap) && <Switch checked={stems} onChange={setStems} label="Separate vocals and backing track" description={chosen === 'levo' ? 'Also keep the voice and the instrumental as their own files.' : 'When each take is done, the server splits it into vocals and backing track, as a second song next to it.'} />}
        <Switch checked={normalize} onChange={setNormalize} label="Normalise loudness" description="Bring the peak level up to full scale." />
      </Disclosure>
      {needsAck && tried && (
        <Callout tone="warn" title="Tick the licence box first">
          LeVo 2 may only be used for personal, research and education purposes.
        </Callout>
      )}
      <GenerateBar ctx={ctx} error={error} icon={<Music2 size={17} />} label={variations > 1 ? `Create ${variations} songs` : 'Create song'} />
    </form>
    </>
  );
}
