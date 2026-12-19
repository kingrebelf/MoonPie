/**
 * Mock generator routes: the unified job surface of the real server (apps/server/src/generators), same paths, status
 * codes and shapes. Every route is registered twice: at `/v1/...` (the full listener) and at `/api/studio/v1/...`
 * (a `studio:<kind>` listener, API key only), so the focused studio entry runs against the mock too.
 *
 * Jobs run on a small self-contained schedule driven by `world.now`: one lane per pretend GPU, a short "switching"
 * phase when a GPU changes model, then steps. Results are stand-ins made in the browser (SVG pictures, a synthesised
 * WAV, a generated GLB); a video answers with an animated SVG because nothing here can encode MP4.
 */
import type {
  AssetEngine, EngineList, ImageLibrary, JobCallbackRedeliver, JobCallbackView, JobCreated, JobDeleted, JobFile, JobKind, JobList, JobState, JobStreamEvent, JobView,
  SoundPeaks, StudioId, StudioInfo,
} from '../types';
import { JOB_ID_PREFIX, STUDIO_JOB_KINDS, VIDEO_EXTEND_OVERLAP, VIDEO_JOIN_LIMITS, extendInfoOf, videoFramesFor } from '../types';
import { ASCII_COLUMNS, ASCII_PALETTES, MAX_NARRATION_CHARS, asciiSize, narrationLines, parseSpeechScript, planNarration } from '@moonpie/shared';
import { animatedSvg, makeGlb, svgArt, synthWav } from './media';
import type { GlbResult, WavResult } from './media';
import { makeRng } from './rng';
import { binary, err, incognitoTag, json, sse, text } from './router';
import type { Ctx, Handler, MockFlags, Router } from './router';
import type { World } from './world';

const STUDIO_PREFIX = '/api/studio';
const KINDS: JobKind[] = ['image', 'cutout', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'render'];
const STATES: JobState[] = ['queued', 'loading', 'running', 'succeeded', 'failed', 'cancelled'];
const STUDIO_TITLE: Record<StudioId, string> = { images: 'Image Studio', '3d': '3D Studio', sound: 'Sound Studio', video: 'Video Studio' };

/** Model id, pretend GPU, run time in seconds and step count per kind. */
const LANE: Record<string, { gpu: number; run: [number, number]; steps: number; label: string }> = {
  image: { gpu: 0, run: [5, 9], steps: 4, label: 'image' },
  cutout: { gpu: 0, run: [2, 3], steps: 2, label: 'cutout' },
  '3d': { gpu: 1, run: [18, 28], steps: 12, label: '3d' },
  sound: { gpu: 2, run: [5, 9], steps: 40, label: 'sound' },
  'sound-sa3': { gpu: 2, run: [3, 5], steps: 8, label: 'sound-sa3' },
  voice: { gpu: 2, run: [1, 2], steps: 1, label: 'voice' },
  video: { gpu: 3, run: [24, 40], steps: 8, label: 'video' },
  render: { gpu: 3, run: [22, 34], steps: 6, label: 'render' },
};
const SWITCH_S = 3;

const SOUND_ENGINES = {
  moss: { model: 'sound', label: 'MOSS-SoundEffect v2.0', steps: 40, cfg_scale: 4, max_seconds: 30, sample_rate: 48000, channels: 1 },
  sa3: { model: 'sound-sa3', label: 'Stable Audio 3 Small SFX', steps: 8, cfg_scale: 1, max_seconds: 47, sample_rate: 44100, channels: 2 },
} as const;
const VIDEO_SIZES: Record<string, Record<string, [number, number]>> = {
  '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [640, 640], '4:3': [720, 544], '3:4': [544, 720] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960], '4:3': [1088, 816], '3:4': [816, 1088] },
};
const PARAMS_3D: AssetEngine['params'] = {
  ss_steps: { label: 'Structure steps', min: 1, max: 50, default: 12, step: 1 },
  ss_cfg: { label: 'Structure guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
  shape_steps: { label: 'Shape steps', min: 1, max: 50, default: 12, step: 1 },
  shape_cfg: { label: 'Shape guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
  tex_steps: { label: 'Texture steps', min: 1, max: 50, default: 12, step: 1 },
  tex_cfg: { label: 'Texture guidance', min: 0, max: 20, default: 1, step: 0.5 },
};
const ENGINES_3D = {
  trellis2: { name: 'TRELLIS.2 (4B)', features: { multiview: true, gaussian: false, pbr: true, resolution: true }, resolutions: ['512', '1024', '1024_cascade', '1536_cascade'], default_resolution: '1024_cascade', presets: { Fast: '512', Standard: '1024_cascade', High: '1536_cascade' } },
  pixal3d: { name: 'Pixal3D', features: { multiview: false, gaussian: false, pbr: true, resolution: true }, resolutions: ['1024_cascade'], default_resolution: '1024_cascade', presets: { Standard: '1024_cascade' } },
} as const;

interface Rec {
  id: string;
  kind: JobKind;
  model: string;
  op: string;
  params: Record<string, unknown>;
  name: string | null;
  favorite: boolean;
  parent_id: string | null;
  /** `meta.kind` of the image library: generate, edit, cutout. */
  metaKind: string;
  gpu: number;
  /** Epoch seconds. */
  created: number;
  loadAt: number;
  runAt: number;
  endAt: number;
  cancelledAt: number | null;
  fail: { code: string; message: string } | null;
  steps: number;
  seed: number;
  width: number;
  height: number;
  seconds: number;
  thumb: boolean;
  /** A narration (`POST /v1/audio/narrations`): its parts, spoken in turn as the job runs. */
  narration?: { script: boolean; speakers: string[]; parts: { n: number; speaker: string; preview: string; characters: number }[] };
  /** Incognito session that made it (`1` for a one-off incognito request), null for a library job. */
  incognito: string | null;
  /** Job webhook status (`callback_url`), as the server shows it; seed data only. */
  callback?: JobCallbackView;
}

/** Seconds the mock keeps incognito media (the server's default `settings.incognito.media_ttl_s`). */
const INCOGNITO_TTL_S = 3600;

/** One finished Library result, as the mock routes of other files read it. */
export interface MockLibraryRow {
  id: string;
  kind: JobKind;
  name: string | null;
  prompt: string;
  /** Spoken text or lyrics. */
  heard: string;
  favorite: boolean;
  created: number;
  tags: string[];
  view(): Record<string, unknown> & { id: string; kind: string };
}
/** Filled in by `registerJobs`; empty before it ran. */
export const mockLibrary: { rows(): MockLibraryRow[]; addTag(id: string, tag: string): void; collectionNames(): string[]; createCollection(name: string, ids: string[]): Record<string, unknown> } = {
  rows: () => [], addTag: () => undefined, collectionNames: () => [], createCollection: () => ({}),
};

class Bad extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}
const unprocessable = (message: string): Bad => new Bad(422, 'invalid_request', message);

function textField(v: unknown, field: string, min: number, max: number, optional = false): string {
  if (v === undefined || v === null) {
    if (optional) return '';
    throw unprocessable(`${field} is required`);
  }
  if (typeof v !== 'string') throw unprocessable(`${field} must be a string`);
  const t = v.trim();
  if (t.length < min) throw unprocessable(min <= 1 ? `${field} must not be blank` : `${field} must be at least ${min} characters`);
  if (t.length > max) throw unprocessable(`${field} must be at most ${max} characters`);
  return t;
}
function intField(v: unknown, field: string, fallback: number, min: number, max: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw unprocessable(`${field} must be a whole number from ${min} to ${max}`);
  return v;
}
function numField(v: unknown, field: string, fallback: number, min: number, max: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw unprocessable(`${field} must be a number from ${min} to ${max}`);
  return v;
}
function listField(v: unknown, field: string, max: number): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw unprocessable(`${field} must be a list`);
  if (v.length > max) throw unprocessable(`${field} takes at most ${max} items`);
  return v;
}
function nameField(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > 80) throw unprocessable('name must be a string of at most 80 characters');
  return v.trim() || null;
}
const isUpload = (v: unknown): boolean => typeof v === 'string' && v.length >= 8;

function search(): URLSearchParams {
  try {
    return new URLSearchParams(globalThis.location?.search ?? '');
  } catch {
    return new URLSearchParams();
  }
}
/** `?studio=<kind>` picks which studio the focused entry of the mock plays. */
function mockStudio(): StudioId {
  const v = search().get('studio');
  return v === '3d' || v === 'sound' || v === 'video' ? v : 'images';
}

/** What a mock module that makes jobs of its own (Foley, lyric videos: routes-workflows-media.ts) needs from this one. */
export interface JobsMock {
  recs: Map<string, MockJob>;
  make(o: { kind: JobKind; model?: string; op?: string; params: Record<string, unknown>; name?: string | null; parent_id?: string | null; seed: number; width?: number; height?: number; seconds?: number; ago?: number; instant?: boolean }): MockJob;
  view(rec: MockJob): JobView;
  created(made: MockJob[]): Response;
  find(ctx: Ctx, scope: { studio: StudioId | null }, kinds?: JobKind[], message?: string): MockJob;
  finished(rec: MockJob, message?: string): MockJob;
  on(method: string, path: string, handler: (ctx: Ctx, scope: { studio: StudioId | null }) => Response | Promise<Response>): void;
  now(): number;
  incognito(): boolean;
}
export type MockJob = Rec;
/** Set by `registerJobs`; read by the modules registered after it. */
export let jobsMock: JobsMock | null = null;

export function registerJobs(router: Router, world: World, flags: MockFlags): void {
  const recs = new Map<string, Rec>();
  /** Incognito tag of the request being handled (see `wrap`). */
  let requestIncognito: string | null = null;
  const rng = makeRng('moonpie-jobs');
  const wavCache = new Map<string, WavResult>();
  const glbCache = new Map<string, GlbResult>();
  const gpuFree = [0, 0, 0, 0];
  const gpuModel: (string | null)[] = ['image', '3d', 'sound', 'video'];

  const now = (): number => world.now / 1000;
  const cached = <T>(cache: Map<string, T>, id: string, max: number, make: () => T): T => {
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    const v = make();
    cache.set(id, v);
    if (cache.size > max) {
      const first = cache.keys().next();
      if (!first.done) cache.delete(first.value);
    }
    return v;
  };
  const wavOf = (rec: Rec): WavResult => cached(wavCache, rec.id, 24, () => synthWav(rec.seed, rec.seconds, rec.kind === 'sound' ? 'sfx' : 'speech'));
  const glbOf = (rec: Rec): GlbResult => cached(glbCache, rec.id, 24, () => makeGlb(rec.seed));
  const label = (rec: Rec): string => String(rec.params['prompt'] ?? rec.params['input'] ?? rec.name ?? rec.id);
  const art = (rec: Rec, w = rec.width, h = rec.height): string => svgArt(label(rec), rec.seed, w, h, { transparent: rec.kind === 'cutout' || rec.kind === '3d' });

  const stateOf = (rec: Rec): JobState => {
    const t = now();
    if (rec.cancelledAt !== null) return 'cancelled';
    if (t < rec.loadAt) return 'queued';
    if (t < rec.runAt) return 'loading';
    if (t < rec.endAt) return 'running';
    return rec.fail ? 'failed' : 'succeeded';
  };
  const active = (rec: Rec): boolean => ['queued', 'loading', 'running'].includes(stateOf(rec));

  const filesOf = (rec: Rec): JobFile[] => {
    switch (rec.kind) {
      case 'image':
      case 'cutout':
        return [{ name: 'image.png', kind: 'png', bytes: art(rec).length, mime: 'image/png' }];
      case '3d':
        return [{ name: 'mesh.npz', kind: 'npz', bytes: glbOf(rec).bytes.byteLength, mime: 'application/x-npz' }];
      case 'sound':
      case 'music':
        return [{ name: 'audio.wav', kind: 'wav', bytes: wavOf(rec).bytes.byteLength, mime: 'audio/wav' }];
      case 'voice':
        return [{ name: 'speech.wav', kind: 'wav', bytes: wavOf(rec).bytes.byteLength, mime: 'audio/wav' }];
      case 'render':
        return rec.params['mode'] === 'animation'
          ? [{ name: 'video.mp4', kind: 'video', bytes: 2_100_000 + (rec.seed % 700_000), mime: 'video/mp4' }, { name: 'frames.zip', kind: 'frames', bytes: 61_000_000, mime: 'application/zip' }, { name: 'poster.jpg', kind: 'poster', bytes: 52_000, mime: 'image/jpeg' }, { name: 'scene.json', kind: 'data', bytes: 260, mime: 'application/json' }]
          : [{ name: 'image.png', kind: 'image', bytes: 2_600_000 + (rec.seed % 400_000), mime: 'image/png' }, { name: 'poster.jpg', kind: 'poster', bytes: 48_000, mime: 'image/jpeg' }, { name: 'scene.json', kind: 'data', bytes: 260, mime: 'application/json' }];
      default:
        return [
          { name: 'video.mp4', kind: 'mp4', bytes: 1_480_000 + (rec.seed % 900_000), mime: 'video/mp4' },
          { name: 'poster.jpg', kind: 'jpg', bytes: 38_000, mime: 'image/jpeg' },
          { name: 'last.png', kind: 'png', bytes: 412_000, mime: 'image/png' },
        ];
    }
  };
  const metadataOf = (rec: Rec): Record<string, unknown> => {
    switch (rec.kind) {
      case 'image':
      case 'cutout':
        return { width: rec.width, height: rec.height, seed: rec.seed, has_alpha: rec.kind === 'cutout', elapsed_seconds: Math.round((rec.endAt - rec.runAt) * 100) / 100, mock: true };
      case '3d': {
        const g = glbOf(rec);
        return { faces: g.faces, vertices: g.vertices, resolution: rec.params['resolution'] ?? '1024_cascade', mock: true };
      }
      case 'sound':
      case 'music':
      case 'voice': {
        const w = wavOf(rec);
        return { duration: w.duration_s, sample_rate: w.sample_rate, channels: 1, seed: rec.seed, mock: true };
      }
      case 'render': {
        const p = rec.params;
        const gpus = Number(p['gpus'] ?? 1);
        const frames = Number(p['frames'] ?? 1);
        return {
          mode: p['mode'], format: p['format'], width: rec.width, height: rec.height, samples: p['samples'], ...(p['mode'] === 'animation' ? { frames, fps: 24, duration: Math.round((frames / 24) * 100) / 100 } : { frame: 1 }),
          pieces: Number(p['pieces'] ?? gpus), gpus, gpus_used: [3, 2, 1].slice(0, gpus).sort(), preview: p['preview'] === true, engine: 'CYCLES', blender: '4.2.23 LTS', elapsed_seconds: Math.round((rec.endAt - rec.runAt) * 10) / 10, mock: true,
        };
      }
      default:
        return { frames: Math.round(rec.seconds * 16) + 1, duration: rec.seconds, seed: rec.seed, mock: true };
    }
  };

  /** As the server: images and cutouts, a 3D asset whose render was saved, a video (its poster), a sound (its waveform). */
  const hasThumb = (rec: Rec, done: boolean): boolean =>
    done && (rec.kind === 'image' || rec.kind === 'cutout' || rec.kind === 'video' || rec.kind === 'sound' || rec.kind === 'music' || (rec.kind === '3d' && rec.thumb));

  /** What the server says while a render runs: pieces done and the GPUs that run them. */
  const renderMessage = (rec: Rec, step: number): string => {
    const pieces = Number(rec.params['pieces'] ?? 1);
    const gpus = Number(rec.params['gpus'] ?? 1);
    const done = Math.min(pieces - 1, Math.floor(((step - 1) / rec.steps) * pieces));
    const what = rec.params['mode'] === 'animation' ? `${String(rec.params['frames'])} frames` : `${rec.width}x${rec.height}`;
    return `Rendering ${what}: ${done} of ${pieces} pieces done, ${Math.min(gpus, pieces - done)} running (GPUs ${[3, 2, 1].slice(0, gpus).sort().join(', ')})`;
  };

  const view = (rec: Rec): JobView => {
    const state = stateOf(rec);
    const t = now();
    const waiting = state === 'queued' || state === 'loading';
    const done = state === 'succeeded';
    const ahead = [...recs.values()].filter((o) => o !== rec && o.gpu === rec.gpu && active(o) && o.runAt < rec.runAt);
    const blocker = state === 'queued' ? ahead.find((o) => stateOf(o) === 'running' || stateOf(o) === 'loading') : undefined;
    const step = Math.min(rec.steps, Math.floor(((t - rec.runAt) / Math.max(0.1, rec.endAt - rec.runAt)) * rec.steps) + 1);
    const base = `/v1/jobs/${rec.id}`;
    const started = state === 'running' || done || state === 'failed' || (state === 'cancelled' && (rec.cancelledAt ?? 0) >= rec.runAt);
    const out: JobView = {
      id: rec.id,
      kind: rec.kind,
      model: rec.model,
      op: rec.op,
      state,
      class: 'interactive',
      key_id: null,
      progress: state === 'running' ? Math.max(0, Math.min(0.99, (t - rec.runAt) / Math.max(0.1, rec.endAt - rec.runAt))) : done ? 1 : 0,
      message: state === 'queued' ? 'queued' : state === 'loading' ? `GPU ${rec.gpu} is switching to ${rec.model}` : state === 'running' ? (rec.kind === 'render' ? renderMessage(rec, step) : `step ${step}/${rec.steps}`) : done ? 'complete' : state,
      params: rec.params,
      outputs: done ? filesOf(rec).map((f) => f.name) : [],
      files: done ? filesOf(rec) : [],
      metadata: done ? metadataOf(rec) : {},
      error: state === 'failed' ? rec.fail : null,
      name: rec.name,
      favorite: rec.favorite,
      has_thumb: hasThumb(rec, done),
      parent_id: rec.parent_id,
      gpu: started || state === 'loading' ? rec.gpu : null,
      replica: started || state === 'loading' ? `${rec.model}@gpu${rec.gpu}` : null,
      attempts: started ? 1 : 0,
      queue_position: waiting ? ahead.filter((o) => stateOf(o) !== 'running').length + 1 : null,
      waiting_reason: blocker && blocker.model !== rec.model ? `waiting for GPU ${rec.gpu}: ${blocker.model} busy (${ahead.filter((o) => o.model === blocker.model).length} job${ahead.filter((o) => o.model === blocker.model).length === 1 ? '' : 's'})` : null,
      created_at: rec.created,
      started_at: started ? rec.runAt : null,
      finished_at: state === 'cancelled' ? rec.cancelledAt : done || state === 'failed' ? rec.endAt : null,
      status_url: base,
      events_url: `${base}/events`,
    };
    if (rec.narration) {
      // The parts finish in turn as the job runs (no audio of their own here: the whole file comes at the end).
      const total = rec.narration.parts.reduce((n, p) => n + p.characters, 0) || 1;
      let upTo = 0;
      const ran = Number(out.progress);
      const parts = rec.narration.parts.map((p) => {
        const from = upTo / total;
        upTo += p.characters;
        const partState = done ? 'succeeded' : state === 'failed' || state === 'cancelled' ? (upTo / total <= ran ? 'succeeded' : state === 'failed' ? 'failed' : 'cancelled') : state !== 'running' ? 'waiting' : upTo / total <= ran ? 'succeeded' : from <= ran ? 'running' : 'queued';
        return { ...p, state: partState, job_id: null };
      });
      Object.assign(out, { narration: { script: rec.narration.script, speakers: rec.narration.speakers, parts } });
    }
    // As the server: an incognito job says so, and when it goes at the latest.
    if (rec.incognito) Object.assign(out, { incognito: true, expires_at: rec.created + INCOGNITO_TTL_S });
    if (rec.callback) Object.assign(out, { callback: rec.callback });
    if (!done) return out;
    out.result_url = `${base}/result`;
    if (rec.kind === '3d') Object.assign(out, { glb_url: `${base}/glb`, geometry_url: `${base}/geometry` });
    if (rec.kind === 'sound' || rec.kind === 'music') Object.assign(out, { audio_url: `${base}/audio`, peaks_url: `${base}/peaks` });
    if (rec.kind === 'video') Object.assign(out, { video_url: `${base}/video`, poster_url: `${base}/poster`, last_frame_url: `${base}/last-frame` });
    if (out.has_thumb) out.thumb_url = rec.kind === 'image' || rec.kind === 'cutout' ? `/v1/images/${rec.id}/thumb` : `${base}/thumb`;
    return out;
  };

  interface NewJob {
    kind: JobKind;
    model?: string;
    op?: string;
    params: Record<string, unknown>;
    name?: string | null;
    parent_id?: string | null;
    metaKind?: string;
    seed: number;
    width?: number;
    height?: number;
    seconds?: number;
    /** Seed data: finished this many seconds ago. */
    ago?: number;
    fail?: Rec['fail'];
    cancelled?: boolean;
    favorite?: boolean;
    instant?: boolean;
  }

  const make = (o: NewJob): Rec => {
    const model = o.model ?? o.kind;
    const lane = LANE[model] ?? (LANE['image'] as (typeof LANE)[string]);
    const run = o.instant ? 0.2 : rng.range(lane.run[0], lane.run[1]);
    const rec: Rec = {
      id: `${JOB_ID_PREFIX[o.kind]}${rng.id(20).toLowerCase()}`,
      kind: o.kind, model, op: o.op ?? (o.kind === 'cutout' ? 'cutout' : o.kind === 'voice' ? 'speech' : 'generate'), params: o.params, name: o.name ?? null, favorite: o.favorite ?? false,
      parent_id: o.parent_id ?? null, metaKind: o.metaKind ?? (o.kind === 'cutout' ? 'cutout' : 'generate'), gpu: lane.gpu, created: 0, loadAt: 0, runAt: 0, endAt: 0, cancelledAt: null, fail: o.fail ?? null,
      steps: lane.steps, seed: o.seed, width: o.width ?? 1024, height: o.height ?? 1024, seconds: o.seconds ?? 5, thumb: false,
      incognito: requestIncognito,
    };
    if (o.ago !== undefined) {
      rec.endAt = now() - o.ago;
      rec.runAt = rec.endAt - run;
      rec.loadAt = rec.runAt;
      rec.created = rec.runAt - rng.range(0.4, 2.5);
      if (o.cancelled) rec.cancelledAt = rec.endAt;
    } else {
      const t = now();
      rec.created = t;
      rec.loadAt = Math.max(t + (o.instant ? 0 : 0.6), gpuFree[lane.gpu] ?? 0);
      const switching = !o.instant && gpuModel[lane.gpu] !== model;
      rec.runAt = rec.loadAt + (switching ? SWITCH_S : 0);
      rec.endAt = rec.runAt + run;
      gpuFree[lane.gpu] = rec.endAt;
      gpuModel[lane.gpu] = model;
    }
    recs.set(rec.id, rec);
    return rec;
  };

  const created = (made: Rec[]): Response => {
    const first = made[0] as Rec;
    const body: JobCreated = { ...view(first), ids: made.map((r) => r.id), jobs: made.map(view) };
    return json(body, 202, { Location: `/v1/jobs/${first.id}` });
  };

  // ---- seed data ------------------------------------------------------------------------------------------

  if (!flags.empty) {
    const img = (prompt: string, ago: number, w = 1024, h = 1024, extra: Partial<NewJob> = {}): Rec =>
      make({ kind: 'image', params: { prompt, width: w, height: h, seed: 1000 + ago, steps: 4, references: 0, reference_ids: [] }, seed: 1000 + ago, width: w, height: h, ago, ...extra });
    const lighthouse = img('A lighthouse on a sea stack at dusk, long exposure', 240, 1344, 768, { favorite: true });
    const robot = img('Friendly tin toy robot, front view, plain background', 900, 1024, 1024, { name: 'Tin robot' });
    img('Moonlit bakery window, warm light, falling snow', 4200, 768, 1344);
    img('Isometric cutaway of a tiny observatory, soft clay render', 9100, 1024, 1024, { favorite: true });
    img('A ringed gas giant rising over a frozen moon', 20_000, 1344, 768);
    img('Brass pocket compass on a walnut desk, macro', 31_000, 1024, 1024);
    img('Paper boat in a rain gutter, macro shot', 52_000, 1024, 768, { fail: { code: 'out_of_memory', message: 'CUDA out of memory while decoding the image (tried to allocate 2.1 GiB).' } });
    make({ kind: 'cutout', params: { ...robot.params }, name: 'Tin robot', parent_id: robot.id, seed: robot.seed, ago: 700 });
    make({ kind: '3d', params: { engine: 'trellis2', seed: 42, mode: 'stochastic', params: {}, gaussian: false, resolution: '1024_cascade', smooth_shading: false, inputs: 1 }, name: 'Tin robot', seed: 7, ago: 500 });
    make({ kind: '3d', params: { engine: 'trellis2', seed: 43, mode: 'stochastic', params: {}, gaussian: false, resolution: '512', smooth_shading: true, inputs: 1 }, name: 'Compass', seed: 21, ago: 30_000 });
    make({ kind: '3d', params: { engine: 'pixal3d', seed: 42, mode: 'stochastic', params: {}, gaussian: false, resolution: null, smooth_shading: false, inputs: 1 }, seed: 33, ago: 86_000, cancelled: true });
    const snd = (prompt: string, ago: number, seconds: number, engine: 'moss' | 'sa3' = 'moss', extra: Partial<NewJob> = {}): Rec =>
      make({ kind: 'sound', model: SOUND_ENGINES[engine].model, params: { prompt, engine, seconds, seed: 77 + ago, steps: SOUND_ENGINES[engine].steps, cfg_scale: SOUND_ENGINES[engine].cfg_scale, negative_prompt: '', normalize: true, window_seconds: null }, seed: 77 + ago, seconds, ago, ...extra });
    snd('Heavy metal hatch slamming shut with an echo', 300, 4);
    const rain = snd('Rain on a tin roof with distant traffic', 3000, 12, 'sa3');
    snd('Soft, bright confirmation chime', 12_000, 1.5, 'moss', { name: 'Confirm chime' });
    snd('Old wooden door creaking open slowly', 40_000, 6, 'moss', { fail: { code: 'worker_died', message: 'The worker stopped while generating; it was retried once and failed again.' } });
    const vid = (prompt: string, ago: number, aspect: string, extra: Partial<NewJob> = {}): Rec => {
      const [w, h] = (VIDEO_SIZES['480p'] as Record<string, [number, number]>)[aspect] as [number, number];
      return make({ kind: 'video', params: { prompt, negative_prompt: '', mode: 'text', width: w, height: h, aspect, resolution: '480p', num_frames: 81, fps: 16, seconds: 5, quality: 'quality', steps: 8, guidance: 1, conditioning_scale: 1, seed: 500 + ago, inputs: [] }, seed: 500 + ago, width: w, height: h, seconds: 5, ago, ...extra });
    };
    const fox = vid('Side view of a fox trotting through fresh snow', 1500, '16:9');
    // A continuation of the fox clip (Extend this clip, smooth mode), so the sequence strip has something to show.
    const foxNext = vid('The fox stops and looks back over its shoulder', 1200, '16:9', { name: 'Side view of a fox trotting through fresh snow · part 2', parent_id: fox.id });
    foxNext.params = { ...foxNext.params, mode: 'extend', inputs: [0, 1, 2, 3].map((i) => ({ kind: 'keyframe', frame: i, name: `keyframe-${i}.png` })), extend: { of: fox.id, mode: 'smooth', overlap: 4, sequence_id: fox.id, index: 1 } };
    vid('Campfire at night, sparks drifting up', 26_000, '9:16', { name: 'Campfire loop' });
    vid('Slow push-in on a ringed planet', 70_000, '16:9', { cancelled: true });
    // Two renders (docs/RENDER.md): a turntable over three GPUs and a still in two strips.
    make({ kind: 'render', op: 'render', params: { mode: 'animation', format: 'mp4', gpus: 3, pieces: 12, preview: false, scene: 'script', frames: 48, frame_start: 1, frame_end: 48, width: 1280, height: 720, samples: 64 }, name: 'Spheres turntable', seed: 4242, width: 1280, height: 720, seconds: 2, ago: 2600 });
    make({ kind: 'render', op: 'render', params: { mode: 'still', format: 'png', gpus: 2, pieces: 2, preview: false, scene: 'blend', frames: 1, frame_start: 1, frame_end: 1, width: 1920, height: 1080, samples: 256 }, name: 'Kitchen interior', seed: 977, width: 1920, height: 1080, seconds: 1, ago: 18_000 });
    const say = (input: string, ago: number, voice = 'af_heart'): Rec =>
      make({ kind: 'voice', params: { input, voice, response_format: 'wav', speed: 1 }, seed: 900 + ago, seconds: Math.max(1.2, input.length / 15), ago });
    say('Your render is ready. I saved it to the gallery.', 2000);
    say('Good morning. Here is what happened overnight.', 50_000);
    // Job webhooks (`callback_url`): one delivered, one given up, one waiting for its next try.
    const hook = (rec: Rec, patch: Partial<JobCallbackView>): void => {
      rec.callback = { url: 'https://hooks.example.com/moonpie?…', has_secret: true, status: 'delivered', attempts: 1, max_attempts: 5, last_attempt_at: rec.endAt + 1, last_status: 204, last_error: null, next_attempt_at: null, delivered_at: rec.endAt + 1, ...patch };
    };
    hook(lighthouse, {});
    hook(rain, { url: 'https://render-farm.example.net/jobs/done', has_secret: false, status: 'failed', attempts: 5, last_status: 503, last_error: 'the receiver answered HTTP 503', delivered_at: null });
    hook(fox, { status: 'retrying', attempts: 2, last_status: null, last_error: 'connect ECONNREFUSED', delivered_at: null, next_attempt_at: now() + 120 });
  }

  // ---- auth of the studio mount, and the two registrations ------------------------------------------------

  const guardKey = (ctx: Ctx): Response | null => {
    const auth = ctx.headers.get('Authorization') ?? '';
    // Any `mp_…` key opens the mock studio; one with "wrong" in it is unknown, one with "noscope" lacks the scope.
    if (!/^Bearer mp_\S{6,}$/.test(auth) || auth.includes('wrong')) return err(401, 'unauthorized', 'missing or wrong API key');
    if (auth.includes('noscope')) return err(403, 'scope_denied', `this API key does not have the ${mockStudio()} scope`);
    return null;
  };
  type Scope = { studio: StudioId | null };
  type ScopedHandler = (ctx: Ctx, scope: Scope) => Response | Promise<Response>;
  const wrap = (handler: ScopedHandler, studio: boolean): Handler => async (ctx) => {
    try {
      if (studio) {
        const denied = guardKey(ctx);
        if (denied) return denied;
      }
      // Read synchronously before the handler: `make` and `listed` use it (a handler creates its jobs before it awaits).
      const tag = incognitoTag(ctx.headers);
      requestIncognito = tag && !('error' in tag) ? (tag.session ?? '1') : null;
      return await handler(ctx, { studio: studio ? mockStudio() : null });
    } catch (e) {
      if (e instanceof Bad) return err(e.status, e.code, e.message, e.retryAfter !== undefined ? { 'Retry-After': String(e.retryAfter) } : undefined);
      throw e;
    }
  };
  const on = (method: string, path: string, handler: ScopedHandler): void => {
    router.on(method, path, wrap(handler, false));
    router.on(method, STUDIO_PREFIX + path, wrap(handler, true));
  };

  // ---- incognito (`GET /v1/incognito`, `POST /v1/incognito/end`) -------------------------------------------

  on('GET', '/v1/incognito', () => json({ enabled: true, media_ttl_s: INCOGNITO_TTL_S, jobs: [...recs.values()].filter((r) => r.incognito).length }));
  on('POST', '/v1/incognito/end', ({ body }) => {
    const named = typeof body['session'] === 'string' ? body['session'] : null;
    const session = named ?? (requestIncognito && requestIncognito !== '1' ? requestIncognito : null);
    const all = body['all'] === true;
    if (!session && !all) throw new Bad(400, 'invalid_request', 'name the incognito session (X-MoonPie-Incognito: inc_..., or {"session": "inc_..."}), or send {"all": true}');
    let removed = 0;
    for (const [id, r] of recs) {
      if (r.incognito && (all || r.incognito === session)) {
        recs.delete(id);
        removed++;
      }
    }
    return json({ ended: true, session: all ? null : session, removed });
  });

  const kindsOf = (scope: Scope): JobKind[] => (scope.studio ? STUDIO_JOB_KINDS[scope.studio] : KINDS);
  const find = (ctx: Ctx, scope: Scope, kinds?: JobKind[], message = 'Unknown job id'): Rec => {
    const rec = recs.get(ctx.params['id'] ?? '');
    if (!rec || !kindsOf(scope).includes(rec.kind) || (kinds && !kinds.includes(rec.kind))) throw new Bad(404, 'not_found', message);
    return rec;
  };
  const finished = (rec: Rec, message = 'Result is not ready'): Rec => {
    const state = stateOf(rec);
    if (state === 'succeeded') return rec;
    throw state === 'failed' || state === 'cancelled' ? new Bad(404, 'not_found', message) : new Bad(409, 'conflict', message);
  };
  const admit = (kind: JobKind, count: number): void => {
    const busy = [...recs.values()].filter((r) => r.kind === kind && active(r)).length;
    if (busy + count > 8) throw new Bad(429, 'rate_limited', `the ${kind} queue is full; wait for a job to finish`, 5);
  };
  const libraryImage = (id: unknown): Rec => {
    const rec = typeof id === 'string' ? recs.get(id) : undefined;
    if (!rec || (rec.kind !== 'image' && rec.kind !== 'cutout')) throw new Bad(404, 'not_found', `Unknown reference image ${String(id)}`);
    return rec;
  };
  const randomSeed = (): number => rng.int(0, 2 ** 31 - 1);

  router.get(`${STUDIO_PREFIX}/info`, () => {
    const kind = mockStudio();
    const info: StudioInfo = { kind, title: STUDIO_TITLE[kind], version: '0.1.0-mock' };
    return json(info);
  });

  // ---- create ---------------------------------------------------------------------------------------------

  on('POST', '/v1/images/generations', ({ body }) => {
    const prompt = textField(body['prompt'], 'prompt', 1, 8000);
    const width = intField(body['width'], 'width', 1024, 256, 1536);
    const height = intField(body['height'], 'height', 1024, 256, 1536);
    if (width % 16 || height % 16) throw unprocessable('width and height must be multiples of 16');
    const seed = body['seed'] === null ? randomSeed() : intField(body['seed'], 'seed', 42, 0, Number.MAX_SAFE_INTEGER);
    const steps = intField(body['steps'], 'steps', 4, 1, 12);
    const variations = intField(body['variations'], 'variations', 1, 1, 4);
    const inline = listField(body['reference_images_base64'], 'reference_images_base64', 4);
    const ids = listField(body['reference_image_ids'], 'reference_image_ids', 4);
    if (inline.length + ids.length > 4) throw unprocessable('at most 4 reference images in total');
    inline.forEach((entry, i) => { if (!isUpload(entry)) throw unprocessable(`reference image ${i + 1} is not a readable image`); });
    ids.forEach(libraryImage);
    const name = nameField(body['name']);
    admit('image', variations);
    const references = inline.length + ids.length;
    return created(Array.from({ length: variations }, (_, i) =>
      make({ kind: 'image', params: { prompt, width, height, seed: seed + i, steps, references, reference_ids: ids }, name, seed: seed + i, width, height, metaKind: references ? 'edit' : 'generate' })));
  });

  on('POST', '/v1/images/cutout', ({ body }) => {
    const name = typeof body['name'] === 'string' ? body['name'].slice(0, 80) : null;
    admit('cutout', 1);
    if (typeof body['image_id'] === 'string') {
      const source = recs.get(body['image_id']);
      if (!source || (source.kind !== 'image' && source.kind !== 'cutout')) throw new Bad(404, 'not_found', 'Unknown image id');
      if (stateOf(source) !== 'succeeded') throw new Bad(409, 'conflict', 'Result is not ready');
      return created([make({ kind: 'cutout', params: { ...source.params }, name: name ?? source.name, parent_id: source.id, seed: source.seed, width: source.width, height: source.height })]);
    }
    const image = body['image'] ?? body['image_base64'];
    if (!isUpload(image)) throw new Bad(400, 'invalid_request', 'image is not a readable image');
    return created([make({ kind: 'cutout', params: {}, name, seed: randomSeed() })]);
  });

  on('POST', '/v1/assets', ({ body }) => {
    const images = body['images_base64'] !== undefined && body['images_base64'] !== null ? listField(body['images_base64'], 'images_base64', 8) : body['image_base64'] !== undefined && body['image_base64'] !== null ? [body['image_base64']] : [];
    if (images.length === 0) throw unprocessable('Provide image_base64 or images_base64');
    const engine = body['engine'] === undefined || body['engine'] === null ? 'trellis2' : String(body['engine']);
    if (!(engine in ENGINES_3D)) throw unprocessable(`Unknown engine ${engine}`);
    const spec = ENGINES_3D[engine as keyof typeof ENGINES_3D];
    if (images.length > 1 && !spec.features.multiview) throw unprocessable(`${spec.name} takes a single image`);
    const mode = body['mode'] === undefined || body['mode'] === null ? 'stochastic' : String(body['mode']);
    if (mode !== 'stochastic' && mode !== 'multidiffusion') throw unprocessable('mode must be stochastic or multidiffusion');
    const seed = intField(body['seed'], 'seed', 42, 0, 2 ** 62);
    const variations = intField(body['variations'], 'variations', 1, 1, 4);
    const resolution = body['resolution'] === undefined || body['resolution'] === null ? null : String(body['resolution']);
    if (engine === 'pixal3d' && resolution !== null && resolution !== '1024_cascade') throw unprocessable('Pixal3D only supports the 1024_cascade resolution');
    const params: Record<string, number> = {};
    const raw = body['params'];
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== 'object' || Array.isArray(raw)) throw unprocessable('params must be an object');
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const rule = PARAMS_3D[key];
        if (!rule) throw unprocessable(`Unknown parameter ${key}`);
        if (typeof value !== 'number' || value < rule.min || value > rule.max) throw unprocessable(`${key} must be between ${rule.min} and ${rule.max}`);
        params[key] = value;
      }
    }
    images.forEach((entry, i) => { if (!isUpload(entry)) throw unprocessable(`Image ${i + 1}: is not a readable image`); });
    const name = nameField(body['name']);
    admit('3d', variations);
    return created(Array.from({ length: variations }, (_, i) =>
      make({ kind: '3d', params: { engine, seed: seed + i, mode, params, gaussian: body['gaussian'] === true, resolution, smooth_shading: body['smooth_shading'] === true, inputs: images.length }, name, seed: seed + i })));
  });

  on('POST', '/v1/sounds', ({ body }) => {
    const prompt = textField(body['prompt'], 'prompt', 2, 600);
    const engineName = body['engine'] === undefined || body['engine'] === null ? 'moss' : String(body['engine']);
    if (engineName !== 'moss' && engineName !== 'sa3') throw unprocessable('engine must be moss or sa3');
    const engine = SOUND_ENGINES[engineName];
    const seconds = numField(body['seconds'], 'seconds', 5, 0.5, 47);
    if (seconds > engine.max_seconds) throw unprocessable(`Maximum length for ${engine.label} is ${engine.max_seconds} seconds`);
    const seed = body['seed'] === undefined || body['seed'] === null ? randomSeed() : intField(body['seed'], 'seed', 0, 0, 2 ** 31 - 1);
    const steps = intField(body['steps'] || null, 'steps', engine.steps, 1, 150);
    const cfg = numField(body['cfg_scale'] || null, 'cfg_scale', engine.cfg_scale, 1, 12);
    const negative = textField(body['negative_prompt'], 'negative_prompt', 0, 300, true);
    const variations = intField(body['variations'], 'variations', 1, 1, 4);
    const normalize = body['normalize'] === undefined || body['normalize'] === null ? true : body['normalize'] === true;
    const window = body['window_seconds'] === undefined || body['window_seconds'] === null ? null : intField(body['window_seconds'], 'window_seconds', 0, 2, 30);
    const name = nameField(body['name']);
    admit('sound', variations);
    return created(Array.from({ length: variations }, (_, i) =>
      make({ kind: 'sound', model: engine.model, params: { prompt, engine: engineName, seconds, seed: seed + i, steps, cfg_scale: cfg, negative_prompt: negative, normalize, window_seconds: window }, name, seed: seed + i, seconds })));
  });

  on('POST', '/v1/videos', ({ body }) => {
    const prompt = textField(body['prompt'], 'prompt', 2, 2000);
    const negative = textField(body['negative_prompt'], 'negative_prompt', 0, 600, true);
    const resolution = body['resolution'] === undefined || body['resolution'] === null ? '480p' : String(body['resolution']);
    const sizes = VIDEO_SIZES[resolution];
    if (!sizes) throw unprocessable('resolution must be 480p or 720p');
    let aspect = body['aspect'] === undefined || body['aspect'] === null ? 'auto' : String(body['aspect']);
    if (aspect !== 'auto' && !(aspect in sizes)) throw unprocessable('aspect must be auto, 16:9, 9:16, 1:1, 4:3 or 3:4');
    const seconds = numField(body['seconds'], 'seconds', 5, 1, 5);
    const frames = Math.max(17, Math.min(81, Math.round((seconds * 16) / 4) * 4 + 1));
    const quality = body['quality'] === undefined || body['quality'] === null ? 'quality' : String(body['quality']);
    if (quality !== 'fast' && quality !== 'quality') throw unprocessable('quality must be fast or quality');
    const steps = body['steps'] === undefined || body['steps'] === null ? (quality === 'fast' ? 4 : 8) : intField(body['steps'], 'steps', 0, 2, 30);
    const guidance = numField(body['guidance'], 'guidance', 1, 1, 8);
    const conditioning = numField(body['conditioning_scale'], 'conditioning_scale', 1, 0, 2);
    const seed = body['seed'] === undefined || body['seed'] === null ? randomSeed() : intField(body['seed'], 'seed', 0, 0, 2 ** 31 - 1);
    const variations = intField(body['variations'], 'variations', 1, 1, 4);
    const inputs: { kind: string; frame?: number; name: string }[] = [];
    if (body['image'] !== undefined && body['image'] !== null) {
      if (!isUpload(body['image'])) throw unprocessable('image is not a readable image');
      inputs.push({ kind: 'keyframe', frame: 0, name: 'keyframe-0.png' });
    }
    const first = inputs.length;
    listField(body['keyframes'], 'keyframes', 5).forEach((entry, i) => {
      const k = entry as { image?: unknown; position?: unknown } | null;
      if (!k || typeof k !== 'object' || !isUpload(k.image)) throw unprocessable(`keyframe ${i + 1} must be an object with an image`);
      const named: Record<string, number> = { start: 0, middle: 0.5, end: 1 };
      const at = k.position === undefined || k.position === null ? 0 : typeof k.position === 'string' && k.position in named ? (named[k.position] as number) : Number(k.position);
      if (!Number.isFinite(at) || at < 0 || at > 1) throw unprocessable('keyframe position must be start, middle, end or a number from 0 to 1');
      inputs.push({ kind: 'keyframe', frame: Math.round(at * (frames - 1)), name: `keyframe-${first + i}.png` });
    });
    const keyframes = inputs.length;
    listField(body['references'], 'references', 3).forEach((entry, i) => {
      const r = entry as { image?: unknown; role?: unknown } | null;
      if (!r || typeof r !== 'object' || !isUpload(r.image)) throw unprocessable(`reference ${i + 1} must be an object with an image`);
      const role = r.role === undefined || r.role === null ? 'subject' : String(r.role);
      if (!['subject', 'object', 'scene'].includes(role)) throw unprocessable('reference role must be subject, object or scene');
      inputs.push({ kind: role, name: `reference-${i}-${role}.png` });
    });
    const references = inputs.length - keyframes;
    const mode = keyframes && references ? 'keyframes+references' : references ? 'references' : keyframes === 1 && inputs[0]?.frame === 0 ? 'image' : keyframes ? 'keyframes' : 'text';
    if (aspect === 'auto') aspect = '16:9';
    const [width, height] = sizes[aspect] as [number, number];
    const name = nameField(body['name']);
    admit('video', variations);
    const length = Math.round(((frames - 1) / 16) * 100) / 100;
    return created(Array.from({ length: variations }, (_, i) =>
      make({ kind: 'video', params: { prompt, negative_prompt: negative, mode, width, height, aspect, resolution, num_frames: frames, fps: 16, seconds: length, quality, steps, guidance, conditioning_scale: conditioning, seed: seed + i, inputs }, name, seed: seed + i, width, height, seconds: length })));
  });

  /** Speech to text. The mock transport does not read multipart uploads, so every recording "says" the same line. */
  on('POST', '/v1/audio/transcriptions', async () => {
    await new Promise((resolve) => setTimeout(resolve, flags.empty ? 0 : 600));
    return json({ text: 'This is what the mock server heard you say.' });
  });

  // "Extend this clip" and "join clips" (server: generators/video-extend.ts, docs/VIDEO-EXTEND.md).
  on('POST', '/v1/jobs/:id/extend', (ctx, scope) => {
    const parent = finished(find(ctx, scope, ['video'], 'Unknown video id'), 'This video is not finished yet');
    const body = ctx.body;
    const mode = body['mode'] === undefined || body['mode'] === null ? 'last_frame' : String(body['mode']);
    if (mode !== 'last_frame' && mode !== 'smooth') throw unprocessable('mode must be last_frame or smooth');
    const overlap = mode === 'smooth' ? intField(body['overlap'], 'overlap', VIDEO_EXTEND_OVERLAP.default, VIDEO_EXTEND_OVERLAP.min, VIDEO_EXTEND_OVERLAP.max) : 1;
    const seconds = numField(body['seconds'], 'seconds', Math.max(1, Math.min(5, Number(parent.params['seconds']) || 5)), 1, 5);
    const frames = videoFramesFor(seconds);
    const before = extendInfoOf(parent.params);
    const extend = { of: parent.id, mode, overlap, sequence_id: before?.sequence_id ?? parent.id, index: (before?.index ?? 0) + 1 };
    const prompt = typeof body['prompt'] === 'string' && body['prompt'].trim() ? textField(body['prompt'], 'prompt', 2, 2000) : String(parent.params['prompt'] ?? '');
    const seed = typeof body['seed'] === 'number' ? body['seed'] : randomSeed();
    const base = String(parent.name ?? parent.params['prompt'] ?? 'Clip').replace(/ · part \d+$/, '').slice(0, 60);
    const name = typeof body['name'] === 'string' && body['name'].trim() ? nameField(body['name']) : `${base} · part ${extend.index + 1}`;
    const inputs = Array.from({ length: overlap }, (_, i) => ({ kind: 'keyframe', frame: i, name: `keyframe-${i}.png` }));
    const length = Math.round(((frames - 1) / 16) * 100) / 100;
    admit('video', 1);
    return created([make({ kind: 'video', params: { ...parent.params, prompt, mode: 'extend', num_frames: frames, seconds: length, seed, inputs, extend }, parent_id: parent.id, name, seed, width: parent.width, height: parent.height, seconds: length })]);
  });
  // Render (server: generators/render.ts, docs/RENDER.md): a Blender scene on up to three GPUs. Nothing is rendered
  // here; the job runs like any other and its picture is the mock's drawn art.
  on('GET', '/v1/renders', () => json({
    enabled: true, available: true, reason: null, max_gpus: 3, default_gpus: 2, gpu0: false, scripts: true, sandbox: 'required', device: 'CUDA',
    modes: ['still', 'animation'], formats: { still: ['png', 'jpg', 'exr'], animation: ['mp4', 'png', 'exr'] },
    limits: { blend_mb: 256, script_chars: 200000, min_side: 16, max_side: 8192, samples: [1, 8192], max_frames: 2400, max_frame_number: 1048574, fps: [1, 120], strip_overlap: 24, pieces_per_gpu: 4 },
    preview: { samples: 16, scale: 0.5 },
  }));
  on('POST', '/v1/renders', ({ body }) => {
    if (requestIncognito) throw new Bad(409, 'incognito_unavailable', 'A render cannot be made in incognito: it is stored by design. Leave incognito to do this.');
    const script = typeof body['script'] === 'string' ? body['script'] : '';
    const blend = typeof body['blend'] === 'string' ? body['blend'] : '';
    if (!script.trim() && !blend) throw unprocessable('Send the scene: a .blend file as `blend`, and / or a Python script that builds it as `script`');
    if (script.length > 200_000) throw unprocessable('script is longer than 200000 characters');
    const preview = body['preview'] === true;
    const mode = preview ? 'still' : body['mode'] === 'animation' ? 'animation' : 'still';
    const formats = mode === 'still' ? ['png', 'jpg', 'exr'] : ['mp4', 'png', 'exr'];
    const format = typeof body['format'] === 'string' ? body['format'] : (formats[0] as string);
    if (!formats.includes(format)) throw unprocessable(`format of a ${mode} must be one of: ${formats.join(', ')}`);
    const scale = preview ? 0.5 : 1;
    const width = Math.round(intField(body['width'], 'width', 1280, 16, 8192) * scale);
    const height = Math.round(intField(body['height'], 'height', 720, 16, 8192) * scale);
    const samples = Math.min(intField(body['samples'], 'samples', 64, 1, 8192), preview ? 16 : 8192);
    const gpusAsked = intField(body['gpus'], 'gpus', mode === 'animation' ? 2 : 1, 1, 64);
    if (gpusAsked > 3) throw unprocessable('gpus must be from 1 to 3 on this server');
    const gpus = preview || (mode === 'still' && format === 'exr') ? 1 : gpusAsked;
    const start = intField(body['frame_start'], 'frame_start', 1, 0, 1048574);
    const end = intField(body['frame_end'], 'frame_end', mode === 'animation' ? 48 : start, start, 1048574);
    const frames = mode === 'animation' ? end - start + 1 : 1;
    if (frames > 2400) throw unprocessable(`An animation may have at most 2400 frames; this one has ${frames}`);
    const pieces = mode === 'animation' ? Math.min(frames, gpus * 4) : gpus;
    admit('render', 1);
    const name = nameField(body['name']);
    return created([make({ kind: 'render', op: 'render', params: { mode, format, gpus, pieces, preview, scene: blend ? 'blend' : 'script', frames, frame_start: start, frame_end: end, width, height, samples }, name, seed: randomSeed(), width, height, seconds: frames / 24 })]);
  });
  // Recast (server: generators/recast.ts, docs/RECAST.md). The upload is multipart, which the mock transport does not
  // read: every recast is of "a 12 s clip" with the defaults; a JSON body (tests, scripts) is checked like the server.
  on('GET', '/v1/videos/recast', () => json({
    enabled: true, available: true, missing: [], engine: 'vace', max_seconds: 30, overlap_frames: 5, voice_swap: true,
    limits: { references: 4, upload_mb: 300, min_seconds: 1, prompt: 2000 }, backgrounds: ['keep', 'new'], consent_required: true,
  }));
  on('POST', '/v1/videos/recast', ({ body }) => {
    if (requestIncognito) throw new Bad(409, 'incognito_unavailable', 'A recast cannot be made in incognito: it is stored by design. Leave incognito to do this.');
    const multipart = Object.keys(body).length === 0;
    if (!multipart) {
      if (body['consent'] !== true && body['consent'] !== 'true') throw unprocessable('consent must be true: confirm that everyone real in the video and in the reference pictures is you, or agreed to have this video made');
      if (!isUpload(body['video'])) throw unprocessable('Send the source video as `video` (a file part, base64 or a data: URL)');
      const pictures = listField(body['references'], 'references', 4).length + (typeof body['avatar_profile'] === 'string' && body['avatar_profile'] ? 1 : 0);
      if (pictures < 1) throw unprocessable('Add 1 to 4 pictures of the new character (references), or choose an avatar profile');
      if (pictures > 4) throw unprocessable('At most 4 reference pictures');
    }
    const background = body['background'] === 'new' ? 'new' : 'keep';
    const resolution = body['resolution'] === '720p' ? '720p' : '480p';
    const quality = body['quality'] === 'quality' ? 'quality' : 'fast';
    const voice = typeof body['voice'] === 'string' && body['voice'] ? body['voice'] : null;
    const seconds = 12;
    const frames = seconds * 16;
    const pieces = 1 + Math.ceil(Math.max(0, frames - 81) / 76);
    const [width, height] = (VIDEO_SIZES[resolution] as Record<string, [number, number]>)['16:9'] as [number, number];
    const seed = body['seed'] === undefined || body['seed'] === null || body['seed'] === '' ? randomSeed() : intField(body['seed'], 'seed', 0, 0, 2 ** 31 - 1);
    const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim().slice(0, 2000) : '';
    admit('video', 1);
    return created([make({
      kind: 'video', op: 'recast',
      params: {
        mode: 'recast', prompt, negative_prompt: '', background, resolution, aspect: '16:9', width, height, quality, steps: quality === 'fast' ? 4 : 8, seed, fps: 16,
        seconds, num_frames: frames, source_seconds: seconds, trimmed: false, pieces, references: multipart ? 1 : listField(body['references'], 'references', 4).length,
        avatar_profile: null, audio: voice ? 'voice' : body['audio'] === 'none' ? 'none' : 'original', voice, voice_name: voice ? 'Your voice' : null, engine: 'vace', ai_generated: true,
      },
      name: typeof body['name'] === 'string' && body['name'].trim() ? nameField(body['name']) : 'Recast', seed, width, height, seconds,
    })]);
  });
  on('POST', '/v1/videos/join', (ctx, scope) => {
    if (requestIncognito) throw new Bad(409, 'incognito_unavailable', 'A joined video cannot be made in incognito: it is stored by design. Leave incognito to do this.');
    const ids = ctx.body['ids'];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string')) throw unprocessable('ids must be a list of video ids');
    if (ids.length < VIDEO_JOIN_LIMITS.min || ids.length > VIDEO_JOIN_LIMITS.max) throw unprocessable(`Join ${VIDEO_JOIN_LIMITS.min} to ${VIDEO_JOIN_LIMITS.max} clips`);
    const clips = (ids as string[]).map((id) => finished(find({ ...ctx, params: { id } }, scope, ['video'], 'Unknown video id'), 'This video is not finished yet'));
    const trimOverlap = ctx.body['trim_overlap'] !== false;
    const trimmed = clips.map((clip, i) => { const info = extendInfoOf(clip.params); return trimOverlap && i > 0 && info && info.of === clips[i - 1]?.id ? info.overlap : 0; });
    const first = clips[0] as Rec;
    const frames = clips.reduce((sum, clip, i) => sum + (Number(clip.params['num_frames']) || 81) - (trimmed[i] ?? 0), 0);
    const seconds = Math.round((frames / 16) * 100) / 100;
    const name = typeof ctx.body['name'] === 'string' && ctx.body['name'].trim() ? nameField(ctx.body['name']) : `${String(first.name ?? first.params['prompt'] ?? 'Clips').replace(/ · part \d+$/, '').slice(0, 60)} · joined`;
    const rec = make({ kind: 'video', op: 'join', params: { prompt: first.params['prompt'] ?? '', mode: 'joined', width: first.width, height: first.height, aspect: first.params['aspect'] ?? null, resolution: first.params['resolution'] ?? null, fps: 16, num_frames: frames, seconds, joined: { ids, trimmed } }, name, seed: first.seed, width: first.width, height: first.height, seconds, instant: true });
    rec.loadAt = rec.runAt = rec.endAt = rec.created;
    return json(view(rec), 201);
  });
  on('GET', '/v1/jobs/:id/sequence', (ctx, scope) => {
    const rec = find(ctx, scope, ['video'], 'Unknown video id');
    const up: Rec[] = [rec];
    for (let info = extendInfoOf(rec.params); info && up.length < 200;) {
      const parent = recs.get(info.of);
      if (!parent || up.includes(parent)) break;
      up.unshift(parent);
      info = extendInfoOf(parent.params);
    }
    const down = [...recs.values()].filter((r) => r.kind === 'video' && extendInfoOf(r.params)?.of === rec.id && !up.includes(r)).sort((a, b) => b.created - a.created);
    return json({ object: 'video.sequence', sequence_id: extendInfoOf(rec.params)?.sequence_id ?? rec.id, chain: up.map((r) => r.id), clips: [...up, ...down].map((r) => ({ ...view(r), extend: extendInfoOf(r.params) })) });
  });

  /** A long text or a script, as one background job (the parts and their speakers as the server plans them). */
  on('POST', '/v1/audio/narrations', ({ body }) => {
    if (typeof body['input'] !== 'string' || !body['input'].trim()) return json({ error: { code: 'invalid_request', message: 'input is required: the text (or script) to read', param: 'input' } }, 400);
    if (body['input'].length > MAX_NARRATION_CHARS) return json({ error: { code: 'invalid_request', message: 'input is too long', param: 'input' } }, 400);
    const script = body['script'] === true;
    const lines = script ? parseSpeechScript(body['input']).lines : narrationLines(body['input']);
    if (!lines.length) return json({ error: { code: 'invalid_request', message: 'input has nothing to read', param: 'input' } }, 400);
    const chunks = planNarration(lines, { gapMs: typeof body['gap_ms'] === 'number' ? body['gap_ms'] : undefined });
    const speakers = [...new Set(chunks.map((c) => c.speaker ?? 'Narrator'))];
    const format = typeof body['response_format'] === 'string' ? body['response_format'] : 'mp3';
    const characters = chunks.reduce((n, c) => n + c.text.length, 0);
    admit('voice', 1);
    const rec = make({ kind: 'voice', op: 'narration', params: { input: body['input'].slice(0, 4000), narration: true, script, voice: body['voice'] ?? 'af_heart', response_format: format, parts: chunks.length, characters, speakers }, name: nameField(body['name']), seed: randomSeed(), seconds: Math.max(2, characters / 15) });
    rec.endAt = rec.runAt + Math.min(20, 2 + chunks.length * 1.5);
    rec.narration = { script, speakers, parts: chunks.map((c, n) => ({ n, speaker: c.speaker ?? 'Narrator', preview: c.text.slice(0, 80), characters: c.text.length })) };
    return created([rec]);
  });

  /** The OpenAI call: the audio itself. (The mock always answers with WAV, whatever `response_format` asks for.) */
  on('POST', '/v1/audio/speech', async ({ body }) => {
    const openaiError = (status: number, message: string): Response => json({ error: { message, type: 'invalid_request_error', param: null, code: 'invalid_request' } }, status);
    if (typeof body['input'] !== 'string' || !body['input'].trim()) return openaiError(422, 'input must not be blank');
    if (body['input'].length > 4096) return openaiError(422, 'input must be at most 4096 characters');
    const format = body['response_format'] === undefined || body['response_format'] === null ? 'mp3' : String(body['response_format']);
    if (!['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'].includes(format)) return openaiError(400, 'response_format must be mp3, opus, aac, flac, wav or pcm');
    const input = body['input'].trim();
    const speed = typeof body['speed'] === 'number' && body['speed'] > 0 ? body['speed'] : 1;
    // IndexTTS-2 is not installed in the mock (routes-voices.ts lists it as unavailable).
    if (body['engine'] === 'indextts') return json({ error: { message: 'IndexTTS-2 is not installed on this server', type: 'invalid_request_error', param: 'engine', code: 'model_unavailable' } }, 503);
    const seed = typeof body['seed'] === 'number' && Number.isInteger(body['seed']) ? body['seed'] : randomSeed();
    // The Moon-Pie extras (engine, emotion, output) are kept as the server keeps them, so Retry reproduces them.
    const extras = Object.fromEntries(['engine', 'preset', 'exaggeration', 'cfg_weight', 'temperature', 'top_p', 'min_p', 'repetition_penalty', 'top_k', 'num_beams', 'instruct', 'emotion', 'emotion_text', 'emotion_voice', 'emotion_alpha', 'emotion_random', 'language', 'mix', 'pitch', 'tone', 'gain', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'pad_ms', 'markup'].filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
    const rec = make({ kind: 'voice', params: { input, voice: body['voice'] ?? 'af_heart', response_format: format, speed, seed, ...extras }, seed, seconds: Math.max(1, input.length / 15 / speed), instant: true });
    rec.loadAt = rec.runAt = rec.created;
    rec.endAt = rec.created;
    await new Promise((resolve) => setTimeout(resolve, flags.empty ? 0 : 700));
    if (body['stream_format'] === 'sse') {
      // Streamed: the samples in three deltas (raw PCM for `pcm`, else the WAV bytes), then done.
      const wav = wavOf(rec);
      const bytes = wav.bytes;
      const audio = format === 'pcm' ? bytes.subarray(44) : bytes;
      const third = Math.ceil(audio.length / 3);
      const b64 = (u: Uint8Array): string => {
        let text = '';
        for (let i = 0; i < u.length; i += 0x8000) text += String.fromCharCode(...u.subarray(i, i + 0x8000));
        return btoa(text);
      };
      let events = '';
      for (let i = 0; i < 3; i += 1) events += `event: speech.audio.delta\ndata: ${JSON.stringify({ type: 'speech.audio.delta', audio: b64(audio.subarray(i * third, (i + 1) * third)), format, sample_rate: wav.sample_rate, part: i, parts: 3 })}\n\n`;
      events += `event: speech.audio.done\ndata: ${JSON.stringify({ type: 'speech.audio.done', job_id: rec.id, seed, duration_s: rec.seconds, streamed: true, usage: { input_tokens: Math.ceil(input.length / 4), output_tokens: 0, total_tokens: Math.ceil(input.length / 4) } })}\n\n`;
      return new Response(events, { status: 200, headers: { 'Content-Type': 'text/event-stream', 'X-MoonPie-Job': rec.id } });
    }
    return binary(wavOf(rec).bytes, 'audio/wav', { 'X-MoonPie-Job': rec.id, 'X-MoonPie-Seed': String(seed) });
  });

  // ---- the shared job surface -----------------------------------------------------------------------------

  /** `owner=me|all` as the server answers it; the focused studio pages (a key) keep the old shape. */
  const ownerInfo = (query: URLSearchParams, scope: Scope): { owner?: 'me' | 'all'; can_see_all?: boolean } => {
    if (scope.studio) return {};
    const owner = query.get('owner');
    if (owner && owner !== 'me' && owner !== 'all') throw new Bad(400, 'invalid_request', 'owner must be me or all');
    return { owner: owner === 'all' ? 'all' : 'me', can_see_all: true };
  };
  const listed = (scope: Scope, query: URLSearchParams, kinds: JobKind[]): Rec[] => {
    const q = (query.get('q') ?? '').trim().toLowerCase();
    // With the incognito header only that session's jobs; without it only the library (incognito jobs never).
    const session = requestIncognito;
    return [...recs.values()]
      .filter((r) => r.incognito === session)
      .filter((r) => kinds.includes(r.kind) && kindsOf(scope).includes(r.kind))
      .filter((r) => !q || `${r.name ?? ''} ${String(r.params['prompt'] ?? r.params['input'] ?? '')} ${r.id}`.toLowerCase().includes(q))
      .sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
  };
  const page = (rows: Rec[], query: URLSearchParams): Rec[] => {
    const clamp = (name: string, fallback: number, min: number, max: number): number => {
      const raw = query.get(name);
      const v = Number(raw);
      return raw === null || !Number.isFinite(v) ? fallback : Math.max(min, Math.min(max, Math.trunc(v)));
    };
    const offset = clamp('offset', 0, 0, 1_000_000_000);
    return rows.slice(offset, offset + clamp('limit', 60, 1, 200));
  };

  on('GET', '/v1/jobs', ({ query }, scope) => {
    const state = query.get('state');
    if (state && !STATES.includes(state as JobState)) throw new Bad(400, 'invalid_request', 'unknown state');
    const kindParam = query.get('kind');
    const kinds = kindParam ? (kindParam.split(',').filter((k) => (KINDS as string[]).includes(k)) as JobKind[]) : KINDS;
    const favorites = ['1', 'true', 'yes', 'on'].includes((query.get('favorites') ?? '').toLowerCase());
    const rows = listed(scope, query, kinds).filter((r) => (!state || stateOf(r) === state) && (!favorites || r.favorite));
    // Every mock job is the signed-in owner's own, so "Only mine" and "Everyone" list the same (docs/API.md).
    const out: JobList = { total: rows.length, jobs: page(rows, query).map(view), ...ownerInfo(query, scope) };
    return json(out);
  });
  on('GET', '/v1/jobs/:id', (ctx, scope) => json(view(find(ctx, scope))));

  const patchJob = (ctx: Ctx, scope: Scope, kinds?: JobKind[]): Response => {
    const rec = find(ctx, scope, kinds);
    if ('name' in ctx.body) {
      const name = ctx.body['name'];
      if (name !== null && (typeof name !== 'string' || name.length > 80)) throw unprocessable('name must be a string of at most 80 characters');
      rec.name = typeof name === 'string' ? name.trim() || null : null;
    }
    if ('favorite' in ctx.body) {
      if (typeof ctx.body['favorite'] !== 'boolean') throw unprocessable('favorite must be true or false');
      rec.favorite = ctx.body['favorite'];
    }
    return json(view(rec));
  };
  on('PATCH', '/v1/jobs/:id', (ctx, scope) => patchJob(ctx, scope));

  on('GET', '/v1/jobs/:id/events', (ctx, scope) => {
    const rec = find(ctx, scope);
    return sse(ctx, async (sink) => {
      const send = (event: JobStreamEvent): void => sink.send(event, event.type);
      let last = view(rec);
      send({ type: 'state', state: last.state, time: now() });
      send({ type: 'progress', progress: last.progress, ...(last.message ? { message: last.message } : {}), time: now() });
      while (!sink.closed && recs.has(rec.id) && active(rec)) {
        await sink.sleep(400);
        const next = view(rec);
        if (next.state !== last.state && active(rec)) send({ type: 'state', state: next.state, time: now() });
        if (active(rec) && (next.progress !== last.progress || next.message !== last.message)) send({ type: 'progress', progress: next.progress, ...(next.message ? { message: next.message } : {}), time: now() });
        last = next;
      }
      if (!sink.closed) send({ type: 'done', job: view(rec) });
      sink.close();
    });
  });

  on('POST', '/v1/jobs/:id/callback/redeliver', (ctx, scope) => {
    const rec = find(ctx, scope);
    if (!rec.callback) throw new Bad(409, 'conflict', 'This job was not submitted with a callback_url');
    if (active(rec)) throw new Bad(409, 'conflict', 'The job has not finished yet; its webhook is sent when it does');
    // The mock receiver always answers at once.
    const t = now();
    rec.callback = { ...rec.callback, status: 'delivered', attempts: 1, last_attempt_at: t, last_status: 204, last_error: null, next_attempt_at: null, delivered_at: t };
    const answer: JobCallbackRedeliver = { id: rec.id, callback: rec.callback };
    return json(answer);
  });

  on('POST', '/v1/jobs/:id/cancel', (ctx, scope) => {
    const rec = find(ctx, scope);
    if (active(rec)) {
      rec.cancelledAt = now();
      // The lane is free again: whatever waits behind it moves up by the time that was left.
      const left = rec.endAt - Math.max(now(), rec.loadAt);
      for (const other of recs.values()) {
        if (other === rec || other.gpu !== rec.gpu || !active(other) || other.runAt < rec.runAt) continue;
        other.loadAt = Math.max(now(), other.loadAt - left);
        other.runAt = Math.max(other.loadAt, other.runAt - left);
        other.endAt -= left;
      }
      gpuFree[rec.gpu] = Math.max(now(), (gpuFree[rec.gpu] ?? 0) - left);
    }
    return json(view(rec));
  });

  // The same job again with its stored inputs (server: generators/rerun.ts). Voice and avatar answer 409 (fill the form).
  on('POST', '/v1/jobs/:id/rerun', (ctx, scope) => {
    const rec = find(ctx, scope);
    if (rec.kind === 'voice' || rec.kind === 'avatar') throw new Bad(409, 'conflict', 'Speech is made again from the form: the text and voice are filled in for you.');
    const body = ctx.body ?? {};
    let seed = rec.seed;
    if (body['seed'] !== undefined && body['seed'] !== null) {
      if (rec.kind === 'cutout') throw unprocessable('A background removal has no seed to change');
      if (body['seed'] === 'random') seed = rng.int(0, 2 ** 31 - 1);
      else if (typeof body['seed'] === 'number' && Number.isInteger(body['seed']) && body['seed'] >= 0 && body['seed'] <= 2 ** 31 - 1) seed = body['seed'];
      else throw unprocessable('seed must be a whole number from 0 to 2147483647, or "random"');
    }
    const params: Record<string, unknown> = { ...rec.params, ...(rec.kind === 'cutout' ? {} : { seed }) };
    if (body['prompt'] !== undefined && body['prompt'] !== null) {
      if (rec.kind === 'cutout' || rec.kind === '3d') throw unprocessable(`A ${rec.kind === '3d' ? '3D' : rec.kind} job has no prompt to change`);
      params['prompt'] = textField(body['prompt'], 'prompt', 1, 8000);
    }
    const name = typeof body['name'] === 'string' ? body['name'].trim() || null : rec.name;
    return created([make({ kind: rec.kind, model: rec.model, op: rec.op, params, name, parent_id: rec.parent_id, metaKind: rec.metaKind, seed, width: rec.width, height: rec.height, seconds: rec.seconds })]);
  });

  on('DELETE', '/v1/jobs/:id', (ctx, scope) => {
    const rec = find(ctx, scope);
    if (active(rec)) throw new Bad(409, 'conflict', 'Wait for the job to finish (or cancel it) before deleting it');
    recs.delete(rec.id);
    const out: JobDeleted = { deleted: rec.id };
    return json(out);
  });

  // ---- the media library: bulk actions, tags, collections (apps/server/src/generators/library.ts) ---------

  const tags = new Map<string, string[]>();
  const collections = new Map<string, { id: string; name: string; color: string; icon: string; created_at: number; updated_at: number; items: Map<string, number> }>();
  const bulkIds = (body: Record<string, unknown>): string[] => {
    const ids = body['ids'];
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || ids.some((id) => typeof id !== 'string')) throw unprocessable('ids must be a list of 1 to 500 job ids');
    return [...new Set(ids as string[])];
  };
  const reach = (scope: Scope, id: string): Rec | null => {
    const rec = recs.get(id);
    return rec && rec.incognito === null && kindsOf(scope).includes(rec.kind) ? rec : null;
  };
  const libView = (rec: Rec) => ({ ...view(rec), tags: tags.get(rec.id) ?? [], collections: [...collections.values()].filter((c) => c.items.has(rec.id)).map((c) => c.id) });
  const bytesOf = (rec: Rec): number => (stateOf(rec) === 'succeeded' ? filesOf(rec).reduce((s, f) => s + f.bytes, 0) : 0);
  const collectionView = (c: { id: string; name: string; color: string; icon: string; created_at: number; updated_at: number; items: Map<string, number> }) => {
    const alive = [...c.items.keys()].filter((id) => recs.has(id));
    return { id: c.id, object: 'collection', name: c.name, color: c.color, icon: c.icon, count: alive.length, cover_id: alive[alive.length - 1] ?? null, created_at: c.created_at, updated_at: c.updated_at };
  };
  const collection = (id: string) => {
    const c = collections.get(id);
    if (!c) throw new Bad(404, 'not_found', 'Unknown collection');
    return c;
  };
  // The Library as other mock route files read it (Library Brain, routes-brain.ts): finished results, tags, collections.
  mockLibrary.rows = () => [...recs.values()].filter((r) => r.incognito === null && stateOf(r) === 'succeeded').sort((a, b) => b.created - a.created).map((r) => ({ id: r.id, kind: r.kind, name: r.name, prompt: String(r.params['prompt'] ?? ''), heard: String(r.params['input'] ?? r.params['lyrics'] ?? ''), favorite: r.favorite, created: r.created, tags: tags.get(r.id) ?? [], view: () => libView(r) as unknown as Record<string, unknown> & { id: string; kind: string } }));
  mockLibrary.addTag = (id, tag) => void tags.set(id, [...new Set([...(tags.get(id) ?? []), tag])].sort());
  mockLibrary.collectionNames = () => [...collections.values()].map((c) => c.name);
  mockLibrary.createCollection = (name, ids) => {
    const c = { id: `col_${rng.int(10_000_000, 99_999_999)}mock`, name, color: 'violet', icon: 'sparkles', created_at: now(), updated_at: now(), items: new Map<string, number>(ids.filter((id) => recs.has(id)).map((id) => [id, now()])) };
    collections.set(c.id, c);
    return { ...collectionView(c), added: [...c.items.keys()] };
  };

  on('POST', '/v1/jobs/bulk-delete', ({ body }, scope) => {
    const out = { deleted: [] as string[], not_found: [] as string[], busy: [] as string[], failed: [] as { id: string; message: string }[], freed_bytes: 0 };
    for (const id of bulkIds(body)) {
      const rec = reach(scope, id);
      if (!rec) { out.not_found.push(id); continue; }
      if (active(rec) && body['cancel_active'] === true) rec.cancelledAt = now();
      if (active(rec)) { out.busy.push(id); continue; }
      out.freed_bytes += bytesOf(rec);
      recs.delete(id);
      tags.delete(id);
      out.deleted.push(id);
    }
    return json(out);
  });
  on('POST', '/v1/jobs/bulk-update', ({ body }, scope) => {
    const updated: Rec[] = [];
    const notFound: string[] = [];
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && t.trim().length > 0 && t.length <= 40).map((t) => t.trim()) : []);
    for (const id of bulkIds(body)) {
      const rec = reach(scope, id);
      if (!rec) { notFound.push(id); continue; }
      if (typeof body['favorite'] === 'boolean') rec.favorite = body['favorite'];
      const now = new Set(tags.get(id) ?? []);
      for (const t of list(body['add_tags'])) now.add(t);
      for (const t of list(body['remove_tags'])) for (const x of now) if (x.toLowerCase() === t.toLowerCase()) now.delete(x);
      tags.set(id, [...now].sort());
      updated.push(rec);
    }
    return json({ updated: updated.map((r) => r.id), not_found: notFound, jobs: updated.map(libView) });
  });
  // An empty zip (just the end record): the mock has no real files to pack.
  on('POST', '/v1/jobs/bulk-download', ({ body }) => {
    bulkIds(body);
    const end = new Uint8Array(22);
    end.set([0x50, 0x4b, 0x05, 0x06]);
    return binary(end, 'application/zip', { 'Content-Disposition': 'attachment; filename="moonpie-mock-results.zip"' });
  });

  on('GET', '/v1/library', ({ query }, scope) => {
    const kindParam = query.get('kind');
    const kinds = kindParam ? (kindParam.split(',').filter((k) => (KINDS as string[]).includes(k)) as JobKind[]) : KINDS;
    const state = query.get('state');
    const favorites = query.get('favorites') === '1';
    const tag = query.get('tag');
    const col = query.get('collection');
    const after = Number(query.get('after') ?? '');
    const before = Number(query.get('before') ?? '');
    const q = (query.get('q') ?? '').trim().toLowerCase();
    const inCol = col ? collection(col).items : null;
    let rows = listed(scope, new URLSearchParams(), kinds).filter((r) => {
      const s = stateOf(r);
      if (state === 'succeeded' && s !== 'succeeded') return false;
      if (state === 'failed' && s !== 'failed' && s !== 'cancelled') return false;
      if (state === 'active' && !active(r)) return false;
      if (favorites && !r.favorite) return false;
      if (tag && !(tags.get(r.id) ?? []).some((t) => t.toLowerCase() === tag.toLowerCase())) return false;
      if (inCol && !inCol.has(r.id)) return false;
      if (query.get('after') && r.created < after) return false;
      if (query.get('before') && r.created >= before) return false;
      if (q && !`${r.name ?? ''} ${String(r.params['prompt'] ?? r.params['input'] ?? '')} ${(tags.get(r.id) ?? []).join(' ')}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const sort = query.get('sort') ?? 'newest';
    if (sort === 'oldest') rows = rows.reverse();
    else if (sort === 'name') rows = [...rows].sort((a, b) => label(a).localeCompare(label(b)));
    else if (sort === 'size') rows = [...rows].sort((a, b) => bytesOf(b) - bytesOf(a));
    return json({ total: rows.length, jobs: page(rows, query).map(libView), ...ownerInfo(query, scope) });
  });
  on('GET', '/v1/library/summary', ({ query }, scope) => {
    const rows = listed(scope, new URLSearchParams(), KINDS);
    const kinds: Record<string, number> = {};
    for (const r of rows) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
    const counts = new Map<string, number>();
    for (const r of rows) for (const t of tags.get(r.id) ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
    return json({
      total: rows.length,
      kinds,
      favorites: rows.filter((r) => r.favorite).length,
      failed: rows.filter((r) => ['failed', 'cancelled'].includes(stateOf(r))).length,
      bytes: rows.reduce((s, r) => s + bytesOf(r), 0),
      tags: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag, count]) => ({ tag, count })),
      collections: collections.size,
      ...ownerInfo(query, scope),
    });
  });
  on('GET', '/v1/collections', () => json({ collections: [...collections.values()].sort((a, b) => a.name.localeCompare(b.name)).map(collectionView) }));
  on('POST', '/v1/collections', ({ body }, scope) => {
    const name = textField(body['name'], 'name', 1, 60);
    if ([...collections.values()].some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new Bad(409, 'conflict', 'You already have a collection with that name');
    const id = `col_${rng.int(10_000_000, 99_999_999)}mock`;
    const c = { id, name, color: typeof body['color'] === 'string' ? body['color'] : 'violet', icon: typeof body['icon'] === 'string' ? body['icon'] : 'folder', created_at: now(), updated_at: now(), items: new Map<string, number>() };
    collections.set(id, c);
    const added: string[] = [];
    if (Array.isArray(body['ids'])) for (const jobId of bulkIds(body)) if (reach(scope, jobId)) { c.items.set(jobId, now()); added.push(jobId); }
    return json({ ...collectionView(c), added }, 201);
  });
  on('PATCH', '/v1/collections/:id', ({ params, body }) => {
    const c = collection(params['id'] ?? '');
    if (typeof body['name'] === 'string') c.name = textField(body['name'], 'name', 1, 60);
    if (typeof body['color'] === 'string') c.color = body['color'];
    if (typeof body['icon'] === 'string') c.icon = body['icon'];
    c.updated_at = now();
    return json(collectionView(c));
  });
  on('DELETE', '/v1/collections/:id', ({ params }) => {
    const c = collection(params['id'] ?? '');
    collections.delete(c.id);
    return json({ id: c.id, object: 'collection', deleted: true });
  });
  on('POST', '/v1/collections/:id/items', ({ params, body }, scope) => {
    const c = collection(params['id'] ?? '');
    const added: string[] = [];
    const notFound: string[] = [];
    for (const id of bulkIds(body)) {
      if (reach(scope, id)) { c.items.set(id, now()); added.push(id); } else notFound.push(id);
    }
    return json({ id: c.id, added, not_found: notFound });
  });
  on('POST', '/v1/collections/:id/items/remove', ({ params, body }) => {
    const c = collection(params['id'] ?? '');
    let removed = 0;
    for (const id of bulkIds(body)) if (c.items.delete(id)) removed += 1;
    return json({ id: c.id, removed });
  });

  const svg = (body: string): Response => text(body, 'image/svg+xml');
  const wav = (rec: Rec): Response => binary(wavOf(rec).bytes, 'audio/wav');
  const glb = (rec: Rec): Response => binary(glbOf(rec).bytes, 'model/gltf-binary');
  const primary = (rec: Rec): Response => {
    switch (rec.kind) {
      case 'image':
      case 'cutout': return svg(art(rec));
      case '3d': return binary(glbOf(rec).bytes, 'application/x-npz');
      case 'sound':
      case 'voice': return wav(rec);
      default: return svg(animatedSvg(label(rec), rec.seed, rec.width, rec.height, rec.seconds));
    }
  };
  on('GET', '/v1/jobs/:id/result', (ctx, scope) => primary(finished(find(ctx, scope))));
  on('GET', '/v1/jobs/:id/files/*name', (ctx, scope) => {
    const rec = finished(find(ctx, scope));
    if (!filesOf(rec).some((f) => f.name === ctx.params['name'])) throw new Bad(404, 'not_found', 'this job has no such output');
    return primary(rec);
  });

  // ---- images ---------------------------------------------------------------------------------------------

  const image = (ctx: Ctx, scope: Scope): Rec => find(ctx, scope, ['image', 'cutout'], 'Unknown image id');
  on('GET', '/v1/images', ({ query }, scope) => {
    const favorites = ['1', 'true', 'yes', 'on'].includes((query.get('favorites') ?? '').toLowerCase());
    const metaKind = query.get('kind');
    const rows = listed(scope, query, ['image', 'cutout']).filter((r) => (!favorites || r.favorite) && (!metaKind || r.metaKind === metaKind));
    const out: ImageLibrary = { total: rows.length, images: page(rows, query).map(view) };
    return json(out);
  });
  on('PATCH', '/v1/images/:id', (ctx, scope) => patchJob(ctx, scope, ['image', 'cutout']));
  // A 3D model from a library image (the server removes the background itself). Not on a `studio:images` mount
  // without the 3d scope; the mock's full listener has every scope.
  on('POST', '/v1/images/:id/to-3d', (ctx, scope) => {
    const source = finished(image(ctx, scope));
    if (scope.studio) throw new Bad(403, 'scope_denied', 'this API key does not have the 3d scope, which making a 3D model needs');
    const cut = ctx.body['remove_background'] !== false && source.kind !== 'cutout' ? make({ kind: 'cutout', params: { ...source.params }, name: source.name, parent_id: source.id, seed: source.seed, width: source.width, height: source.height, instant: true }) : null;
    if (cut) cut.loadAt = cut.runAt = cut.endAt = cut.created;
    const seed = intField(ctx.body['seed'], 'seed', 42, 0, 2 ** 62);
    const job = make({ kind: '3d', params: { engine: 'trellis2', seed, mode: 'stochastic', params: {}, gaussian: false, resolution: typeof ctx.body['resolution'] === 'string' ? ctx.body['resolution'] : '1536_cascade', smooth_shading: false, inputs: 1 }, name: nameField(ctx.body['name']) ?? source.name, seed });
    return json({ job_id: job.id, cutout_id: cut?.id ?? null, studio_url: null }, 202);
  });
  // Crop -> rotate -> flip -> resize into a new library image (CPU, answered when done), as the image worker does.
  on('POST', '/v1/images/:id/derive', (ctx, scope) => {
    const source = finished(image(ctx, scope));
    const b = ctx.body;
    const rotate = b['rotate'] ?? 0;
    if (typeof rotate !== 'number' || rotate % 90 !== 0) throw unprocessable('rotate must be a multiple of 90');
    const name = b['name'];
    if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 80)) throw unprocessable('name must be a string of at most 80 characters');
    const side = (key: 'width' | 'height'): number | null => {
      const v = b[key];
      if (v === undefined || v === null) return null;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 16 || v > 8192) throw unprocessable(`${key} must be a whole number from 16 to 8192`);
      return v;
    };
    const width = side('width');
    const height = side('height');
    const crop = b['crop'];
    let w = source.width;
    let h = source.height;
    if (crop !== undefined && crop !== null) {
      if (!Array.isArray(crop) || crop.length !== 4 || crop.some((v) => typeof v !== 'number' || !Number.isInteger(v))) throw unprocessable('crop must be four whole numbers: x, y, width, height');
      const [x, y, cw, ch] = crop as number[] as [number, number, number, number];
      if (cw < 8 || ch < 8 || x < 0 || y < 0 || x + cw > source.width || y + ch > source.height) throw unprocessable('Crop box is outside the image');
      w = cw;
      h = ch;
    }
    if (((rotate % 360) + 360) % 180 === 90) [w, h] = [h, w];
    if (width !== null || height !== null) {
      const nw = width ?? Math.round((w * (height as number)) / h);
      const nh = height ?? Math.round((h * (width as number)) / w);
      w = nw;
      h = nh;
    }
    const own = typeof name === 'string' && name ? name : source.name ? `${source.name} (edited)`.slice(0, 80) : null;
    const rec = make({ kind: 'image', op: 'derive', params: { ...source.params, width: w, height: h }, name: own, parent_id: source.id, seed: source.seed, width: w, height: h, metaKind: 'edit-tool', instant: true });
    rec.loadAt = rec.runAt = rec.endAt = rec.created;
    return json(view(rec), 201);
  });
  // Photorealistic ASCII art into a new library image (CPU, answered when done). The mock keeps the source's picture.
  on('POST', '/v1/images/:id/ascii', (ctx, scope) => {
    const source = finished(image(ctx, scope));
    const b = ctx.body;
    const columns = b['columns'] ?? ASCII_COLUMNS.default;
    if (typeof columns !== 'number' || !Number.isInteger(columns) || columns < ASCII_COLUMNS.min || columns > ASCII_COLUMNS.max) throw unprocessable(`columns must be a whole number from ${ASCII_COLUMNS.min} to ${ASCII_COLUMNS.max}`);
    const palette = b['palette'] ?? 'cyan';
    if (typeof palette !== 'string' || !(ASCII_PALETTES as readonly string[]).includes(palette)) throw unprocessable(`palette must be one of ${ASCII_PALETTES.join(', ')}`);
    const name = b['name'];
    if (name !== undefined && name !== null && (typeof name !== 'string' || name.length > 80)) throw unprocessable('name must be a string of at most 80 characters');
    const size = asciiSize(source.width ?? 1024, source.height ?? 1024, columns);
    const own = typeof name === 'string' && name ? name : source.name ? `${source.name} (ASCII)`.slice(0, 80) : null;
    const rec = make({ kind: 'image', op: 'ascii', params: { ...source.params, columns, palette, source_id: source.id, width: size?.width, height: size?.height }, name: own, parent_id: source.id, seed: source.seed, width: size?.width, height: size?.height, metaKind: 'ascii', instant: true });
    rec.loadAt = rec.runAt = rec.endAt = rec.created;
    return json(view(rec), 201);
  });
  on('DELETE', '/v1/images/:id', (ctx, scope) => {
    const id = ctx.params['id'] ?? '';
    const rec = recs.get(id);
    if (!rec || !kindsOf(scope).includes(rec.kind) || (rec.kind !== 'image' && rec.kind !== 'cutout')) return json({ deleted: id, already_deleted: true });
    if (active(rec)) throw new Bad(409, 'conflict', 'Wait for the image to finish before deleting it');
    recs.delete(id);
    return json({ deleted: id, already_deleted: false });
  });
  on('GET', '/v1/images/:id/thumb', (ctx, scope) => {
    const rec = finished(image(ctx, scope));
    return svg(art(rec, 512, Math.round((512 * rec.height) / rec.width)));
  });
  on('GET', '/v1/images/:id/file', (ctx, scope) => {
    const rec = finished(image(ctx, scope));
    const format = (ctx.query.get('format') ?? 'png').toLowerCase();
    if (!['png', 'jpg', 'webp'].includes(format)) throw unprocessable('format must be png, jpg or webp');
    return svg(art(rec));
  });

  // ---- 3D -------------------------------------------------------------------------------------------------

  const mesh = (ctx: Ctx, scope: Scope): Rec => {
    const rec = find(ctx, scope, ['3d']);
    if (stateOf(rec) !== 'succeeded') throw new Bad(409, 'conflict', 'This job has no mesh yet');
    return rec;
  };
  on('GET', '/v1/engines', () => {
    const queued = [...recs.values()].filter((r) => r.kind === '3d' && stateOf(r) === 'queued').length;
    const out: EngineList = {
      engines: Object.entries(ENGINES_3D).map(([id, spec]) => ({ id, name: spec.name, features: { ...spec.features }, resolutions: [...spec.resolutions], default_resolution: spec.default_resolution, presets: { ...spec.presets }, params: PARAMS_3D, available: true, queued, reason: null, eligible_gpus: [1, 2, 3, 0] })),
      formats: ['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz'],
    };
    return json(out);
  });
  // The real server makes the GLB on demand (a derived export job): the first request takes a moment.
  on('GET', '/v1/jobs/:id/glb', async (ctx, scope) => {
    const rec = mesh(ctx, scope);
    if (!glbCache.has(rec.id) && !flags.empty) await new Promise((resolve) => setTimeout(resolve, 900));
    return glb(rec);
  });
  on('GET', '/v1/jobs/:id/geometry', (ctx, scope) => binary(glbOf(mesh(ctx, scope)).bytes, 'application/x-npz'));

  // The 3D workbench (preview, export, parts): the same answers as the real server, with the stand-in GLB as every file.
  const baked = new Set<string>();
  const exportsMade = new Map<string, { rec: Rec; format: string; at: number; ext: string }>();
  const parts3d = new Map<string, { id: number; name: string; share: number; min: number[]; max: number[]; color: string }[]>();
  const EXPORT_EXT: Record<string, string> = { glb: 'glb', gltf: 'zip', obj: 'obj', fbx: 'fbx', blend: 'blend', usdz: 'usdz', stl: 'stl', ply: 'ply', npz: 'npz' };
  const callerOptions = (body: Record<string, unknown>): Record<string, unknown> => {
    if (body['texture'] !== undefined && !['vertex', 'baked', 'pbr'].includes(String(body['texture']))) throw unprocessable('texture must be vertex, baked or pbr');
    if (body['texture_size'] !== undefined && ![512, 1024, 2048, 4096].includes(Number(body['texture_size']))) throw unprocessable('texture_size must be 512, 1024, 2048 or 4096');
    if (body['target_faces'] !== undefined && body['target_faces'] !== null) intField(body['target_faces'], 'target_faces', 0, 100, 5_000_000);
    numField(body['remove_debris'], 'remove_debris', 0, 0, 0.5);
    numField(body['height'], 'height', 0, 0, 100_000);
    if (body['pivot'] !== undefined && !['keep', 'center', 'bottom'].includes(String(body['pivot']))) throw unprocessable('pivot must be keep, center or bottom');
    if (body['up_axis'] !== undefined && !['Y', 'Z'].includes(String(body['up_axis']))) throw unprocessable('up_axis must be Y or Z');
    return body;
  };
  on('POST', '/v1/jobs/:id/preview', (ctx, scope) => {
    const rec = mesh(ctx, scope);
    const body = callerOptions(ctx.body);
    const g = glbOf(rec);
    if (body['texture'] === 'pbr') {
      const key = `${rec.id}-${String(body['target_faces'] ?? 500000)}-${String(body['texture_size'] ?? 2048)}`;
      if (!baked.has(key)) {
        baked.add(key);
        return json({ status: 'baking', elapsed_seconds: 0, message: 'GPU 1 is baking PBR textures' }, 202);
      }
    }
    const faces = typeof body['target_faces'] === 'number' ? Math.min(body['target_faces'], g.faces) : g.faces;
    const parts = parts3d.get(rec.id)?.length ?? 1;
    return binary(g.bytes, 'model/gltf-binary', {
      'X-Mesh-Faces': String(faces), 'X-Mesh-Vertices': String(Math.round((g.vertices * faces) / Math.max(1, g.faces))), 'X-Mesh-Parts': String(parts), 'X-Mesh-Source-Faces': String(g.faces),
      'Access-Control-Expose-Headers': 'X-Mesh-Faces, X-Mesh-Vertices, X-Mesh-Parts, X-Mesh-Source-Faces',
    });
  });
  const exportView = (id: string): Record<string, unknown> => {
    const made = exportsMade.get(id);
    if (!made) throw new Bad(404, 'not_found', 'Unknown export');
    const ready = now() - made.at >= 3;
    return {
      id, job_id: made.rec.id, format: made.format, status: ready ? 'succeeded' : 'running', message: ready ? 'Export ready to download' : 'Preparing export',
      status_url: `/v1/exports/${id}`, download_url: ready ? `/v1/exports/${id}/download` : null, created_at: made.at, updated_at: ready ? made.at + 3 : now(),
    };
  };
  on('POST', '/v1/jobs/:id/export/:fmt', (ctx, scope) => {
    const rec = mesh(ctx, scope);
    const format = ctx.params['fmt'] ?? '';
    if (format === 'gaussian') throw new Bad(404, 'not_found', 'This job was generated without a Gaussian splat');
    if (!EXPORT_EXT[format]) throw unprocessable('Unknown export format');
    const body = callerOptions(ctx.body);
    const stem = (ctx.query.get('filename') ?? '').replace(/[^A-Za-z0-9 _.-]+/g, '_').slice(0, 80) || `trellis-${rec.id.slice(4, 12)}`;
    // A PBR export (or one with parts edited) runs in the background, as on the real server.
    if (body['texture'] === 'pbr' || format === 'fbx' || format === 'blend') {
      const id = `a3d_${rng.int(0, 2 ** 31 - 1).toString(16).padStart(8, '0')}${rec.id.slice(-12)}`;
      exportsMade.set(id, { rec, format, at: now(), ext: EXPORT_EXT[format] });
      return json({ ...exportView(id), status: 'queued', message: 'Export queued' }, 202, { Location: `/v1/exports/${id}`, 'Retry-After': '2' });
    }
    return binary(glbOf(rec).bytes, format === 'glb' ? 'model/gltf-binary' : 'application/octet-stream', { 'Content-Disposition': `attachment; filename="${stem}.${EXPORT_EXT[format]}"` });
  });
  on('GET', '/v1/exports/:id', (ctx) => json(exportView(ctx.params['id'] ?? '')));
  on('GET', '/v1/exports/:id/download', (ctx) => {
    const view = exportView(ctx.params['id'] ?? '');
    if (view['status'] !== 'succeeded') throw new Bad(409, 'conflict', 'Export is not ready for download');
    return binary(glbOf((exportsMade.get(ctx.params['id'] ?? '') as { rec: Rec }).rec).bytes, 'application/octet-stream');
  });
  on('POST', '/v1/jobs/:id/segment', (ctx, scope) => {
    const rec = mesh(ctx, scope);
    const method = ctx.body['method'] ?? 'vehicle';
    if (!['vehicle', 'cluster', 'components'].includes(String(method))) throw unprocessable('method must be vehicle, cluster or components');
    const count = method === 'vehicle' ? 6 : intField(ctx.body['count'], 'count', 8, 2, 40);
    const names = method === 'vehicle' ? ['Body', 'Glass', 'Wheels', 'Lights', 'Trim', 'Interior'] : Array.from({ length: count }, (_, i) => `Part ${i + 1}`);
    const palette = ['#e4572e', '#29335c', '#f3a712', '#a8c686', '#669bbc', '#9d4edd', '#ff70a6', '#2ec4b6'];
    const parts = names.map((name, i) => ({ id: i, name, share: Math.round((1 / names.length) * 1000) / 1000, min: [-0.5, -0.5 + i / names.length, -0.5], max: [0.5, -0.5 + (i + 1) / names.length, 0.5], color: palette[i % palette.length] as string }));
    parts3d.set(rec.id, parts);
    return json({ parts });
  });
  on('GET', '/v1/jobs/:id/parts', (ctx, scope) => json({ parts: parts3d.get(mesh(ctx, scope).id) ?? null }));
  on('DELETE', '/v1/jobs/:id/parts', (ctx, scope) => {
    parts3d.delete(mesh(ctx, scope).id);
    return json({ cleared: true });
  });
  // One thumbnail address for every kind that has one (`has_thumb`): an image, a 3D render, a video poster, a waveform.
  on('GET', '/v1/jobs/:id/thumb', (ctx, scope) => {
    const rec = find(ctx, scope);
    if (!hasThumb(rec, stateOf(rec) === 'succeeded')) throw new Bad(404, 'not_found', 'No thumbnail yet');
    if (rec.kind === 'video') return svg(svgArt(label(rec), rec.seed, rec.width, rec.height));
    if (rec.kind === 'sound' || rec.kind === 'music') {
      const peaks = wavOf(rec).peaks;
      const bars = Array.from({ length: 60 }, (_, i) => Math.abs(Number(peaks[Math.floor((i * peaks.length) / 60)] ?? 0)));
      const top = Math.max(0.001, ...bars);
      return svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 64" fill="currentColor">${bars.map((v, i) => { const h = Math.max(2, (v / top) * 56); return `<rect x="${i * 4}" y="${(32 - h / 2).toFixed(1)}" width="2.6" height="${h.toFixed(1)}" rx="1.3"/>`; }).join('')}</svg>`);
    }
    if (rec.kind === 'image' || rec.kind === 'cutout') return svg(art(rec, 512, Math.round((512 * rec.height) / rec.width)));
    return svg(art(rec, 512, 512));
  });
  on('PUT', '/v1/jobs/:id/thumb', (ctx, scope) => {
    find(ctx, scope, ['3d']).thumb = true;
    return json({ saved: true });
  });

  // ---- sound ----------------------------------------------------------------------------------------------

  const sound = (ctx: Ctx, scope: Scope): Rec => {
    const rec = find(ctx, scope, ['sound', 'music']);
    if (stateOf(rec) !== 'succeeded') throw new Bad(409, 'conflict', 'This sound is not ready yet');
    return rec;
  };
  on('GET', '/v1/jobs/:id/audio', (ctx, scope) => {
    const rec = sound(ctx, scope);
    const format = (ctx.query.get('format') ?? 'wav').toLowerCase();
    if (!['wav', 'flac', 'mp3', 'ogg'].includes(format)) throw unprocessable('format must be wav, flac, mp3 or ogg');
    return wav(rec);
  });
  on('GET', '/v1/jobs/:id/peaks', (ctx, scope) => {
    const rec = sound(ctx, scope);
    const w = wavOf(rec);
    const out: SoundPeaks = { duration: w.duration_s, peaks: w.peaks };
    return json(out);
  });
  // A cut of a finished sound (the trim and fade editor): a new library item, made at once. The stand-in audio is a
  // fresh tone of the new length; a real server cuts the master and applies the fades and gain.
  on('POST', '/v1/jobs/:id/clip', (ctx, scope) => {
    const rec = sound(ctx, scope);
    const b = ctx.body;
    const mode = b['mode'] === undefined || b['mode'] === null ? 'keep' : String(b['mode']);
    if (mode !== 'keep' && mode !== 'remove') throw unprocessable('mode must be keep or remove');
    const start = b['start'];
    const end = b['end'];
    if (typeof start !== 'number' || start < 0 || typeof end !== 'number' || end <= 0) throw unprocessable('start and end must be seconds (start >= 0, end > 0)');
    for (const fade of ['fade_in', 'fade_out']) {
      const v = b[fade];
      if (v !== undefined && v !== null && (typeof v !== 'number' || v < 0 || v > 10)) throw unprocessable(`${fade} must be a number from 0 to 10`);
    }
    const gain = b['gain_db'];
    if (gain !== undefined && gain !== null && (typeof gain !== 'number' || gain < -30 || gain > 30)) throw unprocessable('gain_db must be a number from -30 to 30');
    const total = wavOf(rec).duration_s;
    const picked = Math.abs(Math.min(end, total) - Math.min(start, total));
    const seconds = Math.round((mode === 'keep' ? picked : total - picked) * 100) / 100;
    if (seconds < 0.02) throw unprocessable(mode === 'keep' ? 'The selection is too short' : 'Nothing would be left');
    const base = (rec.name || String(rec.params['prompt'] ?? '')).slice(0, 60);
    const name = typeof b['name'] === 'string' && b['name'] ? b['name'].slice(0, 80) : `${base} (${mode === 'keep' ? 'cut' : 'chopped'})`;
    const clip = make({ kind: 'sound', model: rec.model, op: 'clip', params: { ...rec.params, seconds }, name, parent_id: rec.id, seed: rec.seed, seconds, instant: true });
    clip.loadAt = clip.runAt = clip.endAt = clip.created;
    return json(view(clip), 201);
  });

  // ---- video ----------------------------------------------------------------------------------------------

  const video = (ctx: Ctx, scope: Scope, message: string): Rec => finished(find(ctx, scope, ['video']), message);
  on('GET', '/v1/jobs/:id/video', (ctx, scope) => {
    const rec = video(ctx, scope, 'This video is not ready yet');
    return svg(animatedSvg(label(rec), rec.seed, rec.width, rec.height, rec.seconds));
  });
  on('GET', '/v1/jobs/:id/poster', (ctx, scope) => {
    const rec = video(ctx, scope, 'No poster frame');
    return svg(svgArt(label(rec), rec.seed, rec.width, rec.height));
  });
  on('GET', '/v1/jobs/:id/last-frame', (ctx, scope) => {
    const rec = video(ctx, scope, 'No final frame');
    return svg(svgArt(label(rec), rec.seed + 1, rec.width, rec.height));
  });

  jobsMock = { recs, make, view, created, find, finished, on, now, incognito: () => requestIncognito !== null };
}
