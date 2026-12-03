/**
 * Voice profiles on the desktop: a cloned voice made of many recordings. The recordings dialog lists them with the
 * server's checks (quality, problems, transcript), lets the person keep or drop each one, shows the singing range and
 * the voice model, and runs the guided session (read sentences, talk freely, sing a scale, hold notes, sing a verse)
 * or a plain upload. Every call goes through main (`studio.voiceProfile`, `studio.voiceSampleAdd`,
 * `studio.voiceSampleUpdate`, `studio.voiceSampleRemove`, `studio.voiceSampleAudio`, `studio.voiceTrain`,
 * `studio.voiceModelRemove`, `studio.voiceProfileCreate`, `studio.voiceGuide`); the key stays in main.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, ArrowRight, Brain, CheckCircle2, Mic, Music, Play, Plus, SkipForward, Square, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, Field, IconButton, Input, Select, Skeleton, Spinner, Switch, Tooltip } from '@moonpie/ui';
import type { VoiceGuideStep, VoiceProfile, VoiceSample } from '@moonpie/shared';
import { CLONE_MAX_BYTES, STUDIO_INCOGNITO_OFF_TEXT } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { bytesUrl } from './blobs';
import { DevicePicker, LevelMeter, TakeCheckNote, TakeList, useRecorder } from '@moonpie/ui/studio';
import {
  guideProgress,
  guideSteps,
  modelText,
  notePosition,
  qualityText,
  qualityTone,
  rangeText,
  sampleLabel,
  sampleRequest,
  secondsText,
  sortSamples,
  takeLimit,
  trainBlockReason,
} from './voice-profile-model';
import './voice-profile.css';

type Toast = (tone: 'ok' | 'danger', title: string, body?: string) => void;
type Added = VoiceSample & { warnings: string[] };
const ACCEPT = 'audio/*,.wav,.mp3,.m4a,.ogg,.webm,.flac,.opus,.aac';

let playing: HTMLAudioElement | null = null;
async function playSample(id: string, sample: string): Promise<void> {
  const url = await bytesUrl(`voice-sample:${id}:${sample}`, await call('studio.voiceSampleAudio', { id, sample }));
  playing?.pause();
  playing = new Audio(url);
  await playing.play();
}

/** The checks of one recording: score, problems in plain words, what was heard. */
function SampleChecks({ sample }: { sample: VoiceSample }) {
  const tone = qualityTone(sample);
  return (
    <div className="sd-vprof-checks">
      <Badge size="sm" tone={tone === 'ok' ? 'ok' : tone === 'warn' ? 'warn' : tone === 'bad' ? 'danger' : 'neutral'}>{qualityText(sample)}</Badge>
      {sample.quality?.denoised && <Badge size="sm" tone="info">noise reduced</Badge>}
      {sample.quality?.issues.map((i) => (
        <span key={i.code} className={`sd-vprof-issue is-${i.level}`}>
          <AlertTriangle size={11} aria-hidden /> {i.message}
        </span>
      ))}
      {sample.transcript && <span className="sd-vprof-heard muted small">Heard: “{sample.transcript}”</span>}
    </div>
  );
}

/* ---------------------------------------------------------------- new profile */

/** Name and consent first; the recordings come after, in the recordings dialog. */
export function NewProfileDialog({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (profile: VoiceProfile, singing: boolean) => void }) {
  const [name, setName] = useState('');
  const [language, setLanguage] = useState('English');
  const [consent, setConsent] = useState(false);
  const [singing, setSinging] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), lang: useId() };

  useEffect(() => {
    if (!open) return;
    setName('');
    setLanguage('English');
    setConsent(false);
    setSinging(true);
    setError(null);
  }, [open]);

  const problem = !name.trim() ? 'Give the voice a name.' : !consent ? 'Confirm that you have the right to use this voice.' : null;
  const create = async () => {
    if (problem || busy) return setError(problem);
    setBusy(true);
    setError(null);
    try {
      const profile = await call('studio.voiceProfileCreate', { name: name.trim(), ...(language.trim() ? { language: language.trim() } : {}), consent: true });
      onCreated(profile, singing);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New voice profile"
      description="A voice made of many short recordings: sentences you read, free speech and, if it should sing, a scale, held notes and a verse. More recordings clone more closely."
      width={540}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="gold" loading={busy} onClick={() => void create()} data-testid="voice-profile-create">Start recording</Button>
        </>
      }
    >
      <form className="sd-vclone" onSubmit={(e) => { e.preventDefault(); void create(); }} noValidate>
        <Field label="Name" htmlFor={ids.name}>
          <Input id={ids.name} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Me, Grandad, The narrator…" data-testid="voice-profile-name" />
        </Field>
        <Field label="Language" htmlFor={ids.lang} optional>
          <Input id={ids.lang} value={language} maxLength={40} onChange={(e) => setLanguage(e.target.value)} />
        </Field>
        <Switch checked={singing} onChange={setSinging} label="It should sing too" description="Adds the singing steps (a scale, held notes, a verse) to measure the range and clone the singing voice." />
        <Checkbox checked={consent} onChange={setConsent} label="I have the right to use this voice: it is mine, or its owner agreed to it being cloned." />
        {error && <Callout tone="danger">{error}</Callout>}
      </form>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- guided session */

function GuidedSession({ voiceId, singing, onAdded, onDone }: { voiceId: string; singing: boolean; onAdded: (s: Added) => void; onDone: () => void }) {
  const [steps, setSteps] = useState<VoiceGuideStep[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [done, setDone] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<Added | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const step = steps?.[index] ?? null;
  const rec = useRecorder(takeLimit(step));

  useEffect(() => {
    call('studio.voiceGuide').then((g) => setSteps(guideSteps(g.steps, singing)), (e: unknown) => setLoadError(errorMessage(e)));
  }, [singing]);

  const next = () => {
    if (step) setDone((d) => new Set(d).add(step.id));
    setResult(null);
    setError(null);
    rec.clear();
    if (steps && index + 1 >= steps.length) onDone();
    else setIndex((i) => i + 1);
  };

  const send = async () => {
    const r = rec.recording;
    if (!r || !step || busy) return;
    if (r.blob.size > CLONE_MAX_BYTES) return setError('That recording is too large: keep each take under two minutes.');
    setBusy(true);
    setError(null);
    try {
      const data = new Uint8Array(await r.blob.arrayBuffer());
      const added = await call('studio.voiceSampleAdd', sampleRequest(voiceId, { data, mime: r.blob.type || 'audio/webm', name: r.filename }, { step, source: 'recording' }));
      setResult(added);
      onAdded(added);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return <Callout tone="danger" title="The guide could not be read">{loadError}</Callout>;
  if (!steps || !step) return <Skeleton height={120} radius={10} />;
  const progress = guideProgress(steps, done);

  return (
    <div className="sd-vguide" data-testid="voice-guide">
      <div className="sd-vguide__progress">
        <span className="muted small">Step {index + 1} of {steps.length}</span>
        <div className="sd-vguide__bar" aria-hidden><span style={{ width: `${(100 * progress.done) / progress.total}%` }} /></div>
      </div>
      <h4 className="sd-vguide__title">{step.kind === 'singing' ? <Music size={15} aria-hidden /> : <Mic size={15} aria-hidden />} {step.title}{step.optional ? <span className="muted small"> · optional</span> : null}</h4>
      <p className="sd-vnote">{step.instructions}</p>
      {step.text && <blockquote className="sd-vscript">{step.text.split('\n').map((line) => <p key={line}>{line}</p>)}</blockquote>}
      {!result && (
        <div className="sd-vrecord__bar">
          {rec.state === 'recording' ? (
            <Button type="button" variant="danger" icon={<Square size={14} />} onClick={rec.stop} data-testid="voice-guide-stop">Stop</Button>
          ) : (
            <Button type="button" variant="primary" icon={<Mic size={14} />} loading={rec.state === 'asking'} disabled={busy} onClick={() => void rec.start()} data-testid="voice-guide-record">{rec.recording ? 'Record again' : 'Record'}</Button>
          )}
          <LevelMeter source={rec.meter} className="sd-meter" />
          <span className="sd-vrecord__time">{rec.state === 'recording' ? `${rec.elapsed.toFixed(1)} s` : rec.recording ? `${rec.recording.seconds.toFixed(1)} s` : `about ${step.seconds} s`}</span>
          <DevicePicker kind="audioinput" disabled={rec.state === 'recording' || rec.state === 'asking' || busy} />
        </div>
      )}
      {!result && rec.state === 'done' && <TakeCheckNote check={rec.recording?.check} />}
      {!result && <TakeList takes={rec.takes} current={rec.recording} onPick={rec.pick} disabled={rec.state === 'recording' || busy} />}
      {rec.state === 'denied' && <Callout tone="warn" title="The microphone is blocked">Allow Moon-Pie to use the microphone in your system's privacy settings, or add an uploaded recording instead.</Callout>}
      {rec.state === 'unsupported' && <Callout tone="warn">Recording is not available here. Add an uploaded recording instead.</Callout>}
      {rec.state === 'error' && rec.error && <Callout tone="danger">{rec.error}</Callout>}
      {busy && <p className="sd-vnote sd-vnote--row" role="status"><Spinner size={14} /> Checking the take on the server: noise, level, length, the words and the notes…</p>}
      {result && (
        <div className="sd-vguide__result" data-testid="voice-guide-result">
          <p className="sd-vmade">{result.keep ? <CheckCircle2 size={16} aria-hidden /> : <AlertTriangle size={16} aria-hidden />} {result.keep ? 'Kept' : 'Not kept'} · {secondsText(result.seconds)}</p>
          <SampleChecks sample={result} />
          {result.warnings.map((w) => <Callout key={w} tone="warn">{w}</Callout>)}
        </div>
      )}
      {error && <Callout tone="danger" title="The take was not added">{error}</Callout>}
      <div className="sd-vguide__actions">
        {step.optional && !result && <Button type="button" variant="ghost" icon={<SkipForward size={14} />} onClick={next} data-testid="voice-guide-skip">Skip</Button>}
        {result && <Button type="button" variant="ghost" icon={<Mic size={14} />} onClick={() => { setResult(null); rec.clear(); }}>Record it again</Button>}
        <span className="sd-vlib__spacer" />
        {!result ? (
          <Button type="button" variant="gold" loading={busy} disabled={!rec.recording || rec.state === 'recording'} onClick={() => void send()} data-testid="voice-guide-send">Check and add</Button>
        ) : (
          <Button type="button" variant="gold" icon={<ArrowRight size={14} />} onClick={next} data-testid="voice-guide-next">{index + 1 >= steps.length ? 'Finish' : 'Next step'}</Button>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- one upload */

function AddRecording({ voiceId, onAdded, onDone }: { voiceId: string; onAdded: (s: Added) => void; onDone: () => void }) {
  const [kind, setKind] = useState<VoiceSample['kind']>('speech');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Added | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const send = async () => {
    if (!file || busy) return;
    if (file.size === 0 || file.size > CLONE_MAX_BYTES) return setError(`Choose an audio file of at most ${CLONE_MAX_BYTES / 1024 / 1024} MB.`);
    setBusy(true);
    setError(null);
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const added = await call('studio.voiceSampleAdd', sampleRequest(voiceId, { data, mime: file.type, name: file.name.replace(/[/\\]/g, '_') || 'recording.wav' }, { kind, source: 'upload' }));
      setResult(added);
      onAdded(added);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sd-vguide" data-testid="voice-add-recording">
      <Field label="What is it">
        <Select<VoiceSample['kind']> value={kind} onChange={setKind} aria-label="Speech or singing" options={[{ value: 'speech', label: 'Speech' }, { value: 'singing', label: 'Singing' }]} />
      </Field>
      <div className="sd-vfile">
        <input ref={fileRef} type="file" accept={ACCEPT} className="mp-sr-only" aria-label="Choose an audio file" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); }} />
        <Button type="button" variant="outline" icon={<Upload size={14} />} onClick={() => fileRef.current?.click()}>Choose a file</Button>
        <span className="mp-truncate">{file?.name ?? 'No file chosen'}</span>
      </div>
      <p className="sd-vnote muted">One person, no music. Several short recordings (5 s to 2 min each) work better than one long one.</p>
      {busy && <p className="sd-vnote sd-vnote--row" role="status"><Spinner size={14} /> Checking the recording on the server…</p>}
      {result && <SampleChecks sample={result} />}
      {result?.warnings.map((w) => <Callout key={w} tone="warn">{w}</Callout>)}
      {error && <Callout tone="danger" title="The recording was not added">{error}</Callout>}
      <div className="sd-vguide__actions">
        <Button type="button" variant="ghost" onClick={onDone}>Back</Button>
        <span className="sd-vlib__spacer" />
        <Button type="button" variant="gold" loading={busy} disabled={!file} onClick={() => void send()} data-testid="voice-add-send">Check and add</Button>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- the recordings dialog */

export interface VoiceProfileDialogProps {
  /** The cloned voice whose recordings are shown (null: closed). */
  voice: { id: string; name: string } | null;
  /** Open straight into the guided session (a new profile), with or without the singing steps. */
  guided?: { singing: boolean } | null;
  incognito: boolean;
  toast: Toast;
  onClose: () => void;
  /** Recordings changed: the voice list (seconds, profile summary) should be read again. */
  onChanged: () => void;
}

export function VoiceProfileDialog({ voice, guided = null, incognito, toast, onClose, onChanged }: VoiceProfileDialogProps) {
  const [profile, setProfile] = useState<VoiceProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<'list' | 'guided' | 'add'>('list');
  const [singing, setSinging] = useState(true);
  const [working, setWorking] = useState<string | null>(null);
  const id = voice?.id ?? null;

  const load = useCallback(async () => {
    if (!id) return;
    try {
      setProfile(await call('studio.voiceProfile', { id }));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [id]);

  useEffect(() => {
    setProfile(null);
    setError(null);
    setView(guided ? 'guided' : 'list');
    setSinging(guided?.singing ?? true);
    void load();
  }, [id, guided, load]);

  // While a voice model trains, look again every few seconds.
  useEffect(() => {
    if (profile?.model.state !== 'training') return;
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [profile?.model.state, load]);

  const added = () => {
    void load();
    onChanged();
  };

  const act = async (key: string, run: () => Promise<unknown>, okTitle?: string) => {
    setWorking(key);
    try {
      await run();
      if (okTitle) toast('ok', okTitle);
      await load();
      onChanged();
    } catch (e) {
      toast('danger', 'That did not work', errorMessage(e));
    } finally {
      setWorking(null);
    }
  };

  if (!voice) return null;
  const blocked = profile ? trainBlockReason(profile, incognito) : 'Loading…';
  const range = profile?.range ?? null;

  return (
    <Dialog open={!!voice} onClose={onClose} title={`Recordings of ${voice.name}`} width={720} footer={<Button variant="primary" onClick={onClose}>Done</Button>}>
      {error && <Callout tone="danger" title="The recordings could not be read">{error}</Callout>}
      {view === 'guided' && id ? (
        <GuidedSession voiceId={id} singing={singing} onAdded={added} onDone={() => setView('list')} />
      ) : view === 'add' && id ? (
        <AddRecording voiceId={id} onAdded={added} onDone={() => setView('list')} />
      ) : !profile ? (
        !error && <Skeleton height={160} radius={10} />
      ) : (
        <div className="sd-vprof" data-testid="voice-profile">
          <div className="sd-vprof__summary">
            <span><Mic size={13} aria-hidden /> Speech {secondsText(profile.speech_seconds)} · <b>{profile.readiness.speech}</b></span>
            <span><Music size={13} aria-hidden /> Singing {secondsText(profile.singing_seconds)} · <b>{profile.readiness.singing.replace('_', ' ')}</b></span>
            <span className="sd-vlib__spacer" />
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'Read sentences, talk, sing a scale, hold notes and sing a verse'}>
              <Button size="sm" variant="gold" icon={<Mic size={13} />} disabled={incognito} onClick={() => setView('guided')} data-testid="voice-profile-guided">Guided recording</Button>
            </Tooltip>
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'Upload a recording of speech or singing'}>
              <Button size="sm" variant="outline" icon={<Plus size={13} />} disabled={incognito} onClick={() => setView('add')} data-testid="voice-profile-add">Add recording</Button>
            </Tooltip>
          </div>
          {view === 'list' && (
            <label className="sd-vprof__sing small muted">
              <input type="checkbox" checked={singing} onChange={(e) => setSinging(e.target.checked)} /> Include the singing steps in the guided recording
            </label>
          )}
          {profile.readiness.advice.map((a) => <Callout key={a} tone="info">{a}</Callout>)}

          <section className="sd-vprof__range" aria-label="Singing range">
            <h4><Music size={14} aria-hidden /> Singing range</h4>
            <p className="sd-vnote" data-testid="voice-profile-range">{rangeText(range)}</p>
            {range && (
              <div className="sd-vprof__keys" aria-hidden>
                <span className="sd-vprof__full" style={{ left: `${100 * notePosition(range.lowest_midi)}%`, width: `${100 * (notePosition(range.highest_midi) - notePosition(range.lowest_midi))}%` }} />
                <span className="sd-vprof__comfy" style={{ left: `${100 * notePosition(range.tessitura_low_midi)}%`, width: `${100 * (notePosition(range.tessitura_high_midi) - notePosition(range.tessitura_low_midi))}%` }} />
                <span className="sd-vprof__c" style={{ left: `${100 * notePosition(60)}%` }}>C4</span>
              </div>
            )}
          </section>

          <section className="sd-vprof__model" aria-label="Voice model">
            <h4><Brain size={14} aria-hidden /> Voice model {profile.model.state === 'training' && <Spinner size={12} />}</h4>
            <p className="sd-vnote" data-testid="voice-profile-model">{modelText(profile.model)}</p>
            <div className="sd-vguide__actions">
              <Tooltip content={blocked ?? 'Fine-tune a model on the kept recordings (a few minutes on the server GPU)'}>
                <Button size="sm" variant="outline" icon={<Brain size={13} />} disabled={!!blocked} loading={working === 'train'} onClick={() => void act('train', () => call('studio.voiceTrain', { id: voice.id, steps: 'auto' }), 'Training started')} data-testid="voice-profile-train">
                  {profile.model.state === 'ready' ? 'Train again' : 'Train a voice model'}
                </Button>
              </Tooltip>
              {(profile.model.state === 'ready' || profile.model.state === 'failed') && (
                <Button size="sm" variant="ghost" disabled={incognito} loading={working === 'forget'} onClick={() => void act('forget', () => call('studio.voiceModelRemove', { id: voice.id }), 'Voice model forgotten')}>Forget the model</Button>
              )}
            </div>
            {blocked && profile.model.state !== 'training' && <p className="sd-vnote muted small">{blocked}</p>}
          </section>

          <ul className="sd-vprof__samples" data-testid="voice-profile-samples">
            {!profile.samples.length && <li className="sd-vnote muted">No recordings yet: start the guided recording.</li>}
            {sortSamples(profile.samples).map((s) => {
              const legacy = s.id === 'legacy';
              return (
                <li key={s.id} className={`sd-vprof__sample${s.keep ? '' : ' is-dropped'}`} data-testid={`voice-sample-${s.id}`}>
                  <div className="sd-vprof__sample-head">
                    <b>{sampleLabel(s)}</b>
                    <span className="sd-vlib__spacer" />
                    <Checkbox checked={s.keep} disabled={incognito || legacy || working === s.id} onChange={(keep) => void act(s.id, () => call('studio.voiceSampleUpdate', { id: voice.id, sample: s.id, keep }))} label="Keep" />
                    {!legacy && (
                      <>
                        <IconButton size="sm" variant="ghost" label="Play" onClick={() => void playSample(voice.id, s.id).catch((e: unknown) => toast('danger', 'The recording did not play', errorMessage(e)))}><Play size={13} /></IconButton>
                        <IconButton size="sm" variant="ghost" label={incognito ? 'Deleting is off while incognito' : 'Delete this recording'} disabled={incognito || working === s.id} onClick={() => void act(s.id, () => call('studio.voiceSampleRemove', { id: voice.id, sample: s.id }), 'Recording deleted')}><Trash2 size={13} /></IconButton>
                      </>
                    )}
                  </div>
                  <SampleChecks sample={s} />
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Dialog>
  );
}
