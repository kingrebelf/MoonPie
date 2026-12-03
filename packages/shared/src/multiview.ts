/**
 * "Make side and back views first": one picture in, several views of the same object out, then one TRELLIS.2 model
 * made from all of them (mode `multidiffusion`). The chain runs in the client over existing routes, so it needs no
 * new server code and keeps every scope and owner check of those routes:
 *
 *   1. `POST /v1/images/generations` with the picture as a reference (FLUX.2 Klein reference editing), one job per
 *      extra view (side, back, optionally three-quarter and the other side). Scope `images`.
 *   2. The user looks at the views, keeps them, makes one again (new seed) or drops it.
 *   3. `POST /v1/images/cutout` for every kept view (the edit model paints a white background; TRELLIS.2 needs a
 *      transparent or black one) and for the picture itself unless it is already a cut-out. Scope `images`.
 *   4. `POST /v1/assets` with `images_base64` (front first, 2 to 8 pictures) and `mode: multidiffusion`. Scope `3d`.
 *
 * Everything here is pure (no fetch, no React) so the web app and the desktop app share it and tests can drive it.
 */
import type { AssetRequest, CutoutRequest, ImageRequest, JobView } from './generators.js';

export type MultiviewAngleId = 'side' | 'back' | 'three_quarter' | 'other_side';

export interface MultiviewAngle {
  id: MultiviewAngleId;
  /** Short label for a tile. */
  label: string;
  /** One plain sentence for a hint. */
  hint: string;
  /** How the prompt names the camera position. */
  phrase: string;
  /** Picked when the option is switched on. */
  default: boolean;
}

export const MULTIVIEW_ANGLES: readonly MultiviewAngle[] = [
  { id: 'side', label: 'Side', hint: 'Seen from its right-hand side.', phrase: 'a side view, seen from its right-hand side at 90 degrees', default: true },
  { id: 'back', label: 'Back', hint: 'Seen from directly behind.', phrase: 'a back view, seen from directly behind at 180 degrees', default: true },
  { id: 'three_quarter', label: '3/4', hint: 'Seen from the front-right corner. Helps rounded objects.', phrase: 'a three-quarter view, seen from its front-right corner at 45 degrees', default: false },
  { id: 'other_side', label: 'Other side', hint: 'Seen from its left-hand side. Helps objects that are not symmetric.', phrase: 'a side view, seen from its left-hand side at 270 degrees', default: false },
];

export const MULTIVIEW_DEFAULT_ANGLES: readonly MultiviewAngleId[] = MULTIVIEW_ANGLES.filter((a) => a.default).map((a) => a.id);

/** TRELLIS.2 takes 1 to 8 views (workers/3d/manifest.json, `images.maxItems`). */
export const MULTIVIEW_MAX_IMAGES = 8;
/** The edit route takes prompts up to 8000 characters; the optional description is kept far below that. */
export const MULTIVIEW_MAX_SUBJECT = 300;

export const isMultiviewAngle = (v: unknown): v is MultiviewAngleId => typeof v === 'string' && MULTIVIEW_ANGLES.some((a) => a.id === v);
export const multiviewAngle = (id: MultiviewAngleId): MultiviewAngle => MULTIVIEW_ANGLES.find((a) => a.id === id) as MultiviewAngle;

/** The angles in their fixed order, without repeats or unknown ids. */
export function orderAngles(ids: readonly string[]): MultiviewAngleId[] {
  return MULTIVIEW_ANGLES.filter((a) => ids.includes(a.id)).map((a) => a.id);
}

/** The edit prompt for one view. `subject` (what the object is) is optional and helps the model keep it right. */
export function multiviewPrompt(angle: MultiviewAngleId, subject?: string): string {
  const what = (subject ?? '').replace(/\s+/g, ' ').trim().slice(0, MULTIVIEW_MAX_SUBJECT);
  const a = multiviewAngle(angle);
  return [
    `The exact same object as in the reference picture${what ? ` (${what})` : ''}, shown as ${a.phrase}.`,
    'Keep its shape, proportions, colours, materials and every detail identical; only the camera moves.',
    'Orthographic product shot, the whole object in frame and centred, plain white background, soft even studio light, no shadow, no text.',
  ].join(' ');
}

/** A seed per view and attempt, so "make it again" gives a different picture and the first try is reproducible. */
export function multiviewSeed(base: number, angle: MultiviewAngleId, attempt: number): number {
  const index = MULTIVIEW_ANGLES.findIndex((a) => a.id === angle);
  return (Math.max(0, Math.floor(base)) + (index + 1) * 1009 + Math.max(0, Math.floor(attempt)) * 7919) % 2_147_483_647;
}

/** The front picture as a reference: a library job (`jobId`) or an upload (`image`, a data URL or base64). */
export interface MultiviewRef {
  jobId?: string;
  image?: string;
}

/** Width and height of the views: the source's aspect within 256..1536 in steps of 16, else 1024 square. */
export function multiviewSize(source?: { width?: unknown; height?: unknown }): { width: number; height: number } {
  const w = typeof source?.width === 'number' && source.width > 0 ? source.width : 0;
  const h = typeof source?.height === 'number' && source.height > 0 ? source.height : 0;
  if (!w || !h) return { width: 1024, height: 1024 };
  const scale = 1024 / Math.max(w, h);
  const fit = (v: number) => Math.min(1536, Math.max(256, Math.round((v * scale) / 16) * 16));
  return { width: fit(w), height: fit(h) };
}

export interface MultiviewViewOptions {
  subject?: string;
  seed: number;
  attempt?: number;
  width?: number;
  height?: number;
  /** Job name of the view; the angle's label is added. */
  name?: string;
}

/** `POST /v1/images/generations` body for one view. */
export function multiviewViewRequest(angle: MultiviewAngleId, ref: MultiviewRef, o: MultiviewViewOptions): ImageRequest {
  if (!ref.jobId && !ref.image) throw new Error('Add the picture to make views of.');
  const label = multiviewAngle(angle).label.toLowerCase();
  const name = `${(o.name ?? '').trim() || 'View'} · ${label}`.slice(0, 80);
  return {
    prompt: multiviewPrompt(angle, o.subject),
    width: o.width ?? 1024,
    height: o.height ?? 1024,
    steps: 4,
    variations: 1,
    seed: multiviewSeed(o.seed, angle, o.attempt ?? 0),
    name,
    ...(ref.jobId ? { reference_image_ids: [ref.jobId] } : { reference_images_base64: [ref.image as string] }),
  };
}

/** `POST /v1/images/cutout` body for a picture. */
export function multiviewCutoutRequest(ref: MultiviewRef, name?: string): CutoutRequest {
  if (ref.jobId) return { image_id: ref.jobId, ...(name ? { name: name.slice(0, 80) } : {}) };
  if (ref.image) return { image: ref.image, ...(name ? { name: name.slice(0, 80) } : {}) };
  throw new Error('That picture is no longer available.');
}

// ------------------------------------------------------------------ state of the views

export type MultiviewViewStatus = 'making' | 'ready' | 'kept' | 'dropped' | 'failed';

export interface MultiviewView {
  angle: MultiviewAngleId;
  status: MultiviewViewStatus;
  /** The image job of the latest attempt. */
  jobId?: string;
  /** 0 for the first picture, +1 for each "make it again". */
  attempt: number;
  /** 0..1 while making. */
  progress?: number;
  error?: string;
}

export type MultiviewAction =
  | { type: 'start'; angles: readonly MultiviewAngleId[] }
  | { type: 'retry'; angle: MultiviewAngleId }
  | { type: 'submitted'; angle: MultiviewAngleId; jobId: string }
  | { type: 'progress'; angle: MultiviewAngleId; jobId: string; progress: number }
  | { type: 'finished'; angle: MultiviewAngleId; jobId: string; ok: boolean; error?: string }
  | { type: 'keep'; angle: MultiviewAngleId }
  | { type: 'drop'; angle: MultiviewAngleId }
  | { type: 'keepAll' }
  | { type: 'reset' };

/**
 * The views' state machine. Results of an older attempt (a slow job finishing after "make it again") are ignored by
 * their job id. A finished picture is `ready` until the user keeps or drops it.
 */
export function multiviewReducer(views: MultiviewView[], a: MultiviewAction): MultiviewView[] {
  const on = (angle: MultiviewAngleId, fn: (v: MultiviewView) => MultiviewView) => views.map((v) => (v.angle === angle ? fn(v) : v));
  switch (a.type) {
    case 'start':
      return orderAngles(a.angles).map((angle) => ({ angle, status: 'making', attempt: 0 }));
    case 'retry':
      return on(a.angle, (v) => ({ angle: v.angle, status: 'making', attempt: v.attempt + 1 }));
    case 'submitted':
      return on(a.angle, (v) => (v.status === 'making' ? { ...v, jobId: a.jobId, progress: 0 } : v));
    case 'progress':
      return on(a.angle, (v) => (v.jobId === a.jobId && v.status === 'making' ? { ...v, progress: Math.min(1, Math.max(0, a.progress)) } : v));
    case 'finished':
      return on(a.angle, (v) => {
        if (v.status !== 'making' || (v.jobId && v.jobId !== a.jobId)) return v;
        return a.ok ? { angle: v.angle, attempt: v.attempt, jobId: a.jobId, status: 'ready' } : { angle: v.angle, attempt: v.attempt, jobId: a.jobId, status: 'failed', error: a.error ?? 'The picture could not be made.' };
      });
    case 'keep':
      return on(a.angle, (v) => (v.status === 'ready' || v.status === 'dropped' ? (v.jobId && v.error === undefined ? { ...v, status: 'kept' } : v) : v));
    case 'drop':
      return on(a.angle, (v) => (v.status === 'making' ? v : { ...v, status: 'dropped' }));
    case 'keepAll':
      return views.map((v) => (v.status === 'ready' ? { ...v, status: 'kept' } : v));
    case 'reset':
      return [];
  }
}

export interface MultiviewSummary {
  making: number;
  ready: number;
  kept: number;
  failed: number;
  /** The 3D model can be made now: nothing is still being made or waiting for a decision, and at least one view is kept. */
  canBuild: boolean;
  /** Why not, in one sentence (empty when it can). */
  reason: string;
}

export function multiviewSummary(views: readonly MultiviewView[]): MultiviewSummary {
  const count = (s: MultiviewViewStatus) => views.filter((v) => v.status === s).length;
  const making = count('making');
  const ready = count('ready');
  const kept = count('kept');
  const failed = count('failed');
  const reason = making ? `Wait for ${making === 1 ? 'the last view' : `${making} views`} to finish.`
    : ready ? `Keep or drop ${ready === 1 ? 'the new view' : `the ${ready} new views`} first.`
    : failed ? 'Make the failed view again, or drop it.'
    : !kept ? 'Keep at least one view, or press Start over and switch the option off to use the picture alone.'
    : '';
  return { making, ready, kept, failed, canBuild: !reason, reason };
}

/** The kept views' job ids, in the fixed angle order. */
export const keptJobIds = (views: readonly MultiviewView[]): string[] =>
  orderAngles(views.filter((v) => v.status === 'kept').map((v) => v.angle)).flatMap((angle) => {
    const id = views.find((v) => v.angle === angle)?.jobId;
    return id ? [id] : [];
  });

// ------------------------------------------------------------------ the 3D request

export interface MultiviewAssetOptions {
  engine?: string;
  seed: number;
  variations?: number;
  resolution?: string | null;
  smooth_shading?: boolean;
  params?: Record<string, number>;
  name?: string;
}

/** `POST /v1/assets` body: the front picture first, then the views; always `multidiffusion` (every view guides every step). */
export function multiviewAssetRequest(images: readonly string[], o: MultiviewAssetOptions): AssetRequest {
  if (images.length < 2) throw new Error('Keep at least one extra view to make a multi-view model.');
  if (images.length > MULTIVIEW_MAX_IMAGES) throw new Error(`TRELLIS.2 takes at most ${MULTIVIEW_MAX_IMAGES} views.`);
  return {
    images_base64: [...images],
    engine: (o.engine ?? 'trellis2') as AssetRequest['engine'],
    mode: 'multidiffusion',
    seed: o.seed,
    ...(o.variations && o.variations > 1 ? { variations: o.variations } : {}),
    ...(o.resolution ? { resolution: o.resolution } : {}),
    ...(o.smooth_shading ? { smooth_shading: true } : {}),
    ...(o.params && Object.keys(o.params).length ? { params: o.params } : {}),
    ...(o.name?.trim() ? { name: o.name.trim().slice(0, 80) } : {}),
  };
}

// ------------------------------------------------------------------ waiting for jobs

export interface WaitOptions {
  signal?: AbortSignal;
  /** Between two reads; default 1500 ms. */
  intervalMs?: number;
  /** Give up after this long; default 15 minutes. */
  timeoutMs?: number;
  onUpdate?: (job: JobView) => void;
  /** For tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Stopped', 'AbortError')); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(t); reject(new DOMException('Stopped', 'AbortError')); };
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Reads a job until it is finished (any end state) and returns it. Rejects on abort or timeout; a failed job resolves. */
export async function waitForJob(get: (id: string, signal?: AbortSignal) => Promise<JobView>, id: string, o: WaitOptions = {}): Promise<JobView> {
  const sleep = o.sleep ?? defaultSleep;
  const now = o.now ?? Date.now;
  const until = now() + (o.timeoutMs ?? 15 * 60_000);
  for (;;) {
    if (o.signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    const job = await get(id, o.signal);
    o.onUpdate?.(job);
    if (TERMINAL.has(job.state)) return job;
    if (now() >= until) throw new Error('Gave up waiting for the server; the job is still in the queue.');
    await sleep(o.intervalMs ?? 1500, o.signal);
  }
}

/** One sentence for a job that did not succeed. */
export function jobFailure(job: Pick<JobView, 'state' | 'error'>): string {
  if (job.state === 'cancelled') return 'It was cancelled.';
  const e = job.error as unknown;
  const msg = typeof e === 'string' ? e : e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : '';
  return msg ? `${msg.replace(/\.$/, '')}.` : 'The server could not make it.';
}

// ------------------------------------------------------------------ the chain over a transport

/**
 * How a client reaches the server. The web app calls the routes itself; the desktop app goes through its main
 * process. `picture` turns a finished job or an upload into what `POST /v1/assets` carries in `images_base64` (a data
 * URL, or the desktop's `moonpie-job:<id>` reference that main replaces).
 */
export interface MultiviewTransport {
  image(body: ImageRequest, signal?: AbortSignal): Promise<JobView>;
  cutout(body: CutoutRequest, signal?: AbortSignal): Promise<JobView>;
  job(id: string, signal?: AbortSignal): Promise<JobView>;
  picture(ref: MultiviewRef, signal?: AbortSignal): Promise<string>;
}

export interface MultiviewRunOptions {
  signal?: AbortSignal;
  intervalMs?: number;
  sleep?: WaitOptions['sleep'];
  /** One sentence for a failed call (the apps have their own error wording). */
  errorText?: (e: unknown) => string;
}

const isAbort = (e: unknown): boolean => e instanceof Error && e.name === 'AbortError';
const plain = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const waitOpts = (run: MultiviewRunOptions): WaitOptions => ({
  ...(run.signal ? { signal: run.signal } : {}),
  ...(run.intervalMs !== undefined ? { intervalMs: run.intervalMs } : {}),
  ...(run.sleep ? { sleep: run.sleep } : {}),
});

/** Makes one view: submits the edit, follows the job, and reports every step through `dispatch`. Rejects only on abort. */
export async function runMultiviewView(
  t: MultiviewTransport, angle: MultiviewAngleId, attempt: number, ref: MultiviewRef, o: Omit<MultiviewViewOptions, 'attempt'>,
  dispatch: (a: MultiviewAction) => void, run: MultiviewRunOptions = {},
): Promise<void> {
  let jobId = '';
  try {
    const made = await t.image(multiviewViewRequest(angle, ref, { ...o, attempt }), run.signal);
    jobId = made.id;
    dispatch({ type: 'submitted', angle, jobId });
    const done = await waitForJob((id, s) => t.job(id, s), jobId, { ...waitOpts(run), onUpdate: (j) => dispatch({ type: 'progress', angle, jobId, progress: j.progress ?? 0 }) });
    dispatch(done.state === 'succeeded' ? { type: 'finished', angle, jobId, ok: true } : { type: 'finished', angle, jobId, ok: false, error: jobFailure(done) });
  } catch (e) {
    if (isAbort(e)) throw e;
    dispatch({ type: 'finished', angle, jobId, ok: false, error: (run.errorText ?? plain)(e) });
  }
}

export interface MultiviewPrepareInput {
  /** The original picture. */
  front: MultiviewRef & { name?: string };
  /** It already has a transparent or black background: no cut-out. */
  frontIsCutout: boolean;
  /** The kept views' image jobs, in order. */
  views: readonly string[];
}

export interface MultiviewPrepareStep { done: number; total: number }

/**
 * Cuts out the front picture (unless it is one already) and every kept view, all queued at once, and answers with the
 * pictures for `images_base64`, front first. Rejects with a sentence when a cut-out fails.
 */
export async function prepareMultiviewImages(t: MultiviewTransport, input: MultiviewPrepareInput, run: MultiviewRunOptions & { onStep?: (s: MultiviewPrepareStep) => void } = {}): Promise<string[]> {
  if (input.views.length === 0) throw new Error('Keep at least one extra view to make a multi-view model.');
  if (input.views.length + 1 > MULTIVIEW_MAX_IMAGES) throw new Error(`TRELLIS.2 takes at most ${MULTIVIEW_MAX_IMAGES} views.`);
  const front: MultiviewRef = { ...(input.front.jobId ? { jobId: input.front.jobId } : {}), ...(input.front.image ? { image: input.front.image } : {}) };
  const sources: { ref: MultiviewRef; cut: boolean; name: string }[] = [
    { ref: front, cut: !input.frontIsCutout, name: (input.front.name ?? 'Front').slice(0, 60) },
    ...input.views.map((id) => ({ ref: { jobId: id }, cut: true, name: '' })),
  ];
  const total = sources.length;
  let done = 0;
  run.onStep?.({ done, total });
  const one = async (s: (typeof sources)[number]): Promise<string> => {
    let ref = s.ref;
    if (s.cut) {
      const job = await t.cutout(multiviewCutoutRequest(s.ref, s.name ? `${s.name} · cut-out` : undefined), run.signal);
      const finished = await waitForJob((id, sig) => t.job(id, sig), job.id, waitOpts(run));
      if (finished.state !== 'succeeded') throw new Error(`A background could not be removed: ${jobFailure(finished)}`);
      ref = { jobId: finished.id };
    }
    const pic = await t.picture(ref, run.signal);
    done += 1;
    run.onStep?.({ done, total });
    return pic;
  };
  try {
    return await Promise.all(sources.map(one));
  } catch (e) {
    if (isAbort(e)) throw e;
    throw new Error((run.errorText ?? plain)(e));
  }
}
