import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { extname } from 'node:path';
import { z } from 'zod';
import { PropShopConfigSchema } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { CastConfigSchema } from '../cast/config.js';
import { ShowrunnerConfigSchema } from '../showrunner/config.js';

export const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.glb': 'model/gltf-binary',
  '.npz': 'application/x-npz',
  '.zip': 'application/zip',
  '.obj': 'text/plain; charset=utf-8',
  '.fbx': 'application/octet-stream',
  '.blend': 'application/octet-stream',
  '.usdz': 'model/vnd.usdz+zip',
  '.stl': 'model/stl',
  '.ply': 'application/octet-stream',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.aac': 'audio/aac',
  '.pcm': 'audio/pcm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
};

export function mimeFor(file: string, fallback = 'application/octet-stream'): string {
  return MIME[extname(file).toLowerCase()] ?? fallback;
}

/** A download file name: the legacy services' sanitiser (letters, digits, space, `-_.`), at most 80 characters. */
export function safeStem(value: unknown, fallback: string): string {
  const cleaned = typeof value === 'string' ? value.replace(/[^A-Za-z0-9 _.-]+/g, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 80) : '';
  return cleaned || fallback;
}

export interface SendOptions {
  mime?: string;
  /** Download name; omitted = no Content-Disposition. */
  filename?: string;
  /** `attachment` (default when `filename` is set) or `inline`. */
  inline?: boolean;
  cacheControl?: string;
  headers?: Record<string, string>;
  status?: number;
  /**
   * Answer a request for several ranges with `multipart/byteranges` (RFC 9110 14.6) instead of the whole file. The
   * desktop app's updater asks for the changed blocks of a new version this way (a differential download).
   */
  multiRange?: boolean;
}

/**
 * `bytes=0-99, 200-, -50` -> [[0,99],[200,size-1],[size-50,size-1]]; null when any part is malformed or out of
 * range, when there are more than `max` parts, or when two parts overlap (the caller then sends the whole file, 200).
 */
export function parseRanges(header: string, size: number, max = 1000): [number, number][] | null {
  const match = /^bytes=(.+)$/.exec(header.trim());
  if (!match?.[1]) return null;
  const parts = match[1].split(',').map((part) => part.trim());
  if (parts.length === 0 || parts.length > max) return null;
  const out: [number, number][] = [];
  for (const part of parts) {
    const m = /^(\d*)-(\d*)$/.exec(part);
    if (!m || (m[1] === '' && m[2] === '')) return null;
    let start: number;
    let end = size - 1;
    if (m[1] === '') start = Math.max(0, size - Number(m[2]));
    else {
      start = Number(m[1]);
      if (m[2] !== '') end = Math.min(size - 1, Number(m[2]));
    }
    if (start > end || start >= size) return null;
    out.push([start, end]);
  }
  // Parts may not overlap (adjacent is fine), so the answer is never larger than the file: `bytes=0-,0-,...` would
  // otherwise turn one request into a thousand copies of an installer. The updater's differential download asks for
  // disjoint blocks in file order. The order asked for is kept in the answer.
  const sorted = [...out].sort((a, b) => a[0] - b[0]);
  let total = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && sorted[i]![0] <= sorted[i - 1]![1]) return null;
    total += sorted[i]![1] - sorted[i]![0] + 1;
  }
  return total <= size ? out : null;
}

/**
 * Stream a generated file: correct media type, `Content-Disposition`, `nosniff` (set for every response by the
 * server), and byte ranges so audio and video can seek. Takes over the response.
 */
export function sendFile(rc: RouteContext, file: string, options: SendOptions = {}): void {
  let size: number;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch {
    throw new ApiError(404, 'not_found', 'the file is not available');
  }
  const headers: Record<string, string | number> = {
    'Content-Type': options.mime ?? mimeFor(file),
    'Accept-Ranges': 'bytes',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': options.cacheControl ?? 'private, no-store',
    ...options.headers,
  };
  if (options.filename) {
    const ascii = options.filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
    headers['Content-Disposition'] = `${options.inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(options.filename)}`;
    headers['Access-Control-Expose-Headers'] = 'Content-Disposition';
  }
  let start = 0;
  let end = size - 1;
  let status = options.status ?? 200;
  const range = rc.req.headers.range;
  if (options.multiRange && range && status === 200 && range.includes(',') && size > 0) {
    const ranges = parseRanges(range, size);
    if (ranges && ranges.length > 1) return sendRanges(rc, file, size, ranges, headers);
  }
  if (range && status === 200) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    const from = match?.[1] ?? '';
    const to = match?.[2] ?? '';
    if (!match || (from === '' && to === '')) {
      // Unsupported range forms (multiple ranges) are answered with the whole file, as the RFC allows.
    } else {
      if (from === '') {
        start = Math.max(0, size - Number(to));
      } else {
        start = Number(from);
        if (to !== '') end = Math.min(size - 1, Number(to));
      }
      if (start > end || start >= size) {
        rc.reply.hijack();
        rc.reply.raw.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'invalid_request', message: 'the requested range is outside the file' } }));
        return;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
  }
  headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
  rc.reply.hijack();
  const res = rc.reply.raw;
  res.writeHead(status, headers);
  if (rc.req.method === 'HEAD' || size === 0) {
    res.end();
    return;
  }
  const stream = createReadStream(file, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function sendRanges(rc: RouteContext, file: string, size: number, ranges: [number, number][], base: Record<string, string | number>): void {
  const boundary = `moonpie-${randomBytes(12).toString('hex')}`;
  const type = String(base['Content-Type']);
  const heads = ranges.map(([from, to]) => Buffer.from(`\r\n--${boundary}\r\nContent-Type: ${type}\r\nContent-Range: bytes ${from}-${to}/${size}\r\n\r\n`));
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const length = heads.reduce((sum, head, i) => sum + head.length + (ranges[i]![1] - ranges[i]![0] + 1), 0) + tail.length;
  rc.reply.hijack();
  const res = rc.reply.raw;
  const { 'Content-Disposition': _disposition, ...rest } = base;
  res.writeHead(206, { ...rest, 'Content-Type': `multipart/byteranges; boundary=${boundary}`, 'Content-Length': length });
  if (rc.req.method === 'HEAD') return void res.end();
  let closed = false;
  res.on('close', () => (closed = true));
  void (async () => {
    for (let i = 0; i < ranges.length && !closed; i += 1) {
      if (!res.write(heads[i])) await new Promise((done) => res.once('drain', done));
      const stream = createReadStream(file, { start: ranges[i]![0], end: ranges[i]![1] });
      for await (const chunk of stream) {
        if (closed) return void stream.destroy();
        if (!res.write(chunk)) await new Promise((done) => res.once('drain', done));
      }
    }
    res.end(tail);
  })().catch(() => res.destroy());
}

/** `config.generators`. */
export const GeneratorsConfigSchema = z.looseObject({
  /** Attempts per job: a job whose worker died (or that a server restart interrupted) is run again this many times in all. */
  max_attempts: z.number().int().min(1).max(5).default(2),
  /** After a cancel, how long a worker may take to stop the job before the stream is cut and the worker recycled. */
  cancel_grace_s: z.number().min(0).default(30),
  /** Most queued + running jobs per kind (the legacy services answered 429 above these). 0 = no limit. */
  max_active: z.record(z.string(), z.number().int().min(0)).default({ image: 12, '3d': 8 }),
  retention: z
    .object({
      /** Delete finished jobs and their files after this many days. 0 = keep (the library). */
      succeeded_days: z.number().min(0).default(0),
      failed_days: z.number().min(0).default(7),
      /** Exports, previews, format conversions and other derived files. The legacy Studio never deleted them. */
      utility_hours: z.number().min(0).default(24),
      sweep_interval_s: z.number().min(10).max(2_147_483).default(3600),
    })
    .prefault({}),
  /** Fallback only: how long a job keeps giving back slots its GPU constraint forbids before it fails. The pool normally never grants one. */
  gpu_constraint_wait_s: z.number().min(0).default(1800),
  /** The ffmpeg binary: pixel checks of 3D inputs, avatar look posters and voice samples. */
  ffmpeg: z.string().default('ffmpeg'),
  /** Legacy `to-3d` answer: where the 3D Studio lives. */
  studio_3d_url: z.string().default('/'),
  avatar: z
    .object({
      /** Turn the avatar off after this long without a turn (legacy AVATAR_IDLE_OFF_S). */
      idle_off_s: z.number().min(10).default(900),
      /** LLM model for the avatar's replies; null = the default model. */
      llm_model: z.string().nullable().default(null),
      max_looks_per_owner: z.number().int().min(0).default(50).describe('Looks one key or user may upload (shared and built-in looks are not counted). 0 = no limit.'),
      max_presets_per_owner: z.number().int().min(0).default(100).describe('Avatar presets one key or user may save. 0 = no limit.'),
      max_call_sessions: z.number().int().min(1).default(64).describe('Avatar conversations remembered at once (each keeps up to 90 s of microphone audio); the least recently used is forgotten first, and one key or user keeps at most 8.'),
    })
    .prefault({}),
  /** Oven Window (`/oven`, docs/OVEN-WINDOW.md): the full-screen view of what the GPUs are baking, for a spare screen. */
  oven: z
    .object({
      enabled: z.boolean().default(true).describe('Serve the Oven Window (`/oven`). Off: its routes answer 404.'),
      pictures: z.boolean().default(true).describe('Show pictures of finished results on the Oven Window. Off: names only, on every screen.'),
      show_others: z.boolean().default(true).describe('Show other accounts\' jobs on the Oven Window as a kind and a progress, never their words. Off: a screen shows only the jobs of the account signed in on it.'),
    })
    .prefault({}),
  /** Model id serving `/v1/audio/speech`. */
  voice_model: z.string().default('voice'),
  /**
   * Helper jobs a long Chatterbox speech request may share its parts with, on other replicas of the voice model (the
   * pool starts them up to its `max_replicas`). 0 = every request is spoken by one replica, part after part.
   */
  voice_split_helpers: z.number().int().min(0).max(7).default(2),
  /** Song engine `POST /v1/music` uses when the request names none: `ace` (commercial use allowed) or `levo` (non-commercial). */
  music_engine: z.enum(['ace', 'levo']).default('ace'),
  /**
   * Variations in one pass (OPT-F04): model id -> how many variations of one request one worker call may make, for
   * workers whose manifest declares `batch` (image: up to 4, text-to-image only). 1 or absent = one call per
   * variation (today). Needs a VRAM check on the model's GPU before raising it.
   */
  batch_variations: z.record(z.string(), z.number().int().min(1).max(8)).default({}),
  /** Prop Shop (src/propshop/, docs/PROP-SHOP.md): packs of game-ready 3D props from one sentence. */
  prop_shop: PropShopConfigSchema,
  /** Takes one music request makes when it does not say (each take is a full song, with the next seed). */
  music_variations: z.number().int().min(1).max(4).default(2),
  /** LLM model that writes lyrics (`POST /v1/music/lyrics`); null = the default model. */
  music_lyrics_model: z.string().nullable().default(null),
  /** Cover art for songs (generators/covers.ts): a fast draft on every new song, and the quality of upgrades. */
  music_covers: z
    .object({
      /** Paint a draft cover as soon as a song is requested (a request may still say `cover: false`). */
      auto: z.boolean().default(true),
      /** Draft quality: tiny (384 px, 2 steps), fast (512 px, 2 steps) or better (768 px, 3 steps). */
      draft_quality: z.enum(['tiny', 'fast', 'better']).default('fast'),
      /** Quality of "Upgrade cover": standard (1024 px, 4 steps) or high (1536 px, 6 steps). */
      upgrade_quality: z.enum(['standard', 'high']).default('high'),
      /** Let the language model turn the title, style and lyrics into the picture prompt (else a built-in template). */
      llm_prompt: z.boolean().default(true),
      /** LLM model that writes the picture prompt; null = the default model. */
      prompt_model: z.string().nullable().default(null),
      /** How long a draft waits for the language model before it uses the template, in seconds. */
      prompt_timeout_s: z.number().min(1).max(60).default(8),
    })
    .prefault({}),
  /** Recast (docs/RECAST.md): a video made again with another character who moves the same way. */
  recast: z
    .object({
      /** Offer Recast (`POST /v1/videos/recast`, the Recast mode of the Video studio). */
      enabled: z.boolean().default(true),
      /** Longest source video, in seconds; a longer one is cut here. Each 5 s is one pass of the video model. */
      max_seconds: z.number().min(1).max(600).default(30),
      /** Frames each 5 s piece takes over from the end of the piece before it (the join between pieces). */
      overlap_frames: z.number().int().min(1).max(16).default(5),
      /** The video model: `vace` (Wan 2.2 VACE-Fun, the installed one) or `animate` (Wan 2.2 Animate; needs its worker `video-animate`). */
      engine: z.enum(['vace', 'animate']).default('vace'),
      /** Queue class of a recast's steps. `batch`: they run when nobody is waiting for anything else. */
      queue_class: z.enum(['interactive', 'standard', 'batch']).default('batch'),
      /** How far the person's mask is grown before the new character is painted, as a share of the longer side. */
      mask_grow: z.number().min(0).max(0.25).default(0.04),
    })
    .prefault({}),
  /** Render (docs/RENDER.md): Blender + Cycles scenes rendered on up to `max_gpus` GPUs (`POST /v1/renders`). */
  render: z
    .object({
      /** Offer rendering (`POST /v1/renders`, the Render workflow, the agents' `render_scene` tool). */
      enabled: z.boolean().default(true),
      /** Most GPUs one render may use at once. The pool model `render` also needs that many eligible GPUs. */
      max_gpus: z.number().int().min(1).max(8).default(3),
      /** GPUs a render asks for when the request does not say (a still uses 1 unless it asks for more). */
      default_gpus: z.number().int().min(1).max(8).default(2),
      /** Let renders use GPU 0, where the chat model lives. Off: a render never runs there, whatever the pool allows. */
      allow_gpu0: z.boolean().default(false),
      /** Queue class of the render pieces: `batch` (default) yields to pictures, clips and answers people wait for. */
      queue_class: z.enum(['interactive', 'standard', 'batch']).default('batch'),
      /** Run Blender in the bubblewrap sandbox (no network, only the job's folders). `off` only on a trusted single-user machine. */
      sandbox: z.enum(['required', 'off']).default('required'),
      /** Accept Python scripts (`script`). Off: only `.blend` files, whose own scripts never run. */
      allow_scripts: z.boolean().default(true),
      /** Longest one piece (or the scene step) may run, in seconds, before it is stopped. */
      piece_timeout_s: z.number().int().min(60).max(86400).default(14400),
      /** Most frames one animation may have. */
      max_frames: z.number().int().min(1).max(2400).default(2400),
      /** Cycles device: `CUDA` (every NVIDIA card) or `OPTIX` (RTX cards; V100s have no RT cores). */
      device: z.enum(['CUDA', 'OPTIX']).default('CUDA'),
    })
    .prefault({}),
  /** Pool models of the speech engines that are workers of their own (default: `voice-cosyvoice`, `voice-indextts`). */
  voice_engines: z.object({ cosyvoice: z.string().optional(), indextts: z.string().optional() }).prefault({}),
  /** The voice library (`/v1/audio/voices`, shared with the avatar): abuse limits and clone sample lengths. */
  voices: z
    .object({
      /** Most cloned voices and blends one key or user may keep. */
      max_per_owner: z.number().int().min(1).max(1000).default(30),
      /** Most new voices one key or user may make in an hour. */
      creates_per_hour: z.number().int().min(1).max(1000).default(20),
      /** A clone needs at least this many seconds of speech once silences are removed. */
      min_seconds: z.number().min(3).max(30).default(5),
      /** Seconds of speech kept as the reference sample (Chatterbox reads the first 10 s). */
      max_seconds: z.number().min(5).max(60).default(20),
      /** Largest upload. */
      max_upload_mb: z.number().min(1).max(200).default(40),
      /** Voice profiles: many recordings per voice (docs/VOICE-PROFILES.md). */
      profiles: z
        .object({
          /** Most recordings one voice may hold. */
          max_samples: z.number().int().min(5).max(500).default(60),
          /** Most recordings one key or user may add in an hour. */
          samples_per_hour: z.number().int().min(5).max(2000).default(120),
          /** Kept seconds of recordings a voice needs before a voice model can be trained. */
          train_min_seconds: z.number().min(10).max(3600).default(60),
          /** Training steps of a voice model when the request names none; null = about 20 passes over the recordings (100 to 1500 steps). */
          train_steps: z.number().int().min(50).max(5000).nullable().default(null),
          /** Seconds of the best speech joined into the voice's single reference file. */
          reference_seconds: z.number().min(5).max(60).default(20),
          /** Largest recording that may be uploaded. */
          max_upload_mb: z.number().min(1).max(200).default(40),
          /** Engine a voice profile speaks with when the request leaves it to the server: `auto` = CosyVoice 3 when its worker is installed (it clones a profile best), else Chatterbox; `chatterbox` = always Chatterbox. */
          speech_engine: z.enum(['auto', 'chatterbox']).default('auto'),
        })
        .prefault({}),
    })
    .prefault({}),
  /** The Training studio (`/v1/training/*`, docs/TRAINING.md). */
  training: z
    .object({
      /** Pool model id of the training worker. */
      model: z.string().min(1).default('train'),
      /** Largest dataset file that may be uploaded, in MiB. */
      upload_max_mb: z.number().min(1).max(16384).default(512),
      /** Worker log lines kept in memory per run (they are also appended to the run's `worker.log`). */
      log_lines: z.number().int().min(50).max(100_000).default(2000),
      /** Rows one synthesis may write, whatever the request asks. */
      synth_max_rows: z.number().int().min(1).max(50_000).default(20_000),
      /** Dataset Library downloads: transfers at a time, for every download together. */
      download_connections: z.number().int().min(1).max(8).default(2),
      /** Dataset Library downloads: MB (10^6 bytes) per second, for every download together. */
      download_max_mb_s: z.number().min(0.1).max(1000).default(5),
      /** Vision model of the LLM library that captions pictures by default ('' = the first one with vision). */
      caption_model: z.string().max(200).default(''),
      /** Largest picture upload (one request: pictures, zips and captions), in MiB. */
      image_upload_max_mb: z.number().min(1).max(4096).default(256),
      hub_token_for: z.enum(['admin', 'all']).default('admin').describe("Who the Dataset Library uses the server's Hugging Face token (secrets/hf-token) for: `admin` keys and owners only, or `all` training callers. Without it, private and gated datasets are refused."),
    })
    .prefault({}),
  /** Job webhooks (`callback_url` on a create request, generators/callbacks.ts): delivery limits and allowed targets. */
  callbacks: z
    .object({
      /** Let callbacks reach private and loopback addresses (your LAN, this machine). Link-local stays refused. */
      allow_private: z.boolean().default(false),
      /** Seconds one delivery attempt may take. */
      timeout_s: z.number().int().min(1).max(60).default(10),
      /** Attempts in all before a delivery is given up. */
      max_attempts: z.number().int().min(1).max(10).default(5),
      /** Wait before the first retry; each later retry waits four times longer (at most 6 hours). */
      retry_base_s: z.number().min(1).max(3600).default(10),
    })
    .prefault({}),
  /** Taste Test (generators/taste.ts, docs/TASTE-TEST.md): blind tastings between models and each person's own leaderboard. */
  taste_test: z
    .object({
      enabled: z.boolean().default(true).describe('Blind tastings (`/v1/taste/*`, the Taste Test workflow). Off: the routes answer 503 and nothing is replayed at night.'),
      max_contestants: z.number().int().min(2).max(4).default(3).describe('Most contestants in one round (two to four). The server picks this many when a round names none, loaded ones first.'),
      max_tokens: z.number().int().min(32).max(4096).default(400).describe('Longest answer a chat contestant may give, in tokens. The same cap for every contestant, so length is not what wins.'),
      answer_timeout_s: z.number().int().min(10).max(3600).default(300).describe('Seconds one contestant may take (a cold model loads first). After that its answer counts as failed and the round goes on without it.'),
      max_open_rounds: z.number().int().min(1).max(50).default(3).describe('Rounds one account may have running at once.'),
      keep_rounds: z.number().int().min(10).max(5000).default(300).describe('Rounds kept per account; the oldest are deleted beyond this (their ratings stay).'),
      night_only_models: z.array(z.string()).default([]).describe('Chat models that join only the nightly re-tastings, and run last there: models that take every GPU and evict the others when they load.'),
      retaste: z
        .object({
          auto: z.boolean().default(false).describe('Each night, replay saved prompts for chat models an account has not tasted yet (batch class), and leave the rounds waiting for a vote.'),
          hour: z.number().int().min(0).max(23).default(3).describe('Hour of the day (server time) the nightly re-tasting starts.'),
          prompts: z.number().int().min(1).max(30).default(6).describe('Saved prompts replayed for one new model (the most recently voted ones, one per task first).'),
        })
        .prefault({})
        .describe('Re-tasting: when a model, a new quantisation or a LoRA is added, replay prompts already voted on against the current favourites.'),
    })
    .prefault({})
    .describe('Taste Test ([TASTE-TEST.md](TASTE-TEST.md)): blind tastings between chat models, voice, sound and song engines, with a leaderboard per person.'),
  /** Library Brain (generators/brain.ts, docs/LIBRARY-BRAIN.md): descriptions, tags and search by description for the Library. */
  library_brain: z
    .object({
      enabled: z.boolean().default(true).describe('Index the Library for search by description (`/v1/library/brain/*`). Off: nothing is indexed or looked at and the routes answer 503.'),
      look: z.boolean().default(true).describe('Let a vision model look at pictures, 3D previews and video frames and write a description and tags, in idle moments. Off: only words that already exist (prompts, names, lyrics, spoken text, your tags) are searched.'),
      model: z.string().nullable().default(null).describe('The model that looks and tags (an LLM library model with vision). Null: the default model if it can see pictures, else the first one that can.'),
      only_when_loaded: z.boolean().default(true).describe('Only work while that model is in memory already: the indexer never makes the pool load a model, it rides along on one people use anyway.'),
      concurrency: z.number().int().min(1).max(4).default(1).describe('Results looked at at once. Each one is a `batch` class request, so a person chatting never waits for it.'),
      interval_s: z.number().min(2).max(3600).default(30).describe('Seconds between passes of the indexer.'),
      per_pass: z.number().int().min(1).max(200).default(8).describe('Most results looked at in one pass.'),
      max_attempts: z.number().int().min(1).max(10).default(2).describe('Tries per result before it is marked as failed (it can be asked for again by hand).'),
      image_px: z.number().int().min(256).max(1536).default(768).describe('Longest side of the picture sent to the model, in pixels.'),
      embeddings: z.string().nullable().default(null).describe('Optional: an LLM library model with `embeddings` on. When set, descriptions are also embedded and search and "More like this" go by meaning as well as by words. Null: full-text search only.'),
      collection_min: z.number().int().min(3).max(200).default(5).describe('A tag suggests a collection once this many results carry it.'),
      reel: z
        .object({
          enabled: z.boolean().default(true).describe('Offer the weekly reel: starred results cut into a short video on the CPU (ffmpeg), with a tune.'),
          seconds: z.number().int().min(10).max(90).default(30).describe('Length of a reel.'),
          max_items: z.number().int().min(3).max(30).default(10).describe('Most results in one reel.'),
        })
        .prefault({})
        .describe('The weekly reel of starred results.'),
    })
    .prefault({})
    .describe('Library Brain ([LIBRARY-BRAIN.md](LIBRARY-BRAIN.md)): descriptions and tags written in idle moments, and search by description.'),
  /** Cast: characters used across the studios (src/cast/, docs/CAST.md). */
  cast: CastConfigSchema.prefault({}),
  /** Showrunner: films from a premise (src/showrunner/, docs/SHOWRUNNER.md). */
  showrunner: ShowrunnerConfigSchema.prefault({}),
  /** Foley: "Add sound" on a video (generators/foley.ts, docs/FOLEY.md). */
  foley: z
    .object({
      /** LLM model that looks at the frames ('' = the default model when it reads pictures, else the first one with vision). */
      vision_model: z.string().max(200).default(''),
      /** Frames of the clip the vision model is shown. */
      frames: z.number().int().min(2).max(16).default(8),
      /** Cues one sounded clip may have. */
      max_cues: z.number().int().min(1).max(12).default(8),
      /** Let the proposal include one optional score cue (never ticked by default). */
      propose_score: z.boolean().default(true),
    })
    .prefault({}),
  /** Lyric Video: "Make video" on a song (generators/lyric-video.ts, docs/LYRIC-VIDEO.md). */
  lyric_video: z
    .object({
      /** Videos rendered at the same time (each is one ffmpeg encode on the CPU); the others wait their turn. */
      max_renders: z.number().int().min(1).max(4).default(1),
      /** ffmpeg threads one render may use. */
      threads: z.number().int().min(1).max(16).default(4),
      /** Different scenes one music video may have (each is one picture and one 5 s clip on the GPUs). */
      max_scenes: z.number().int().min(1).max(12).default(8),
      /** LLM model that writes the scene prompts of a music video ('' = the default model). */
      scene_model: z.string().max(200).default(''),
      /** Quality of the scene clips: fast or quality (the Video studio's two settings). */
      scene_quality: z.enum(['fast', 'quality']).default('fast'),
    })
    .prefault({}),
});
export type GeneratorsConfig = z.infer<typeof GeneratorsConfigSchema>;
