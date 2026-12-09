import { ApiError, api, incognitoProblem } from '../../api';
import type { CallOptions, JobCreated, JobKind, JobState, JobView } from '../../api';
import { CREATE_ROUTE } from './kinds';

export type Job = JobView;
export type Body = Record<string, unknown>;

const TERMINAL: JobState[] = ['succeeded', 'failed', 'cancelled'];
export const isActive = (j: Job): boolean => !TERMINAL.includes(j.state);

/** Server times are epoch seconds; the formatters of `@moonpie/ui` take milliseconds. */
export const ms = (seconds: number | null | undefined): number | null => (seconds === null || seconds === undefined ? null : seconds * 1000);

const KIND_WORD: Record<JobKind, string> = { image: 'Image', cutout: 'Cutout', '3d': 'Model', sound: 'Sound', music: 'Song', video: 'Clip', avatar: 'Avatar', voice: 'Line', train: 'Training run', render: 'Render' };
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** What the job was asked to make: its prompt, or the line a voice job speaks (a song without a style: its lyrics). */
export function promptOf(job: Job): string {
  return text(job.params['prompt']) || text(job.params['input']) || (job.kind === 'music' ? text(job.params['lyrics']).replace(/\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim() : '');
}

/** A title for a job: its name, else the start of its prompt, else its kind and the end of its id. */
export function titleOf(job: Job): string {
  if (job.name) return job.name;
  const prompt = promptOf(job);
  if (prompt) return prompt.length > 60 ? `${prompt.slice(0, 58)}…` : prompt;
  return `${KIND_WORD[job.kind]} ${job.id.slice(-6)}`;
}

/** Pixel size of an image or clip: what the worker reported, else what was asked for. */
export function sizeOf(job: Job): { width: number; height: number } | null {
  const width = num(job.metadata['width']) ?? num(job.params['width']);
  const height = num(job.metadata['height']) ?? num(job.params['height']);
  return width && height ? { width, height } : null;
}
export function aspectOf(job: Job, fallback = 1): number {
  const s = sizeOf(job);
  return s ? s.width / s.height : fallback;
}
/** Length in seconds of a sound or clip. */
export const durationOf = (job: Job): number | null => num(job.metadata['duration']) ?? num(job.params['seconds']);
/** Total bytes of the job's output files. */
export const bytesOf = (job: Job): number | null => (job.files.length ? job.files.reduce((sum, f) => sum + f.bytes, 0) : null);

/** One entry point for the create routes that answer with jobs. */
export function submitJob(kind: JobKind, body: Body, o?: CallOptions): Promise<JobCreated> {
  switch (kind) {
    case 'image': return api.studio.image(body as never, o);
    case 'cutout': return api.studio.cutout(body as never, o);
    case '3d': return api.studio.asset3d(body as never, o);
    case 'sound': return api.studio.sound(body as never, o);
    case 'music': return api.studio.music(body as never, o);
    case 'video': return api.studio.video(body as never, o);
    default: return Promise.reject(new Error(`${kind} jobs are not created here.`));
  }
}

/** One sentence for a failed call, with the wait the server asked for. */
export function errorText(e: unknown): string {
  const incognito = incognitoProblem(e);
  if (incognito) return incognito;
  if (e instanceof ApiError) {
    const wait = e.retryAfter !== undefined && e.status === 429 ? ` Try again in ${e.retryAfter < 90 ? `${Math.max(1, Math.round(e.retryAfter))} s` : e.retryAfter < 5400 ? `${Math.round(e.retryAfter / 60)} min` : `${Math.round(e.retryAfter / 3600)} h`}.` : '';
    const message = e.message.replace(/\.$/, '');
    return `${message.charAt(0).toUpperCase()}${message.slice(1)}.${wait}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * The request that made a job, rebuilt from the parameters the server kept. Uploaded pictures are not part of them,
 * so `uploads` says how many would have to be attached again.
 */
export function requestOf(job: Job): { body: Body; uploads: string | null } {
  const p = job.params;
  const body: Body = {};
  const keep = (keys: string[]): void => {
    for (const k of keys) if (p[k] !== null && p[k] !== undefined && p[k] !== '') body[k] = p[k];
  };
  let uploads: string | null = null;
  switch (job.kind) {
    case 'image': {
      keep(['prompt', 'width', 'height', 'seed', 'steps']);
      const ids = Array.isArray(p['reference_ids']) ? (p['reference_ids'] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      if (ids.length) body['reference_image_ids'] = ids;
      const inline = (num(p['references']) ?? 0) - ids.length;
      if (inline > 0) uploads = `${inline} reference picture${inline === 1 ? '' : 's'}`;
      break;
    }
    case 'cutout':
      if (job.parent_id) body['image_id'] = job.parent_id;
      else uploads = 'the picture';
      break;
    case '3d':
      keep(['engine', 'seed', 'mode', 'resolution', 'gaussian', 'smooth_shading']);
      if (p['params'] && typeof p['params'] === 'object' && Object.keys(p['params']).length) body['params'] = p['params'];
      uploads = (num(p['inputs']) ?? 1) > 1 ? `${String(p['inputs'])} pictures` : 'the picture';
      break;
    case 'sound':
      keep(['prompt', 'engine', 'seconds', 'seed', 'steps', 'cfg_scale', 'negative_prompt', 'normalize', 'window_seconds']);
      break;
    case 'music':
      keep(['engine', 'prompt', 'lyrics', 'instrumental', 'negative_prompt', 'vocal', 'seconds', 'seed', 'bpm', 'key', 'time_signature', 'quality', 'style_strength', 'weirdness', 'stems', 'normalize']);
      if (typeof p['reference'] === 'string' && p['reference'] !== 'upload') body['reference_job_id'] = p['reference'];
      else if (p['reference'] === 'upload') uploads = 'the reference audio';
      break;
    case 'video': {
      keep(['prompt', 'negative_prompt', 'resolution', 'aspect', 'seconds', 'quality', 'steps', 'guidance', 'conditioning_scale', 'seed']);
      const inputs = Array.isArray(p['inputs']) ? p['inputs'].length : 0;
      if (inputs > 0) uploads = `${inputs} input picture${inputs === 1 ? '' : 's'}`;
      break;
    }
    case 'voice':
      keep(['input', 'voice', 'response_format', 'speed', 'engine', 'preset', 'exaggeration', 'cfg_weight', 'temperature', 'top_p', 'min_p', 'repetition_penalty', 'seed', 'language', 'mix', 'pitch', 'tone', 'gain', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'pad_ms', 'markup']);
      break;
    default:
      break;
  }
  if (job.name) body['name'] = job.name;
  return { body, uploads };
}

const UPLOAD_FIELD: Partial<Record<JobKind, [string, unknown]>> = {
  image: ['reference_images_base64', ['<base64>']], cutout: ['image', '<base64>'], '3d': ['image_base64', '<base64>'], video: ['image', '<base64>'],
};

export function curlOf(job: Job, apiPrefix = ''): string {
  const { body, uploads } = requestOf(job);
  const field = UPLOAD_FIELD[job.kind];
  if (uploads && field) body[field[0]] = field[1];
  const json = JSON.stringify(body, null, 2).replace(/'/g, "'\\''");
  return [
    `curl -X POST "${location.origin}${apiPrefix}${CREATE_ROUTE[job.kind]}" \\`,
    '  -H "Authorization: Bearer $MOONPIE_API_KEY" \\',
    '  -H "Content-Type: application/json" \\',
    `  -d '${json}'${job.kind === 'voice' ? ' \\\n  --output speech.' + String(body['response_format'] ?? 'mp3') : ''}`,
  ].join('\n');
}

export { copyText } from '@moonpie/ui';

const EXT: Record<string, string> = {
  'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/flac': 'flac',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/aac': 'aac', 'video/mp4': 'mp4', 'video/webm': 'webm', 'model/gltf-binary': 'glb', 'application/x-npz': 'npz',
};
export const extOf = (blob: Blob, fallback = 'bin'): string => EXT[blob.type.split(';')[0]?.trim() ?? ''] ?? fallback;

export function saveBlob(blob: Blob, baseName: string, ext?: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = `${baseName.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'moonpie'}.${ext ?? extOf(blob)}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
}

/** Download through the API layer, so it works with the session cookie, with an API key and against the mock. */
export async function downloadFile(url: string, baseName: string, ext?: string): Promise<void> {
  const blob = await api.jobs.blob(url);
  // The mock answers with stand-in types (an SVG for a PNG): name the file after what really arrived.
  saveBlob(blob, baseName, blob.type.startsWith('image/svg') ? 'svg' : ext);
}

export interface ResultFile {
  id: string;
  label: string;
  hint: string;
  url: string;
  ext?: string;
}

/** Every download a finished job offers, the main one first. */
export function filesOf(job: Job): ResultFile[] {
  if (job.state !== 'succeeded') return [];
  const u = api.jobs.urls;
  const size = sizeOf(job);
  switch (job.kind) {
    case 'image':
    case 'cutout':
      return [
        { id: 'result', label: 'PNG', hint: size ? `${size.width} × ${size.height}, original` : 'Original', url: job.result_url ?? u.result(job.id), ext: 'png' },
        { id: 'jpg', label: 'JPEG', hint: 'Smaller, no transparency', url: u.imageFile(job.id, { format: 'jpg' }), ext: 'jpg' },
        { id: 'webp', label: 'WebP', hint: 'Smallest', url: u.imageFile(job.id, { format: 'webp' }), ext: 'webp' },
      ];
    case '3d':
      return [
        { id: 'glb', label: 'GLB', hint: 'Mesh with vertex colours, opens anywhere', url: job.glb_url ?? u.glb(job.id), ext: 'glb' },
        { id: 'geometry', label: 'Raw mesh', hint: 'NumPy archive (npz)', url: job.geometry_url ?? u.geometry(job.id), ext: 'npz' },
      ];
    case 'sound':
      return (['wav', 'flac', 'mp3', 'ogg'] as const).map((f) => ({ id: f, label: f.toUpperCase(), hint: f === 'wav' ? 'Lossless, original' : f === 'flac' ? 'Lossless, smaller' : 'Compressed', url: u.audio(job.id, f === 'wav' ? undefined : f), ext: f }));
    case 'music': {
      const extra: ResultFile[] = [
        { id: 'vocals', label: 'Vocals', hint: 'The voice alone (WAV)', name: 'vocals.wav', ext: 'wav' },
        { id: 'instrumental', label: 'Backing track', hint: 'Everything but the voice (WAV)', name: 'instrumental.wav', ext: 'wav' },
        { id: 'lyrics', label: 'Timed lyrics', hint: 'LRC file for players and karaoke', name: 'lyrics.lrc', ext: 'lrc' },
      ].filter((f) => job.files.some((file) => file.name === f.name)).map(({ name, ...f }) => ({ ...f, url: u.file(job.id, name) }));
      return [
        ...(['mp3', 'wav', 'flac'] as const).map((f) => ({ id: f, label: f.toUpperCase(), hint: f === 'wav' ? 'Lossless, original' : f === 'flac' ? 'Lossless, smaller' : 'Compressed, plays anywhere', url: u.audio(job.id, f === 'wav' ? undefined : f), ext: f })),
        ...extra,
      ];
    }
    case 'video':
      return [
        { id: 'video', label: 'MP4', hint: size ? `${size.width} × ${size.height}` : 'Video', url: job.video_url ?? u.video(job.id), ext: 'mp4' },
        { id: 'last-frame', label: 'Last frame', hint: 'PNG, handy as the next start image', url: job.last_frame_url ?? u.lastFrame(job.id), ext: 'png' },
        { id: 'poster', label: 'First frame', hint: 'JPEG', url: job.poster_url ?? u.poster(job.id), ext: 'jpg' },
      ];
    case 'voice':
      return job.result_url ? [{ id: 'result', label: String(job.params['response_format'] ?? 'audio').toUpperCase(), hint: 'As it was generated', url: job.result_url, ext: String(job.params['response_format'] ?? 'mp3') }] : [];
    default:
      return job.result_url ? [{ id: 'result', label: 'Result', hint: job.files[0]?.name ?? '', url: job.result_url }] : [];
  }
}

export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error ?? new Error('Could not read the file.'));
    r.readAsDataURL(file);
  });
}

export const randomSeed = (): number => Math.floor(Math.random() * 2_147_483_646) + 1;

/** Labels for raw parameter names. */
const PARAM_LABEL: Record<string, string> = {
  cfg_scale: 'Guidance (CFG)', negative_prompt: 'Negative prompt', reference_ids: 'Library references', references: 'Reference pictures', num_frames: 'Frames', fps: 'Frames per second',
  conditioning_scale: 'Conditioning', window_seconds: 'Window', smooth_shading: 'Smooth shading', response_format: 'Format', inputs: 'Input pictures', gaussian: 'Gaussian splat',
};
export function paramLabel(key: string): string {
  return PARAM_LABEL[key] ?? key.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}
export function paramValue(v: unknown): string {
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  if (Array.isArray(v)) return v.length === 0 ? 'None' : v.every((x) => typeof x === 'string' || typeof x === 'number') ? v.join(', ') : String(v.length);
  if (v !== null && typeof v === 'object') return Object.keys(v).length === 0 ? 'Defaults' : Object.entries(v).map(([k, x]) => `${k} ${String(x)}`).join(', ');
  return String(v);
}
/** The parameters worth showing: no prompt (shown on its own), no empty values. */
export function shownParams(job: Job): [string, unknown][] {
  // Song settings left on auto (and an empty tone list) say nothing: they are not shown.
  const autoMusic = (k: string, v: unknown): boolean => job.kind === 'music' && ((['voice_range', 'delivery', 'harmony', 'vocal'].includes(k) && v === 'auto') || (Array.isArray(v) && v.length === 0));
  return Object.entries(job.params).filter(([k, v]) => k !== 'prompt' && k !== 'input' && !(job.kind === 'music' && (k === 'lyrics' || k === 'license' || k === 'license_note' || k === 'commercial_use')) && !autoMusic(k, v) && v !== null && v !== undefined && v !== '');
}

export function shortEta(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return '';
  if (s < 60) return `${Math.max(1, Math.round(s))} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
}

/** What an active job is doing, in the server's own words where it has some. */
export function activityOf(job: Job): string {
  if (job.state === 'queued') return job.waiting_reason ?? (job.queue_position ? `Waiting, position ${job.queue_position}` : 'Waiting for a free GPU');
  if (job.state === 'loading') return job.message && job.message !== 'queued' ? job.message : 'Loading the model';
  if (job.state === 'running') return job.message && job.message !== 'queued' ? job.message : 'Running';
  return job.message ?? job.state;
}
