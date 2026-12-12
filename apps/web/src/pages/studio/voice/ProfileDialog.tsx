import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { BrainCircuit, CheckCircle2, ChevronRight, MessageSquareText, Mic, Music2, Pause, Play, RotateCcw, ScrollText, SkipForward, Square, Trash2, Upload, Wand2 } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, Field, IconButton, Input, Segmented, Select, Spinner, Switch, Tabs, Tooltip, tabPanelProps, useConfirm } from '@moonpie/ui';
import { VOICE_GUIDE } from '@moonpie/shared';
import type { VoiceGuideStep, VoiceProfile, VoiceSample, VoiceSampleKind, VoiceScriptStyle } from '@moonpie/shared';
import { api, useQuery } from '../../../api';
import { errorText } from '../util';
import { CLONE_ACCEPT, useRecorder, LevelMeter, DevicePicker, TakeCheckNote, TakeList, type Recording } from '@moonpie/ui/studio';
import type { Preview } from './preview';
import { READINESS_LABELS, guideSteps, keyboard, nextStep, rangeSummary, scoreText, scoreTone, scriptSteps, seconds, speechTrainBlocker, stepMaxSeconds, taskLabel, trainBlocker } from './profile-model';

type Tab = 'guided' | 'recordings' | 'file';

/**
 * A voice profile (docs/VOICE-PROFILES.md): many recordings of one voice, each checked; a guided session (read, talk,
 * sing a scale, hold notes, sing a verse); the singing range; and the voice model trained on the recordings.
 * `voiceId` null with `open`: make a new profile first (name and consent).
 */
export function ProfileDialog({ open, voiceId, onClose, onChanged, preview, locked = null }: { open: boolean; voiceId: string | null; onClose: () => void; onChanged: (id: string) => void; preview: Preview; locked?: string | null }) {
  const [id, setId] = useState<string | null>(voiceId);
  useEffect(() => {
    if (open) setId(voiceId);
  }, [open, voiceId]);
  return (
    <Dialog open={open} onClose={onClose} title={id ? 'Voice profile' : 'New voice profile'} description={id ? undefined : 'Record several takes of one voice: speech, and singing if you want songs in it. Every recording is checked, and the best ones are used together.'} width={760} className="vs-dialog vs-profile-dialog">
      {open && (id ? <ProfileView id={id} preview={preview} locked={locked} onChanged={() => onChanged(id)} /> : <CreateProfile locked={locked} onMade={(made) => { setId(made); onChanged(made); }} />)}
    </Dialog>
  );
}

function CreateProfile({ onMade, locked }: { onMade: (id: string) => void; locked: string | null }) {
  const [name, setName] = useState('');
  const [language, setLanguage] = useState('English');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), lang: useId() };
  const make = async () => {
    if (!name.trim()) return setError('Give the voice a name.');
    if (!consent) return setError('Confirm that you have the right to use this voice.');
    setBusy(true);
    setError(null);
    try {
      const made = await api.studio.voices.profiles.create({ name: name.trim(), language: language.trim(), consent: true });
      onMade(made.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="vs-clone" onSubmit={(e) => { e.preventDefault(); void make(); }} noValidate data-testid="voice-profile-create">
      <Field label="Name" htmlFor={ids.name}><Input id={ids.name} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Me, Grandad, Lead singer…" data-testid="voice-profile-name" /></Field>
      <Field label="Language" htmlFor={ids.lang} optional><Input id={ids.lang} value={language} maxLength={40} onChange={(e) => setLanguage(e.target.value)} /></Field>
      <Checkbox checked={consent} onChange={setConsent} label="I have the right to use this voice: it is mine, or its owner agreed to it being cloned." />
      {locked && <p className="st-incognito-locked">{locked}</p>}
      {error && <Callout tone="danger">{error}</Callout>}
      <Button type="submit" variant="gold" loading={busy} disabled={!!locked} data-testid="voice-profile-make">Start the profile</Button>
    </form>
  );
}

function RangeCard({ profile }: { profile: VoiceProfile }) {
  const keys = useMemo(() => keyboard(profile.range), [profile.range]);
  return (
    <section className="vs-range" aria-label="Singing range" data-testid="voice-profile-range">
      <div className="vs-range__head">
        <Music2 size={15} aria-hidden />
        <b>Singing range</b>
        <span className="mp-truncate">{rangeSummary(profile.range)}</span>
      </div>
      <div className="vs-keys" role="img" aria-label={rangeSummary(profile.range)}>
        {keys.map((k) => (
          <span key={k.midi} className={`vs-key${k.black ? ' is-black' : ''}${k.range ? ' is-range' : ''}${k.comfort ? ' is-comfort' : ''}`} style={{ ['--heat' as string]: k.heat }} title={k.label ?? undefined}>
            {k.label && <i>{k.label}</i>}
          </span>
        ))}
      </div>
      {profile.range?.estimated && <p className="vs-note vs-note--muted">Guessed from your speaking voice. Sing the scale and a verse for a measured range.</p>}
    </section>
  );
}

function ModelCard({ profile, onTrain, onForget, busy }: { profile: VoiceProfile; onTrain: () => void; onForget: () => void; busy: boolean }) {
  const m = profile.model;
  const blocker = trainBlocker(profile);
  return (
    <section className="vs-model" aria-label="Voice model" data-testid="voice-profile-model">
      <div className="vs-range__head"><BrainCircuit size={15} aria-hidden /><b>Voice model</b>
        <Badge size="sm" tone={m.state === 'ready' ? 'ok' : m.state === 'failed' ? 'danger' : m.state === 'training' ? 'info' : 'neutral'}>{m.state === 'none' ? 'not trained' : m.state}</Badge>
      </div>
      <p className="vs-note">
        {m.state === 'ready'
          ? `Trained on ${m.samples ?? '?'} recordings (${Math.round(m.audio_seconds ?? 0)} s, ${m.steps ?? '?'} steps). Songs sung in this voice use it.${m.stale ? ' Recordings changed since: train again to include them.' : ''}`
          : m.state === 'training'
            ? 'Training on the GPU: about a minute per minute of recordings. You can close this window.'
            : 'A model trained on your recordings makes songs sung in this voice match it more closely (a few minutes on one GPU).'}
      </p>
      {m.error && m.state !== 'training' && <Callout tone="warn">{m.error}</Callout>}
      <div className="vs-row-buttons">
        <Tooltip content={blocker ?? 'Train on the kept recordings'}>
          <span><Button size="sm" variant="primary" icon={<Wand2 size={14} />} loading={busy || m.state === 'training'} disabled={!!blocker} onClick={onTrain} data-testid="voice-profile-train">{m.state === 'ready' ? 'Train again' : 'Train a voice model'}</Button></span>
        </Tooltip>
        {m.state === 'ready' && <Button size="sm" variant="ghost" onClick={onForget}>Forget the model</Button>}
      </div>
    </section>
  );
}

/** The speech model: a small adapter on Chatterbox trained on the kept speech, so speaking sounds more like the person. */
function SpeechModelCard({ profile, onTrain, onForget, busy }: { profile: VoiceProfile; onTrain: () => void; onForget: () => void; busy: boolean }) {
  const m = profile.speech_model;
  if (!m) return null;
  const blocker = speechTrainBlocker(profile);
  return (
    <section className="vs-model" aria-label="Speech model" data-testid="voice-profile-speech-model">
      <div className="vs-range__head"><MessageSquareText size={15} aria-hidden /><b>Speech model</b>
        <Badge size="sm" tone={m.state === 'ready' ? 'ok' : m.state === 'failed' ? 'danger' : m.state === 'training' ? 'info' : 'neutral'}>{m.state === 'none' ? 'not trained' : m.state}</Badge>
      </div>
      <p className="vs-note">
        {m.state === 'ready'
          ? `Trained on ${m.samples ?? '?'} pieces of speech (${Math.round(m.audio_seconds ?? 0)} s, ${m.steps ?? '?'} steps). Speech in this voice (Chatterbox, English) uses it.${m.stale ? ' Recordings changed since: train again to include them.' : ''}`
          : m.state === 'training'
            ? 'Training on the GPU: about two minutes per minute of speech. You can close this window.'
            : 'Learns how this person talks (rhythm, accent, delivery) beyond what cloning catches. Best with 2 to 5 minutes of read speech: the guided session can write a script.'}
      </p>
      {m.error && m.state !== 'training' && <Callout tone="warn">{m.error}</Callout>}
      <div className="vs-row-buttons">
        <Tooltip content={blocker ?? 'Train on the kept speech'}>
          <span><Button size="sm" variant="primary" icon={<Wand2 size={14} />} loading={busy || m.state === 'training'} disabled={!!blocker} onClick={onTrain} data-testid="voice-profile-train-speech">{m.state === 'ready' ? 'Train again' : 'Train a speech model'}</Button></span>
        </Tooltip>
        {m.state === 'ready' && <Button size="sm" variant="ghost" onClick={onForget}>Forget the model</Button>}
      </div>
    </section>
  );
}

function SampleRow({ sample, voiceId, preview, onKeep, onDelete, busy }: { sample: VoiceSample; voiceId: string; preview: Preview; onKeep: (keep: boolean) => void; onDelete: () => void; busy: boolean }) {
  const playId = `sample-${sample.id}`;
  const on = preview.playing === playId;
  const issue = sample.quality?.issues[0];
  return (
    <li className={`vs-sample${sample.keep ? '' : ' is-dropped'}`} data-testid="voice-profile-sample" data-sample-id={sample.id}>
      <IconButton size="sm" variant="ghost" label={`${on ? 'Stop' : 'Play'} ${taskLabel(sample)}`} onClick={() => void preview.play(playId, sample.id === 'legacy' ? api.studio.voices.urls.sample(voiceId) : api.studio.voices.profiles.sampleUrl(voiceId, sample.id))}>
        {preview.loading === playId ? <Spinner size={14} /> : on ? <Pause size={14} /> : <Play size={14} />}
      </IconButton>
      <div className="vs-sample__main">
        <div className="vs-sample__title">
          {sample.kind === 'singing' ? <Music2 size={13} aria-label="Singing" /> : <Mic size={13} aria-label="Speech" />}
          <b>{taskLabel(sample)}</b>
          <span className="mp-num">{seconds(sample.seconds)}</span>
          <Badge size="sm" tone={scoreTone(sample)}>{scoreText(sample)}</Badge>
          {sample.pitch && <span className="vs-note--muted mp-num">{Math.round(sample.pitch.median_hz)} Hz</span>}
        </div>
        {sample.transcript && <p className="vs-sample__text mp-truncate">“{sample.transcript}”</p>}
        {issue && <p className={`vs-sample__issue is-${issue.level}`}>{issue.message}</p>}
      </div>
      <Switch checked={sample.keep} disabled={busy || sample.id === 'legacy'} onChange={onKeep} label={<span className="mp-sr-only">Keep</span>} aria-label="Keep this recording" />
      {sample.id !== 'legacy' && <IconButton size="sm" variant="ghost" label="Delete this recording" onClick={onDelete} disabled={busy}><Trash2 size={14} /></IconButton>}
    </li>
  );
}

function Guided({ voiceId, preview, onAdded, locked }: { voiceId: string; preview: Preview; onAdded: () => void; locked: string | null }) {
  const [singing, setSinging] = useState(true);
  const [script, setScript] = useState<VoiceGuideStep[]>([]);
  const steps = useMemo(() => [...guideSteps(singing), ...script], [singing, script]);
  const [done, setDone] = useState<Map<string, VoiceSample & { warnings: string[] }>>(new Map());
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [index, setIndex] = useState(0);
  const step: VoiceGuideStep | undefined = steps[index];
  const rec = useRecorder(step ? stepMaxSeconds(step) : 60);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const uploaded = useRef<Blob | null>(null);
  /** A take the local check flagged (clipping, silent) waits for "Send anyway" instead of going up at once (UI-F07). */
  const [held, setHeld] = useState<Blob | null>(null);
  const result = step ? done.get(step.id) : undefined;

  // A finished recording is sent at once, so the person hears about a problem before moving on.
  const send = (take: Recording, force = false) => {
    if (!step || uploaded.current === take.blob) return;
    const bad = take.check?.verdict === 'clipping' || take.check?.verdict === 'silent';
    if (bad && !force) {
      setHeld(take.blob);
      return;
    }
    setHeld(null);
    uploaded.current = take.blob;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const previous = done.get(step.id);
        if (previous) await api.studio.voices.profiles.removeSample(voiceId, previous.id).catch(() => undefined);
        const made = await api.studio.voices.profiles.addSample(voiceId, { file: take.blob, filename: take.filename, kind: step.kind, task: step.task, expected_text: step.task === 'read' ? step.text : null, source: 'recording' });
        setDone((d) => new Map(d).set(step.id, made));
        onAdded();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setBusy(false);
      }
    })();
  };
  useEffect(() => {
    setHeld(null);
    if (rec.recording) send(rec.recording);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec.recording]);

  const go = (to: number) => {
    rec.clear();
    setHeld(null);
    uploaded.current = null;
    setError(null);
    setIndex(to);
  };
  // While a take is recording or being sent, the step stays put: the take belongs to this step.
  const holding = rec.state === 'recording' || rec.state === 'asking' || busy;
  const finished = index >= steps.length;
  const handled = new Set([...done.keys(), ...skipped]);
  return (
    <div className="vs-guided" data-testid="voice-profile-guided">
      <div className="vs-guided__top">
        <Switch checked={singing} disabled={holding} onChange={(v) => { setSinging(v); go(nextStep(guideSteps(v), handled)); }} label="Include singing" description="A scale, held notes and a verse: for songs in this voice and a measured range." />
        <span className="vs-note--muted mp-num" aria-live="polite">{Math.min(index + 1, steps.length)} / {steps.length}</span>
      </div>
      <ScriptWriter disabled={holding} has={script.length > 0} onScript={(made) => {
        setScript(made);
        const at = guideSteps(singing).length;
        if (made.length) go(at);
      }} />
      <ol className="vs-steps" aria-label="Steps">
        {steps.map((s, i) => (
          <li key={s.id} className={`${i === index ? 'is-on' : ''}${done.has(s.id) ? ' is-done' : ''}${skipped.has(s.id) ? ' is-skipped' : ''}`}>
            <button type="button" disabled={holding && i !== index} onClick={() => go(i)} aria-current={i === index ? 'step' : undefined} title={s.title}>{done.has(s.id) ? <CheckCircle2 size={12} aria-hidden /> : i + 1}</button>
          </li>
        ))}
      </ol>
      {finished || !step ? (
        <Callout tone="ok" title="Session done">{done.size} recording{done.size === 1 ? '' : 's'} added. Check them under Recordings; you can come back and add more any time.</Callout>
      ) : (
        <div className="vs-step">
          <h4>{step.kind === 'singing' ? <Music2 size={15} aria-hidden /> : <Mic size={15} aria-hidden />} {step.title}{step.optional ? <Badge size="sm" tone="neutral">optional</Badge> : null}</h4>
          <p className="vs-note">{step.instructions}</p>
          {step.text && <blockquote className="vs-script">{step.text.split('\n').map((line) => <p key={line}>{line}</p>)}</blockquote>}
          <div className="vs-record__bar">
            {rec.state === 'recording' ? (
              <Button type="button" variant="danger" icon={<Square size={14} />} onClick={rec.stop} data-testid="voice-profile-stop">Stop</Button>
            ) : (
              <Button type="button" variant="primary" icon={result ? <RotateCcw size={14} /> : <Mic size={14} />} loading={rec.state === 'asking'} disabled={busy || !!locked} onClick={() => void rec.start()} data-testid="voice-profile-record">{result ? 'Record again' : 'Record'}</Button>
            )}
            <LevelMeter source={rec.meter} />
            <span className="mp-num vs-record__time">{rec.state === 'recording' ? `${rec.elapsed.toFixed(1)} s` : `about ${step.seconds} s`}</span>
            <DevicePicker kind="audioinput" disabled={holding} />
          </div>
          {rec.state === 'done' && <TakeCheckNote check={rec.recording?.check} />}
          {held && rec.recording?.blob === held && (
            <div className="vs-row-buttons" data-testid="voice-profile-held">
              <span className="vs-note vs-note--muted">Not sent yet.</span>
              <Button size="sm" variant="outline" onClick={() => rec.recording && send(rec.recording, true)}>Send anyway</Button>
            </div>
          )}
          <TakeList takes={rec.takes} current={rec.recording} onPick={rec.pick} disabled={holding} />
          {busy && <p className="vs-note vs-note--row" role="status"><Spinner size={14} /> Checking: noise, clipping, length, words and pitch…</p>}
          {result && !busy && (
            <div className="vs-step__result" data-testid="voice-profile-step-result">
              <Badge tone={scoreTone(result)}>{scoreText(result)}</Badge>
              <span>{seconds(result.seconds)}{result.pitch ? ` · ${Math.round(result.pitch.median_hz)} Hz` : ''}{result.transcript ? ` · “${result.transcript.slice(0, 80)}”` : ''}</span>
              {result.quality?.issues.map((i) => <Callout key={i.code} tone={i.level === 'bad' ? 'danger' : 'warn'}>{i.message}</Callout>)}
              {result.warnings.filter((w) => w.startsWith('The voice worker')).map((w) => <Callout key={w} tone="info">{w}</Callout>)}
              <Button size="sm" variant="ghost" icon={<Play size={13} />} onClick={() => void preview.play(`step-${result.id}`, api.studio.voices.profiles.sampleUrl(voiceId, result.id))}>Listen to the cleaned take</Button>
            </div>
          )}
          {rec.state === 'denied' && <Callout tone="warn" title="The microphone is blocked">Allow the microphone for this site, or add recordings as files.</Callout>}
          {rec.state === 'unsupported' && <Callout tone="warn" title="Recording is not available here">Recording needs HTTPS or localhost. Add recordings as files instead.</Callout>}
          {(rec.error || error) && <Callout tone="danger">{error ?? rec.error}</Callout>}
          <div className="vs-row-buttons">
            {step.optional && !result && <Button size="sm" variant="ghost" icon={<SkipForward size={14} />} disabled={holding} onClick={() => { setSkipped((s) => new Set(s).add(step.id)); go(index + 1); }}>Skip</Button>}
            <Button size="sm" variant={result ? 'gold' : 'outline'} icon={<ChevronRight size={14} />} disabled={holding || (!result && !step.optional)} onClick={() => go(index + 1)} data-testid="voice-profile-next">Next</Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Asks the chat model for a reading script (more read speech for the speech model), added as extra steps. */
function ScriptWriter({ disabled, has, onScript }: { disabled: boolean; has: boolean; onScript: (steps: VoiceGuideStep[]) => void }) {
  const [minutes, setMinutes] = useState('5');
  const [style, setStyle] = useState<VoiceScriptStyle>('mixed');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<string | null>(null);
  const write = async () => {
    setBusy(true);
    setError(null);
    try {
      const script = await api.studio.voices.profiles.script({ minutes: Number(minutes), style });
      const steps = scriptSteps(script);
      setMade(`${script.lines.length} lines (about ${Math.round(script.seconds / 60)} min), written by ${script.model}, added as ${steps.length} steps.`);
      onScript(steps);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="vs-row-buttons" data-testid="voice-profile-script">
      <Select<string> aria-label="Script length" size="sm" value={minutes} onChange={setMinutes} options={['3', '5', '10', '15'].map((m) => ({ value: m, label: `${m} min` }))} disabled={disabled || busy} />
      <Select<VoiceScriptStyle> aria-label="Script style" size="sm" value={style} onChange={setStyle} options={[{ value: 'mixed', label: 'Mixed' }, { value: 'conversation', label: 'Conversation' }, { value: 'narration', label: 'Narration' }, { value: 'expressive', label: 'Expressive' }]} disabled={disabled || busy} />
      <Button size="sm" variant="outline" icon={<ScrollText size={14} />} loading={busy} disabled={disabled} onClick={() => void write()}>{has ? 'Write a new script' : 'Write a reading script'}</Button>
      {made && <span className="vs-note vs-note--muted">{made}</span>}
      {error && <Callout tone="danger">{error}</Callout>}
    </div>
  );
}

function AddFile({ voiceId, onAdded, locked }: { voiceId: string; onAdded: () => void; locked: string | null }) {
  const [kind, setKind] = useState<VoiceSampleKind>('speech');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ tone: 'ok' | 'warn' | 'danger'; text: string } | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    setNote(null);
    let added = 0;
    const problems: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const made = await api.studio.voices.profiles.addSample(voiceId, { file, filename: file.name, kind, task: 'upload', source: 'upload' });
        added += 1;
        problems.push(...made.warnings.map((w) => `${file.name}: ${w}`));
      } catch (e) {
        problems.push(`${file.name}: ${errorText(e)}`);
      }
    }
    setBusy(false);
    if (ref.current) ref.current.value = '';
    onAdded();
    setNote({ tone: problems.length ? (added ? 'warn' : 'danger') : 'ok', text: `${added} added.${problems.length ? ` ${problems.join(' ')}` : ''}` });
  };
  return (
    <div className="vs-clone" data-testid="voice-profile-file">
      <Segmented<VoiceSampleKind> aria-label="What the recordings hold" value={kind} onChange={setKind} options={[{ value: 'speech', label: 'Speech', icon: <Mic size={14} /> }, { value: 'singing', label: 'Singing', icon: <Music2 size={14} /> }]} />
      <p className="vs-note">{kind === 'speech' ? 'Clear speech of this one person: interviews, voice notes, audiobook chapters. Several files of 5 to 60 s work best.' : 'This person singing alone (no band; use the stem splitter first for a song). Scales, held notes and verses all help.'} WAV, MP3, M4A, OGG, WebM or FLAC, up to 40 MB each.</p>
      <input ref={ref} type="file" multiple accept={CLONE_ACCEPT} className="mp-sr-only" aria-label="Choose audio files" onChange={(e) => void send(e.target.files)} data-testid="voice-profile-file-input" />
      <Button variant="outline" icon={<Upload size={14} />} loading={busy} disabled={!!locked} onClick={() => ref.current?.click()}>Choose files</Button>
      {note && <Callout tone={note.tone}>{note.text}</Callout>}
    </div>
  );
}

function ProfileView({ id, preview, onChanged, locked }: { id: string; preview: Preview; onChanged: () => void; locked: string | null }) {
  const query = useQuery<VoiceProfile>(`voice-profile-${id}`, (signal) => api.studio.voices.profiles.get(id, { signal }));
  const profile = query.data;
  const [tab, setTab] = useState<Tab>('recordings');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = useConfirm();
  useEffect(() => {
    if (profile && !profile.samples.length) setTab('guided');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile?.id]);
  // While a model trains, look again every few seconds.
  useEffect(() => {
    if (profile?.model.state !== 'training') return undefined;
    const timer = window.setInterval(() => query.refetch(), 5000);
    return () => window.clearInterval(timer);
  }, [profile?.model.state, query]);
  const changed = () => {
    query.refetch();
    onChanged();
  };
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      changed();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  if (!profile) return query.error ? <Callout tone="danger">{errorText(query.error)}</Callout> : <div className="vs-picker__empty"><Spinner size={18} /> Loading the profile…</div>;
  return (
    <div className="vs-profile" data-testid="voice-profile">
      <div className="vs-profile__stats">
        <h3 className="mp-truncate">{profile.name}</h3>
        <span><Mic size={13} aria-hidden /> {seconds(profile.speech_seconds)} speech · <b>{READINESS_LABELS[profile.readiness.speech]}</b></span>
        <span><Music2 size={13} aria-hidden /> {seconds(profile.singing_seconds)} singing · <b>{READINESS_LABELS[profile.readiness.singing]}</b></span>
      </div>
      {profile.readiness.advice.slice(0, 2).map((a) => <p key={a} className="vs-note vs-note--muted">{a}</p>)}
      <div className="vs-profile__cards">
        <RangeCard profile={profile} />
        <ModelCard profile={profile} busy={busy} onTrain={() => void act(() => api.studio.voices.profiles.train(id))} onForget={async () => {
          if (await confirm({ title: 'Forget the trained model?', description: 'The voice goes back to cloning from the recordings. Training it again takes a GPU for a while.', confirmLabel: 'Forget the model', danger: true })) void act(() => api.studio.voices.profiles.removeModel(id));
        }} />
        <SpeechModelCard profile={profile} busy={busy} onTrain={() => void act(() => api.studio.voices.profiles.train(id, { target: 'speech' }))} onForget={async () => {
          if (await confirm({ title: 'Forget the speech model?', description: 'Speech in this voice goes back to cloning from the recordings.', confirmLabel: 'Forget the model', danger: true })) void act(() => api.studio.voices.profiles.removeModel(id, 'speech'));
        }} />
      </div>
      {error && <Callout tone="danger">{error}</Callout>}
      <Tabs<Tab> id="vs-profile" aria-label="Recordings" value={tab} onChange={setTab} tabs={[{ id: 'recordings', label: 'Recordings', count: profile.samples.length }, { id: 'guided', label: 'Guided session' }, { id: 'file', label: 'Add files' }]} />
      <div {...tabPanelProps('vs-profile', tab)}>
        {tab === 'recordings' && (profile.samples.length ? (
          <ul className="vs-samples" aria-label="Recordings">
            {profile.samples.map((s) => <SampleRow key={s.id} sample={s} voiceId={id} preview={preview} busy={busy} onKeep={(keep) => void act(() => api.studio.voices.profiles.updateSample(id, s.id, { keep }))} onDelete={async () => {
              if (await confirm({ title: 'Delete this recording?', description: `${Math.round(s.seconds)} s of ${s.kind} is deleted from the server. To leave it out but keep it, turn it off instead.`, confirmLabel: 'Delete', danger: true })) void act(() => api.studio.voices.profiles.removeSample(id, s.id));
            }} />)}
          </ul>
        ) : <p className="vs-note">No recordings yet: start the guided session, or add files.</p>)}
        {tab === 'guided' && <Guided voiceId={id} preview={preview} onAdded={changed} locked={locked} />}
        {tab === 'file' && <AddFile voiceId={id} onAdded={changed} locked={locked} />}
      </div>
      <p className="vs-note vs-note--muted">The best speech recordings are used together for speaking ({VOICE_GUIDE.filter((s) => s.kind === 'speech').length} guided steps), the best singing for songs. Turn a recording off to leave it out.</p>
    </div>
  );
}
