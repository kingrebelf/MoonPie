/**
 * The Studio's request forms, one per kind, with every setting the web Studio offers (apps/web/src/pages/studio/
 * forms.tsx): images (generate with references, cut out), 3D (engine, detail preset, resolution, views, seed,
 * engine parameters, smooth shading, variations), sound (engine, length, steps, CFG, seed, negative prompt,
 * loudness, variations), video (start image, keyframes, references, aspect, resolution, length, quality, steps,
 * guidance, conditioning, seed, negative prompt, variations). Pictures go as data URLs, or as gallery references
 * (`moonpie-job:<id>`) that main turns into the picture.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Clock3, Rotate3d, Scissors, Sparkles } from 'lucide-react';
import { MULTIVIEW_DEFAULT_ANGLES, multiviewAssetRequest, type MultiviewAngleId } from '@moonpie/shared';
import { Button, Callout, Field, Input, Segmented, Select, Skeleton, Slider, Switch, Textarea } from '@moonpie/ui';
import type { EngineList, JobView, StudioCreateKind } from '../../../shared/media';
import { call } from '../../lib/ipc';
import { DictationBox } from '../../components/VoiceIo';
import { SOUND_ENGINE_MAX_SECONDS, SOUND_WINDOW_AUTO, clampSoundSeconds, soundWindowField } from '@moonpie/shared';
import { MossWindowSlider } from './sound-window';
import { Disclosure, ImageDrop, NumberField, SeedField, ShapeTiles, SourceThumb, VariationsField, lastFrameOfJob, payloadOf, randomSeed, sourceOfJob, titleOf, type ImgSource } from './parts';
import { MultiviewReview, MultiviewSetup, useMultiviewChain } from './multiview';
import { useCompareMode } from './compare';
import { GeneratorAvatar } from '../models/parts';

export interface Estimate {
  text: string;
  tone: 'ok' | 'wait' | 'cold';
}

export interface Handoff {
  nonce: number;
  action: 'reference' | 'source' | 'load' | 'edit';
  job: JobView;
}

export interface FormCtx {
  /** Null when the server took the request, else its error in one sentence. */
  submit(kind: StudioCreateKind, body: Record<string, unknown>): Promise<string | null>;
  busy: boolean;
  estimate: Estimate;
  handoff: Handoff | null;
  canCreate: boolean;
  denyReason: string;
  /** Limits from the capabilities (`seconds: [0.5, 30]`, ...). */
  limits: Record<string, unknown>;
  /** Show jobs made by another call (a compare grid) in the queue at once. */
  adoptJobs?(jobs: JobView[]): void;
  /** Reload the gallery (after a compare grid was tidied). */
  refresh?(): void;
}

const num = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const nameOf = (s: string): { name?: string } => (s.trim() ? { name: s.trim() } : {});
const seedText = (v: unknown): string => (typeof v === 'number' ? String(v) : '');
const promptOf = (job: JobView): string => str(job.params?.prompt);
function range(limits: Record<string, unknown>, key: string, d: [number, number]): [number, number] {
  const v = limits[key];
  return Array.isArray(v) && typeof v[0] === 'number' && typeof v[1] === 'number' ? [v[0], v[1]] : d;
}

export function useSubmit(ctx: FormCtx) {
  const [error, setError] = useState<string | null>(null);
  const send = async (kind: StudioCreateKind, make: () => Record<string, unknown>): Promise<boolean> => {
    let body: Record<string, unknown>;
    try {
      body = make();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const failure = await ctx.submit(kind, body);
    setError(failure);
    return failure === null;
  };
  return { error, send, clear: () => setError(null) };
}

export function useHandoff(h: Handoff | null, fn: (h: Handoff) => void): void {
  const seen = useRef(0);
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (h && h.nonce !== seen.current) {
      seen.current = h.nonce;
      ref.current(h);
    }
  }, [h]);
}

export function GenerateBar({ ctx, label, icon, error, testId = 'studio-generate' }: { ctx: FormCtx; label: string; icon?: ReactNode; error: string | null; testId?: string }) {
  return (
    <div className="sd-go">
      {error && (
        <div data-testid="studio-form-error">
          <Callout tone="danger" title="The server did not take that">
            {error}
          </Callout>
        </div>
      )}
      <Button type="submit" data-testid={testId} variant="gold" size="lg" block loading={ctx.busy} disabled={!ctx.canCreate} title={ctx.canCreate ? undefined : ctx.denyReason} icon={icon ?? <Sparkles size={17} />}>
        {label}
      </Button>
      <div className={`sd-go__est sd-go__est--${ctx.estimate.tone}`} aria-live="polite" data-testid="studio-estimate">
        <Clock3 size={13} />
        <span>{ctx.estimate.text}</span>
      </div>
      {!ctx.canCreate && <p className="sd-go__note">{ctx.denyReason}</p>}
    </div>
  );
}

export function NameField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <Field label="Name" optional htmlFor={id} hint="Shown in the gallery and used for file names.">
      <Input id={id} value={value} maxLength={80} placeholder="Named after the prompt" onChange={(e) => onChange(e.target.value)} data-testid="studio-name" />
    </Field>
  );
}

function PromptField({ label = 'Prompt', value, onChange, placeholder, error, rows = 4, max, ideas }: { label?: string; value: string; onChange: (v: string) => void; placeholder: string; error?: string | undefined; rows?: number; max?: number; ideas?: readonly string[] }) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id} error={error} action={max ? <span className={`sd-count mp-num${value.length > max ? ' is-over' : ''}`}>{value.length} / {max}</span> : undefined}>
      <DictationBox value={value} onChange={onChange}>
        <Textarea id={id} data-testid="studio-prompt" rows={rows} value={value} invalid={!!error} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      </DictationBox>
      {ideas && value.trim() === '' && (
        <div className="sd-ideas">
          {ideas.map((t) => (
            <button key={t} type="button" className="sd-idea" onClick={() => onChange(t)}>
              {t.length > 38 ? `${t.slice(0, 36)}…` : t}
            </button>
          ))}
        </div>
      )}
    </Field>
  );
}

/* ------------------------------------------------------------- images */

const IMAGE_IDEAS = ['A moon pie on a plate, studio light, plain background', 'Friendly tin toy robot, front view', 'Moonlit bakery window, warm light, falling snow'];
const SIZE_PRESETS = [
  { id: 'square', label: 'Square', w: 1024, h: 1024 },
  { id: 'portrait', label: 'Portrait', w: 768, h: 1344 },
  { id: 'landscape', label: 'Landscape', w: 1344, h: 768 },
  { id: 'custom', label: 'Custom', w: 0, h: 0 },
] as const;
type PresetId = (typeof SIZE_PRESETS)[number]['id'];

/** Picture engines (`IMAGE_ENGINES` of the server, generators/kinds.ts). Klein is the default and the only one that edits. */
type ImageEngineId = 'klein' | 'zimage';
const IMAGE_ENGINES: Record<ImageEngineId, { label: string; sub: string; steps: number; refs: boolean }> = {
  klein: { label: 'FLUX.2 Klein 4B', sub: 'Fast · edits with reference pictures', steps: 4, refs: true },
  zimage: { label: 'Z-Image-Turbo', sub: 'Clearer text in pictures · slower · no editing', steps: 8, refs: false },
};

export function ImageForm({ ctx, engines = [] }: { ctx: FormCtx; engines?: { id: string; label: string; state: string }[] }) {
  // Only Klein unless the server lists another engine (an older server lists none: Klein alone, as before).
  const available = (Object.keys(IMAGE_ENGINES) as ImageEngineId[]).filter((k) => k === 'klein' || engines.some((e) => e.id === k));
  const [engine, setEngine] = useState<ImageEngineId>('klein');
  const [mode, setMode] = useState<'generate' | 'cutout'>('generate');
  const [prompt, setPrompt] = useState('');
  const [preset, setPreset] = useState<PresetId>('square');
  const [width, setWidth] = useState(1024);
  const [height, setHeight] = useState(1024);
  const [steps, setSteps] = useState(4);
  const [seed, setSeed] = useState('');
  const [variations, setVariations] = useState(1);
  const [refs, setRefs] = useState<ImgSource[]>([]);
  const [name, setName] = useState('');
  const [cutSrc, setCutSrc] = useState<ImgSource[]>([]);
  const [tried, setTried] = useState(false);
  const { error, send, clear } = useSubmit(ctx);
  const compare = useCompareMode('image', ctx);
  const [smin, smax] = range(ctx.limits, 'steps', [1, 12]);
  const maxRefs = IMAGE_ENGINES[engine].refs ? num(ctx.limits.max_references, 4) : 0;
  const pickEngine = (e: ImageEngineId) => {
    // Steps follow the engine's default unless they were changed by hand.
    if (steps === IMAGE_ENGINES[engine].steps) setSteps(IMAGE_ENGINES[e].steps);
    setEngine(e);
    clear();
  };

  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'reference') {
      setMode('generate');
      setEngine('klein');
      setRefs((r) => [...r.filter((x) => x.key !== h.job.id), sourceOfJob(h.job)].slice(-maxRefs));
    } else if (h.action === 'source') {
      setMode('cutout');
      setCutSrc([sourceOfJob(h.job)]);
    } else if (h.job.kind === 'image') {
      setMode('generate');
      setPrompt(promptOf(h.job));
      const w = num(h.job.params.width, 1024);
      const hh = num(h.job.params.height, 1024);
      setWidth(w);
      setHeight(hh);
      setPreset(SIZE_PRESETS.find((p) => p.w === w && p.h === hh)?.id ?? 'custom');
      const e: ImageEngineId = h.job.params.engine === 'zimage' && available.includes('zimage') ? 'zimage' : 'klein';
      setEngine(e);
      setSteps(num(h.job.params.steps, IMAGE_ENGINES[e].steps));
      setSeed(seedText(h.job.params.seed));
    }
  });

  const pick = (id: PresetId) => {
    setPreset(id);
    const p = SIZE_PRESETS.find((x) => x.id === id);
    if (p && p.w) {
      setWidth(p.w);
      setHeight(p.h);
    }
  };
  const promptErr = tried && mode === 'generate' && !prompt.trim() ? 'Describe the picture you want.' : prompt.length > 8000 ? 'Keep the prompt under 8,000 characters.' : undefined;
  const cutErr = tried && mode === 'cutout' && cutSrc.length === 0;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (mode === 'cutout') {
      const s = cutSrc[0];
      if (!s) return;
      if (await send('cutout', () => ({ ...(s.jobId ? { image_id: s.jobId } : { image: s.dataUrl }), ...nameOf(name) }))) {
        setCutSrc([]);
        setTried(false);
      }
      return;
    }
    if (!prompt.trim() || prompt.length > 8000) return;
    const usable = IMAGE_ENGINES[engine].refs ? refs : [];
    const uploads = usable.flatMap((r) => (r.dataUrl ? [r.dataUrl] : []));
    const ids = usable.flatMap((r) => (r.jobId ? [r.jobId] : []));
    // An omitted seed means 42 on the server; `null` asks for a random one.
    const body = () => ({
      prompt: prompt.trim(),
      ...(engine === 'klein' ? {} : { engine }),
      width,
      height,
      steps,
      variations,
      seed: seed ? Number(seed) : null,
      ...nameOf(name),
      ...(uploads.length ? { reference_images_base64: uploads } : {}),
      ...(ids.length ? { reference_image_ids: ids } : {}),
    });
    const ok = compare.on ? await compare.submit(body()) : await send('image', body);
    if (ok) setTried(false);
  };

  return (
    <form className="sd-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="studio-form-images">
      <Segmented
        aria-label="Mode"
        value={mode}
        onChange={(m) => {
          setMode(m);
          clear();
        }}
        options={[
          { value: 'generate', label: 'Generate', icon: <Sparkles size={14} /> },
          { value: 'cutout', label: 'Cut out', icon: <Scissors size={14} /> },
        ]}
      />
      {mode === 'generate' ? (
        <>
          {available.length > 1 && (
            <Field label="Model">
              <div className="sd-models" role="radiogroup" aria-label="Image model">
                {available.map((m) => {
                  const st = engines.find((x) => x.id === m)?.state;
                  return (
                    <button key={m} type="button" role="radio" aria-checked={m === engine} className={`sd-model sd-model--logo${m === engine ? ' is-on' : ''}`} onClick={() => pickEngine(m)} data-testid={`studio-image-engine-${m}`}>
                      <GeneratorAvatar kind="image" id={m} name={IMAGE_ENGINES[m].label} size={28} kindBadge={false} className="sd-model__logo" />
                      <b>{IMAGE_ENGINES[m].label}</b>
                      <small>
                        {IMAGE_ENGINES[m].sub}
                        {st && st !== 'ready' ? ` · ${st === 'failed' ? 'failed' : 'loads on first use'}` : ''}
                      </small>
                    </button>
                  );
                })}
              </div>
            </Field>
          )}
          <PromptField value={prompt} onChange={setPrompt} error={promptErr} placeholder="A ringed gas giant rising over a frozen moon, volumetric light" ideas={IMAGE_IDEAS} />
          <Field label="Size">
            <ShapeTiles label="Size" value={preset} onChange={pick} options={SIZE_PRESETS.map((p) => ({ ...p, sub: p.w ? `${p.w}×${p.h}` : `${width}×${height}` }))} />
          </Field>
          {preset === 'custom' && (
            <div className="sd-pair">
              <NumberField label="Width" value={width} onChange={setWidth} min={256} max={1536} step={16} suffix="px" hint="Multiple of 16." />
              <NumberField label="Height" value={height} onChange={setHeight} min={256} max={1536} step={16} suffix="px" />
            </div>
          )}
          {!compare.on && <VariationsField value={variations} onChange={setVariations} noun="image" />}
          {compare.panel({ prompt, seed, noun: 'image' })}
          {maxRefs > 0 ? (
            <Field label="Reference images" optional hint={`Steer subject and style with up to ${maxRefs} pictures.`}>
              <ImageDrop value={refs} onChange={setRefs} max={maxRefs} compact prompt="Drop reference pictures" testId="studio-refs" />
            </Field>
          ) : (
            <p className="sd-hint">{IMAGE_ENGINES[engine].label} makes pictures from text only: pick FLUX.2 Klein to edit or use reference pictures.</p>
          )}
          <Disclosure summary={`${steps} steps · seed ${seed || 'random'}`}>
            <Slider label="Steps" value={steps} onChange={setSteps} min={smin} max={smax} format={(v) => `${v}`} />
            <p className="sd-hint">{engine === 'zimage' ? 'Z-Image-Turbo is tuned for 8 steps; 4 is about twice as fast and looks nearly as good.' : 'The model is distilled: 4 steps is the sweet spot. More steps trade time for detail.'}</p>
            <SeedField value={seed} onChange={setSeed} />
            <NameField value={name} onChange={setName} />
          </Disclosure>
          <GenerateBar ctx={ctx} error={compare.on ? compare.error : error} label={compare.on ? compare.label('image') : variations > 1 ? `Generate ${variations} images` : 'Generate image'} {...(compare.on ? { icon: compare.icon } : {})} />
          {compare.dialog}
        </>
      ) : (
        <>
          <Field label="Picture" error={cutErr ? 'Add the picture to cut out.' : undefined} hint="The subject is kept, the background becomes transparent.">
            <ImageDrop value={cutSrc} onChange={setCutSrc} invalid={cutErr} prompt="Drop the picture to cut out" testId="studio-cut-src" />
          </Field>
          <NameField value={name} onChange={setName} />
          <GenerateBar ctx={ctx} error={error} label="Remove background" icon={<Scissors size={17} />} />
        </>
      )}
    </form>
  );
}

/* ----------------------------------------------------------------- 3D */

const RESOLUTION_HINT: Record<string, string> = { '512': 'Fastest, coarse', '1024': 'Even detail', '1024_cascade': 'Good detail', '1536_cascade': 'Finest, slowest' };

export function AssetForm({ ctx }: { ctx: FormCtx }) {
  const [engines, setEngines] = useState<EngineList | null>(null);
  const [enginesError, setEnginesError] = useState<string | null>(null);
  const [engineId, setEngineId] = useState('trellis2');
  const [src, setSrc] = useState<ImgSource[]>([]);
  const [resolution, setResolution] = useState<string | null>(null);
  const [mode, setMode] = useState<'stochastic' | 'multidiffusion'>('stochastic');
  const [seed, setSeed] = useState('');
  const [variations, setVariations] = useState(1);
  const [smooth, setSmooth] = useState(false);
  const [params, setParams] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [tried, setTried] = useState(false);
  const { error, send } = useSubmit(ctx);
  // "Make side and back views first" (multiview.tsx): one picture, extra views drawn by the image model, one model.
  const [views, setViews] = useState(false);
  const [angles, setAngles] = useState<MultiviewAngleId[]>([...MULTIVIEW_DEFAULT_ANGLES]);
  const [subject, setSubject] = useState('');
  // Off by default: an ordinary photo would otherwise be refused by the 3D route only after every view was drawn.
  const [frontIsCutout, setFrontIsCutout] = useState(false);
  const chain = useMultiviewChain();

  useEffect(() => {
    let live = true;
    const load = () =>
      call('studio.engines').then(
        (r) => live && (setEngines(r), setEnginesError(null)),
        (e: unknown) => live && setEnginesError(e instanceof Error ? e.message : String(e)),
      );
    void load();
    const t = setInterval(load, 15_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  const list = engines?.engines ?? [];
  const engine = list.find((e) => e.id === engineId) ?? list[0];
  const maxImages = engine?.features.multiview ? 8 : 1;
  const canViews = !!engine?.features.multiview && src.length <= 1;
  const viewsOn = views && canViews;
  const reviewing = viewsOn && chain.phase !== 'setup';
  const res = resolution && engine?.resolutions.includes(resolution) ? resolution : (engine?.default_resolution ?? null);
  useEffect(() => {
    if (src.length > maxImages) setSrc((s) => s.slice(0, maxImages));
  }, [maxImages, src.length]);

  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'source') {
      chain.reset();
      setSrc([sourceOfJob(h.job)]);
      if (!name && h.job.name) setName(h.job.name);
    } else if (h.action === 'load') {
      const p = h.job.params;
      setSeed(seedText(p.seed));
      if (typeof p.engine === 'string') setEngineId(p.engine);
      if (typeof p.resolution === 'string') setResolution(p.resolution);
      if (p.mode === 'stochastic' || p.mode === 'multidiffusion') setMode(p.mode);
      setSmooth(p.smooth_shading === true);
      if (p.params && typeof p.params === 'object') setParams(p.params as Record<string, number>);
    }
  });

  const err = tried && src.length === 0;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (src.length === 0) return;
    const front = src[0];
    if (viewsOn && front && engine) {
      if (chain.phase === 'setup') return chain.start(front, angles, { subject, name });
      if (chain.phase !== 'views' || !chain.summary.canBuild) return;
      const changedParams = Object.fromEntries(Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default));
      // A gallery picture is a cut-out when the server says so; an upload when the user says so.
      const isCutout = front.jobId ? front.cutout === true : frontIsCutout;
      const built = await chain.build(front, isCutout, (pictures) =>
        send('3d', () => ({ ...multiviewAssetRequest(pictures, { engine: engine.id, seed: seed ? Number(seed) : randomSeed(), variations, resolution: res, smooth_shading: smooth, params: changedParams, name }) })),
      );
      if (built) {
        setSrc([]);
        setName('');
        setSubject('');
        setTried(false);
      }
      return;
    }
    const images = src.map(payloadOf);
    const changed = engine ? Object.fromEntries(Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default)) : {};
    const ok = await send('3d', () => ({
      ...(images.length === 1 ? { image_base64: images[0] } : { images_base64: images }),
      ...(engine ? { engine: engine.id } : {}),
      // Omitted, the seed is 42 on this route: "random" is rolled here.
      seed: seed ? Number(seed) : randomSeed(),
      variations,
      ...(res ? { resolution: res } : {}),
      ...(images.length > 1 ? { mode } : {}),
      ...(smooth ? { smooth_shading: true } : {}),
      ...(Object.keys(changed).length ? { params: changed } : {}),
      ...nameOf(name),
    }));
    if (ok) {
      setSrc([]);
      setName('');
      setTried(false);
    }
  };
  const tuned = engine ? Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default).length : 0;

  return (
    <form className="sd-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="studio-form-3d">
      <Field label="Engine">
        {!engines && !enginesError ? (
          <Skeleton height={58} radius={12} />
        ) : list.length === 0 ? (
          <Callout tone="warn" title="The engines could not be read">
            {enginesError ?? 'The server listed no 3D engine. The default engine is used.'}
          </Callout>
        ) : (
          <div className="sd-models" role="radiogroup" aria-label="3D engine">
            {list.map((e) => (
              <button key={e.id} type="button" role="radio" aria-checked={e.id === engine?.id} className={`sd-model sd-model--logo${e.id === engine?.id ? ' is-on' : ''}`} onClick={() => setEngineId(e.id)}>
                <GeneratorAvatar kind="3d" id={e.id} name={e.name} size={28} kindBadge={false} className="sd-model__logo" />
                <b>{e.name}</b>
                <small>
                  {!e.available ? 'Not available' : e.features.multiview ? 'Up to 8 views' : 'Single picture'}
                  {e.queued > 0 ? ` · ${e.queued} waiting` : ''}
                </small>
              </button>
            ))}
          </div>
        )}
      </Field>
      {engine && !engine.available && (
        <Callout tone="warn" title={`${engine.name} is not available`}>
          {engine.reason ?? 'The server did not say why.'}
        </Callout>
      )}
      {!reviewing && (
        <Field label={maxImages > 1 && !viewsOn ? 'Source images' : 'Source image'} error={err ? 'Add a picture to turn into a model.' : undefined}>
          <ImageDrop value={src} onChange={setSrc} max={viewsOn ? 1 : maxImages} invalid={err} compact={src.length > 1} prompt={viewsOn ? 'Drop one picture of the object' : 'Drop a cut-out of one object'} testId="studio-3d-src" />
        </Field>
      )}
      {canViews && !reviewing && (
        <div className="mv-intro" data-testid="multiview-option">
          <span className="mv-intro__icon" aria-hidden>
            <Rotate3d size={18} />
          </span>
          <Switch
            checked={views}
            onChange={setViews}
            label="Make side and back views first"
            description="One picture is enough: the image model draws the object from other sides, you check them, and the 3D model is built from all of them. Better backs and sides; takes a few minutes longer."
          />
        </div>
      )}
      {viewsOn && !reviewing && <MultiviewSetup angles={angles} onAngles={setAngles} subject={subject} onSubject={setSubject} frontIsCutout={frontIsCutout} onFrontIsCutout={setFrontIsCutout} source={src[0] ?? null} />}
      {reviewing && src[0] && <MultiviewReview chain={chain} source={src[0]} />}
      {viewsOn && !reviewing && chain.error && (
        <Callout tone="danger" title="That did not work">
          {chain.error}
        </Callout>
      )}
      {!viewsOn && <p className="sd-hint">The model is made from a cut-out: one object, fully in frame, on a transparent or solid black background{maxImages > 1 ? '; several pictures are views of the same object' : ''}.</p>}
      {engine && engine.resolutions.length > 1 && Object.keys(engine.presets).length > 0 && (
        <Field label="Detail" hint={res ? RESOLUTION_HINT[res] : undefined}>
          <Segmented aria-label="Detail" value={res ?? ''} onChange={setResolution} options={Object.entries(engine.presets).map(([label, value]) => ({ value, label }))} />
        </Field>
      )}
      <VariationsField value={variations} onChange={setVariations} noun="model" />
      <Disclosure summary={[`seed ${seed || 'random'}`, tuned ? `${tuned} tuned` : ''].filter(Boolean).join(' · ')}>
        {src.length > 1 && !viewsOn && (
          <Field label="How views are combined" hint={mode === 'stochastic' ? 'A different view guides each step.' : 'Every view guides every step. Slower.'}>
            <Segmented aria-label="How views are combined" value={mode} onChange={setMode} options={[{ value: 'stochastic', label: 'Stochastic' }, { value: 'multidiffusion', label: 'Multidiffusion' }]} />
          </Field>
        )}
        {engine && engine.resolutions.length > 0 && (
          <Field label="Resolution">
            <Select<string> value={res ?? ''} onChange={setResolution} options={engine.resolutions.map((r) => ({ value: r, label: r.replace('_', ' ') }))} aria-label="Resolution" />
          </Field>
        )}
        <SeedField value={seed} onChange={setSeed} />
        <Switch checked={smooth} onChange={setSmooth} label="Smooth shading" description="Soften the facets of the mesh in the viewer and the GLB." />
        {engine &&
          Object.entries(engine.params).map(([key, rule]) => (
            <Slider key={key} label={rule.label} value={params[key] ?? rule.default} onChange={(v) => setParams((p) => ({ ...p, [key]: v }))} min={rule.min} max={rule.max} step={rule.step} format={(v) => (rule.step < 1 ? v.toFixed(1) : String(v))} />
          ))}
        <NameField value={name} onChange={setName} />
      </Disclosure>
      {viewsOn ? (
        <GenerateBar
          ctx={{
            ...ctx,
            busy: ctx.busy || chain.phase === 'building',
            canCreate: ctx.canCreate && !!engine?.available && (reviewing ? chain.summary.canBuild : angles.length > 0),
            denyReason: !ctx.canCreate ? ctx.denyReason : !engine?.available ? (engine?.reason ?? 'This engine is not available right now.') : reviewing ? chain.summary.reason : 'Pick at least one view to make.',
          }}
          error={error}
          icon={<Rotate3d size={17} />}
          label={!reviewing ? `Make ${angles.length} ${angles.length === 1 ? 'view' : 'views'}` : chain.phase === 'building' ? 'Preparing the views…' : `Make 3D model from ${chain.summary.kept + 1} pictures`}
        />
      ) : (
        <GenerateBar
          ctx={{ ...ctx, canCreate: ctx.canCreate && (!engine || engine.available), denyReason: ctx.canCreate ? (engine?.reason ?? 'This engine is not available right now.') : ctx.denyReason }}
          error={error}
          label={variations > 1 ? `Generate ${variations} models` : 'Generate 3D model'}
        />
      )}
    </form>
  );
}

/* -------------------------------------------------------------- sound */

const SOUND_ENGINES: Record<'moss' | 'sa3', { label: string; sub: string; steps: number; cfg: number }> = {
  moss: { label: 'MOSS-SoundEffect', sub: 'Mono, 48 kHz · up to 30 s', steps: 40, cfg: 4 },
  sa3: { label: 'Stable Audio 3', sub: 'Stereo, 44.1 kHz · up to 47 s', steps: 8, cfg: 1 },
};
const SOUND_IDEAS = ['A crunchy bite of a biscuit', 'Rain on a tin roof with distant traffic', 'Soft, bright confirmation chime'];

export function SoundForm({ ctx, engines }: { ctx: FormCtx; engines: { id: string; label: string; state: string }[] }) {
  const available = (Object.keys(SOUND_ENGINES) as ('moss' | 'sa3')[]).filter((k) => engines.length === 0 || engines.some((e) => e.id === k));
  const [engine, setEngine] = useState<'moss' | 'sa3'>(available[0] ?? 'moss');
  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState(5);
  const [steps, setSteps] = useState(0);
  const [cfg, setCfg] = useState(0);
  const [seed, setSeed] = useState('');
  const [negative, setNegative] = useState('');
  const [variations, setVariations] = useState(1);
  const [normalize, setNormalize] = useState(true);
  /** MOSS denoise window in seconds; 30 = automatic. */
  const [win, setWin] = useState(SOUND_WINDOW_AUTO);
  const [name, setName] = useState('');
  const [tried, setTried] = useState(false);
  const { error, send } = useSubmit(ctx);
  const compare = useCompareMode('sound', ctx);
  const negId = useId();
  const defaults = SOUND_ENGINES[engine];
  const [lo, top] = range(ctx.limits, 'seconds', [0.5, 30]);
  // The request limit is the longest engine's; each engine has its own (MOSS 30 s, Stable Audio 3 47 s).
  const hi = Math.min(top, SOUND_ENGINE_MAX_SECONDS[engine]);
  const pickEngine = (e: 'moss' | 'sa3') => {
    setEngine(e);
    setSeconds((s) => Math.min(clampSoundSeconds(s, e), top));
  };
  useHandoff(ctx.handoff, (h) => {
    if (h.action !== 'load') return;
    const p = h.job.params;
    const e = p.engine === 'sa3' ? 'sa3' : 'moss';
    setEngine(e);
    setPrompt(promptOf(h.job));
    setSeconds(num(p.seconds, 5));
    setSteps(num(p.steps, 0) === SOUND_ENGINES[e].steps ? 0 : num(p.steps, 0));
    setCfg(num(p.cfg_scale, 0) === SOUND_ENGINES[e].cfg ? 0 : num(p.cfg_scale, 0));
    setNegative(str(p.negative_prompt));
    setNormalize(p.normalize !== false);
    setSeed(seedText(p.seed));
    setWin(num(p.window_seconds, SOUND_WINDOW_AUTO));
  });
  const err = tried && prompt.trim().length < 2 ? 'Describe the sound you want.' : prompt.length > 600 ? 'Keep it under 600 characters.' : undefined;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (prompt.trim().length < 2 || prompt.length > 600) return;
    const body = () => ({
      prompt: prompt.trim(),
      engine,
      seconds,
      variations,
      ...(steps > 0 ? { steps } : {}),
      ...(cfg > 0 ? { cfg_scale: cfg } : {}),
      ...(seed ? { seed: Number(seed) } : {}),
      ...(negative.trim() ? { negative_prompt: negative.trim() } : {}),
      ...(normalize ? {} : { normalize: false }),
      ...soundWindowField(engine, win, seconds),
      ...nameOf(name),
    });
    const ok = compare.on ? await compare.submit(body()) : await send('sound', body);
    if (ok) setTried(false);
  };
  return (
    <form className="sd-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="studio-form-sound">
      <Field label="Engine">
        <div className="sd-models" role="radiogroup" aria-label="Sound engine">
          {available.map((m) => {
            const st = engines.find((x) => x.id === m)?.state;
            return (
              <button key={m} type="button" role="radio" aria-checked={m === engine} className={`sd-model sd-model--logo${m === engine ? ' is-on' : ''}`} onClick={() => pickEngine(m)} data-testid={`studio-sound-engine-${m}`}>
                <GeneratorAvatar kind="sound" id={m} name={SOUND_ENGINES[m].label} size={28} kindBadge={false} className="sd-model__logo" />
                <b>{SOUND_ENGINES[m].label}</b>
                <small>
                  {SOUND_ENGINES[m].sub}
                  {st && st !== 'ready' ? ` · ${st === 'failed' ? 'failed' : 'loads on first use'}` : ''}
                </small>
              </button>
            );
          })}
        </div>
      </Field>
      <PromptField value={prompt} onChange={setPrompt} error={err} rows={3} max={600} placeholder="Old wooden door creaking open slowly" ideas={SOUND_IDEAS} />
      <Slider label="Length" value={seconds} onChange={setSeconds} min={lo} max={hi} step={0.5} format={(v) => `${v.toFixed(1)} s`} />
      {!compare.on && <VariationsField value={variations} onChange={setVariations} noun="take" />}
      {compare.panel({ prompt, seed, noun: 'take' })}
      <Disclosure summary={`${steps || defaults.steps} steps · CFG ${cfg || defaults.cfg} · seed ${seed || 'random'}`}>
        <Slider label="Steps" value={steps} onChange={setSteps} min={0} max={150} step={1} format={(v) => (v === 0 ? `Default (${defaults.steps})` : String(v))} />
        <Slider label="Guidance (CFG)" value={cfg} onChange={setCfg} min={0} max={12} step={0.5} format={(v) => (v < 1 ? `Default (${defaults.cfg})` : v.toFixed(1))} />
        {engine === 'moss' && <MossWindowSlider value={win} seconds={seconds} onChange={setWin} />}
        <SeedField value={seed} onChange={setSeed} />
        <Field label="Negative prompt" optional htmlFor={negId} hint="Things to keep out of the sound.">
          <Input id={negId} value={negative} maxLength={300} placeholder="music, voices, hiss" onChange={(e) => setNegative(e.target.value)} />
        </Field>
        <Switch checked={normalize} onChange={setNormalize} label="Normalise loudness" description="Bring the peak level up to full scale." />
        <NameField value={name} onChange={setName} />
      </Disclosure>
      <GenerateBar ctx={ctx} error={compare.on ? compare.error : error} label={compare.on ? compare.label('take') : variations > 1 ? `Generate ${variations} takes` : 'Generate sound'} {...(compare.on ? { icon: compare.icon } : {})} />
      {compare.dialog}
    </form>
  );
}

/* -------------------------------------------------------------- video */

type VideoAspect = 'auto' | '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
const ASPECTS: { id: VideoAspect; label: string; w: number; h: number }[] = [
  { id: 'auto', label: 'Auto', w: 0, h: 0 },
  { id: '16:9', label: 'Wide', w: 16, h: 9 },
  { id: '9:16', label: 'Tall', w: 9, h: 16 },
  { id: '1:1', label: 'Square', w: 1, h: 1 },
  { id: '4:3', label: 'Classic', w: 4, h: 3 },
  { id: '3:4', label: 'Portrait', w: 3, h: 4 },
];
const QUALITY_HINT = { fast: '4 steps: a quick look at the motion.', quality: '8 steps: cleaner frames, about twice the time.' } as const;
const VIDEO_IDEAS = ['Side view of a fox trotting through fresh snow', 'Campfire at night, sparks drifting up, seamless loop', 'Slow push-in on a ringed planet'];
const ROLES = [
  { value: 'subject', label: 'Subject' },
  { value: 'object', label: 'Object' },
  { value: 'scene', label: 'Scene' },
] as const;
type Role = (typeof ROLES)[number]['value'];
const FPS = 16;
/** The frame count the server derives from a length: a multiple of four plus one, 17 to 81. */
export const framesFor = (seconds: number): number => Math.max(17, Math.min(81, Math.round((seconds * FPS) / 4) * 4 + 1));

export function VideoForm({ ctx }: { ctx: FormCtx }) {
  const [prompt, setPrompt] = useState('');
  const [start, setStart] = useState<ImgSource[]>([]);
  const [keyframes, setKeyframes] = useState<{ src: ImgSource; at: number }[]>([]);
  const [references, setReferences] = useState<{ src: ImgSource; role: Role }[]>([]);
  const [seconds, setSeconds] = useState(5);
  const [resolution, setResolution] = useState<'480p' | '720p'>('480p');
  const [aspect, setAspect] = useState<VideoAspect>('auto');
  const [quality, setQuality] = useState<'fast' | 'quality'>('quality');
  const [steps, setSteps] = useState(0);
  const [guidance, setGuidance] = useState(1);
  const [conditioning, setConditioning] = useState(1);
  const [seed, setSeed] = useState('');
  const [negative, setNegative] = useState('');
  const [variations, setVariations] = useState(1);
  const [name, setName] = useState('');
  const [tried, setTried] = useState(false);
  const { error, send } = useSubmit(ctx);
  const compare = useCompareMode('video', ctx);
  const negId = useId();
  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'source' || h.action === 'reference') {
      // A video hands over its last frame: the next clip continues where it ended.
      setStart([h.job.kind === 'video' ? lastFrameOfJob(h.job) : sourceOfJob(h.job)]);
      return;
    }
    const p = h.job.params;
    setPrompt(promptOf(h.job));
    setSeconds(Math.min(5, Math.max(1, num(p.seconds, 5))));
    if (p.resolution === '480p' || p.resolution === '720p') setResolution(p.resolution);
    const a = ASPECTS.find((x) => x.id === p.aspect);
    if (a) setAspect(a.id);
    if (p.quality === 'fast' || p.quality === 'quality') setQuality(p.quality);
    setGuidance(num(p.guidance, 1));
    setConditioning(num(p.conditioning_scale, 1));
    setNegative(str(p.negative_prompt));
    setSeed(seedText(p.seed));
  });
  const setKeySources = (list: ImgSource[]) => setKeyframes((prev) => list.map((s, i) => prev.find((k) => k.src.key === s.key) ?? { src: s, at: list.length === 1 ? 1 : Math.round(((i + 1) / (list.length + 1)) * 100) / 100 }));
  const setRefSources = (list: ImgSource[]) => setReferences((prev) => list.map((s) => prev.find((r) => r.src.key === s.key) ?? { src: s, role: 'subject' }));
  const err = tried && prompt.trim().length < 2 ? 'Describe the shot in a few words.' : prompt.length > 2000 ? 'Keep it under 2,000 characters.' : undefined;
  const frames = framesFor(seconds);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (prompt.trim().length < 2 || prompt.length > 2000) return;
    const body = () => ({
      prompt: prompt.trim(),
      seconds,
      resolution,
      aspect,
      quality,
      variations,
      ...(seed ? { seed: Number(seed) } : {}),
      ...nameOf(name),
      ...(start[0] ? { image: payloadOf(start[0]) } : {}),
      ...(keyframes.length ? { keyframes: keyframes.map((k) => ({ image: payloadOf(k.src), position: k.at })) } : {}),
      ...(references.length ? { references: references.map((r) => ({ image: payloadOf(r.src), role: r.role })) } : {}),
      ...(steps > 1 ? { steps } : {}),
      ...(guidance !== 1 ? { guidance } : {}),
      ...(conditioning !== 1 ? { conditioning_scale: conditioning } : {}),
      ...(negative.trim() ? { negative_prompt: negative.trim() } : {}),
    });
    const ok = compare.on ? await compare.submit(body()) : await send('video', body);
    if (ok) setTried(false);
  };
  return (
    <form className="sd-form" onSubmit={(e) => void onSubmit(e)} noValidate data-testid="studio-form-video">
      <PromptField value={prompt} onChange={setPrompt} error={err} max={2000} placeholder="A paper boat drifting down a rain gutter, macro shot" ideas={VIDEO_IDEAS} />
      <Field label="Start image" optional hint="The clip begins on this frame.">
        <ImageDrop value={start} onChange={setStart} compact maxMb={12} prompt="Drop a first frame" />
      </Field>
      <Slider label="Length" value={seconds} onChange={setSeconds} min={1} max={5} step={0.25} format={(v) => `${((framesFor(v) - 1) / FPS).toFixed(2)} s · ${framesFor(v)} frames`} />
      <Field label="Aspect">
        <ShapeTiles label="Aspect" value={aspect} onChange={setAspect} options={ASPECTS.map((a) => ({ id: a.id, label: a.label, w: a.w, h: a.h, sub: a.id === 'auto' ? 'from picture' : a.id }))} />
      </Field>
      <div className="sd-pair">
        <Field label="Resolution">
          <Segmented aria-label="Resolution" value={resolution} onChange={setResolution} options={[{ value: '480p', label: '480p' }, { value: '720p', label: '720p' }]} />
        </Field>
        {!compare.on && <VariationsField value={variations} onChange={setVariations} noun="clip" />}
      </div>
      {compare.panel({ prompt, seed, noun: 'clip' })}
      <Field label="Quality" hint={QUALITY_HINT[quality]}>
        <Segmented aria-label="Quality" value={quality} onChange={setQuality} options={[{ value: 'fast', label: 'Fast' }, { value: 'quality', label: 'Quality' }]} />
      </Field>
      <Disclosure summary={[keyframes.length ? `${keyframes.length} keyframes` : '', references.length ? `${references.length} references` : '', `seed ${seed || 'random'}`].filter(Boolean).join(' · ')}>
        <Field label="Keyframes" optional hint="Up to five frames the clip must pass through, at a position along its length.">
          <ImageDrop value={keyframes.map((k) => k.src)} onChange={setKeySources} max={5} compact maxMb={12} prompt="Drop keyframes" />
          {keyframes.length > 0 && (
            <ul className="sd-keys">
              {keyframes.map((k, i) => (
                <li key={k.src.key}>
                  <SourceThumb source={k.src} />
                  <Slider label={`Keyframe ${i + 1}`} value={Math.round(k.at * 100)} min={0} max={100} step={5} format={(v) => `${v}% · frame ${Math.round((v / 100) * (frames - 1)) + 1}`} onChange={(v) => setKeyframes((list) => list.map((x) => (x.src.key === k.src.key ? { ...x, at: v / 100 } : x)))} />
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Field label="Reference images" optional hint="Up to three pictures that steer the clip without fixing a frame.">
          <ImageDrop value={references.map((r) => r.src)} onChange={setRefSources} max={3} compact maxMb={12} prompt="Drop reference pictures" />
          {references.length > 0 && (
            <ul className="sd-keys">
              {references.map((r, i) => (
                <li key={r.src.key}>
                  <SourceThumb source={r.src} />
                  <Segmented size="sm" aria-label={`What reference ${i + 1} shows`} value={r.role} onChange={(role) => setReferences((list) => list.map((x) => (x.src.key === r.src.key ? { ...x, role } : x)))} options={[...ROLES]} />
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Slider label="Steps" value={steps} onChange={setSteps} min={0} max={30} format={(v) => (v < 2 ? `From quality (${quality === 'fast' ? 4 : 8})` : String(v))} />
        <Slider label="Guidance" value={guidance} onChange={setGuidance} min={1} max={8} step={0.5} format={(v) => v.toFixed(1)} />
        <Slider label="How strongly pictures steer" value={conditioning} onChange={setConditioning} min={0} max={2} step={0.1} format={(v) => v.toFixed(1)} />
        <SeedField value={seed} onChange={setSeed} />
        <Field label="Negative prompt" optional htmlFor={negId}>
          <Input id={negId} value={negative} maxLength={600} placeholder="blurry, text, watermark" onChange={(e) => setNegative(e.target.value)} />
        </Field>
        <NameField value={name} onChange={setName} />
      </Disclosure>
      <GenerateBar ctx={ctx} error={compare.on ? compare.error : error} label={compare.on ? compare.label('clip') : variations > 1 ? `Generate ${variations} clips` : 'Generate video'} {...(compare.on ? { icon: compare.icon } : {})} />
      {compare.dialog}
    </form>
  );
}

export { titleOf };
