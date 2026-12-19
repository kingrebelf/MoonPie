import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { Clapperboard, Clock3, Cpu, Gauge, ImagePlus, Images, MonitorPlay, Moon, PenLine, Proportions, Ratio, Rotate3d, Scissors, Sparkles, Timer, Wand2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { MULTIVIEW_DEFAULT_ANGLES, multiviewAssetRequest } from '@moonpie/shared';
import type { MultiviewAngleId } from '@moonpie/shared';
import { Button, Callout, Field, Input, Segmented, Select, Skeleton, Slider, Switch, Textarea } from '@moonpie/ui';
import { ApiError, api, requestRaw, useQuery } from '../../api';
import type { AssetRequest, CutoutRequest, ImageRequest, JobKind, SoundEngineId, SoundRequest, VideoAspect, VideoRequest } from '../../api';
import { Disclosure, ImageDrop, Lbl, NumberField, SeedField, SourceThumb, VariationsField, dataOf, sourceOfJob } from './formParts';
import type { ImgSource } from './formParts';
import type { StudioTabId } from './kinds';
import { MusicForm } from './music';
import { MultiviewReview, MultiviewSetup, useMultiviewChain } from './multiview3d';
import { lastFrameOf } from './sendTo';
import { useCompareMode } from './compare';
import { SOUND_ENGINE_MAX_SECONDS, SOUND_WINDOW_AUTO, clampSoundSeconds, soundWindowField } from '@moonpie/shared';
import { MossWindowSlider } from './soundWindow';
import { num as numOf, promptOf, randomSeed } from './util';
import type { Body, Job } from './util';
import { GeneratorAvatar } from '../models/parts';
import { CastPicker } from '../workflows/cast/CastPicker';
import { withCast } from '../workflows/cast/logic';
import { tonight } from '../workflows/moonlight-shift/api';
import { VideoModes } from './RecastForm';
import { FRONTIER_ENGINES, FrontierNote, FrontierResults, isFrontierEngine, useFrontierEngines, type FrontierEngineId } from './FrontierPictures';
import { frontierApi } from '../clis/api';
import type { FrontierImageResult } from '@moonpie/shared';

export interface Estimate {
  text: string;
  detail?: string;
  tone: 'ok' | 'wait' | 'cold';
}

export interface Handoff {
  nonce: number;
  action: 'reference' | 'source' | 'load' | 'voice' | 'stems' | 'edit';
  job: Job;
  /** `edit`: the mode to open the song editor in (repaint, cover, extend). */
  mode?: string;
}

export interface FormCtx {
  /** Resolves null when the server accepted the request, else its error in one sentence (shown next to the form). */
  submit(kind: JobKind, body: Body): Promise<string | null>;
  /** The same for jobs made by another route: `make` resolves with the created jobs. */
  adopt(make: () => Promise<Job[]>): Promise<string | null>;
  busy: boolean;
  estimate: Estimate;
  handoff: Handoff | null;
  canCreate: boolean;
  /** Why `canCreate` is false. */
  denyReason: string;
  /** The image library can be read here (offer "use an image from the gallery"). */
  library: boolean;
  /** Moonlight Shift is reachable here: show the moon button ("Do it tonight") beside Create. */
  tonight?: boolean;
}

const num = (v: unknown, d: number): number => numOf(v) ?? d;
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const nameOf = (s: string): { name?: string } => (s.trim() ? { name: s.trim() } : {});
const seedText = (v: unknown): string => (typeof v === 'number' ? String(v) : '');

/** Submit, remember the server's error for the form, and say whether it went through. */
export function useSubmit(ctx: FormCtx): { error: string | null; send: (kind: JobKind, make: () => Body | Promise<Body>) => Promise<boolean>; adopt: (make: () => Promise<Job[]>) => Promise<boolean>; clear: () => void } {
  const [error, setError] = useState<string | null>(null);
  const send = async (kind: JobKind, make: () => Body | Promise<Body>): Promise<boolean> => {
    let body: Body;
    try {
      body = await make();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    }
    const failure = await ctx.submit(kind, body);
    setError(failure);
    return failure === null;
  };
  const adopt = async (make: () => Promise<Job[]>): Promise<boolean> => {
    const failure = await ctx.adopt(make);
    setError(failure);
    return failure === null;
  };
  return { error, send, adopt, clear: () => setError(null) };
}

/** Runs `fn` once per handoff addressed to this form. */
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

export function GenerateBar({ ctx, label, estimate, icon, error }: { ctx: FormCtx; label: string; estimate: Estimate; icon?: ReactNode; error: string | null }) {
  return (
    <div className="st-go">
      {error && <div data-testid="studio-form-error"><Callout tone="danger" title="The server did not take that" className="st-go__error">{error}</Callout></div>}
      <div className="st-go__row">
        <Button type="submit" data-testid="studio-generate" variant="gold" size="lg" block loading={ctx.busy} disabled={!ctx.canCreate} title={ctx.canCreate ? undefined : ctx.denyReason} icon={icon ?? <Sparkles size={17} />} className="st-go__btn" onClick={() => { tonight.disarm(); }}>
          {label}
        </Button>
        {ctx.tonight && (
          <Button type="submit" variant="outline" size="lg" className="st-go__moon" icon={<Moon size={17} />} disabled={!ctx.canCreate || ctx.busy} onClick={() => { tonight.arm(); }} title="Do it tonight: add this to the Moonlight Shift wish list instead of running it now" aria-label="Do it tonight" data-testid="studio-tonight" />
        )}
      </div>
      <div className={`st-go__est st-go__est--${estimate.tone}`} aria-live="polite">
        <Clock3 size={13} aria-hidden />
        <span>{estimate.text}</span>
        {estimate.detail && <span className="mp-dim">· {estimate.detail}</span>}
      </div>
      {!ctx.canCreate && <p className="st-go__note">{ctx.denyReason}</p>}
    </div>
  );
}

export function NameField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <Field label="Name" optional htmlFor={id} hint="Shown in the gallery and used for file names.">
      <Input id={id} value={value} maxLength={80} placeholder="Named after the prompt" onChange={(e) => onChange(e.target.value)} />
    </Field>
  );
}

function PromptField({ label = 'Prompt', icon = PenLine, value, onChange, placeholder, error, rows = 4, max, ideas }: { label?: string; icon?: LucideIcon; value: string; onChange: (v: string) => void; placeholder: string; error?: string | undefined; rows?: number; max?: number; ideas?: readonly string[] }) {
  const id = useId();
  return (
    <Field
      label={<Lbl icon={icon}>{label}</Lbl>}
      htmlFor={id}
      error={error}
      action={max ? <span className={`st-count mp-num${value.length > max ? ' is-over' : ''}`}>{value.length} / {max}</span> : undefined}
    >
      <Textarea id={id} data-testid="studio-prompt" rows={rows} value={value} invalid={!!error} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="st-prompt" />
      {ideas && value.trim() === '' && (
        <div className="st-ideas">
          <Wand2 size={13} aria-hidden />
          {ideas.map((t) => (
            <button key={t} type="button" className="st-idea" onClick={() => onChange(t)}>{t.length > 34 ? `${t.slice(0, 32)}…` : t}</button>
          ))}
        </div>
      )}
    </Field>
  );
}

function ShapeTiles<T extends string>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: readonly { id: T; label: string; w: number; h: number; sub?: string }[]; label: string }) {
  return (
    <div className="st-shapes" role="radiogroup" aria-label={label}>
      {options.map((o) => {
        const on = o.id === value;
        const r = o.w && o.h ? o.w / o.h : 0;
        return (
          <button key={o.id} type="button" role="radio" aria-checked={on} className={`st-shape${on ? ' is-on' : ''}`} onClick={() => onChange(o.id)}>
            <span className="st-shape__box" aria-hidden>
              {r ? <i style={{ width: r >= 1 ? 26 : 26 * r, height: r >= 1 ? 26 / r : 26 }} /> : <i className="st-shape__custom" />}
            </span>
            <span className="st-shape__label">{o.label}</span>
            {o.sub && <span className="st-shape__sub mp-num">{o.sub}</span>}
            {on && <motion.span layoutId={`st-shape-${label}`} className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
          </button>
        );
      })}
    </div>
  );
}

const IMAGE_IDEAS = ['A lighthouse on a sea stack at dusk, long exposure', 'Friendly tin toy robot, front view, plain background', 'Moonlit bakery window, warm light, falling snow'];

// Limits of `POST /v1/images/generations`: 256 to 1536 px in multiples of 16, 1 to 12 steps, 1 to 4 variations.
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

export function ImageForm({ ctx }: { ctx: FormCtx }) {
  // The picker shows only when the server lists a second engine (older servers list none: Klein alone).
  const caps = useQuery('studio-capabilities', (signal) => api.studio.capabilities({ signal }), { refreshMs: 30_000 });
  const listed = caps.data?.generators.find((g) => g.kind === 'image')?.engines ?? [];
  const local = (Object.keys(IMAGE_ENGINES) as ImageEngineId[]).filter((k) => k === 'klein' || listed.some((e) => e.id === k));
  // ChatGPT Image (Codex) and Nano Banana (Antigravity) on the person's own subscriptions (docs/FRONTIER-CLIS.md).
  const frontier = useFrontierEngines();
  const available: (ImageEngineId | FrontierEngineId)[] = [...local, ...frontier];
  const [choice, setChoice] = useState<ImageEngineId | FrontierEngineId>('klein');
  const viaCli = isFrontierEngine(choice) ? choice : null;
  const engine: ImageEngineId = viaCli ? 'klein' : (choice as ImageEngineId);
  const setEngine = (e: ImageEngineId): void => setChoice(e);
  const [cliBusy, setCliBusy] = useState(false);
  const [cliError, setCliError] = useState<string | null>(null);
  const [cliResults, setCliResults] = useState<FrontierImageResult[]>([]);
  const engineInfo = (id: ImageEngineId | FrontierEngineId): { label: string; sub: string } => (isFrontierEngine(id) ? FRONTIER_ENGINES[id] : IMAGE_ENGINES[id]);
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
  const [lora, setLora] = useState('');
  // Tests on Max (11 Dec): the trained look shows reliably at about 1.5 on the 4-step model, weakly at 1.
  const [loraScale, setLoraScale] = useState(1.5);
  const [tried, setTried] = useState(false);
  const { error, send, clear, adopt } = useSubmit(ctx);
  const compare = useCompareMode('image', adopt);
  // Image LoRAs trained in the Training studio; a key without them (or an older server) simply shows no picker.
  const loras = useQuery('image-loras-usable', (signal) => api.training.imageLoras.usable({ signal }).catch(() => []), { refreshMs: 60_000 });
  const chosenLora = loras.data?.find((l) => l.id === lora) ?? null;
  const canRef = viaCli ? true : IMAGE_ENGINES[engine].refs;
  const pickEngine = (e: ImageEngineId | FrontierEngineId) => {
    // Steps follow the engine's default unless they were changed by hand.
    if (!isFrontierEngine(e) && steps === IMAGE_ENGINES[engine].steps) setSteps(IMAGE_ENGINES[e].steps);
    setChoice(e);
    setCliError(null);
    clear();
  };

  /** A reference picture as a data URL (a library picture is fetched with the page's credentials). */
  const dataUrlOf = async (source: ImgSource): Promise<string | null> => {
    if (source.dataUrl) return source.dataUrl;
    if (!source.fullUrl) return null;
    const res = await requestRaw('GET', source.fullUrl);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  };

  const askCli = async (which: FrontierEngineId): Promise<void> => {
    setCliBusy(true);
    setCliError(null);
    try {
      const images = (await Promise.all(refs.map(dataUrlOf))).filter((x): x is string => Boolean(x));
      const size = preset === 'portrait' || preset === 'landscape' ? preset : 'square';
      const result = await frontierApi.images({ provider: FRONTIER_ENGINES[which].provider, prompt: prompt.trim(), images, count: variations, size, model: null });
      setCliResults((r) => [result, ...r].slice(0, 6));
      setTried(false);
    } catch (e) {
      setCliError(e instanceof ApiError ? e.message : String(e));
    } finally {
      setCliBusy(false);
    }
  };

  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'reference') {
      setMode('generate');
      setEngine('klein');
      setRefs((r) => [...r.filter((x) => x.key !== h.job.id), sourceOfJob(h.job)].slice(-4));
    } else if (h.action === 'source') {
      setMode('cutout');
      setCutSrc([sourceOfJob(h.job)]);
    } else if (h.job.kind === 'image') {
      setMode('generate');
      setPrompt(promptOf(h.job));
      const w = num(h.job.params['width'], 1024);
      const hh = num(h.job.params['height'], 1024);
      setWidth(w);
      setHeight(hh);
      setPreset(SIZE_PRESETS.find((p) => p.w === w && p.h === hh)?.id ?? 'custom');
      const e: ImageEngineId = h.job.params['engine'] === 'zimage' ? 'zimage' : 'klein';
      setEngine(e);
      setSteps(num(h.job.params['steps'], IMAGE_ENGINES[e].steps));
      setSeed(seedText(h.job.params['seed']));
    }
  });

  const pick = (id: PresetId) => {
    setPreset(id);
    const p = SIZE_PRESETS.find((x) => x.id === id);
    if (p && p.w) { setWidth(p.w); setHeight(p.h); }
  };

  const promptErr = tried && mode === 'generate' && !prompt.trim() ? 'Describe the picture you want.' : prompt.length > 8000 ? 'Keep the prompt under 8,000 characters.' : undefined;
  const cutErr = tried && mode === 'cutout' && cutSrc.length === 0;

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (mode === 'cutout') {
      const source = cutSrc[0];
      if (!source) return;
      const body: CutoutRequest = { ...(source.jobId ? { image_id: source.jobId } : { image: source.dataUrl ?? '' }), ...nameOf(name) };
      if (await send('cutout', () => body as Body)) { setCutSrc([]); setTried(false); }
      return;
    }
    if (!prompt.trim() || prompt.length > 8000) return;
    if (viaCli) {
      await askCli(viaCli);
      return;
    }
    const usable = canRef ? refs : [];
    const uploads = usable.flatMap((r) => (r.dataUrl ? [r.dataUrl] : []));
    const ids = usable.flatMap((r) => (r.jobId ? [r.jobId] : []));
    // An omitted seed means 42 on the server; `null` asks for a random one.
    const body: ImageRequest = {
      prompt: prompt.trim(), ...(engine === 'klein' ? {} : { engine }), width, height, steps, variations, seed: seed ? Number(seed) : null, ...nameOf(name),
      ...(uploads.length ? { reference_images_base64: uploads } : {}), ...(ids.length ? { reference_image_ids: ids } : {}),
      ...(chosenLora && engine === 'klein' ? { loras: [{ id: chosenLora.id, scale: loraScale }] } : {}),
    };
    if (compare.on) {
      if (await compare.submit(() => body as unknown as Body)) setTried(false);
      return;
    }
    if (await send('image', () => body as unknown as Body)) setTried(false);
  };

  return (
    <form className="st-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <Segmented
        aria-label="Mode"
        className="st-mode"
        value={mode}
        onChange={(m) => { setMode(m); clear(); }}
        options={[{ value: 'generate', label: 'Generate', icon: <Sparkles size={14} /> }, { value: 'cutout', label: 'Cutout', icon: <Scissors size={14} /> }]}
      />
      {mode === 'generate' ? (
        <>
          {available.length > 1 && (
            <Field label={<Lbl icon={Cpu}>Model</Lbl>}>
              <div className="st-models" role="radiogroup" aria-label="Image model">
                {available.map((m) => (
                  <button key={m} type="button" role="radio" aria-checked={m === choice} className={`st-model st-model--logo${m === choice ? ' is-on' : ''}`} onClick={() => pickEngine(m)}>
                    <GeneratorAvatar kind="image" id={m} name={engineInfo(m).label} size={28} kindBadge={false} className="st-model__logo" />
                    <b>{engineInfo(m).label}</b>
                    <small>{engineInfo(m).sub}</small>
                    {m === choice && <motion.span layoutId="st-image-model-ring" className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
                  </button>
                ))}
              </div>
            </Field>
          )}
          {viaCli && <FrontierNote engine={viaCli} />}
          <PromptField value={prompt} onChange={setPrompt} error={promptErr} placeholder="A ringed gas giant rising over a frozen moon, volumetric light" ideas={IMAGE_IDEAS} />
          <Field label={<Lbl icon={Proportions}>Size</Lbl>}>
            <ShapeTiles label="Size" value={preset} onChange={pick} options={SIZE_PRESETS.map((p) => ({ ...p, sub: p.w ? `${p.w}×${p.h}` : `${width}×${height}` }))} />
          </Field>
          {preset === 'custom' && !viaCli && (
            <div className="st-pair">
              <NumberField label="Width" value={width} onChange={setWidth} min={256} max={1536} step={16} suffix="px" hint="Multiple of 16." />
              <NumberField label="Height" value={height} onChange={setHeight} min={256} max={1536} step={16} suffix="px" />
            </div>
          )}
          {(!compare.on || viaCli) && <VariationsField value={variations} onChange={setVariations} noun="image" />}
          {!viaCli && compare.panel({ prompt, seed, noun: 'image' })}
          {canRef ? (
            <Field label={<Lbl icon={ImagePlus}>Reference images</Lbl>} optional hint="Steer subject and style with up to four pictures." action={<CastPicker action="Put a character in the picture" onPick={(c) => setRefs((r) => withCast(r, c, 4))} />}>
              <ImageDrop value={refs} onChange={setRefs} max={4} gallery={ctx.library} compact prompt="Drop reference pictures" />
            </Field>
          ) : (
            <p className="st-hint">{IMAGE_ENGINES[engine].label} makes pictures from text only: pick FLUX.2 Klein to edit or use reference pictures.</p>
          )}
          {engine === 'klein' && !viaCli && Boolean(loras.data?.length) && (
            <Field
              label={<Lbl icon={Wand2}>LoRA</Lbl>}
              optional
              hint={chosenLora ? `Put ${chosenLora.trigger} in the prompt to call it up.` : 'A style, character or product you trained in Training → Voices & images.'}
            >
              <Select value={lora} onChange={setLora} options={[{ value: '', label: 'None' }, ...(loras.data ?? []).map((l) => ({ value: l.id, label: `${l.name} (${l.trigger})` }))]} />
              {chosenLora && <Slider label="Strength" value={loraScale} onChange={setLoraScale} min={0} max={2} step={0.05} format={(v) => v.toFixed(2)} />}
            </Field>
          )}
          {viaCli ? (
            <div className="st-go">
              {cliError && <Callout tone="danger" title={`${FRONTIER_ENGINES[viaCli].label} did not make it`} className="st-go__error">{cliError}</Callout>}
              <div className="st-go__row">
                <Button type="submit" variant="gold" size="lg" block loading={cliBusy} icon={<Sparkles size={17} />} className="st-go__btn">
                  {variations > 1 ? `Ask ${FRONTIER_ENGINES[viaCli].label} for ${variations}` : `Ask ${FRONTIER_ENGINES[viaCli].label}`}
                </Button>
              </div>
            </div>
          ) : (<>
          <Disclosure summary={`${steps} steps · seed ${seed || 'random'}`}>
            <Slider label="Steps" value={steps} onChange={setSteps} min={1} max={12} format={(v) => `${v}`} />
            <p className="st-hint">{engine === 'zimage' ? 'Z-Image-Turbo is tuned for 8 steps; 4 is about twice as fast and looks nearly as good.' : 'The model is distilled: 4 steps is the sweet spot. More steps trade time for detail.'}</p>
            <SeedField value={seed} onChange={setSeed} />
            <NameField value={name} onChange={setName} />
          </Disclosure>
          <GenerateBar ctx={ctx} error={error} label={compare.on ? compare.label('image') : variations > 1 ? `Generate ${variations} images` : 'Generate image'} {...(compare.on ? { icon: compare.icon } : {})} estimate={ctx.estimate} />
          {compare.dialog}
          </>)}
          <FrontierResults results={cliResults} onReference={(dataUrl, name) => setRefs((r) => [...r, { key: `cli-${Date.now()}`, name, dataUrl }].slice(-4))} />
        </>
      ) : (
        <>
          <Field label={<Lbl icon={Images}>Picture</Lbl>} error={cutErr ? 'Add the picture to cut out.' : undefined} hint="The subject is kept, the background becomes transparent.">
            <ImageDrop value={cutSrc} onChange={setCutSrc} gallery={ctx.library} invalid={cutErr} prompt="Drop the picture to cut out" />
          </Field>
          <NameField value={name} onChange={setName} />
          <GenerateBar ctx={ctx} error={error} label="Remove background" icon={<Scissors size={17} />} estimate={ctx.estimate} />
        </>
      )}
    </form>
  );
}

// ------------------------------------------------------------------ 3D

const RESOLUTION_HINT: Record<string, string> = { '512': 'Fastest, coarse', '1024': 'Even detail', '1024_cascade': 'Good detail', '1536_cascade': 'Finest, slowest' };

export function AssetForm({ ctx }: { ctx: FormCtx }) {
  const engines = useQuery('studio-engines', (signal) => api.studio.engines({ signal }), { refreshMs: 15_000 });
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
  const { error, send, adopt } = useSubmit(ctx);
  // "Make side and back views first" (multiview3d.tsx): one picture, extra views drawn by the image model, one model.
  const [views, setViews] = useState(false);
  const [angles, setAngles] = useState<MultiviewAngleId[]>([...MULTIVIEW_DEFAULT_ANGLES]);
  const [subject, setSubject] = useState('');
  // Off by default: an ordinary photo would otherwise be refused by the 3D route only after every view was drawn.
  const [frontIsCutout, setFrontIsCutout] = useState(false);
  const chain = useMultiviewChain();

  const list = engines.data?.engines ?? [];
  const engine = list.find((e) => e.id === engineId) ?? list[0];
  const maxImages = engine?.features.multiview ? 8 : 1;
  const canViews = !!engine?.features.multiview && src.length <= 1;
  const viewsOn = views && canViews;
  const reviewing = viewsOn && chain.phase !== 'setup';
  const res = resolution && engine?.resolutions.includes(resolution) ? resolution : (engine?.default_resolution ?? null);
  useEffect(() => { if (src.length > maxImages) setSrc((s) => s.slice(0, maxImages)); }, [maxImages, src.length]);

  useHandoff(ctx.handoff, (h) => {
    if (h.action === 'source') {
      chain.reset();
      setSrc([sourceOfJob(h.job)]);
      if (!name && h.job.name) setName(h.job.name);
    } else if (h.action === 'load') {
      const p = h.job.params;
      setSeed(seedText(p['seed']));
      if (typeof p['engine'] === 'string') setEngineId(p['engine']);
      if (typeof p['resolution'] === 'string') setResolution(p['resolution']);
      if (p['mode'] === 'stochastic' || p['mode'] === 'multidiffusion') setMode(p['mode']);
      setSmooth(p['smooth_shading'] === true);
      if (p['params'] && typeof p['params'] === 'object') setParams(p['params'] as Record<string, number>);
    }
  });

  const err = tried && src.length === 0;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (src.length === 0 || !engine) return;
    const front = src[0];
    if (viewsOn && front) {
      if (chain.phase === 'setup') { chain.start(front, angles, { subject, name }); return; }
      if (chain.phase !== 'views' || !chain.summary.canBuild) return;
      const changedParams = Object.fromEntries(Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default));
      // A gallery picture is a cut-out when the server says so; an upload when the user says so.
      const isCutout = front.jobId ? front.cutout === true : frontIsCutout;
      const built = await chain.build(front, isCutout, (images) => send('3d', () => multiviewAssetRequest(images, {
        engine: engine.id, seed: seed ? Number(seed) : randomSeed(), variations, resolution: res, smooth_shading: smooth, params: changedParams, name,
      }) as unknown as Body));
      if (built) { setSrc([]); setName(''); setSubject(''); setTried(false); }
      return;
    }
    const picked = fromLibrary;
    const ok = picked ? await adopt(async () => {
      // One library picture: the server's own route removes the background and passes its file to the engine.
      const made = await api.studio.imageTo3d(picked.jobId as string, { ...(res ? { resolution: res } : {}), seed: seed ? Number(seed) : randomSeed(), ...nameOf(name), ...(picked.cutout ? { remove_background: false } : {}) });
      return [await api.jobs.get(made.job_id)];
    }) : await send('3d', async () => {
      // Uploads go as they are (the route only takes cut-outs: a transparent or solid black background).
      const images = await Promise.all(src.map(dataOf));
      const changed = Object.fromEntries(Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default));
      const body: AssetRequest = {
        ...(images.length === 1 ? { image_base64: images[0] as string } : { images_base64: images }),
        engine: engine.id as AssetRequest['engine'],
        // Omitted, the seed is 42 on this route: "random" is rolled here.
        seed: seed ? Number(seed) : randomSeed(),
        variations,
        ...(res ? { resolution: res } : {}),
        ...(images.length > 1 ? { mode } : {}),
        ...(smooth ? { smooth_shading: true } : {}),
        ...(Object.keys(changed).length ? { params: changed } : {}),
        ...nameOf(name),
      };
      return body as unknown as Body;
    });
    if (ok) { setSrc([]); setName(''); setTried(false); }
  };

  /** A single picture from the gallery goes through `POST /v1/images/{id}/to-3d`, which has fewer settings. */
  const fromLibrary = !viewsOn && src.length === 1 && src[0]?.jobId && ctx.library ? src[0] : null;
  const tuned = engine ? Object.entries(params).filter(([k, v]) => engine.params[k] && v !== engine.params[k]?.default).length : 0;

  return (
    <form className="st-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <Field label={<Lbl icon={Cpu}>Engine</Lbl>}>
        {engines.loading ? <Skeleton height={58} radius={12} /> : list.length === 0 ? (
          <Callout tone="warn" title="The engines could not be read">{engines.error?.message ?? 'The server listed no 3D engine.'}</Callout>
        ) : (
          <div className="st-models" role="radiogroup" aria-label="3D engine">
            {list.map((e) => (
              <button key={e.id} type="button" role="radio" aria-checked={e.id === engine?.id} className={`st-model st-model--logo${e.id === engine?.id ? ' is-on' : ''}`} onClick={() => setEngineId(e.id)}>
                <GeneratorAvatar kind="3d" id={e.id} name={e.name} size={28} kindBadge={false} className="st-model__logo" />
                <b>{e.name}</b>
                <small>{!e.available ? 'Not available' : e.features.multiview ? 'Up to 8 views' : 'Single picture'}{e.queued > 0 ? ` · ${e.queued} waiting` : ''}</small>
                {e.id === engine?.id && <motion.span layoutId="st-engine-ring" className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
              </button>
            ))}
          </div>
        )}
      </Field>
      {engine && !engine.available && <Callout tone="warn" title={`${engine.name} is not available`}>{engine.reason ?? 'The server did not say why.'}</Callout>}
      {!reviewing && (
        <Field label={<Lbl icon={Images}>{maxImages > 1 && !viewsOn ? 'Source images' : 'Source image'}</Lbl>} error={err ? 'Add a picture to turn into a model.' : undefined} >
          <ImageDrop value={src} onChange={setSrc} max={viewsOn ? 1 : maxImages} gallery={ctx.library} invalid={err} compact={src.length > 1} prompt={viewsOn ? 'Drop one picture of the object' : 'Drop a cut-out of one object'} />
        </Field>
      )}
      {canViews && !reviewing && (
        <div className="mv-intro" data-testid="multiview-option">
          <span className="mv-intro__icon" aria-hidden><Rotate3d size={18} /></span>
          <Switch checked={views} onChange={setViews} label="Make side and back views first" description="One picture is enough: the image model draws the object from other sides, you check them, and the 3D model is built from all of them. Better backs and sides; takes a few minutes longer." />
        </div>
      )}
      {viewsOn && !reviewing && <MultiviewSetup angles={angles} onAngles={setAngles} subject={subject} onSubject={setSubject} frontIsCutout={frontIsCutout} onFrontIsCutout={setFrontIsCutout} source={src[0] ?? null} />}
      {reviewing && src[0] && <MultiviewReview chain={chain} source={src[0]} />}
      {viewsOn && !reviewing && chain.error && <Callout tone="danger" title="That did not work">{chain.error}</Callout>}
      {!viewsOn && <p className="st-hint">The model is made from a cut-out: one object, fully in frame, on a transparent or solid black background{maxImages > 1 ? '; several pictures are views of the same object' : ''}.{ctx.library ? ' A picture from the gallery has its background removed by the server first.' : ''}</p>}
      {fromLibrary && <Callout tone="info" title="From the gallery">The server makes this model with the standard engine and one result. Detail, seed and name apply; engine settings and variations are for uploads.</Callout>}
      {engine && engine.resolutions.length > 1 && (
        <Field label={<Lbl icon={Gauge}>Detail</Lbl>} hint={res ? RESOLUTION_HINT[res] : undefined}>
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
        {engine && engine.resolutions.length > Object.keys(engine.presets).length && (
          <Field label="Resolution">
            <Select<string> value={res ?? ''} onChange={setResolution} options={engine.resolutions.map((r) => ({ value: r, label: r.replace('_', ' ') }))} aria-label="Resolution" />
          </Field>
        )}
        <SeedField value={seed} onChange={setSeed} />
        <Switch checked={smooth} onChange={setSmooth} label="Smooth shading" description="Soften the facets of the mesh in the viewer and the GLB." />
        {engine && Object.entries(engine.params).map(([key, rule]) => (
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
          estimate={ctx.estimate}
        />
      ) : (
        <GenerateBar ctx={{ ...ctx, canCreate: ctx.canCreate && !!engine?.available, denyReason: ctx.canCreate ? (engine?.reason ?? 'This engine is not available right now.') : ctx.denyReason }} error={error} label={variations > 1 ? `Generate ${variations} models` : 'Generate 3D model'} estimate={ctx.estimate} />
      )}
    </form>
  );
}

// ------------------------------------------------------------------ sound

// `SOUND_ENGINES` of the server (generators/kinds.ts). Each engine has its own length cap (shared sound-knobs.ts).
const SOUND_ENGINES: Record<SoundEngineId, { label: string; sub: string; steps: number; cfg: number }> = {
  moss: { label: 'MOSS-SoundEffect', sub: 'Mono, 48 kHz · up to 30 s', steps: 40, cfg: 4 },
  sa3: { label: 'Stable Audio 3', sub: 'Stereo, 44.1 kHz · up to 47 s', steps: 8, cfg: 1 },
};
const SOUND_IDEAS = ['Heavy metal hatch slamming shut with an echo', 'Rain on a tin roof with distant traffic', 'Soft, bright confirmation chime'];

export function SoundForm({ ctx }: { ctx: FormCtx }) {
  const [engine, setEngine] = useState<SoundEngineId>('moss');
  const [prompt, setPrompt] = useState('');
  const [seconds, setSeconds] = useState(5);
  /** 0 = the engine's default. */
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
  const { error, send, adopt } = useSubmit(ctx);
  const compare = useCompareMode('sound', adopt);
  const negId = useId();
  const defaults = SOUND_ENGINES[engine];
  const pickEngine = (e: SoundEngineId) => { setEngine(e); setSeconds((s) => clampSoundSeconds(s, e)); };
  useHandoff(ctx.handoff, (h) => {
    if (h.action !== 'load') return;
    const p = h.job.params;
    const e: SoundEngineId = p['engine'] === 'sa3' ? 'sa3' : 'moss';
    setEngine(e);
    setPrompt(promptOf(h.job));
    setSeconds(num(p['seconds'], 5));
    setSteps(num(p['steps'], 0) === SOUND_ENGINES[e].steps ? 0 : num(p['steps'], 0));
    setCfg(num(p['cfg_scale'], 0) === SOUND_ENGINES[e].cfg ? 0 : num(p['cfg_scale'], 0));
    setNegative(str(p['negative_prompt']));
    setNormalize(p['normalize'] !== false);
    setSeed(seedText(p['seed']));
    setWin(num(p['window_seconds'], SOUND_WINDOW_AUTO));
  });
  const err = tried && prompt.trim().length < 2 ? 'Describe the sound you want.' : prompt.length > 600 ? 'Keep it under 600 characters.' : undefined;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (prompt.trim().length < 2 || prompt.length > 600) return;
    const body: SoundRequest = {
      prompt: prompt.trim(), engine, seconds, variations, ...(steps > 0 ? { steps } : {}), ...(cfg > 0 ? { cfg_scale: cfg } : {}), ...(seed ? { seed: Number(seed) } : {}),
      ...(negative.trim() ? { negative_prompt: negative.trim() } : {}), ...(normalize ? {} : { normalize: false }), ...soundWindowField(engine, win, seconds), ...nameOf(name),
    };
    if (compare.on) {
      if (await compare.submit(() => body as unknown as Body)) setTried(false);
      return;
    }
    if (await send('sound', () => body as unknown as Body)) setTried(false);
  };
  return (
    <form className="st-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <Field label={<Lbl icon={Cpu}>Engine</Lbl>}>
        <div className="st-models" role="radiogroup" aria-label="Sound engine">
          {(Object.keys(SOUND_ENGINES) as SoundEngineId[]).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={m === engine} className={`st-model st-model--logo${m === engine ? ' is-on' : ''}`} onClick={() => pickEngine(m)}>
              <GeneratorAvatar kind="sound" id={m} name={SOUND_ENGINES[m].label} size={28} kindBadge={false} className="st-model__logo" />
              <b>{SOUND_ENGINES[m].label}</b>
              <small>{SOUND_ENGINES[m].sub}</small>
              {m === engine && <motion.span layoutId="st-model-ring" className="st-shape__ring" transition={{ type: 'spring', stiffness: 480, damping: 36 }} />}
            </button>
          ))}
        </div>
      </Field>
      <PromptField value={prompt} onChange={setPrompt} error={err} rows={3} max={600} placeholder="Old wooden door creaking open slowly" ideas={SOUND_IDEAS} />
      <Slider label={<Lbl icon={Timer}>Length</Lbl>} value={seconds} onChange={setSeconds} min={0.5} max={SOUND_ENGINE_MAX_SECONDS[engine]} step={0.5} format={(v) => `${v.toFixed(1)} s`} />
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
      <GenerateBar ctx={ctx} error={error} label={compare.on ? compare.label('take') : variations > 1 ? `Generate ${variations} takes` : 'Generate sound'} {...(compare.on ? { icon: compare.icon } : {})} estimate={ctx.estimate} />
      {compare.dialog}
    </form>
  );
}

// ------------------------------------------------------------------ video

// `VIDEO_SIZES` of the server: both resolutions offer these ratios; `auto` follows the first picture, else 16:9.
const ASPECTS: { id: VideoAspect; label: string; w: number; h: number }[] = [
  { id: 'auto', label: 'Auto', w: 0, h: 0 }, { id: '16:9', label: 'Wide', w: 16, h: 9 }, { id: '9:16', label: 'Tall', w: 9, h: 16 }, { id: '1:1', label: 'Square', w: 1, h: 1 },
  { id: '4:3', label: 'Classic', w: 4, h: 3 }, { id: '3:4', label: 'Portrait', w: 3, h: 4 },
];
const QUALITY_HINT = { fast: '4 steps: a quick look at the motion.', quality: '8 steps: cleaner frames, about twice the time.' } as const;
const VIDEO_IDEAS = ['Side view of a fox trotting through fresh snow', 'Campfire at night, sparks drifting up, seamless loop', 'Slow push-in on a ringed planet'];
const ROLES = [{ value: 'subject', label: 'Subject' }, { value: 'object', label: 'Object' }, { value: 'scene', label: 'Scene' }] as const;
type Role = (typeof ROLES)[number]['value'];
const FPS = 16;
/** The frame count the server derives from a length: a multiple of four plus one, 17 to 81. */
const framesFor = (seconds: number): number => Math.max(17, Math.min(81, Math.round((seconds * FPS) / 4) * 4 + 1));

interface Keyframe { src: ImgSource; at: number }
interface Reference { src: ImgSource; role: Role }

export function VideoForm({ ctx }: { ctx: FormCtx }) {
  const [prompt, setPrompt] = useState('');
  const [start, setStart] = useState<ImgSource[]>([]);
  const [keyframes, setKeyframes] = useState<Keyframe[]>([]);
  const [references, setReferences] = useState<Reference[]>([]);
  const [castNote, setCastNote] = useState<string | null>(null);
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
  const { error, send, adopt } = useSubmit(ctx);
  const compare = useCompareMode('video', adopt);
  const negId = useId();
  useHandoff(ctx.handoff, (h) => {
    // A video hands over its last frame: the next clip continues where it ended.
    if (h.action === 'source') { setStart([h.job.kind === 'video' ? lastFrameOf(h.job) : sourceOfJob(h.job)]); return; }
    if (h.action !== 'load') return;
    const p = h.job.params;
    setPrompt(promptOf(h.job));
    setSeconds(Math.min(5, Math.max(1, num(p['seconds'], 5))));
    if (p['resolution'] === '480p' || p['resolution'] === '720p') setResolution(p['resolution']);
    const a = ASPECTS.find((x) => x.id === p['aspect']);
    if (a) setAspect(a.id);
    if (p['quality'] === 'fast' || p['quality'] === 'quality') setQuality(p['quality']);
    setGuidance(num(p['guidance'], 1));
    setConditioning(num(p['conditioning_scale'], 1));
    setNegative(str(p['negative_prompt']));
    setSeed(seedText(p['seed']));
  });

  const setKeySources = (list: ImgSource[]) =>
    setKeyframes((prev) => list.map((s, i) => prev.find((k) => k.src.key === s.key) ?? { src: s, at: list.length === 1 ? 1 : Math.round(((i + 1) / (list.length + 1)) * 100) / 100 }));
  const setRefSources = (list: ImgSource[]) => setReferences((prev) => list.map((s) => prev.find((r) => r.src.key === s.key) ?? { src: s, role: 'subject' }));

  const err = tried && prompt.trim().length < 2 ? 'Describe the shot in a few words.' : prompt.length > 2000 ? 'Keep it under 2,000 characters.' : undefined;
  const frames = framesFor(seconds);
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (prompt.trim().length < 2 || prompt.length > 2000) return;
    const build = async (): Promise<Body> => {
      const body: VideoRequest = { prompt: prompt.trim(), seconds, resolution, aspect, quality, variations, ...(seed ? { seed: Number(seed) } : {}), ...nameOf(name) };
      if (start[0]) body.image = await dataOf(start[0]);
      if (keyframes.length) body.keyframes = await Promise.all(keyframes.map(async (k) => ({ image: await dataOf(k.src), position: k.at })));
      if (references.length) body.references = await Promise.all(references.map(async (r) => ({ image: await dataOf(r.src), role: r.role })));
      if (steps > 0) body.steps = steps;
      if (guidance !== 1) body.guidance = guidance;
      if (conditioning !== 1) body.conditioning_scale = conditioning;
      if (negative.trim()) body.negative_prompt = negative.trim();
      return body as unknown as Body;
    };
    const ok = compare.on ? await compare.submit(build) : await send('video', build);
    if (ok) setTried(false);
  };

  return (
    <form className="st-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <PromptField icon={Clapperboard} value={prompt} onChange={setPrompt} error={err} max={2000} placeholder="A paper boat drifting down a rain gutter, macro shot" ideas={VIDEO_IDEAS} />
      <Field
        label={<Lbl icon={ImagePlus}>Start image</Lbl>}
        optional
        hint={castNote ?? 'The clip begins on this frame.'}
        action={<CastPicker action="Cast a character in the clip" onPick={(c) => {
          // A character is cast as a subject reference (its portrait and full-body view); the start frame stays free.
          setReferences((prev) => withCast(prev.map((r) => r.src), c, 3, 2).map((src) => prev.find((r) => r.src.key === src.key) ?? { src, role: 'subject' as Role }));
          setCastNote(`${c.name} is cast: added to the reference images below.`);
        }} />}
      >
        <ImageDrop value={start} onChange={setStart} gallery={ctx.library} compact maxMb={12} prompt="Drop a first frame" />
      </Field>
      <Slider label={<Lbl icon={Timer}>Length</Lbl>} value={seconds} onChange={setSeconds} min={1} max={5} step={0.25} format={(v) => `${((framesFor(v) - 1) / FPS).toFixed(2)} s · ${framesFor(v)} frames`} />
      <Field label={<Lbl icon={Ratio}>Aspect</Lbl>}>
        <ShapeTiles label="Aspect" value={aspect} onChange={setAspect} options={ASPECTS.map((a) => ({ id: a.id, label: a.label, w: a.w, h: a.h, sub: a.id === 'auto' ? 'from picture' : a.id }))} />
      </Field>
      <div className="st-pair">
        <Field label={<Lbl icon={MonitorPlay}>Resolution</Lbl>}>
          <Segmented aria-label="Resolution" value={resolution} onChange={setResolution} options={[{ value: '480p', label: '480p' }, { value: '720p', label: '720p' }]} />
        </Field>
        {!compare.on && <VariationsField value={variations} onChange={setVariations} noun="clip" />}
      </div>
      {compare.panel({ prompt, seed, noun: 'clip' })}
      <Field label={<Lbl icon={Sparkles}>Quality</Lbl>} hint={QUALITY_HINT[quality]}>
        <Segmented aria-label="Quality" value={quality} onChange={setQuality} options={[{ value: 'fast', label: 'Fast' }, { value: 'quality', label: 'Quality' }]} />
      </Field>
      <Disclosure summary={[keyframes.length ? `${keyframes.length} keyframes` : '', references.length ? `${references.length} references` : '', `seed ${seed || 'random'}`].filter(Boolean).join(' · ')}>
        <Field label="Keyframes" optional hint="Up to five frames the clip must pass through, at a position along its length.">
          <ImageDrop value={keyframes.map((k) => k.src)} onChange={setKeySources} max={5} gallery={ctx.library} compact maxMb={12} prompt="Drop keyframes" />
          {keyframes.length > 0 && (
            <ul className="st-keys">
              {keyframes.map((k, i) => (
                <li key={k.src.key}>
                  <SourceThumb source={k.src} />
                  <Slider
                    label={`Keyframe ${i + 1}`}
                    value={Math.round(k.at * 100)}
                    min={0}
                    max={100}
                    step={5}
                    format={(v) => `${v}% · frame ${Math.round((v / 100) * (frames - 1)) + 1}`}
                    onChange={(v) => setKeyframes((list) => list.map((x) => (x.src.key === k.src.key ? { ...x, at: v / 100 } : x)))}
                  />
                </li>
              ))}
            </ul>
          )}
        </Field>
        <Field label="Reference images" optional hint="Up to three pictures that steer the clip without fixing a frame.">
          <ImageDrop value={references.map((r) => r.src)} onChange={setRefSources} max={3} gallery={ctx.library} compact maxMb={12} prompt="Drop reference pictures" />
          {references.length > 0 && (
            <ul className="st-keys">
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
      <GenerateBar ctx={ctx} error={error} label={compare.on ? compare.label('clip') : variations > 1 ? `Generate ${variations} clips` : 'Generate video'} {...(compare.on ? { icon: compare.icon } : {})} estimate={ctx.estimate} />
      {compare.dialog}
    </form>
  );
}

export function StudioForm({ kind, ctx }: { kind: StudioTabId; ctx: FormCtx }) {
  switch (kind) {
    case 'images': return <ImageForm ctx={ctx} />;
    case '3d': return <AssetForm ctx={ctx} />;
    case 'sound': return <SoundForm ctx={ctx} />;
    case 'music': return <MusicForm ctx={ctx} />;
    case 'video': return <VideoModes ctx={ctx} create={<VideoForm ctx={ctx} />} />;
    default: return null;
  }
}
