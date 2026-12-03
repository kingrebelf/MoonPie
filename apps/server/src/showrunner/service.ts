import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  EMOTION_PRESETS, FILM_ASPECTS, FILM_FPS, FILM_FRAME, FILM_LENGTHS, FILM_LIMITS, FILM_MIX_DEFAULT, FILM_MODES, FILM_PICTURE, FILM_RESOLUTIONS,
  VIDEO_EXTEND_OVERLAP, blankShot, clipsNeeded, filmEta, filmTimeline, plainStoryboard, shotLength, videoFramesFor,
  type Film, type FilmAspect, type FilmCastMember, type FilmLength, type FilmMix, type FilmMode, type FilmNarrator, type FilmPart, type FilmPartState,
  type FilmResolution, type FilmShot, type FilmShotView, type FilmStatus, type FilmSummary, type FilmTake, type PriorityClass,
} from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import type { CastService } from '../cast/service.js';
import { callerFor, jsonObjectIn, ownerOf, ownership, principalOf, textField, unprocessable, type Owned } from '../cast/owner.js';
import type { Api } from '../generators/api.js';
import type { JobRecord } from '../generators/jobs.js';
import { trailingFrames } from '../generators/video-extend.js';
import type { ResolvedVoice } from '../generators/voices.js';
import { ApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { assembleFilm, mediaSeconds, sampleFrames, type AssembleInput, type ShotSource } from './assemble.js';
import type { ShowrunnerConfig } from './config.js';
import { DAILIES_SCHEMA, DAILIES_SYSTEM, STORYBOARD_SCHEMA, STORYBOARD_SYSTEM, parseStoryboard, storyboardPrompt, type StoryboardAsk } from './storyboard.js';

/**
 * Showrunner (docs/SHOWRUNNER.md). A film is one row: its storyboard and, per shot, what was made for it. Everything
 * a film needs is an ordinary generator job (pictures, speech, clips, a score, sounds); when one finishes its file is
 * copied into the film's own folder, so the film does not depend on the library keeping the job. `advance` looks at
 * the row and starts whatever is missing: it is run after every finished job of the film, on a timer and at start-up,
 * so a film carries on after a restart. Filming runs in the `batch` class.
 */

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS films (
    id TEXT PRIMARY KEY,
    key_id TEXT,
    user_id TEXT,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
  );
  CREATE INDEX IF NOT EXISTS films_user ON films(user_id);
  CREATE INDEX IF NOT EXISTS films_key ON films(key_id);
  CREATE INDEX IF NOT EXISTS films_status ON films(status);
`;

type PartStored = 'none' | 'waiting' | 'ready' | 'failed';

interface Part {
  job: string | null;
  state: PartStored;
  /** File name inside the film's folder. */
  file: string | null;
  error: string | null;
  /** Times it was tried since the last roll. */
  tries: number;
  /** What it was made from (the prompt, the line and voice): a different value now means it is stale. */
  sig: string;
  /** Goes up with every new file, so its address changes and browsers fetch it again. */
  rev: number;
  seconds?: number | null;
}

interface Clip {
  job: string | null;
  state: 'waiting' | 'ready' | 'failed';
  file: string | null;
  /** Frames at its start that repeat the end of the clip before it. */
  overlap: number;
  seconds: number;
}

interface Take {
  n: number;
  state: 'waiting' | 'ready' | 'failed';
  clips: Clip[];
  /** Clips the take is made of. */
  want: number;
  error: string | null;
  tries: number;
  /** Made by the dailies check, not asked for. */
  auto: boolean;
  checked: boolean;
  verdict: { ok: boolean; reason: string } | null;
}

interface Shot extends FilmShot {
  keyframe: Part;
  voice: Part;
  sfx: Part;
  takes: Take[];
}

interface FilmData {
  premise: string;
  length: FilmLength;
  style: string;
  score: string;
  mode: FilmMode;
  aspect: FilmAspect;
  resolution: FilmResolution;
  narrator: FilmNarrator;
  cast: string[];
  shots: Shot[];
  music: Part;
  mix: FilmMix;
  notes: string[];
  storyboard_source: 'model' | 'plain' | null;
  message: string | null;
  start_at: number | null;
  /** Draw the pictures as soon as the storyboard is written. */
  pictures: boolean;
  /** Filming started from a retake: only shots with a take are filmed; the others stay slow pans over their pictures. */
  retake_only?: boolean;
  cut: { job: string; seconds: number; made_at: number; sig: string; subtitles: boolean } | null;
}

export interface FilmRow extends Owned {
  id: string;
  title: string;
  status: FilmStatus;
  data: FilmData;
  createdAt: number;
  updatedAt: number;
}

interface DbRow {
  [column: string]: unknown;
  id: string;
  key_id: string | null;
  user_id: string | null;
  title: string;
  status: FilmStatus;
  data: string;
  created_at: number;
  updated_at: number;
}

const ID = /^film_[a-z0-9]{12}$/;
const SHOT_ID = /^s[a-z0-9]{6,10}$/;
const newPart = (): Part => ({ job: null, state: 'none', file: null, error: null, tries: 0, sig: '', rev: 0 });
const lowerId = (length: number): string => randomId(length).toLowerCase().replace(/[^a-z0-9]/g, 'x');
const newShotId = (): string => `s${lowerId(8)}`;
const sha = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 16);
const FINAL = 99;
/** Jobs of one film of each kind that wait or run at once (clips: `video_window`). */
const WINDOW = { image: 4, voice: 3, sound: 2 } as const;
const EDITABLE: readonly FilmStatus[] = ['storyboard', 'done', 'failed', 'cancelled', 'scheduled'];

type SubmitOutcome = 'ok' | 'later' | { skip: string } | { stop: string };

export class Showrunner {
  /** Films being advanced or changed: one thing at a time per film. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** One film is assembled at a time on this server. */
  private assembling: Promise<unknown> = Promise.resolve();
  private readonly stopAssembly = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** Root of the films' own folders. */
  readonly root: string;

  constructor(private readonly api: Api, private readonly cast: () => CastService | null, private readonly config: () => ShowrunnerConfig) {
    api.ctx.db.exec(SCHEMA);
    this.root = join(api.ctx.paths.outputs, 'films');
  }

  private get db() {
    return this.api.ctx.db;
  }

  private get jobs() {
    return this.api.jobs;
  }

  private get log() {
    return this.api.ctx.log;
  }

  // ---- rows -----------------------------------------------------------------------------------------------------

  private parse(row: DbRow): FilmRow {
    const data = JSON.parse(row.data) as FilmData;
    return { id: row.id, keyId: row.key_id, userId: row.user_id, title: row.title, status: row.status, data, createdAt: row.created_at, updatedAt: row.updated_at };
  }

  raw(id: string): FilmRow | null {
    if (!ID.test(id)) return null;
    const row = this.db.get<DbRow>('SELECT * FROM films WHERE id = ?', id);
    return row ? this.parse(row) : null;
  }

  private save(row: FilmRow): void {
    row.updatedAt = nowS();
    this.db.run('UPDATE films SET title = ?, status = ?, data = ?, updated_at = ? WHERE id = ?', row.title, row.status, JSON.stringify(row.data), row.updatedAt, row.id);
  }

  get(principal: Principal, id: string): FilmRow {
    const row = this.raw(id);
    if (!row || !ownership(this.api, principal, row)) throw new ApiError(404, 'not_found', 'Unknown film');
    return row;
  }

  list(principal: Principal): FilmRow[] {
    return this.db.all<DbRow>('SELECT * FROM films ORDER BY updated_at DESC LIMIT 1000').map((row) => this.parse(row)).filter((row) => ownership(this.api, principal, row) !== null);
  }

  limit(): number {
    return this.config().max_films_per_owner;
  }

  dir(id: string): string {
    return join(this.root, id);
  }

  private path(row: FilmRow, file: string | null): string | null {
    if (!file) return null;
    const full = join(this.dir(row.id), file);
    return existsSync(full) ? full : null;
  }

  /** Run `fn` when nothing else is changing this film. */
  private exclusive<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
    const before = this.chains.get(id) ?? Promise.resolve();
    const run = before.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined).finally(() => {
      if (this.chains.get(id) === tail) this.chains.delete(id);
    });
    this.chains.set(id, tail);
    return run;
  }

  // ---- what a shot is made from -----------------------------------------------------------------------------------

  private pictureSig(data: FilmData, shot: Shot): string {
    return sha(`${shot.picture}\n${data.style}\n${data.aspect}\n${shot.cast.join(',')}`);
  }

  private narrator(principal: Principal, data: FilmData): { body: Record<string, unknown>; voice: ResolvedVoice | null; name: string | null } {
    const narrator = data.narrator;
    const cast = this.cast();
    if (narrator.character && cast) {
      const character = cast.raw(narrator.character);
      if (character) {
        try {
          const fields = cast.speechFields(principal, cast.get(principal, character.id));
          if (fields) return { ...fields, name: character.name };
        } catch {
          // The character is gone or no longer shared: the default voice speaks.
        }
      }
    }
    if (narrator.voice) {
      const body: Record<string, unknown> = { voice: narrator.voice };
      if (narrator.engine) body.engine = narrator.engine;
      if (narrator.preset) body.preset = narrator.preset;
      if (typeof narrator.speed === 'number') body.speed = narrator.speed;
      let voice: ResolvedVoice | null = null;
      try {
        voice = this.api.voices?.resolve(principal, narrator.voice) ?? null;
      } catch {
        return { body: { voice: 'af_heart' }, voice: null, name: null };
      }
      return { body, voice, name: voice?.name ?? narrator.voice };
    }
    return { body: { voice: 'af_heart' }, voice: null, name: null };
  }

  private voiceSig(shot: Shot, body: Record<string, unknown>): string {
    return sha(`${shot.narration}\n${JSON.stringify(body)}`);
  }

  private lengths(data: FilmData): { lengths: number[]; spoken: (number | null)[] } {
    const spoken = data.shots.map((shot) => (shot.narration.trim() && shot.voice.state === 'ready' && typeof shot.voice.seconds === 'number' ? shot.voice.seconds : null));
    return { lengths: data.shots.map((shot, index) => shotLength(shot, spoken[index] ?? null)), spoken };
  }

  /** The take on the timeline: the one chosen when it is ready, else the newest ready one. */
  private chosenTake(data: FilmData, shot: Shot): Take | null {
    if (data.mode !== 'film') return null;
    const chosen = shot.takes[shot.take];
    if (chosen?.state === 'ready') return chosen;
    return [...shot.takes].reverse().find((take) => take.state === 'ready') ?? null;
  }

  // ---- views ----------------------------------------------------------------------------------------------------

  private partView(row: FilmRow, part: Part, url: string): FilmPart {
    const job = part.job && part.state === 'waiting' ? this.jobs.get(part.job) : null;
    const state: FilmPartState = part.state === 'waiting' ? (job && job.state === 'running' ? 'working' : 'waiting') : part.state;
    return { state, job_id: part.job, progress: part.state === 'ready' ? 1 : (job?.progress ?? 0), url: part.state === 'ready' && part.file ? `/v1/films/${row.id}/${url}?v=${part.rev}` : null, error: part.state === 'failed' ? part.error : null };
  }

  private takeView(row: FilmRow, shot: Shot, take: Take): FilmTake {
    const active = take.clips.find((clip) => clip.state === 'waiting');
    const job = active?.job ? this.jobs.get(active.job) : null;
    const done = take.clips.filter((clip) => clip.state === 'ready').length;
    const state: FilmPartState = take.state === 'waiting' ? (job?.state === 'running' || done > 0 ? 'working' : 'waiting') : take.state;
    return {
      n: take.n, state, job_id: active?.job ?? take.clips[take.clips.length - 1]?.job ?? null,
      progress: take.state === 'ready' ? 1 : Math.min(0.99, (done + (job?.progress ?? 0)) / Math.max(1, take.want)),
      url: take.state === 'ready' ? `/v1/films/${row.id}/shots/${shot.id}/takes/${take.n}?v=${take.clips.length}` : null,
      error: take.state === 'failed' ? take.error : null, seconds: take.state === 'ready' ? Math.round(take.clips.reduce((sum, clip) => sum + (clip.state === 'ready' ? clip.seconds - clip.overlap / FILM_FPS : 0), 0) * 100) / 100 : null,
      clips: take.want, verdict: take.verdict,
    };
  }

  private castView(principal: Principal, data: FilmData): FilmCastMember[] {
    const cast = this.cast();
    return data.cast.map((id) => {
      const character = cast?.raw(id) ?? null;
      let available = false;
      if (character && cast) {
        try {
          cast.get(principal, id);
          available = true;
        } catch {
          available = false;
        }
      }
      return { id, name: character && available ? character.name : 'Deleted character', available, portrait_url: character && available && cast?.pictureFile(character, 'portrait') ? `/v1/cast/${id}/pictures/portrait` : null };
    });
  }

  private cutSig(row: FilmRow): string {
    const data = row.data;
    return sha(JSON.stringify({
      a: data.aspect, r: data.resolution, m: data.mode, mix: data.mix, music: [data.music.state, data.music.rev],
      shots: data.shots.map((shot) => {
        const take = this.chosenTake(data, shot);
        return [shot.id, shot.narration, shot.seconds, shot.hold, shot.offset, take ? [take.n, take.clips.length] : null, shot.keyframe.rev, shot.voice.state, shot.voice.rev, shot.sfx.state, shot.sfx.rev];
      }),
    }));
  }

  private progress(row: FilmRow): Film['progress'] {
    const data = row.data;
    let clipsTotal = 0;
    let clipsDone = 0;
    let filmed = 0;
    const { lengths } = this.lengths(data);
    data.shots.forEach((shot, index) => {
      const take = shot.takes[shot.takes.length - 1];
      if (data.mode === 'film') {
        const want = take?.want ?? clipsNeeded(lengths[index] as number, this.config().max_clips_per_shot);
        clipsTotal += want;
        clipsDone += take ? (take.state === 'ready' ? want : take.clips.filter((clip) => clip.state === 'ready').length) : 0;
        if (this.chosenTake(data, shot)) filmed += 1;
      } else if (shot.keyframe.state === 'ready') filmed += 1;
    });
    return {
      shots: data.shots.length, filmed, pictures: data.shots.filter((shot) => shot.keyframe.state === 'ready').length,
      spoken: data.shots.filter((shot) => shot.voice.state === 'ready').length, clips_total: clipsTotal, clips_done: clipsDone,
      eta_s: row.status === 'filming' && data.mode === 'film' ? filmEta(clipsTotal - clipsDone, this.config().clip_minutes) : null,
    };
  }

  view(principal: Principal, row: FilmRow): Film {
    const data = row.data;
    const { lengths, spoken } = this.lengths(data);
    const timeline = filmTimeline(lengths, spoken, data.mix.crossfade);
    const shots: FilmShotView[] = data.shots.map((shot, index) => {
      const { keyframe, voice, sfx, takes, ...plain } = shot;
      return {
        ...plain, index,
        keyframe: this.partView(row, keyframe, `shots/${shot.id}/picture`),
        keyframe_stale: keyframe.state === 'ready' && keyframe.sig !== this.pictureSig(data, shot),
        voice: { ...this.partView(row, voice, `shots/${shot.id}/voice`), seconds: voice.state === 'ready' ? (voice.seconds ?? null) : null },
        takes: takes.map((take) => this.takeView(row, shot, take)),
        sfx: this.partView(row, sfx, `shots/${shot.id}/sound`),
        start: (timeline.shots[index] as { start: number }).start, length: lengths[index] as number,
      };
    });
    const cutJob = data.cut ? this.jobs.get(data.cut.job) : null;
    return {
      id: row.id, object: 'film', title: row.title, premise: data.premise, length: data.length, style: data.style, score: data.score, mode: data.mode, aspect: data.aspect,
      resolution: data.resolution, narrator: data.narrator, narrator_name: this.narrator(principal, data).name, cast: this.castView(principal, data), status: row.status,
      message: data.message, notes: data.notes, storyboard_source: data.storyboard_source, shots,
      music: { ...this.partView(row, data.music, 'music'), seconds: data.music.state === 'ready' ? (data.music.seconds ?? null) : null },
      mix: data.mix, seconds: timeline.total, start_at: data.start_at, progress: this.progress(row),
      cut: data.cut && cutJob
        ? { job_id: cutJob.id, seconds: data.cut.seconds, url: `/v1/jobs/${cutJob.id}/video`, poster_url: `/v1/jobs/${cutJob.id}/poster`, subtitles_url: this.path(row, 'cut.srt') ? `/v1/films/${row.id}/subtitles` : null, made_at: data.cut.made_at }
        : null,
      cut_stale: data.cut !== null && cutJob !== null && data.cut.sig !== this.cutSig(row),
      owner: ownership(this.api, principal, row) === 'other' ? 'other' : 'you', created_at: row.createdAt, updated_at: row.updatedAt,
    };
  }

  summary(row: FilmRow): FilmSummary {
    const data = row.data;
    const progress = this.progress(row);
    const { lengths, spoken } = this.lengths(data);
    const first = data.shots.find((shot) => shot.keyframe.state === 'ready');
    const cutJob = data.cut ? this.jobs.get(data.cut.job) : null;
    return {
      id: row.id, object: 'film', title: row.title, status: row.status, message: data.message, length: data.length, mode: data.mode, shots: data.shots.length, filmed: progress.filmed,
      seconds: filmTimeline(lengths, spoken, data.mix.crossfade).total,
      poster_url: cutJob ? `/v1/jobs/${cutJob.id}/poster` : first ? `/v1/films/${row.id}/shots/${first.id}/picture?v=${first.keyframe.rev}` : null,
      start_at: data.start_at, created_at: row.createdAt, updated_at: row.updatedAt,
    };
  }

  /** The file behind one of a film's addresses. */
  file(principal: Principal, id: string, what: 'picture' | 'voice' | 'sound' | 'take' | 'music' | 'subtitles', shotId?: string, takeN?: number): string {
    const row = this.get(principal, id);
    const missing = new ApiError(404, 'not_found', 'This has not been made yet');
    if (what === 'music') return this.path(row, row.data.music.state === 'ready' ? row.data.music.file : null) ?? fail(missing);
    if (what === 'subtitles') return this.path(row, 'cut.srt') ?? fail(missing);
    const shot = row.data.shots.find((entry) => entry.id === shotId);
    if (!shot) throw new ApiError(404, 'not_found', 'Unknown shot');
    if (what === 'take') {
      const take = shot.takes.find((entry) => entry.n === takeN);
      // A take of several clips plays its first clip here; the timeline joins them.
      return this.path(row, take?.state === 'ready' ? (take.clips.find((clip) => clip.state === 'ready')?.file ?? null) : null) ?? fail(missing);
    }
    const part = what === 'picture' ? shot.keyframe : what === 'voice' ? shot.voice : shot.sfx;
    return this.path(row, part.state === 'ready' ? part.file : null) ?? fail(missing);
  }

  // ---- request fields -------------------------------------------------------------------------------------------

  private castField(principal: Principal, raw: unknown, field = 'cast'): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string')) throw unprocessable(`${field} must be a list of character ids`, field);
    const ids = [...new Set(raw as string[])];
    if (ids.length > FILM_LIMITS.cast) throw unprocessable(`A film has at most ${FILM_LIMITS.cast} cast members`, field);
    const cast = this.cast();
    for (const id of ids) {
      if (!cast) throw unprocessable('Cast is not available on this server', field);
      cast.get(principal, id);
    }
    return ids;
  }

  private narratorField(principal: Principal, raw: unknown): FilmNarrator {
    if (raw === undefined || raw === null) return {};
    if (!isRecord(raw)) throw unprocessable('narrator must be an object: {character} or {voice}', 'narrator');
    const out: FilmNarrator = {};
    if (typeof raw.character === 'string' && raw.character) {
      const cast = this.cast();
      if (!cast) throw unprocessable('Cast is not available on this server', 'narrator');
      const character = cast.get(principal, raw.character);
      if (!cast.speechFields(principal, character)) throw unprocessable(`${character.name} has no voice you can speak with: give the character a voice, or pick a voice for the narrator`, 'narrator');
      out.character = character.id;
      return out;
    }
    if (typeof raw.voice === 'string' && raw.voice) {
      if (raw.voice.length > 64) throw unprocessable('narrator.voice is not a voice id', 'narrator');
      if (/^[vb][0-9a-f]{8}$/.test(raw.voice) && !this.api.voices?.resolve(principal, raw.voice)) throw unprocessable(`Unknown voice ${raw.voice}`, 'narrator');
      out.voice = raw.voice;
      if (typeof raw.engine === 'string' && /^[a-z_]{2,24}$/.test(raw.engine) && raw.engine !== 'auto') out.engine = raw.engine;
      if (typeof raw.preset === 'string' && EMOTION_PRESETS.some((preset) => preset.id === raw.preset)) out.preset = raw.preset;
      if (typeof raw.speed === 'number' && raw.speed >= 0.5 && raw.speed <= 2) out.speed = raw.speed;
    }
    return out;
  }

  private choice<T extends string | number>(input: Record<string, unknown>, field: string, choices: readonly T[], fallback: T): T {
    const value = input[field];
    if (value === undefined || value === null) return fallback;
    if (!(choices as readonly unknown[]).includes(value)) throw unprocessable(`${field} must be one of: ${choices.join(', ')}`, field);
    return value as T;
  }

  private shotFields(principal: Principal, raw: unknown, index: number, before: Shot | null, filmCast: readonly string[]): Shot {
    if (!isRecord(raw)) throw unprocessable(`shots[${index}] must be an object`, 'shots');
    const shot: Shot = before ? { ...before } : { ...blankShot(newShotId()), keyframe: newPart(), voice: newPart(), sfx: newPart(), takes: [] };
    const text = (field: 'narration' | 'picture' | 'motion' | 'sound'): void => {
      if (raw[field] === undefined) return;
      try {
        shot[field] = textField(raw, field, FILM_LIMITS[field]).replace(/\s*\n\s*/g, ' ');
      } catch (error) {
        throw error instanceof ApiError ? unprocessable(`Shot ${index + 1}: ${error.message}`, 'shots') : error;
      }
    };
    text('narration');
    text('picture');
    text('motion');
    text('sound');
    if (raw.cast !== undefined) shot.cast = this.castField(principal, raw.cast, 'shots').filter((id) => filmCast.includes(id));
    else shot.cast = shot.cast.filter((id) => filmCast.includes(id));
    const number = (field: 'seconds' | 'hold' | 'offset', low: number, high: number): void => {
      const value = raw[field];
      if (value === undefined || value === null) return;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < low || value > high) throw unprocessable(`Shot ${index + 1}: ${field} must be a number from ${low} to ${high}`, 'shots');
      shot[field] = Math.round(value * 100) / 100;
    };
    number('seconds', 1, FILM_LIMITS.max_shot_s);
    number('hold', -FILM_LIMITS.max_shot_s, FILM_LIMITS.max_shot_s);
    number('offset', 0, FILM_LIMITS.max_shot_s);
    if (raw.take !== undefined && raw.take !== null) {
      if (typeof raw.take !== 'number' || !Number.isInteger(raw.take) || raw.take < 0 || (raw.take >= shot.takes.length && raw.take !== 0)) throw unprocessable(`Shot ${index + 1}: take must be the number of one of its takes`, 'shots');
      shot.take = raw.take;
    }
    if (!shot.narration && !shot.picture) throw unprocessable(`Shot ${index + 1} is empty: give it a picture or a line`, 'shots');
    return shot;
  }

  private mixField(before: FilmMix, raw: unknown): FilmMix {
    if (raw === undefined || raw === null) return before;
    if (!isRecord(raw)) throw unprocessable('mix must be an object', 'mix');
    const mix = { ...before };
    for (const field of ['narration', 'music', 'sound'] as const) {
      const value = raw[field];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !(value >= 0 && value <= 1.5)) throw unprocessable(`mix.${field} must be a number from 0 to 1.5`, 'mix');
      mix[field] = Math.round(value * 100) / 100;
    }
    if (raw.crossfade !== undefined) {
      if (typeof raw.crossfade !== 'number' || !(raw.crossfade >= 0 && raw.crossfade <= FILM_LIMITS.crossfade_max_s)) throw unprocessable(`mix.crossfade must be a number from 0 to ${FILM_LIMITS.crossfade_max_s}`, 'mix');
      mix.crossfade = Math.round(raw.crossfade * 100) / 100;
    }
    for (const field of ['duck', 'subtitles'] as const) {
      if (raw[field] === undefined) continue;
      if (typeof raw[field] !== 'boolean') throw unprocessable(`mix.${field} must be true or false`, 'mix');
      mix[field] = raw[field] as boolean;
    }
    return mix;
  }

  // ---- create and change ----------------------------------------------------------------------------------------

  create(principal: Principal, input: Record<string, unknown>): FilmRow {
    const premise = textField(input, 'premise', FILM_LIMITS.premise);
    if (premise.length < 8) throw unprocessable('Write the premise: a sentence or a paragraph about the film', 'premise');
    const limit = this.limit();
    const owner = ownerOf(principal);
    const count = (owner.keyId ? this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM films WHERE key_id = ?', owner.keyId) : this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM films WHERE user_id = ?', owner.userId))?.n ?? 0;
    if (limit > 0 && count >= limit) throw new ApiError(409, 'conflict', `You have ${limit} films, the most one account may keep: delete one first`);
    const now = nowS();
    const data: FilmData = {
      premise, length: this.choice(input, 'length', FILM_LENGTHS, 60), style: textField(input, 'style', FILM_LIMITS.style), score: textField(input, 'score', FILM_LIMITS.score),
      mode: this.choice(input, 'mode', FILM_MODES, 'film'), aspect: this.choice(input, 'aspect', FILM_ASPECTS, '16:9'), resolution: this.choice(input, 'resolution', FILM_RESOLUTIONS, '480p'),
      narrator: this.narratorField(principal, input.narrator), cast: this.castField(principal, input.cast), shots: [], music: newPart(), mix: { ...FILM_MIX_DEFAULT }, notes: [],
      storyboard_source: null, message: 'Writing the storyboard', start_at: null, pictures: input.pictures !== false, cut: null,
    };
    const title = textField(input, 'title', FILM_LIMITS.title) || premise.split(/[.!?\n]/)[0]?.slice(0, 60).trim() || 'Untitled film';
    const row: FilmRow = { id: `film_${lowerId(12)}`, ...owner, title, status: 'writing', data, createdAt: now, updatedAt: now };
    this.db.run('INSERT INTO films (id, key_id, user_id, title, status, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', row.id, row.keyId, row.userId, row.title, row.status, JSON.stringify(data), now, now);
    mkdirSync(this.dir(row.id), { recursive: true, mode: 0o750 });
    void this.write(row.id, textField(input, 'title', FILM_LIMITS.title) === '');
    return row;
  }

  /** Ask the language model for the storyboard (or build a plain one), then start on the pictures. */
  private async write(id: string, retitle: boolean): Promise<void> {
    const before = this.raw(id);
    if (!before || before.status !== 'writing') return;
    const principal = principalOf(this.api.ctx, before);
    const data = before.data;
    const cast = this.cast();
    const ask: StoryboardAsk = {
      premise: data.premise, length: data.length, style: data.style,
      cast: data.cast.flatMap((castId) => {
        const character = cast?.raw(castId);
        return character ? [{ id: castId, name: character.name, look: character.data.look || character.data.description }] : [];
      }),
    };
    let drafted: { title: string; score: string; shots: Omit<FilmShot, 'id'>[] } | null = null;
    let note: string | null = null;
    if (principal && principalAllows(principal, 'llm')) {
      try {
        const admission = this.api.ctx.llm.admit(principal, this.config().llm_model ?? undefined, 'interactive');
        const result = await this.api.ctx.llm.runJson({
          admission,
          requestId: `req_film${randomId(16)}`,
          route: '/v1/films',
          kind: 'chat',
          body: {
            model: admission.model.id,
            messages: [{ role: 'system', content: STORYBOARD_SYSTEM }, { role: 'user', content: storyboardPrompt(ask) }],
            max_tokens: 6000,
            temperature: 0.8,
            chat_template_kwargs: { enable_thinking: false },
            response_format: { type: 'json_schema', json_schema: { name: 'storyboard', strict: true, schema: STORYBOARD_SCHEMA } },
          },
          clientIp: null,
          incognito: false,
          signal: AbortSignal.timeout(300_000),
        });
        const reply = (result.body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
        const parsed = jsonObjectIn(typeof reply === 'string' ? reply : '');
        drafted = parsed ? parseStoryboard(parsed, ask) : null;
        if (!drafted) note = 'The language model did not answer with a storyboard, so this one was made from your sentences. Edit it, or write it again.';
      } catch (error) {
        note = `The language model was not available (${errorMessage(error).slice(0, 120)}), so this storyboard was made from your sentences. Edit it, or write it again.`;
      }
    } else note = 'Your account cannot use the language model (no llm scope), so this storyboard was made from your sentences. Edit it to taste.';
    await this.exclusive(id, () => {
      const row = this.raw(id);
      if (!row || row.status !== 'writing') return;
      const shots = drafted ? drafted.shots.map((shot) => ({ ...shot, id: newShotId() })) : plainStoryboard(row.data.premise, row.data.length, () => newShotId());
      row.data.shots = shots.map((shot) => ({ ...shot, keyframe: newPart(), voice: newPart(), sfx: newPart(), takes: [] }));
      row.data.storyboard_source = drafted ? 'model' : 'plain';
      if (drafted?.title && retitle) row.title = drafted.title;
      if (drafted?.score && !row.data.score) row.data.score = drafted.score;
      row.data.notes = note ? [note] : [];
      row.data.message = null;
      row.status = 'storyboard';
      this.save(row);
    });
    this.kick(id);
  }

  /** `PATCH /v1/films/{id}`: the storyboard and the timeline. */
  update(principal: Principal, id: string, input: Record<string, unknown>): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      const data = row.data;
      const storyboard = ['title', 'style', 'score', 'mode', 'aspect', 'resolution', 'cast', 'narrator'].some((field) => input[field] !== undefined) || (Array.isArray(input.shots) && this.changesStoryboard(data, input.shots));
      if (storyboard && !EDITABLE.includes(row.status)) throw new ApiError(409, 'conflict', row.status === 'writing' ? 'The storyboard is still being written' : 'This film is being made: stop it before changing the storyboard (the timeline can be nudged any time)');
      if (input.title !== undefined) row.title = textField(input, 'title', FILM_LIMITS.title) || row.title;
      if (input.style !== undefined) data.style = textField(input, 'style', FILM_LIMITS.style);
      if (input.score !== undefined) {
        const score = textField(input, 'score', FILM_LIMITS.score);
        // Another score: the music made for the old one is no longer the film's.
        if (score !== data.score) data.music = { ...newPart(), rev: data.music.rev + 1 };
        data.score = score;
      }
      data.mode = this.choice(input, 'mode', FILM_MODES, data.mode);
      data.aspect = this.choice(input, 'aspect', FILM_ASPECTS, data.aspect);
      data.resolution = this.choice(input, 'resolution', FILM_RESOLUTIONS, data.resolution);
      if (input.cast !== undefined) data.cast = this.castField(principal, input.cast);
      if (input.narrator !== undefined) data.narrator = this.narratorField(principal, input.narrator);
      if (input.shots !== undefined) {
        if (!Array.isArray(input.shots) || input.shots.length < 1 || input.shots.length > FILM_LIMITS.shots) throw unprocessable(`shots must be a list of 1 to ${FILM_LIMITS.shots} shots`, 'shots');
        const byId = new Map(data.shots.map((shot) => [shot.id, shot]));
        const seen = new Set<string>();
        const next = input.shots.map((raw, index) => {
          const shotId = isRecord(raw) && typeof raw.id === 'string' && SHOT_ID.test(raw.id) && !seen.has(raw.id) ? raw.id : null;
          if (shotId) seen.add(shotId);
          return this.shotFields(principal, raw, index, shotId ? (byId.get(shotId) ?? null) : null, data.cast);
        });
        // Shots that were removed: what was being made for them stops.
        for (const gone of data.shots) if (!seen.has(gone.id)) this.cancelShot(gone);
        data.shots = next;
      } else if (input.cast !== undefined) {
        for (const shot of data.shots) shot.cast = shot.cast.filter((castId) => data.cast.includes(castId));
      }
      data.mix = this.mixField(data.mix, input.mix);
      this.save(row);
      return row;
    });
  }

  /** Does a shots list change more than the timeline nudges (hold, offset, take)? */
  private changesStoryboard(data: FilmData, shots: unknown[]): boolean {
    if (shots.length !== data.shots.length) return true;
    return shots.some((raw, index) => {
      const before = data.shots[index] as Shot;
      if (!isRecord(raw) || raw.id !== before.id) return true;
      return (['narration', 'picture', 'motion', 'sound', 'seconds'] as const).some((field) => raw[field] !== undefined && raw[field] !== before[field])
        || (raw.cast !== undefined && JSON.stringify(raw.cast) !== JSON.stringify(before.cast));
    });
  }

  private cancelJob(job: string | null): void {
    if (job && this.jobs.isActive(job)) void this.jobs.cancel(job).catch(() => undefined);
  }

  private cancelShot(shot: Shot): void {
    for (const part of [shot.keyframe, shot.voice, shot.sfx]) if (part.state === 'waiting') this.cancelJob(part.job);
    for (const take of shot.takes) for (const clip of take.clips) if (clip.state === 'waiting') this.cancelJob(clip.job);
  }

  /** `POST /v1/films/{id}/storyboard`: write the storyboard again from the premise (pictures and takes are dropped). */
  rewrite(principal: Principal, id: string, input: Record<string, unknown>): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      if (!EDITABLE.includes(row.status)) throw new ApiError(409, 'conflict', 'This film is being made: stop it before writing the storyboard again');
      if (input.premise !== undefined) {
        const premise = textField(input, 'premise', FILM_LIMITS.premise);
        if (premise.length < 8) throw unprocessable('Write the premise: a sentence or a paragraph about the film', 'premise');
        row.data.premise = premise;
      }
      row.data.length = this.choice(input, 'length', FILM_LENGTHS, row.data.length);
      for (const shot of row.data.shots) this.cancelShot(shot);
      row.data.shots = [];
      row.data.start_at = null;
      row.data.message = 'Writing the storyboard';
      row.status = 'writing';
      this.save(row);
      void this.write(row.id, false);
      return row;
    });
  }

  /** `POST /v1/films/{id}/shots/{shot}/picture`: draw the shot's picture again (now, at the caller's own priority). */
  redraw(principal: Principal, id: string, shotId: string): Promise<FilmRow> {
    return this.exclusive(id, async () => {
      const row = this.get(principal, id);
      if (row.status === 'writing' || row.status === 'assembling') throw new ApiError(409, 'conflict', 'Wait until the film is no longer being written or assembled');
      const shot = row.data.shots.find((entry) => entry.id === shotId);
      if (!shot) throw new ApiError(404, 'not_found', 'Unknown shot');
      if (!shot.picture.trim()) throw unprocessable('This shot has no picture prompt', 'picture');
      if (shot.keyframe.state === 'waiting') this.cancelJob(shot.keyframe.job);
      shot.keyframe = { ...shot.keyframe, job: null, state: 'none', error: null, tries: 0 };
      const outcome = this.submitKeyframe(principal, row, shot, undefined);
      if (outcome !== 'ok') {
        this.save(row);
        throw new ApiError(outcome === 'later' ? 429 : 503, outcome === 'later' ? 'rate_limited' : 'model_unavailable', outcome === 'later' ? 'The image queue is full: try again in a moment' : ('skip' in outcome ? outcome.skip : outcome.stop));
      }
      this.save(row);
      return row;
    });
  }

  /** `POST /v1/films/{id}/shots/{shot}/retake`: film the shot again; the new take goes on the timeline when it is done. */
  retake(principal: Principal, id: string, shotId: string): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      if (row.status === 'writing' || row.status === 'assembling') throw new ApiError(409, 'conflict', 'Wait until the film is no longer being written or assembled');
      if (row.data.mode !== 'film') throw new ApiError(409, 'conflict', 'This film is an animatic (pictures only): switch it to moving shots to film a take');
      const shot = row.data.shots.find((entry) => entry.id === shotId);
      if (!shot) throw new ApiError(404, 'not_found', 'Unknown shot');
      if (shot.keyframe.state !== 'ready') throw new ApiError(409, 'conflict', 'This shot has no picture yet: a take starts from it');
      if (shot.takes.some((take) => take.state === 'waiting')) throw new ApiError(409, 'conflict', 'A take of this shot is already being filmed');
      if (shot.takes.length >= 8) throw new ApiError(409, 'conflict', 'This shot has 8 takes, the most one shot keeps');
      this.model('video', 'Moving shots need the video model, which is not installed on this server');
      shot.takes.push(this.newTake(shot));
      // A retake films this shot only, not every shot of an animatic that was switched to moving shots.
      if (row.status !== 'filming') row.data.retake_only = true;
      row.data.message = null;
      row.data.start_at = null;
      row.status = 'filming';
      this.save(row);
      this.kick(row.id);
      return row;
    });
  }

  private model(model: string, message: string): void {
    if (!this.api.pool.hasGenerator(model)) throw new ApiError(503, 'model_unavailable', message);
  }

  private newTake(shot: Shot, auto = false): Take {
    return { n: (shot.takes[shot.takes.length - 1]?.n ?? 0) + 1, state: 'waiting', clips: [], want: 0, error: null, tries: 0, auto, checked: false, verdict: null };
  }

  /** `POST /v1/films/{id}/roll`: make the film (now, or at `start_at`). Only what is missing or stale is made. */
  roll(principal: Principal, id: string, input: Record<string, unknown>): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      if (row.status === 'writing') throw new ApiError(409, 'conflict', 'The storyboard is still being written');
      if (row.status === 'filming' || row.status === 'assembling') throw new ApiError(409, 'conflict', 'This film is already being made');
      const data = row.data;
      if (!data.shots.length) throw new ApiError(409, 'conflict', 'This film has no shots yet');
      data.mode = this.choice(input, 'mode', FILM_MODES, data.mode);
      if (data.mode === 'film' && !this.api.pool.hasGenerator('video')) throw new ApiError(503, 'model_unavailable', 'Moving shots need the video model, which is not installed on this server: make an animatic instead (mode "animatic")');
      this.model('image', 'A film needs the image model for its pictures, and it is not installed on this server');
      let startAt: number | null = null;
      if (input.start_at !== undefined && input.start_at !== null) {
        if (typeof input.start_at !== 'number' || !Number.isFinite(input.start_at)) throw unprocessable('start_at must be a time in seconds since 1970', 'start_at');
        if (input.start_at > nowS() + 7 * 86400) throw unprocessable('start_at can be at most a week from now', 'start_at');
        startAt = input.start_at > nowS() + 5 ? input.start_at : null;
      }
      // A new run: what failed last time is tried again.
      for (const shot of data.shots) {
        for (const part of [shot.keyframe, shot.voice, shot.sfx]) if (part.state === 'failed') Object.assign(part, { state: 'none', tries: 0, error: null, job: null });
        if (data.mode === 'film' && shot.takes.length && shot.takes.every((take) => take.state === 'failed')) shot.takes.push(this.newTake(shot));
      }
      if (data.music.state === 'failed') Object.assign(data.music, { state: 'none', tries: 0, error: null, job: null });
      data.notes = data.notes.filter((note) => /storyboard/.test(note));
      delete data.retake_only;
      data.start_at = startAt;
      data.message = null;
      row.status = startAt ? 'scheduled' : 'filming';
      this.save(row);
      if (!startAt) this.kick(row.id);
      return row;
    });
  }

  /** `POST /v1/films/{id}/cancel`: stop filming (what is made is kept; Roll camera carries on). */
  cancel(principal: Principal, id: string): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      if (row.status === 'writing') throw new ApiError(409, 'conflict', 'The storyboard is still being written');
      if (!['filming', 'assembling', 'scheduled'].includes(row.status)) return row;
      this.halt(row, 'cancelled', 'Stopped. Roll camera carries on where it stopped.');
      return row;
    });
  }

  /** Stop every job of the film and leave it in `status`. */
  private halt(row: FilmRow, status: FilmStatus, message: string | null): void {
    for (const shot of row.data.shots) {
      this.cancelShot(shot);
      for (const part of [shot.keyframe, shot.voice, shot.sfx]) if (part.state === 'waiting') Object.assign(part, { state: 'none', job: null });
      for (const take of shot.takes) {
        if (take.state !== 'waiting') continue;
        // A take with a finished clip is kept as it is; one with nothing is dropped.
        take.clips = take.clips.filter((clip) => clip.state === 'ready');
        if (take.clips.length) take.state = 'ready';
      }
      shot.takes = shot.takes.filter((take) => take.state !== 'waiting');
      if (shot.take >= shot.takes.length) shot.take = Math.max(0, shot.takes.length - 1);
    }
    if (row.data.music.state === 'waiting') {
      this.cancelJob(row.data.music.job);
      Object.assign(row.data.music, { state: 'none', job: null });
    }
    if (row.status === 'assembling') this.stopAssembly.add(row.id);
    row.data.start_at = null;
    row.data.message = message;
    row.status = status;
    this.save(row);
  }

  remove(principal: Principal, id: string): Promise<void> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      this.halt(row, 'cancelled', null);
      this.db.run('DELETE FROM films WHERE id = ?', row.id);
      rmSync(this.dir(row.id), { recursive: true, force: true });
    });
  }

  /** `POST /v1/films/{id}/assemble`: cut the film again from what there is (after a nudge of the timeline). */
  export(principal: Principal, id: string): Promise<FilmRow> {
    return this.exclusive(id, () => {
      const row = this.get(principal, id);
      if (!['storyboard', 'done', 'failed', 'cancelled'].includes(row.status)) throw new ApiError(409, 'conflict', row.status === 'assembling' ? 'This film is already being assembled' : 'This film is being made: it is assembled when the last shot is done');
      const missing = row.data.shots.findIndex((shot) => shot.keyframe.state !== 'ready');
      if (!row.data.shots.length || missing >= 0) throw new ApiError(409, 'conflict', `Shot ${missing + 1} has no picture yet: a film needs a picture for every shot`);
      this.beginAssembly(row);
      return row;
    });
  }

  // ---- making the parts -----------------------------------------------------------------------------------------

  /** Run a submission; say whether it went through, should be tried later, or cannot be done. */
  private attempt(what: string, fn: () => void): SubmitOutcome {
    try {
      fn();
      return 'ok';
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === 'quota_exceeded') return { stop: `Stopped: ${error.message}. Roll camera carries on later.` };
        if (error.status === 429) return 'later';
        if (error.status === 503 && /not installed|not available on this server/.test(error.message)) return { skip: `${what}: ${error.message}` };
        if (error.status === 503) return 'later';
        return { skip: `${what}: ${error.message}` };
      }
      this.log.warn({ err: error, what }, 'showrunner: a job could not be started');
      return { skip: `${what}: ${errorMessage(error)}` };
    }
  }

  private tag(job: JobRecord, row: FilmRow, shot: Shot | null, part: string): void {
    this.jobs.patchMeta(job, { film: row.id, film_part: part, ...(shot ? { film_shot: shot.id } : {}) });
  }

  private shotName(row: FilmRow, shot: Shot, what: string): string {
    return `${row.title.slice(0, 50)} · shot ${row.data.shots.indexOf(shot) + 1}${what ? ` ${what}` : ''}`.slice(0, 80);
  }

  private submitKeyframe(principal: Principal, row: FilmRow, shot: Shot, cls: PriorityClass | undefined): SubmitOutcome {
    const data = row.data;
    const [width, height] = FILM_PICTURE[data.aspect];
    const cast = this.cast();
    // The cast seen in the shot steers the picture: up to four reference pictures in all, portraits first.
    const files: string[] = [];
    const members = cast ? shot.cast.flatMap((castId) => cast.raw(castId) ?? []) : [];
    const per = members.length ? Math.max(1, Math.floor(4 / members.length)) : 0;
    for (const member of members) files.push(...(cast?.referenceFiles(member, per) ?? []));
    const style = data.style.trim().replace(/[.\s]+$/, '');
    const body: Record<string, unknown> = {
      prompt: `${shot.picture.trim().replace(/[.\s]+$/, '')}.${style ? ` ${style}.` : ''}`.slice(0, 8000), width, height, seed: null, steps: 4, name: this.shotName(row, shot, ''),
      ...(files.length ? { reference_images_base64: files.slice(0, 4).map((file) => readFileSync(file).toString('base64')) } : {}),
    };
    return this.attempt(`The picture of shot ${data.shots.indexOf(shot) + 1}`, () => {
      const job = this.api.gen.images(callerFor(this.api, principal, cls), body)[0] as JobRecord;
      this.tag(job, row, shot, 'keyframe');
      Object.assign(shot.keyframe, { job: job.id, state: 'waiting', error: null, tries: shot.keyframe.tries + 1, sig: this.pictureSig(data, shot) });
    });
  }

  private submitVoice(principal: Principal, row: FilmRow, shot: Shot): SubmitOutcome {
    const narrator = this.narrator(principal, row.data);
    const config = this.api.config();
    return this.attempt(`The narration of shot ${row.data.shots.indexOf(shot) + 1}`, () => {
      if (!principalAllows(principal, 'voice')) throw new ApiError(503, 'model_unavailable', 'narration is not available on this server for your account (no voice scope)');
      const job = this.api.gen.speech(callerFor(this.api, principal, 'batch'), { ...narrator.body, input: shot.narration, response_format: 'wav' }, config.voice_model, this.api.voiceCompanion(), narrator.voice, {
        engineModels: config.voice_engines, splitHelpers: 0, meta: { hidden: true, keep: true, film: row.id, film_part: 'voice', film_shot: shot.id },
      });
      Object.assign(shot.voice, { job: job.id, state: 'waiting', error: null, tries: shot.voice.tries + 1, sig: this.voiceSig(shot, narrator.body) });
    });
  }

  private submitSound(principal: Principal, row: FilmRow, shot: Shot, length: number): SubmitOutcome {
    return this.attempt(`The sound of shot ${row.data.shots.indexOf(shot) + 1}`, () => {
      if (!principalAllows(principal, 'sound')) throw new ApiError(503, 'model_unavailable', 'sounds are not available on this server for your account (no sound scope)');
      const job = this.api.gen.sounds(callerFor(this.api, principal, 'batch'), { prompt: shot.sound, seconds: Math.max(1, Math.min(10, Math.ceil(length))), name: this.shotName(row, shot, 'sound') })[0] as JobRecord;
      this.jobs.patchMeta(job, { hidden: true, keep: true });
      this.tag(job, row, shot, 'sfx');
      Object.assign(shot.sfx, { job: job.id, state: 'waiting', error: null, tries: shot.sfx.tries + 1, sig: sha(shot.sound) });
    });
  }

  private submitMusic(principal: Principal, row: FilmRow, total: number): SubmitOutcome {
    return this.attempt('The score', () => {
      if (!principalAllows(principal, 'sound')) throw new ApiError(503, 'model_unavailable', 'music is not available on this server for your account (no sound scope)');
      const job = this.api.gen.music(callerFor(this.api, principal, 'batch'), { prompt: row.data.score, instrumental: true, seconds: Math.max(10, Math.min(600, Math.ceil(total + 2))), name: `${row.title.slice(0, 60)} · score`, cover: false, stems: false }, {
        engine: this.api.config().music_engine, variations: 1, meta: { film: row.id, film_part: 'music' },
      })[0] as JobRecord;
      Object.assign(row.data.music, { job: job.id, state: 'waiting', error: null, tries: row.data.music.tries + 1, sig: sha(row.data.score) });
    });
  }

  /** The next clip of a take: the first starts on the shot's picture, each later one on the last frames of the clip before. */
  private async submitClip(principal: Principal, row: FilmRow, shot: Shot, take: Take, length: number): Promise<SubmitOutcome> {
    const data = row.data;
    const index = take.clips.length;
    const config = this.config();
    if (!take.want) take.want = clipsNeeded(length + shot.offset, config.max_clips_per_shot);
    const overlapS = VIDEO_EXTEND_OVERLAP.default / FILM_FPS;
    const made = take.clips.reduce((sum, clip) => sum + clip.seconds - clip.overlap / FILM_FPS, 0);
    const seconds = Math.max(1, Math.min(FILM_LIMITS.clip_s, Math.ceil((length + shot.offset - made + (index > 0 ? overlapS : 0)) * 4) / 4));
    const body: Record<string, unknown> = {
      prompt: `${shot.motion ? `${shot.motion.trim().replace(/[.\s]+$/, '')}. ` : ''}${shot.picture}`.slice(0, 2000) || 'slow camera move',
      resolution: data.resolution, aspect: data.aspect, seconds, quality: config.clip_quality, variations: 1, name: this.shotName(row, shot, take.n > 1 ? `take ${take.n}` : ''),
    };
    let overlap = 0;
    if (index === 0) {
      const picture = this.path(row, shot.keyframe.file);
      if (!picture) return { skip: `Shot ${data.shots.indexOf(shot) + 1} has no picture to start from` };
      body.image = readFileSync(picture).toString('base64');
    } else {
      const previous = this.path(row, (take.clips[index - 1] as Clip).file);
      if (!previous) return { skip: `Shot ${data.shots.indexOf(shot) + 1}: the clip to continue is missing` };
      let frames: Buffer[];
      try {
        frames = await trailingFrames(previous, VIDEO_EXTEND_OVERLAP.default);
      } catch (error) {
        return { skip: `Shot ${data.shots.indexOf(shot) + 1} could not be continued: ${errorMessage(error)}` };
      }
      overlap = frames.length;
      const total = videoFramesFor(seconds);
      // The continuation opens on the last frames of the clip before it (as "Extend, smooth" does: docs/VIDEO-EXTEND.md).
      body.keyframes = frames.map((bytes, n) => ({ image: bytes.toString('base64'), position: n / (total - 1) }));
    }
    return this.attempt(`Shot ${data.shots.indexOf(shot) + 1}`, () => {
      const job = this.api.gen.videos(callerFor(this.api, principal, 'batch'), body)[0] as JobRecord;
      this.tag(job, row, shot, 'clip');
      this.jobs.patchMeta(job, { film_take: take.n, ...(index > 0 ? { logical_op: 'extend' } : {}) });
      take.clips.push({ job: job.id, state: 'waiting', file: null, overlap, seconds: Number(job.params.public.seconds) || seconds });
    });
  }

  /** Copy a finished job's file into the film's folder. */
  private keep(row: FilmRow, job: JobRecord, pattern: RegExp, name: string): string | null {
    const output = job.outputs.find((file) => pattern.test(file));
    const source = output ? this.jobs.file(job, output) : null;
    if (!source) return null;
    mkdirSync(this.dir(row.id), { recursive: true, mode: 0o750 });
    copyFileSync(source, join(this.dir(row.id), name));
    return name;
  }

  /** Take in what the film's jobs finished since the last look. Returns whether anything changed. */
  private async absorb(row: FilmRow): Promise<boolean> {
    let changed = false;
    const settle = async (part: Part, pattern: RegExp, name: string, timed: boolean, hidden: boolean): Promise<void> => {
      if (part.state !== 'waiting') return;
      const job = part.job ? this.jobs.get(part.job) : null;
      if (job && this.jobs.isActive(job.id)) return;
      changed = true;
      if (!job) {
        Object.assign(part, { state: 'failed', error: 'its job is gone' });
        return;
      }
      if (job.state !== 'succeeded') {
        Object.assign(part, { state: 'failed', error: job.error?.message ?? (job.state === 'cancelled' ? 'cancelled' : 'failed'), ...(job.state === 'cancelled' ? { tries: FINAL } : {}) });
        return;
      }
      const file = this.keep(row, job, pattern, name);
      if (!file) {
        Object.assign(part, { state: 'failed', error: 'the job left no file' });
        return;
      }
      Object.assign(part, { state: 'ready', file, error: null, rev: part.rev + 1 });
      if (timed) part.seconds = await mediaSeconds(join(this.dir(row.id), file));
      // Helper jobs (lines, sounds) have done their part; pictures, clips and the score stay in the library.
      if (hidden) {
        try {
          this.jobs.remove(job);
        } catch {
          // still referenced or already gone: the retention sweep is told to keep it (meta.keep)
        }
        part.job = null;
      }
    };
    for (const shot of row.data.shots) {
      await settle(shot.keyframe, /^image\.png$/, `${shot.id}-key.png`, false, false);
      await settle(shot.voice, /\.(wav|mp3|flac|ogg|opus|aac)$/i, `${shot.id}-voice.wav`, true, true);
      await settle(shot.sfx, /\.(wav|mp3|flac)$/i, `${shot.id}-sound.wav`, false, true);
      for (const take of shot.takes) {
        if (take.state !== 'waiting') continue;
        const clip = take.clips[take.clips.length - 1];
        if (!clip || clip.state !== 'waiting') continue;
        const job = clip.job ? this.jobs.get(clip.job) : null;
        if (job && this.jobs.isActive(job.id)) continue;
        changed = true;
        const file = job?.state === 'succeeded' ? this.keep(row, job, /^video\.mp4$/, `${shot.id}-take${take.n}-${take.clips.length}.mp4`) : null;
        if (job && file) {
          Object.assign(clip, { state: 'ready', file, seconds: Number(job.params.result.duration ?? job.params.public.seconds) || clip.seconds });
        } else {
          clip.state = 'failed';
          take.error = job ? (job.error?.message ?? (job.state === 'cancelled' ? 'cancelled' : 'the clip left no file')) : 'its job is gone';
          if (job?.state === 'cancelled') take.tries = FINAL;
        }
      }
    }
    await settle(row.data.music, /^audio\.(wav|mp3|flac)$/i, 'music.wav', true, false);
    return changed;
  }

  /** Jobs of the film that wait or run, by kind. */
  private inFlight(data: FilmData): { image: number; voice: number; sound: number; video: number } {
    const count = { image: 0, voice: 0, sound: 0, video: 0 };
    for (const shot of data.shots) {
      if (shot.keyframe.state === 'waiting') count.image += 1;
      if (shot.voice.state === 'waiting') count.voice += 1;
      if (shot.sfx.state === 'waiting') count.sound += 1;
      for (const take of shot.takes) if (take.clips.some((clip) => clip.state === 'waiting')) count.video += 1;
    }
    return count;
  }

  private note(data: FilmData, text: string): void {
    if (!data.notes.includes(text) && data.notes.length < 30) data.notes.push(text.slice(0, 300));
  }

  /** A part that will not be tried again in this run. */
  private gaveUp(part: Part): boolean {
    return part.state === 'failed' && part.tries > this.config().auto_retakes;
  }

  /**
   * One look at a film: take in what finished, start what is missing, and assemble when everything is there. In
   * `storyboard` only pictures are drawn; in `filming` the lines, the clips, the sounds and the score are made too.
   */
  private async step(id: string): Promise<void> {
    const row = this.raw(id);
    if (!row || (row.status !== 'storyboard' && row.status !== 'filming')) return;
    const data = row.data;
    const filming = row.status === 'filming';
    const principal = principalOf(this.api.ctx, row);
    if (!principal) {
      this.halt(row, 'failed', 'The account that owns this film no longer exists or is disabled.');
      return;
    }
    let changed = await this.absorb(row);
    const config = this.config();
    const flight = this.inFlight(data);
    const stop = (message: string): void => {
      this.halt(row, 'cancelled', message);
    };
    /** Handle a submission's outcome for a part; true when the film was stopped. */
    const handle = (outcome: SubmitOutcome, part: Part | null): boolean => {
      if (outcome === 'ok') changed = true;
      else if (outcome !== 'later' && 'stop' in outcome) {
        stop(outcome.stop);
        return true;
      } else if (outcome !== 'later' && part) {
        Object.assign(part, { state: 'failed', tries: FINAL, error: outcome.skip });
        changed = true;
      }
      return false;
    };

    // ---- pictures (drawn at the storyboard already when the film asks for it)
    if (filming || data.pictures) {
      for (const shot of data.shots) {
        if (flight.image >= WINDOW.image) break;
        const part = shot.keyframe;
        const stale = filming && part.state === 'ready' && part.sig !== this.pictureSig(data, shot) && shot.takes.length === 0;
        if (!shot.picture.trim() || !(part.state === 'none' || stale || (part.state === 'failed' && !this.gaveUp(part)))) continue;
        if (handle(this.submitKeyframe(principal, row, shot, filming ? 'batch' : undefined), part)) return;
        if (part.state === 'waiting') flight.image += 1;
      }
    }
    if (!filming) {
      if (changed) this.save(row);
      return;
    }
    const failedPicture = data.shots.findIndex((shot) => this.gaveUp(shot.keyframe) || (!shot.picture.trim() && shot.keyframe.state !== 'ready'));
    if (failedPicture >= 0) {
      const shot = data.shots[failedPicture] as Shot;
      this.halt(row, 'failed', `The picture of shot ${failedPicture + 1} could not be drawn${shot.keyframe.error ? `: ${shot.keyframe.error}` : ''}. Change its picture prompt or draw it again, then roll camera.`);
      return;
    }

    // ---- narration
    const narratorBody = this.narrator(principal, data).body;
    for (const shot of data.shots) {
      const part = shot.voice;
      if (!shot.narration.trim()) {
        if (part.state !== 'none') Object.assign(part, { ...newPart(), rev: part.rev + 1 }), (changed = true);
        continue;
      }
      const stale = part.state === 'ready' && part.sig !== this.voiceSig(shot, narratorBody);
      if (!(part.state === 'none' || stale || (part.state === 'failed' && !this.gaveUp(part)))) continue;
      if (flight.voice >= WINDOW.voice) continue;
      if (handle(this.submitVoice(principal, row, shot), part)) return;
      if (part.state === 'waiting') flight.voice += 1;
      else if (this.gaveUp(part)) this.note(data, `Shot ${data.shots.indexOf(shot) + 1} has no narration: ${part.error ?? 'it could not be spoken'}`);
    }
    const voiceSettled = (shot: Shot): boolean => !shot.narration.trim() || shot.voice.state === 'ready' || this.gaveUp(shot.voice);
    const { lengths, spoken } = this.lengths(data);

    // ---- sounds
    for (const [index, shot] of data.shots.entries()) {
      const part = shot.sfx;
      if (!shot.sound.trim()) {
        if (part.state !== 'none') Object.assign(part, { ...newPart(), rev: part.rev + 1 }), (changed = true);
        continue;
      }
      const stale = part.state === 'ready' && part.sig !== sha(shot.sound);
      if (!(part.state === 'none' || stale || (part.state === 'failed' && !this.gaveUp(part))) || !voiceSettled(shot) || flight.sound >= WINDOW.sound) continue;
      if (handle(this.submitSound(principal, row, shot, lengths[index] as number), part)) return;
      if (part.state === 'waiting') flight.sound += 1;
      else if (this.gaveUp(part)) this.note(data, `Shot ${index + 1} has no sound: ${part.error ?? 'it could not be made'}`);
    }

    // ---- the score, once the film's length is known
    const allSpoken = data.shots.every(voiceSettled);
    const music = data.music;
    if (data.score.trim() && allSpoken && (music.state === 'none' || (music.state === 'ready' && music.sig !== sha(data.score)) || (music.state === 'failed' && !this.gaveUp(music)))) {
      if (handle(this.submitMusic(principal, row, filmTimeline(lengths, spoken, data.mix.crossfade).total), music)) return;
      if (this.gaveUp(music)) this.note(data, `The film has no score: ${music.error ?? 'it could not be made'}`);
    }

    // ---- clips
    if (data.mode === 'film') {
      for (const [index, shot] of data.shots.entries()) {
        if (shot.keyframe.state !== 'ready' || !voiceSettled(shot)) continue;
        if (!shot.takes.length) {
          if (data.retake_only) continue;
          shot.takes.push(this.newTake(shot)), (changed = true);
        }
        for (const take of shot.takes) {
          if (take.state !== 'waiting') continue;
          const last = take.clips[take.clips.length - 1];
          if (last?.state === 'waiting') continue;
          if (last?.state === 'failed') {
            changed = true;
            take.clips.pop();
            if (take.tries >= config.auto_retakes) {
              if (take.clips.length) {
                // The first part of the shot was filmed: use it, and hold its last frame for the rest.
                take.state = 'ready';
                take.want = take.clips.length;
                this.note(data, `Shot ${index + 1} is shorter than planned (its continuation failed: ${take.error ?? 'unknown'}); its last frame is held.`);
              } else {
                take.state = 'failed';
                this.note(data, `Shot ${index + 1} could not be filmed (${take.error ?? 'unknown'}): it is shown as a slow pan over its picture.`);
              }
            } else take.tries += 1;
          } else if (last && take.clips.length >= take.want) {
            take.state = 'ready';
            changed = true;
          }
          if (take.state === 'ready') {
            if (config.dailies_check && !take.checked) await this.dailies(principal, row, shot, take);
            this.pickTake(shot);
            continue;
          }
          if (take.state !== 'waiting' || flight.video >= config.video_window) continue;
          const outcome = await this.submitClip(principal, row, shot, take, lengths[index] as number);
          if (outcome === 'ok') {
            changed = true;
            flight.video += 1;
          } else if (outcome !== 'later' && 'stop' in outcome) {
            stop(outcome.stop);
            return;
          } else if (outcome !== 'later') {
            changed = true;
            take.error = outcome.skip;
            if (take.clips.length) {
              take.state = 'ready';
              take.want = take.clips.length;
              this.pickTake(shot);
            } else take.state = 'failed';
            this.note(data, `${outcome.skip}${take.clips.length ? '' : ': it is shown as a slow pan over its picture'}.`);
          }
        }
      }
    }

    // ---- everything there? then cut the film
    const done = data.shots.every((shot) => {
      if (shot.keyframe.state !== 'ready' || !voiceSettled(shot)) return false;
      if (shot.sound.trim() && !(shot.sfx.state === 'ready' || this.gaveUp(shot.sfx))) return false;
      if (data.mode !== 'film') return true;
      return shot.takes.length ? shot.takes.every((take) => take.state !== 'waiting') : data.retake_only === true;
    }) && (!data.score.trim() || music.state === 'ready' || this.gaveUp(music));
    if (done) {
      this.beginAssembly(row);
      return;
    }
    const progress = this.progress(row);
    const message = data.mode === 'film' ? `Filming: ${progress.filmed} of ${progress.shots} shots` : `Making the pictures and the narration: ${progress.pictures} of ${progress.shots}`;
    if (message !== data.message) {
      data.message = message;
      changed = true;
    }
    if (changed) this.save(row);
  }

  /** The newest ready take the dailies check did not turn down goes on the timeline (else the newest ready one). */
  private pickTake(shot: Shot): void {
    const ready = shot.takes.map((take, index) => ({ take, index })).filter((entry) => entry.take.state === 'ready');
    const good = ready.filter((entry) => entry.take.verdict?.ok !== false);
    const pick = (good.length ? good : ready).pop();
    if (pick) shot.take = pick.index;
  }

  /** The dailies check: the vision model looks at a few frames of a take; a bad take is filmed again, once. */
  private async dailies(principal: Principal, row: FilmRow, shot: Shot, take: Take): Promise<void> {
    take.checked = true;
    const file = this.path(row, take.clips.find((clip) => clip.state === 'ready')?.file ?? null);
    if (!file || !principalAllows(principal, 'llm')) return;
    const tmp = mkdtempSync(join(this.dir(row.id), 'dailies-'));
    try {
      const frames = await sampleFrames(file, 4, tmp);
      if (!frames.length) return;
      const admission = this.api.ctx.llm.admit(principal, this.config().dailies_model ?? this.config().llm_model ?? undefined, 'batch');
      const result = await this.api.ctx.llm.runJson({
        admission,
        requestId: `req_film${randomId(16)}`,
        route: '/v1/films/dailies',
        kind: 'chat',
        body: {
          model: admission.model.id,
          messages: [
            { role: 'system', content: DAILIES_SYSTEM },
            { role: 'user', content: [{ type: 'text', text: `The shot should show: ${shot.picture}\nIt should move like this: ${shot.motion || 'gently'}\nThe frames, in order:` }, ...frames.map((bytes) => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } }))] },
          ],
          max_tokens: 200,
          temperature: 0,
          chat_template_kwargs: { enable_thinking: false },
          response_format: { type: 'json_schema', json_schema: { name: 'dailies', strict: true, schema: DAILIES_SCHEMA } },
        },
        clientIp: null,
        incognito: false,
        signal: AbortSignal.timeout(180_000),
      });
      const reply = (result.body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
      const parsed = jsonObjectIn(typeof reply === 'string' ? reply : '');
      if (!parsed || typeof parsed.ok !== 'boolean') return;
      take.verdict = { ok: parsed.ok, reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 200) : '' };
      if (!parsed.ok && !shot.takes.some((other) => other.auto) && shot.takes.length < 8) {
        shot.takes.push(this.newTake(shot, true));
        this.note(row.data, `Shot ${row.data.shots.indexOf(shot) + 1} is being filmed again: the dailies check saw a fault (${take.verdict.reason || 'no reason given'}).`);
      }
    } catch (error) {
      // No verdict: the take stands. The check is a help, never a reason to stop a film.
      this.log.debug({ error: errorMessage(error), film: row.id }, 'showrunner: the dailies check did not answer');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ---- the timeline ---------------------------------------------------------------------------------------------

  private assembleInput(row: FilmRow): AssembleInput {
    const data = row.data;
    const { lengths, spoken } = this.lengths(data);
    const timeline = filmTimeline(lengths, spoken, data.mix.crossfade);
    const [width, height] = FILM_FRAME[data.resolution][data.aspect];
    const shots: ShotSource[] = data.shots.map((shot, index) => {
      const take = this.chosenTake(data, shot);
      const clips = take ? take.clips.filter((clip) => clip.state === 'ready').flatMap((clip) => {
        const file = this.path(row, clip.file);
        return file ? [{ file, overlap: clip.overlap }] : [];
      }) : [];
      return { clips: clips.map((clip) => clip.file), trims: clips.map((clip, n) => (n > 0 ? clip.overlap : 0)), picture: this.path(row, shot.keyframe.file), offset: clips.length ? shot.offset : 0, length: lengths[index] as number };
    });
    return {
      width, height, shots, timeline,
      voices: data.shots.map((shot) => (shot.narration.trim() && shot.voice.state === 'ready' ? this.path(row, shot.voice.file) : null)),
      sounds: data.shots.map((shot) => (shot.sound.trim() && shot.sfx.state === 'ready' ? this.path(row, shot.sfx.file) : null)),
      music: data.score.trim() && data.music.state === 'ready' ? this.path(row, data.music.file) : null,
      mix: data.mix, lines: data.shots.map((shot) => shot.narration), threads: this.config().assemble_threads,
    };
  }

  private beginAssembly(row: FilmRow): void {
    row.status = 'assembling';
    row.data.message = 'Assembling the film';
    row.data.start_at = null;
    this.stopAssembly.delete(row.id);
    this.save(row);
    const id = row.id;
    this.assembling = this.assembling.catch(() => undefined).then(() => this.assemble(id));
  }

  /** Cut the film (outside the film's lock: it takes a while and the row stays readable), then file it in the library. */
  private async assemble(id: string): Promise<void> {
    const start = this.raw(id);
    if (!start || start.status !== 'assembling' || this.stopped) return;
    const sig = this.cutSig(start);
    const input = this.assembleInput(start);
    let result: Awaited<ReturnType<typeof assembleFilm>> | null = null;
    let problem: string | null = null;
    try {
      result = await assembleFilm(this.dir(id), input, (done, of) => {
        void this.exclusive(id, () => {
          const row = this.raw(id);
          if (!row || row.status !== 'assembling') return;
          row.data.message = done >= of ? 'Assembling the film: finishing' : `Assembling the film: shot ${Math.min(done + 1, of - 1)} of ${of - 1}`;
          this.save(row);
        });
      }, () => this.stopAssembly.has(id) || this.stopped);
    } catch (error) {
      problem = errorMessage(error);
    }
    await this.exclusive(id, () => {
      const row = this.raw(id);
      this.stopAssembly.delete(id);
      if (!row || row.status !== 'assembling') return;
      if (!result) {
        row.status = problem === 'cancelled' ? 'cancelled' : 'failed';
        row.data.message = problem === 'cancelled' ? 'Stopped.' : (problem ?? 'The film could not be assembled');
        this.save(row);
        return;
      }
      for (const note of result.notes) this.note(row.data, note);
      try {
        const job = this.fileCut(row, input, result);
        const before = row.data.cut ? this.jobs.get(row.data.cut.job) : null;
        // The cut before this one leaves the library, unless its owner marked it a favourite.
        if (before && before.id !== job.id && before.params.meta.favorite !== true) {
          try {
            this.jobs.remove(before);
          } catch {
            // kept
          }
        }
        row.data.cut = { job: job.id, seconds: result.seconds, made_at: nowS(), sig, subtitles: input.mix.subtitles };
        row.status = 'done';
        row.data.message = null;
      } catch (error) {
        row.status = 'failed';
        row.data.message = `The film was assembled but could not be filed in the library: ${errorMessage(error)}`;
      }
      this.save(row);
    });
  }

  /** The finished film as a video job of the library (as a joined video is: generators/video-extend.ts). */
  private fileCut(row: FilmRow, input: AssembleInput, result: Awaited<ReturnType<typeof assembleFilm>>): JobRecord {
    const id = this.jobs.newId('video');
    const dir = this.jobs.dir('video', id);
    mkdirSync(dir, { recursive: true });
    copyFileSync(result.video, join(dir, 'video.mp4'));
    if (result.poster) copyFileSync(result.poster, join(dir, 'poster.jpg'));
    if (result.lastFrame) copyFileSync(result.lastFrame, join(dir, 'last.png'));
    if (result.subtitles) copyFileSync(result.subtitles, join(dir, 'subtitles.srt'));
    const outputs = [
      { name: 'video.mp4', kind: 'video', mime: 'video/mp4' },
      { name: 'poster.jpg', kind: 'poster', mime: 'image/jpeg' },
      { name: 'last.png', kind: 'last_frame', mime: 'image/png' },
      { name: 'subtitles.srt', kind: 'subtitles', mime: 'application/x-subrip' },
    ].filter((file) => existsSync(join(dir, file.name))).map((file) => ({ ...file, bytes: statSync(join(dir, file.name)).size }));
    const frames = Math.round(result.seconds * FILM_FPS);
    const params = {
      op: 'film',
      spec: {},
      public: {
        prompt: row.data.premise.slice(0, 2000), mode: 'film', width: input.width, height: input.height, aspect: row.data.aspect, resolution: row.data.resolution, fps: FILM_FPS,
        num_frames: frames, seconds: result.seconds, film: { id: row.id, shots: row.data.shots.length, animatic: row.data.mode !== 'film' },
      },
      meta: { name: row.title.slice(0, 80), favorite: false, logical_op: 'film', film: row.id, film_part: 'cut' },
      lease: false,
      attempts: 1,
      files: outputs,
      result: { width: input.width, height: input.height, fps: FILM_FPS, frames, duration: result.seconds },
    };
    const now = nowS();
    this.db.run(
      "INSERT INTO jobs (id, kind, model, state, class, key_id, user_id, progress, message, params, outputs, created_at, started_at, finished_at) VALUES (?, 'video', 'video', 'succeeded', 'batch', ?, ?, 1, 'complete', ?, ?, ?, ?, ?)",
      id, row.keyId, row.userId, JSON.stringify(params), JSON.stringify(outputs.map((file) => file.name)), now, now, now,
    );
    const record = this.jobs.get(id);
    if (!record) throw new Error('the film was not recorded');
    return record;
  }

  // ---- the clock ------------------------------------------------------------------------------------------------

  /** Look at a film soon (after one of its jobs finished, or after a change). */
  kick(id: string): void {
    if (this.stopped) return;
    void this.exclusive(id, () => this.step(id)).catch((error: unknown) => this.log.warn({ err: error, film: id }, 'showrunner: a film could not be advanced'));
  }

  /** A job finished: if it belongs to a film, look at that film. */
  onJob(job: JobRecord): void {
    const film = job.params.meta.film;
    if (typeof film === 'string' && job.params.meta.film_part !== 'cut') this.kick(film);
  }

  /** Films set to roll at a time that has come, and every film in the making (a missed event must not stall one). */
  tick(now = nowS()): void {
    const rows = this.db.all<DbRow>("SELECT * FROM films WHERE status IN ('scheduled', 'filming', 'storyboard')");
    for (const raw of rows) {
      const row = this.parse(raw);
      if (row.status === 'scheduled') {
        if (row.data.start_at !== null && row.data.start_at > now) continue;
        void this.exclusive(row.id, () => {
          const fresh = this.raw(row.id);
          if (!fresh || fresh.status !== 'scheduled') return;
          fresh.status = 'filming';
          fresh.data.start_at = null;
          this.save(fresh);
        }).then(() => this.kick(row.id));
      } else if (row.status === 'filming' || row.data.shots.some((shot) => shot.keyframe.state === 'waiting' || (row.data.pictures && shot.keyframe.state === 'none' && shot.picture.trim()))) this.kick(row.id);
    }
  }

  /** After a start: storyboards and assemblies a restart interrupted are done again; films in the making carry on. */
  start(tickMs = 15_000): void {
    this.stopped = false;
    for (const raw of this.db.all<DbRow>("SELECT * FROM films WHERE status IN ('writing', 'assembling')")) {
      const row = this.parse(raw);
      if (row.status === 'writing') void this.write(row.id, false);
      else this.assembling = this.assembling.catch(() => undefined).then(() => this.assemble(row.id));
    }
    this.tick();
    this.timer = setInterval(() => this.tick(), tickMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** For tests: resolves when nothing is being advanced or assembled. */
  async idle(): Promise<void> {
    for (let round = 0; round < 50; round += 1) {
      const pending = [...this.chains.values(), this.assembling];
      await Promise.all(pending.map((chain) => chain.catch(() => undefined)));
      if (!this.chains.size) return;
    }
  }
}

function fail(error: ApiError): never {
  throw error;
}
