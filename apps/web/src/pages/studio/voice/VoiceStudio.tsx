import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { AudioLines, Bold, Clapperboard, Dices, Headphones, Mic, Pause, PenLine, ScrollText, Sparkles, Tag, Zap } from 'lucide-react';
import { Lbl } from '../formParts';
import { Button, Callout, ConfirmDialog, Field, Input, Segmented, Select, Slider, Switch, Textarea, Tooltip, useToast } from '@moonpie/ui';
import { EMOTION_PRESETS, KOKORO_LANGUAGES, SPEECH_PARAMS, SPEECH_SAMPLE_RATES } from '@moonpie/shared';
import type { BuiltinVoice, CastCharacter, SpeechFormat, VoiceEngine, VoiceLibraryEntry, VoiceList } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../../api';
import { errorText } from '../util';
import { BlendDialog } from './BlendDialog';
import { CloneDialog } from './CloneDialog';
import { ProfileDialog } from './ProfileDialog';
import { EditVoiceDialog } from './EditVoiceDialog';
import { ParamSlider, EmotionPanel } from './EmotionPanel';
import { applyPreset, COSYVOICE_INSERT_TAGS, DEFAULT_VOICE, FALLBACK_ENGINES, MAX_CHARS, MAX_TAKES, buildSpeechRequest, defaultControls, effectiveEngine, engineFacts, insertSnippet, markupSummary, needsClone, pickOf, randomSeed, requestProblem, seedsFor, switchEngine, voiceForEngine } from '@moonpie/ui/studio';
import type { EngineChoice, EngineRow, Snippet, VoiceControls, VoicePick } from '@moonpie/ui/studio';
import { EnginePicker } from './EnginePicker';
import { usePreview } from './preview';
import { VoicePicker } from './VoicePicker';
import { runBatch, useTakes } from './store';
import { ScriptEditor } from './ScriptPanel';
import { NARRATOR, buildNarrationRequest, draftProblem, emptyDraft, summarize } from './script';
import type { ScriptDraft } from './script';
import { startNarration } from './narrations';
import { INCOGNITO_LOCKED, useIncognitoHere } from '../incognito';
import { CastPicker } from '../../workflows/cast/CastPicker';
import './voice.css';

const FORMATS: { value: SpeechFormat; label: string }[] = [
  { value: 'mp3', label: 'MP3' }, { value: 'wav', label: 'WAV' }, { value: 'flac', label: 'FLAC' }, { value: 'opus', label: 'Opus' }, { value: 'aac', label: 'AAC' },
];
const FALLBACK_BUILTINS: BuiltinVoice[] = [{ object: 'voice', id: DEFAULT_VOICE, name: 'Heart', language: 'English (US)', gender: 'female', type: 'builtin', engine: 'kokoro' }];
export const VOICES_KEY = 'studio-voice-library';

/** The Voice studio's form: text, voice, engine, emotion, advanced output settings, and takes. */
export function VoiceStudioForm({ canCreate, denyReason, onTake }: { canCreate: boolean; denyReason: string; onTake?: () => void }) {
  // Saving a clone or a blend is refused in incognito (stored by design); the takes go with the session.
  const incognito = useIncognitoHere();
  const toast = useToast();
  const list = useQuery<VoiceList>(VOICES_KEY, (signal) => api.studio.voices.list({ signal }));
  const builtins = list.data?.data?.filter((v) => !v.alias_of && (v.type ?? 'builtin') === 'builtin') ?? (list.error ? FALLBACK_BUILTINS : []);
  const library = list.data?.library ?? [];
  const languages = list.data?.languages ?? KOKORO_LANGUAGES;
  const rates = list.data?.sample_rates ?? [...SPEECH_SAMPLE_RATES];
  const engineRows: EngineRow[] = list.data?.engines?.length ? list.data.engines : FALLBACK_ENGINES;
  const clones = library.filter((v) => v.type === 'clone');
  const preview = usePreview();

  const [text, setText] = useState('');
  const [voice, setVoice] = useState<VoicePick>({ kind: 'builtin', id: DEFAULT_VOICE, label: 'Heart' });
  const [controls, setControls] = useState<VoiceControls>(defaultControls);
  const [takes, setTakes] = useState(1);
  // "One take" (up to 4,096 characters, takes side by side) or "Script" (a long text or several voices, one job).
  const [mode, setMode] = useState<'take' | 'script'>('take');
  const [draft, setDraft] = useState<ScriptDraft>(emptyDraft);
  const [live, setLive] = useState(false);
  const summary = useMemo(() => summarize(draft), [draft]);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cloning, setCloning] = useState(false);
  // The voice-profile dialog: an existing voice's id, or '' for a new profile; null when closed.
  const [profiling, setProfiling] = useState<string | null>(null);
  const [blending, setBlending] = useState<{ editing: VoiceLibraryEntry | null } | null>(null);
  const [editing, setEditing] = useState<VoiceLibraryEntry | null>(null);
  const [deleting, setDeleting] = useState<VoiceLibraryEntry | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const textId = useId();
  const seedId = useId();

  // A voice profile may speak with another engine on auto (the server's pick, in the library entry).
  const autoOf = (id: string): VoiceEngine => library.find((v) => v.id === id && v.type === 'clone')?.engine ?? 'chatterbox';
  const engine = effectiveEngine(controls.engine, voice.kind, autoOf(voice.id));
  const facts = engineFacts(engine, engineRows);
  const problem = requestProblem(voice, controls, engineRows);
  const hint = useMemo(() => (controls.markup ? markupSummary(text, engine, controls.language || (voice.kind === 'builtin' ? voice.id[0] ?? '' : '')) : null), [text, engine, controls.markup, controls.language, voice]);

  // The label of the picked voice follows the list (a rename, the real name of a built-in).
  useEffect(() => {
    const found = voice.kind === 'builtin' ? builtins.find((v) => v.id === voice.id) : library.find((v) => v.id === voice.id);
    const label = found ? ('type' in found && found.type !== 'builtin' && 'name' in found ? found.name : (found as BuiltinVoice).name ?? voice.id) : null;
    if (label && label !== voice.label) setVoice((v) => ({ ...v, label: label as string }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.data]);

  // "Tweak" on a take loads its settings here.
  const { load } = useTakes();
  const loaded = useRef(0);
  useEffect(() => {
    if (!load || load.nonce === loaded.current) return;
    loaded.current = load.nonce;
    setControls({ ...load.take.controls, seed: load.take.seed });
    setVoice(load.take.voice);
    setText(load.take.request.input);
    setTakes(1);
    toast.toast({ title: 'Take loaded into the form', description: `Seed ${load.take.seed ?? 'random'}: change what you like and speak it again.` });
  }, [load, toast]);

  // A voice the chosen engine cannot speak (a clone on Kokoro, a blend elsewhere) goes back to Auto.
  const onPick = (pick: VoicePick) => {
    setVoice(pick);
    const after = effectiveEngine(controls.engine, pick.kind, autoOf(pick.id));
    const fits = controls.engine === 'auto' || after === controls.engine;
    if (!fits) setControls((c) => switchEngine(c, 'auto', engine, effectiveEngine('auto', pick.kind, autoOf(pick.id))));
    else if (after !== engine) setControls((c) => switchEngine(c, c.engine, engine, after));
  };

  // A cast character: its voice, and its usual mood and pace on the engine that voice speaks with.
  const onCast = (character: CastCharacter) => {
    const cast = character.voice;
    if (!cast) return;
    const kind = cast.type ?? 'builtin';
    const pick: VoicePick = { kind, id: cast.voice, label: cast.name ?? character.name };
    const after = effectiveEngine('auto', kind, autoOf(cast.voice));
    setVoice(pick);
    setControls((c) => {
      let next = switchEngine(c, 'auto', engine, after);
      const preset = EMOTION_PRESETS.find((p) => p.id === cast.preset);
      if (preset) next = applyPreset(next, preset.id, after);
      return next;
    });
    toast.toast({ tone: 'ok', title: `Speaking as ${character.name}`, description: [cast.name ?? cast.voice, cast.preset].filter(Boolean).join(' · ') });
  };

  // A new engine: its defaults and ranges, and a voice it can speak.
  const onEngine = (choice: EngineChoice) => {
    const target: VoiceEngine = choice === 'auto' ? effectiveEngine('auto', voice.kind, autoOf(voice.id)) : choice;
    const nextVoice = choice === 'auto' ? null : voiceForEngine(target, voice, clones, engineRows);
    const kind = nextVoice?.kind ?? voice.kind;
    if (nextVoice) setVoice(nextVoice);
    setControls((c) => switchEngine(c, choice, engine, effectiveEngine(choice, kind, autoOf(nextVoice?.id ?? voice.id))));
  };

  const insert = (kind: Snippet, tag?: string) => {
    const el = textRef.current;
    const out = insertSnippet(text, el?.selectionStart ?? text.length, el?.selectionEnd ?? text.length, kind, tag);
    setText(out.text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(out.start, out.end);
    });
  };

  const scriptProblem = mode === 'script' ? draftProblem(draft, summary) : null;
  const onScript = async () => {
    setTried(true);
    if (busy || problem || scriptProblem) return;
    setBusy(true);
    setError(null);
    try {
      const base = buildSpeechRequest('x', voice, controls, null);
      const request = buildNarrationRequest(draft, base, summary.speakers, controls);
      const speakers = draft.script ? [...(summary.narrator ? [NARRATOR] : []), ...summary.speakers] : [NARRATOR];
      const firstLine = draft.text.trim().split('\n').find((l) => l.trim() && !l.trim().startsWith('#')) ?? '';
      const title = draft.name.trim() || firstLine.replace(/^\s*\[voice[^\]]*\]\s*/i, '').slice(0, 60) || 'Narration';
      await startNarration(request, { title, speakers, live: draft.live, incognito });
      setTried(false);
      toast.toast({ title: draft.script ? 'Script sent' : 'Narration sent', description: `${summary.parts} part${summary.parts === 1 ? '' : 's'}: follow it in the main column${draft.live ? '; it plays as each part is ready' : ''}.` });
      onTake?.();
    } catch (e2) {
      setError(errorText(e2));
    } finally {
      setBusy(false);
    }
  };

  const err = tried && !text.trim() ? 'Write something to say.' : text.length > MAX_CHARS ? `Keep it under ${MAX_CHARS.toLocaleString('en')} characters.` : undefined;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (mode === 'script') {
      void onScript();
      return;
    }
    setTried(true);
    if (!text.trim() || text.length > MAX_CHARS || busy || problem) return;
    setBusy(true);
    setError(null);
    const seeds = takes === 1 ? [controls.seed ?? randomSeed()] : seedsFor(takes, controls.seed ?? randomSeed());
    const requests = seeds.map((seed) => buildSpeechRequest(text.trim(), voice, controls, seed));
    try {
      const batch = await runBatch(text.trim(), voice, engine, controls, requests, incognito, { live: live && takes === 1 });
      const failed = batch.takes.filter((t) => t.status === 'failed');
      if (failed.length === batch.takes.length) setError(failed[0]?.error ?? 'The server did not answer.');
      else {
        setTried(false);
        onTake?.();
      }
    } catch (e2) {
      setError(errorText(e2));
    } finally {
      setBusy(false);
    }
  };

  const refresh = () => invalidateQueries(VOICES_KEY);
  const removeVoice = async () => {
    const entry = deleting;
    if (!entry) return;
    try {
      await api.studio.voices.remove(entry.id);
      if (voice.id === entry.id) onPick({ kind: 'builtin', id: DEFAULT_VOICE, label: 'Heart' });
      toast.toast({ title: 'Voice deleted', description: entry.name });
      refresh();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not delete the voice', description: errorText(e) });
    }
    setDeleting(null);
  };

  const sampling = SPEECH_PARAMS.filter((p) => p.group === 'sampling');
  const voiceCount = draft.script ? summary.speakers.length + (summary.narrator ? 1 : 0) : 1;
  const set = (change: Partial<VoiceControls>) => setControls((c) => ({ ...c, ...change }));

  return (
    <form className="st-form vs-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="voice-form">
      <div className="vs-mode" data-testid="voice-mode">
        <Segmented<'take' | 'script'>
          aria-label="What to make"
          value={mode}
          onChange={(m) => {
            setMode(m);
            setError(null);
            setTried(false);
          }}
          options={[
            { value: 'take', label: 'One take', icon: <AudioLines size={14} />, title: 'Up to 4,096 characters in one voice, 1 to 4 takes side by side' },
            { value: 'script', label: 'Script & long text', icon: <ScrollText size={14} />, title: 'Several voices, or a long text read as one recording' },
          ]}
        />
        <p className="vs-note vs-note--muted">{mode === 'take' ? 'A line or a paragraph, spoken in a moment. Try a few takes and keep the best.' : 'A dialogue with a voice per speaker, or a whole chapter read by one voice. It runs as a background job and comes back as one file.'}</p>
      </div>
      {mode === 'script' ? (
        <ScriptEditor draft={draft} onChange={(change) => setDraft((d) => ({ ...d, ...change }))} summary={summary} builtins={builtins} library={library} narrator={voice} preview={preview} />
      ) : (
      <>
      <Field label={<Lbl icon={PenLine}>Text</Lbl>} htmlFor={textId} error={err} action={<span className={`st-count mp-num${text.length > MAX_CHARS ? ' is-over' : ''}`} data-testid="voice-count">{text.length} / {MAX_CHARS}</span>}>
        <Textarea ref={textRef} id={textId} data-testid="voice-text" rows={6} value={text} invalid={!!err} placeholder="Your render is ready. [pause 300ms] I saved it to the gallery." onChange={(e) => setText(e.target.value)} className="st-prompt" />
      </Field>
      <div className="vs-inserts" role="toolbar" aria-label="Insert speech markup">
        <Tooltip content="A half-second pause at the cursor. Edit the number: [pause 1.5s] works too."><Button type="button" size="sm" variant="ghost" icon={<Pause size={13} />} onClick={() => insert('pause')} data-testid="voice-insert-pause">Pause</Button></Tooltip>
        <Tooltip content="Speak the selected words 1.2 times faster ([speed 0.8] for slower)."><Button type="button" size="sm" variant="ghost" icon={<Zap size={13} />} onClick={() => insert('speed')} data-testid="voice-insert-speed">Speed</Button></Tooltip>
        {engine === 'cosyvoice' ? (
          <>
            <Tooltip content="CosyVoice stresses the words between <strong> and </strong>."><Button type="button" size="sm" variant="ghost" icon={<Bold size={13} />} onClick={() => insert('strong')} data-testid="voice-insert-strong">Stress</Button></Tooltip>
            {COSYVOICE_INSERT_TAGS.map((tag) => (
              <Tooltip key={tag} content={`A CosyVoice vocal sound at the cursor: ${tag}`}><Button type="button" size="sm" variant="ghost" icon={<Tag size={13} />} onClick={() => insert('tag', tag)} data-testid={`voice-insert-${tag.slice(1, -1)}`}>{tag.slice(1, -1)}</Button></Tooltip>
            ))}
          </>
        ) : (
          <Tooltip content="Stress the selected word. Works on Kokoro English voices (and CosyVoice); elsewhere the asterisks are just removed."><Button type="button" size="sm" variant="ghost" icon={<Sparkles size={13} />} onClick={() => insert('emphasis')} data-testid="voice-insert-emphasis">Emphasis</Button></Tooltip>
        )}
      </div>
      {hint && (hint.pauses || hint.speeds || hint.emphasis || hint.warnings.length) ? (
        <div className="vs-markup" aria-live="polite" data-testid="voice-markup-hint">
          <span>{[hint.pauses && `${hint.pauses} pause${hint.pauses > 1 ? 's' : ''}`, hint.speeds && `${hint.speeds} speed change${hint.speeds > 1 ? 's' : ''}`, hint.emphasis && `${hint.emphasis} emphasis`].filter(Boolean).join(' · ') || 'Markup'} · {hint.plainLength} characters spoken</span>
          {hint.warnings.map((w) => <span key={w} className="vs-markup__warn">{w}</span>)}
        </div>
      ) : null}
      </>
      )}

      <EnginePicker rows={engineRows} choice={controls.engine} engine={engine} kind={voice.kind} onChange={onEngine} />

      <section className="vs-section" aria-labelledby="vs-voice-title">
        <header className="vs-section__head">
          <h3 id="vs-voice-title"><Lbl icon={Mic}>{mode === 'script' && draft.script ? 'Narrator’s voice' : 'Voice'}</Lbl></h3>
          <CastPicker action="Speak as a character" filter={(c) => c.voice?.usable === true} onPick={onCast} />
        </header>
        {mode === 'script' && draft.script && <p className="vs-note vs-note--muted">Reads the lines with no speaker, and every speaker left on “Same as the narrator”. The emotion and settings below apply to the whole cast.</p>}
        <VoicePicker
          engine={engine}
          cloneOnly={needsClone(engine, engineRows)}
          engineLabel={facts.label}
          builtins={builtins}
          library={library}
          languages={languages}
          value={voice}
          onChange={onPick}
          preview={preview}
          loading={list.loading}
          onClone={() => setCloning(true)}
          onProfile={(entry) => setProfiling(entry ? entry.id : '')}
          onBlend={() => setBlending({ editing: null })}
          onEdit={(entry) => (entry.type === 'blend' ? setBlending({ editing: entry }) : setEditing(entry))}
          onDelete={setDeleting}
          locked={incognito ? INCOGNITO_LOCKED : null}
        />
        <p className="vs-note vs-note--muted" data-testid="voice-voice-note">
          {voice.kind === 'clone' ? `A cloned voice speaks with ${facts.label}${controls.engine === 'auto' ? ' (auto)' : ''}.` : voice.kind === 'blend' ? 'Blends are Kokoro voices.' : engine === 'kokoro' ? 'Kokoro speaks this voice itself.' : needsClone(engine, engineRows) ? '' : `${facts.label} does not have Kokoro's voices: it speaks with its own default voice. Clone a voice to choose who speaks.`}
        </p>
        {list.error && <Callout tone="warn">The voice list did not load ({errorText(list.error)}). Built-in voices can still be used by id.</Callout>}
      </section>

      <EmotionPanel controls={controls} onChange={setControls} engine={engine} rows={engineRows} clones={clones} />

      <details className="vs-advanced">
        <summary>Advanced</summary>
        <div className="vs-advanced__body">
          <div className="vs-params">
            {sampling.filter((spec) => spec.engines.includes(engine)).map((spec) => <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={setControls} engine={engine} />)}
          </div>
          <Field label="Seed" htmlFor={seedId} hint={engine === 'kokoro' ? 'Kokoro reads the same way every time; the seed barely matters there.' : 'The same seed and settings give the same take. Empty: a new seed each time.'}>
            <div className="vs-seed">
              <Input id={seedId} type="number" min={0} max={2147483647} value={controls.seed ?? ''} placeholder="random" onChange={(e) => set({ seed: e.target.value === '' ? null : Math.max(0, Math.min(2 ** 31 - 1, Math.trunc(Number(e.target.value)))) })} data-testid="voice-seed" />
              <Button type="button" size="sm" variant="ghost" icon={<Dices size={14} />} onClick={() => set({ seed: randomSeed() })}>Roll</Button>
            </div>
          </Field>
          {engine === 'kokoro' && (
            <Field label="Accent" hint="Pronounce the text as this language does. Default: the voice’s own.">
              <Select<string> value={controls.language} disabled={voice.kind === 'blend'} onChange={(v) => set({ language: v as VoiceControls['language'] })} aria-label="Accent" options={[{ value: '', label: 'The voice’s own' }, ...Object.entries(languages).map(([value, label]) => ({ value, label }))]} />
            </Field>
          )}
          <div className="vs-row2">
            <Field label="Format"><Select<SpeechFormat> value={controls.format} onChange={(format) => set({ format })} options={FORMATS} aria-label="Format" /></Field>
            <Field label="Sample rate"><Select<string> value={String(controls.sampleRate)} onChange={(v) => set({ sampleRate: Number(v) })} aria-label="Sample rate" options={rates.map((r) => ({ value: String(r), label: `${(r / 1000).toLocaleString('en')} kHz${r === 24000 ? ' (native)' : ''}` }))} /></Field>
          </div>
          <Switch checked={controls.normalize} onChange={(normalize) => set({ normalize })} label="Even out the loudness" description="Normalise to a target loudness (EBU R128), handy when takes go into one project." />
          {controls.normalize && <Slider label="Target loudness" value={controls.loudness} min={-30} max={-10} step={1} format={(v) => `${v} LUFS`} onChange={(loudness) => set({ loudness })} />}
          <Switch checked={controls.trim} onChange={(trim) => set({ trim })} label="Trim silence" description="Cut the quiet at the start and the end." />
          <Slider label="Pause between sentences" value={controls.padMs} min={0} max={1500} step={20} format={(v) => `${v} ms`} onChange={(padMs) => set({ padMs })} />
          <Switch checked={controls.markup} onChange={(markup) => set({ markup })} label="Read the markup" description="[pause …], [speed …] and *emphasis*. Off: the text is read exactly as written." />
        </div>
      </details>

      {mode === 'script' ? (
      <div className="st-go">
        {(problem || (tried && scriptProblem)) && <div data-testid="voice-problem"><Callout tone="warn" className="st-go__error">{problem ?? scriptProblem}</Callout></div>}
        {error && <Callout tone="danger" title="The server did not take that" className="st-go__error">{error}</Callout>}
        <Button type="submit" data-testid="voice-script-go" variant="gold" size="lg" block loading={busy} disabled={!canCreate || !!problem} title={canCreate ? undefined : denyReason} icon={<Clapperboard size={17} />} className="st-go__btn">{draft.script ? 'Record the script' : 'Record the narration'}</Button>
        <div className="st-go__est st-go__est--ok" aria-live="polite">
          <span>{summary.lines ? `${summary.parts} part${summary.parts === 1 ? '' : 's'} · ${voiceCount} voice${voiceCount === 1 ? '' : 's'} · ${controls.format.toUpperCase()}` : `${voice.label} · ${facts.label}`}</span>
        </div>
        {!canCreate && <p className="st-go__note">{denyReason}</p>}
      </div>
      ) : (
      <div className="st-go">
        <div className="vs-takes-pick">
          <span id="vs-takes-label">Takes</span>
          <Segmented<string> size="sm" aria-label="How many takes" value={String(takes)} onChange={(v) => setTakes(Number(v))} options={Array.from({ length: MAX_TAKES }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))} />
          <span className="vs-note vs-note--muted">{takes > 1 ? (engine === 'kokoro' ? 'Kokoro takes sound alike' : 'side by side, each with its own seed') : 'one take'}</span>
        </div>
        <Switch
          checked={live && takes === 1}
          disabled={takes > 1}
          onChange={setLive}
          label={<span className="vs-inline" data-testid="voice-live"><Headphones size={14} aria-hidden /> Play as it generates</span>}
          description={takes > 1 ? 'For one take at a time.' : 'Hear the first sentences while the rest is still being spoken. The take is kept as WAV.'}
        />
        {problem && <div data-testid="voice-problem"><Callout tone="warn" className="st-go__error">{problem}</Callout></div>}
        {error && <Callout tone="danger" title="The server did not take that" className="st-go__error">{error}</Callout>}
        <Button type="submit" data-testid="voice-speak" variant="gold" size="lg" block loading={busy} disabled={!canCreate || !!problem} title={canCreate ? undefined : denyReason} icon={<AudioLines size={17} />} className="st-go__btn">{takes > 1 ? `Speak ${takes} takes` : 'Speak it'}</Button>
        <div className="st-go__est st-go__est--ok" aria-live="polite">
          <span>{busy ? `Waiting for the audio${engine === 'kokoro' ? '' : ` (${facts.label} takes a few seconds per sentence)`}.` : `${voice.label} · ${facts.label}${controls.preset ? ` · ${EMOTION_PRESETS.find((p) => p.id === controls.preset)?.label}` : ' · custom'}`}</span>
        </div>
        {!canCreate && <p className="st-go__note">{denyReason}</p>}
      </div>
      )}

      <CloneDialog open={cloning} onClose={() => setCloning(false)} limits={list.data?.limits ?? null} preview={preview} onCreated={(entry) => { refresh(); onPick(pickOf(entry)); }} />
      <ProfileDialog open={profiling !== null} voiceId={profiling || null} onClose={() => setProfiling(null)} preview={preview} locked={incognito ? INCOGNITO_LOCKED : null} onChanged={(id) => { refresh(); if (profiling === '') onPick({ kind: 'clone', id, label: 'New voice' }); }} />
      <BlendDialog open={!!blending} editing={blending?.editing ?? null} onClose={() => setBlending(null)} builtins={builtins} languages={languages} preview={preview} onCreated={(entry) => { refresh(); onPick(pickOf(entry)); }} />
      <EditVoiceDialog entry={editing} onClose={() => setEditing(null)} onSaved={() => refresh()} />
      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} onConfirm={removeVoice} danger confirmLabel="Delete" title={`Delete ${deleting?.name ?? 'this voice'}?`} description="Its sample is removed from the server. Lines already spoken with it stay in the history; the avatar falls back to its built-in voice." />
    </form>
  );
}

