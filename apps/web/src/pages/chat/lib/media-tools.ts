/**
 * Media tools for plain chat, run from the browser (the chat's counterpart of the harness media tools).
 *
 * `GET /v1/capabilities` says which generators the server has installed and which this credential may use; only
 * those become tools, with enums and ranges from their `limits` / `defaults` / `presets` / `voices`. A call creates a
 * job on the generator routes (`/v1/images/generations`, `/v1/images/cutout`, `/v1/images/{id}/to-3d`,
 * `/v1/sounds`, `/v1/music`, `/v1/audio/speech`, `/v1/videos`), follows it on `/v1/jobs/{id}/events` (polling `/v1/jobs/{id}`
 * when the stream fails), and answers the model with job ids. Chat has no workspace: results are referenced by job
 * id, and the transcript shows them with `MediaResultCard`, loading the files from the job's result routes.
 *
 * Descriptions are kept short: a small local model reads them on every request.
 */
import { MUSIC_DELIVERIES, MUSIC_HARMONIES, MUSIC_VOICE_RANGES, MUSIC_VOICE_TONES } from '@moonpie/shared';
import { isLocalMedia, keepLocalMedia, readLocalMedia } from './local-media';
import { canSing, engineProblem, requireSinger, resolveChatVoice, singOptions, singProps, SPEECH_ENGINE_IDS, swapLicense, voicesAnswer, type ChatVoice } from './voice-tools';
import type {
  CapabilitiesResponse, CapabilityEngine, CapabilityEntry, CapabilityKind, JobCreated, JobView, MediaFile, MediaLicense, MediaProgressData, MediaResultKind, MediaResultMeta, MediaToolName, VoiceList,
} from '@moonpie/shared';
import { ApiError, api, incognitoProblem, isAbortError, request, type ChatTool } from '../../../api';
import { foleyApi } from '../../../api/endpoints/workflows-media';
import type { FoleyCueRequest } from '@moonpie/shared';

export const CAPABILITIES_PATH = '/v1/capabilities';

export function fetchCapabilities(signal?: AbortSignal): Promise<CapabilitiesResponse> {
  return request<CapabilitiesResponse>('GET', CAPABILITIES_PATH, signal ? { signal } : {});
}

/** Generators this credential may use now (installed, allowed, not failed). */
export function usableGenerators(caps: CapabilitiesResponse | null | undefined): CapabilityEntry[] {
  return (caps?.generators ?? []).filter((g) => g.allowed && g.state !== 'failed');
}

/** The kind each tool needs. */
export const MEDIA_TOOL_KIND: Record<Exclude<MediaToolName, 'list_media_capabilities'>, CapabilityKind> = {
  generate_image: 'image',
  edit_image: 'image',
  remove_background: 'cutout',
  upscale_image: 'upscale',
  image_to_3d: '3d',
  generate_sound: 'sound',
  generate_music: 'music',
  generate_speech: 'voice',
  generate_video: 'video',
  list_voices: 'voice',
  voice_swap: 'music',
  // Foley needs the sound engines (and a finished video of the user's).
  add_sound_to_video: 'sound',
  render_scene: 'render',
};

export const isMediaTool = (name: string): boolean => name === 'list_media_capabilities' || name in MEDIA_TOOL_KIND;

// ---------------------------------------------------------------- schemas from the capabilities

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const numOf = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** `[min, max]` from a limit written as `[a, b]`, `{min, max}` or a plain maximum. */
export function rangeOf(limits: Dict, ...keys: string[]): [number | undefined, number | undefined] | null {
  for (const key of keys) {
    const v = limits[key];
    if (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number')) return [v[0] as number, v[1] as number];
    if (isDict(v) && (numOf(v['min']) !== undefined || numOf(v['max']) !== undefined)) return [numOf(v['min']), numOf(v['max'])];
    if (numOf(v) !== undefined) return [undefined, numOf(v)];
  }
  return null;
}

function numberProp(type: 'number' | 'integer', description: string, entry: CapabilityEntry, keys: string[], defKey?: string, fallback?: [number, number]): Dict {
  const r = rangeOf(entry.limits ?? {}, ...keys) ?? fallback ?? null;
  const prop: Dict = { type, description };
  if (r?.[0] !== undefined) prop['minimum'] = r[0];
  if (r?.[1] !== undefined) prop['maximum'] = r[1];
  const def = defKey ? entry.defaults?.[defKey] : undefined;
  if (numOf(def) !== undefined) prop['default'] = def;
  return prop;
}

function enumProp(description: string, values: readonly string[] | undefined, def?: unknown): Dict | null {
  if (!values || values.length === 0) return null;
  return { type: 'string', enum: [...values], description, ...(typeof def === 'string' && values.includes(def) ? { default: def } : {}) };
}

/** A string list from `limits[key]` (e.g. `aspects`, `resolutions`). */
function listOf(limits: Dict | undefined, ...keys: string[]): string[] | undefined {
  for (const key of keys) {
    const v = limits?.[key];
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) return v as string[];
  }
  return undefined;
}

const fn = (name: MediaToolName, description: string, properties: Dict, required: string[]): ChatTool => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== null)), required } },
});

const variations = (e: CapabilityEntry): Dict => numberProp('integer', 'How many to make.', e, ['variations', 'max_variations'], 'variations', [1, 4]);
const JOB = { type: 'string', description: 'job_id of an earlier image result.' };

/** The tools for the generators of `caps` this credential may use. Empty when there are none. */
export function buildMediaTools(caps: CapabilitiesResponse | null | undefined): ChatTool[] {
  const usable = usableGenerators(caps);
  const get = (kind: CapabilityKind): CapabilityEntry | undefined => usable.find((g) => g.kind === kind);
  const out: ChatTool[] = [];
  const image = get('image');
  if (image) {
    const maxRefs = rangeOf(image.limits ?? {}, 'max_references', 'references')?.[1] ?? 4;
    out.push(fn('generate_image', 'Make a picture from a text prompt. The user sees it; you get its job_id.', {
      prompt: { type: 'string', description: 'What to draw, in detail.' },
      width: numberProp('integer', 'Pixels, multiple of 16.', image, ['width', 'size'], 'width', [256, 1536]),
      height: numberProp('integer', 'Pixels, multiple of 16.', image, ['height', 'size'], 'height', [256, 1536]),
      variations: variations(image),
      seed: { type: 'integer', description: 'Same seed, same picture.' },
      reference_job_ids: { type: 'array', items: { type: 'string' }, maxItems: maxRefs, description: 'job_ids of images to follow (style, subject).' },
    }, ['prompt']));
    out.push(fn('edit_image', 'Change an earlier image as the prompt says.', {
      image_job_id: JOB,
      prompt: { type: 'string', description: 'The picture you want, described in full.' },
      variations: variations(image),
    }, ['image_job_id', 'prompt']));
  }
  if (get('cutout')) out.push(fn('remove_background', 'Cut out the subject of an earlier image (transparent background).', { image_job_id: JOB }, ['image_job_id']));
  if (get('upscale')) out.push(fn('upscale_image', 'Make an earlier image 2x, 4x or 8x bigger (Real-ESRGAN; long side up to 8192 px).', {
    image_job_id: JOB,
    scale: { type: 'integer', enum: [2, 4, 8], description: '2, 4 (default) or 8. 1024 px becomes 2048 / 4096 / 8192.' },
  }, ['image_job_id']));
  const model3d = get('3d');
  if (model3d) {
    out.push(fn('image_to_3d', 'Turn an earlier image into a 3D model (GLB). Best with one object on a plain background.', {
      image_job_id: JOB,
      preset: enumProp('Quality; higher is slower.', Object.keys(model3d.presets ?? {}), model3d.defaults?.['preset']),
      engine: (model3d.engines?.length ?? 0) > 1
        ? enumProp(`3D engine: ${model3d.engines?.map((e) => `${e.id} (${e.label})`).join(', ')}. Omit for the default.`, model3d.engines?.filter((e) => e.state !== 'failed').map((e) => e.id), model3d.defaults?.['engine'])
        : null,
      seed: { type: 'integer' },
    }, ['image_job_id']));
  }
  const sound = get('sound');
  if (sound) {
    out.push(fn('generate_sound', 'Make a sound effect or ambience from a description (not speech, not music with words).', {
      prompt: { type: 'string', description: 'What it sounds like.' },
      seconds: numberProp('number', 'Length.', sound, ['seconds', 'max_seconds'], 'seconds', [0.5, 30]),
      engine: enumProp(`Sound engine${sound.engines?.length ? `: ${sound.engines.map((e) => `${e.id} (${e.label}${numOf(e.limits?.['max_seconds']) ? `, up to ${numOf(e.limits?.['max_seconds'])} s` : ''})`).join(', ')}` : ''}.`, sound.engines?.filter((e) => e.state !== 'failed').map((e) => e.id), sound.defaults?.['engine']),
      variations: variations(sound),
    }, ['prompt']));
  }
  const music = get('music');
  const songEngines = music?.engines?.filter((e) => e.state !== 'failed') ?? [];
  if (music && songEngines.length) {
    const engineNote = songEngines.map((e) => `${e.id} (${e.label}${e.commercial_use === false ? ', non-commercial use only' : ''})`).join(', ');
    out.push(fn('generate_music', `Make a song with vocals, or an instrumental, from a style and lyrics you write. Takes minutes. Engines: ${engineNote}.`, {
      prompt: { type: 'string', description: 'Style: genre, mood, instruments, voice.' },
      lyrics: { type: 'string', description: 'Words to sing, with [Verse] / [Chorus] tags on their own lines.' },
      instrumental: { type: 'boolean', description: 'true: no vocals.' },
      engine: enumProp('Song engine.', songEngines.map((e) => e.id), defaultMusicEngine(songEngines)),
      vocal: enumProp('Lead voice.', ['auto', 'female', 'male'], 'auto'),
      voice_range: enumProp('Singer range.', MUSIC_VOICE_RANGES, 'auto'),
      voice_tone: { type: 'array', items: { type: 'string', enum: [...MUSIC_VOICE_TONES] }, maxItems: 3, description: 'Up to 3 tone words for the singer.' },
      delivery: enumProp('How the lead sings.', MUSIC_DELIVERIES, 'auto'),
      harmony: enumProp('Backing vocals.', MUSIC_HARMONIES, 'auto'),
      seconds: numberProp('number', 'Length; omit to fit the lyrics.', music, ['seconds'], undefined, [10, 600]),
      variations: { type: 'integer', minimum: 1, maximum: 4, default: 1, description: 'How many takes.' },
      ...(canSing(music)
        ? { singer_voice: { type: 'string', description: "Sing it in a cloned voice of the user's library (id or name, see list_voices). Both versions are kept; adds minutes." }, ...singProps('voice_') }
        : {}),
    }, []));
    if (canSing(music)) {
      out.push(fn('voice_swap', "Sing a finished song again in a cloned voice of the user's voice library. Keeps the song's licence.", {
        job_id: { type: 'string', description: 'job_id of a finished song.' },
        voice: { type: 'string', description: 'A cloned voice: id (v...) or name. See list_voices.' },
        ...singProps(''),
      }, ['job_id', 'voice']));
    }
  }
  const voice = get('voice');
  if (voice) {
    const builtins = voice.voices?.length ? voice.voices.slice(0, 8).join(', ') : 'af_heart';
    out.push(fn('generate_speech', 'Read a text aloud, in a built-in voice or a voice of the user\'s library.', {
      input: { type: 'string', description: 'The words to say.' },
      voice: { type: 'string', description: `A built-in voice (${builtins}) or a library voice by id or name (see list_voices).`, ...(typeof voice.defaults?.['voice'] === 'string' ? { default: voice.defaults['voice'] } : {}) },
      speed: numberProp('number', '1 is normal.', voice, ['speed'], 'speed', [0.5, 2]),
      engine: { type: 'string', enum: [...SPEECH_ENGINE_IDS], description: 'Omit unless asked. A cloned voice uses chatterbox.' },
    }, ['input']));
    out.push(fn('list_voices', "List the voices you can speak with: the user's library (cloned voices, blends) and the built-in ones.", {
      show: { type: 'string', enum: ['all', 'library', 'builtin'], description: 'Default all.' },
      language: { type: 'string', description: 'Only built-in voices of this language.' },
    }, []));
  }
  const video = get('video');
  if (video) {
    out.push(fn('generate_video', 'Make a short video clip from a prompt, optionally starting from an earlier image.', {
      prompt: { type: 'string', description: 'What happens, the camera, the style.' },
      seconds: numberProp('number', 'Length.', video, ['seconds', 'max_seconds'], 'seconds', [1, 5]),
      aspect: enumProp('Frame shape.', listOf(video.limits, 'aspects', 'aspect') ?? ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'], video.defaults?.['aspect']),
      resolution: enumProp('Resolution.', listOf(video.limits, 'resolutions', 'resolution') ?? ['480p', '720p'], video.defaults?.['resolution']),
      image_job_id: { type: 'string', description: 'job_id of an image to use as the first frame.' },
    }, ['prompt']));
  }
  // Foley (docs/FOLEY.md): a finished clip gets sound as a new clip. Needs the sound engines and the video scope.
  if (get('sound') && (caps?.generators ?? []).some((g) => g.kind === 'video' && g.allowed)) {
    out.push(fn('add_sound_to_video', 'Give a finished silent video sound, as a new clip: cues are proposed from the clip, made and mixed in.', {
      job_id: { type: 'string', description: 'job_id of a finished video.' },
      cues: { type: 'array', maxItems: 12, description: 'Your own cue sheet instead of the proposed one.', items: { type: 'object', properties: { description: { type: 'string', description: 'The sound itself in plain words.' }, start: { type: 'number', description: 'Seconds from the start.' }, end: { type: 'number', description: 'Seconds.' }, engine: { type: 'string', enum: ['moss', 'sa3', 'ace'], description: 'moss long ambience, sa3 short sound, ace a score; default by length.' } }, required: ['description', 'start', 'end'] } },
    }, ['job_id']));
  }
  const render = get('render');
  if (render) {
    const scripts = render.limits?.['scripts'] !== false;
    const maxGpus = numOf(render.limits?.['max_gpus']) ?? numOf(render.gpus) ?? 1;
    if (scripts) {
      out.push(fn('render_scene', `Render a 3D scene with Blender and Cycles on the server's GPUs (up to ${maxGpus} at once). Write a Blender Python (bpy) script that builds the scene: objects, materials, lights and a camera (scene.camera must be set). A still is split into strips over the GPUs; an animation is split by frames. Try preview: true first for a quick look.`, {
        script: { type: 'string', description: 'Blender Python that builds the scene, starting from the default scene (delete what you do not want). Set scene.camera.' },
        mode: { type: 'string', enum: ['still', 'animation'], description: 'One picture (default) or the frames frame_start..frame_end as a video.' },
        format: { type: 'string', enum: ['png', 'jpg', 'exr', 'mp4'], description: 'still: png, jpg or exr; animation: mp4 (default), png or exr frames in a zip.' },
        frame: { type: 'integer', description: 'The frame of a still.' },
        frame_start: { type: 'integer' },
        frame_end: { type: 'integer' },
        width: { type: 'integer', minimum: 16, maximum: 8192, description: 'Default the scene\'s, else 1920.' },
        height: { type: 'integer', minimum: 16, maximum: 8192, description: 'Default the scene\'s, else 1080.' },
        samples: { type: 'integer', minimum: 1, maximum: 8192, description: 'Cycles samples; 64 to 256 is usual (denoised).' },
        fps: { type: 'integer', minimum: 1, maximum: 120 },
        gpus: { type: 'integer', minimum: 1, maximum: maxGpus, description: `GPUs to use at once (1 to ${maxGpus}).` },
        transparent: { type: 'boolean', description: 'Transparent background (png or exr).' },
        preview: { type: 'boolean', description: 'Half size at 16 samples on one GPU: a quick check of the scene.' },
        seed: { type: 'integer' },
      }, ['script']));
    }
  }
  if (out.length > 0) out.unshift(fn('list_media_capabilities', 'List the media generators you can use now and how long they take to start.', {}, []));
  return out;
}

/** Songs default to ACE-Step (commercial use allowed) when it is installed. */
function defaultMusicEngine(engines: CapabilityEngine[]): string | undefined {
  return engines.find((e) => e.id === 'ace')?.id ?? engines[0]?.id;
}

/** The licence terms of a song engine, as the server states them (unknown: treated as not cleared for commercial use). */
function licenseOf(engine: CapabilityEngine): MediaLicense {
  const commercial = engine.commercial_use === true;
  return { engine: engine.id, name: engine.licence ?? 'unknown', commercial_use: commercial, note: engine.license_note ?? (commercial ? 'Songs may be used commercially.' : 'Not cleared for commercial use.') };
}

// ---------------------------------------------------------------- running a call

export interface MediaToolOutcome {
  /** Text for the model (JSON). */
  result: string;
  error?: string;
  /** What the transcript shows. */
  media?: MediaResultMeta;
}

export interface MediaRunContext {
  caps: CapabilitiesResponse | null;
  signal: AbortSignal;
  /** The latest progress of the call (the card under the tool). */
  onProgress?: (p: MediaProgressData) => void;
  /** Poll interval when the event stream is not available (ms). */
  pollMs?: number;
  /** Incognito session of the chat (null or unset: an ordinary chat). Every request of the tool carries it. */
  incognito?: string | null;
}

const failure = (message: string): MediaToolOutcome => ({ result: JSON.stringify({ error: message }), error: message });
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);
const real = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const clamp = (v: number | undefined, lo: number, hi: number): number | undefined => (v === undefined ? undefined : Math.min(hi, Math.max(lo, v)));
const jobId = (v: unknown): string => text(v, 120);

class ToolError extends Error {}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const STAGE: Record<string, string> = { queued: 'queued', loading: 'loading', running: 'running', succeeded: 'done', failed: 'done', cancelled: 'done' };

function progressOf(tool: MediaToolName, job: Partial<JobView> & { id: string }, extra: Partial<MediaProgressData> = {}): MediaProgressData {
  const state = job.state ?? 'queued';
  const stage = STAGE[state] ?? 'running';
  const queue = job.queue_position ?? null;
  const message = job.message || job.waiting_reason || (stage === 'queued' ? (queue ? `Waiting in the queue (#${queue})` : 'Waiting in the queue') : stage === 'loading' ? 'Loading the model' : stage === 'done' ? 'Finished' : 'Generating');
  const d: MediaProgressData = { type: 'media_progress', tool, job_id: job.id, stage, message, ...extra };
  if (typeof job.progress === 'number') d.progress = job.progress;
  if (queue !== null) d.queue_position = queue;
  return d;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = (): void => { clearTimeout(t); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    signal.addEventListener('abort', stop, { once: true });
  });
}

/** Follow a job to its end: the SSE stream first, polling when it fails or ends early. */
export async function waitForJob(id: string, signal: AbortSignal, report: (job: Partial<JobView> & { id: string }) => void, pollMs = 1500, incognito: string | null = null): Promise<JobView> {
  let last: Partial<JobView> & { id: string } = { id };
  try {
    for await (const ev of api.jobs.events(id, { signal, incognito })) {
      if (ev.type === 'done') return ev.job;
      if (ev.type === 'state') last = { ...last, state: ev.state };
      else if (ev.type === 'progress') last = { ...last, progress: ev.progress, ...(ev.message ? { message: ev.message } : {}) };
      report(last);
    }
  } catch (e) {
    if (signal.aborted || isAbortError(e)) throw e;
    // No stream (an older server, a proxy that buffers): poll.
  }
  for (;;) {
    const job = await api.jobs.get(id, { signal, incognito });
    report(job);
    if (TERMINAL.has(job.state)) return job;
    await sleep(pollMs, signal);
  }
}

const KIND_OF_TOOL: Record<MediaToolName, MediaResultKind> = {
  list_media_capabilities: 'image', generate_image: 'image', edit_image: 'image', remove_background: 'cutout', upscale_image: 'image', image_to_3d: '3d', generate_sound: 'sound', generate_music: 'music', generate_speech: 'speech', generate_video: 'video',
  list_voices: 'speech', voice_swap: 'music', add_sound_to_video: 'video', render_scene: 'render',
};

const mimeOf = (job: JobView, fallback: string, pick: (mime: string) => boolean = () => true): string => job.files?.find((f) => pick(f.mime))?.mime ?? fallback;
const nameOf = (job: JobView, ext: string, pick: (mime: string) => boolean = () => true): string => job.files?.find((f) => pick(f.mime))?.name ?? `${job.kind}.${ext}`;

/**
 * The files of a finished job as the card wants them. `path` is `<job id>/<file name>` (there is no workspace) and
 * `abs_path` is the API URL of the file, which `chatMediaUrl` loads.
 */
export function filesOfJob(kind: MediaResultKind, job: JobView, posterUrl?: string): MediaFile[] {
  const md = job.metadata ?? {};
  const width = numOf(md['width']);
  const height = numOf(md['height']);
  const duration = numOf(md['duration']);
  const dims = { ...(width ? { width } : {}), ...(height ? { height } : {}) };
  const file = (role: MediaFile['role'], url: string, mime: string, name: string, extra: Partial<MediaFile> = {}): MediaFile => ({ path: `${job.id}/${name}`, abs_path: url, mime, bytes: job.files?.find((f) => f.name === name)?.bytes ?? 0, role, job_id: job.id, ...extra });
  const out: MediaFile[] = [];
  switch (kind) {
    case 'image':
    case 'cutout': {
      const isImg = (m: string): boolean => m.startsWith('image/');
      out.push(file('main', job.result_url ?? api.jobs.urls.result(job.id), mimeOf(job, 'image/png', isImg), nameOf(job, 'png', isImg), dims));
      if (job.has_thumb && job.thumb_url) out.push(file('thumb', job.thumb_url, 'image/jpeg', 'thumb.jpg'));
      break;
    }
    case '3d':
      out.push(file('glb', job.glb_url ?? api.jobs.urls.glb(job.id), 'model/gltf-binary', 'model.glb'));
      if (job.has_thumb && job.thumb_url) out.push(file('thumb', job.thumb_url, 'image/jpeg', 'thumb.jpg'));
      if (posterUrl) out.push(file('poster', posterUrl, 'image/png', 'source.png'));
      break;
    case 'sound':
    case 'music':
      out.push(file('main', job.audio_url ?? api.jobs.urls.audio(job.id), mimeOf(job, 'audio/wav', (m) => m.startsWith('audio/')), nameOf(job, 'wav', (m) => m.startsWith('audio/')), duration ? { duration } : {}));
      break;
    case 'speech':
      out.push(file('main', job.result_url ?? api.jobs.urls.result(job.id), mimeOf(job, 'audio/mpeg', (m) => m.startsWith('audio/')), nameOf(job, 'mp3', (m) => m.startsWith('audio/')), duration ? { duration } : {}));
      break;
    case 'video':
      out.push(file('main', job.video_url ?? api.jobs.urls.video(job.id), 'video/mp4', nameOf(job, 'mp4', (m) => m.startsWith('video/')), { ...dims, ...(duration ? { duration } : {}) }));
      out.push(file('poster', job.poster_url ?? api.jobs.urls.poster(job.id), 'image/jpeg', 'poster.jpg'));
      break;
    case 'render': {
      const pick = (name: string): boolean => job.files?.some((f) => f.name === name) ?? false;
      const url = (name: string): string => api.jobs.urls.file(job.id, name);
      if (pick('video.mp4')) out.push(file('main', job.video_url ?? api.jobs.urls.video(job.id), 'video/mp4', 'video.mp4', { ...dims, ...(duration ? { duration } : {}) }));
      for (const [name, mime] of [['image.png', 'image/png'], ['image.jpg', 'image/jpeg']] as const) if (pick(name)) out.push(file('main', url(name), mime, name, dims));
      if (pick('frames.zip')) out.push(file('extra', url('frames.zip'), 'application/zip', 'frames.zip'));
      if (pick('poster.jpg')) out.push(file('poster', job.poster_url ?? url('poster.jpg'), 'image/jpeg', 'poster.jpg'));
      break;
    }
  }
  return out;
}

/** Bytes of an earlier image job as a data URL (the video route takes uploads only). */
async function imageDataUrl(id: string, signal: AbortSignal, incognito: string | null): Promise<string> {
  const job = await api.jobs.get(id, { signal, incognito });
  if (job.state !== 'succeeded' || (job.kind !== 'image' && job.kind !== 'cutout')) throw new ToolError(`${id} is not a finished image.`);
  const blob = await api.jobs.blob(job.result_url ?? api.jobs.urls.result(id), { signal, incognito });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${blob.type || 'image/png'};base64,${btoa(bin)}`;
}

/** What the model reads back: short, with the ids it needs for a follow-up. */
function answer(meta: MediaResultMeta, jobs: JobView[], extra: Dict = {}): string {
  const rows = jobs.map((j) => {
    const md = j.metadata ?? {};
    const row: Dict = { job_id: j.id };
    for (const k of ['width', 'height', 'duration', 'seed', 'faces']) if (md[k] !== undefined) row[k] = md[k];
    return row;
  });
  const hint = meta.kind === 'image' || meta.kind === 'cutout' ? 'Use a job_id as image_job_id to edit, cut out, animate or make 3D.' : undefined;
  const license = meta.license ? { commercial_use: meta.license.commercial_use, note: meta.license.note, ...(meta.license.commercial_use ? {} : { tell_the_user: 'These songs are NOT for commercial use.' }) } : undefined;
  return JSON.stringify({ ok: true, kind: meta.kind, shown_to_user: true, results: rows, ...extra, ...(hint ? { hint } : {}), ...(license ? { license } : {}) });
}

/** Run one media tool call. Never throws except when aborted: a failure becomes the result the model reads. */
export async function runMediaTool(call: { name: string; arguments: string }, ctx: MediaRunContext): Promise<MediaToolOutcome> {
  let args: Dict;
  try {
    const v = JSON.parse(call.arguments || '{}') as unknown;
    if (!isDict(v)) return failure('The arguments were not a JSON object.');
    args = v;
  } catch {
    return failure('The arguments were not valid JSON.');
  }
  const tool = call.name as MediaToolName;
  const { signal } = ctx;
  const incognito = ctx.incognito ?? null;
  // Creates carry the session too: their jobs then live only in the server's memory and go when it ends.
  const call$ = { incognito };
  const report = ctx.onProgress ?? (() => {});
  const usable = usableGenerators(ctx.caps);
  if (tool === 'list_media_capabilities') {
    return { result: JSON.stringify({ generators: usable.map((g) => ({ kind: g.kind, title: g.title, state: g.state, wait_s: g.wait_s, run_s: g.run_s, detail: g.detail })) }) };
  }
  const needs = MEDIA_TOOL_KIND[tool as Exclude<MediaToolName, 'list_media_capabilities'>];
  if (!needs) return failure(`There is no tool named "${call.name}".`);
  const entry = usable.find((g) => g.kind === needs);
  if (!entry) return failure(`${call.name} is not available on this server for you.`);
  const kind = KIND_OF_TOOL[tool];
  const t0 = Date.now();
  /** The user's voices (null without the voice scope: voices then go to the server by id). */
  const listVoices = async (): Promise<VoiceList | null> => {
    if (!usable.some((g) => g.kind === 'voice')) return null;
    try {
      return await api.studio.voices.list({ signal, incognito });
    } catch (e) {
      if (signal.aborted || isAbortError(e)) throw e;
      return null;
    }
  };
  if (tool === 'list_voices') {
    try {
      const list = await api.studio.voices.list({ signal, incognito });
      return { result: JSON.stringify(voicesAnswer(list, { show: text(args['show'], 20), language: text(args['language'], 40), canSing: canSing(usable.find((g) => g.kind === 'music')) })) };
    } catch (e) {
      if (signal.aborted) throw e;
      return failure(e instanceof ApiError ? (incognitoProblem(e) ?? (e.message || `The server answered ${e.status}.`)) : 'Could not list the voices.');
    }
  }
  report({ type: 'media_progress', tool, stage: 'submitting', message: entry.wait_s > 0 ? `Submitting; ${entry.detail || 'the model has to load first'}` : 'Submitting' });

  let created: { ids: string[]; first?: JobView } | null = null;
  try {
    let poster: string | undefined;
    let license: MediaLicense | undefined;
    // generate_music with singer_voice: each finished take is then sung in this library voice.
    let singer: ChatVoice | null = null;
    let sing: ReturnType<typeof singOptions> = {};
    const settings: Dict = {};
    const prompt = text(args['prompt'] ?? args['input'], 8000);
    const vars = clamp(int(args['variations']), 1, 4);

    switch (tool) {
      case 'generate_image':
      case 'edit_image': {
        if (!prompt) return failure(`${tool} needs a "prompt".`);
        const refs = tool === 'edit_image' ? [jobId(args['image_job_id'])].filter(Boolean) : Array.isArray(args['reference_job_ids']) ? args['reference_job_ids'].map(jobId).filter(Boolean).slice(0, 4) : [];
        if (tool === 'edit_image' && refs.length === 0) return failure('edit_image needs "image_job_id".');
        const w = int(args['width']);
        const h = int(args['height']);
        const snap = (n: number | undefined): number | undefined => (n === undefined ? undefined : Math.round(clamp(n, 256, 1536) as number / 16) * 16);
        Object.assign(settings, { prompt, ...(snap(w) ? { width: snap(w) } : {}), ...(snap(h) ? { height: snap(h) } : {}), ...(vars ? { variations: vars } : {}), ...(int(args['seed']) !== undefined ? { seed: int(args['seed']) } : {}), ...(refs.length ? { reference_image_ids: refs } : {}) });
        const res = await api.studio.image(settings as never, call$);
        created = jobsOf(res);
        break;
      }
      case 'remove_background': {
        const id = jobId(args['image_job_id']);
        if (!id) return failure('remove_background needs "image_job_id".');
        Object.assign(settings, { image_id: id });
        created = jobsOf(await api.studio.cutout({ image_id: id }, call$));
        break;
      }
      case 'upscale_image': {
        const id = jobId(args['image_job_id']);
        if (!id) return failure('upscale_image needs "image_job_id".');
        const scale = [2, 4, 8].includes(Number(args['scale'])) ? Number(args['scale']) : 4;
        Object.assign(settings, { image_id: id, scale });
        created = jobsOf(await api.studio.upscale({ image_id: id, scale }, call$));
        break;
      }
      case 'image_to_3d': {
        const id = jobId(args['image_job_id']);
        if (!id) return failure('image_to_3d needs "image_job_id".');
        const preset = typeof args['preset'] === 'string' ? entry.presets?.[args['preset']] : undefined;
        const engine = typeof args['engine'] === 'string' ? entry.engines?.find((e) => e.id === args['engine']) : undefined;
        // A preset names a resolution of the default engine; another engine keeps it only if it has that resolution.
        const allowed = Array.isArray(engine?.limits?.['resolutions']) ? (engine.limits['resolutions'] as unknown[]) : null;
        const wanted = typeof preset?.['resolution'] === 'string' ? preset['resolution'] : undefined;
        const resolution = wanted && (!allowed || allowed.includes(wanted)) ? wanted : undefined;
        const seed = int(args['seed']);
        Object.assign(settings, { image_id: id, ...(typeof args['preset'] === 'string' ? { preset: args['preset'] } : {}), ...(engine ? { engine: engine.id } : {}), ...(resolution ? { resolution } : {}), ...(seed !== undefined ? { seed } : {}) });
        const res = await api.studio.imageTo3d(id, { ...(engine ? { engine: engine.id } : {}), ...(resolution ? { resolution } : {}), ...(seed !== undefined ? { seed } : {}) }, call$);
        created = { ids: [res.job_id] };
        poster = api.jobs.urls.result(id);
        break;
      }
      case 'generate_sound': {
        if (prompt.length < 2) return failure('generate_sound needs a "prompt".');
        const r = rangeOf(entry.limits ?? {}, 'seconds', 'max_seconds');
        const engine = typeof args['engine'] === 'string' && entry.engines?.some((e) => e.id === args['engine']) ? args['engine'] : undefined;
        // Each engine has its own cap (MOSS 30 s, Stable Audio 3 47 s); the kind's range is the longest of them.
        const chosen = entry.engines?.find((e) => e.id === (engine ?? entry.defaults?.['engine']));
        const cap = numOf(chosen?.limits?.['max_seconds']);
        const seconds = clamp(real(args['seconds']), r?.[0] ?? 0.5, Math.min(r?.[1] ?? 30, cap ?? Infinity));
        Object.assign(settings, { prompt: prompt.slice(0, 600), ...(seconds ? { seconds } : {}), ...(engine ? { engine } : {}), ...(vars ? { variations: vars } : {}) });
        created = jobsOf(await api.studio.sound(settings as never, call$));
        break;
      }
      case 'generate_music': {
        const engines = entry.engines?.filter((e) => e.state !== 'failed') ?? [];
        const engine = engines.find((e) => e.id === args['engine']) ?? engines.find((e) => e.id === defaultMusicEngine(engines));
        if (!engine) return failure('No song engine is available.');
        const style = text(args['prompt'], 1000);
        const instrumental = args['instrumental'] === true;
        const lyrics = instrumental ? '' : text(args['lyrics'], 8000);
        if (style.length < 2 && lyrics.length < 2) return failure('generate_music needs a "prompt" (the style) or "lyrics".');
        if (engine.limits?.['lyrics_required'] && !instrumental && lyrics.length < 2) return failure(`${engine.label} needs "lyrics" (or instrumental: true).`);
        const max = numOf(engine.limits?.['max_seconds']) ?? 270;
        const asked = real(args['seconds']);
        const seconds = asked === undefined ? undefined : clamp(asked, 10, max);
        const vocal = args['vocal'] === 'female' || args['vocal'] === 'male' ? args['vocal'] : 'auto';
        const oneOf = (field: string, list: readonly string[]): string | undefined => (typeof args[field] === 'string' && args[field] !== 'auto' && list.includes(args[field] as string) ? (args[field] as string) : undefined);
        const tones = Array.isArray(args['voice_tone']) ? [...new Set(args['voice_tone'].filter((t): t is string => typeof t === 'string' && (MUSIC_VOICE_TONES as readonly string[]).includes(t)))].slice(0, 3) : [];
        const singerTone = instrumental ? {} : {
          ...(oneOf('voice_range', MUSIC_VOICE_RANGES) ? { voice_range: oneOf('voice_range', MUSIC_VOICE_RANGES) } : {}),
          ...(tones.length ? { voice_tone: tones } : {}),
          ...(oneOf('delivery', MUSIC_DELIVERIES) ? { delivery: oneOf('delivery', MUSIC_DELIVERIES) } : {}),
          ...(oneOf('harmony', MUSIC_HARMONIES) ? { harmony: oneOf('harmony', MUSIC_HARMONIES) } : {}),
        };
        const singerRef = text(args['singer_voice'], 80);
        if (singerRef && instrumental) return failure('An instrumental has no vocals to sing in another voice: drop "singer_voice".');
        if (singerRef && canSing(entry)) {
          // Checked before minutes of song-making: it must be a cloned voice of the user's library.
          singer = requireSinger(resolveChatVoice(await listVoices(), singerRef));
          sing = singOptions(args, 'voice_');
        }
        Object.assign(settings, { engine: engine.id, prompt: style, ...(instrumental ? { instrumental: true } : { lyrics }), vocal, ...singerTone, ...(seconds ? { seconds } : {}), variations: vars ?? 1 });
        license = licenseOf(engine);
        created = jobsOf(await api.studio.music(settings as never, call$));
        if (singer) Object.assign(settings, { singer_voice: singer.id, singer_voice_name: singer.name, ...sing });
        break;
      }
      case 'voice_swap': {
        const id = jobId(args['job_id'] ?? args['song']);
        if (!/^mus_[A-Za-z0-9]+$/.test(id)) return failure('voice_swap needs "job_id": the job_id of a finished song (mus_...).');
        const ref = text(args['voice'] ?? args['singer_voice'], 80);
        if (!ref) return failure('voice_swap needs "voice": a cloned voice of the library (see list_voices).');
        const voice = requireSinger(resolveChatVoice(await listVoices(), ref));
        const opts = singOptions(args, '');
        Object.assign(settings, { job_id: id, singer_voice: voice.id, singer_voice_name: voice.name, ...opts });
        created = jobsOf(await api.studio.musicVoice({ job_id: id, voice: voice.id, ...opts }, call$));
        break;
      }
      case 'add_sound_to_video': {
        const id = jobId(args['job_id'] ?? args['video']);
        if (!/^vid_[A-Za-z0-9]+$/.test(id)) return failure('add_sound_to_video needs "job_id": the job_id of a finished video (vid_...).');
        let cues = Array.isArray(args['cues']) && args['cues'].length ? (args['cues'] as FoleyCueRequest[]) : null;
        let saw: string | null = null;
        if (!cues) {
          report({ type: 'media_progress', tool, stage: 'submitting', message: 'Looking at the clip' });
          const proposal = await foleyApi.propose(id, false, { signal });
          cues = proposal.cues;
          saw = proposal.saw;
        }
        Object.assign(settings, { job_id: id, cues: cues.filter((cue) => cue.enabled !== false).map((cue) => ({ description: cue.description, start: cue.start, end: cue.end })), ...(saw ? { saw } : {}) });
        poster = api.jobs.urls.poster(id);
        created = jobsOf(await foleyApi.make(id, { cues, ...(saw ? { saw } : {}) }, call$));
        break;
      }
      case 'generate_video': {
        if (prompt.length < 2) return failure('generate_video needs a "prompt".');
        const r = rangeOf(entry.limits ?? {}, 'seconds', 'max_seconds');
        const seconds = clamp(real(args['seconds']), r?.[0] ?? 1, r?.[1] ?? 5);
        const aspect = typeof args['aspect'] === 'string' ? args['aspect'] : undefined;
        const resolution = args['resolution'] === '480p' || args['resolution'] === '720p' ? args['resolution'] : undefined;
        const from = jobId(args['image_job_id']);
        Object.assign(settings, { prompt: prompt.slice(0, 2000), ...(seconds ? { seconds } : {}), ...(aspect ? { aspect } : {}), ...(resolution ? { resolution } : {}), ...(from ? { image_job_id: from } : {}) });
        const { image_job_id: _from, ...body } = settings;
        if (from) {
          report({ type: 'media_progress', tool, stage: 'submitting', message: 'Reading the first frame' });
          (body as Dict)['image'] = await imageDataUrl(from, signal, incognito);
          poster = api.jobs.urls.result(from);
        }
        created = jobsOf(await api.studio.video(body as never, call$));
        break;
      }
      case 'render_scene': {
        const script = typeof args['script'] === 'string' ? args['script'] : '';
        if (script.trim().length < 10) return failure('render_scene needs a Blender Python "script" that builds the scene.');
        const body: Dict = { script: script.slice(0, 200_000) };
        for (const key of ['mode', 'format'] as const) if (typeof args[key] === 'string') body[key] = args[key];
        for (const key of ['frame', 'frame_start', 'frame_end', 'width', 'height', 'samples', 'fps', 'gpus', 'seed'] as const) {
          const n = int(args[key]);
          if (n !== undefined) body[key] = n;
        }
        for (const key of ['transparent', 'preview'] as const) if (typeof args[key] === 'boolean') body[key] = args[key];
        const { script: _script, ...shown } = body;
        Object.assign(settings, shown);
        created = jobsOf(await api.render.create(body as never, call$));
        break;
      }
      case 'generate_speech': {
        if (!prompt) return failure('generate_speech needs "input".');
        const asked = typeof args['voice'] === 'string' && args['voice'].trim() ? args['voice'].trim() : undefined;
        // A listed built-in id goes as it is; anything else may be a library voice named by the user ("Grandad").
        const chosen = !asked ? null : entry.voices?.includes(asked) ? { id: asked, name: asked, type: 'builtin' as const } : resolveChatVoice(await listVoices(), asked);
        const engine = (SPEECH_ENGINE_IDS as readonly string[]).includes(args['engine'] as string) ? (args['engine'] as string) : undefined;
        const problem = chosen ? engineProblem(chosen, engine) : null;
        if (problem) return failure(problem);
        const voice = chosen?.id;
        const speed = clamp(real(args['speed']), 0.5, 2);
        Object.assign(settings, { input: prompt.slice(0, 4096), ...(voice ? { voice } : {}), ...(speed ? { speed } : {}), ...(engine ? { engine } : {}) });
        report({ type: 'media_progress', tool, stage: 'running', message: 'Speaking' });
        const out = await api.studio.speech(settings as never, { signal, incognito });
        // The job keeps the audio on the server. An older server names no job: keep it in this browser instead, so
        // the message still plays after a reload (a `blob:` link would die with the tab). An incognito chat keeps
        // nothing in the browser: the `blob:` link for this visit is all it gets.
        const url = out.jobId ? api.jobs.urls.result(out.jobId) : (await keepLocalMedia(out.audio, { incognito: incognito !== null })).url;
        const name = `speech.${out.audio.type.includes('wav') ? 'wav' : 'mp3'}`;
        const meta: MediaResultMeta = {
          kind: 'speech', tool, prompt: settings['input'] as string, settings, job_ids: out.jobId ? [out.jobId] : [], elapsed_s: (Date.now() - t0) / 1000,
          files: [{ path: `${out.jobId ?? 'speech'}/${name}`, abs_path: url, mime: out.audio.type || 'audio/mpeg', bytes: out.audio.size, role: 'main', ...(out.jobId ? { job_id: out.jobId } : {}) }],
          ...(out.seed !== null ? { metadata: { seed: out.seed } } : {}),
        };
        report({ type: 'media_progress', tool, stage: 'done', progress: 1, message: 'Finished' });
        return { result: JSON.stringify({ ok: true, kind: 'speech', shown_to_user: true, results: [{ job_id: out.jobId, seed: out.seed }] }), media: meta };
      }
      default:
        return failure(`There is no tool named "${call.name}".`);
    }

    const ids = created.ids;
    const count = ids.length;
    const jobs: JobView[] = [];
    for (const [index, id] of ids.entries()) {
      const job = await waitForJob(id, signal, (j) => report(progressOf(tool, j, count > 1 ? { index, count } : {})), ctx.pollMs, incognito);
      if (job.state === 'cancelled') return failure(count > 1 ? `The user cancelled job ${id}.` : 'The user cancelled it.');
      if (job.state !== 'succeeded') return failure(job.error?.message ? `The job failed: ${job.error.message}` : 'The job failed.');
      jobs.push(job);
    }
    // Each take sung again in the library voice; a take that cannot be sung keeps its song and says why.
    const sung: JobView[] = [];
    const singProblems: string[] = [];
    if (singer) {
      for (const take of [...jobs]) {
        try {
          report({ type: 'media_progress', tool, stage: 'submitting', message: `Singing it as ${singer.name}` });
          const res = jobsOf(await api.studio.musicVoice({ job_id: take.id, voice: singer.id, ...sing }, call$));
          created.ids.push(...res.ids);
          for (const id of res.ids) {
            const job = await waitForJob(id, signal, (j) => report(progressOf(tool, j, { message: `Singing it as ${singer!.name}` })), ctx.pollMs, incognito);
            if (job.state === 'succeeded') sung.push(job);
            else singProblems.push(job.error?.message ?? 'the voice swap failed');
          }
        } catch (e) {
          if (signal.aborted || isAbortError(e)) throw e;
          singProblems.push(e instanceof ApiError ? e.message || `the server answered ${e.status}` : e instanceof Error ? e.message : 'the voice swap failed');
        }
      }
    }
    if (tool === 'voice_swap') license = swapLicense(jobs[0]?.params as Dict | undefined);
    report({ type: 'media_progress', tool, stage: 'done', progress: 1, message: 'Finished', ...(jobs[0] ? { job_id: jobs[0].id } : {}) });
    const metadata: Dict = {};
    for (const j of jobs) Object.assign(metadata, j.metadata ?? {});
    const all = [...sung, ...jobs];
    const meta: MediaResultMeta = {
      kind, tool, settings, job_ids: all.map((j) => j.id), files: all.flatMap((j) => filesOfJob(kind, j, poster)), elapsed_s: (Date.now() - t0) / 1000,
      ...(prompt ? { prompt } : {}), ...(Object.keys(metadata).length ? { metadata } : {}), ...(license ? { license } : {}),
    };
    const extra: Dict = singer
      ? { sung_by: { voice: singer.id, name: singer.name, job_ids: sung.map((j) => j.id) }, ...(singProblems.length ? { singing_failed: singProblems, hint_singing: 'The original songs are kept; voice_swap can try again.' } : {}), voices_note: 'Only use voices the user has the right to use.' }
      : tool === 'voice_swap' ? { voices_note: 'Only use voices the user has the right to use.' } : {};
    return { result: answer(meta, all, extra), media: meta };
  } catch (e) {
    if (signal.aborted) {
      // The answer was stopped: do not leave the GPU working for nobody.
      for (const id of created?.ids ?? []) void api.jobs.cancel(id, call$).catch(() => undefined);
      throw e;
    }
    if (e instanceof ToolError) return failure(e.message);
    if (e instanceof ApiError) return failure(incognitoProblem(e) ?? (e.message || `The server answered ${e.status}.`));
    return failure(e instanceof Error && e.message ? e.message : 'The tool failed.');
  }
}

function jobsOf(res: JobCreated | JobView): { ids: string[]; first: JobView } {
  const ids = 'ids' in res && Array.isArray(res.ids) && res.ids.length > 0 ? res.ids : [res.id];
  return { ids, first: res };
}

// ---------------------------------------------------------------- loading result files

const MAX_URLS = 80;
const cache = new Map<string, Promise<string>>();

/**
 * An object URL of a chat media file: `abs_path` is the API URL of the job's file (fetched with the session or the
 * key, like the Studio does) or already a `blob:` URL.
 */
export function chatMediaUrl(file: Pick<MediaFile, 'abs_path'>): Promise<string> {
  const url = file.abs_path;
  if (url.startsWith('blob:') || url.startsWith('data:')) return Promise.resolve(url);
  const hit = cache.get(url);
  if (hit) return hit;
  const p = (isLocalMedia(url) ? readLocalMedia(url) : api.jobs.blob(url)).then((b) => URL.createObjectURL(b));
  p.catch(() => { if (cache.get(url) === p) cache.delete(url); });
  cache.set(url, p);
  while (cache.size > MAX_URLS) {
    const [k, old] = cache.entries().next().value as [string, Promise<string>];
    cache.delete(k);
    void old.then((u) => URL.revokeObjectURL(u), () => undefined);
  }
  return p;
}

/** The follow-up a chip puts in the composer / sends: names the job, since chat has no files. */
export function chatFollowUpRef(file: MediaFile | undefined, meta: Pick<MediaResultMeta, 'kind' | 'job_ids'>): string {
  const id = file?.job_id ?? meta.job_ids[0];
  return id ? `the ${meta.kind === '3d' ? '3D model' : meta.kind} with job_id ${id}` : 'the last result';
}
