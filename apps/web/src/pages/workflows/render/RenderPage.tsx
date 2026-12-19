/**
 * `/workflows/render` (docs/RENDER.md): a Blender scene rendered by Cycles on one or more GPUs. The scene is a .blend
 * or a Python script; a still is split into strips, an animation into runs of frames, one piece per GPU at a time.
 * Below the form: your renders, with their progress while they run and their files when they are done.
 */
import { useRef, useState } from 'react';
import { Aperture, Download, FileCode2, FileBox, Play, Upload } from 'lucide-react';
import { Badge, Button, Callout, Field, Input, Meter, Segmented, Select, StatusPill, Switch, Textarea, formatRelativeTime, useToast } from '@moonpie/ui';
import type { JobView, RenderInfo, RenderRequest } from '@moonpie/shared';
import { api, useQuery } from '../../../api';
import { blendBase64, blendProblem } from '../../../api/endpoints/render';
import { AuthImg } from '../../studio/blobs';
import { errorText, saveBlob } from '../../studio/util';
import { PickState, WorkflowFrame, useFinished, useWorkflowScopes } from '../media-page';
import { EXAMPLE_SCENE } from './example-scene';
import entry from './workflow';
import '../foley/foley.css';
import './render.css';

type Source = 'script' | 'blend';
type Mode = 'still' | 'animation';

const ACTIVE = new Set(['queued', 'running', 'loading', 'waiting']);
const nameOf = (job: JobView): string => job.name || `Render ${job.id.slice(-6)}`;
const num = (text: string): number | undefined => (text.trim() === '' || !Number.isFinite(Number(text)) ? undefined : Math.round(Number(text)));

function RenderForm({ info, onStarted }: { info: RenderInfo; onStarted(): void }) {
  const toast = useToast();
  const [source, setSource] = useState<Source>(info.scripts ? 'script' : 'blend');
  const [script, setScript] = useState('');
  const [blend, setBlend] = useState<File | null>(null);
  const [blendError, setBlendError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>('still');
  const [format, setFormat] = useState('png');
  const [frame, setFrame] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [width, setWidth] = useState('');
  const [height, setHeight] = useState('');
  const [samples, setSamples] = useState('');
  const [gpus, setGpus] = useState(String(Math.min(info.default_gpus, info.max_gpus)));
  const [preview, setPreview] = useState(false);
  const [transparent, setTransparent] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const formats = mode === 'still' ? info.formats.still : info.formats.animation;
  const gpuChoices = Array.from({ length: Math.max(1, info.max_gpus) }, (_unused, i) => String(i + 1));
  const splitWord = mode === 'still' ? 'strips of the picture' : 'runs of frames';
  const oneGpu = preview || (mode === 'still' && format === 'exr');

  const pick = async (file: File | undefined) => {
    setBlend(null);
    setBlendError(null);
    if (!file) return;
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const problem = blendProblem(head, file.size, info.limits.blend_mb);
    if (problem) setBlendError(problem);
    else setBlend(file);
  };

  const missing = source === 'script' ? (script.trim().length < 10 ? 'Write or paste the scene script.' : null) : !blend ? 'Pick a .blend file.' : null;

  const start$ = async () => {
    setBusy(true);
    try {
      const body: RenderRequest = { mode, format: format as RenderRequest['format'], preview, transparent };
      if (source === 'script') body.script = script;
      else if (blend) body.blend = await blendBase64(blend);
      const values: [keyof RenderRequest, string][] = mode === 'still' ? [['frame', frame]] : [['frame_start', start], ['frame_end', end]];
      for (const [key, text] of [...values, ['width', width], ['height', height], ['samples', samples]] as [keyof RenderRequest, string][]) {
        const n = num(text);
        if (n !== undefined) (body as Record<string, unknown>)[key] = n;
      }
      if (!oneGpu) body.gpus = Number(gpus);
      if (name.trim()) body.name = name.trim().slice(0, 80);
      await api.render.create(body);
      toast.toast({ tone: 'ok', title: 'Render started', description: preview ? 'A quick preview on one GPU.' : `On up to ${oneGpu ? 1 : gpus} GPU${gpus === '1' || oneGpu ? '' : 's'}.` });
      onStarted();
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not start the render', description: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="rn-form" aria-label="New render">
      <div className="rn-form__row">
        <Field label="The scene">
          <Segmented<Source> value={source} onChange={setSource} options={[
            ...(info.scripts ? [{ value: 'script' as const, label: 'Python script', icon: <FileCode2 size={14} /> }] : []),
            { value: 'blend' as const, label: '.blend file', icon: <FileBox size={14} /> },
          ]} aria-label="Scene source" />
        </Field>
        <Field label="What to render">
          <Segmented<Mode> value={mode} onChange={(m) => { setMode(m); setFormat(m === 'still' ? 'png' : 'mp4'); }} options={[{ value: 'still', label: 'One picture' }, { value: 'animation', label: 'Animation' }]} aria-label="What to render" />
        </Field>
      </div>

      {source === 'script' ? (
        <Field label="Blender Python" hint="Builds the scene from Blender's default scene with bpy. Set scene.camera. It runs in a sandbox with no network." action={<Button size="sm" variant="ghost" onClick={() => setScript(EXAMPLE_SCENE)} data-testid="rn-example">Use the example scene</Button>}>
          <Textarea className="rn-code" rows={12} spellCheck={false} value={script} maxLength={info.limits.script_chars} onChange={(e) => setScript(e.target.value)} placeholder="import bpy&#10;..." data-testid="rn-script" />
        </Field>
      ) : (
        <Field label=".blend file" hint={`Up to ${info.limits.blend_mb} MB, saved without Compress. Its own scripts never run; textures it links to should be packed (File > External Data > Pack Resources).`} error={blendError ?? undefined}>
          <div className="rn-file">
            <input ref={fileRef} type="file" accept=".blend" hidden onChange={(e) => void pick(e.target.files?.[0])} data-testid="rn-blend" />
            <Button variant="outline" icon={<Upload size={15} />} onClick={() => fileRef.current?.click()}>{blend ? 'Pick another file' : 'Pick a .blend'}</Button>
            {blend && <span className="mp-dim">{blend.name}</span>}
          </div>
        </Field>
      )}

      <div className="rn-form__grid">
        <Field label="Format"><Select value={format} onChange={setFormat} options={formats.map((f) => ({ value: f, label: f === 'mp4' ? 'MP4 video' : mode === 'animation' ? `${f.toUpperCase()} frames (zip)` : f.toUpperCase() }))} data-testid="rn-format" /></Field>
        {mode === 'still' ? (
          <Field label="Frame" optional><Input inputMode="numeric" value={frame} onChange={(e) => setFrame(e.target.value)} placeholder="the scene's" /></Field>
        ) : (
          <>
            <Field label="First frame" optional><Input inputMode="numeric" value={start} onChange={(e) => setStart(e.target.value)} placeholder="the scene's" /></Field>
            <Field label="Last frame" optional><Input inputMode="numeric" value={end} onChange={(e) => setEnd(e.target.value)} placeholder="the scene's" /></Field>
          </>
        )}
        <Field label="Width" optional><Input inputMode="numeric" value={width} onChange={(e) => setWidth(e.target.value)} placeholder="the scene's" /></Field>
        <Field label="Height" optional><Input inputMode="numeric" value={height} onChange={(e) => setHeight(e.target.value)} placeholder="the scene's" /></Field>
        <Field label="Samples" optional><Input inputMode="numeric" value={samples} onChange={(e) => setSamples(e.target.value)} placeholder="the scene's" /></Field>
      </div>

      <div className="rn-form__row">
        <Field label="GPUs" hint={oneGpu ? (preview ? 'A preview uses one GPU.' : 'An EXR picture is rendered whole on one GPU.') : `Split into ${splitWord}; each GPU renders one piece at a time.`}>
          <Segmented value={oneGpu ? '1' : gpus} onChange={setGpus} options={gpuChoices.map((value) => ({ value, label: value }))} aria-label="GPUs" />
        </Field>
        <div className="rn-form__switches">
          <Switch checked={preview} onChange={setPreview} label="Quick preview" description={`Half size, ${info.preview.samples} samples, one still.`} />
          <Switch checked={transparent} onChange={setTransparent} label="Transparent background" description="PNG or EXR only." />
        </div>
      </div>

      <div className="rn-form__foot">
        <Field label="Name" optional className="rn-form__name"><Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Spheres turntable" /></Field>
        <Button variant="primary" icon={<Play size={15} />} loading={busy} disabled={!!missing || busy} title={missing ?? undefined} onClick={() => void start$()} data-testid="rn-start">
          {preview ? 'Render a preview' : 'Render'}
        </Button>
      </div>
    </section>
  );
}

function RenderCard({ job }: { job: JobView }) {
  const toast = useToast();
  const done = job.state === 'succeeded';
  const has = (file: string): boolean => job.files?.some((f) => f.name === file) ?? false;
  const md = job.metadata ?? {};
  const used = Array.isArray(md['gpus_used']) ? (md['gpus_used'] as number[]) : [];
  const main = ['video.mp4', 'image.png', 'image.jpg', 'image.exr', 'frames.zip'].filter(has);
  const save = (file: string) => {
    api.jobs.blob(api.jobs.urls.file(job.id, file)).then((blob) => saveBlob(blob, `${nameOf(job)}-${file.replace(/\.[^.]+$/, '')}`, file.split('.').pop()), (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not download it', description: errorText(e) }));
  };
  const facts = done
    ? [md['mode'] === 'animation' ? `${String(md['frames'] ?? '?')} frames` : 'still', md['width'] && md['height'] ? `${String(md['width'])}×${String(md['height'])}` : null, md['samples'] ? `${String(md['samples'])} samples` : null, used.length ? `GPU${used.length > 1 ? 's' : ''} ${used.join(', ')}` : null, typeof md['elapsed_seconds'] === 'number' ? `${Math.round(md['elapsed_seconds'] as number)} s` : null].filter(Boolean)
    : [];
  return (
    <li className="fo-pick rn-card" data-testid="rn-card" data-job-id={job.id} data-state={job.state}>
      <div className="fo-pick__media rn-card__media">
        {done && has('poster.jpg') ? <AuthImg src={api.jobs.urls.file(job.id, 'poster.jpg')} alt="" lazy fallback={<Aperture size={28} aria-hidden />} /> : <Aperture size={28} aria-hidden />}
        {md['preview'] === true && <Badge size="sm" className="fo-pick__tag">Preview</Badge>}
      </div>
      <div className="fo-pick__body">
        <b className="mp-truncate">{nameOf(job)}</b>
        {ACTIVE.has(job.state) ? (
          <>
            <Meter value={job.progress ?? undefined} label="Render progress" />
            <small className="rn-card__msg">{job.message || job.state}</small>
          </>
        ) : done ? (
          <small>{facts.join(' · ')} · {formatRelativeTime((job.finished_at ?? job.created_at) * 1000)}</small>
        ) : (
          <small><StatusPill status={job.state} label={job.error?.message || job.state} /></small>
        )}
        {done && (
          <div className="rn-card__files">
            {main.map((file) => <Button key={file} size="sm" variant="outline" icon={<Download size={13} />} onClick={() => save(file)}>{file}</Button>)}
          </div>
        )}
        {ACTIVE.has(job.state) && <Button size="sm" variant="ghost" onClick={() => void api.jobs.cancel(job.id).catch(() => undefined)}>Stop</Button>}
      </div>
    </li>
  );
}

export default function RenderPage() {
  useWorkflowScopes();
  const info = useQuery('render-info', (signal) => api.render.info({ signal }), { refreshMs: 60_000 });
  const list = useFinished('render');
  return (
    <WorkflowFrame entry={entry} tone="var(--mp-gold)" steps={[
      <>Give it the scene: a <b>.blend</b> file, or a <b>Blender Python</b> script that builds it.</>,
      <>Pick a still or an animation, the size and samples, and <b>how many GPUs</b>.</>,
      <>Each GPU renders its own strip of the picture or run of frames with <b>Cycles</b>.</>,
      <>The pieces are joined into one picture, a video or a zip of frames.</>,
    ]}>
      {info.error && <Callout tone="danger" title="Could not ask the server about rendering">{errorText(info.error)}</Callout>}
      {info.data && !info.data.available && <Callout tone="warn" title="Rendering is not available on this server">{info.data.reason ?? 'Ask the owner to install the render worker.'}</Callout>}
      {info.data && info.data.available && <RenderForm info={info.data} onStarted={() => list.refetch()} />}
      <section>
        <h2>Your renders <small>Also from agents: their render_scene tool lands here.</small></h2>
        <PickState loading={list.loading} error={list.error} empty={list.jobs.length === 0} emptyTitle="No renders yet" emptyWords="Start one above; try the example scene with a quick preview first." studio="/workflows/render" studioLabel="Render">
          <ul className="fo-picks">{list.jobs.map((job) => <RenderCard key={job.id} job={job} />)}</ul>
        </PickState>
      </section>
    </WorkflowFrame>
  );
}
