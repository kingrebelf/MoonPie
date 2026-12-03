/**
 * The Studio's Voice tab: text, voice (built-in or from the library), engine, emotion, advanced output settings,
 * cloning a voice from a recording, and the takes. Ported from the web Voice studio; every server call goes through
 * main (`studio.speech`, `studio.voices`, `studio.voiceCreate`, `studio.voiceRemove`, `studio.voicePreview`). The saved
 * voices, blending, editing and the details dialog are in voice-library.tsx.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { AudioLines, Blend, CheckCircle2, ChevronDown, ChevronUp, Clapperboard, Cpu, Dices, HelpCircle, Library, Lock, Mic, Play, RotateCcw, ScrollText, ShieldAlert, Smile, Square, Upload, UserPlus, UserRound } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, DialogClose, Field, IconButton, IconTile, Input, Segmented, Select, Skeleton, Slider, Spinner, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { WaveformPlayer } from '@moonpie/ui/media';
import { CHATTERBOX_MTL_LANGUAGES, EMOTION_PRESETS, INDEXTTS_EMOTIONS, KOKORO_LANGUAGES, SPEECH_PARAMS, SPEECH_SAMPLE_RATES } from '@moonpie/shared';
import type { SpeechParamSpec, VoiceCreated, VoiceEngine, VoiceLibraryEntry, VoiceLimits } from '@moonpie/shared';
import { STUDIO_INCOGNITO_OFF_TEXT, type StudioVoices } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { DictationBox } from '../../components/VoiceIo';
import { useApp } from '../../lib/store';
import { bytesUrl } from './blobs';
import { ScriptFields, emptyScript, narrationBody, scriptProblem, type ScriptState } from './voice-script';
import {
  CLONE_ACCEPT, CLONE_MAX_BYTES, COSYVOICE_INSTRUCTIONS, DEFAULT_VOICE, EMOTION_LABELS, FALLBACK_ENGINES, MAX_CHARS, MAX_INSTRUCT, acceptLicence, applyPreset, buildSpeechRequest, defaultControls, displayText, effectiveEngine, engineBlocked, engineFacts, formatValue, isDefault, licenceAccepted, needsClone, parseSeed, parseTags, pickOf, presetChanges, randomSeed, requestProblem, resetAll, resetValue, setEmotion, setInstruct, setValue, specFor, switchEngine, validateClone, voiceForEngine, CLONE_SCRIPT, type EngineChoice, type EngineRow, type SpeechFormat, type VoiceControls, type VoiceKind, type VoicePick, useRecorder, LevelMeter, DevicePicker, TakeCheckNote, TakeList,
} from '@moonpie/ui/studio';
import { BlendDialog, EditVoiceDialog, VoiceDetailsDialog, VoiceLibrary } from './voice-library';
import { GeneratorAvatar } from '../models/parts';
import { NewProfileDialog, VoiceProfileDialog } from './voice-profile';

const FORMATS: { value: SpeechFormat; label: string }[] = [
  { value: 'mp3', label: 'MP3' },
  { value: 'wav', label: 'WAV' },
  { value: 'flac', label: 'FLAC' },
  { value: 'opus', label: 'Opus' },
  { value: 'aac', label: 'AAC' },
];
const AUTO_SUMMARY = 'Chatterbox for a cloned voice, Kokoro for a built-in voice or a blend.';
const TEST_LINE = 'Hello! This is my new voice. How does it sound to you?';

interface Take {
  key: string;
  url: string;
  text: string;
  voice: string;
  engine: string;
  seed: string | null;
  jobId: string | null;
}

/* ---------------------------------------------------------------- preview */

const previews = new Map<string, Promise<string>>();
let playing: HTMLAudioElement | null = null;

/** Play a short sample of a voice (fetched once through main, then a cached `blob:` URL). */
async function playPreview(id: string): Promise<void> {
  let url = previews.get(id);
  if (!url) {
    url = call('studio.voicePreview', { id }).then((b) => bytesUrl(`voice-preview:${id}`, b));
    url.catch(() => previews.delete(id));
    previews.set(id, url);
  }
  await playUrl(await url);
}

async function playUrl(url: string): Promise<void> {
  playing?.pause();
  playing = new Audio(url);
  await playing.play();
}

/* ---------------------------------------------------------------- the form */

export function VoicePanel({ defaults, onMade }: { limits?: Record<string, unknown>; defaults: Record<string, unknown>; onMade: () => void }) {
  const toast = useApp((s) => s.toast);
  // Incognito: the server refuses to save or delete library voices (409 incognito_unavailable).
  const incognito = useApp((s) => s.studioIncognito.on);
  const [list, setList] = useState<StudioVoices | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [text, setText] = useState('');
  // "One take" (up to 4,096 characters, straight back) or "Script" (a long text or several voices, a background job).
  const [mode, setMode] = useState<'take' | 'script'>('take');
  const [script, setScript] = useState<ScriptState>(emptyScript);
  const [voice, setVoice] = useState<VoicePick>({ kind: 'builtin', id: typeof defaults.voice === 'string' ? defaults.voice : DEFAULT_VOICE, label: typeof defaults.voice === 'string' ? defaults.voice : 'Heart' });
  const [controls, setControls] = useState<VoiceControls>(() => {
    const c = defaultControls();
    if (typeof defaults.response_format === 'string' && FORMATS.some((f) => f.value === defaults.response_format)) c.format = defaults.response_format as SpeechFormat;
    if (typeof defaults.speed === 'number') c.values = { ...c.values, speed: Math.min(2, Math.max(0.5, defaults.speed)) };
    return c;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [takes, setTakes] = useState<Take[]>([]);
  const [cloning, setCloning] = useState(false);
  const [deleting, setDeleting] = useState<VoiceLibraryEntry | null>(null);
  const [blending, setBlending] = useState(false);
  const [editingBlend, setEditingBlend] = useState<VoiceLibraryEntry | null>(null);
  const [editing, setEditing] = useState<VoiceLibraryEntry | null>(null);
  const [details, setDetails] = useState<VoiceLibraryEntry | null>(null);
  // Voice profiles: the recordings dialog (of a saved clone, or a new profile opened in its guided session).
  const [newProfile, setNewProfile] = useState(false);
  const [recordings, setRecordings] = useState<{ voice: { id: string; name: string }; guided: { singing: boolean } | null } | null>(null);
  const textId = useId();
  const seedId = useId();

  const load = () =>
    call('studio.voices').then(
      (r) => {
        setList(r);
        setLoadError(null);
        return r;
      },
      (e: unknown) => {
        setLoadError(errorMessage(e));
        return null;
      },
    );
  useEffect(() => {
    void load().then((r) => {
      if (!r) return;
      // The default voice of the capabilities may not exist on this server.
      setVoice((v) => {
        const entry = r.library.find((e) => e.id === v.id);
        if (entry) return pickOf(entry);
        const builtin = r.builtins.find((b) => b.id === v.id);
        if (builtin) return { kind: 'builtin', id: builtin.id, label: builtin.name ?? builtin.id };
        const fallback = r.builtins.find((b) => b.id === r.default) ?? r.builtins[0];
        return fallback ? { kind: 'builtin', id: fallback.id, label: fallback.name ?? fallback.id } : v;
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const rows: EngineRow[] = list?.engines ?? FALLBACK_ENGINES;
  const library = list?.library ?? [];
  const clones = library.filter((v) => v.type === 'clone');
  const engine = effectiveEngine(controls.engine, voice.kind);
  const facts = engineFacts(engine, rows);
  const problem = requestProblem(voice, controls, rows);
  const set = (change: Partial<VoiceControls>) => setControls((c) => ({ ...c, ...change }));

  // A voice the chosen engine cannot speak (a clone on Kokoro, a blend elsewhere) goes back to Auto.
  const onPick = (pick: VoicePick) => {
    setVoice(pick);
    const after = effectiveEngine(controls.engine, pick.kind);
    const fits = controls.engine === 'auto' || after === controls.engine;
    if (!fits) setControls((c) => switchEngine(c, 'auto', engine, effectiveEngine('auto', pick.kind)));
    else if (after !== engine) setControls((c) => switchEngine(c, c.engine, engine, after));
  };

  const onEngine = (choice: EngineChoice) => {
    const nextVoice = choice === 'auto' ? null : voiceForEngine(choice, voice, clones, rows);
    const kind = nextVoice?.kind ?? voice.kind;
    if (nextVoice) setVoice(nextVoice);
    setControls((c) => switchEngine(c, choice, engine, effectiveEngine(choice, kind)));
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'script') {
      const blocked = scriptProblem(script);
      if (blocked || busy || problem) {
        setError(blocked);
        return;
      }
      setBusy(true);
      setError(null);
      try {
        await call('studio.create', { kind: 'narration', body: narrationBody(script, voice, controls, pickFromValue) });
        toast('ok', script.script ? 'Script sent' : 'Narration sent', 'It is made in the background and appears in the history when it is ready.');
        onMade();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!text.trim() || text.length > MAX_CHARS || busy || problem) return;
    setBusy(true);
    setError(null);
    try {
      const req = buildSpeechRequest(text.trim(), voice, controls, controls.seed ?? randomSeed());
      const res = await call('studio.speech', req);
      const url = await bytesUrl(`speech:${Date.now()}`, res);
      setTakes((t) => [{ key: `${Date.now()}`, url, text: text.trim(), voice: voice.label, engine: facts.label, seed: res.seed, jobId: res.jobId }, ...t].slice(0, 12));
      onMade();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const play = (id: string) => void playPreview(id).catch((err: unknown) => toast('danger', 'The sample did not play', errorMessage(err)));
  // A blend is edited in the blend dialog (its mix too); a clone in the edit dialog.
  const edit = (entry: VoiceLibraryEntry) => {
    setDetails(null);
    if (entry.type === 'blend') setEditingBlend(entry);
    else setEditing(entry);
  };
  const saved = (entry: VoiceLibraryEntry) => {
    // An edited blend sounds different now: its cached sample goes.
    previews.delete(entry.id);
    if (voice.id === entry.id) setVoice(pickOf(entry));
    void load();
  };
  const removeMany = async (entries: VoiceLibraryEntry[]) => {
    const removed = new Set<string>();
    const failed: string[] = [];
    // One at a time: the server's library file is written per change.
    for (const entry of entries) {
      try {
        await call('studio.voiceRemove', { id: entry.id });
        previews.delete(entry.id);
        removed.add(entry.id);
      } catch (err) {
        failed.push(`${entry.name}: ${errorMessage(err)}`);
      }
    }
    if (removed.has(voice.id)) onPick({ kind: 'builtin', id: DEFAULT_VOICE, label: 'Heart' });
    if (removed.size) toast('ok', `${removed.size} ${removed.size === 1 ? 'voice' : 'voices'} deleted`);
    if (failed.length) toast('danger', `${failed.length} could not be deleted`, failed.join('\n'));
    void load();
  };

  const removeVoice = async () => {
    const entry = deleting;
    if (!entry) return;
    try {
      await call('studio.voiceRemove', { id: entry.id });
      previews.delete(entry.id);
      if (voice.id === entry.id) onPick({ kind: 'builtin', id: DEFAULT_VOICE, label: 'Heart' });
      toast('ok', 'Voice deleted', entry.name);
      void load();
    } catch (err) {
      toast('danger', 'Could not delete the voice', errorMessage(err));
    }
  };

  const cloneOnly = needsClone(engine, rows);
  const builtins = list?.builtins ?? [];
  const voiceOptions = [
    ...(cloneOnly ? [] : builtins.map((v) => ({ value: `builtin:${v.id}`, label: `${v.name ?? v.id}${v.language ? ` · ${v.language}` : ''}${v.gender ? ` · ${v.gender}` : ''}` }))),
    ...library.filter((v) => (cloneOnly ? v.type === 'clone' : true)).map((v) => ({ value: `${v.type}:${v.id}`, label: `${v.name} · ${v.type === 'clone' ? 'clone' : 'blend'}${v.owner === 'you' ? ' · yours' : v.owner === 'shared' ? ' · shared' : ''}` })),
  ];
  const current = `${voice.kind}:${voice.id}`;
  if (!voiceOptions.some((o) => o.value === current)) voiceOptions.unshift({ value: current, label: voice.label });
  const pickFromValue = (value: string): VoicePick | null => {
    const [kind, ...rest] = value.split(':');
    const id = rest.join(':');
    if (kind === 'builtin') {
      const b = builtins.find((v) => v.id === id);
      return { kind: 'builtin', id, label: b?.name ?? id };
    }
    const entry = library.find((v) => v.id === id);
    return entry ? pickOf(entry) : null;
  };
  const onVoiceSelect = (value: string) => {
    const [kind, ...rest] = value.split(':');
    const id = rest.join(':');
    if (kind === 'builtin') {
      const b = builtins.find((v) => v.id === id);
      onPick({ kind: 'builtin', id, label: b?.name ?? id });
    } else {
      const entry = library.find((v) => v.id === id);
      if (entry) onPick(pickOf(entry));
    }
  };
  const sampling = SPEECH_PARAMS.filter((p) => p.group === 'sampling' && p.engines.includes(engine));
  const languages = list && Object.keys(list.languages).length ? list.languages : KOKORO_LANGUAGES;
  const rates = list?.sampleRates.length ? list.sampleRates : [...SPEECH_SAMPLE_RATES];
  const presetLabel = controls.preset ? EMOTION_PRESETS.find((p) => p.id === controls.preset)?.label : 'custom';

  return (
    <form className="sd-form" onSubmit={(e) => void submit(e)} noValidate data-testid="studio-form-voice">
      <Segmented<'take' | 'script'>
        aria-label="What to make"
        value={mode}
        onChange={(m) => {
          setMode(m);
          setError(null);
        }}
        options={[
          { value: 'take', label: 'One take', icon: <AudioLines size={14} />, title: 'Up to 4,096 characters, straight back' },
          { value: 'script', label: 'Script & long text', icon: <ScrollText size={14} />, title: 'Several voices, or a long text, as one recording' },
        ]}
      />
      {mode === 'script' ? (
        <ScriptFields value={script} onChange={(change) => setScript((s) => ({ ...s, ...change }))} voiceOptions={voiceOptions} narrator={voice.label} />
      ) : (
      <Field label="Text" htmlFor={textId} hint="Markup works: [pause 500ms], [speed 1.2] … [speed 1], *emphasis*." action={<span className={`sd-count mp-num${text.length > MAX_CHARS ? ' is-over' : ''}`}>{text.length} / {MAX_CHARS}</span>}>
        <DictationBox value={text} onChange={setText}>
          <Textarea id={textId} rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder="Welcome aboard. [pause 300ms] The moon pies are in the galley." data-testid="studio-prompt" />
        </DictationBox>
      </Field>
      )}

      <EnginePicker rows={rows} choice={controls.engine} engine={engine} kind={voice.kind} onChange={onEngine} />

      <section className="sd-vsec" aria-label="Voice">
        <div className="sd-vsec__head">
          <h3>
            <IconTile icon={UserRound} tone="ice" size="xs" /> Voice
          </h3>
          <span className="sd-vsec__actions">
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'Mix 2 or 3 built-in voices into a new one'}>
              <Button type="button" size="sm" variant="ghost" icon={<Blend size={14} />} disabled={incognito || !list} onClick={() => setBlending(true)} data-testid="voice-blend-open">
                Blend voices
              </Button>
            </Tooltip>
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'A voice from many short recordings, speech and singing, with a guided session'}>
              <Button type="button" size="sm" variant="ghost" icon={<Mic size={14} />} disabled={incognito} onClick={() => setNewProfile(true)} data-testid="voice-profile-open">
                New voice profile
              </Button>
            </Tooltip>
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'Make a voice from a recording'}>
              <Button type="button" size="sm" variant="ghost" icon={<UserPlus size={14} />} disabled={incognito} onClick={() => setCloning(true)} data-testid="voice-clone-open">
                Clone a voice
              </Button>
            </Tooltip>
          </span>
        </div>
        {incognito && (
          <p className="sd-vnote" data-testid="voice-incognito-note">
            {STUDIO_INCOGNITO_OFF_TEXT} Speaking with an existing voice works.
          </p>
        )}
        {list ? (
          <div className="sd-seed">
            <Select<string> value={current} onChange={onVoiceSelect} options={voiceOptions} aria-label="Voice" data-testid="studio-voice" />
            <IconButton size="sm" variant="ghost" label="Play a sample of this voice" onClick={() => void playPreview(voice.id).catch((err: unknown) => toast('danger', 'The sample did not play', errorMessage(err)))}>
              <Play size={14} />
            </IconButton>
          </div>
        ) : loadError ? (
          <Callout tone="warn" title="The voices could not be read">
            {loadError}
          </Callout>
        ) : (
          <Skeleton height={38} radius={10} />
        )}
        <p className="sd-vnote" data-testid="voice-voice-note">
          {voice.kind === 'clone'
            ? `A cloned voice speaks with ${facts.label}${controls.engine === 'auto' ? ' (auto)' : ''}.`
            : voice.kind === 'blend'
              ? 'Blends are Kokoro voices.'
              : engine === 'kokoro'
                ? 'Kokoro speaks this voice itself.'
                : cloneOnly
                  ? ''
                  : `${facts.label} does not have Kokoro's voices: it speaks with its own default voice. Clone a voice to choose who speaks.`}
        </p>
        {list && (
          <div className="sd-vsec" aria-label="Saved voices">
            <span className="sd-vnote sd-vlib__label">
              <Library size={13} aria-hidden /> Saved voices{library.length ? ` (${library.length})` : ''}: click one to speak with it.
            </span>
            <VoiceLibrary library={library} builtins={builtins} current={voice.id} incognito={incognito} onUse={(v) => onPick(pickOf(v))} onPlay={play} onDetails={setDetails} onEdit={edit} onDelete={setDeleting} onDeleteMany={removeMany} onRecordings={(v) => setRecordings({ voice: { id: v.id, name: v.name }, guided: null })} />
          </div>
        )}
      </section>

      <EmotionPanel controls={controls} onChange={setControls} engine={engine} rows={rows} clones={clones} />

      <details className="sd-vadv">
        <summary>Advanced</summary>
        <div className="sd-vadv__body">
          {sampling.length > 0 && (
            <div className="sd-vparams">
              {sampling.map((spec) => (
                <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={setControls} engine={engine} />
              ))}
            </div>
          )}
          <Field label="Seed" htmlFor={seedId} hint={engine === 'kokoro' ? 'Kokoro reads the same way every time; the seed barely matters there.' : 'The same seed and settings give the same take. Empty: a new seed each time.'}>
            <div className="sd-seed">
              <Input id={seedId} type="number" min={0} max={2147483647} value={controls.seed ?? ''} placeholder="random" onChange={(e) => set({ seed: parseSeed(e.target.value) })} data-testid="voice-seed" />
              <Button type="button" size="sm" variant="ghost" icon={<Dices size={14} />} onClick={() => set({ seed: randomSeed() })}>
                Roll
              </Button>
            </div>
          </Field>
          {engine === 'kokoro' && (
            <Field label="Accent" hint="Pronounce the text as this language does. Default: the voice's own.">
              <Select<string> value={controls.language} disabled={voice.kind === 'blend'} onChange={(v) => set({ language: v as VoiceControls['language'] })} aria-label="Accent" options={[{ value: '', label: "The voice's own" }, ...Object.entries(languages).map(([value, label]) => ({ value, label }))]} />
            </Field>
          )}
          <div className="sd-pair">
            <Field label="Format">
              <Select<SpeechFormat> value={controls.format} onChange={(format) => set({ format })} options={FORMATS} aria-label="Format" />
            </Field>
            <Field label="Sample rate">
              <Select<string> value={String(controls.sampleRate)} onChange={(v) => set({ sampleRate: Number(v) })} aria-label="Sample rate" options={rates.map((r) => ({ value: String(r), label: `${(r / 1000).toLocaleString('en')} kHz${r === 24000 ? ' (native)' : ''}` }))} />
            </Field>
          </div>
          <Switch checked={controls.normalize} onChange={(normalize) => set({ normalize })} label="Even out the loudness" description="Normalise to a target loudness (EBU R128)." />
          {controls.normalize && <Slider label="Target loudness" value={controls.loudness} min={-30} max={-10} step={1} format={(v) => `${v} LUFS`} onChange={(loudness) => set({ loudness })} />}
          <Switch checked={controls.trim} onChange={(trim) => set({ trim })} label="Trim silence" description="Cut the quiet at the start and the end." />
          <Slider label="Pause between sentences" value={controls.padMs} min={0} max={1500} step={20} format={(v) => `${v} ms`} onChange={(padMs) => set({ padMs })} />
          <Switch checked={controls.markup} onChange={(markup) => set({ markup })} label="Read the markup" description="[pause …], [speed …] and *emphasis*. Off: the text is read exactly as written." />
        </div>
      </details>

      {problem && (
        <div data-testid="voice-problem">
          <Callout tone="warn">{problem}</Callout>
        </div>
      )}
      {error && (
        <Callout tone="danger" title="The server did not take that">
          {error}
        </Callout>
      )}
      {mode === 'script' ? (
        <Button type="submit" variant="gold" size="lg" block loading={busy} disabled={!script.text.trim() || !!problem} icon={<Clapperboard size={17} />} data-testid="studio-generate">
          {script.script ? 'Record the script' : 'Record the narration'}
        </Button>
      ) : (
      <Button type="submit" variant="gold" size="lg" block loading={busy} disabled={!text.trim() || !!problem} icon={<Mic size={17} />} data-testid="studio-generate">
        Speak
      </Button>
      )}
      <p className="sd-hint" aria-live="polite">
        {busy ? `Waiting for the audio${engine === 'kokoro' ? '' : ` (${facts.label} takes a few seconds per sentence)`}.` : `${voice.label} · ${facts.label} · ${presetLabel}`}
      </p>
      {takes.length > 0 && (
        <ul className="sd-takes" data-testid="studio-takes">
          {takes.map((t) => (
            <li key={t.key}>
              <WaveformPlayer src={t.url} title={`${t.voice} · ${displayText(t.text).slice(0, 60)}`} compact />
              <span className="sd-take__meta">
                {t.engine}
                {t.seed ? ` · seed ${t.seed}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}

      <CloneDialog
        open={cloning}
        onClose={() => setCloning(false)}
        limits={list?.limits ?? null}
        onCreated={(entry) => {
          void load();
          onPick(pickOf(entry));
        }}
      />
      <BlendDialog
        open={blending || !!editingBlend}
        editing={editingBlend}
        onClose={() => {
          setBlending(false);
          setEditingBlend(null);
        }}
        onSaved={(entry) => {
          const made = !editingBlend;
          saved(entry);
          if (made) onPick(pickOf(entry));
        }}
        builtins={builtins}
        languages={languages}
        play={playUrl}
        toast={toast}
      />
      <EditVoiceDialog entry={editing} onClose={() => setEditing(null)} onSaved={saved} toast={toast} />
      <NewProfileDialog
        open={newProfile}
        onClose={() => setNewProfile(false)}
        onCreated={(profile, singing) => {
          setNewProfile(false);
          void load();
          setRecordings({ voice: { id: profile.id, name: profile.name }, guided: { singing } });
        }}
      />
      <VoiceProfileDialog
        voice={recordings?.voice ?? null}
        guided={recordings?.guided ?? null}
        incognito={incognito}
        toast={toast}
        onClose={() => setRecordings(null)}
        onChanged={() => {
          if (recordings) previews.delete(recordings.voice.id);
          void load();
        }}
      />
      <VoiceDetailsDialog entry={details} onClose={() => setDetails(null)} builtins={builtins} languages={languages} incognito={incognito} onPlay={play} onEdit={edit} />
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={removeVoice}
        danger
        confirmLabel="Delete"
        title={`Delete ${deleting?.name ?? 'this voice'}?`}
        description="Its sample is removed from the server. Lines already spoken with it stay in the history; the avatar falls back to its built-in voice."
      />
    </form>
  );
}

/* ---------------------------------------------------------------- engine */

function EnginePicker({ rows, choice, engine, kind, onChange }: { rows: readonly EngineRow[]; choice: EngineChoice; engine: VoiceEngine; kind: VoiceKind; onChange: (choice: EngineChoice) => void }) {
  const [open, setOpen] = useState(false);
  const [gate, setGate] = useState<EngineRow | null>(null);
  const [agreed, setAgreed] = useState(false);
  const current = engineFacts(engine, rows);

  const pick = (row: EngineRow | null) => {
    if (!row) {
      onChange('auto');
      setOpen(false);
      return;
    }
    if (row.commercial_use !== 'yes' && row.licence_note && !licenceAccepted(row.id)) {
      setAgreed(false);
      setGate(row);
      return;
    }
    onChange(row.id);
    setOpen(false);
  };

  const card = (row: EngineRow | null) => {
    const id = row?.id ?? 'auto';
    const on = row ? choice === row.id : choice === 'auto';
    const blocked = row ? engineBlocked(row) : null;
    const misfit = row && ((kind === 'blend' && row.id !== 'kokoro') || (kind === 'clone' && row.id === 'kokoro'));
    return (
      <button key={id} type="button" role="radio" aria-checked={on} className={`sd-engine${on ? ' is-on' : ''}${blocked ? ' is-off' : ''}`} data-testid={`voice-engine-${id}`} data-available={blocked ? 'false' : 'true'} onClick={() => pick(row)}>
        <span className="sd-engine__top">
          {row && <GeneratorAvatar kind="voice" id={row.id} name={row.label} size={22} kindBadge={false} />}
          <b>{row?.label ?? 'Auto'}</b>
          {row && !row.builtin_voices && (
            <Badge size="sm" tone="neutral">
              cloned voices only
            </Badge>
          )}
          {row && row.commercial_use === 'no' && (
            <Badge size="sm" tone="warn" icon={<ShieldAlert size={11} />}>
              non-commercial
            </Badge>
          )}
          {blocked && (
            <Badge size="sm" tone="neutral" icon={<Lock size={11} />}>
              not available
            </Badge>
          )}
        </span>
        <span className="sd-engine__sum">{blocked ?? row?.summary ?? AUTO_SUMMARY}</span>
        {misfit && !blocked && <span className="sd-engine__sum sd-engine__warn">{row?.id === 'kokoro' ? 'Choosing it switches to a built-in voice.' : 'Blends are Kokoro voices: choosing it switches voice.'}</span>}
      </button>
    );
  };

  return (
    <section className="sd-vsec" aria-label="Engine" data-testid="voice-engine" data-engine={engine}>
      <div className="sd-vsec__head">
        <h3>
          <IconTile icon={Cpu} tone="orchid" size="xs" /> Engine
        </h3>
        <Button type="button" size="sm" variant="ghost" iconRight={open ? <ChevronUp size={14} /> : <ChevronDown size={14} />} aria-expanded={open} onClick={() => setOpen((o) => !o)} data-testid="voice-engine-change">
          {open ? 'Done' : 'Change'}
        </Button>
      </div>
      <p className="sd-engine-now">
        <Badge tone={engine === 'kokoro' ? 'info' : 'accent'} size="sm" data-testid="voice-engine-badge">
          {current.label}
          {choice === 'auto' ? ' (auto)' : ''}
        </Badge>
        <span className="sd-vnote">{current.summary}</span>
      </p>
      {open && (
        <div className="sd-engines" role="radiogroup" aria-label="Speech engine">
          {card(null)}
          {rows.map((row) => card(row))}
        </div>
      )}
      <Dialog
        open={!!gate}
        onClose={() => setGate(null)}
        title={gate ? `${gate.label}: licence conditions` : ''}
        width={480}
        footer={
          <>
            <Button variant="ghost" onClick={() => setGate(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={!agreed}
              data-testid="voice-licence-accept"
              onClick={() => {
                if (!gate) return;
                acceptLicence(gate.id);
                onChange(gate.id);
                setGate(null);
                setOpen(false);
              }}
            >
              Use {gate?.label}
            </Button>
          </>
        }
      >
        <div className="sd-vclone" data-testid="voice-licence-gate">
          <p className="sd-vnote">{gate?.licence_note}</p>
          <p className="sd-vnote muted">Licence: {gate?.licence}</p>
          <Checkbox checked={agreed} onChange={setAgreed} label="I will use it for non-commercial purposes only." />
        </div>
      </Dialog>
    </section>
  );
}

/* ---------------------------------------------------------------- emotion */

function ParamSlider({ spec: base, controls, onChange, engine }: { spec: SpeechParamSpec; controls: VoiceControls; onChange: (c: VoiceControls) => void; engine: VoiceEngine }) {
  const spec = specFor(base.id, engine);
  const applies = spec.engines.includes(engine);
  return (
    <div className={`sd-vparam${applies ? '' : ' is-off'}`} data-testid={`voice-param-${spec.id}`}>
      <Slider
        label={
          <span className="sd-vparam__label">
            {spec.label}
            <Tooltip content={spec.help}>
              <span className="sd-vhelp" tabIndex={0} role="img" aria-label={`About ${spec.label}: ${spec.help}`}>
                <HelpCircle size={13} aria-hidden />
              </span>
            </Tooltip>
          </span>
        }
        value={controls.values[spec.id]}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        disabled={!applies}
        format={(v) => formatValue(spec, v)}
        onChange={(v) => onChange(setValue(controls, spec.id, v, engine))}
      />
      <IconButton size="sm" variant="ghost" label={`Reset ${spec.label}`} disabled={!applies || isDefault(controls, spec.id, engine)} onClick={() => onChange(resetValue(controls, spec.id, engine))}>
        <RotateCcw size={13} />
      </IconButton>
    </div>
  );
}

function presetNote(engine: VoiceEngine, changes: string[]): string {
  const list = changes.length ? changes.join(', ') : 'nothing beyond the defaults';
  switch (engine) {
    case 'kokoro':
      return `On Kokoro this only changes ${list}; Kokoro has no emotion parameters. Pick a cloned voice or another engine for real emotion.`;
    case 'chatterbox_mtl':
      return `On Chatterbox Multilingual this changes ${list}. Its emotion dial does much less than in the English model.`;
    case 'cosyvoice':
      return `On CosyVoice this changes ${list}; the emotion comes from the instruction.`;
    case 'indextts':
      return `On IndexTTS-2 this changes ${list}.`;
    default:
      return '';
  }
}

function EmotionPanel({ controls, onChange, engine, rows, clones }: { controls: VoiceControls; onChange: (c: VoiceControls) => void; engine: VoiceEngine; rows: readonly EngineRow[]; clones: readonly VoiceLibraryEntry[] }) {
  const current = EMOTION_PRESETS.find((p) => p.id === controls.preset);
  const facts = engineFacts(engine, rows);
  const main = SPEECH_PARAMS.filter((p) => (p.group === 'emotion' || p.group === 'sound') && p.id !== 'emotion_alpha' && p.engines.includes(engine));
  const instructId = useId();
  const emotionTextId = useId();
  const anySlider = INDEXTTS_EMOTIONS.some((e) => controls.emotion[e] > 0);
  const official = COSYVOICE_INSTRUCTIONS.some((i) => i.text === controls.instruct.trim());
  return (
    <section className="sd-vsec" aria-label="Emotion" data-testid="voice-emotion" data-engine={engine}>
      <div className="sd-vsec__head">
        <h3>
          <IconTile icon={Smile} tone="gold" size="xs" /> Emotion
        </h3>
        <Button type="button" size="sm" variant="ghost" icon={<RotateCcw size={13} />} onClick={() => onChange(resetAll(controls, engine))} data-testid="voice-reset-all">
          Reset all
        </Button>
      </div>
      <div className="sd-ideas" role="radiogroup" aria-label="Emotion preset">
        {EMOTION_PRESETS.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={controls.preset === p.id} className={`sd-chip${controls.preset === p.id ? ' is-on' : ''}`} data-testid={`voice-preset-${p.id}`} title={p.summary} onClick={() => onChange(applyPreset(controls, p.id, engine))}>
            {p.label}
          </button>
        ))}
      </div>
      <p className="sd-vnote" aria-live="polite" data-testid="voice-preset-note">
        {current ? (
          <>
            <b>{current.label}:</b> {current.summary} {presetNote(engine, presetChanges(current.id, engine))}
            {engine === 'cosyvoice' && current.instruct ? ` Instruction: “${current.instruct}”${current.instruct_official ? ' (official)' : ' (free text, best-effort)'}.` : ''}
          </>
        ) : (
          'Custom settings.'
        )}
      </p>
      {engine === 'kokoro' && <p className="sd-vnote muted">Kokoro reads evenly and has no emotion dial. Speed, pitch, brightness and volume work on every engine.</p>}
      {engine === 'chatterbox_mtl' && (
        <Field label="Language" hint="Write the text in this language; a cloned voice keeps its own timbre.">
          <Select<string> value={controls.mtlLanguage} aria-label="Language" data-testid="voice-mtl-language" onChange={(v) => onChange({ ...controls, mtlLanguage: v })} options={Object.entries(facts.pick_language ? facts.languages : CHATTERBOX_MTL_LANGUAGES).map(([value, label]) => ({ value, label }))} />
        </Field>
      )}
      {engine === 'cosyvoice' && (
        <div className="sd-vpanel" data-testid="voice-cosyvoice-panel">
          <Field label="Style instruction" htmlFor={instructId} optional action={<span className={`sd-count mp-num${controls.instruct.length >= MAX_INSTRUCT ? ' is-over' : ''}`}>{controls.instruct.length} / {MAX_INSTRUCT}</span>}>
            <Textarea id={instructId} rows={2} value={controls.instruct} maxLength={MAX_INSTRUCT} data-testid="voice-instruct" placeholder="Please speak warmly and gently, with a smile." onChange={(e) => onChange(setInstruct(controls, e.target.value))} />
          </Field>
          <div className="sd-ideas" role="group" aria-label="Official CosyVoice instructions">
            {COSYVOICE_INSTRUCTIONS.map((i) => {
              const on = controls.instruct.trim() === i.text;
              return (
                <button key={i.id} type="button" aria-pressed={on} className={`sd-chip${on ? ' is-on' : ''}`} title={i.text} data-testid={`voice-instruct-${i.id}`} onClick={() => onChange(setInstruct(controls, on ? '' : i.text))}>
                  {i.label}
                </button>
              );
            })}
          </div>
          <p className="sd-vnote muted">
            {official ? 'An official instruction: CosyVoice 3 was trained with it, so it works best. ' : 'The chips are the instructions CosyVoice 3 was trained with and work best; free text is best-effort. '}
            Vocal tags such as [breath] and [laughter] go in the text.
          </p>
        </div>
      )}
      {engine === 'indextts' && (
        <div className="sd-vpanel" data-testid="voice-indextts-panel">
          <div className="sd-vemotions">
            {INDEXTTS_EMOTIONS.map((e) => (
              <div key={e} data-testid={`voice-emotion-${e}`}>
                <Slider label={EMOTION_LABELS[e]} value={controls.emotion[e]} min={0} max={1} step={0.05} format={(v) => (v ? v.toFixed(2) : 'off')} onChange={(v) => onChange(setEmotion(controls, e, v))} />
              </div>
            ))}
          </div>
          {SPEECH_PARAMS.filter((p) => p.id === 'emotion_alpha').map((spec) => (
            <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={onChange} engine="indextts" />
          ))}
          <Field label="Or describe it" htmlFor={emotionTextId} optional hint={anySlider ? 'Not used while a slider above is up: the sliders win.' : 'IndexTTS-2 turns the description into emotion values.'}>
            <Input id={emotionTextId} value={controls.emotionText} maxLength={200} disabled={anySlider} placeholder="nervous but trying to sound brave" data-testid="voice-emotion-text" onChange={(e) => onChange({ ...controls, emotionText: e.target.value })} />
          </Field>
          <Field label="Or copy the emotion of another of my voices" hint={clones.length ? 'The way that recording was spoken sets the emotion; the voice itself stays the one picked above.' : 'Clone a second voice (spoken with the feeling you want) to use this.'}>
            <Select<string> value={controls.emotionVoice} disabled={anySlider || !!controls.emotionText.trim() || !clones.length} aria-label="Emotion from a voice" onChange={(v) => onChange({ ...controls, emotionVoice: v })} options={[{ value: '', label: 'None' }, ...clones.map((c) => ({ value: c.id, label: c.name }))]} />
          </Field>
          <Switch checked={controls.emotionRandom} onChange={(v) => onChange({ ...controls, emotionRandom: v })} label="Random emotion" description="Pick emotion prototypes at random: more variety between takes, less control." />
        </div>
      )}
      <div className="sd-vparams">
        {main.map((spec) => (
          <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={onChange} engine={engine} />
        ))}
      </div>
    </section>
  );
}

/* ---------------------------------------------------------------- cloning */

interface PickedFile {
  name: string;
  mime: string;
  size: number;
  data: Uint8Array | null;
}

const emptyDraft = () => ({ name: '', description: '', language: 'English', tags: '', consent: false });

/** The live microphone level while recording. */
/**
 * Clone a voice from a recording file, or record one with the microphone (the window grants the microphone to the
 * app's own page only, and only audio: main/shell.ts).
 */
function CloneDialog({ open, onClose, onCreated, limits }: { open: boolean; onClose: () => void; onCreated: (entry: VoiceCreated) => void; limits: VoiceLimits | null }) {
  const maxBytes = Math.min(limits?.max_upload_bytes ?? CLONE_MAX_BYTES, CLONE_MAX_BYTES);
  const minSeconds = limits?.min_seconds ?? 5;
  const [draft, setDraft] = useState(emptyDraft);
  const [file, setFile] = useState<PickedFile | null>(null);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<VoiceCreated | null>(null);
  const [testing, setTesting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = { name: useId(), desc: useId(), lang: useId(), tags: useId() };
  const [source, setSource] = useState<'upload' | 'record'>('upload');
  const rec = useRecorder(30);

  useEffect(() => {
    // Closed while recording: stop and give the microphone back (UI-05).
    if (!open) return rec.clear();
    setDraft(emptyDraft());
    setFile(null);
    setTried(false);
    setError(null);
    setMade(null);
    setSource('upload');
    rec.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // A finished recording becomes the file to send.
  useEffect(() => {
    const r = rec.recording;
    if (!r) return;
    let live = true;
    void r.blob.arrayBuffer().then((buf) => {
      if (live) setFile({ name: r.filename, mime: r.blob.type || 'audio/webm', size: r.blob.size, data: r.blob.size > maxBytes ? null : new Uint8Array(buf) });
    });
    return () => {
      live = false;
    };
  }, [rec.recording, maxBytes]);

  const errors = validateClone({ ...draft, file }, 5, maxBytes);
  const shown = tried ? errors : {};

  const choose = async (f: File | null) => {
    if (!f) return;
    setDraft((d) => ({ ...d, name: d.name || f.name.replace(/\.[^.]+$/, '').slice(0, 40) }));
    // Too large: keep the size for the message, do not read it.
    if (f.size > maxBytes || f.size === 0) return setFile({ name: f.name, mime: f.type, size: f.size, data: null });
    setFile({ name: f.name, mime: f.type, size: f.size, data: new Uint8Array(await f.arrayBuffer()) });
  };

  const create = async () => {
    setTried(true);
    setError(null);
    if (Object.keys(errors).length || busy || !file?.data) return;
    setBusy(true);
    try {
      const entry = await call('studio.voiceCreate', {
        name: draft.name.trim(),
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        ...(draft.language.trim() ? { language: draft.language.trim() } : {}),
        ...(parseTags(draft.tags).length ? { tags: parseTags(draft.tags) } : {}),
        consent: true,
        source: source === 'record' ? 'recording' : 'upload',
        audio: { data: file.data, mime: file.mime, name: file.name.replace(/[/\\]/g, '_') || 'voice.wav' },
      });
      setMade(entry);
      onCreated(entry);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    if (!made) return;
    setTesting(true);
    setError(null);
    try {
      const res = await call('studio.speech', { input: TEST_LINE, voice: made.id, response_format: 'mp3' });
      await playUrl(await bytesUrl(`voice-test:${made.id}:${Date.now()}`, res));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  // A take (or file) that has not been cloned yet: closing the dialog asks first (UI-03).
  const unsaved = !made && !busy && (rec.state === 'recording' || rec.state === 'asking' || !!rec.recording || !!file);
  const footer = made ? (
    <>
      <Button variant="ghost" icon={testing ? <Spinner size={14} /> : <Play size={14} />} disabled={testing} onClick={() => void test()} data-testid="voice-clone-test">
        Play a test sentence
      </Button>
      <Button variant="primary" onClick={onClose} data-testid="voice-clone-done">
        Use this voice
      </Button>
    </>
  ) : (
    <>
      <DialogClose />
      <Button variant="gold" loading={busy} onClick={() => void create()} data-testid="voice-clone-create">
        Clone the voice
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={onClose}
      confirmClose={unsaved ? { title: 'Discard this recording?', description: 'The take or file you added and the details you typed are not saved. Clone the voice to keep them.', confirmLabel: 'Discard' } : false}
      title={made ? 'Voice cloned' : 'Clone a voice'}
      description={made ? undefined : `10 to 20 seconds of one person speaking clearly, no music, little room echo. At least ${minSeconds} seconds of speech is kept after the silences are cut.`}
      width={560}
      footer={footer}
    >
      {made ? (
        <div className="sd-vclone" data-testid="voice-clone-result">
          <p className="sd-vmade">
            <CheckCircle2 size={18} aria-hidden /> <b>{made.name}</b> is in your voices: {made.seconds ? `${made.seconds.toFixed(1)} s of clean speech kept.` : 'ready.'}
          </p>
          {made.warnings.map((w) => (
            <Callout key={w} tone="warn">
              {w}
            </Callout>
          ))}
          <p className="sd-vnote">It speaks with the Chatterbox engine by default, so the Emotion sliders all work with it. The avatar can use it too.</p>
          {error && (
            <Callout tone="danger" title="The test sentence did not work">
              {error}
            </Callout>
          )}
        </div>
      ) : (
        <form
          className="sd-vclone"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
          noValidate
        >
          <div className="sd-vsource" role="group" aria-label="Where the recording comes from">
            <button type="button" aria-pressed={source === 'upload'} onClick={() => { setSource('upload'); setFile(null); rec.clear(); }} data-testid="voice-clone-source-upload">
              <Upload size={12} aria-hidden /> Upload
            </button>
            <button type="button" aria-pressed={source === 'record'} onClick={() => { setSource('record'); setFile(null); }} data-testid="voice-clone-source-record">
              <Mic size={12} aria-hidden /> Record
            </button>
          </div>
          {source === 'record' ? (
            <div className="sd-vrecord" data-testid="voice-record">
              <p className="sd-vnote">Read this aloud at your normal pace, about 15 seconds:</p>
              <blockquote className="sd-vscript">{CLONE_SCRIPT.map((line) => <p key={line}>{line}</p>)}</blockquote>
              <div className="sd-vrecord__bar">
                {rec.state === 'recording' ? (
                  <Button type="button" variant="danger" icon={<Square size={14} />} onClick={rec.stop} data-testid="voice-record-stop">Stop</Button>
                ) : (
                  <Button type="button" variant="primary" icon={<Mic size={14} />} loading={rec.state === 'asking'} onClick={() => void rec.start()} data-testid="voice-record-start">{rec.recording ? 'Record again' : 'Start recording'}</Button>
                )}
                <LevelMeter source={rec.meter} className="sd-meter" />
                <span className="sd-vrecord__time" aria-live="off">{rec.state === 'recording' ? `${rec.elapsed.toFixed(1)} s` : rec.recording ? `${rec.recording.seconds.toFixed(1)} s` : '0.0 s'}</span>
              </div>
              <DevicePicker kind="audioinput" disabled={rec.state === 'recording' || rec.state === 'asking'} />
              <span className="mp-sr-only" aria-live="polite">{rec.state === 'recording' ? 'Recording' : rec.state === 'done' ? 'Recording finished' : ''}</span>
              {rec.state === 'done' && <TakeCheckNote check={rec.recording?.check} />}
              <TakeList takes={rec.takes} current={rec.recording} onPick={rec.pick} disabled={rec.state === 'recording'} />
              {rec.recording && (
                <Button type="button" size="sm" variant="ghost" icon={<Play size={13} />} onClick={() => void playUrl(URL.createObjectURL(rec.recording!.blob))}>Listen back</Button>
              )}
              {rec.state === 'denied' && <Callout tone="warn" title="The microphone is blocked">Allow Moon-Pie to use the microphone in your system's privacy settings, or upload a recording instead.</Callout>}
              {rec.state === 'unsupported' && <Callout tone="warn" title="Recording is not available">This computer offers no way to record here. Upload a recording instead.</Callout>}
              {rec.state === 'error' && <Callout tone="danger">{rec.error}</Callout>}
              {shown.file && <span className="mp-field__error" role="alert">{shown.file}</span>}
            </div>
          ) : (
          <Field label="Recording" error={shown.file} hint={`WAV, MP3, M4A, OGG, WebM or FLAC, up to ${Math.round(maxBytes / 1024 / 1024)} MB.`}>
            <div className="sd-seed">
              <input ref={fileRef} type="file" accept={CLONE_ACCEPT} className="mp-sr-only" data-testid="voice-clone-file" aria-label="Choose an audio file" onChange={(e) => void choose(e.target.files?.[0] ?? null)} />
              <Button type="button" variant="outline" icon={<Upload size={14} />} onClick={() => fileRef.current?.click()}>
                Choose a file
              </Button>
              <span className="mp-truncate muted small">{file ? `${file.name} · ${(file.size / 1024 / 1024).toFixed(1)} MB` : 'No file chosen'}</span>
            </div>
          </Field>
          )}
          <Field label="Name" htmlFor={ids.name} error={shown.name}>
            <Input id={ids.name} value={draft.name} maxLength={40} data-testid="voice-clone-name" onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="Narrator, Grandad, Me on a good day…" />
          </Field>
          <div className="sd-pair">
            <Field label="Language" htmlFor={ids.lang} optional>
              <Input id={ids.lang} value={draft.language} maxLength={40} onChange={(e) => setDraft((d) => ({ ...d, language: e.target.value }))} />
            </Field>
            <Field label="Tags" htmlFor={ids.tags} optional hint="Comma separated">
              <Input id={ids.tags} value={draft.tags} maxLength={200} onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))} placeholder="warm, narration" />
            </Field>
          </div>
          <Field label="Description" htmlFor={ids.desc} optional>
            <Textarea id={ids.desc} rows={2} value={draft.description} maxLength={280} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />
          </Field>
          <div className="sd-vconsent" data-testid="voice-clone-consent">
            <Checkbox checked={draft.consent} onChange={(consent) => setDraft((d) => ({ ...d, consent }))} label="I have the right to use this voice: it is mine, or its owner agreed to it being cloned." />
            {shown.consent && (
              <span className="mp-field__error" role="alert">
                {shown.consent}
              </span>
            )}
          </div>
          <p className="sd-vnote muted">Only you (and admins) can see and use voices you clone. Chatterbox marks everything it says with an inaudible watermark.</p>
          {busy && (
            <p className="sd-vnote" role="status">
              <Spinner size={14} /> Uploading and cleaning the recording…
            </p>
          )}
          {error && (
            <Callout tone="danger" title="The voice was not cloned">
              {error}
            </Callout>
          )}
        </form>
      )}
    </Dialog>
  );
}
