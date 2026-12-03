/**
 * Lyric Video: "Make video" on a song (docs/LYRIC-VIDEO.md, shared contract packages/shared/src/lyric-video.ts).
 *
 *  - `GET  /v1/music/{id}/lyric-video`        what the song can become, and its timed lines for the browser's preview;
 *  - `POST /v1/music/{id}/lyric-video/lines`  no timed lines yet: listen to the vocals (faster-whisper) and line them
 *                                             up with the written lyrics; kept with the song;
 *  - `POST /v1/music/{id}/lyric-video`        render it: answered at once with a NEW video job (`parent_id` the song).
 *
 * Karaoke and Visualiser are one ffmpeg run on the CPU (the preparer `lyric_video`; no worker, no GPU): the cover
 * blurred behind, the cover as a card, the words drawn by libass in the app's own fonts, the song as the sound.
 * At most `generators.lyric_video.max_renders` run at a time, each on `threads` threads.
 *
 * Music video first makes one scene per section: the language model reads the section, the image model paints it,
 * the video model turns the picture into a five second clip, which is played forwards and backwards on a loop under
 * the words. Those are hidden child jobs in the `batch` class, one after the other, so nobody waits behind them.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LYRIC_VIDEO_ACCENTS, LYRIC_VIDEO_FONTS, LYRIC_VIDEO_FONT_IDS, LYRIC_VIDEO_FPS, LYRIC_VIDEO_LIMITS, LYRIC_VIDEO_SHAPES, LYRIC_VIDEO_SHAPE_IDS, LYRIC_VIDEO_STYLES,
  LYRIC_VIDEO_STYLE_INFO, LyricVideoError, alignLyrics, cleanLyricLines, hasSyncedWords, linesFromLrc, linesFromSegments, lyricSections, lyricVideoInfoOf, parseLrc,
  type LyricLine, type LyricSection, type LyricTiming, type LyricVideoAccent, type LyricVideoFont, type LyricVideoInfo, type LyricVideoOptions, type LyricVideoScene,
  type LyricVideoShape, type LyricVideoStyle, type TimedSegment,
} from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import type { Api } from './api.js';
import { RenderGate, ffmpegReason, probeMedia, renderFfmpeg } from './ffmpeg-run.js';
import { PREPARED_RESULT, type JobFile, type JobRecord } from './jobs.js';
import type { Caller } from './kinds.js';
import { backgroundArgs, buildAss, cardArgs, lyricGraph, lyricLayout } from './lyric-video-ass.js';
import { ffmpeg, fileHead } from './media.js';
import { ffmpegInputFormat } from './uploads.js';

export const LYRIC_VIDEO_PREPARER = 'lyric_video';
/** The app's fonts for the renderer (`apps/server/assets/lyric-video/fonts`, the same files the web UI uses). */
export const LYRIC_FONTS_DIR = fileURLToPath(new URL('../../assets/lyric-video/fonts', import.meta.url));
const STT_TIMEOUT_MS = 15 * 60_000;
const LLM_TIMEOUT_MS = 180_000;
/** A scene's picture or clip may wait a long time in the batch class behind people's own work. */
const SCENE_TIMEOUT_MS = 12 * 3600_000;
/** Frame the image model paints for a scene, by shape (multiples of 16). */
const SCENE_IMAGE: Record<LyricVideoShape, { width: number; height: number }> = { tall: { width: 720, height: 1280 }, square: { width: 1024, height: 1024 }, wide: { width: 1280, height: 720 } };

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const body = (rc: RouteContext): Record<string, unknown> => (isRecord(rc.req.body) ? rc.req.body : {});
const param = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).id ?? '';
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const round = (value: number): number => Math.round(value * 100) / 100;

/** What the language model is asked for a music video: one picture prompt per scene. */
export function sceneMessages(title: string, style: string, scenes: { key: string; label: string; text: string }[]): { role: 'system' | 'user'; content: string }[] {
  const system = [
    'You are the art director of a music video. Each part of the song gets one scene: a single picture that will be gently animated and looped under the lyrics.',
    'Answer with one JSON object and nothing else: {"scenes": [{"key": "...", "prompt": "..."}]}, one entry per key you are given, same keys.',
    'Each prompt is one or two sentences for an image model: the place, the subject, the light, the mood, in concrete visual words. Keep one look across all scenes (same palette and style) so they feel like one film.',
    'No text, letters, captions or logos in the picture. No real people or brand names. Leave the lower third calm: the lyrics are drawn there.',
  ].join('\n');
  const user = [
    `Song: ${title || 'Untitled'}`,
    style ? `Musical style: ${style.slice(0, 400)}` : '',
    '',
    ...scenes.map((scene) => `key: ${scene.key} (${scene.label})\n${scene.text.slice(0, 500) || '(no words: instrumental)'}`),
  ].filter((line, index) => line !== '' || index === 2).join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** The prompts out of the model's answer, by key; missing ones are left out. */
export function parseScenes(text: string, keys: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return out;
  }
  const list = isRecord(parsed) && Array.isArray(parsed.scenes) ? parsed.scenes : [];
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.key !== 'string' || typeof entry.prompt !== 'string') continue;
    const prompt = entry.prompt.replace(/\s+/g, ' ').trim().slice(0, LYRIC_VIDEO_LIMITS.scene_prompt);
    if (keys.includes(entry.key) && prompt.length >= 4 && !out.has(entry.key)) out.set(entry.key, prompt);
  }
  return out;
}

/** A scene prompt without the language model: the song's style and the first words of the section. */
export function fallbackScenePrompt(title: string, style: string, section: Pick<LyricSection, 'text' | 'label'>): string {
  const words = section.text.split('\n').slice(0, 2).join(', ').slice(0, 160);
  return [`Cinematic illustration for the song "${title || 'Untitled'}"`, words ? `showing: ${words}` : `${section.label.toLowerCase()} mood`, style ? `in the mood of ${style.slice(0, 160)}` : '', 'soft light, rich colour, no text'].filter(Boolean).join(', ');
}

/** One scene clip played forwards then backwards (a loop without a jump), at the frame's size, a little darker. */
export function sceneLoopArgs(clip: string, shape: LyricVideoShape, out: string, threads: number): string[] {
  const { width, height } = LYRIC_VIDEO_SHAPES[shape];
  const graph = `[0:v]fps=${LYRIC_VIDEO_FPS},scale=${width}:${height}:force_original_aspect_ratio=increase:flags=bicubic,crop=${width}:${height},setsar=1,split[a][b];[b]reverse[r];[a][r]concat=n=2:v=1:a=0,eq=brightness=-0.05:saturation=1.08,drawbox=x=0:y=0:w=${width}:h=${height}:color=0x0B0718@0.22:t=fill,format=yuv420p[out]`;
  return ['-y', '-v', 'error', '-nostdin', '-i', clip, '-filter_complex', graph, '-map', '[out]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-threads', String(threads), out];
}

/** The scenes film: each section's loop for as long as the section lasts, one after the other, without sound. */
export function filmArgs(sections: { file: string; seconds: number }[], out: string, threads: number): string[] {
  const args = ['-y', '-v', 'error', '-nostdin'];
  const parts: string[] = [];
  sections.forEach((section, index) => {
    args.push('-stream_loop', '-1', '-i', section.file);
    parts.push(`[${index}:v]trim=duration=${round(section.seconds)},setpts=PTS-STARTPTS[s${index}]`);
  });
  parts.push(`${sections.map((_s, index) => `[s${index}]`).join('')}concat=n=${sections.length}:v=1:a=0[out]`);
  args.push('-filter_complex', parts.join(';'), '-map', '[out]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-threads', String(threads), out);
  return args;
}

interface RenderMeta {
  lines: LyricLine[];
  show_title: boolean;
  show_lyrics: boolean;
  /** Music video: the sections in order with their scene key. */
  sections?: LyricSection[];
  /** Child jobs of each scene, so a restart carries on instead of painting again. */
  children?: Record<string, { image?: string; video?: string }>;
}

export class LyricVideoService {
  /** One encode at a time by default (`generators.lyric_video.max_renders`). */
  readonly gate = new RenderGate(() => this.settings().max_renders);

  constructor(private readonly api: Api) {}

  private get jobs() {
    return this.api.jobs;
  }

  private settings() {
    return this.api.config().lyric_video;
  }

  private song(principal: Principal, id: string): JobRecord {
    const record = this.api.job(principal, id, ['music'], 'Unknown song id');
    if (record.params.meta.hidden === true) throw new ApiError(404, 'not_found', 'Unknown song id');
    return record;
  }

  private titleOf(record: JobRecord): string {
    return (str(record.params.meta.name) || 'Song').slice(0, LYRIC_VIDEO_LIMITS.title);
  }

  private async durationOf(record: JobRecord): Promise<number> {
    const told = record.params.result.duration;
    if (typeof told === 'number' && told > 0) return round(told);
    const file = this.jobs.file(record, 'audio.wav');
    const probe = file ? await probeMedia(file) : null;
    return probe?.duration ? round(probe.duration) : 0;
  }

  /** The timed lines the server has for this song, without making any. */
  lines(record: JobRecord, duration: number): { lines: LyricLine[]; timing: LyricTiming } {
    const lrcFile = this.jobs.file(record, 'lyrics.lrc');
    if (lrcFile) {
      try {
        const lrc = parseLrc(readFileSync(lrcFile, 'utf8'));
        if (hasSyncedWords(lrc)) {
          const lines = linesFromLrc(lrc, duration);
          if (lines.length) return { lines, timing: 'lrc' };
        }
      } catch {
        // an unreadable file is the same as none
      }
    }
    const kept = record.params.meta.lyric_lines;
    if (isRecord(kept) && Array.isArray(kept.lines) && kept.lines.length && (kept.timing === 'aligned' || kept.timing === 'heard')) {
      return { lines: kept.lines as LyricLine[], timing: kept.timing };
    }
    return { lines: [], timing: 'none' };
  }

  private canTranscribe(record: JobRecord): boolean {
    return record.params.public.instrumental !== true && this.api.pool.hasGenerator(this.api.config().voice_model);
  }

  private videosOf(principal: Principal, songId: string): LyricVideoOptions['videos'] {
    const rows = this.api.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE kind = 'video' AND json_extract(params, '$.public.lyric_video.source_job_id') = ? ORDER BY created_at DESC LIMIT 30", songId);
    return rows
      .map((row) => this.jobs.get(row.id))
      .filter((job): job is JobRecord => !!job && this.jobs.visible(principal, job))
      .map((job) => {
        const info = lyricVideoInfoOf(job.params.public) as LyricVideoInfo;
        return { job_id: job.id, name: (job.params.meta.name as string | null | undefined) ?? null, state: job.state, style: info.style, shape: info.shape, created_at: job.createdAt };
      });
  }

  private musicVideoBlock(principal: Principal): string | null {
    if (!principalAllows(principal, 'images') || !principalAllows(principal, 'video')) return 'A music video paints and animates scenes: your key or account needs the images and video scopes as well.';
    for (const [model, label] of [['image', 'The image model'], ['video', 'The video model']] as const) {
      if (!this.api.pool.hasGenerator(model)) return `${label} is not installed on this server.`;
      const unhealthy = this.api.pool.unhealthyReason(model);
      if (unhealthy) return `${label} is not available: ${unhealthy}`;
    }
    return null;
  }

  /** `GET /v1/music/{id}/lyric-video`. */
  async options(principal: Principal, id: string): Promise<LyricVideoOptions> {
    const record = this.song(principal, id);
    const duration = record.state === 'succeeded' ? await this.durationOf(record) : 0;
    const { lines, timing } = record.state === 'succeeded' ? this.lines(record, duration) : { lines: [], timing: 'none' as LyricTiming };
    const instrumental = record.params.public.instrumental === true;
    const cover = this.api.covers?.view(record) ?? null;
    const commercial = record.params.meta.commercial_use === true || record.params.public.commercial_use === true;
    const canTranscribe = !lines.length && this.canTranscribe(record);
    const block = this.musicVideoBlock(principal);
    const noWords = instrumental ? 'This song is an instrumental: there are no words to light up.' : canTranscribe ? 'This song has no timed lyrics yet: listen to it first.' : 'This song has no timed lyrics, and the voice worker that could listen to it is not installed.';
    const answer: LyricVideoOptions = {
      job_id: record.id, title: this.titleOf(record), duration, available: true, reason: null,
      styles: LYRIC_VIDEO_STYLES.map((style) => {
        const reason = style === 'karaoke' && !lines.length ? noWords : style === 'music_video' ? block : null;
        return { id: style, label: LYRIC_VIDEO_STYLE_INFO[style].label, hint: LYRIC_VIDEO_STYLE_INFO[style].hint, available: reason === null, reason };
      }),
      shapes: LYRIC_VIDEO_SHAPE_IDS.map((shape) => ({ id: shape, label: LYRIC_VIDEO_SHAPES[shape].label, width: LYRIC_VIDEO_SHAPES[shape].width, height: LYRIC_VIDEO_SHAPES[shape].height })),
      fonts: LYRIC_VIDEO_FONT_IDS.map((font) => ({ id: font, label: LYRIC_VIDEO_FONTS[font].label })),
      accents: LYRIC_VIDEO_ACCENTS,
      lines, timing, can_transcribe: canTranscribe, instrumental,
      cover_url: cover?.url ?? null, audio_url: `/v1/jobs/${record.id}/audio`,
      license_note: commercial ? null : 'This song was made with a model whose licence allows personal, research and education use only (not commercial use). The same holds for a video made from it: keep that in mind before you post it.',
      sections: lyricSections(lines, duration, this.settings().max_scenes),
      max_scenes: this.settings().max_scenes,
      videos: this.videosOf(principal, record.id),
    };
    const refuse = (reason: string): LyricVideoOptions => ({ ...answer, available: false, reason });
    if (record.state !== 'succeeded') return refuse('This song is not finished yet.');
    if (!this.jobs.file(record, 'audio.wav')) return refuse('This song has no audio file.');
    if (!(duration > 0)) return refuse('The length of this song could not be read.');
    if (duration > LYRIC_VIDEO_LIMITS.max_seconds) return refuse(`This song is longer than ${LYRIC_VIDEO_LIMITS.max_seconds / 60} minutes.`);
    return answer;
  }

  /** The vocals as timed segments (faster-whisper; a hidden job, deleted afterwards). */
  async hear(caller: Caller, record: JobRecord, stopped: () => boolean = () => false): Promise<TimedSegment[]> {
    const model = this.api.config().voice_model;
    if (!this.api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', 'This song has no timed lyrics, and listening to it needs the voice worker (faster-whisper), which is not installed on this server');
    // The voice alone is heard best; without stems, the whole song.
    const path = this.jobs.file(record, 'vocals.wav') ?? this.jobs.file(record, 'audio.wav');
    if (!path) throw new ApiError(404, 'not_found', 'This song has no audio file');
    const job = this.jobs.submit({
      id: this.jobs.newId('voice'), kind: 'voice', model, op: 'stt', spec: { audio: { path }, format: 'auto', words: true },
      public: { op: 'transcription', for: 'lyric video' }, meta: { hidden: true, logical_op: 'stt', parent_id: record.id },
      principal: caller.principal, cls: caller.cls, owner: { keyId: record.keyId, userId: record.userId },
    });
    const tick = setInterval(() => {
      if (stopped() && this.jobs.isActive(job.id)) void this.jobs.cancel(job.id).catch(() => undefined);
    }, 1000);
    let done: JobRecord;
    try {
      done = await this.jobs.wait(job.id, STT_TIMEOUT_MS);
    } finally {
      clearInterval(tick);
    }
    try {
      if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `Listening to the song failed: ${done.error?.message ?? done.state}`);
      const result = done.params.result;
      return Array.isArray(result.segments)
        ? (result.segments as unknown[]).filter((s): s is TimedSegment => isRecord(s) && typeof s.start === 'number' && typeof s.end === 'number' && typeof s.text === 'string' && s.text.trim() !== '')
          .map(({ words, ...s }) => {
            const timed = Array.isArray(words) ? (words as unknown[]).filter((w): w is { start: number; end: number; text: string } => isRecord(w) && typeof w.start === 'number' && typeof w.end === 'number' && typeof w.text === 'string') : [];
            return timed.length ? { ...s, words: timed } : s;
          })
        : [];
    } finally {
      if (!this.jobs.isActive(done.id)) {
        try {
          this.jobs.remove(done);
        } catch {
          // already gone
        }
      }
    }
  }

  /** Timed lines for a song that has none: heard, lined up with the written lyrics when there are any, kept with the song. */
  async listen(caller: Caller, record: JobRecord, duration: number, stopped?: () => boolean): Promise<{ lines: LyricLine[]; timing: LyricTiming }> {
    const have = this.lines(record, duration);
    if (have.lines.length) return have;
    if (record.params.public.instrumental === true) return have;
    const heard = await this.hear(caller, record, stopped);
    if (!heard.length) throw unprocessable('No words could be heard in this song');
    const written = str(record.params.public.lyrics);
    const aligned = written.trim() ? alignLyrics(written, heard, duration) : null;
    const found = aligned?.length ? { lines: aligned, timing: 'aligned' as const } : { lines: linesFromSegments(heard, duration), timing: 'heard' as const };
    if (!found.lines.length) throw unprocessable('No words could be heard in this song');
    this.jobs.patchMeta(record, { lyric_lines: { ...found, at: nowS() } });
    return found;
  }

  /** One chat completion as `principal` (queued and accounted like a chat request). Tests replace this. */
  async ask(principal: Principal, messages: { role: string; content: string }[], signal: AbortSignal): Promise<string> {
    const admission = this.api.ctx.llm.admit(principal, this.settings().scene_model || undefined, 'batch');
    const result = await this.api.ctx.llm.runJson({
      admission, requestId: `req_lyv${randomId(17)}`, route: '/v1/music/lyric-video', kind: 'chat',
      body: { model: admission.model.id, messages, max_tokens: 1600, temperature: 0.8, chat_template_kwargs: { enable_thinking: false } },
      clientIp: null, signal,
    });
    const content = (result.body as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  /** `POST /v1/music/{id}/lyric-video`: the new video (queued; rendered by the preparer). */
  async make(caller: Caller, principal: Principal, id: string, input: Record<string, unknown>): Promise<JobRecord> {
    const record = this.song(principal, id);
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This song is not finished yet');
    if (this.jobs.isIncognito(record.id)) throw new ApiError(409, 'incognito_unavailable', 'A video cannot be made from an incognito song');
    if (!this.jobs.file(record, 'audio.wav')) throw new ApiError(404, 'not_found', 'This song has no audio file');
    const duration = await this.durationOf(record);
    if (!(duration > 0)) throw unprocessable('The length of this song could not be read');
    if (duration > LYRIC_VIDEO_LIMITS.max_seconds) throw unprocessable(`This song is longer than ${LYRIC_VIDEO_LIMITS.max_seconds / 60} minutes`);
    const pick = <T extends string>(field: string, choices: readonly T[], fallback: T): T => {
      const value = input[field];
      if (value === undefined || value === null || value === '') return fallback;
      if (typeof value !== 'string' || !(choices as readonly string[]).includes(value)) throw unprocessable(`${field} must be one of: ${choices.join(', ')}`, field);
      return value as T;
    };
    const flag = (field: string, fallback: boolean): boolean => {
      const value = input[field];
      if (value === undefined || value === null) return fallback;
      if (typeof value !== 'boolean') throw unprocessable(`${field} must be true or false`, field);
      return value;
    };
    const style = pick<LyricVideoStyle>('style', LYRIC_VIDEO_STYLES, 'karaoke');
    const shape = pick<LyricVideoShape>('shape', LYRIC_VIDEO_SHAPE_IDS, 'tall');
    const font = pick<LyricVideoFont>('font', LYRIC_VIDEO_FONT_IDS, 'fraunces');
    const accent = pick<LyricVideoAccent>('accent', Object.keys(LYRIC_VIDEO_ACCENTS) as LyricVideoAccent[], 'gold');
    if (input.title !== undefined && input.title !== null && (typeof input.title !== 'string' || input.title.length > LYRIC_VIDEO_LIMITS.title)) throw unprocessable(`title must be a string of at most ${LYRIC_VIDEO_LIMITS.title} characters`, 'title');
    if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw unprocessable('name must be a string of at most 80 characters', 'name');
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : this.titleOf(record);

    let lines: LyricLine[];
    let timing: LyricTiming;
    if (input.lines !== undefined && input.lines !== null) {
      try {
        lines = cleanLyricLines(input.lines, duration);
      } catch (error) {
        if (error instanceof LyricVideoError) throw unprocessable(error.message, error.param);
        throw error;
      }
      timing = 'edited';
    } else ({ lines, timing } = this.lines(record, duration));
    const instrumental = record.params.public.instrumental === true;
    // Lines the song does not have yet are heard by the preparer (the request is answered at once).
    const willListen = !lines.length && !instrumental && this.canTranscribe(record);
    if (style === 'karaoke' && !lines.length && !willListen) {
      throw unprocessable(instrumental ? 'An instrumental has no words to light up: pick the visualiser' : 'This song has no timed lyrics, and the voice worker that could listen to it is not installed: pick the visualiser, or send your own lines');
    }
    let scenes: LyricVideoScene[] = [];
    if (style === 'music_video') {
      const block = this.musicVideoBlock(principal);
      if (block) throw new ApiError(principalAllows(principal, 'images') && principalAllows(principal, 'video') ? 503 : 403, principalAllows(principal, 'images') && principalAllows(principal, 'video') ? 'model_unavailable' : 'forbidden', block);
      if (input.scenes !== undefined && input.scenes !== null) {
        if (!Array.isArray(input.scenes) || input.scenes.length > LYRIC_VIDEO_LIMITS.scenes) throw unprocessable(`scenes must be a list of at most ${LYRIC_VIDEO_LIMITS.scenes} {key, prompt}`, 'scenes');
        scenes = input.scenes.map((raw, index) => {
          if (!isRecord(raw) || typeof raw.key !== 'string' || typeof raw.prompt !== 'string' || raw.prompt.trim().length < 4 || raw.prompt.length > LYRIC_VIDEO_LIMITS.scene_prompt) throw unprocessable(`Each scene needs a key and a prompt of 4 to ${LYRIC_VIDEO_LIMITS.scene_prompt} characters`, `scenes[${index}]`);
          return { key: raw.key, label: typeof raw.label === 'string' ? raw.label.slice(0, 40) : raw.key, prompt: raw.prompt.replace(/\s+/g, ' ').trim() };
        });
      }
    }
    this.jobs.admit(principal, 'video', 'video', 1, undefined, { model: false });

    const { width, height, aspect } = LYRIC_VIDEO_SHAPES[shape];
    const info: LyricVideoInfo = { source_job_id: record.id, style, shape, font, accent, title, timing, lines: lines.length, ...(scenes.length ? { scenes } : {}) };
    const commercial = record.params.meta.commercial_use === true || record.params.public.commercial_use === true;
    const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : `${this.titleOf(record).slice(0, 58)} (${LYRIC_VIDEO_STYLE_INFO[style].suffix})`;
    const render: RenderMeta = { lines, show_title: flag('show_title', true), show_lyrics: flag('show_lyrics', true) };
    return this.jobs.submit({
      id: this.jobs.newId('video'), kind: 'video', model: 'video', op: 'lyric_video',
      spec: { source_job_id: record.id },
      public: {
        prompt: title, mode: 'lyric_video', width, height, aspect, resolution: null, fps: LYRIC_VIDEO_FPS, num_frames: Math.round(duration * LYRIC_VIDEO_FPS), seconds: duration,
        lyric_video: info, license: record.params.public.license ?? null, commercial_use: commercial,
      },
      meta: { prepare: { type: LYRIC_VIDEO_PREPARER }, logical_op: 'lyric_video', name, favorite: false, parent_id: record.id, commercial_use: commercial, lyric_render: render },
      // The scenes of a music video are a night job: its children never get in front of people.
      principal: caller.principal, cls: style === 'music_video' ? 'batch' : caller.cls, lease: false, incognito: null,
    });
  }

  private callerOf(record: JobRecord): Caller {
    let principal: Principal | null = null;
    if (record.keyId) {
      const key = this.api.ctx.keys.get(record.keyId);
      if (key) principal = { kind: 'key', key: this.api.ctx.keys.cap(key) };
    } else if (record.userId) {
      const user = this.api.ctx.users.get(record.userId);
      if (user && !user.disabled) principal = { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
    }
    return { principal, cls: record.cls, incognito: null };
  }

  /** A hidden child job of the video, waited for; cancelled with it. */
  private async child(record: JobRecord, made: JobRecord, stopped: () => boolean): Promise<JobRecord> {
    const tick = setInterval(() => {
      if (stopped() && this.jobs.isActive(made.id)) void this.jobs.cancel(made.id).catch(() => undefined);
    }, 1000);
    try {
      return await this.jobs.wait(made.id, SCENE_TIMEOUT_MS);
    } finally {
      clearInterval(tick);
    }
  }

  /** The scenes of a music video: prompts, pictures, clips; each kept in the video's folder as `scene-<key>.mp4`. */
  private async scenes(record: JobRecord, info: LyricVideoInfo, render: RenderMeta, song: JobRecord, duration: number, caller: Caller, stopped: () => boolean): Promise<{ file: string; seconds: number }[]> {
    const jobs = this.jobs;
    const dir = jobs.dirOf(record);
    const settings = this.settings();
    const sections = render.sections?.length ? render.sections : lyricSections(render.lines, duration, settings.max_scenes);
    if (!sections.length) throw new ApiError(500, 'internal_error', 'This song has no sections to make scenes for');
    render.sections = sections;
    const keys = [...new Set(sections.map((section) => section.key))];
    const sectionOf = (key: string): LyricSection => sections.find((section) => section.key === key) as LyricSection;
    const title = info.title;
    const styleText = str(song.params.public.prompt);
    const given = new Map((info.scenes ?? []).map((scene) => [scene.key, scene.prompt]));
    const missing = keys.filter((key) => !given.has(key));
    if (missing.length && caller.principal) {
      jobs.progress(record.id, 0.03, 'writing the scenes');
      const abort = new AbortController();
      const tick = setInterval(() => {
        if (stopped()) abort.abort();
      }, 1000);
      const timer = setTimeout(() => abort.abort(), LLM_TIMEOUT_MS);
      try {
        const answer = await this.ask(caller.principal, sceneMessages(title, styleText, missing.map((key) => ({ key, label: sectionOf(key).label, text: sectionOf(key).text }))), abort.signal);
        for (const [key, prompt] of parseScenes(answer, missing)) given.set(key, prompt);
      } catch (error) {
        // Without the language model each scene gets a plain prompt from the song's own words.
        this.api.ctx.log.warn({ job: record.id, error: errorMessage(error) }, 'the scene prompts of a music video fell back to the template');
      } finally {
        clearInterval(tick);
        clearTimeout(timer);
      }
    }
    if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
    const scenes: NonNullable<LyricVideoInfo['scenes']> = keys.map((key) => ({ key, label: sectionOf(key).label, prompt: given.get(key) ?? fallbackScenePrompt(title, styleText, sectionOf(key)) }));
    info.scenes = scenes;
    record.params.public.lyric_video = info;
    const children = render.children ?? {};
    render.children = children;
    const save = (): void => {
      jobs.patchMeta(record, { lyric_render: render });
    };
    save();
    const known = (id: string | undefined): JobRecord | null => {
      const found = id ? jobs.get(id) : null;
      return found && found.state !== 'failed' && found.state !== 'cancelled' ? found : null;
    };
    const batch: Caller = { principal: caller.principal, cls: 'batch', incognito: null };
    const size = SCENE_IMAGE[info.shape];
    for (const [index, scene] of scenes.entries()) {
      const loop = join(dir, `scene-${scene.key}.mp4`);
      if (existsSync(loop)) continue;
      const step = (part: number, words: string): void => jobs.progress(record.id, 0.05 + (0.75 * (index + part)) / scenes.length, `scene ${index + 1} of ${scenes.length}: ${words}`);
      const entry = (children[scene.key] ??= {});
      step(0, 'painting');
      let picture = known(entry.image);
      if (!picture) {
        picture = this.api.gen.images(batch, { prompt: scene.prompt, width: size.width, height: size.height, seed: null, name: `${title.slice(0, 50)} · ${scene.label}`.slice(0, 80) })[0] as JobRecord;
        jobs.patchMeta(picture, { hidden: true, parent_id: record.id, lyric_scene: scene.key });
        entry.image = picture.id;
        save();
      }
      const painted = await this.child(record, picture, stopped);
      if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
      const image = painted.state === 'succeeded' ? jobs.file(painted, 'image.png') : null;
      if (!image) throw new ApiError(502, 'upstream_error', `The picture of scene ${index + 1} (${scene.label}) could not be painted: ${painted.error?.message ?? painted.state}`);
      step(0.4, 'animating');
      let clip = known(entry.video);
      if (!clip) {
        clip = this.api.gen.videos(batch, {
          prompt: `${scene.prompt} Slow, gentle movement, the camera barely drifts.`.slice(0, 2000), image: readFileSync(image).toString('base64'),
          aspect: LYRIC_VIDEO_SHAPES[info.shape].aspect, resolution: '480p', seconds: 5, quality: settings.scene_quality, name: `${title.slice(0, 50)} · ${scene.label}`.slice(0, 80),
        })[0] as JobRecord;
        jobs.patchMeta(clip, { hidden: true, parent_id: record.id, lyric_scene: scene.key });
        entry.video = clip.id;
        save();
      }
      const animated = await this.child(record, clip, stopped);
      if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
      const video = animated.state === 'succeeded' ? jobs.file(animated, 'video.mp4') : null;
      if (!video) throw new ApiError(502, 'upstream_error', `Scene ${index + 1} (${scene.label}) could not be animated: ${animated.error?.message ?? animated.state}`);
      const looped = await renderFfmpeg(sceneLoopArgs(video, info.shape, `${loop}.part.mp4`, settings.threads), { timeoutMs: 600_000, cancelled: stopped });
      if (looped.cancelled) throw new ApiError(409, 'conflict', 'cancelled');
      if (looped.code !== 0) throw new ApiError(500, 'internal_error', `Scene ${index + 1} could not be prepared: ${ffmpegReason(looped.stderr)}`);
      copyFileSync(`${loop}.part.mp4`, loop);
      rmSync(`${loop}.part.mp4`, { force: true });
      scene.image_job = null;
      scene.video_job = null;
      // The scene is kept with the video: its picture and clip jobs are not needed any more.
      for (const done of [painted, animated]) {
        try {
          if (!jobs.isActive(done.id)) jobs.remove(done);
        } catch {
          // they go with the next sweep of utility jobs
        }
      }
    }
    return sections.map((section) => ({ file: join(dir, `scene-${section.key}.mp4`), seconds: section.end - section.start }));
  }

  /** The preparer: lines (heard when needed), scenes (music video), then the render itself, one at a time. */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const jobs = this.jobs;
    const info = lyricVideoInfoOf(record.params.public);
    const render = structuredClone((record.params.meta.lyric_render ?? {}) as Partial<RenderMeta>) as RenderMeta;
    if (!info) throw new ApiError(500, 'internal_error', 'this job has no lyric video settings');
    const song = jobs.get(info.source_job_id);
    const audio = song ? jobs.file(song, 'audio.wav') : null;
    if (!song || !audio) throw new ApiError(409, 'conflict', 'The song is gone');
    const caller = this.callerOf(record);
    const stopped = (): boolean => jobs.cancelRequested(record.id);
    const dir = jobs.dirOf(record);
    mkdirSync(dir, { recursive: true });
    const duration = await this.durationOf(song);
    if (!(duration > 0)) throw new ApiError(500, 'internal_error', 'The length of the song could not be read');
    const settings = this.settings();

    render.lines = Array.isArray(render.lines) ? render.lines : [];
    if (!render.lines.length && song.params.public.instrumental !== true) {
      jobs.progress(record.id, 0.02, 'listening to the song for its words');
      try {
        const heard = await this.listen(caller, song, duration, stopped);
        render.lines = heard.lines;
        info.timing = heard.timing;
        info.lines = heard.lines.length;
      } catch (error) {
        if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
        // Karaoke is nothing without words; the other styles go on without them.
        if (info.style === 'karaoke') throw error;
      }
      record.params.public.lyric_video = info;
      jobs.patchMeta(record, { lyric_render: render });
    }
    if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');

    const film = info.style === 'music_video' ? await this.scenes(record, info, render, song, duration, caller, stopped) : null;

    const done = await this.gate.run(async () => {
      const work = join(dir, 'work');
      mkdirSync(work, { recursive: true });
      try {
        jobs.progress(record.id, film ? 0.82 : 0.06, 'rendering');
        let coverFile: string | null = null;
        if (!film && this.api.covers) {
          try {
            if (this.api.covers.view(song)?.url) coverFile = (await this.api.covers.picture(song, null, null)).path;
          } catch {
            coverFile = null;
          }
        }
        const demuxer = coverFile ? ffmpegInputFormat(fileHead(coverFile), ['image']) : null;
        if (coverFile && !demuxer) coverFile = null;
        const layout = lyricLayout(info.style, info.shape, coverFile !== null);
        const inputs: string[] = [];
        let background: string;
        if (film) {
          background = join(work, 'film.mp4');
          const built = await renderFfmpeg(filmArgs(film, background, settings.threads), { timeoutMs: 3600_000, cancelled: stopped });
          if (built.cancelled) throw new ApiError(409, 'conflict', 'cancelled');
          if (built.code !== 0) throw new ApiError(500, 'internal_error', `The scenes could not be joined: ${ffmpegReason(built.stderr)}`);
          inputs.push('-i', background);
        } else {
          background = join(work, 'bg.png');
          const { args, input } = backgroundArgs(coverFile, info.shape, background);
          // The cover's demuxer comes from its first bytes, never from ffmpeg's probe.
          if (coverFile && demuxer) args.splice(args.indexOf('-i'), 0, ...demuxer);
          const painted = await ffmpeg(args, { timeoutMs: 120_000, ...(input ? { input } : {}) });
          if (painted.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so videos cannot be rendered');
          if (painted.code !== 0) throw new ApiError(500, 'internal_error', `The background could not be drawn: ${ffmpegReason(painted.stderr)}`);
          inputs.push('-loop', '1', '-framerate', String(LYRIC_VIDEO_FPS), '-f', 'image2', '-i', background);
        }
        let card: number | null = null;
        if (coverFile && demuxer && layout.card) {
          const cardFile = join(work, 'card.png');
          const args = cardArgs(coverFile, layout.card.size, cardFile);
          args.splice(args.indexOf('-i'), 0, ...demuxer);
          const cut = await ffmpeg(args, { timeoutMs: 120_000 });
          if (cut.code === 0) {
            inputs.push('-loop', '1', '-framerate', String(LYRIC_VIDEO_FPS), '-f', 'image2', '-i', cardFile);
            card = 1;
          }
        }
        const audioIndex = card === null ? 1 : 2;
        const assFile = join(work, 'lyrics.ass');
        writeFileSync(assFile, buildAss({
          style: info.style, shape: info.shape, font: info.font, accent: info.accent, title: info.title, showTitle: render.show_title !== false,
          showLyrics: render.show_lyrics !== false, lines: render.lines, duration, cover: coverFile !== null, language: str(song.params.public.language) || null,
        }));
        const graph = lyricGraph({ style: info.style, shape: info.shape, accent: info.accent, duration, background: 0, film: film !== null, card, audio: audioIndex, ass: assFile, fontsDir: LYRIC_FONTS_DIR, cover: coverFile !== null });
        const out = join(dir, 'video.mp4');
        const args = [
          '-y', '-v', 'error', '-nostdin', ...inputs, '-f', 'wav', '-i', audio,
          '-filter_complex', graph, '-map', '[out]', '-map', `${audioIndex}:a:0`,
          '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(LYRIC_VIDEO_FPS),
          '-c:a', 'aac', '-b:a', '192k', '-t', String(duration), '-threads', String(settings.threads), '-movflags', '+faststart', out,
        ];
        const from = film ? 0.84 : 0.08;
        const encoded = await renderFfmpeg(args, {
          timeoutMs: 3600_000, cancelled: stopped,
          onProgress: (seconds) => jobs.progress(record.id, from + (0.98 - from) * Math.min(1, seconds / duration), 'rendering'),
        });
        if (encoded.cancelled) throw new ApiError(409, 'conflict', 'cancelled');
        if (encoded.code === null) throw new ApiError(503, 'model_unavailable', 'ffmpeg is not installed on this server, so videos cannot be rendered');
        if (encoded.code !== 0) throw new ApiError(500, 'internal_error', `The video could not be rendered: ${ffmpegReason(encoded.stderr)}`);
        // The poster shows the video at work (words on screen), not its empty first frame.
        const posterAt = Math.min(Math.max(0, duration - 0.5), render.lines[0] ? render.lines[0].start + 1 : duration * 0.2);
        await ffmpeg(['-y', '-v', 'error', '-nostdin', '-ss', String(round(posterAt)), '-i', out, '-frames:v', '1', '-q:v', '3', join(dir, 'poster.jpg')], { timeoutMs: 60_000 });
        await ffmpeg(['-y', '-v', 'error', '-nostdin', '-sseof', '-1', '-i', out, '-update', '1', join(dir, 'last.png')], { timeoutMs: 60_000 });
        return true;
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }, { onWait: (ahead) => jobs.progress(record.id, film ? 0.8 : 0.04, ahead === 1 ? 'waiting for another video to finish rendering' : `waiting for ${ahead} other videos to finish rendering`), cancelled: stopped });
    if (done === null) throw new ApiError(409, 'conflict', 'cancelled');

    const kinds: [string, string, string][] = [['video.mp4', 'video', 'video/mp4'], ['poster.jpg', 'poster', 'image/jpeg'], ['last.png', 'last_frame', 'image/png']];
    const files: JobFile[] = kinds.filter(([name]) => existsSync(join(dir, name))).map(([name, kind, mime]) => ({ name, kind, mime, bytes: statSync(join(dir, name)).size }));
    for (const scene of info.scenes ?? []) {
      const name = `scene-${scene.key}.mp4`;
      if (existsSync(join(dir, name))) files.push({ name, kind: 'scene', mime: 'video/mp4', bytes: statSync(join(dir, name)).size });
    }
    const { width, height } = LYRIC_VIDEO_SHAPES[info.shape];
    record.params.public.lyric_video = info;
    return { [PREPARED_RESULT]: { files, metadata: { width, height, fps: LYRIC_VIDEO_FPS, frames: Math.round(duration * LYRIC_VIDEO_FPS), duration, audio: true, lines: render.lines.length, timing: info.timing } } };
  }
}

/** The routes (scope `sound`: the song is the caller's; a music video also needs `images` and `video`). */
export function lyricVideoRoutes(api: Api, service: LyricVideoService): RouteDef[] {
  const auth = { scope: 'sound' as const };
  return [
    { method: 'GET', path: '/v1/music/:id/lyric-video', profiles: API_PROFILES, auth, dialect: 'moonpie', handler: (rc) => service.options(rc.principal as Principal, param(rc)) },
    {
      method: 'POST', path: '/v1/music/:id/lyric-video/lines', profiles: API_PROFILES, auth, dialect: 'moonpie', generation: true,
      handler: async (rc) => {
        refuseInIncognito(rc, 'Timed lyrics');
        const principal = rc.principal as Principal;
        const record = api.job(principal, param(rc), ['music'], 'Unknown song id');
        if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This song is not finished yet');
        if (record.params.public.instrumental === true) throw unprocessable('An instrumental has no words to listen for');
        const options = await service.options(principal, record.id);
        if (!options.lines.length) await service.listen(api.caller(rc, principal), record, options.duration);
        return service.options(principal, record.id);
      },
    },
    {
      method: 'POST', path: '/v1/music/:id/lyric-video', profiles: API_PROFILES, auth, dialect: 'moonpie', generation: true,
      handler: async (rc) => {
        refuseInIncognito(rc, 'A lyric video');
        const principal = rc.principal as Principal;
        return api.created(rc, null, [await service.make(api.caller(rc, principal), principal, param(rc), body(rc))]);
      },
    },
  ];
}
