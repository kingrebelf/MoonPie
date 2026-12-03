import { existsSync } from 'node:fs';
import {
  KOKORO_LETTER, languageName, voiceEngineForLanguage, voiceTranslateTargets,
  type TimedSegment, type TranslateOptions, type TranslatePreview, type TranslateTarget, type VoiceEngine,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { refuseInIncognito } from '../incognito.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import type { AvatarStudio } from './avatar-studio.js';
import type { Caller } from './kinds.js';
import type { JobRecord } from './jobs.js';
import { engineModel, type ResolvedVoice } from './voices.js';

/**
 * Translate a talking video (docs/AVATAR-STUDIO.md "Translate"), the way HeyGen's video translate works, without a
 * reshoot: the video's speech is transcribed with timings (faster-whisper), the lines are translated to fit their
 * times (TranslateService, docs/TRANSLATE.md), each line is spoken in the person's voice by an engine that speaks the
 * language, and the parts are laid back on the original timeline (pauses stretched or shortened, a line sped up a
 * little when it must be). Then:
 *   relipsync (default)  the original video is lip-synced again to the new audio (LatentSync on its own frames);
 *   rerender             a profile's video is made again from the profile with the new audio (its settings kept).
 * The result is a new avatar video ("<name> (Spanish)", `parent_id` the original); the original is never changed.
 */

export const AVATAR_TRANSLATE_PREPARER = 'avatar_translate';
const STT_TIMEOUT_MS = 30 * 60_000;
const SPEECH_TIMEOUT_MS = 2 * 3_600_000;
const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
/** At most this many lines in one translation (the UI sends one per original line). */
export const MAX_TRANSLATE_SEGMENTS = 500;
const MAX_SEGMENT_TEXT = 4096;
/** Speech jobs of one translation in flight at once (the rest wait their turn, as in `speech-pro.ts`). */
const SPEECH_WINDOW = 2;

/**
 * Timed lines a caller (or the translator) gave: at most {@link MAX_TRANSLATE_SEGMENTS}; finite times with
 * `0 <= start <= end <= videoSeconds + 5`; text 1 to 4096 characters. 422 otherwise. Each line becomes a hidden speech
 * job and its times size the worker's audio buffer, so neither may be unbounded.
 */
export function checkSegments(raw: unknown, videoSeconds: number, field = 'segments'): TimedSegment[] {
  if (!Array.isArray(raw) || raw.length === 0) throw unprocessable('segments must be a list of {start, end, text}', field);
  if (raw.length > MAX_TRANSLATE_SEGMENTS) throw unprocessable(`at most ${MAX_TRANSLATE_SEGMENTS} segments`, field);
  const limit = (videoSeconds > 0 && Number.isFinite(videoSeconds) ? videoSeconds : 3600) + 5;
  return raw.map((s, index) => {
    if (!isRecord(s) || typeof s.start !== 'number' || typeof s.end !== 'number' || typeof s.text !== 'string') throw unprocessable('segments must be a list of {start, end, text}', field);
    const { start, end, text } = s;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || end > limit) {
      throw unprocessable(`segment ${index + 1}: start and end must be times within the video (0 to ${Math.round(limit)} s, end not before start)`, field);
    }
    if (text.length < 1 || text.length > MAX_SEGMENT_TEXT) throw unprocessable(`segment ${index + 1}: text must be 1 to ${MAX_SEGMENT_TEXT} characters`, field);
    return { start, end, text };
  });
}

export type AvatarTranslateMode = 'relipsync' | 'rerender';

interface TranslateMeta {
  from: string;
  language: string;
  mode: AvatarTranslateMode;
  voice: string;
  engine: string;
  source_language: string | null;
  /** The original lines with their times (seconds), once transcribed. */
  source_segments: TimedSegment[] | null;
  /** The translated lines, same times (given by the caller, or written by the preparer). */
  segments: TimedSegment[] | null;
  model: string | null;
  note: string | null;
}

/** The translated text the caller reviewed, back onto the original lines: one line each when the counts match. */
export function segmentsFromText(text: string, source: readonly TimedSegment[]): TimedSegment[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trim()).filter(Boolean);
  if (source.length && lines.length === source.length) return source.map((seg, i) => ({ ...seg, text: lines[i] as string }));
  const start = source.length ? (source[0] as TimedSegment).start : 0;
  const end = source.length ? (source[source.length - 1] as TimedSegment).end : 0;
  return [{ start, end, text: lines.join(' ') }];
}

export class AvatarTranslate {
  constructor(private readonly api: Api, private readonly studio: AvatarStudio) {}

  private get jobs() {
    return this.api.jobs;
  }

  private installed = (engine: VoiceEngine): boolean => this.api.pool.hasGenerator(engineModel(engine, this.api.config().voice_model, this.api.config().voice_engines));

  /** A finished avatar video of the caller. */
  private video(principal: Principal, id: string): JobRecord {
    const record = this.api.job(principal, id, ['avatar'], 'Unknown avatar video');
    if (record.params.meta.logical_op !== 'render') throw new ApiError(404, 'not_found', 'Unknown avatar video');
    if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'This video is not finished yet');
    if (!this.jobs.file(record, 'video.mp4')) throw new ApiError(409, 'conflict', 'This video has no file');
    return record;
  }

  /** The voice that speaks the translation (asked for, else the video's, else its profile's) and its engine family. */
  private voice(principal: Principal, record: JobRecord, asked: unknown): { voice: ResolvedVoice; source: { engine: VoiceEngine; voiceType: ResolvedVoice['type'] } } {
    const profileId = str(record.params.meta.profile_id);
    let profileVoice: string | null = null;
    if (profileId) {
      try {
        profileVoice = this.studio.profile(principal, profileId).voice;
      } catch {
        profileVoice = null;
      }
    }
    const id = str(asked) || str(record.params.public.voice) || profileVoice || '';
    if (!id) throw unprocessable('Choose the voice for the translation (voice): this video has none of its own', 'voice');
    const voice = this.api.voices?.resolve(principal, id) ?? null;
    if (!voice) throw unprocessable(`Unknown voice ${id}`, 'voice');
    const engine: VoiceEngine = voice.type === 'clone' ? (voice.preferredEngine ?? 'chatterbox') : 'kokoro';
    return { voice, source: { engine, voiceType: voice.type } };
  }

  private target(source: { engine: VoiceEngine; voiceType: ResolvedVoice['type'] }, language: string, requested?: string): TranslateTarget {
    const target = voiceEngineForLanguage(source, language, this.installed, requested);
    if (!target) throw unprocessable(`No speech engine on this server speaks ${languageName(language)} in this voice`, 'language');
    return target;
  }

  /** The video's lines with their times, transcribed once and kept on the video. */
  private async transcript(caller: Caller, record: JobRecord, stopped: () => boolean = () => false): Promise<{ language: string | null; segments: TimedSegment[] }> {
    const kept = record.params.meta.transcript;
    if (isRecord(kept) && Array.isArray(kept.segments) && kept.segments.length) return kept as { language: string | null; segments: TimedSegment[] };
    const model = this.api.config().voice_model;
    if (!this.api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', 'Translating a video needs a transcription, and the voice worker (faster-whisper) is not installed on this server');
    const file = this.jobs.file(record, 'video.mp4') as string;
    const job = this.jobs.submit({
      id: this.jobs.newId('voice'), kind: 'voice', model, op: 'stt', spec: { audio: { path: file }, format: 'auto' },
      public: { op: 'transcription', for: 'avatar translate' }, meta: { hidden: true, logical_op: 'stt', parent_id: record.id },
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
      if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `The transcription failed: ${done.error?.message ?? done.state}`);
      const result = done.params.result;
      const text = str(result.text).trim();
      if (!text) throw unprocessable('No words could be heard in this video: nothing to translate');
      let segments = Array.isArray(result.segments)
        ? (result.segments as unknown[]).filter((s): s is TimedSegment => isRecord(s) && typeof s.start === 'number' && typeof s.end === 'number' && typeof s.text === 'string' && s.text.trim() !== '')
        : [];
      // A voice worker without timings: the whole speech as one line over the video.
      if (!segments.length) segments = [{ start: 0, end: Number(record.params.result.seconds ?? 0) || 0, text }];
      const transcript = { language: str(result.language) || null, segments };
      this.jobs.patchMeta(record, { transcript });
      return transcript;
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

  private language(input: Record<string, unknown>): string {
    const language = typeof input.language === 'string' ? input.language.trim().toLowerCase() : '';
    if (!/^[a-z]{2,3}$/.test(language)) throw unprocessable('language must be a language code such as "es" or "fr"', 'language');
    return language;
  }

  private mode(record: JobRecord, value: unknown): AvatarTranslateMode {
    const mode = value === undefined || value === null ? 'relipsync' : value;
    if (mode !== 'relipsync' && mode !== 'rerender') throw unprocessable('mode must be relipsync or rerender', 'mode');
    if (mode === 'rerender' && !str(record.params.meta.profile_id)) throw unprocessable('Only a video made from a profile can be made again; use relipsync', 'mode');
    return mode;
  }

  view(record: JobRecord): Record<string, unknown> {
    return this.api.view(record);
  }

  // ---- routes -------------------------------------------------------------------------------------------------

  /** `GET /v1/avatars/videos/{id}/translate`: the languages this video can be translated into. */
  options(principal: Principal, id: string): TranslateOptions & { voice: string | null; video_modes: AvatarTranslateMode[] } {
    const record = this.video(principal, id);
    const kept = isRecord(record.params.meta.transcript) ? record.params.meta.transcript : null;
    const sourceLanguage = kept ? (str(kept.language) || null) : null;
    const modes: AvatarTranslateMode[] = str(record.params.meta.profile_id) ? ['relipsync', 'rerender'] : ['relipsync'];
    let voice: ReturnType<AvatarTranslate['voice']> | null = null;
    let reason: string | null = null;
    try {
      voice = this.voice(principal, record, undefined);
    } catch (error) {
      reason = error instanceof ApiError ? error.message : String(error);
    }
    return {
      job_id: record.id, kind: 'video', translatable: voice !== null, reason, source_engine: voice?.source.engine ?? '',
      source_language: sourceLanguage, source_text: kept && Array.isArray(kept.segments) ? (kept.segments as TimedSegment[]).map((s) => s.text).join(' ') : null,
      targets: voice ? voiceTranslateTargets(voice.source, this.installed, sourceLanguage) : [], voice: voice?.voice.id ?? null, video_modes: modes,
    };
  }

  /** `POST /v1/avatars/videos/{id}/translate/preview`: transcribe (once) and translate, nothing made. */
  async preview(rc: RouteContext, principal: Principal, id: string): Promise<TranslatePreview & { segments: TimedSegment[] }> {
    const input = isRecord(rc.req.body) ? rc.req.body : {};
    const record = this.video(principal, id);
    const language = this.language(input);
    const { source } = this.voice(principal, record, input.voice);
    const target = this.target(source, language, typeof input.engine === 'string' ? input.engine : undefined);
    if (!this.api.translator) throw new ApiError(503, 'model_unavailable', 'Translation is not available on this server');
    const transcript = await this.transcript(this.api.caller(rc, principal), record);
    const done = await this.api.translator.translateSource(principal, { language, segments: transcript.segments, from: transcript.language, kind: 'video' });
    const segments = done.segments ?? [];
    return {
      job_id: record.id, kind: 'video', language, source_language: transcript.language, source_text: transcript.segments.map((s) => s.text).join('\n'),
      text: segments.map((s) => s.text).join('\n'), target, model: done.model, segments,
    };
  }

  /** `POST /v1/avatars/videos/{id}/translate`: the translated video (a new job). */
  translate(rc: RouteContext, principal: Principal, id: string): JobRecord {
    refuseInIncognito(rc, 'A translated avatar video');
    const input = isRecord(rc.req.body) ? rc.req.body : {};
    const record = this.video(principal, id);
    const language = this.language(input);
    const mode = this.mode(record, input.mode);
    const { voice, source } = this.voice(principal, record, input.voice);
    const target = this.target(source, language, typeof input.engine === 'string' ? input.engine : undefined);
    const kept = isRecord(record.params.meta.transcript) ? record.params.meta.transcript : null;
    if (kept && str(kept.language) === language && input.text === undefined) throw unprocessable(`This video is already in ${languageName(language)}`, 'language');
    let segments: TimedSegment[] | null = null;
    const videoSeconds = Number(record.params.result.seconds ?? 0) || 0;
    if (input.segments !== undefined) {
      segments = checkSegments(input.segments, videoSeconds);
    } else if (typeof input.text === 'string' && input.text.trim()) {
      if (input.text.length > 20000) throw unprocessable('text must be at most 20000 characters', 'text');
      // Back onto the original lines (known once a preview transcribed the video).
      segments = checkSegments(segmentsFromText(input.text, kept && Array.isArray(kept.segments) ? (kept.segments as TimedSegment[]) : []), videoSeconds, 'text');
    }
    const baseName = str(record.params.meta.name) || 'Avatar video';
    const name = (typeof input.name === 'string' && input.name.trim() ? input.name.trim() : `${baseName} (${target.name})`).slice(0, 80);
    const meta: TranslateMeta = {
      from: record.id, language, mode, voice: voice.id, engine: target.engine, source_language: kept ? (str(kept.language) || null) : null,
      source_segments: kept && Array.isArray(kept.segments) ? (kept.segments as TimedSegment[]) : null, segments, model: null, note: target.note,
    };
    return this.studio.translatedVideo(rc, principal, record, mode, name, { translate: meta, prepare: { type: AVATAR_TRANSLATE_PREPARER } }, {
      translated_from: record.id, translation: { language, engine: target.engine, mode, note: target.note, go_between: target.go_between },
    });
  }

  // ---- the preparer -------------------------------------------------------------------------------------------

  /** Transcribe, translate, speak each line, then hand the timed parts to the worker. */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const meta = structuredClone(record.params.meta.translate as TranslateMeta);
    const caller = this.studio.callerOf(record);
    if (!caller.principal) throw new ApiError(401, 'unauthorized', 'the account that asked for this translation no longer exists');
    const stopped = (): boolean => this.jobs.cancelRequested(record.id);
    const save = (): void => {
      this.jobs.patchMeta(record, { translate: meta });
    };
    const source = this.jobs.get(meta.from);
    if (!source) throw new ApiError(404, 'not_found', 'The original video was deleted');
    await this.studio.waitPrepare(record);
    if (!meta.source_segments) {
      this.jobs.progress(record.id, 0.02, 'transcribing the original');
      const transcript = await this.transcript(caller, source, stopped);
      meta.source_segments = transcript.segments;
      meta.source_language = transcript.language;
      save();
    }
    if (!meta.segments) {
      if (!this.api.translator) throw new ApiError(503, 'model_unavailable', 'Translation is not available on this server');
      this.jobs.progress(record.id, 0.05, `translating into ${languageName(meta.language)}`);
      const done = await this.api.translator.translateSource(caller.principal, { language: meta.language, segments: meta.source_segments, from: meta.source_language, kind: 'video' });
      meta.segments = done.segments ?? [];
      meta.model = done.model;
      save();
    }
    // Checked again here: the lines may come from the translator, or from a job stored before the check existed.
    const spoken = (meta.segments ?? []).filter((seg) => typeof seg?.text === 'string' && seg.text.trim());
    if (!spoken.length) throw unprocessable('The translation is empty');
    const lines = checkSegments(spoken, Number(source.params.result.seconds ?? 0) || 0);
    // One speech job per line, at most SPEECH_WINDOW in flight (hidden jobs skip the voice queue limit, so a long
    // translation must not fill the voice workers' queue at once).
    const voice = this.api.voices?.resolve(caller.principal, meta.voice) ?? null;
    const engine = meta.engine as VoiceEngine;
    const children: JobRecord[] = [];
    const begin = (n: number): void => {
      if (n >= lines.length || children[n]) return;
      const seg = lines[n] as TimedSegment;
      const body: Record<string, unknown> = { engine, input: seg.text, response_format: 'wav', markup: false };
      if (voice && !(voice.type === 'builtin' && engine !== 'kokoro')) body.voice = voice.id;
      if (engine === 'chatterbox_mtl') body.language = meta.language;
      if (engine === 'kokoro' && KOKORO_LETTER[meta.language]) body.language = KOKORO_LETTER[meta.language];
      children[n] = this.api.gen.speech(caller, body, this.api.config().voice_model, null, voice, {
        engineModels: this.api.config().voice_engines, splitHelpers: 0, meta: { hidden: true, parent_id: record.id, translate_part: true },
      });
    };
    const parts: { path: string; start: number; end: number }[] = [];
    try {
      for (const [index, seg] of lines.entries()) {
        for (let ahead = index; ahead < index + SPEECH_WINDOW; ahead += 1) begin(ahead);
        const job = children[index] as JobRecord;
        this.jobs.progress(record.id, 0.1 + 0.15 * (index / lines.length), `speaking line ${index + 1} of ${lines.length}`);
        let done: JobRecord;
        for (;;) {
          if (stopped()) throw new ApiError(409, 'conflict', 'cancelled');
          try {
            done = await this.jobs.wait(job.id, 1000);
            break;
          } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 504) throw error;
            if (Date.now() - job.createdAt * 1000 > SPEECH_TIMEOUT_MS) throw new ApiError(504, 'upstream_error', 'The speech took too long');
          }
        }
        if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', `Line ${index + 1} could not be spoken: ${done.error?.message ?? done.state}`);
        const name = done.outputs.find((file) => /\.(wav|mp3|flac|ogg|opus|aac)$/i.test(file));
        const file = name ? this.jobs.file(done, name) : null;
        if (!file || !existsSync(file)) throw new ApiError(502, 'upstream_error', `Line ${index + 1} has no audio`);
        parts.push({ path: file, start: seg.start, end: seg.end });
      }
    } catch (error) {
      // Also when a submission threw: the lines already submitted are cancelled.
      for (const job of children) if (job && this.jobs.isActive(job.id)) void this.jobs.cancel(job.id).catch(() => undefined);
      throw error;
    }
    record.params.public.translation = { ...(isRecord(record.params.public.translation) ? record.params.public.translation : {}), source_language: meta.source_language, model: meta.model, lines: meta.segments };
    this.jobs.progress(record.id, 0.25, 'translated and spoken: lip-syncing');
    if (this.api.pool.worker(record.model)?.devSpec) return {};
    return { audio_parts: parts, audio: { path: (parts[0] as { path: string }).path } };
  }
}


/** `/v1/avatars/videos/{id}/translate*` (scope `avatar`). */
export function avatarTranslateRoutes(translate: AvatarTranslate): RouteDef[] {
  const routes: RouteDef[] = [];
  const id = (rc: RouteContext): string => (rc.req.params as Record<string, string | undefined>).id ?? '';
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, principal: Principal) => unknown, generation = false): void => {
    routes.push({ method, path, profiles: API_PROFILES, auth: { scope: 'avatar' }, generation, handler: (rc) => handler(rc, rc.principal as Principal) });
  };
  add('GET', '/v1/avatars/videos/:id/translate', (rc, who) => translate.options(who, id(rc)));
  add('POST', '/v1/avatars/videos/:id/translate/preview', (rc, who) => translate.preview(rc, who, id(rc)), true);
  add('POST', '/v1/avatars/videos/:id/translate', (rc, who) => {
    const job = translate.translate(rc, who, id(rc));
    void rc.reply.code(202);
    return { jobs: [translate.view(job)], ...translate.view(job) };
  }, true);
  return routes;
}
