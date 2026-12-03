import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { motion } from 'motion/react';
import { AudioLines, Cpu, FileAudio, MicVocal, Music2, Palette, PenLine, ShieldAlert, ShieldCheck, Timer, Upload, X } from 'lucide-react';
import { Button, Callout, Checkbox, Field, Input, Segmented, Select, Slider, Switch, Textarea } from '@moonpie/ui';
import { api, useQuery } from '../../api';
import type { MusicEngineId, MusicEngineInfo, MusicRequest } from '../../api';
import { MUSIC_DELIVERIES, MUSIC_EDIT_MODES, MUSIC_HARMONIES, MUSIC_VOICE_RANGES, MUSIC_VOICE_TONES } from '@moonpie/shared';
import type { MusicDelivery, MusicEditMode, MusicHarmony, MusicVoiceRange, MusicVoiceTone, VoiceLibraryEntry } from '@moonpie/shared';
import { SongEditPanel } from './music-edit';
import { Disclosure, Lbl, SeedField, VariationsField } from './formParts';
import { GenerateBar, NameField, useHandoff, useSubmit } from './forms';
import type { FormCtx } from './forms';
import { errorText, fileToDataUrl, num, titleOf } from './util';
import { UploadSwapPanel } from './music-upload';
import type { Body, Job } from './util';
import { SplitUploadButton, StemsPanel } from './stems';
import { GeneratorAvatar } from '../models/parts';
import { COVER_DRAFT_QUALITIES, COVER_QUALITY_SETTINGS, COVER_UPGRADE_QUALITIES } from '@moonpie/shared';
import { FormCover, readCoverPrefs, writeCoverPrefs, type CoverPrefs } from './song-cover';

/*
 * The music studio form, laid out like the song makers people know: lyrics or instrumental, a style line built from
 * tags, two takes per request, and the knobs (weirdness, style influence, exclude styles) under "Advanced". Each engine
 * shows what its licence allows; the non-commercial one has to be acknowledged once before it is used.
 */

const SECTIONS = ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Bridge', 'Instrumental', 'Outro'] as const;

const STYLE_TAGS: { group: string; tags: string[] }[] = [
  { group: 'Genre', tags: ['pop', 'rock', 'hip hop', 'R&B', 'EDM', 'house', 'lo-fi', 'jazz', 'blues', 'country', 'folk', 'metal', 'punk', 'reggae', 'synthwave', 'cinematic', 'orchestral', 'k-pop', 'latin', 'gospel'] },
  { group: 'Mood', tags: ['upbeat', 'melancholic', 'dreamy', 'dark', 'epic', 'romantic', 'chill', 'energetic', 'nostalgic', 'aggressive'] },
  { group: 'Sound', tags: ['acoustic guitar', 'piano', 'synth', '808 bass', 'strings', 'electric guitar', 'brass', 'live drums', 'ambient pads', 'choir'] },
];

const IDEAS = ['upbeat indie pop, bright guitars, handclaps, female vocal', 'dark synthwave, driving bass, 80s drums, male vocal', 'warm acoustic folk, fingerpicked guitar, soft harmonies'];

const KEYS = ['', ...['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'].flatMap((n) => [`${n} major`, `${n} minor`])];
const METERS = ['', '4/4', '3/4', '6/8', '2/4'] as const;

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const RANGE_HINT: Record<MusicVoiceRange, string> = { auto: 'Auto', soprano: 'Soprano (high)', alto: 'Alto (low female)', tenor: 'Tenor (high male)', baritone: 'Baritone (mid male)', bass: 'Bass (low)' };
const HARMONY_LABEL: Record<MusicHarmony, string> = { auto: 'Auto', solo: 'Solo', harmonies: 'Harmonies', choir: 'Choir' };
const MAX_TONES = 3;
/** Singing a finished song again in a cloned voice of the caller's library (Seed-VC). */
export interface SwapSettings {
  voice: string;
  similarity: number;
  pitch: 'auto' | -12 | 0 | 12;
  quality: 'fast' | 'high';
  /** With a voice profile's range: how the song may move into it. */
  keyMatch?: 'auto' | 'octave' | 'song' | 'off';
}
const SWAP_DEFAULT: Omit<SwapSettings, 'voice'> = { similarity: 0.7, pitch: 'auto', quality: 'high', keyMatch: 'auto' };
const KEY_MATCHES: { value: NonNullable<SwapSettings['keyMatch']>; label: string }[] = [
  { value: 'auto', label: 'Into my range: auto' },
  { value: 'octave', label: 'Into my range: octaves only (band unchanged)' },
  { value: 'song', label: 'Into my range: move the whole song (new key)' },
  { value: 'off', label: 'Don’t move it' },
];

/** What a library voice brings to singing: its own singing, a range, a trained voice model. */
export function singerNote(v: VoiceLibraryEntry | undefined): string | null {
  const p = v?.profile;
  if (!v) return null;
  if (!p) return 'Sings from its one speech recording. Make it a voice profile and add singing for a closer match.';
  const parts = [p.sings ? 'Sings from its own singing' : 'Sings from speech only (no sung recordings yet)'];
  if (p.range) parts.push(`range ${p.range.lowest_note}–${p.range.highest_note}${p.range.estimated ? ' (guessed)' : ''}`);
  if (p.model === 'ready') parts.push('trained voice model');
  return `${parts.join(' · ')}.`;
}
const PITCHES: { value: string; label: string }[] = [
  { value: 'auto', label: 'Pitch: Auto (stays in key)' },
  { value: '0', label: 'Keep the melody\'s pitch' },
  { value: '-12', label: 'An octave lower' },
  { value: '12', label: 'An octave higher' },
];

/** The cloned voices of the caller's library, for singing (null while unknown or not allowed). */
function useLibraryVoices(enabled: boolean): VoiceLibraryEntry[] | null {
  const q = useQuery('studio-music-library-voices', (signal) => api.studio.voices.list({ signal }).then((l) => l.library.filter((v) => v.type === 'clone')), { enabled });
  return enabled && q.data ? q.data : null;
}

/** Voice, resemblance, pitch and quality of a voice swap. */
function SwapFields({ voices, value, onChange, allowOff }: { voices: VoiceLibraryEntry[]; value: SwapSettings | null; onChange: (v: SwapSettings | null) => void; allowOff: boolean }) {
  const current = value ?? { voice: '', ...SWAP_DEFAULT };
  const set = (patch: Partial<SwapSettings>) => onChange({ ...current, ...patch });
  const options = [...(allowOff ? [{ value: '', label: 'Off: keep the model\'s singer' }] : []), ...voices.map((v) => ({ value: v.id, label: `${v.name}${v.owner === 'shared' ? ' (shared)' : ''}` }))];
  return (
    <div className="st-swap" data-testid="music-voice-swap">
      <Select<string> aria-label="Library voice" value={current.voice} onChange={(id) => (id ? set({ voice: id }) : onChange(null))} options={options} />
      {current.voice && (
        <>
          {singerNote(voices.find((v) => v.id === current.voice)) && <p className="st-hint" data-testid="music-singer-note">{singerNote(voices.find((v) => v.id === current.voice))}</p>}
          {current.pitch === 'auto' && voices.find((v) => v.id === current.voice)?.profile?.range && (
            <Select<string> aria-label="Key" value={current.keyMatch ?? 'auto'} onChange={(k) => set({ keyMatch: k as SwapSettings['keyMatch'] })} options={KEY_MATCHES} data-testid="music-key-match" />
          )}
          <Slider label="Resemblance" value={current.similarity} onChange={(v) => set({ similarity: v })} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
          <div className="st-singer">
            <Select<string> aria-label="Pitch" value={String(current.pitch)} onChange={(v) => set({ pitch: v === 'auto' ? 'auto' : (Number(v) as -12 | 0 | 12) })} options={PITCHES} />
            <Select<'fast' | 'high'> aria-label="Voice quality" value={current.quality} onChange={(v) => set({ quality: v })} options={[{ value: 'high', label: 'High quality' }, { value: 'fast', label: 'Fast' }]} />
          </div>
        </>
      )}
    </div>
  );
}

/** "Sing in a library voice" from a song's menu: pick a voice and go. */
function SwapPanel({ song, voices, available, onClose, onSing }: { song: Job; voices: VoiceLibraryEntry[] | null; available: boolean; onClose: () => void; onSing: (v: SwapSettings) => Promise<void> }) {
  const [value, setValue] = useState<SwapSettings | null>(voices?.[0] ? { voice: voices[0].id, ...SWAP_DEFAULT } : null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!value && voices?.[0]) setValue({ voice: voices[0].id, ...SWAP_DEFAULT });
  }, [voices, value]);
  return (
    <Callout tone="info" className="st-swap-panel" title={`Sing “${titleOf(song)}” in another voice`} data-testid="music-swap-panel">
      {!available ? 'Singing in a library voice is not installed on this server.' : !voices ? 'Loading your voices…' : voices.length === 0 ? 'Your voice library has no cloned voices yet: add one in the Voice studio first.' : (
        <>
          <SwapFields voices={voices} value={value} onChange={setValue} allowOff={false} />
          <p className="st-hint">The vocals are taken out, sung again in this voice and mixed back. The new song keeps this song’s licence. Only use voices you have the right to use.</p>
        </>
      )}
      <div className="st-row-btns">
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        {available && voices && voices.length > 0 && <Button type="button" icon={<AudioLines size={14} />} disabled={!value?.voice || busy} onClick={() => { if (!value) return; setBusy(true); void onSing(value).finally(() => setBusy(false)); }} data-testid="music-swap-go">Sing it</Button>}
      </div>
    </Callout>
  );
}

const pickOf = <T extends string>(list: readonly T[], value: unknown): T => (list.includes(value as T) ? (value as T) : list[0] as T);

/** Shown until the server's engine list arrives (and on a server that predates it). */
const FALLBACK: Record<MusicEngineId, { label: string; sub: string; commercial: boolean; max: number }> = {
  ace: { label: 'ACE-Step 1.5 XL', sub: 'Up to 10 min · commercial use OK', commercial: true, max: 600 },
  levo: { label: 'LeVo 2', sub: 'Best vocals · personal use only', commercial: false, max: 270 },
};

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
    // Private windows: the box is ticked for this visit only.
  }
};

const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);

/** Append a tag to a comma-separated style line, unless it is there already. */
export function addTag(style: string, tag: string): string {
  const parts = style.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === tag.toLowerCase())) return parts.filter((p) => p.toLowerCase() !== tag.toLowerCase()).join(', ');
  return [...parts, tag].join(', ');
}

/** Insert `[Section]` on its own line at the caret (or at the end). */
function insertSection(text: string, at: number | null, name: string): { text: string; caret: number } {
  const pos = at ?? text.length;
  const before = text.slice(0, pos);
  const after = text.slice(pos);
  const lead = before === '' || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  const tag = `${lead}[${name}]\n`;
  return { text: `${before}${tag}${after}`, caret: before.length + tag.length };
}

function EngineCard({ id, info, on, onPick }: { id: MusicEngineId; info: MusicEngineInfo | undefined; on: boolean; onPick: () => void }) {
  const f = FALLBACK[id];
  const commercial = info?.commercial_use ?? f.commercial;
  const state = info ? (info.state === 'ready' ? 'Ready' : info.state === 'failed' ? 'Unavailable' : info.detail) : null;
  return (
    <button type="button" role="radio" aria-checked={on} className={`st-model st-model--music st-model--logo${on ? ' is-on' : ''}`} onClick={onPick} data-testid={`music-engine-${id}`}>
      <GeneratorAvatar kind="music" id={id} name={info?.label ?? f.label} size={28} kindBadge={false} className="st-model__logo" />
      <b>{info?.label ?? f.label}</b>
      <small>{f.sub}</small>
      <small className={`st-licence st-licence--${commercial ? 'ok' : 'warn'}`}>
        {commercial ? <ShieldCheck size={12} aria-hidden /> : <ShieldAlert size={12} aria-hidden />} {commercial ? 'Commercial use allowed' : 'Not for commercial use'}
      </small>
      {state && <small className="mp-dim">{state}</small>}
      {on && <motion.span layoutId="st-model-ring" className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
    </button>
  );
}

/** "Write lyrics for me": the server's language model drafts lyrics, a title and a style line. */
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
      const answer = await api.studio.musicLyrics({ idea: idea.trim(), style: style.trim(), language: language.trim() || 'English', length, ...(keepDraft && draft.trim() ? { draft } : {}) });
      onDone(answer);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="st-lyricpen" data-testid="music-lyrics-writer">
      <Field label="What is the song about?" htmlFor={ideaId} hint="A sentence is enough. The style above is used too.">
        <Textarea id={ideaId} rows={2} value={idea} maxLength={1000} placeholder="A road trip at night with an old friend, windows down" onChange={(e) => setIdea(e.target.value)} />
      </Field>
      <div className="st-lyricpen__row">
        <Segmented size="sm" aria-label="Length" value={length} onChange={setLength} options={[{ value: 'short', label: 'Short' }, { value: 'normal', label: 'Full song' }, { value: 'long', label: 'Long' }]} />
        <Input aria-label="Language" value={language} maxLength={40} onChange={(e) => setLanguage(e.target.value)} className="st-lyricpen__lang" />
      </div>
      {error && <Callout tone="danger" title="No lyrics this time">{error}</Callout>}
      <div className="st-lyricpen__row">
        <Button type="button" size="sm" variant="gold" loading={busy} icon={<PenLine size={14} />} onClick={() => void run(false)}>Write lyrics</Button>
        {draft.trim() && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void run(true)}>Finish mine</Button>}
        <span className="mp-grow" />
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>Close</Button>
      </div>
    </div>
  );
}

export function MusicForm({ ctx }: { ctx: FormCtx }) {
  const enginesQ = useQuery('studio-music-engines', (signal) => api.studio.musicEngines({ signal }), { refreshMs: 30_000 });
  const engines = enginesQ.data?.engines ?? [];
  const [engine, setEngine] = useState<MusicEngineId | null>(null);
  const chosen: MusicEngineId = engine ?? enginesQ.data?.default ?? 'ace';
  const info = engines.find((e) => e.id === chosen);
  const commercial = info?.commercial_use ?? FALLBACK[chosen].commercial;
  const max = info?.max_seconds ?? FALLBACK[chosen].max;

  const [instrumental, setInstrumental] = useState(false);
  const [lyrics, setLyrics] = useState('');
  const [style, setStyle] = useState('');
  const [name, setName] = useState('');
  const [vocal, setVocal] = useState<'auto' | 'female' | 'male'>('auto');
  const [range, setRange] = useState<MusicVoiceRange>('auto');
  const [tones, setTones] = useState<MusicVoiceTone[]>([]);
  const [delivery, setDelivery] = useState<MusicDelivery>('auto');
  const [harmony, setHarmony] = useState<MusicHarmony>('auto');
  const [swap, setSwap] = useState<SwapSettings | null>(null);
  const [swapSource, setSwapSource] = useState<Job | null>(null);
  const [splitSource, setSplitSource] = useState<{ job: Job } | { file: File } | null>(null);
  const [editSource, setEditSource] = useState<{ job: Job; mode: MusicEditMode } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadSwap, setUploadSwap] = useState<SwapSettings | null>(null);
  const [autoLength, setAutoLength] = useState(true);
  const [seconds, setSeconds] = useState(120);
  const [variations, setVariations] = useState(2);
  const [quality, setQuality] = useState<'fast' | 'high'>('high');
  const [weirdness, setWeirdness] = useState(0.5);
  const [influence, setInfluence] = useState(0.5);
  const [exclude, setExclude] = useState('');
  const [bpm, setBpm] = useState('');
  const [key, setKey] = useState('');
  const [meter, setMeter] = useState<(typeof METERS)[number]>('');
  const [seed, setSeed] = useState('');
  const [stems, setStems] = useState(false);
  const [normalize, setNormalize] = useState(true);
  const [reference, setReference] = useState<{ job: Job } | { file: File } | null>(null);
  const [writer, setWriter] = useState(false);
  const [coverPrefs, setCoverPrefsState] = useState<CoverPrefs>(readCoverPrefs);
  const setCoverPrefs = (next: CoverPrefs) => { setCoverPrefsState(next); writeCoverPrefs(next); };
  const draft = useFormDraftCover({ name, style, lyrics: instrumental ? '' : lyrics, prefs: coverPrefs });
  const [ack, setAck] = useState(readAck);
  const [tried, setTried] = useState(false);
  const { error, send, adopt } = useSubmit(ctx);
  const swapAvailable = !!enginesQ.data?.voice_swap;
  const libraryVoices = useLibraryVoices(swapAvailable);
  // The upload panel's voice: the first cloned voice until another is picked.
  const uploadVoice: SwapSettings | null = uploadSwap ?? (libraryVoices?.[0] ? { voice: libraryVoices[0].id, ...SWAP_DEFAULT } : null);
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
    if (h.action === 'voice') {
      setSwapSource(h.job);
      return;
    }
    if (h.action === 'stems') {
      setSplitSource({ job: h.job });
      return;
    }
    if (h.action === 'edit') {
      setEditSource({ job: h.job, mode: (MUSIC_EDIT_MODES as readonly string[]).includes(h.mode ?? '') ? (h.mode as MusicEditMode) : 'repaint' });
      return;
    }
    if (h.action !== 'load' || h.job.kind !== 'music') return;
    const p = h.job.params;
    if (p['engine'] === 'ace' || p['engine'] === 'levo') setEngine(p['engine']);
    setInstrumental(p['instrumental'] === true);
    setLyrics(str(p['lyrics']));
    setStyle(str(p['prompt']));
    setVocal(p['vocal'] === 'female' || p['vocal'] === 'male' ? p['vocal'] : 'auto');
    setRange(pickOf(MUSIC_VOICE_RANGES, p['voice_range']));
    setTones(Array.isArray(p['voice_tone']) ? (p['voice_tone'] as unknown[]).filter((t): t is MusicVoiceTone => (MUSIC_VOICE_TONES as readonly unknown[]).includes(t)).slice(0, MAX_TONES) : []);
    setDelivery(pickOf(MUSIC_DELIVERIES, p['delivery']));
    setHarmony(pickOf(MUSIC_HARMONIES, p['harmony']));
    const s = num(p['seconds']);
    setAutoLength(s === null);
    if (s !== null) setSeconds(s);
    setQuality(p['quality'] === 'fast' ? 'fast' : 'high');
    setWeirdness(num(p['weirdness']) ?? 0.5);
    setInfluence(num(p['style_strength']) ?? 0.5);
    setExclude(str(p['negative_prompt']));
    setBpm(num(p['bpm']) !== null ? String(num(p['bpm'])) : '');
    setKey(str(p['key']));
    setMeter(METERS.includes(p['time_signature'] as never) ? (p['time_signature'] as (typeof METERS)[number]) : '');
    setSeed(num(p['seed']) !== null ? String(num(p['seed'])) : '');
    setStems(p['stems'] === true);
    setNormalize(p['normalize'] !== false);
    setName(h.job.name ?? '');
  });

  const needsAck = !commercial && !ack;
  const empty = instrumental ? style.trim().length < 2 : chosen === 'levo' ? lyrics.trim().length < 2 : style.trim().length < 2 && lyrics.trim().length < 2;
  const bpmBad = bpm !== '' && (!/^\d+$/.test(bpm) || Number(bpm) < 40 || Number(bpm) > 220);
  const err = tried && empty ? (instrumental ? 'Describe the style of the instrumental.' : chosen === 'levo' ? 'LeVo 2 sings only what you write: add lyrics, or make an instrumental.' : 'Write some lyrics or describe the style.') : undefined;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (empty || bpmBad || needsAck || lyrics.length > 8000 || style.length > 1000) return;
    const make = async (): Promise<Body> => {
      const body: MusicRequest = {
        engine: chosen, prompt: style.trim(), instrumental, variations, quality, style_strength: influence, weirdness,
        ...(instrumental ? {} : { lyrics, vocal }),
        ...(!instrumental && swap?.voice ? { singer_voice: swap.voice, voice_similarity: swap.similarity, voice_pitch: swap.pitch, voice_quality: swap.quality, ...(swap.keyMatch ? { voice_key_match: swap.keyMatch } : {}) } : {}),
        ...(instrumental ? {} : { ...(range !== 'auto' ? { voice_range: range } : {}), ...(tones.length ? { voice_tone: tones } : {}), ...(delivery !== 'auto' ? { delivery } : {}), ...(harmony !== 'auto' ? { harmony } : {}) }),
        ...(autoLength ? {} : { seconds }),
        ...(exclude.trim() ? { negative_prompt: exclude.trim() } : {}),
        ...(bpm ? { bpm: Number(bpm) } : {}), ...(key ? { key } : {}), ...(meter ? { time_signature: meter } : {}),
        ...(seed ? { seed: Number(seed) } : {}), ...(stems && !instrumental && (chosen === 'levo' || swapAvailable) ? { stems: true } : {}), ...(normalize ? {} : { normalize: false }),
        ...(name.trim() ? { name: name.trim() } : {}),
        // Cover art: the form's draft when it was painted from what is in the form now, else a fresh draft (or none).
        ...(!coverPrefs.auto ? { cover: false } : draft.usable ? { cover_job_id: draft.usable } : { cover_quality: coverPrefs.draft }),
      };
      if (reference && 'job' in reference) body.reference_job_id = reference.job.id;
      else if (reference) {
        if (reference.file.size > 24 * 1024 * 1024) throw new Error('The reference audio is larger than 24 MB.');
        body.reference_audio = await fileToDataUrl(reference.file);
      }
      return body as unknown as Body;
    };
    if (await send('music', make)) setTried(false);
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

  const summary = `${quality === 'high' ? 'High quality' : 'Fast'} · weirdness ${Math.round(weirdness * 100)}% · style ${Math.round(influence * 100)}%${bpm ? ` · ${bpm} BPM` : ''}${seed ? ` · seed ${seed}` : ''}`;

  return (
    <>
    {editSource && (
      // Outside the song form: Enter in the editor's fields must not create a new song.
      <SongEditPanel key={editSource.job.id} song={editSource.job} initialMode={editSource.mode} onClose={() => setEditSource(null)}
        available={enginesQ.data ? engines.some((e) => e.id === 'ace' && e.state !== 'failed') : null}
        onEdit={async (body) => {
          const ok = await adopt(async () => (await api.studio.musicEdit(body)).jobs as unknown as Job[]);
          if (ok) setEditSource(null);
          return ok;
        }} />
    )}
    <form className="st-form st-music" onSubmit={(e) => void onSubmit(e)} noValidate>
      {swapSource && (
        <SwapPanel song={swapSource} voices={libraryVoices} available={swapAvailable} onClose={() => setSwapSource(null)} onSing={async (v) => {
          const ok = await adopt(async () => (await api.studio.musicVoice({ job_id: swapSource.id, voice: v.voice, similarity: v.similarity, pitch: v.pitch, quality: v.quality, ...(v.keyMatch ? { key_match: v.keyMatch } : {}) })).jobs as unknown as Job[]);
          if (ok) setSwapSource(null);
        }} />
      )}
      {splitSource && (
        <StemsPanel source={splitSource} available={!enginesQ.data || swapAvailable} onClose={() => setSplitSource(null)} onPickFile={(file) => setSplitSource({ file })} onSplit={async (body) => {
          // A refusal is shown next to the form by adopt(); the panel stays open to try again.
          return adopt(async () => (await api.studio.musicStems(body)).jobs as unknown as Job[]);
        }} />
      )}
      {!splitSource && swapAvailable && (
        <div className="st-split-row">
          <SplitUploadButton onFile={(file) => setSplitSource({ file })} />
          <small className="mp-dim">Take the vocals out of any song, or pick “Split vocals / backing” on a song below.</small>
        </div>
      )}
      {swapAvailable && !uploadOpen && (
        <div className="mu-open">
          <Button type="button" size="sm" variant="outline" icon={<FileAudio size={14} />} onClick={() => setUploadOpen(true)} data-testid="music-upload-open">Sing my upload in a library voice</Button>
        </div>
      )}
      {uploadOpen && (
        <UploadSwapPanel voices={libraryVoices} available={swapAvailable} voiceChosen={!!uploadVoice?.voice} onClose={() => setUploadOpen(false)}
          fields={libraryVoices && libraryVoices.length > 0 ? <SwapFields voices={libraryVoices} value={uploadVoice} onChange={setUploadSwap} allowOff={false} /> : null}
          onSing={async (u) => {
            const v = uploadVoice;
            if (!v?.voice) return;
            const ok = await adopt(async () => (await api.studio.musicVoiceUpload({ file: u.file, filename: u.file.name, voice: v.voice, similarity: v.similarity, pitch: v.pitch, quality: v.quality, ...(v.keyMatch ? { key_match: v.keyMatch } : {}), commercial_use: u.commercial, ...(u.name ? { name: u.name } : {}) })).jobs as unknown as Job[]);
            if (ok) setUploadOpen(false);
          }} />
      )}
      <Field label={<Lbl icon={Cpu}>Model</Lbl>}>
        <div className="st-models" role="radiogroup" aria-label="Song model">
          {(['ace', 'levo'] as const).filter((id) => !enginesQ.data || engines.some((e) => e.id === id)).map((id) => (
            <EngineCard key={id} id={id} info={engines.find((e) => e.id === id)} on={id === chosen} onPick={() => setEngine(id)} />
          ))}
        </div>
      </Field>
      {enginesQ.data && engines.length === 0 && <Callout tone="warn" title="No song model is installed">This server has neither ACE-Step nor LeVo set up yet.</Callout>}
      {!commercial && (
        <Callout tone="warn" title="Personal use only" data-testid="music-licence-note">
          {info?.license_note ?? 'Personal, research and education use only. Not for commercial or production use (Tencent licence).'} Songs made with it are marked “Personal use only” in the gallery.
          <div style={{ marginTop: 8 }}>
            <Checkbox checked={ack} onChange={(on) => { setAck(on); writeAck(on); }} label="I understand and will not use these songs commercially." />
          </div>
        </Callout>
      )}

      <Segmented aria-label="Song or instrumental" value={instrumental ? 'inst' : 'song'} onChange={(v) => setInstrumental(v === 'inst')} options={[{ value: 'song', label: 'Song' }, { value: 'inst', label: 'Instrumental' }]} />

      {!instrumental && (
        <Field label={<Lbl icon={PenLine}>Lyrics</Lbl>} htmlFor={ids.lyrics} error={lyrics.length > 8000 ? 'Keep the lyrics under 8000 characters.' : tried && empty && chosen === 'levo' ? err : undefined} hint={chosen === 'levo' ? (lyrics.length > 2000 ? 'LeVo 2 reads about 2000 characters of lyrics at most: shorten them, or switch to ACE-Step.' : 'LeVo 2 sings exactly these lines.') : 'Leave empty and ACE-Step writes its own lyrics, or press Write for me.'} action={
          <span className="st-lyrics-act">
            <span className={`st-count mp-num${lyrics.length > 8000 ? ' is-over' : ''}`}>{lyrics.length} / 8000</span>
            <Button type="button" size="sm" variant="ghost" icon={<PenLine size={13} />} onClick={() => setWriter((w) => !w)} data-testid="music-write-lyrics">Write for me</Button>
          </span>
        }>
          {writer && (
            <LyricsWriter style={style} draft={lyrics} onClose={() => setWriter(false)} onDone={(r) => {
              setLyrics(r.lyrics);
              if (r.style && !style.trim()) setStyle(r.style);
              if (r.title && !name.trim()) setName(r.title);
              setWriter(false);
              // The lyrics are written: paint a draft cover for them now, before the song is even asked for.
              draft.paint({ name: r.title && !name.trim() ? r.title : name, style: r.style && !style.trim() ? r.style : style, lyrics: r.lyrics });
            }} />
          )}
          <Textarea ref={lyricsRef} id={ids.lyrics} data-testid="music-lyrics" rows={10} value={lyrics} placeholder={'[Verse]\nStreetlights hum a quiet tune\n…\n\n[Chorus]\n…'} onChange={(e) => setLyrics(e.target.value)} className="st-prompt st-lyrics" />
          <div className="st-tags" aria-label="Insert a section">
            {SECTIONS.map((s) => <button key={s} type="button" className="st-tag" onClick={() => onSection(s)}>[{s}]</button>)}
          </div>
        </Field>
      )}

      <Field label={<Lbl icon={Palette}>Style of music</Lbl>} htmlFor={ids.style} error={err ?? (style.length > 1000 ? 'Keep it under 1000 characters.' : undefined)} action={<span className={`st-count mp-num${style.length > 1000 ? ' is-over' : ''}`}>{style.length} / 1000</span>}>
        <Textarea id={ids.style} data-testid="studio-prompt" rows={3} value={style} invalid={!!err} placeholder="indie pop, upbeat, jangly guitars, warm female vocal" onChange={(e) => setStyle(e.target.value)} className="st-prompt" />
        {style.trim() === '' && (
          <div className="st-ideas">
            <Music2 size={13} aria-hidden />
            {IDEAS.map((t) => <button key={t} type="button" className="st-idea" onClick={() => setStyle(t)}>{t.length > 34 ? `${t.slice(0, 32)}…` : t}</button>)}
          </div>
        )}
        {STYLE_TAGS.map((g) => (
          <div key={g.group} className="st-tags" aria-label={g.group}>
            <span className="st-tags__group">{g.group}</span>
            {g.tags.map((t) => {
              const on = style.split(',').some((p) => p.trim().toLowerCase() === t.toLowerCase());
              return <button key={t} type="button" aria-pressed={on} className={`st-tag${on ? ' is-on' : ''}`} onClick={() => setStyle((s) => addTag(s, t))}>{t}</button>;
            })}
          </div>
        ))}
      </Field>

      <NameField value={name} onChange={setName} />
      {coverPrefs.auto && <FormCover draft={draft.shown} onRetry={() => draft.paint({ name, style, lyrics })} />}

      {!instrumental && (
        <Field label={<Lbl icon={MicVocal}>Singer</Lbl>} hint="Everything on Auto lets the model choose. These steer the voice; they do not copy a real singer.">
          <Segmented aria-label="Voice" value={vocal} onChange={setVocal} options={[{ value: 'auto', label: 'Any' }, { value: 'female', label: 'Female' }, { value: 'male', label: 'Male' }]} />
          <div className="st-row st-singer" data-testid="music-singer">
            <Select<MusicVoiceRange> aria-label="Range" value={range} onChange={setRange} options={MUSIC_VOICE_RANGES.map((r) => ({ value: r, label: r === 'auto' ? 'Range: Auto' : RANGE_HINT[r] }))} />
            <Select<MusicDelivery> aria-label="Delivery" value={delivery} onChange={setDelivery} options={MUSIC_DELIVERIES.map((d) => ({ value: d, label: d === 'auto' ? 'Delivery: Auto' : cap(d) }))} />
            <Select<MusicHarmony> aria-label="Backing vocals" value={harmony} onChange={setHarmony} options={MUSIC_HARMONIES.map((h) => ({ value: h, label: h === 'auto' ? 'Backing vocals: Auto' : HARMONY_LABEL[h] }))} />
          </div>
          {swapAvailable && libraryVoices && libraryVoices.length > 0 && (
            <div className="st-swap-wrap">
              <span className="st-tags__group">Sing it in a library voice</span>
              <SwapFields voices={libraryVoices} value={swap} onChange={setSwap} allowOff />
              {swap?.voice && <p className="st-hint">When each take is done it is sung again in this voice, as a second song next to it. Only use voices you have the right to use.</p>}
            </div>
          )}
          <div className="st-tags" aria-label="Voice tone">
            <span className="st-tags__group">Tone</span>
            {MUSIC_VOICE_TONES.map((t) => {
              const on = tones.includes(t);
              const full = !on && tones.length >= MAX_TONES;
              return <button key={t} type="button" aria-pressed={on} disabled={full} title={full ? `Up to ${MAX_TONES} tones` : undefined} className={`st-tag${on ? ' is-on' : ''}`} onClick={() => setTones((ts) => (on ? ts.filter((x) => x !== t) : [...ts, t]))}>{t}</button>;
            })}
          </div>
        </Field>
      )}

      <Field label={<Lbl icon={Timer}>Length</Lbl>} hint={autoLength ? 'The model sets the length from the lyrics.' : `Up to ${Math.floor(max / 60)} min ${max % 60 ? `${max % 60} s` : ''} with ${info?.label ?? FALLBACK[chosen].label}.`}>
        <Switch checked={autoLength} onChange={setAutoLength} label="Automatic" />
        {!autoLength && <Slider label="Seconds" value={seconds} onChange={setSeconds} min={10} max={max} step={5} format={(v) => `${Math.floor(v / 60)}:${String(Math.round(v % 60)).padStart(2, '0')}`} />}
      </Field>

      <VariationsField value={variations} onChange={setVariations} noun="take" />

      <Field label={<Lbl icon={Music2}>Style reference</Lbl>} optional hint="A song or sound whose feel the new song should follow.">
        {reference ? (
          <div className="st-refchip" data-testid="music-reference">
            <AudioLines size={14} aria-hidden />
            <span className="mp-truncate">{'job' in reference ? titleOf(reference.job) : reference.file.name}</span>
            <button type="button" className="st-linkbtn" aria-label="Remove the reference" onClick={() => setReference(null)}><X size={13} /></button>
          </div>
        ) : (
          <>
            <Button type="button" size="sm" variant="outline" icon={<Upload size={13} />} onClick={() => fileRef.current?.click()}>Upload audio</Button>
            <input ref={fileRef} type="file" accept="audio/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) setReference({ file: f }); e.target.value = ''; }} />
            <small className="mp-dim"> or pick “Use as style reference” on a song below.</small>
          </>
        )}
      </Field>

      <Disclosure summary={summary}>
        <Field label="Quality" hint={quality === 'high' ? 'Finished takes. Slower.' : 'Quick drafts to try ideas.'}>
          <Segmented aria-label="Quality" value={quality} onChange={setQuality} options={[{ value: 'high', label: 'High' }, { value: 'fast', label: 'Fast' }]} />
        </Field>
        <Slider label="Weirdness" value={weirdness} onChange={setWeirdness} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
        <Slider label="Style influence" value={influence} onChange={setInfluence} min={0} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} />
        <Field label="Exclude styles" optional htmlFor={ids.exclude} hint="What the song should not sound like.">
          <Input id={ids.exclude} value={exclude} maxLength={300} placeholder="autotune, screaming, heavy distortion" onChange={(e) => setExclude(e.target.value)} />
        </Field>
        <div className="st-row3">
          <Field label="BPM" optional htmlFor={ids.bpm} error={bpmBad ? '40 to 220.' : undefined}>
            <Input id={ids.bpm} inputMode="numeric" placeholder="Auto" value={bpm} onChange={(e) => setBpm(e.target.value.replace(/[^\d]/g, '').slice(0, 3))} className="mp-num" />
          </Field>
          <Field label="Key" optional>
            <Select<string> aria-label="Key" value={key} onChange={setKey} options={KEYS.map((k) => ({ value: k, label: k || 'Auto' }))} />
          </Field>
          <Field label="Time" optional>
            <Select<(typeof METERS)[number]> aria-label="Time signature" value={meter} onChange={setMeter} options={METERS.map((m) => ({ value: m, label: m || 'Auto' }))} />
          </Field>
        </div>
        <SeedField value={seed} onChange={setSeed} />
        {!instrumental && (chosen === 'levo' || swapAvailable) && <Switch checked={stems} onChange={setStems} label="Separate vocals and backing track" description={chosen === 'levo' ? 'Also keep the voice and the instrumental as their own files (LeVo 2).' : 'When each take is done, the server splits it into vocals and backing track, as a second song next to it.'} />}
        <Switch checked={normalize} onChange={setNormalize} label="Normalise loudness" description="Bring the peak level up to full scale." />
        <Field label="Cover art" hint="A quick draft cover is painted as soon as you write the lyrics or create the song; upgrade or change it from the song.">
          <Switch checked={coverPrefs.auto} onChange={(on) => setCoverPrefs({ ...coverPrefs, auto: on })} label="Paint a draft cover automatically" data-testid="music-cover-auto" />
          <div className="st-row">
            <Select<CoverPrefs['draft']> aria-label="Draft cover quality" value={coverPrefs.draft} onChange={(v) => setCoverPrefs({ ...coverPrefs, draft: v })} options={COVER_DRAFT_QUALITIES.map((q) => ({ value: q, label: `Draft: ${COVER_QUALITY_SETTINGS[q].label}` }))} />
            <Select<CoverPrefs['upgrade']> aria-label="Upgrade quality" value={coverPrefs.upgrade} onChange={(v) => setCoverPrefs({ ...coverPrefs, upgrade: v })} options={COVER_UPGRADE_QUALITIES.map((q) => ({ value: q, label: `Upgrade: ${COVER_QUALITY_SETTINGS[q].label}` }))} />
          </div>
        </Field>
      </Disclosure>

      {needsAck && tried && <Callout tone="warn" title="Tick the licence box first">LeVo 2 may only be used for personal, research and education purposes.</Callout>}
      <GenerateBar ctx={ctx} error={error} icon={<Music2 size={17} />} label={variations > 1 ? `Create ${variations} songs` : 'Create song'} estimate={ctx.estimate} />
    </form>
    </>
  );
}

interface DraftInput { name: string; style: string; lyrics: string }
const draftSig = (d: DraftInput): string => `${d.name.trim()}\u0000${d.style.trim()}\u0000${d.lyrics.trim()}`;

/**
 * The form's draft cover: painted when "Write for me" finishes, and a few seconds after the title and lyrics stop
 * changing, so the songs start with a cover that is already there. `usable` is its id while it still matches the form.
 */
const DRAFT_POLL_MS = 5 * 60_000;
const DRAFT_POLL_FAILURES = 5;

function useFormDraftCover({ name, style, lyrics, prefs }: DraftInput & { prefs: CoverPrefs }) {
  const [draft, setDraft] = useState<{ id: string; url: string | null; state: string; sig: string } | null>(null);
  const last = useRef(0);
  const paint = useCallback((input: DraftInput) => {
    if (!prefs.auto) return;
    const sig = draftSig(input);
    if (!input.name.trim() && input.style.trim().length < 2 && input.lyrics.trim().length < 2) return;
    last.current = Date.now();
    void api.studio.musicCoverDraft({ title: input.name.trim(), style: input.style.trim(), lyrics: input.lyrics.trim(), quality: prefs.draft })
      .then((d) => setDraft({ id: d.cover_job_id, url: null, state: d.state, sig }))
      .catch(() => undefined); // no images scope, no image model: the song simply gets no draft from the form
  }, [prefs.auto, prefs.draft]);

  // Follow the draft until its picture is there, for at most DRAFT_POLL_MS and DRAFT_POLL_FAILURES errors in a row
  // (a lost job or a server that stopped answering would otherwise be asked every 900 ms for as long as the page is open).
  const poll = useRef<{ id: string; since: number; failures: number } | null>(null);
  useEffect(() => {
    if (!draft || draft.url || ['failed', 'cancelled'].includes(draft.state)) return;
    if (poll.current?.id !== draft.id) poll.current = { id: draft.id, since: Date.now(), failures: 0 };
    const giveUp = (): void => setDraft((cur) => (cur && cur.id === draft.id ? { ...cur, state: 'failed' } : cur));
    const timer = setInterval(() => {
      const p = poll.current;
      if (!p || p.id !== draft.id) return;
      if (Date.now() - p.since > DRAFT_POLL_MS) return giveUp();
      void api.studio.musicCoverDraftStatus(draft.id).then((d) => {
        p.failures = 0;
        setDraft((cur) => (cur && cur.id === d.cover_job_id ? { ...cur, state: d.state, url: d.state === 'succeeded' ? `/v1/music/covers/${d.cover_job_id}/image` : null } : cur));
      }, () => {
        p.failures += 1;
        if (p.failures >= DRAFT_POLL_FAILURES) giveUp();
      });
    }, 900);
    return () => clearInterval(timer);
  }, [draft]);

  // A title and some lyrics, then a pause: paint (at most every 20 s, only when the words changed).
  const sig = draftSig({ name, style, lyrics });
  useEffect(() => {
    if (!prefs.auto || !name.trim() || lyrics.trim().length < 40 || draft?.sig === sig) return;
    const timer = setTimeout(() => {
      if (Date.now() - last.current > 20_000) paint({ name, style, lyrics });
    }, 4000);
    return () => clearTimeout(timer);
  }, [sig, prefs.auto, paint, draft?.sig, name, style, lyrics]);

  const usable = draft && draft.sig === sig && !['failed', 'cancelled'].includes(draft.state) ? draft.id : null;
  return { shown: draft, usable, paint };
}
