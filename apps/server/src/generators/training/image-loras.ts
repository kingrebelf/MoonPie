import { statSync } from 'node:fs';
import {
  IMAGE_LORAS_PER_IMAGE, ImageLoraEstimateRequestSchema, ImageLoraRequestSchema, ImageLoraUseSchema, MEDIA_TRAINING_ROUTES, autoImageLoraSteps, estimateImageLora, triggerFromName,
  type ImageLora, type ImageLoraEstimate, type ImageLoraKind, type ImageLoraRequestParsed, type ImageLoraState, type UsableImageLora,
} from '@moonpie/shared';
import type { Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import { ApiError } from '../../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../../http/registry.js';
import { refuseInIncognito } from '../../incognito.js';
import { errorMessage, isRecord } from '../../util/misc.js';
import { sendFile } from '../files.js';
import type { JobRecord, JobService } from '../jobs.js';
import type { PoolScheduler } from '../../pool/scheduler.js';
import type { DatasetStore } from './datasets.js';
import type { DatasetImages } from './library/images.js';
import { parseJsonObject, type TeacherCall } from './synth.js';

/**
 * Image LoRAs (docs/TRAINING.md "Image LoRAs"): a style, a character or a product taught to FLUX.2 Klein 4B from an
 * image dataset of the Dataset Library. A run is a job of kind `train` on the image worker (op `train_lora`,
 * workers/image/lora_train.py) with `meta.image_lora`; the finished adapter stays in the job folder and is merged into
 * the image model by `POST /v1/images/generations` `loras: [{id, scale}]`.
 *
 * The teacher (a chat model of the LLM library) runs first, as the job's preparer: it rewrites every caption the way
 * this kind of LoRA learns best (the subject's fixed looks left to the trigger word, the style never named) and writes
 * preview prompts. It reads captions, not pictures: caption the set first (Dataset Library → Auto-caption, a vision
 * model) when the pictures have none.
 */

export const IMAGE_LORA_MODEL = 'image';
export const IMAGE_LORA_PREPARER = 'image_lora_teacher';
const LORA_FILE = 'lora.safetensors';
const TEACHER_CONCURRENCY = 4;

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// ---- the teacher's prompts (pure, tested) ---------------------------------------------------------------------------

const RULES: Record<ImageLoraKind, (trigger: string) => string> = {
  character: (t) =>
    `The LoRA teaches one person or character, called "${t}". Start the caption with "${t}" as the subject's name. Describe what changes from picture to picture (pose, expression, clothing, action, setting, lighting, framing, camera angle). Do NOT describe the subject's fixed features (face, eye and hair colour, hairstyle, body, age, skin): the LoRA must learn those and tie them to "${t}".`,
  product: (t) =>
    `The LoRA teaches one product or object, called "${t}". Start the caption with "${t}" as the object's name. Describe its surroundings, what it stands on, the angle, the light, its size in the frame and anything else in the picture. Do NOT describe the object's own shape, colours, materials, logo or text: the LoRA must learn those and tie them to "${t}".`,
  style: (t) =>
    `The LoRA teaches a visual style, called "${t}". Start the caption with "${t} style," and then describe only the content (subjects, objects, setting, composition, light). Never name or describe the style itself, the medium, the technique, the colour palette or an artist.`,
};

export function captionMessages(kind: ImageLoraKind, trigger: string, caption: string, tags: readonly string[]): { role: 'system' | 'user'; content: string }[] {
  return [
    { role: 'system', content: 'You rewrite image captions for training an image LoRA. Answer with the new caption only: one line, under 60 words, no quotes, no notes. Never invent details the caption does not give.' },
    { role: 'user', content: `${RULES[kind](trigger)}\n\nCaption: ${caption}${tags.length ? `\nTags: ${tags.slice(0, 30).join(', ')}` : ''}` },
  ];
}

/** The teacher's answer as a caption: one line, the trigger in it (put in front when the teacher left it out). */
export function cleanCaption(answer: string, trigger: string, kind: ImageLoraKind): string | null {
  let line = answer.replace(/<think>[\s\S]*?<\/think>/g, '').trim().split('\n').find((l) => l.trim())?.trim() ?? '';
  line = line.replace(/^(caption|new caption)\s*:\s*/i, '').replace(/^["'“]|["'”]$/g, '').trim();
  if (line.length < 3 || line.length > 600) return null;
  if (!line.toLowerCase().includes(trigger.toLowerCase())) line = `${kind === 'style' ? `${trigger} style` : trigger}, ${line}`;
  return line;
}

/** A caption with the trigger in front (no teacher, or the teacher failed on it). */
export function withTrigger(caption: string, trigger: string, kind: ImageLoraKind): string {
  const lead = kind === 'style' ? `${trigger} style` : trigger;
  if (!caption) return lead;
  return caption.toLowerCase().startsWith(trigger.toLowerCase()) ? caption : `${lead}, ${caption}`;
}

export function promptMessages(kind: ImageLoraKind, trigger: string, captions: readonly string[], count: number): { role: 'system' | 'user'; content: string }[] {
  const what = kind === 'style' ? `pictures in the "${trigger} style" of subjects the training set does not show` : kind === 'product' ? `the object "${trigger}" in new settings, angles and light` : `"${trigger}" in new places, outfits and moods`;
  return [
    { role: 'system', content: 'You write test prompts for a newly trained image LoRA. Answer with ONE JSON object: {"prompts": ["...", "..."]}.' },
    { role: 'user', content: `Write ${count} short, varied image prompts (one sentence each) that show ${what}. Each prompt must contain "${trigger}".\n\nSome captions of the training pictures:\n${captions.slice(0, 8).map((c) => `- ${c}`).join('\n') || '- (none)'}` },
  ];
}

export function parsePrompts(answer: string, trigger: string, count: number): string[] {
  const parsed = parseJsonObject(answer);
  const list = Array.isArray(parsed?.prompts) ? parsed.prompts : [];
  return list
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 3)
    .map((p) => (p.toLowerCase().includes(trigger.toLowerCase()) ? p.trim() : `${trigger}, ${p.trim()}`).slice(0, 500))
    .slice(0, count);
}

/** Default preview prompts when there is no teacher. */
export function fallbackPrompts(kind: ImageLoraKind, trigger: string): string[] {
  if (kind === 'style') return [`${trigger} style, a lighthouse on a cliff at dusk`, `${trigger} style, a portrait of an old fisherman`, `${trigger} style, a busy city street in the rain`];
  if (kind === 'product') return [`${trigger} on a wooden table by a sunny window`, `${trigger} held in a hand, outdoors`, `${trigger} on a white studio background, product photo`];
  return [`${trigger} walking through a park in autumn`, `a close-up portrait of ${trigger}, soft window light`, `${trigger} in a café, laughing`];
}

// ---- the service ------------------------------------------------------------------------------------------------------

export interface ImageLoraDeps {
  ctx: AppContext;
  jobs: JobService;
  pool: PoolScheduler;
  datasets: DatasetStore;
  images: () => DatasetImages;
  teacherFor: (principal: Principal, model: string) => TeacherCall;
}

export class ImageLoras {
  /** Who started a run (in memory): the teacher calls the LLM as that person. After a restart the teacher is skipped. */
  private readonly starters = new Map<string, Principal>();

  constructor(private readonly deps: ImageLoraDeps) {
    deps.jobs.preparers.set(IMAGE_LORA_PREPARER, (record) => this.prepare(record));
  }

  private get jobs(): JobService {
    return this.deps.jobs;
  }

  require(principal: Principal, id: string): JobRecord {
    const record = this.jobs.require(principal, id, ['train'], 'Unknown image LoRA');
    if (record.params.meta.image_lora !== true) throw new ApiError(404, 'not_found', 'Unknown image LoRA');
    return record;
  }

  request(record: JobRecord): ImageLoraRequestParsed {
    return record.params.public as unknown as ImageLoraRequestParsed;
  }

  view(record: JobRecord): ImageLora {
    const request = this.request(record);
    const meta = record.params.meta;
    const result = record.params.result ?? {};
    const prepare = meta.prepare as { done?: boolean } | undefined;
    let state: ImageLoraState = record.state === 'loading' ? 'queued' : (record.state as ImageLoraState);
    if (record.state === 'running' && prepare && !prepare.done) state = 'preparing';
    const files = record.params.files ?? [];
    const base = `/v1/training/image-loras/${record.id}/files/`;
    const samples = (Array.isArray(result.samples) ? result.samples : Array.isArray(meta.live_samples) ? meta.live_samples : files.filter((f) => f.name.startsWith('samples/')).map((f) => ({ step: num((f as unknown as Record<string, unknown>).step), prompt: String((f as unknown as Record<string, unknown>).prompt ?? ''), file: f.name })))
      .filter((s): s is { step: number; prompt: string; file: string } => isRecord(s) && typeof s.file === 'string')
      .map((s) => ({ step: Number(s.step) || 0, prompt: String(s.prompt ?? ''), url: base + s.file }));
    const checkpoints = this.checkpoints(record);
    const finished = record.state === 'succeeded' ? this.jobs.file(record, LORA_FILE) : null;
    let bytes: number | null = null;
    if (finished) {
      try {
        bytes = statSync(finished).size;
      } catch {
        bytes = null;
      }
    }
    const live = isRecord(meta.live) ? meta.live : {};
    const spec = record.params.spec;
    return {
      id: record.id,
      name: request.name,
      kind: request.kind,
      trigger: String(meta.trigger ?? request.trigger ?? ''),
      dataset_id: request.dataset,
      dataset_name: typeof meta.dataset_name === 'string' ? meta.dataset_name : null,
      state,
      message: record.message ?? null,
      progress: record.progress,
      step: num(live.step) ?? num(result.steps),
      steps: num(spec.steps) ?? 0,
      loss: num(live.loss) ?? num(result.final_loss),
      eta_s: record.state === 'running' ? num(live.eta_s) : null,
      pictures: Array.isArray(spec.images) ? spec.images.length : num(meta.pictures) ?? 0,
      request,
      created_at: record.createdAt,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
      error: record.error?.message ?? null,
      samples,
      checkpoints,
      file_url: finished ? base + LORA_FILE : null,
      bytes,
      trained_on: typeof result.trained_on === 'string' ? (result.trained_on === 'distilled' ? 'distilled' : 'base') : null,
      sample_prompts: Array.isArray(spec.sample_prompts) ? (spec.sample_prompts as string[]) : [],
      notes: Array.isArray(meta.notes) ? (meta.notes as string[]) : [],
    };
  }

  /** Steps with a saved adapter file (checkpoints/step-N.safetensors), plus the final one. */
  private checkpoints(record: JobRecord): number[] {
    const steps = new Set<number>();
    for (const file of record.params.files ?? []) {
      const match = /^checkpoints\/step-(\d+)\.safetensors$/.exec(file.name);
      if (match) steps.add(Number(match[1]));
    }
    const final = num(record.params.result?.steps);
    if (record.state === 'succeeded' && final) steps.add(final);
    return [...steps].sort((a, b) => a - b);
  }

  list(principal: Principal): ImageLora[] {
    const page = this.jobs.list({ principal, kinds: ['train'], metaKind: 'image_lora', limit: 500, offset: 0 });
    return page.jobs.filter((record) => record.params.meta.image_lora === true).map((record) => this.view(record));
  }

  estimate(body: unknown): ImageLoraEstimate {
    const parsed = ImageLoraEstimateRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(400, 'invalid_request', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return estimateImageLora(parsed.data);
  }

  create(principal: Principal, cls: JobRecord['cls'] | undefined, body: unknown): ImageLora {
    const parsed = ImageLoraRequestSchema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(400, 'invalid_request', parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '), { param: String(parsed.error.issues[0]?.path[0] ?? '') });
    const request = parsed.data;
    const { pool, datasets, ctx } = this.deps;
    if (!pool.hasGenerator(IMAGE_LORA_MODEL)) throw new ApiError(503, 'model_unavailable', 'Training an image LoRA needs the image worker (FLUX.2 Klein 4B), which is not installed on this server');
    const dataset = datasets.require(principal, request.dataset);
    if (dataset.modality !== 'image') throw new ApiError(400, 'invalid_request', 'dataset must be an image dataset (Dataset Library → New → Image set)', { param: 'dataset' });
    if (dataset.state !== 'ready') throw new ApiError(409, 'conflict', `The dataset is ${dataset.state}; wait until it is ready`, { param: 'dataset' });
    const images = this.deps.images();
    const items = images.trainingItems(dataset, request.resolution);
    if (items.length < 4) throw new ApiError(400, 'invalid_request', `The dataset has ${items.length} usable pictures (not excluded or flagged); an image LoRA needs at least 4, ideally 15 to 40`, { param: 'dataset' });
    if (items.length > 2000) throw new ApiError(400, 'invalid_request', `The dataset has ${items.length} usable pictures; an image LoRA takes at most 2,000 (split the set, or use a version with fewer)`, { param: 'dataset' });
    const trigger = request.trigger || images.triggerOf(dataset) || triggerFromName(request.name);
    let teacher = request.teacher;
    const notes: string[] = [];
    if (teacher) {
      const model = teacher.model ?? ctx.models.defaultModel()?.id;
      if (!model) {
        notes.push('No chat model is set up, so the teacher was skipped: the captions are used as they are.');
        teacher = null;
      } else {
        ctx.llm.admit(principal, model, 'batch'); // 404 / 403 now, not in the background
        teacher = { ...teacher, model };
      }
    }
    const uncaptioned = items.filter((item) => !item.caption).length;
    if (uncaptioned) notes.push(`${uncaptioned} of ${items.length} pictures have no caption, so they train on the trigger word alone. Auto-caption the set first (a vision model) for a LoRA that follows prompts better.`);
    const steps = request.steps === 'auto' ? autoImageLoraSteps(items.length) : request.steps;
    const sampleEvery = request.checkpoints > 0 ? Math.max(50, Math.round(steps / (request.checkpoints + 1) / 50) * 50) : 0;
    const flip = request.flip ?? request.kind === 'style';
    const prompts = request.sample_prompts.length ? request.sample_prompts : teacher?.prompts ? [] : fallbackPrompts(request.kind, trigger);
    const id = this.jobs.newId('train');
    // Before submit: the job service starts the preparer at once.
    this.starters.set(id, principal);
    const record = this.jobs.submit({
      id,
      kind: 'train',
      model: IMAGE_LORA_MODEL,
      op: 'train_lora',
      spec: {
        images: items.map((item) => ({ path: item.path, caption: withTrigger(item.caption, trigger, request.kind), crop: item.crop })),
        steps, rank: request.rank, alpha: request.rank, learning_rate: request.learning_rate, resolution: request.resolution, flip,
        sample_prompts: prompts, sample_every: sampleEvery, trigger, seed: request.seed,
      },
      public: { ...request, trigger, steps } as unknown as Record<string, unknown>,
      meta: {
        image_lora: true, kind: 'image_lora', name: request.name.slice(0, 80), trigger, dataset_name: dataset.name, pictures: items.length, notes, wait_forever: true,
        raw_captions: items.map((item) => ({ caption: item.caption, tags: item.tags.slice(0, 30) })),
        ...(teacher ? { teacher, prepare: { type: IMAGE_LORA_PREPARER } } : {}),
      },
      principal,
      cls,
    });
    return this.view(record);
  }

  /** The teacher, before the job reaches the GPU: rewritten captions and preview prompts, merged into the spec. */
  private async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const meta = record.params.meta;
    const teacher = meta.teacher as { model: string; captions: boolean; prompts: boolean } | undefined;
    const principal = this.starters.get(record.id);
    const spec = record.params.spec as { images: { path: string; caption: string; crop: unknown }[]; sample_prompts: string[]; trigger: string };
    const request = this.request(record);
    const notes = Array.isArray(meta.notes) ? (meta.notes as string[]) : [];
    meta.notes = notes;
    if (!teacher || !principal) {
      if (teacher) notes.push('The server restarted before the teacher ran, so it was skipped: the captions are used as they are.');
      return { sample_prompts: spec.sample_prompts.length ? spec.sample_prompts : fallbackPrompts(request.kind, spec.trigger) };
    }
    const call = this.deps.teacherFor(principal, teacher.model);
    const controller = new AbortController();
    const raw = Array.isArray(meta.raw_captions) ? (meta.raw_captions as { caption: string; tags: string[] }[]) : [];
    const images = spec.images.map((item) => ({ ...item }));
    const trigger = spec.trigger;
    const watch = setInterval(() => {
      if (this.jobs.cancelRequested(record.id)) controller.abort();
    }, 500);
    let failed = 0;
    let rewritten = 0;
    const stop: { gaveUp: string | null } = { gaveUp: null };
    const captioned = raw.filter((item) => item.caption).length;
    try {
      if (teacher.captions) {
        let next = 0;
        let done = 0;
        const lane = async (): Promise<void> => {
          while (!controller.signal.aborted && !stop.gaveUp) {
            const index = next++;
            if (index >= images.length) return;
            const source = raw[index];
            if (source?.caption) {
              try {
                const answer = await call(captionMessages(request.kind, trigger, source.caption, source.tags ?? []), { maxTokens: 200, temperature: 0.2, signal: controller.signal });
                const clean = cleanCaption(answer, trigger, request.kind);
                if (clean) {
                  (images[index] as { caption: string }).caption = clean;
                  rewritten += 1;
                } else failed += 1;
              } catch (error) {
                if (controller.signal.aborted) return;
                failed += 1;
                // A teacher that fails every call (gone, refused) is not asked hundreds of times: train without it.
                if (rewritten === 0 && failed >= Math.min(5, captioned)) stop.gaveUp = errorMessage(error);
              }
            }
            done += 1;
            this.jobs.progress(record.id, 0.1 * (done / images.length), `The teacher is rewriting captions (${done}/${images.length})`);
          }
        };
        await Promise.all(Array.from({ length: Math.min(TEACHER_CONCURRENCY, images.length) }, () => lane()));
      }
      let prompts = spec.sample_prompts;
      if (!prompts.length && teacher.prompts && !controller.signal.aborted && !stop.gaveUp) {
        this.jobs.progress(record.id, 0.1, 'The teacher is writing preview prompts');
        try {
          const answer = await call(promptMessages(request.kind, trigger, images.map((i) => i.caption), 3), { maxTokens: 500, temperature: 0.8, signal: controller.signal });
          prompts = parsePrompts(answer, trigger, 3);
        } catch {
          prompts = [];
        }
        if (!prompts.length) prompts = fallbackPrompts(request.kind, trigger);
      }
      const gaveUp = stop.gaveUp;
      if (gaveUp) {
        notes.push(`The teacher model failed (${gaveUp.slice(0, 160)}), so the captions are used as they are, with the trigger word in front.`);
        return { sample_prompts: prompts.length ? prompts : fallbackPrompts(request.kind, trigger) };
      }
      if (teacher.captions) notes.push(`The teacher rewrote ${rewritten} caption${rewritten === 1 ? '' : 's'}${failed ? ` (${failed} kept as they were)` : ''}.`);
      return { images, sample_prompts: prompts.length ? prompts : fallbackPrompts(request.kind, trigger) };
    } finally {
      clearInterval(watch);
      this.starters.delete(record.id);
    }
  }

  /** Live step, loss and ETA from the worker's progress events (kept on the record for the view). */
  onWorkerEvent(record: JobRecord, event: Record<string, unknown>): void {
    if (event.type === 'preview' && typeof event.file === 'string' && event.file.startsWith('samples/')) {
      const list = Array.isArray(record.params.meta.live_samples) ? (record.params.meta.live_samples as unknown[]) : [];
      list.push({ step: num(event.step) ?? 0, prompt: String(event.prompt ?? ''), file: event.file });
      record.params.meta.live_samples = list.slice(-64);
      return;
    }
    if (event.type !== 'progress' || typeof event.step !== 'number') return;
    record.params.meta.live = { step: event.step, loss: num(event.loss), eta_s: num(event.eta_s) };
  }

  async cancel(principal: Principal, id: string): Promise<ImageLora> {
    const record = this.require(principal, id);
    await this.jobs.cancel(record.id);
    return this.view(this.jobs.get(record.id) ?? record);
  }

  remove(principal: Principal, id: string): { id: string; deleted: true } {
    const record = this.require(principal, id);
    if (this.jobs.isActive(record.id)) throw new ApiError(409, 'conflict', 'Cancel the run before deleting it');
    this.jobs.remove(record);
    return { id: record.id, deleted: true };
  }

  file(principal: Principal, id: string, name: string): string {
    const record = this.require(principal, id);
    if (!/^(lora\.safetensors|metrics\.jsonl|checkpoints\/step-\d+\.safetensors|samples\/step-\d+-\d+\.png)$/.test(name)) throw new ApiError(404, 'not_found', 'Unknown file');
    const file = this.jobs.file(record, name);
    if (!file) throw new ApiError(404, 'not_found', 'Unknown file');
    return file;
  }

  // ---- use in image generation -----------------------------------------------------------------------------------

  usable(principal: Principal): UsableImageLora[] {
    return this.list(principal)
      .filter((lora) => lora.state === 'succeeded' && lora.file_url)
      .map((lora) => ({ id: lora.id, name: lora.name, kind: lora.kind, trigger: lora.trigger, checkpoints: lora.checkpoints, created_at: lora.created_at }));
  }
}

/**
 * `POST /v1/images/generations` `loras`: [{id, scale, step?}] -> the worker's [{path, scale}] (404 for an id the
 * caller may not use, 400 for a bad entry). Called by Generators.images.
 */
export function resolveImageLoras(jobs: JobService, principal: Principal | null, value: unknown): { specs: { path: string; scale: number }[]; public: { id: string; scale: number; step?: number }[] } {
  if (value === undefined || value === null) return { specs: [], public: [] };
  if (!Array.isArray(value)) throw new ApiError(400, 'invalid_request', 'loras must be a list of {id, scale}', { param: 'loras' });
  if (value.length > IMAGE_LORAS_PER_IMAGE) throw new ApiError(400, 'invalid_request', `At most ${IMAGE_LORAS_PER_IMAGE} LoRAs per picture`, { param: 'loras' });
  if (value.length && !principal) throw new ApiError(401, 'unauthorized', 'LoRAs need a signed-in caller');
  const specs: { path: string; scale: number }[] = [];
  const shown: { id: string; scale: number; step?: number }[] = [];
  for (const [index, entry] of value.entries()) {
    const parsed = ImageLoraUseSchema.safeParse(typeof entry === 'string' ? { id: entry } : entry);
    if (!parsed.success) throw new ApiError(400, 'invalid_request', `loras[${index}]: ${parsed.error.issues[0]?.message ?? 'invalid'}`, { param: 'loras' });
    const record = jobs.get(parsed.data.id);
    if (!record || record.kind !== 'train' || record.params.meta.image_lora !== true || record.state !== 'succeeded' || !jobs.visible(principal as Principal, record)) throw new ApiError(404, 'not_found', `Unknown image LoRA ${parsed.data.id} (see GET ${MEDIA_TRAINING_ROUTES.imageLorasUsable})`, { param: 'loras' });
    const name = parsed.data.step ? `checkpoints/step-${String(parsed.data.step).padStart(5, '0')}.safetensors` : LORA_FILE;
    const file = jobs.file(record, name) ?? (parsed.data.step && Number(record.params.result?.steps) === parsed.data.step ? jobs.file(record, LORA_FILE) : null);
    if (!file) throw new ApiError(404, 'not_found', `loras[${index}]: no checkpoint at step ${parsed.data.step}`, { param: 'loras' });
    specs.push({ path: file, scale: parsed.data.scale });
    shown.push({ id: record.id, scale: parsed.data.scale, ...(parsed.data.step ? { step: parsed.data.step } : {}) });
  }
  return { specs, public: shown };
}

/** The image LoRA routes: `/v1/training/image-loras/*` (scope training) and `GET /v1/images/loras` (scope images). */
export function imageLoraRoutes(service: ImageLoras): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, scope: 'training' | 'images', handler: (rc: RouteContext, who: Principal) => unknown, write = false): void => {
    routes.push({
      method,
      path,
      profiles: API_PROFILES,
      auth: { scope },
      dialect: 'moonpie',
      handler: (rc) => {
        if (write) refuseInIncognito(rc, 'Training data and runs');
        return handler(rc, rc.principal as Principal);
      },
    });
  };
  const id = (rc: RouteContext): string => (rc.req.params as { id: string }).id;
  add('GET', MEDIA_TRAINING_ROUTES.imageLoras, 'training', (_rc, who) => ({ object: 'list', data: service.list(who) }));
  add('POST', MEDIA_TRAINING_ROUTES.imageLoraEstimate, 'training', (rc) => service.estimate(rc.req.body));
  add('POST', MEDIA_TRAINING_ROUTES.imageLoras, 'training', (rc, who) => {
    const made = service.create(who, undefined, rc.req.body);
    rc.reply.code(202);
    return made;
  }, true);
  add('GET', MEDIA_TRAINING_ROUTES.imageLora, 'training', (rc, who) => service.view(service.require(who, id(rc))));
  add('POST', MEDIA_TRAINING_ROUTES.imageLoraCancel, 'training', (rc, who) => service.cancel(who, id(rc)));
  add('DELETE', MEDIA_TRAINING_ROUTES.imageLora, 'training', (rc, who) => service.remove(who, id(rc)));
  add('GET', MEDIA_TRAINING_ROUTES.imageLoraFile, 'training', (rc, who) => {
    const name = (rc.req.params as Record<string, string>)['*'] ?? '';
    const file = service.file(who, id(rc), name);
    return sendFile(rc, file, { mime: name.endsWith('.png') ? 'image/png' : name.endsWith('.jsonl') ? 'application/jsonl' : 'application/octet-stream', cacheControl: 'private, max-age=60' });
  });
  add('GET', MEDIA_TRAINING_ROUTES.imageLorasUsable, 'images', (_rc, who) => ({ object: 'list', data: service.usable(who) }));
  return routes;
}

