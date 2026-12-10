import { useCallback, useEffect, useMemo, useState } from 'react';
import { AudioLines, Download, ImagePlus, Sparkles, Square, Trash2, Wand2 } from 'lucide-react';
import {
  IMAGE_LORA_KINDS, IMAGE_LORA_KIND_INFO, autoImageLoraSteps, estimateImageLora, triggerFromName,
  type Dataset, type ImageLora, type ImageLoraKind, type ImageLoraRequest, type VoiceLibraryEntry,
} from '@moonpie/shared';
import { Badge, Button, Callout, EmptyState, Field, Input, Segmented, Select, Switch, Textarea } from '../components/core';
import { SectionHeader } from '../visual/SectionHeader';
import { isImageDataset } from './library/lib';
import type { TrainingHost } from './model';

const STATE_TONE: Record<ImageLora['state'], 'ok' | 'danger' | 'info' | 'neutral' | 'warn'> = {
  queued: 'neutral', preparing: 'info', running: 'info', succeeded: 'ok', failed: 'danger', cancelled: 'warn',
};
const active = (l: ImageLora): boolean => l.state === 'queued' || l.state === 'preparing' || l.state === 'running';
const minutes = (s: number | null): string => (s === null ? '' : s < 90 ? `${Math.max(1, Math.round(s))} s` : `${Math.round(s / 60)} min`);

/**
 * Voices & images (docs/TRAINING.md "Image LoRAs", docs/VOICE-PROFILES.md "Speech voice models"): image LoRAs for
 * FLUX.2 Klein trained from the Dataset Library's image sets, and per-voice speech and singing models. Neither is an
 * LLM run, so they live on their own tab. The chat model is the teacher: it rewrites captions and writes preview
 * prompts here, and reading scripts in the Voice studio's guided recorder.
 */
export function MediaTraining({ host, datasets, onGoDatasets }: { host: TrainingHost | null; datasets: Dataset[]; onGoDatasets: () => void }) {
  return (
    <div className="tr-media" data-testid="training-media">
      {host?.imageLoras ? <ImageLoras api={host.imageLoras} datasets={datasets.filter(isImageDataset)} onGoDatasets={onGoDatasets} /> : (
        <Callout tone="info" title="Image LoRAs">This app cannot train image LoRAs yet; use the web app's Training studio.</Callout>
      )}
      {host?.voices && <VoiceModelsTable voices={host.voices} />}
    </div>
  );
}

// ---- image LoRAs -----------------------------------------------------------------------------------------------------

function ImageLoras({ api, datasets, onGoDatasets }: { api: NonNullable<TrainingHost['imageLoras']>; datasets: Dataset[]; onGoDatasets: () => void }) {
  const [list, setList] = useState<ImageLora[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const load = useCallback(() => {
    api.list().then(setList, (e: Error) => setError(e.message));
  }, [api]);
  useEffect(load, [load]);
  const busy = list?.some(active);
  useEffect(() => {
    if (!busy) return undefined;
    const timer = setInterval(load, 4000);
    return () => clearInterval(timer);
  }, [busy, load]);
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section className="tr-media__section" aria-label="Image LoRAs" data-testid="training-image-loras">
      <SectionHeader
        icon={ImagePlus}
        title="Image LoRAs"
        subtitle="Teach the image model a person or character, a style, or a product from 15 to 40 pictures. Use it in Images with its trigger word."
        actions={!creating && <Button size="sm" variant="primary" icon={<Wand2 size={14} />} onClick={() => setCreating(true)} data-testid="image-lora-new">New image LoRA</Button>}
      />
      {error && <Callout tone="danger">{error}</Callout>}
      {creating && <NewImageLora api={api} datasets={datasets} onGoDatasets={onGoDatasets} onCancel={() => setCreating(false)} onMade={() => { setCreating(false); load(); }} />}
      {list && !list.length && !creating && <EmptyState compact title="No image LoRAs yet" description="Make an image set in Datasets (drop a folder of pictures, then Auto-caption), then start one here." />}
      {list?.map((lora) => (
        <ImageLoraCard key={lora.id} lora={lora} onCancel={() => void act(() => api.cancel(lora.id))} onRemove={() => void act(() => api.remove(lora.id))} />
      ))}
    </section>
  );
}

export function NewImageLora({ api, datasets, onGoDatasets, onCancel, onMade }: { api: NonNullable<TrainingHost['imageLoras']>; datasets: Dataset[]; onGoDatasets: () => void; onCancel: () => void; onMade: () => void }) {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<ImageLoraKind>('character');
  const [dataset, setDataset] = useState(datasets[0]?.id ?? '');
  const [trigger, setTrigger] = useState('');
  const [resolution, setResolution] = useState<'512' | '768' | '1024'>('768');
  const [teacher, setTeacher] = useState(true);
  const [prompts, setPrompts] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = datasets.find((d) => d.id === dataset) ?? null;
  const pictures = chosen?.library?.images ?? 0;
  const estimate = useMemo(() => (pictures ? estimateImageLora({ pictures, resolution: Number(resolution) as 512 | 768 | 1024, prompts: 3, flip: kind === 'style' }) : null), [pictures, resolution, kind]);
  if (!datasets.length) {
    return (
      <Callout tone="info" title="First, an image set" action={<Button size="sm" onClick={onGoDatasets}>Go to Datasets</Button>}>
        An image LoRA learns from an image dataset: Datasets → New → Image set, drop 15 to 40 pictures, then Auto-caption them with a vision model.
      </Callout>
    );
  }
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: ImageLoraRequest = {
        name: name.trim() || chosen?.name || 'My LoRA', kind, dataset, resolution: Number(resolution) as 512 | 768 | 1024,
        ...(trigger.trim() ? { trigger: trigger.trim() } : {}),
        sample_prompts: prompts.split('\n').map((p) => p.trim()).filter(Boolean).slice(0, 4),
        teacher: teacher ? { captions: true, prompts: true } : null,
      };
      await api.create(body);
      onMade();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="tr-media__form" data-testid="image-lora-form">
      <Segmented<ImageLoraKind> aria-label="What it learns" value={kind} onChange={setKind} options={IMAGE_LORA_KINDS.map((k) => ({ value: k, label: IMAGE_LORA_KIND_INFO[k].label }))} />
      <p className="tr-muted">{IMAGE_LORA_KIND_INFO[kind].hint} Best with {IMAGE_LORA_KIND_INFO[kind].pictures} pictures.</p>
      <div className="tr-media__grid">
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder={chosen?.name ?? 'Grandma Rose'} maxLength={80} /></Field>
        <Field label="Pictures" hint={chosen ? `${pictures} pictures` : undefined}>
          <Select value={dataset} onChange={setDataset} options={datasets.map((d) => ({ value: d.id, label: `${d.name} (${d.library?.images ?? 0})` }))} />
        </Field>
        <Field label="Trigger word" optional hint="A made-up word you put in prompts to call it up.">
          <Input value={trigger} onChange={(e) => setTrigger(e.target.value.replace(/\s/g, ''))} placeholder={triggerFromName(name || chosen?.name || 'subject')} maxLength={40} />
        </Field>
        <Field label="Training size" hint="768 px is a good middle on the V100s.">
          <Segmented aria-label="Training size" value={resolution} onChange={setResolution} options={[{ value: '512', label: '512' }, { value: '768', label: '768' }, { value: '1024', label: '1024' }]} size="sm" />
        </Field>
      </div>
      <Switch checked={teacher} onChange={setTeacher} label="Chat model as teacher" description={kind === 'style' ? 'Rewrites each caption to describe the content but never the style, and writes preview prompts.' : 'Rewrites each caption so the subject\'s own looks are left to the trigger word, and writes preview prompts.'} />
      <Field label="Preview prompts" optional hint={teacher ? 'Empty: the teacher writes three.' : 'One per line, up to four. Empty: three simple ones.'}>
        <Textarea rows={3} value={prompts} onChange={(e) => setPrompts(e.target.value)} placeholder={`${trigger || triggerFromName(name || chosen?.name || 'subject')} walking through a park in autumn`} />
      </Field>
      {estimate && (
        <p className="tr-muted mp-num" data-testid="image-lora-estimate">
          About {estimate.minutes} minutes on one GPU ({autoImageLoraSteps(pictures)} steps, about {estimate.seconds_per_step} s each). Image jobs on that card wait meanwhile.
        </p>
      )}
      {estimate?.advice.map((a) => <Callout key={a} tone="warn">{a}</Callout>)}
      {error && <Callout tone="danger">{error}</Callout>}
      <div className="tr-media__actions">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" icon={<Sparkles size={14} />} loading={busy} disabled={!dataset || pictures < 4} onClick={() => void submit()} data-testid="image-lora-start">Start training</Button>
      </div>
    </div>
  );
}

export function ImageLoraCard({ lora, onCancel, onRemove }: { lora: ImageLora; onCancel: () => void; onRemove: () => void }) {
  const steps = [...new Set(lora.samples.map((s) => s.step))].sort((a, b) => b - a);
  const latest = steps[0];
  return (
    <article className="tr-media__card" data-testid="image-lora-card">
      <header>
        <b className="mp-truncate">{lora.name}</b>
        <Badge size="sm" tone={STATE_TONE[lora.state]}>{lora.state}</Badge>
        <span className="tr-muted">{IMAGE_LORA_KIND_INFO[lora.kind].label} · trigger <code>{lora.trigger}</code> · {lora.pictures} pictures{lora.dataset_name ? ` from ${lora.dataset_name}` : ''}</span>
        <span className="tr-media__spacer" />
        {active(lora) && <Button size="sm" variant="ghost" icon={<Square size={13} />} onClick={onCancel}>Cancel</Button>}
        {lora.file_url && <a className="mp-btn mp-btn--sm mp-btn--ghost" href={lora.file_url} download={`${lora.trigger}.safetensors`}><Download size={13} /> Download</a>}
        {!active(lora) && <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={onRemove} aria-label={`Delete ${lora.name}`} />}
      </header>
      {active(lora) && (
        <div className="tr-media__progress" role="status">
          <div className="tr-media__bar"><span style={{ width: `${Math.round(lora.progress * 100)}%` }} /></div>
          <span className="tr-muted mp-num">
            {lora.message ?? lora.state}
            {lora.step ? ` · step ${lora.step} of ${lora.steps}` : ''}
            {lora.loss !== null ? ` · loss ${lora.loss.toFixed(3)}` : ''}
            {lora.eta_s ? ` · about ${minutes(lora.eta_s)} left` : ''}
          </span>
        </div>
      )}
      {lora.error && <Callout tone="danger">{lora.error}</Callout>}
      {lora.notes.map((n) => <p key={n} className="tr-muted">{n}</p>)}
      {latest !== undefined && (
        <div className="tr-media__samples">
          {steps.map((step) => (
            <figure key={step}>
              <figcaption className="mp-num">step {step}</figcaption>
              <div>
                {lora.samples.filter((s) => s.step === step).map((s) => <img key={s.url} src={s.url} alt={s.prompt} title={s.prompt} loading="lazy" />)}
              </div>
            </figure>
          ))}
        </div>
      )}
      {lora.state === 'succeeded' && (
        <p className="tr-muted">Ready: in Images, pick it under LoRAs (or send <code>{`loras: [{"id": "${lora.id}"}]`}</code>) and put <b>{lora.trigger}</b> in the prompt. If an earlier step looks better, use that checkpoint ({lora.checkpoints.join(', ')}).</p>
      )}
    </article>
  );
}

// ---- voices -----------------------------------------------------------------------------------------------------------

const kept = (v: VoiceLibraryEntry): number => Math.round((v.profile?.speech_seconds ?? 0) + (v.profile?.singing_seconds ?? 0));
type ModelState = 'none' | 'training' | 'ready' | 'failed';
const stateTone = (s: ModelState) => (s === 'ready' ? 'ok' : s === 'failed' ? 'danger' : s === 'training' ? 'info' : 'neutral');

/** Each voice profile with its speech model (Chatterbox) and singing model (Seed-VC), each with Train and Forget. */
function VoiceModelsTable({ voices }: { voices: NonNullable<TrainingHost['voices']> }) {
  const [list, setList] = useState<VoiceLibraryEntry[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    voices.list().then((rows) => setList(rows.filter((v) => v.type === 'clone' && v.owner !== 'shared')), (e: Error) => setError(e.message));
  }, [voices]);
  useEffect(load, [load]);
  const training = list?.some((v) => v.profile?.model === 'training' || v.profile?.speech_model === 'training');
  useEffect(() => {
    if (!training) return undefined;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [training, load]);
  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const cell = (v: VoiceLibraryEntry, target: 'speech' | 'singing') => {
    const state = ((target === 'speech' ? v.profile?.speech_model : v.profile?.model) ?? 'none') as ModelState;
    const key = `${v.id}:${target}`;
    const enough = target === 'speech' ? (v.profile?.speech_seconds ?? 0) >= 60 : kept(v) >= 60;
    return (
      <span className="tr-media__voice-cell">
        <Badge size="sm" tone={stateTone(state)}>{state === 'none' ? 'not trained' : state}</Badge>
        <Button size="sm" variant={state === 'ready' ? 'ghost' : 'outline'} icon={<Wand2 size={13} />} loading={busy === key || state === 'training'} disabled={!v.profile || !enough || busy !== null} title={enough ? undefined : 'Needs at least 60 s of kept recordings'} onClick={() => void act(key, () => voices.train(v.id, target))} data-testid={`training-voice-train-${target}`}>
          {state === 'ready' ? 'Again' : 'Train'}
        </Button>
        {state === 'ready' && <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void act(key, () => voices.removeModel(v.id, target))}>Forget</Button>}
      </span>
    );
  };
  return (
    <section className="tr-media__section tr-voice-models" aria-label="Voice models" data-testid="training-voice-models">
      <SectionHeader
        icon={AudioLines}
        title="Voice models"
        subtitle="Cloning copies a voice from seconds of it. A speech model also learns how the person speaks, from 2 to 5 minutes of recordings; a singing model is for songs in their voice. Record in the Voice studio (the guided session can ask the chat model for a reading script)."
      />
      {error && <Callout tone="danger">{error}</Callout>}
      {list && !list.length && <EmptyState compact title="No voices yet" description="Make a voice profile in the Voice studio (several recordings), then train its models here." />}
      {list && list.length > 0 && (
        <table className="tr-media__voices">
          <thead>
            <tr><th>Voice</th><th>Recordings</th><th>Speech model</th><th>Singing model</th></tr>
          </thead>
          <tbody>
            {list.map((v) => (
              <tr key={v.id}>
                <td><b className="mp-truncate">{v.name}</b></td>
                <td className="mp-num">{v.profile ? `${Math.round(v.profile.speech_seconds)} s speech · ${Math.round(v.profile.singing_seconds)} s singing` : 'one recording (not a profile yet)'}</td>
                <td>{cell(v, 'speech')}</td>
                <td>{cell(v, 'singing')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
