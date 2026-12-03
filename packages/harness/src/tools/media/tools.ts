import { z } from 'zod';
import { AbortError, isAbortError } from '../../util/async.js';
import { defineTool, type Tool, type ToolContext, type ToolResult } from '../types.js';
import { isTerminal, MediaError, type DecisionsAnswer, type MediaBytes, type MediaJob, type MediaJobKind, type MediaProvider } from './provider.js';
import type { CapabilitiesResponse, CapabilityEntry, CapabilityKind, MediaFile, MediaLicense, MediaMusicVoiceRequest, MediaProgressData, MediaResultKind, MediaResultMeta, MediaToolName } from './types.js';
import { describeVoices, SPEECH_ENGINES, VoiceDirectory, type ResolvedVoice } from './voices.js';

/**
 * The media tools: an agent asks the Moon-Pie server's generators for pictures, cut-outs, 3D models, sound effects,
 * songs, speech and video, and gets the files in its workspace (`media/<kind>/<name>.<ext>`).
 *
 * Which tools exist, and the ranges and choices in their schemas, come from `GET /v1/capabilities`: only what the
 * server has installed and the credential may use. Every tool is a `write` for the permission engine (it writes
 * files into the workspace) and calls the server (network); in ask mode the prompt names what will be made and
 * roughly how long it takes.
 */

export interface MediaToolsOptions {
  provider: MediaProvider;
  capabilities: CapabilitiesResponse;
  /** Workspace-relative directory for outputs. Default `media`. */
  outputDir?: string;
  /** Attach image results as image parts the model can see (stripped by the client for models without vision). Default true. */
  attachImages?: boolean;
  /** Poll interval when the provider cannot follow a job. Default 1500 ms. */
  pollMs?: number;
}

const JOB_ID = /^(img|a3d|snd|mus|vid|tts|avt|rnd)_[A-Za-z0-9]{8,40}$/;
const MAX_INPUT_BYTES = 16 * 1024 * 1024;

const EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/opus': 'opus',
  'audio/pcm': 'pcm',
  'video/mp4': 'mp4',
  'model/gltf-binary': 'glb',
  'model/gltf+json': 'gltf',
};
const MIME_OF_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp' };
const SPEECH_MIME: Record<string, string> = { mp3: 'audio/mpeg', opus: 'audio/opus', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/pcm' };
const KIND_LABEL: Record<CapabilityKind, string> = { image: 'image', cutout: 'background-removal', upscale: 'upscale', '3d': '3D', sound: 'sound', music: 'music', video: 'video', voice: 'voice', avatar: 'avatar', render: 'render', decisions: 'decisions' };

/* ------------------------------------------------------------------ helpers */

function limitPair(value: unknown, fallback: [number, number]): [number, number] {
  if (Array.isArray(value) && value.length === 2 && value.every((v) => typeof v === 'number')) return [value[0] as number, value[1] as number];
  return fallback;
}

function strings(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') && value.length ? (value as string[]) : fallback;
}

/** "~4 min" / "~30 s". */
export function formatWait(seconds: number): string {
  if (seconds < 90) return `~${Math.max(5, Math.round(seconds / 5) * 5)} s`;
  return `~${Math.round(seconds / 60)} min`;
}

function slug(text: string, fallback: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['a', 'an', 'the', 'of', 'and', 'with', 'on', 'in'].includes(w))
    .slice(0, 5)
    .join('-')
    .slice(0, 40)
    .replace(/-+$/, '');
  return words || fallback;
}

function quote(text: string, max = 60): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return `'${t.length > max ? `${t.slice(0, max - 1)}…` : t}'`;
}

function humanBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Width, height and alpha of a PNG from its header; null for other formats. */
export function pngInfo(bytes: Uint8Array): { width: number; height: number; alpha: boolean } | null {
  if (bytes.length < 33 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const colourType = bytes[25];
  let alpha = colourType === 4 || colourType === 6;
  if (!alpha) {
    // A tRNS chunk before the image data also gives transparency.
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = view.getUint32(offset);
      const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
      if (type === 'tRNS') {
        alpha = true;
        break;
      }
      if (type === 'IDAT' || type === 'IEND') break;
      offset += 12 + length;
    }
  }
  return { width: view.getUint32(16), height: view.getUint32(20), alpha };
}

function sniffImage(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57 && bytes[9] === 0x45) return 'image/webp';
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}

const toBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');
const dataUrl = (bytes: Uint8Array, mime: string): string => `data:${mime};base64,${toBase64(bytes)}`;

/** Image size for an aspect and a size class, multiples of 16 within 256..1536. */
export function imageSize(aspect: string, size: 'small' | 'medium' | 'large'): { width: number; height: number } {
  const long = size === 'small' ? 768 : size === 'large' ? 1536 : 1024;
  const [a, b] = aspect.split(':').map(Number) as [number, number];
  const ratio = a && b ? a / b : 1;
  const round16 = (n: number): number => Math.max(256, Math.min(1536, Math.round(n / 16) * 16));
  return ratio >= 1 ? { width: round16(long), height: round16(long / ratio) } : { width: round16(long * ratio), height: round16(long) };
}

/* ---------------------------------------------------------------- job runner */

interface RunState {
  tool: MediaToolName;
  entry: CapabilityEntry | undefined;
  ctx: ToolContext;
}

function emit(state: RunState, data: Omit<MediaProgressData, 'type' | 'tool'>): void {
  const full: MediaProgressData = { type: 'media_progress', tool: state.tool, ...data };
  if (state.ctx.progressData) state.ctx.progressData(full as unknown as Record<string, unknown>, data.message);
  else state.ctx.progress('info', `${data.message}\n`);
}

function describeJob(state: RunState, job: MediaJob, startedAt: number): Omit<MediaProgressData, 'type' | 'tool'> {
  const entry = state.entry;
  const what = entry ? KIND_LABEL[entry.kind] : 'generator';
  const elapsed = (Date.now() - startedAt) / 1000;
  switch (job.state) {
    case 'queued': {
      const pos = job.queue_position ?? null;
      const wait = entry && entry.state !== 'ready' ? `; the ${what} model then loads (${formatWait(entry.wait_s)})` : '';
      return { job_id: job.id, stage: 'queued', queue_position: pos, message: pos ? `Queued, #${pos} in line${wait}` : `Waiting for a GPU${wait}`, ...(entry ? { eta_s: Math.round((entry.state === 'ready' ? 0 : entry.wait_s) + entry.run_s) } : {}) };
    }
    case 'loading': {
      const eta = entry ? Math.max(5, entry.wait_s - elapsed) : undefined;
      const gpus = entry && entry.gpus > 1 ? ` on ${entry.gpus} GPUs` : '';
      return { job_id: job.id, stage: 'loading', queue_position: job.queue_position ?? null, message: `Loading the ${what} model${gpus}${eta ? `, ${formatWait(eta)}` : ''}`, ...(eta ? { eta_s: Math.round(eta + (entry?.run_s ?? 0)) } : {}) };
    }
    case 'running': {
      const pct = typeof job.progress === 'number' && job.progress > 0 ? job.progress : undefined;
      const eta = entry && pct !== undefined ? Math.max(1, Math.round(entry.run_s * (1 - pct))) : undefined;
      const text = job.message && !/^Starting/.test(job.message) ? job.message : 'Generating';
      return { job_id: job.id, stage: 'running', ...(pct !== undefined ? { progress: pct } : {}), message: `${text}${pct !== undefined ? ` ${Math.round(pct * 100)}%` : ''}`, ...(eta ? { eta_s: eta } : {}) };
    }
    default:
      return { job_id: job.id, stage: job.state === 'succeeded' ? 'done' : job.state, progress: job.state === 'succeeded' ? 1 : undefined, message: job.state === 'succeeded' ? 'Done' : (job.error?.message ?? job.state) };
  }
}

/** Submit, follow every job to its end (cancelling them on abort), and return the finished jobs. */
async function runJobs(provider: MediaProvider, state: RunState, kind: MediaJobKind, body: Record<string, unknown>, pollMs: number, create?: (signal: AbortSignal) => Promise<MediaJob[]>): Promise<MediaJob[]> {
  const { ctx } = state;
  emit(state, { stage: 'submitting', message: 'Sending the request to the server' });
  const jobs = await (create ? create(ctx.signal) : provider.create(kind, body, ctx.signal));
  const startedAt = Date.now();
  const finished: MediaJob[] = [];
  const cancelled = new Set<string>();
  const cancelRest = (): void => {
    for (const job of jobs) {
      if (finished.some((f) => f.id === job.id) || cancelled.has(job.id)) continue;
      cancelled.add(job.id);
      void provider.cancel(job.id);
    }
  };
  const onAbort = cancelRest;
  ctx.signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (const [index, job] of jobs.entries()) {
      let last = '';
      const onUpdate = (update: MediaJob): void => {
        const described = describeJob(state, { ...job, ...update }, startedAt);
        const key = `${described.stage}|${described.message}|${described.queue_position ?? ''}`;
        if (key === last) return;
        last = key;
        emit(state, { ...described, ...(jobs.length > 1 ? { index: index + 1, count: jobs.length } : {}) });
      };
      const done = provider.follow ? await provider.follow(job.id, onUpdate, ctx.signal) : await pollJob(provider, job.id, onUpdate, ctx.signal, pollMs);
      finished.push(done);
      if (done.state !== 'succeeded') {
        const reason = done.state === 'cancelled' ? 'it was cancelled' : (done.error?.message ?? 'it failed');
        throw new MediaError(`The ${kind} job ${done.id} did not finish: ${reason}`, 0, done.error?.code ?? done.state);
      }
    }
  } catch (error) {
    if (ctx.signal.aborted || isAbortError(error)) {
      onAbort();
      throw new AbortError();
    }
    // Stop the variations that are still running.
    cancelRest();
    throw error;
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
  }
  return finished;
}

async function pollJob(provider: MediaProvider, id: string, onUpdate: (job: MediaJob) => void, signal: AbortSignal, pollMs: number): Promise<MediaJob> {
  for (;;) {
    if (signal.aborted) throw new AbortError();
    const job = await provider.job(id, signal);
    onUpdate(job);
    if (isTerminal(job.state)) return job;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, pollMs);
      signal.addEventListener('abort', () => (clearTimeout(timer), reject(new AbortError())), { once: true });
    });
  }
}

/* ------------------------------------------------------------- file helpers */

async function uniquePath(ctx: ToolContext, dir: string, stem: string, ext: string): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const rel = `${dir}/${stem}${n === 1 ? '' : `-${n}`}.${ext}`;
    if (!(await ctx.env.stat(ctx.env.resolve(rel)).catch(() => null))) return rel;
  }
  return `${dir}/${stem}-${Date.now()}.${ext}`;
}

async function save(ctx: ToolContext, outputDir: string, folder: string, stem: string, file: MediaBytes, role: MediaFile['role'], extra: Partial<MediaFile> = {}, extOverride?: string): Promise<MediaFile> {
  const ext = extOverride ?? EXT[file.mime] ?? file.name?.split('.').pop() ?? 'bin';
  const dir = `${outputDir}/${folder}`;
  await ctx.env.mkdir(ctx.env.resolve(dir), { recursive: true });
  const rel = await uniquePath(ctx, dir, stem, ext);
  const abs = ctx.env.resolve(rel);
  await ctx.env.writeFile(abs, file.bytes);
  const png = file.mime === 'image/png' ? pngInfo(file.bytes) : null;
  return { path: rel, abs_path: abs, mime: file.mime, bytes: file.bytes.length, role, ...(png ? { width: png.width, height: png.height } : {}), ...extra };
}

/** A picture given as a workspace path or a previous result's job id. */
async function loadImage(provider: MediaProvider, ctx: ToolContext, ref: string): Promise<{ bytes: Uint8Array; mime: string; jobId?: string; label: string }> {
  const trimmed = ref.trim();
  if (JOB_ID.test(trimmed)) {
    const file = await provider.file(trimmed, 'result', ctx.signal);
    return { bytes: file.bytes, mime: sniffImage(file.bytes) ?? file.mime, jobId: trimmed, label: trimmed };
  }
  const abs = ctx.env.resolve(trimmed);
  let bytes: Uint8Array;
  try {
    bytes = await ctx.env.readFile(abs);
  } catch {
    throw new MediaError(`Cannot read the image ${trimmed}: no such file in the workspace (give a path like media/image/x.png or a job id like img_...)`);
  }
  if (bytes.length > MAX_INPUT_BYTES) throw new MediaError(`${trimmed} is larger than 16 MiB`);
  const mime = sniffImage(bytes) ?? MIME_OF_EXT[trimmed.split('.').pop()?.toLowerCase() ?? ''];
  if (!mime) throw new MediaError(`${trimmed} is not a PNG, JPEG, WebP, GIF or BMP image`);
  return { bytes, mime, label: trimmed };
}

const AUDIO_MIME: Record<string, string> = { wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/opus', m4a: 'audio/mp4', aac: 'audio/aac' };

/** An audio file of the workspace as a data: URL (a style reference for `generate_music`). */
async function loadAudio(ctx: ToolContext, ref: string): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = await ctx.env.readFile(ctx.env.resolve(ref));
  } catch {
    throw new MediaError(`Cannot read the audio ${ref}: no such file in the workspace (give a path like media/music/x.wav or a job id like mus_...)`);
  }
  if (bytes.length > 24 * 1024 * 1024) throw new MediaError(`${ref} is larger than 24 MiB`);
  const mime = AUDIO_MIME[ref.split('.').pop()?.toLowerCase() ?? ''];
  if (!mime) throw new MediaError(`${ref} is not a WAV, MP3, FLAC, OGG, Opus, M4A or AAC file`);
  return dataUrl(bytes, mime);
}

/**
 * What the song engines' licences allow, for a server whose capabilities predate `commercial_use` / `license_note`.
 * The server's own words win when it sends them.
 */
const MUSIC_LICENSE: Record<string, { name: string; commercial_use: boolean; note: string }> = {
  ace: { name: 'MIT', commercial_use: true, note: 'MIT licence. Songs you make may be used commercially.' },
  levo: { name: 'Tencent SongGeneration licence (non-commercial)', commercial_use: false, note: 'Personal, research and education use only. Not for commercial or production use (Tencent licence).' },
};

/** How a song is sung again in a library voice (`POST /v1/music/voice`). */
interface SingOptions {
  similarity?: number;
  pitch?: 'auto' | number;
  quality?: 'fast' | 'high';
}

const SING_SIMILARITY = 'How close to the voice, 0-1 (default 0.7). Lower keeps more of the original singing';
const SING_PITCH = 'auto (default: whole octaves only, stays in key) or -12..12 semitones';
const SING_QUALITY = 'high (default) or fast for a quick draft';
const singPitch = () => z.union([z.literal('auto'), z.number().int().min(-12).max(12)]);

/** What a song sung again in a library voice may be used for: the licence of the song it came from. */
function swapLicense(job: MediaJob, fallback?: MediaLicense): MediaLicense {
  const params = job.params ?? {};
  const commercial = typeof params.commercial_use === 'boolean' ? params.commercial_use : (fallback?.commercial_use ?? false);
  const name = typeof params.license === 'string' && params.license ? params.license : (fallback?.name ?? 'the source song\'s licence');
  return { engine: 'voice', name, commercial_use: commercial, note: `Keeps the licence of the song it was made from${commercial ? '' : ' (NOT for commercial use)'}. Only use voices you have the right to use.` };
}

function mergeMetadata(jobs: MediaJob[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const job of jobs) for (const [k, v] of Object.entries(job.metadata ?? {})) if (!(k in out) && (typeof v !== 'object' || v === null)) out[k] = v;
  return out;
}

function result(meta: MediaResultMeta, lines: string[], images: { mimeType: string; data: string }[] = []): ToolResult {
  return { content: lines.join('\n'), ...(images.length ? { images } : {}), meta: { media: meta } };
}

function failure(error: unknown): ToolResult {
  if (isAbortError(error)) throw error;
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: message };
}

const fileLine = (f: MediaFile): string => `- ${f.path} (${[f.width && f.height ? `${f.width}x${f.height}` : null, f.duration ? `${f.duration.toFixed(1)} s` : null, humanBytes(f.bytes), f.job_id ? `job ${f.job_id}` : null].filter(Boolean).join(', ')})`;

/* ----------------------------------------------------------------- the tools */

/** Concise text about what is installed, for `list_media_capabilities` and errors. */
export function describeCapabilities(caps: CapabilitiesResponse): string {
  if (!caps.generators.length) return 'This server has no generators installed.';
  const lines = caps.generators.map((g) => {
    const engines = g.engines?.length ? ` engines: ${g.engines.map((e) => `${e.id} (${e.state}${e.commercial_use === false ? ', not for commercial use' : ''})`).join(', ')}.` : '';
    const limits = Object.entries(g.limits)
      .filter(([, v]) => typeof v !== 'object' || Array.isArray(v))
      .slice(0, 6)
      .map(([k, v]) => `${k} ${Array.isArray(v) ? v.join('..') : String(v)}`)
      .join(', ');
    return `- ${g.kind}: ${g.title}. ${g.allowed ? '' : `NOT allowed for this key (needs scope ${g.scope}). `}${g.state}: ${g.detail}.${engines}${limits ? ` Limits: ${limits}.` : ''}`;
  });
  return `Installed generators:\n${lines.join('\n')}`;
}

/**
 * The media tools this server and credential support. `edit_image` needs the image generator, `remove_background`
 * the cutout model, `image_to_3d` the 3D model (it cuts out first when the cutout model exists), and so on.
 */
export function createMediaTools(options: MediaToolsOptions): Tool[] {
  const { provider } = options;
  let caps = options.capabilities;
  const outputDir = (options.outputDir ?? 'media').replace(/\/+$/, '');
  const attach = options.attachImages !== false;
  const pollMs = options.pollMs ?? 1500;
  const entry = (kind: CapabilityKind): CapabilityEntry | undefined => caps.generators.find((g) => g.kind === kind && g.allowed && g.state !== 'failed');
  const usable = (kind: CapabilityKind): boolean => !!entry(kind);
  const waitNote = (kind: CapabilityKind, runS?: number): string => {
    const e = entry(kind);
    if (!e) return '';
    const total = (e.state === 'ready' ? 0 : e.wait_s) + (runS ?? e.run_s);
    return ` (${formatWait(total)}${e.gpus > 1 ? ` on ${e.gpus} GPUs` : ''}${e.state === 'cold' ? ', model loads first' : ''})`;
  };
  const stateNote = (kind: CapabilityKind): string => {
    const e = entry(kind);
    return e && e.state !== 'ready' ? ` Model is ${e.state}: ${e.detail}.` : '';
  };
  const permission = (name: string) => (_args: unknown, pctx: { env: { resolve(p: string): string } }) => ({ path: pctx.env.resolve(outputDir), key: name });
  const tools: Tool[] = [];
  const voiceDir = new VoiceDirectory(provider);
  // Songs can be sung again in a cloned library voice when the server has the voice-swap model (its music schema
  // then offers `singer_voice`) and the provider can call `POST /v1/music/voice`.
  const musicEntry = entry('music');
  const musicProps = (musicEntry?.job_schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const canSing = !!musicEntry && !!provider.musicVoice && 'singer_voice' in musicProps;

  /** Sing a finished song again in a cloned voice: one `POST /v1/music/voice` job, saved under music/. */
  const singAgain = async (state: RunState, songId: string, voice: ResolvedVoice, opts: SingOptions, stem: string, format: string): Promise<{ job: MediaJob; file: MediaFile }> => {
    const { ctx } = state;
    const body: MediaMusicVoiceRequest = { job_id: songId, voice: voice.id, ...(opts.similarity !== undefined ? { similarity: opts.similarity } : {}), ...(opts.pitch !== undefined ? { pitch: opts.pitch } : {}), ...(opts.quality ? { quality: opts.quality } : {}) };
    const [job] = await runJobs(provider, state, 'music', body as unknown as Record<string, unknown>, pollMs, (signal) => provider.musicVoice!(body, signal));
    emit(state, { job_id: job!.id, stage: 'downloading', message: `Saving the song sung by ${voice.name}` });
    const bytes = format === 'wav' ? await provider.file(job!.id, 'result', ctx.signal) : await provider.file(job!.id, { audio: format }, ctx.signal);
    const duration = typeof job!.metadata?.duration === 'number' ? job!.metadata.duration : undefined;
    const file = await save(ctx, outputDir, 'music', stem, bytes, 'main', { job_id: job!.id, ...(duration ? { duration } : {}) }, format);
    return { job: job!, file };
  };
  /** Only a cloned voice (made from a recording) can sing. */
  const singer = async (ref: string, signal: AbortSignal): Promise<ResolvedVoice> => {
    const voice = await voiceDir.resolve(ref, signal);
    if (voice.type === 'clone') return voice;
    throw new MediaError(`${voice.name} is ${voice.type === 'blend' ? 'a blend of built-in voices' : 'a built-in voice'}: a song can only be sung in a cloned voice of the voice library (one made from a recording). Call list_voices to see them.`);
  };

  /* list_media_capabilities */
  tools.push(
    defineTool({
      name: 'list_media_capabilities',
      description: 'List the media generators this server has (image, cut-out, upscaler, 3D, sound, music, video, voice), whether each is loaded, and their limits.',
      schema: z.object({}),
      risk: 'read',
      summarize: () => 'List media generators',
      async execute(_args, ctx) {
        try {
          const fresh = await provider.capabilities(ctx.signal);
          if (fresh) caps = fresh;
        } catch {
          /* keep the cached copy */
        }
        return { content: describeCapabilities(caps), meta: { capabilities: caps } };
      },
    }),
  );

  /* generate_image / edit_image */
  if (usable('image')) {
    const e = entry('image')!;
    const maxRefs = typeof e.limits.max_references === 'number' ? e.limits.max_references : 4;
    const maxVar = limitPair(e.limits.variations, [1, 4])[1];
    const maxSteps = limitPair(e.limits.steps, [1, 12])[1];
    const aspects = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
    const sizeArgs = {
      aspect: z.enum(aspects).optional().describe('1:1 icons/objects/3D sources, 16:9 scenes/banners, 9:16 phone/portrait. Default 1:1'),
      size: z.enum(['small', 'medium', 'large']).optional().describe('small=768px drafts, medium=1024 (default), large=1536 finals'),
      steps: z.number().int().min(1).max(maxSteps).optional().describe(`Default 4 (distilled model; 4 is best for most). Max ${maxSteps}`),
      seed: z.number().int().min(0).optional().describe('Same seed + prompt = same picture. Omit for the default; change it for a different take'),
      variations: z.number().int().min(1).max(maxVar).optional().describe(`How many takes (1-${maxVar}). Use 2-4 when the user wants options`),
      name: z.string().max(60).optional().describe('Short file name, e.g. "moon-pie"'),
    };
    const run = async (tool: 'generate_image' | 'edit_image', args: { prompt: string; aspect?: string; size?: 'small' | 'medium' | 'large'; steps?: number; seed?: number; variations?: number; name?: string }, refs: string[], ctx: ToolContext, keepSizeOf?: { width: number; height: number } | null): Promise<ToolResult> => {
      const state: RunState = { tool, entry: entry('image'), ctx };
      try {
        const loaded = await Promise.all(refs.map((ref) => loadImage(provider, ctx, ref)));
        const dims = keepSizeOf && !args.aspect && !args.size ? fitDims(keepSizeOf) : imageSize(args.aspect ?? '1:1', args.size ?? 'medium');
        const body: Record<string, unknown> = { prompt: args.prompt, ...dims, ...(args.steps ? { steps: args.steps } : {}), ...(args.seed !== undefined ? { seed: args.seed } : {}), variations: args.variations ?? 1, ...(args.name ? { name: args.name } : {}) };
        const ids = loaded.filter((l) => l.jobId).map((l) => l.jobId!);
        const inline = loaded.filter((l) => !l.jobId).map((l) => dataUrl(l.bytes, l.mime));
        if (ids.length) body.reference_image_ids = ids;
        if (inline.length) body.reference_images_base64 = inline;
        const started = Date.now();
        const jobs = await runJobs(provider, state, 'image', body, pollMs);
        emit(state, { stage: 'downloading', message: 'Saving the pictures' });
        const stem = slug(args.name ?? args.prompt, 'image');
        const files: MediaFile[] = [];
        for (const job of jobs) files.push(await save(ctx, outputDir, 'image', stem, await provider.file(job.id, 'result', ctx.signal), 'main', { job_id: job.id }));
        const meta: MediaResultMeta = { kind: 'image', tool, prompt: args.prompt, settings: { ...dims, steps: args.steps ?? 4, seed: args.seed ?? 42, variations: args.variations ?? 1, references: refs }, job_ids: jobs.map((j) => j.id), files, metadata: mergeMetadata(jobs), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
        const parts = attach ? await Promise.all(files.slice(0, 2).map(async (f) => ({ mimeType: f.mime, data: toBase64(await ctx.env.readFile(f.abs_path)) }))) : [];
        return result(meta, [`Saved ${files.length} picture${files.length > 1 ? 's' : ''}:`, ...files.map(fileLine), usable('cutout') || usable('3d') ? `Next steps can take these paths (or job ids) as input${usable('3d') ? ', e.g. remove_background then image_to_3d' : ''}.` : ''].filter(Boolean), parts);
      } catch (error) {
        return failure(error);
      }
    };

    tools.push(
      defineTool({
        name: 'generate_image',
        description: `Make a picture from a text prompt with ${e.title}; up to ${maxRefs} reference pictures (workspace paths or job ids) steer it. Saves PNGs under ${outputDir}/image/.${stateNote('image')}`,
        schema: z.object({
          prompt: z.string().min(1).max(8000).describe('Describe subject, style, lighting, background. For a 3D source: one object, centred, plain background, no shadow'),
          ...sizeArgs,
          references: z.array(z.string()).max(maxRefs).optional().describe('Workspace image paths or job ids that the picture should follow (style, subject)'),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { reference_images: 'references', count: 'variations', n: 'variations' },
        summarize: (a) => `Generate ${a.variations && a.variations > 1 ? `${a.variations} images` : 'an image'} ${a.aspect ?? '1:1'} ${a.size ?? 'medium'}: ${quote(a.prompt)}${waitNote('image')}`,
        permission: permission('generate_image'),
        execute: (a, ctx) => run('generate_image', a, a.references ?? [], ctx),
      }),
    );
    tools.push(
      defineTool({
        name: 'edit_image',
        description: `Change an existing picture by instruction ("make it night", "add a bite mark"), keeping its size unless asked. Up to ${maxRefs - 1} extra reference pictures.`,
        schema: z.object({
          image: z.string().min(1).describe('Workspace path or job id of the picture to edit'),
          prompt: z.string().min(1).max(8000).describe('What to change, and what to keep'),
          references: z.array(z.string()).max(maxRefs - 1).optional().describe('Extra pictures to borrow from'),
          ...sizeArgs,
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { instruction: 'prompt', path: 'image', source: 'image' },
        summarize: (a) => `Edit ${a.image}: ${quote(a.prompt)}${waitNote('image')}`,
        permission: permission('edit_image'),
        async execute(a, ctx) {
          let size: { width: number; height: number } | null = null;
          try {
            size = pngInfo((await loadImage(provider, ctx, a.image)).bytes);
          } catch (error) {
            return failure(error);
          }
          return run('edit_image', a, [a.image, ...(a.references ?? [])], ctx, size);
        },
      }),
    );
  }

  /* remove_background */
  if (usable('cutout')) {
    tools.push(
      defineTool({
        name: 'remove_background',
        description: `Cut the main object out of a picture (transparent PNG). Do this before image_to_3d, and for stickers, icons, product shots.${stateNote('cutout')}`,
        schema: z.object({
          image: z.string().min(1).describe('Workspace path or job id of the picture'),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { path: 'image', source: 'image' },
        summarize: (a) => `Remove the background of ${a.image}${waitNote('cutout')}`,
        permission: permission('remove_background'),
        async execute(a, ctx) {
          const state: RunState = { tool: 'remove_background', entry: entry('cutout'), ctx };
          try {
            const started = Date.now();
            const body: Record<string, unknown> = JOB_ID.test(a.image.trim()) ? { image_id: a.image.trim() } : { image: await loadImage(provider, ctx, a.image).then((l) => dataUrl(l.bytes, l.mime)) };
            if (a.name) body.name = a.name;
            const [job] = await runJobs(provider, state, 'cutout', body, pollMs);
            const stem = a.name ? slug(a.name, 'cutout') : `${slug(a.image.split('/').pop()!.replace(/\.[a-z0-9]+$/i, ''), 'image')}-cutout`;
            const file = await save(ctx, outputDir, 'cutout', stem, await provider.file(job!.id, 'result', ctx.signal), 'main', { job_id: job!.id });
            const meta: MediaResultMeta = { kind: 'cutout', tool: 'remove_background', settings: { image: a.image }, job_ids: [job!.id], files: [file], metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            return result(meta, ['Saved the cut-out:', fileLine(file), usable('3d') ? `It is ready for image_to_3d (image: "${file.path}").` : ''].filter(Boolean), attach ? [{ mimeType: file.mime, data: toBase64(await ctx.env.readFile(file.abs_path)) }] : []);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* upscale_image */
  if (usable('upscale')) {
    const e = entry('upscale')!;
    const maxSide = typeof e.limits.max_side === 'number' ? e.limits.max_side : 8192;
    const maxSource = typeof e.limits.max_source_side === 'number' ? e.limits.max_source_side : 4096;
    tools.push(
      defineTool({
        name: 'upscale_image',
        description: `Make a finished picture 2x, 4x or 8x bigger with ${e.title} (keeps the look, adds pixels; transparency is kept). The long side of the result is capped at ${maxSide} px; sources up to ${maxSource} px. Saves a PNG under ${outputDir}/image/ unless output names a path.${stateNote('upscale')}`,
        schema: z.object({
          image: z.string().min(1).describe('Workspace path or job id of the picture (PNG, JPEG, WebP, GIF or BMP)'),
          scale: z.union([z.literal(2), z.literal(4), z.literal(8)]).optional().describe('2, 4 (default) or 8. 1024 px -> 2048 / 4096 / 8192'),
          output: z.string().min(1).optional().describe('Workspace path to write the result to, e.g. "textures/8k/wall.png" (folders are made; an existing file is replaced). Default: a new file under media/image/'),
          name: z.string().max(60).optional().describe('Short file name when output is not given'),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { path: 'image', source: 'image', factor: 'scale', out: 'output', output_path: 'output', destination: 'output' },
        summarize: (a) => `Upscale ${a.image} ${a.scale ?? 4}x${a.output ? ` to ${a.output}` : ''}${waitNote('upscale')}`,
        permission: (a, pctx) => ({ path: pctx.env.resolve(a.output ?? outputDir), key: 'upscale_image' }),
        async execute(a, ctx) {
          const state: RunState = { tool: 'upscale_image', entry: entry('upscale'), ctx };
          const scale = a.scale ?? 4;
          try {
            const started = Date.now();
            const ref = a.image.trim();
            const body: Record<string, unknown> = { scale, ...(JOB_ID.test(ref) ? { image_id: ref } : { image: await loadImage(provider, ctx, ref).then((l) => dataUrl(l.bytes, l.mime)) }) };
            if (a.name) body.name = a.name;
            const [job] = await runJobs(provider, state, 'upscale', body, pollMs);
            emit(state, { job_id: job!.id, stage: 'downloading', message: 'Saving the upscaled picture' });
            const bytes = await provider.file(job!.id, 'result', ctx.signal);
            let file: MediaFile;
            if (a.output) {
              const rel = a.output.trim();
              const abs = ctx.env.resolve(rel);
              const slash = rel.lastIndexOf('/');
              if (slash > 0) await ctx.env.mkdir(ctx.env.resolve(rel.slice(0, slash)), { recursive: true });
              await ctx.env.writeFile(abs, bytes.bytes);
              const png = bytes.mime === 'image/png' ? pngInfo(bytes.bytes) : null;
              file = { path: rel, abs_path: abs, mime: bytes.mime, bytes: bytes.bytes.length, role: 'main', job_id: job!.id, ...(png ? { width: png.width, height: png.height } : {}) };
            } else {
              const stem = a.name ? slug(a.name, 'upscale') : `${slug(ref.split('/').pop()!.replace(/\.[a-z0-9]+$/i, ''), 'image')}-${scale}x`;
              file = await save(ctx, outputDir, 'image', stem, bytes, 'main', { job_id: job!.id });
            }
            const meta: MediaResultMeta = { kind: 'image', tool: 'upscale_image', settings: { image: a.image, scale, ...(a.output ? { output: a.output } : {}) }, job_ids: [job!.id], files: [file], metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            // The result can be 8192 px and tens of MB: it is not attached for the model to look at.
            return result(meta, [`Saved the ${scale}x upscale${file.width ? ` (${file.width} × ${file.height})` : ''}:`, fileLine(file)]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* image_to_3d */
  if (usable('3d')) {
    const e = entry('3d')!;
    const engines = (e.engines ?? []).filter((x) => x.state !== 'failed').map((x) => x.id);
    const formats = strings(e.limits.export_formats, ['glb']).filter((f) => f !== 'glb');
    const presets: Record<string, string> = { fast: '512', standard: '1024_cascade', high: '1536_cascade', ...Object.fromEntries(Object.entries(e.presets ?? {}).map(([k, v]) => [k.toLowerCase(), String(v.resolution)])) };
    const runFor = { fast: 0.5, standard: 1, high: 1.8 } as const;
    tools.push(
      defineTool({
        name: 'image_to_3d',
        description: `Turn a picture of ONE object into a textured 3D model (GLB) with ${e.title}. Best from a cut-out (transparent or black background); a picture without one is cut out first. Saves ${outputDir}/3d/<name>.glb.${stateNote('3d')}`,
        schema: z.object({
          image: z.string().min(1).describe('Workspace path or job id of the picture (ideally a remove_background result)'),
          quality: z.enum(['fast', 'standard', 'high']).optional().describe('fast = quick preview, standard (default), high = final/hero asset (slower)'),
          ...(engines.length > 1 ? { engine: z.enum(engines as [string, ...string[]]).optional().describe('trellis2 (default) or pixal3d (pixel-aligned, single image)') } : {}),
          seed: z.number().int().min(0).optional(),
          formats: z.array(z.enum(formats.length ? (formats as [string, ...string[]]) : ['obj'])).max(4).optional().describe(`Extra export formats besides GLB${formats.length ? ` (${formats.join(', ')})` : ''}; game engines use GLB`),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { path: 'image', source: 'image', preset: 'quality', resolution: 'quality' },
        summarize: (a) => `Make a ${a.quality ?? 'standard'} 3D model from ${a.image}${waitNote('3d', e.run_s * runFor[a.quality ?? 'standard'])}`,
        permission: permission('image_to_3d'),
        async execute(a, ctx) {
          const state: RunState = { tool: 'image_to_3d', entry: entry('3d'), ctx };
          try {
            const started = Date.now();
            let source = await loadImage(provider, ctx, a.image);
            const info = source.mime === 'image/png' ? pngInfo(source.bytes) : null;
            let cutoutId: string | undefined;
            if (!info?.alpha && usable('cutout')) {
              emit(state, { stage: 'submitting', message: 'Cutting the object out first' });
              const body = source.jobId ? { image_id: source.jobId } : { image: dataUrl(source.bytes, source.mime) };
              const [cut] = await runJobs(provider, { tool: 'image_to_3d', entry: entry('cutout'), ctx }, 'cutout', body, pollMs);
              cutoutId = cut!.id;
              const bytes = await provider.file(cut!.id, 'result', ctx.signal);
              source = { bytes: bytes.bytes, mime: 'image/png', jobId: cut!.id, label: cut!.id };
            }
            const quality = a.quality ?? 'standard';
            const engine = (a as { engine?: string }).engine;
            const body: Record<string, unknown> = { image_base64: dataUrl(source.bytes, source.mime), ...(engine === 'pixal3d' ? { engine } : { resolution: presets[quality] ?? '1024_cascade' }), ...(a.seed !== undefined ? { seed: a.seed } : {}), ...(a.name ? { name: a.name } : {}) };
            const [job] = await runJobs(provider, state, '3d', body, pollMs);
            emit(state, { job_id: job!.id, stage: 'exporting', message: 'Exporting the GLB' });
            const stem = slug(a.name ?? a.image.split('/').pop()!.replace(/\.[a-z0-9]+$/i, '').replace(/-cutout$/, ''), 'model');
            const files: MediaFile[] = [await save(ctx, outputDir, '3d', stem, await provider.export3d(job!.id, 'glb', ctx.signal), 'glb', { job_id: job!.id }, 'glb')];
            for (const fmt of a.formats ?? []) {
              emit(state, { job_id: job!.id, stage: 'exporting', message: `Exporting ${fmt.toUpperCase()}` });
              files.push(await save(ctx, outputDir, '3d', stem, await provider.export3d(job!.id, fmt, ctx.signal, (m) => emit(state, { job_id: job!.id, stage: 'exporting', message: m })), 'export', { job_id: job!.id }, fmt));
            }
            const meta: MediaResultMeta = { kind: '3d', tool: 'image_to_3d', settings: { image: a.image, quality, resolution: body.resolution, engine: engine ?? 'trellis2', seed: a.seed ?? 42, formats: ['glb', ...(a.formats ?? [])], ...(cutoutId ? { cutout_job: cutoutId } : {}) }, job_ids: [job!.id], files, metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            return result(meta, [`Saved the 3D model${cutoutId ? ' (cut out first)' : ''}:`, ...files.map(fileLine)]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* generate_sound */
  if (usable('sound')) {
    const e = entry('sound')!;
    const engines = (e.engines ?? []).filter((x) => x.state !== 'failed');
    const [minS, maxS] = limitPair(e.limits.seconds, [0.5, 30]);
    const formats = strings(e.limits.formats, ['wav', 'flac', 'mp3', 'ogg']) as [string, ...string[]];
    tools.push(
      defineTool({
        name: 'generate_sound',
        description: `Make a sound effect from a description (${engines.map((x) => x.label).join(' / ') || e.title}). Keep it short: UI/impact 0.5-2 s, actions 2-5 s, ambience 10-30 s.${stateNote('sound')}`,
        schema: z.object({
          prompt: z.string().min(2).max(600).describe('What it sounds like: source, material, action, space (e.g. "crunchy bite into a crisp biscuit, close mic")'),
          seconds: z.number().min(minS).max(maxS).optional().describe(`Length ${minS}-${maxS} s. Default 5`),
          ...(engines.length > 1 ? { engine: z.enum(engines.map((x) => x.id) as [string, ...string[]]).optional().describe(engines.map((x) => `${x.id}: ${x.label}${x.limits?.channels === 2 ? ' (stereo)' : ''}${typeof x.limits?.max_seconds === 'number' ? `, up to ${x.limits.max_seconds} s` : ''}`).join('; ')) } : {}),
          format: z.enum(formats).optional().describe('wav (default, lossless), mp3/ogg for the web or games'),
          variations: z.number().int().min(1).max(4).optional(),
          seed: z.number().int().min(0).optional(),
          negative_prompt: z.string().max(300).optional().describe('What to avoid, e.g. "music, voices"'),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { duration: 'seconds', length: 'seconds', count: 'variations' },
        summarize: (a) => `Generate a ${a.seconds ?? 5} s sound${(a as { engine?: string }).engine ? ` (${(a as { engine?: string }).engine})` : ''}: ${quote(a.prompt)}${waitNote('sound')}`,
        permission: permission('generate_sound'),
        async execute(a, ctx) {
          const engine = (a as { engine?: string }).engine;
          const state: RunState = { tool: 'generate_sound', entry: entry('sound'), ctx };
          try {
            const started = Date.now();
            // Each engine has its own cap (MOSS 30 s, Stable Audio 3 47 s); the schema allows the longest of them.
            const chosen = engines.find((x) => x.id === (engine ?? e.defaults?.engine)) ?? engines[0];
            const cap = typeof chosen?.limits?.max_seconds === 'number' ? chosen.limits.max_seconds : maxS;
            const body: Record<string, unknown> = { prompt: a.prompt, seconds: Math.min(a.seconds ?? 5, cap), variations: a.variations ?? 1, ...(engine ? { engine } : {}), ...(a.seed !== undefined ? { seed: a.seed } : {}), ...(a.negative_prompt ? { negative_prompt: a.negative_prompt } : {}), ...(a.name ? { name: a.name } : {}) };
            const jobs = await runJobs(provider, state, 'sound', body, pollMs);
            emit(state, { stage: 'downloading', message: 'Saving the audio' });
            const format = a.format ?? 'wav';
            const stem = slug(a.name ?? a.prompt, 'sound');
            const files: MediaFile[] = [];
            for (const job of jobs) {
              const bytes = format === 'wav' ? await provider.file(job.id, 'result', ctx.signal) : await provider.file(job.id, { audio: format }, ctx.signal);
              const duration = typeof job.metadata?.duration === 'number' ? job.metadata.duration : (a.seconds ?? 5);
              files.push(await save(ctx, outputDir, 'sound', stem, bytes, 'main', { job_id: job.id, duration }, format));
            }
            const meta: MediaResultMeta = { kind: 'sound', tool: 'generate_sound', prompt: a.prompt, settings: { seconds: a.seconds ?? 5, engine: engine ?? engines[0]?.id, format, variations: a.variations ?? 1, seed: a.seed }, job_ids: jobs.map((j) => j.id), files, metadata: mergeMetadata(jobs), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            return result(meta, [`Saved ${files.length} sound${files.length > 1 ? 's' : ''}:`, ...files.map(fileLine)]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* generate_music */
  if (usable('music')) {
    const e = entry('music')!;
    const engines = (e.engines ?? []).filter((x) => x.state !== 'failed');
    if (engines.length) {
      const ids = engines.map((x) => x.id) as [string, ...string[]];
      const fallback = ids.includes('ace') ? 'ace' : ids[0];
      const maxOf = (x: (typeof engines)[number]): number => (typeof x.limits?.max_seconds === 'number' ? x.limits.max_seconds : 270);
      const [minS] = limitPair(e.limits.seconds, [10, 600]);
      const maxS = Math.max(...engines.map(maxOf));
      const formats = strings(e.limits.formats, ['wav']) as [string, ...string[]];
      const licenseOf = (x: (typeof engines)[number]): MediaLicense => {
        const known = MUSIC_LICENSE[x.id];
        const commercial = x.commercial_use ?? known?.commercial_use ?? false;
        return { engine: x.id, name: x.licence ?? known?.name ?? 'unknown', commercial_use: commercial, note: x.license_note ?? known?.note ?? (commercial ? 'Songs may be used commercially.' : 'Not cleared for commercial use.') };
      };
      const engineLine = (x: (typeof engines)[number]): string => {
        const l = licenseOf(x);
        return `${x.id}: ${x.label}, up to ${maxOf(x)} s, ${l.commercial_use ? 'commercial use OK' : 'NON-COMMERCIAL (personal/research/education only)'}${x.limits?.lyrics_required ? ', needs lyrics unless instrumental' : ''}`;
      };
      tools.push(
        defineTool({
          name: 'generate_music',
          description: `Make a song (vocals and backing, or an instrumental) from a style description and lyrics. Engines: ${engines.map(engineLine).join('; ')}. Default ${fallback}. Write the lyrics yourself with section tags on their own lines ([Verse], [Chorus], [Bridge], [Outro]). Songs take minutes. For short sound effects use generate_sound. Saves under ${outputDir}/music/.${stateNote('music')}`,
          schema: z.object({
            prompt: z.string().max(1000).optional().describe('Style: genre, mood, tempo, instruments, voice (e.g. "upbeat synth-pop, bright pads, punchy drums, female vocal")'),
            lyrics: z.string().max(8000).optional().describe('The words to sing, with [Verse] / [Chorus] / [Bridge] tags on their own lines. Omit for an instrumental'),
            instrumental: z.boolean().optional().describe('true = no vocals'),
            ...(engines.length > 1 ? { engine: z.enum(ids).optional().describe(`Default ${fallback}. ${engines.map(engineLine).join('; ')}. Only pick a non-commercial engine when the user is fine with that`) } : {}),
            vocal: z.enum(['auto', 'female', 'male']).optional().describe('Lead voice, default auto'),
            voice_range: z.enum(['auto', 'soprano', 'alto', 'tenor', 'baritone', 'bass']).optional().describe('Singer range, default auto'),
            voice_tone: z.array(z.enum(['warm', 'bright', 'breathy', 'raspy', 'smooth', 'powerful', 'airy', 'husky', 'deep', 'gritty'])).max(3).optional().describe('Up to 3 tone words for the singer'),
            delivery: z.enum(['auto', 'belting', 'soft', 'crooning', 'rap', 'falsetto', 'operatic', 'spoken word']).optional().describe('How the lead sings, default auto'),
            harmony: z.enum(['auto', 'solo', 'harmonies', 'choir']).optional().describe('Backing vocals, default auto'),
            ...(canSing
              ? {
                  singer_voice: z.string().min(1).max(80).optional().describe("Sing it in a cloned voice of the user's voice library (id v... or its name; see list_voices). The song is made first, then sung again in that voice: both are saved. Adds a few minutes"),
                  voice_similarity: z.number().min(0).max(1).optional().describe(SING_SIMILARITY),
                  voice_pitch: singPitch().optional().describe(SING_PITCH),
                  voice_quality: z.enum(['fast', 'high']).optional().describe(SING_QUALITY),
                }
              : {}),
            seconds: z.number().min(minS).max(maxS).optional().describe(`Length ${minS}-${maxS} s; omit to let the lyrics decide`),
            bpm: z.number().int().min(40).max(220).optional(),
            key: z.string().max(24).optional().describe('e.g. "C major", "F# minor"'),
            time_signature: z.enum(['2/4', '3/4', '4/4', '6/8']).optional(),
            negative_prompt: z.string().max(300).optional().describe('What to avoid, e.g. "autotune, distortion"'),
            reference: z.string().optional().describe('Style reference: a workspace audio path or a finished sound/song job id (snd_..., mus_...)'),
            format: z.enum(formats).optional().describe(`${formats.join(', ')}; default wav`),
            variations: z.number().int().min(1).max(4).optional().describe('How many takes (1-4), default 1'),
            seed: z.number().int().min(0).optional(),
            name: z.string().max(60).optional().describe('Song title / file name'),
          }),
          risk: 'write',
          concurrencySafe: false,
          aliases: { style: 'prompt', tags: 'prompt', duration: 'seconds', length: 'seconds', count: 'variations', title: 'name', reference_audio: 'reference', voice: 'vocal', ...(canSing ? { singer: 'singer_voice', library_voice: 'singer_voice' } : {}) },
          summarize: (a) => {
            const engine = (a as { engine?: string }).engine ?? fallback;
            const what = a.instrumental ? 'an instrumental' : 'a song';
            const sung = (a as { singer_voice?: string }).singer_voice;
            return `Generate ${a.variations && a.variations > 1 ? `${a.variations} takes of ${what}` : what}${a.seconds ? ` (${a.seconds} s)` : ''} with ${engine}${sung && !a.instrumental ? `, then sing it as ${sung}` : ''}: ${quote(a.prompt || a.lyrics || a.name || '')}${waitNote('music')}`;
          },
          permission: permission('generate_music'),
          async execute(a, ctx) {
            const engineId = (a as { engine?: string }).engine ?? fallback;
            const engine = engines.find((x) => x.id === engineId);
            if (!engine) return { isError: true, content: `Unknown music engine ${engineId}: use ${ids.join(' or ')}.` };
            const prompt = (a.prompt ?? '').trim();
            const lyrics = a.instrumental ? '' : (a.lyrics ?? '').trim();
            if (prompt.length < 2 && lyrics.length < 2) return { isError: true, content: 'Give the song a style (prompt) or write some lyrics.' };
            if (engine.limits?.lyrics_required && !a.instrumental && lyrics.length < 2) return { isError: true, content: `${engine.label} only sings lyrics it is given: write lyrics, set instrumental: true, or use ${ids.find((x) => x !== engine.id) ?? 'another engine'}.` };
            if (a.seconds !== undefined && a.seconds > maxOf(engine)) return { isError: true, content: `${engine.label} makes songs of at most ${maxOf(engine)} s.` };
            const license = licenseOf(engine);
            const state: RunState = { tool: 'generate_music', entry: e, ctx };
            const sing = a as { singer_voice?: string; voice_similarity?: number; voice_pitch?: 'auto' | number; voice_quality?: 'fast' | 'high' };
            if (sing.singer_voice && a.instrumental) return { isError: true, content: 'An instrumental has no vocals to sing in another voice: drop singer_voice, or make a song with lyrics.' };
            try {
              const started = Date.now();
              // Check the singer before minutes of song-making: it must be a cloned voice of the user's library.
              const voice = sing.singer_voice ? await singer(sing.singer_voice, ctx.signal) : null;
              const body: Record<string, unknown> = {
                engine: engine.id,
                prompt,
                ...(a.instrumental ? { instrumental: true } : { lyrics }),
                vocal: a.vocal ?? 'auto',
                ...(!a.instrumental && a.voice_range && a.voice_range !== 'auto' ? { voice_range: a.voice_range } : {}),
                ...(!a.instrumental && a.voice_tone?.length ? { voice_tone: a.voice_tone } : {}),
                ...(!a.instrumental && a.delivery && a.delivery !== 'auto' ? { delivery: a.delivery } : {}),
                ...(!a.instrumental && a.harmony && a.harmony !== 'auto' ? { harmony: a.harmony } : {}),
                variations: a.variations ?? 1,
                ...(a.seconds !== undefined ? { seconds: a.seconds } : {}),
                ...(a.seed !== undefined ? { seed: a.seed } : {}),
                ...(a.bpm !== undefined ? { bpm: a.bpm } : {}),
                ...(a.key ? { key: a.key } : {}),
                ...(a.time_signature ? { time_signature: a.time_signature } : {}),
                ...(a.negative_prompt ? { negative_prompt: a.negative_prompt } : {}),
                ...(a.name ? { name: a.name } : {}),
              };
              if (a.reference) {
                const ref = a.reference.trim();
                if (/^(snd|mus)_[A-Za-z0-9]{8,40}$/.test(ref)) body.reference_job_id = ref;
                else body.reference_audio = await loadAudio(ctx, ref);
              }
              const jobs = await runJobs(provider, state, 'music', body, pollMs);
              emit(state, { stage: 'downloading', message: 'Saving the songs' });
              const format = a.format ?? 'wav';
              const stem = slug(a.name ?? (prompt || lyrics), 'song');
              const files: MediaFile[] = [];
              for (const job of jobs) {
                const bytes = format === 'wav' ? await provider.file(job.id, 'result', ctx.signal) : await provider.file(job.id, { audio: format }, ctx.signal);
                const duration = typeof job.metadata?.duration === 'number' ? job.metadata.duration : a.seconds;
                files.push(await save(ctx, outputDir, 'music', stem, bytes, 'main', { job_id: job.id, ...(duration ? { duration } : {}) }, format));
              }
              // Each take sung again in the library voice. A take that cannot be sung keeps its song and says why.
              const sung: MediaFile[] = [];
              const sungJobs: MediaJob[] = [];
              const singProblems: string[] = [];
              if (voice) {
                for (const job of jobs) {
                  try {
                    const done = await singAgain(state, job.id, voice, { similarity: sing.voice_similarity, pitch: sing.voice_pitch, quality: sing.voice_quality }, `${stem}-${slug(voice.name, 'voice')}`, format);
                    sung.push(done.file);
                    sungJobs.push(done.job);
                  } catch (error) {
                    if (ctx.signal.aborted || isAbortError(error)) throw error;
                    singProblems.push(`${job.id}: ${error instanceof Error ? error.message : String(error)}`);
                  }
                }
              }
              const meta: MediaResultMeta = {
                kind: 'music',
                tool: 'generate_music',
                prompt: prompt || lyrics.split('\n').find((l) => l && !l.startsWith('[')) || a.name || 'song',
                settings: {
                  engine: engine.id, instrumental: !!a.instrumental, vocal: a.vocal ?? 'auto', seconds: a.seconds ?? null, format, variations: a.variations ?? 1, seed: a.seed, ...(lyrics ? { lyrics } : {}), ...(a.reference ? { reference: a.reference } : {}),
                  ...(voice ? { singer_voice: voice.id, singer_voice_name: voice.name, voice_similarity: sing.voice_similarity ?? 0.7, voice_pitch: sing.voice_pitch ?? 'auto', voice_quality: sing.voice_quality ?? 'high' } : {}),
                },
                job_ids: [...jobs.map((j) => j.id), ...sungJobs.map((j) => j.id)],
                files: [...sung, ...files],
                metadata: mergeMetadata(jobs),
                elapsed_s: Math.round((Date.now() - started) / 100) / 10,
                license,
              };
              const licenceLine = license.commercial_use
                ? `Licence (${engine.label}): ${license.note}`
                : `Licence (${engine.label}): NOT for commercial use. ${license.note} Tell the user this.`;
              const lines = [`Saved ${files.length} song${files.length > 1 ? 's' : ''} (${engine.label}):`, ...files.map(fileLine)];
              if (sung.length) lines.push(`Sung again by ${voice!.name} (voice ${voice!.id}):`, ...sung.map(fileLine));
              if (singProblems.length) lines.push(`Could not sing ${singProblems.length === jobs.length ? 'it' : 'every take'} in ${voice!.name}: ${singProblems.join('; ')}. The original song${files.length > 1 ? 's are' : ' is'} saved; voice_swap can try again.`);
              lines.push(licenceLine);
              if (voice) lines.push('Only use voices the user has the right to use.');
              return result(meta, lines);
            } catch (error) {
              return failure(error);
            }
          },
        }),
      );
    }
  }

  /* voice_swap: a finished song sung again in a cloned voice of the user's library */
  if (canSing) {
    const e = musicEntry!;
    const formats = strings(e.limits.formats, ['wav']) as [string, ...string[]];
    tools.push(
      defineTool({
        name: 'voice_swap',
        description: `Sing a finished song again in a cloned voice of the user's voice library: the vocals are separated, sung in that voice and mixed back over the backing. Takes the song's job id (mus_..., shown next to each song generate_music saved). The new song keeps the first one's licence; only use voices the user has the right to use. Saves under ${outputDir}/music/.`,
        schema: z.object({
          song: z.string().min(1).max(60).describe('Job id of a finished song (mus_...)'),
          voice: z.string().min(1).max(80).describe("A cloned voice of the user's voice library: its id (v...) or its name. See list_voices"),
          similarity: z.number().min(0).max(1).optional().describe(SING_SIMILARITY),
          pitch: singPitch().optional().describe(SING_PITCH),
          quality: z.enum(['fast', 'high']).optional().describe(SING_QUALITY),
          format: z.enum(formats).optional().describe(`${formats.join(', ')}; default wav`),
          name: z.string().max(60).optional().describe('File name'),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { job_id: 'song', song_id: 'song', song_job_id: 'song', singer_voice: 'voice', voice_id: 'voice', singer: 'voice' },
        summarize: (a) => `Sing ${a.song} again as ${a.voice}${a.quality === 'fast' ? ' (fast)' : ''}${waitNote('music', 60)}`,
        permission: permission('voice_swap'),
        async execute(a, ctx) {
          const song = a.song.trim();
          if (!/^mus_[A-Za-z0-9]{8,40}$/.test(song)) return { isError: true, content: `voice_swap needs the job id of a finished song (mus_...), not "${song}". The generate_music result names the job id of each song it saved.` };
          const state: RunState = { tool: 'voice_swap', entry: e, ctx };
          try {
            const started = Date.now();
            const voice = await singer(a.voice, ctx.signal);
            const format = a.format ?? 'wav';
            const { job, file } = await singAgain(state, song, voice, { similarity: a.similarity, pitch: a.pitch, quality: a.quality }, slug(a.name ?? `${song.slice(4, 12)} ${voice.name}`, 'song'), format);
            const license = swapLicense(job);
            const meta: MediaResultMeta = {
              kind: 'music',
              tool: 'voice_swap',
              prompt: `${typeof job.params?.prompt === 'string' && job.params.prompt ? job.params.prompt : song}, sung by ${voice.name}`,
              settings: { song, singer_voice: voice.id, singer_voice_name: voice.name, similarity: a.similarity ?? 0.7, pitch: a.pitch ?? 'auto', quality: a.quality ?? 'high', format },
              job_ids: [job.id],
              files: [file],
              metadata: mergeMetadata([job]),
              elapsed_s: Math.round((Date.now() - started) / 100) / 10,
              license,
            };
            return result(meta, [`Saved the song sung by ${voice.name}:`, fileLine(file), `Licence: ${license.note}${license.commercial_use ? '' : ' Tell the user this.'}`]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* generate_speech */
  if (usable('voice')) {
    const e = entry('voice')!;
    const formats = strings(e.limits.formats, ['mp3', 'wav', 'opus', 'aac', 'flac']) as [string, ...string[]];
    const voices = (e.voices ?? []).slice(0, 25);
    const library = voiceDir.available;
    tools.push(
      defineTool({
        name: 'generate_speech',
        description: `Read text aloud (text to speech). Voices include ${voices.slice(0, 8).join(', ') || 'af_heart'} (af_/am_ = US female/male, bf_/bm_ = UK)${library ? ", and the user's own voice library (cloned voices and blends, by id or name: call list_voices)" : ''}.${stateNote('voice')}`,
        schema: z.object({
          text: z.string().min(1).max(4096).describe('What to say. Punctuation shapes the delivery'),
          voice: z.string().max(80).optional().describe(library ? 'A built-in voice id (default af_heart) or a voice of the user\'s library by id (v.../b...) or name' : 'Voice id, default af_heart'),
          format: z.enum(formats).optional().describe('mp3 (default), wav for editing'),
          speed: z.number().min(0.25).max(4).optional().describe('1 = normal'),
          engine: z.enum(SPEECH_ENGINES).optional().describe('kokoro = fast (default for built-in voices); chatterbox = expressive, and the default for a cloned voice; chatterbox_mtl = 23 languages; cosyvoice; indextts = cloned voices only, NON-COMMERCIAL. Omit unless the user asks'),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { input: 'text', response_format: 'format', voice_id: 'voice' },
        summarize: (a) => `Speak ${quote(a.text)} as ${a.voice ?? 'af_heart'}${waitNote('voice')}`,
        permission: permission('generate_speech'),
        async execute(a, ctx) {
          const state: RunState = { tool: 'generate_speech', entry: entry('voice'), ctx };
          try {
            const started = Date.now();
            const format = a.format ?? 'mp3';
            // A name ("Grandad") becomes the library voice's id; a built-in id goes as it is.
            const voice = a.voice?.trim() ? await voiceDir.resolve(a.voice, ctx.signal) : { id: 'af_heart', name: 'af_heart', type: 'builtin' as const };
            if (voice.type === 'clone' && a.engine === 'kokoro') return { isError: true, content: `${voice.name} is a cloned voice: Kokoro cannot speak it. Leave engine out (chatterbox speaks it) or pick chatterbox_mtl, cosyvoice or indextts.` };
            if (voice.type !== 'clone' && a.engine === 'indextts') return { isError: true, content: 'IndexTTS-2 speaks only cloned voices: pick a cloned voice of the library (list_voices), or another engine.' };
            if (voice.type === 'blend' && a.engine && a.engine !== 'kokoro') return { isError: true, content: `${voice.name} is a blend of Kokoro voices: leave engine out or use kokoro.` };
            emit(state, { stage: 'running', message: e.state === 'ready' ? `Speaking as ${voice.name}` : `Loading the voice model, ${formatWait(e.wait_s)}` });
            const audio = await provider.speech({ input: a.text, voice: voice.id, response_format: format, ...(a.speed ? { speed: a.speed } : {}), ...(a.engine ? { engine: a.engine } : {}) }, ctx.signal);
            const file = await save(ctx, outputDir, 'speech', slug(a.name ?? a.text, 'speech'), { ...audio, mime: SPEECH_MIME[format] ?? audio.mime }, 'main', {}, format);
            const engine = a.engine ?? (voice.type === 'clone' ? 'chatterbox' : 'kokoro');
            const meta: MediaResultMeta = { kind: 'speech', tool: 'generate_speech', prompt: a.text, settings: { voice: voice.id, ...(voice.type !== 'builtin' ? { voice_name: voice.name, voice_type: voice.type } : {}), format, speed: a.speed ?? 1, engine }, job_ids: [], files: [file], elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            return result(meta, [`Saved the speech${voice.type !== 'builtin' ? ` (voice ${voice.name})` : ''}:`, fileLine(file)]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* list_voices */
  if (usable('voice') && voiceDir.available) {
    tools.push(
      defineTool({
        name: 'list_voices',
        description: `List the voices speech can use: the user's own voice library (cloned voices and blends, with ids and names) and the built-in voices by language${canSing ? '. Cloned voices can also sing songs (generate_music singer_voice, voice_swap)' : ''}.`,
        schema: z.object({
          show: z.enum(['all', 'library', 'builtin']).optional().describe('library = only the user\'s voices; builtin = only the built-in ones. Default all'),
          language: z.string().max(40).optional().describe('Only built-in voices of this language, e.g. "English", "French"'),
        }),
        risk: 'read',
        summarize: (a) => `List ${a.show === 'library' ? 'the voice library' : a.show === 'builtin' ? 'built-in voices' : 'voices'}${a.language ? ` (${a.language})` : ''}`,
        async execute(a, ctx) {
          try {
            const listing = await voiceDir.list(ctx.signal, true);
            if (!listing) return { isError: true, content: 'This server cannot list voices.' };
            return { content: describeVoices(listing, { show: a.show, language: a.language, canSing }), meta: { voices: { library: listing.library ?? [], builtin: listing.data.length } } };
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* generate_video */
  if (usable('video')) {
    const e = entry('video')!;
    const [minS, maxS] = limitPair(e.limits.seconds, [1, 5]);
    const resolutions = strings(e.limits.resolutions, ['480p', '720p']) as [string, ...string[]];
    const aspects = strings(e.limits.aspects, ['auto', '16:9', '9:16', '1:1', '4:3', '3:4']) as [string, ...string[]];
    const runFactor = (r?: string, q?: string, s?: number): number => (r === '720p' ? 2.2 : 1) * (q === 'fast' ? 0.55 : 1) * ((s ?? maxS) / maxS);
    tools.push(
      defineTool({
        name: 'generate_video',
        description: `Make a short video clip (up to ${maxS} s, 16 fps) with ${e.title}: from text, from a start picture (image), from keyframes, or featuring reference pictures. Slow: draft at 480p/fast first.${stateNote('video')}`,
        schema: z.object({
          prompt: z.string().min(2).max(2000).describe('What happens: subject, action, camera move, style'),
          image: z.string().optional().describe('Start frame: workspace path or job id (image-to-video)'),
          keyframes: z.array(z.object({ image: z.string(), position: z.union([z.enum(['start', 'middle', 'end']), z.number().min(0).max(1)]) })).max(5).optional().describe('Pictures pinned to points in the clip'),
          references: z.array(z.object({ image: z.string(), role: z.enum(['subject', 'object', 'scene']).optional() })).max(3).optional().describe('Pictures of things the clip should feature'),
          aspect: z.enum(aspects).optional().describe('auto follows the first picture; 16:9 landscape, 9:16 phone'),
          resolution: z.enum(resolutions).optional().describe('480p (default, drafts) or 720p (finals, ~2x slower)'),
          seconds: z.number().min(minS).max(maxS).optional().describe(`Length ${minS}-${maxS} s, default ${maxS}`),
          quality: z.enum(['fast', 'quality']).optional().describe('fast = 4 steps (drafts), quality = 8 steps (default)'),
          seed: z.number().int().min(0).optional(),
          negative_prompt: z.string().max(600).optional(),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { duration: 'seconds', start_image: 'image', first_frame: 'image' },
        summarize: (a) => `Generate a ${a.seconds ?? maxS} s ${a.resolution ?? '480p'} video${a.image ? ` from ${a.image}` : ''}: ${quote(a.prompt)}${waitNote('video', e.run_s * runFactor(a.resolution, a.quality, a.seconds))}`,
        permission: permission('generate_video'),
        async execute(a, ctx) {
          const state: RunState = { tool: 'generate_video', entry: entry('video'), ctx };
          try {
            const started = Date.now();
            const pic = async (ref: string): Promise<string> => {
              const l = await loadImage(provider, ctx, ref);
              return dataUrl(l.bytes, l.mime);
            };
            const body: Record<string, unknown> = {
              prompt: a.prompt,
              resolution: a.resolution ?? '480p',
              aspect: a.aspect ?? 'auto',
              seconds: a.seconds ?? maxS,
              quality: a.quality ?? 'quality',
              ...(a.seed !== undefined ? { seed: a.seed } : {}),
              ...(a.negative_prompt ? { negative_prompt: a.negative_prompt } : {}),
              ...(a.name ? { name: a.name } : {}),
            };
            if (a.image) body.image = await pic(a.image);
            if (a.keyframes?.length) body.keyframes = await Promise.all(a.keyframes.map(async (k) => ({ image: await pic(k.image), position: k.position })));
            if (a.references?.length) body.references = await Promise.all(a.references.map(async (r) => ({ image: await pic(r.image), role: r.role ?? 'subject' })));
            const [job] = await runJobs(provider, state, 'video', body, pollMs);
            emit(state, { job_id: job!.id, stage: 'downloading', message: 'Saving the clip' });
            const stem = slug(a.name ?? a.prompt, 'video');
            const duration = typeof job!.metadata?.duration === 'number' ? job!.metadata.duration : (a.seconds ?? maxS);
            const files: MediaFile[] = [await save(ctx, outputDir, 'video', stem, await provider.file(job!.id, 'result', ctx.signal), 'main', { job_id: job!.id, duration }, 'mp4')];
            try {
              files.push(await save(ctx, outputDir, 'video', `${stem}-poster`, await provider.file(job!.id, 'poster', ctx.signal), 'poster', { job_id: job!.id }, 'jpg'));
            } catch (error) {
              if (isAbortError(error)) throw error;
            }
            const mode = a.references?.length ? 'references' : a.keyframes?.length ? 'keyframes' : a.image ? 'image' : 'text';
            const meta: MediaResultMeta = { kind: 'video', tool: 'generate_video', prompt: a.prompt, settings: { mode, resolution: body.resolution, aspect: body.aspect, seconds: body.seconds, quality: body.quality, seed: a.seed }, job_ids: [job!.id], files, metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10 };
            return result(meta, ['Saved the video:', ...files.map(fileLine)]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* add_sound_to_video: Foley, a finished clip gets a soundtrack as a new clip next to it */
  // Needs the sound engines now, and the video scope (the clip is a video job of the caller's).
  if (usable('sound') && caps.generators.some((g) => g.kind === 'video' && g.allowed) && provider.addSound) {
    const addSound = provider.addSound.bind(provider);
    tools.push(
      defineTool({
        name: 'add_sound_to_video',
        description: `Give a finished, silent video clip sound (Foley): the server looks at the clip, proposes sound cues (a background bed plus sounds for what visibly happens), makes them with its sound engines and mixes them under the picture. The result is a new clip; the original is not changed. Takes the video's job id (vid_..., shown next to each clip generate_video saved). Leave cues out to use the proposed ones, or give your own. Saves under ${outputDir}/video/.`,
        schema: z.object({
          video: z.string().min(1).max(60).describe('Job id of a finished video (vid_...)'),
          cues: z.array(z.object({
            description: z.string().min(2).max(300).describe('The sound itself in plain words: what makes it, the material, near or far'),
            start: z.number().min(0).describe('Seconds from the start of the clip'),
            end: z.number().min(0).describe('Seconds; after start, inside the clip'),
            engine: z.enum(['moss', 'sa3', 'ace']).optional().describe('moss = long ambience (up to 30 s), sa3 = short sound, ace = one instrumental score; default by length'),
            gain_db: z.number().min(-30).max(12).optional().describe('Level in the mix, default -6'),
          })).max(12).optional().describe('Your own cue sheet. Omit to let the server look at the clip and propose one'),
          name: z.string().max(60).optional().describe('Name of the new clip'),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { job_id: 'video', video_id: 'video', clip: 'video', sounds: 'cues' },
        summarize: (a) => `Add sound to ${a.video}${a.cues?.length ? ` (${a.cues.length} cue${a.cues.length === 1 ? '' : 's'})` : ' (proposed cues)'}${waitNote('sound', 35)}`,
        permission: permission('add_sound_to_video'),
        async execute(a, ctx) {
          const video = a.video.trim();
          if (!/^vid_[A-Za-z0-9]{8,40}$/.test(video)) return { isError: true, content: `add_sound_to_video needs the job id of a finished video (vid_...), not "${video}". The generate_video result names the job id of each clip it saved.` };
          const state: RunState = { tool: 'add_sound_to_video', entry: entry('sound'), ctx };
          try {
            const started = Date.now();
            const body = { video, ...(a.cues?.length ? { cues: a.cues } : {}), ...(a.name ? { name: a.name } : {}) };
            const [job] = await runJobs(provider, state, 'video', body, pollMs, (signal) => addSound(body, signal));
            emit(state, { job_id: job!.id, stage: 'downloading', message: 'Saving the clip with sound' });
            const stem = slug(a.name ?? `${video.slice(4, 12)} sound`, 'video');
            const duration = typeof job!.metadata?.duration === 'number' ? job!.metadata.duration : undefined;
            const file = await save(ctx, outputDir, 'video', stem, await provider.file(job!.id, 'result', ctx.signal), 'main', { job_id: job!.id, ...(duration ? { duration } : {}) }, 'mp4');
            const sheet = (job!.params?.foley as { cues?: { description: string; start: number; end: number; enabled?: boolean }[]; saw?: string | null } | undefined) ?? {};
            const made = (sheet.cues ?? []).filter((cue) => cue.enabled !== false);
            const meta: MediaResultMeta = {
              kind: 'video', tool: 'add_sound_to_video', prompt: made.map((cue) => cue.description).join('; ') || `Sound for ${video}`,
              settings: { video, cues: made.map((cue) => ({ description: cue.description, start: cue.start, end: cue.end })) },
              job_ids: [job!.id], files: [file], metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10,
            };
            return result(meta, [
              `Saved the clip with sound (a new clip, job ${job!.id}; ${video} is unchanged):`, fileLine(file),
              ...(sheet.saw ? [`What the server saw: ${sheet.saw}`] : []),
              ...made.map((cue) => `- ${cue.start}-${cue.end} s: ${cue.description}`),
            ]);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* render_scene: Blender + Cycles on the GPUs, split over up to `max_gpus` cards */
  if (usable('render')) {
    const e = entry('render')!;
    const maxGpus = Math.max(1, Number(e.limits.max_gpus ?? e.gpus ?? 1));
    const maxFrames = Number(e.limits.max_frames ?? 2400);
    const scripts = e.limits.scripts !== false;
    const defaultGpus = Math.max(1, Math.min(maxGpus, Number(e.defaults.gpus ?? 1)));
    tools.push(
      defineTool({
        name: 'render_scene',
        description: `Render a 3D scene with Blender + Cycles on the server's GPUs (${e.title}; up to ${maxGpus} GPU${maxGpus === 1 ? '' : 's'} at once). Give the scene as ${scripts ? 'a Python (bpy) script that builds it (script, or script_file in the workspace) and/or ' : ''}a .blend file in the workspace (blend_file; pack textures into it). The script runs headless in a sandbox with no network: build objects, materials, lights and a camera (set scene.camera), keyframe for animation; do not render or save in it. mode "still" renders one picture, "animation" renders frame_start..frame_end into an MP4 plus a zip of PNG frames. More gpus = faster (animations split by frames, stills by strips). Check a scene first with preview: true (16 samples, half size, seconds), look at the picture, fix the script, then render for real.${stateNote('render')}`,
        schema: z.object({
          ...(scripts ? { script: z.string().max(200000).optional().describe('Python (bpy) that builds the scene; runs in Blender 4.2 after the .blend (if any) is opened'), script_file: z.string().optional().describe('Workspace path of a .py file to use as the script') } : {}),
          blend_file: z.string().optional().describe('Workspace path of a .blend file (uncompressed, textures packed)'),
          mode: z.enum(['still', 'animation']).optional().describe('still (default): one picture; animation: frames to an MP4'),
          format: z.enum(['png', 'jpg', 'exr', 'mp4']).optional().describe('still: png (default), jpg, exr; animation: mp4 (default), png, exr (frames in a zip)'),
          frame: z.number().int().min(0).optional().describe('Frame of a still (default: the scene\'s current frame)'),
          frame_start: z.number().int().min(0).optional(),
          frame_end: z.number().int().min(0).optional().describe(`Animation: at most ${maxFrames} frames (default: the scene's range)`),
          frame_step: z.number().int().min(1).max(1000).optional(),
          width: z.number().int().min(16).max(8192).optional().describe('Pixels (default: the scene\'s, else 1920)'),
          height: z.number().int().min(16).max(8192).optional().describe('Pixels (default: the scene\'s, else 1080)'),
          samples: z.number().int().min(1).max(8192).optional().describe('Cycles samples (default: the scene\'s, else 128; denoised, so 64-256 is usually enough)'),
          fps: z.number().int().min(1).max(120).optional().describe('MP4 frame rate (default: the scene\'s)'),
          gpus: z.number().int().min(1).max(maxGpus).optional().describe(`GPUs to split over, 1-${maxGpus} (default ${defaultGpus} for an animation, 1 for a still)`),
          transparent: z.boolean().optional().describe('Transparent background (png/exr)'),
          denoise: z.boolean().optional(),
          preview: z.boolean().optional().describe('Quick check: 16 samples, half size, one frame, one GPU'),
          seed: z.number().int().min(0).optional(),
          name: z.string().max(60).optional(),
        }),
        risk: 'write',
        concurrencySafe: false,
        aliases: { python: 'script', code: 'script', blend: 'blend_file', start: 'frame_start', end: 'frame_end', resolution_x: 'width', resolution_y: 'height' },
        summarize: (a) => `Render ${a.preview ? 'a preview of ' : ''}${a.mode === 'animation' ? `an animation${a.frame_start !== undefined && a.frame_end !== undefined ? ` (frames ${a.frame_start}-${a.frame_end})` : ''}` : 'a still'} with Blender Cycles on ${a.preview ? 1 : (a.gpus ?? (a.mode === 'animation' ? defaultGpus : 1))} GPU${(a.gpus ?? 1) > 1 ? 's' : ''}${a.blend_file ? ` from ${a.blend_file}` : ''}`,
        permission: permission('render_scene'),
        async execute(a, ctx) {
          const state: RunState = { tool: 'render_scene', entry: entry('render'), ctx };
          try {
            const started = Date.now();
            const args = a as typeof a & { script?: string; script_file?: string };
            let script = args.script;
            if (!script && args.script_file) {
              try {
                script = new TextDecoder().decode(await ctx.env.readFile(ctx.env.resolve(args.script_file)));
              } catch {
                throw new MediaError(`Cannot read the script ${args.script_file}: no such file in the workspace`);
              }
            }
            const body: Record<string, unknown> = {};
            if (script) body.script = script;
            if (a.blend_file) {
              let bytes: Uint8Array;
              try {
                bytes = await ctx.env.readFile(ctx.env.resolve(a.blend_file));
              } catch {
                throw new MediaError(`Cannot read ${a.blend_file}: no such file in the workspace`);
              }
              if (bytes.length > 256 * 1024 * 1024) throw new MediaError(`${a.blend_file} is larger than 256 MiB`);
              body.blend = toBase64(bytes);
            }
            if (!body.script && !body.blend) throw new MediaError('Give the scene: a script (Python that builds it), script_file, or blend_file');
            for (const key of ['mode', 'format', 'frame', 'frame_start', 'frame_end', 'frame_step', 'width', 'height', 'samples', 'fps', 'gpus', 'transparent', 'denoise', 'preview', 'seed', 'name'] as const) {
              if (a[key] !== undefined) body[key] = a[key];
            }
            const [job] = await runJobs(provider, state, 'render', body, pollMs);
            emit(state, { job_id: job!.id, stage: 'downloading', message: 'Saving the render' });
            const meta = job!.metadata ?? {};
            const stem = slug(a.name ?? (a.mode === 'animation' ? 'render-animation' : 'render'), 'render');
            const files: MediaFile[] = [];
            const fetch = async (name: string, role: MediaFile['role'], ext: string, suffix = ''): Promise<void> => {
              try {
                files.push(await save(ctx, outputDir, 'render', `${stem}${suffix}`, await provider.file(job!.id, { name }, ctx.signal), role, { job_id: job!.id }, ext));
              } catch (error) {
                if (isAbortError(error)) throw error;
              }
            };
            const outputs = job!.outputs ?? job!.files?.map((f) => f.name) ?? [];
            const has = (name: string): boolean => !outputs.length || outputs.includes(name);
            const images: { mimeType: string; data: string }[] = [];
            if (meta.mode === 'animation' || a.mode === 'animation') {
              if (has('video.mp4') && (a.format ?? 'mp4') === 'mp4') await fetch('video.mp4', 'main', 'mp4');
              await fetch('frames.zip', files.length ? 'extra' : 'main', 'zip', '-frames');
              await fetch('poster.jpg', 'poster', 'jpg', '-poster');
            } else {
              const ext = a.format === 'jpg' || a.format === 'exr' ? a.format : 'png';
              await fetch(`image.${ext}`, 'main', ext);
              const main = files[0];
              if (attach && main && ext !== 'exr') {
                const bytes = await ctx.env.readFile(main.abs_path ?? ctx.env.resolve(main.path)).catch(() => null);
                if (bytes && bytes.length < 8 * 1024 * 1024) images.push({ mimeType: ext === 'jpg' ? 'image/jpeg' : 'image/png', data: toBase64(bytes) });
              }
            }
            if (!files.length) throw new MediaError(`The render ${job!.id} finished but none of its files could be fetched`);
            const used = Array.isArray(meta.gpus_used) ? (meta.gpus_used as number[]) : [];
            const result_meta: MediaResultMeta = {
              kind: 'render', tool: 'render_scene', prompt: a.name ?? (a.blend_file ?? 'Blender scene'),
              settings: { mode: meta.mode ?? a.mode ?? 'still', width: meta.width, height: meta.height, samples: meta.samples, frames: meta.frames, gpus: meta.gpus ?? a.gpus, preview: a.preview ?? false },
              job_ids: [job!.id], files, metadata: mergeMetadata([job!]), elapsed_s: Math.round((Date.now() - started) / 100) / 10,
            };
            const lines = [
              `Rendered ${meta.mode === 'animation' ? `${meta.frames ?? '?'} frames` : 'the picture'} at ${meta.width ?? '?'}x${meta.height ?? '?'}, ${meta.samples ?? '?'} samples, in ${meta.elapsed_seconds ?? result_meta.elapsed_s} s on ${used.length ? `GPU${used.length > 1 ? 's' : ''} ${used.join(', ')}` : `${meta.gpus ?? 1} GPU(s)`}. Saved:`,
              ...files.map(fileLine),
            ];
            return result(result_meta, lines, images);
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  /* decide: OpenJev, a small encoder, not a generator; no files, so no result card */
  if (usable('decisions') && provider.decide) {
    const decide = provider.decide.bind(provider);
    const e = entry('decisions')!;
    const maxQuestions = typeof e.limits.max_questions === 'number' ? e.limits.max_questions : 32;
    const question = z.object({
      type: z.enum(['noul', 'choice', 'score']).describe('noul = yes/no (answer is P(yes)); choice = pick one option; score = a level on an ordered scale'),
      instructions: z.string().min(1).max(2000).describe('The question, plainly worded'),
      criteria: z.union([z.record(z.string(), z.string().nullable()), z.array(z.string())]).optional().describe('choice: {"option": "what it means"}; score: ["lowest level", ..., "highest"] (2-10); noul: optional {"true": "...", "false": "..."}'),
    });
    tools.push(
      defineTool({
        name: 'decide',
        description: `Answer typed questions about a text in about 0.1 s with the server's OpenJev encoder (${e.title}): yes/no, pick-one and score, each with a probability. A small classifier, not an LLM: good for routing, triage, tagging, moderation and safety checks over many items; weak at reasoning, arithmetic and facts it is not shown. Up to ${maxQuestions} questions per call; it reads about the first 1,000 tokens of the text.${stateNote('decisions')}`,
        schema: z.object({
          state: z.string().min(1).max(20000).describe('The text to judge (a message, ticket, command, page...)'),
          questions: z.record(z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/), question).describe('Named questions, e.g. {"is_billing": {"type": "noul", "instructions": "Is this about a charge?"}}'),
        }),
        risk: 'read',
        summarize: (a) => `Decide ${Object.keys(a.questions ?? {}).join(', ') || 'questions'} about ${quote(a.state)}`,
        async execute(a, ctx) {
          const names = Object.keys(a.questions);
          if (names.length === 0) return { isError: true, content: 'Ask at least one question.' };
          if (names.length > maxQuestions) return { isError: true, content: `At most ${maxQuestions} questions per call.` };
          try {
            const answer = await decide({ state: a.state, questions: a.questions }, ctx.signal);
            return { content: describeDecisions(answer), meta: { decisions: answer } };
          } catch (error) {
            return failure(error);
          }
        },
      }),
    );
  }

  return tools;
}

/** The answers of `decide` as short lines a model reads well. */
export function describeDecisions(answer: DecisionsAnswer): string {
  const pct = (p: number): string => `${Math.round(p * 100)}%`;
  const lines = Object.entries(answer.answers).map(([name, a]) => {
    if (a.type === 'noul') return `- ${name}: ${a.noul >= 0.5 ? 'yes' : 'no'} (P(yes) ${pct(a.noul)})`;
    if (a.type === 'choice') {
      const ranked = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, v]) => `${k} ${pct(v)}`).join(', ');
      return `- ${name}: ${a.choice} (confidence ${pct(a.confidence)}; ${ranked})`;
    }
    const levels = Object.keys(a.legend).length;
    const top = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1])[0];
    const label = top ? String(a.legend[top[0]] ?? top[0]) : '';
    return `- ${name}: ${a.score.toFixed(2)} on 0..${levels - 1} (most likely "${label}"; confidence ${pct(a.confidence)})`;
  });
  return `${answer.model} answered:\n${lines.join('\n')}`;
}

function fitDims(size: { width: number; height: number }): { width: number; height: number } {
  const scale = Math.min(1, 1536 / Math.max(size.width, size.height));
  const round16 = (n: number): number => Math.max(256, Math.min(1536, Math.round((n * scale) / 16) * 16));
  return { width: round16(size.width), height: round16(size.height) };
}

/** Kinds a result card can show, from a tool name. */
export const MEDIA_RESULT_KIND: Record<Exclude<MediaToolName, 'list_media_capabilities' | 'list_voices'>, MediaResultKind> = {
  generate_image: 'image',
  edit_image: 'image',
  remove_background: 'cutout',
  upscale_image: 'image',
  image_to_3d: '3d',
  generate_sound: 'sound',
  generate_music: 'music',
  generate_speech: 'speech',
  generate_video: 'video',
  voice_swap: 'music',
  add_sound_to_video: 'video',
  render_scene: 'render',
};

/**
 * Ask the server what it has and build the tools for it. No tools (and `capabilities: null`) when the server has no
 * capabilities route, the key has no generator scope, or nothing usable is installed.
 */
export async function loadMediaTools(provider: MediaProvider, options: Omit<MediaToolsOptions, 'provider' | 'capabilities'> & { signal?: AbortSignal } = {}): Promise<{ tools: Tool[]; capabilities: CapabilitiesResponse | null }> {
  let capabilities: CapabilitiesResponse | null = null;
  try {
    capabilities = await provider.capabilities(options.signal);
  } catch {
    capabilities = null;
  }
  if (!capabilities || !capabilities.generators.some((g) => g.allowed && g.state !== 'failed' && g.kind !== 'avatar')) return { tools: [], capabilities };
  return { tools: createMediaTools({ ...options, provider, capabilities }), capabilities };
}
