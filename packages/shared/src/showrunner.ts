/**
 * Showrunner (docs/SHOWRUNNER.md): a premise, a length, a look and a cast in; a storyboard the user edits; then every
 * shot is made (picture, moving clip, narration, score, sound) and assembled on a timeline into one film. The types
 * of `/v1/films*` and the arithmetic the server, the web page and the mock share.
 */

export const FILM_LENGTHS = [30, 60, 120] as const;
export type FilmLength = (typeof FILM_LENGTHS)[number];
export const FILM_ASPECTS = ['16:9', '9:16', '1:1'] as const;
export type FilmAspect = (typeof FILM_ASPECTS)[number];
export const FILM_RESOLUTIONS = ['480p', '720p'] as const;
export type FilmResolution = (typeof FILM_RESOLUTIONS)[number];
/** `film`: every shot is animated by the video model. `animatic`: a slow pan and zoom over the pictures, no video model. */
export const FILM_MODES = ['film', 'animatic'] as const;
export type FilmMode = (typeof FILM_MODES)[number];

export const FILM_LIMITS = {
  title: 80, premise: 4000, style: 300, score: 300, narration: 400, picture: 1200, motion: 300, sound: 200,
  shots: 40, cast: 4,
  /** A shot lasts at least this long, and at most as long as three clips of the video model. */
  min_shot_s: 1.5, max_shot_s: 15,
  /** The video model makes clips of at most this many seconds. */
  clip_s: 5,
  crossfade_max_s: 1.5,
} as const;

/** Silence before a shot's narration starts and after it ends. */
export const FILM_LEAD_S = 0.3;
export const FILM_TAIL_S = 0.5;
/** Seconds of narration per word, for planning before the voice has spoken (about 165 words a minute). */
export const FILM_SECONDS_PER_WORD = 0.36;
export const FILM_FPS = 16;

export const FILM_FRAME: Record<FilmResolution, Record<FilmAspect, [number, number]>> = {
  '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [624, 624] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960] },
};
/** The size keyframe pictures are drawn at (multiples of 16, the image model's rule). */
export const FILM_PICTURE: Record<FilmAspect, [number, number]> = { '16:9': [1344, 768], '9:16': [768, 1344], '1:1': [1024, 1024] };

export type FilmStatus = 'writing' | 'storyboard' | 'scheduled' | 'filming' | 'assembling' | 'done' | 'failed' | 'cancelled';
export type FilmPartState = 'none' | 'waiting' | 'working' | 'ready' | 'failed';

/** A part of a shot that a job makes (its picture, its narration, a clip, its sound). */
export interface FilmPart {
  state: FilmPartState;
  /** The job that makes or made it; null once the film keeps its own copy and the job is gone, or before any. */
  job_id: string | null;
  /** 0 to 1 while it is being made. */
  progress: number;
  url: string | null;
  error: string | null;
}

export interface FilmTake extends FilmPart {
  /** 1, 2, 3...: its number among the shot's takes. */
  n: number;
  seconds: number | null;
  /** The clips of the take (a shot longer than one clip is made of a clip and its continuations). */
  clips: number;
  /** What the dailies check said about it, when that check is on. */
  verdict: { ok: boolean; reason: string } | null;
}

export interface FilmShot {
  id: string;
  /** The line the narrator says over the shot. Empty: a silent shot. */
  narration: string;
  /** The picture prompt of the shot's first frame. */
  picture: string;
  /** How the shot moves: the camera note, given to the video model. */
  motion: string;
  /** A sound to lay under the shot ("a knock on a wooden door"). Empty: none. */
  sound: string;
  /** Characters (cast ids) seen in the shot: their pictures steer the keyframe. */
  cast: string[];
  /** Planned length in seconds, used until the narration has been spoken. */
  seconds: number;
  /** The user's nudge of the cut: seconds added to (or taken from) the end of the shot. */
  hold: number;
  /** The user's nudge of the cut: seconds skipped at the start of the clip. */
  offset: number;
  /** The take on the timeline: an index into `takes`. */
  take: number;
}

export interface FilmShotView extends FilmShot {
  index: number;
  keyframe: FilmPart;
  /** True when the picture prompt changed after the keyframe was drawn. */
  keyframe_stale: boolean;
  voice: FilmPart & { seconds: number | null };
  takes: FilmTake[];
  sfx: FilmPart;
  /** Where the shot sits on the timeline with the current settings. */
  start: number;
  length: number;
}

export interface FilmMix {
  /** Levels, 0 to 1.5 (1 = as made). */
  narration: number;
  music: number;
  sound: number;
  /** Lower the music while the narrator speaks. */
  duck: boolean;
  /** Cross-fade between shots, in seconds (0 = hard cuts). */
  crossfade: number;
  /** Burn the narration into the picture as subtitles. */
  subtitles: boolean;
}

export const FILM_MIX_DEFAULT: FilmMix = { narration: 1, music: 0.5, sound: 0.7, duck: true, crossfade: 0.4, subtitles: false };

export interface FilmNarrator {
  /** A cast character speaks (its voice and usual mood)... */
  character?: string | null;
  /** ...or a voice of the voice library / a built-in voice. */
  voice?: string | null;
  engine?: string | null;
  preset?: string | null;
  speed?: number | null;
}

export interface FilmCastMember {
  id: string;
  name: string;
  /** False when the character was deleted (or is no longer shared with the caller). */
  available: boolean;
  portrait_url: string | null;
}

export interface FilmCut {
  /** The finished film as a video job of the library. */
  job_id: string;
  seconds: number;
  url: string;
  poster_url: string;
  subtitles_url: string | null;
  made_at: number;
}

export interface Film {
  id: string;
  object: 'film';
  title: string;
  premise: string;
  length: FilmLength;
  /** The look: a style every picture prompt ends with ("gouache storybook"). */
  style: string;
  /** The score: a style line for the instrumental ("slow piano, sea wind"). Empty: no music. */
  score: string;
  mode: FilmMode;
  aspect: FilmAspect;
  resolution: FilmResolution;
  narrator: FilmNarrator;
  narrator_name: string | null;
  cast: FilmCastMember[];
  status: FilmStatus;
  /** One sentence on what it is doing or why it stopped. */
  message: string | null;
  /** Things that went differently than asked (a clip replaced by a pan, no score...). */
  notes: string[];
  /** `model`: the language model wrote the storyboard; `plain`: made from the premise's sentences without one. */
  storyboard_source: 'model' | 'plain' | null;
  shots: FilmShotView[];
  music: FilmPart & { seconds: number | null };
  mix: FilmMix;
  /** The whole film with the current settings. */
  seconds: number;
  /** Filming starts at this time (a film set to roll tonight). */
  start_at: number | null;
  progress: { shots: number; filmed: number; pictures: number; spoken: number; clips_total: number; clips_done: number; eta_s: number | null };
  cut: FilmCut | null;
  /** True when the storyboard or the timeline changed after the last cut was made. */
  cut_stale: boolean;
  owner: 'you' | 'other';
  created_at: number;
  updated_at: number;
}

export interface FilmSummary {
  id: string;
  object: 'film';
  title: string;
  status: FilmStatus;
  message: string | null;
  length: FilmLength;
  mode: FilmMode;
  shots: number;
  filmed: number;
  seconds: number;
  poster_url: string | null;
  start_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface FilmCreateRequest {
  premise: string;
  title?: string;
  length?: FilmLength;
  style?: string;
  score?: string;
  mode?: FilmMode;
  aspect?: FilmAspect;
  resolution?: FilmResolution;
  /** Cast character ids (at most four). */
  cast?: string[];
  narrator?: FilmNarrator;
  /** Draw every shot's picture as soon as the storyboard is written (default true). */
  pictures?: boolean;
}

export interface FilmShotInput {
  /** An existing shot's id keeps what was made for it; no id (or an unknown one) is a new shot. */
  id?: string;
  narration?: string;
  picture?: string;
  motion?: string;
  sound?: string;
  cast?: string[];
  seconds?: number;
  hold?: number;
  offset?: number;
  take?: number;
}

export interface FilmUpdateRequest {
  title?: string;
  style?: string;
  score?: string;
  mode?: FilmMode;
  aspect?: FilmAspect;
  resolution?: FilmResolution;
  cast?: string[];
  narrator?: FilmNarrator;
  /** The whole storyboard, in order: shots left out are removed. */
  shots?: FilmShotInput[];
  mix?: Partial<FilmMix>;
}

export interface FilmRollRequest {
  /** Start at this time (seconds since 1970) instead of now: "roll tonight". */
  start_at?: number | null;
  mode?: FilmMode;
}

export interface FilmList {
  object: 'list';
  data: FilmSummary[];
  limit: number;
}

// ---- arithmetic -----------------------------------------------------------------------------------------------

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, value));
const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Shots a film of this length is planned with: one every five seconds. */
export function filmShotCount(length: number): number {
  return clamp(Math.round(length / FILM_LIMITS.clip_s), 2, FILM_LIMITS.shots);
}

/** Words of narration that fit one planned shot. */
export function filmWordsPerShot(length: number): number {
  const per = length / filmShotCount(length) - FILM_LEAD_S - FILM_TAIL_S;
  return Math.max(4, Math.floor(per / FILM_SECONDS_PER_WORD));
}

export function countWords(text: string): number {
  return text.trim() ? text.trim().split(/\s+/).length : 0;
}

/** How long a line takes to say, before the voice has spoken it. */
export function narrationEstimate(text: string): number {
  return round2(countWords(text) * FILM_SECONDS_PER_WORD);
}

/**
 * The length of a shot on the timeline: its planned length, or longer when its narration (as spoken, else as
 * estimated, with a breath before and after) needs more; plus the user's nudge, which never cuts into the line.
 */
export function shotLength(shot: Pick<FilmShot, 'narration' | 'seconds' | 'hold'>, spokenSeconds: number | null): number {
  const hasLine = shot.narration.trim() !== '';
  const said = hasLine ? (spokenSeconds ?? narrationEstimate(shot.narration)) : 0;
  // A spoken shot is never shorter than its line; a short line still gets the shot's planned length, so a film of
  // twelve planned shots lasts the minute that was asked for.
  const base = hasLine ? Math.max(said + FILM_LEAD_S + FILM_TAIL_S, shot.seconds) : shot.seconds;
  return round2(clamp(base + (shot.hold || 0), hasLine ? Math.max(FILM_LIMITS.min_shot_s, Math.min(said + FILM_LEAD_S, FILM_LIMITS.max_shot_s)) : FILM_LIMITS.min_shot_s, FILM_LIMITS.max_shot_s));
}

/** Clips of the video model a shot of this length needs (each at most five seconds), up to `max`. */
export function clipsNeeded(seconds: number, max = 3): number {
  return clamp(Math.ceil((seconds - 0.05) / FILM_LIMITS.clip_s), 1, Math.max(1, max));
}

export interface TimelineShot {
  start: number;
  length: number;
  /** When the narration starts and ends (equal when the shot is silent). */
  voice_start: number;
  voice_end: number;
}

/**
 * Where every shot sits: shots overlap by the cross-fade, so shot i starts at the sum of the lengths before it minus
 * i cross-fades. The cross-fade is never longer than half the shortest shot.
 */
export function filmTimeline(lengths: readonly number[], spoken: readonly (number | null)[], crossfade: number): { shots: TimelineShot[]; total: number; crossfade: number } {
  const shortest = lengths.length ? Math.min(...lengths) : 0;
  const fade = lengths.length > 1 ? round2(clamp(crossfade, 0, Math.min(FILM_LIMITS.crossfade_max_s, shortest / 2))) : 0;
  const shots: TimelineShot[] = [];
  let at = 0;
  lengths.forEach((length, index) => {
    const start = round2(at);
    const said = spoken[index] ?? 0;
    const voiceStart = round2(start + FILM_LEAD_S + (index > 0 ? fade / 2 : 0));
    shots.push({ start, length, voice_start: voiceStart, voice_end: round2(voiceStart + said) });
    at += length - fade;
  });
  const total = lengths.length ? round2(at + fade) : 0;
  return { shots, total, crossfade: fade };
}

const stamp = (seconds: number, comma: string): string => {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const pad = (value: number, size = 2): string => String(value).padStart(size, '0');
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${comma}${pad(ms % 1000, 3)}`;
};

/** The narration as SubRip subtitles: one cue per spoken shot, shown from its first word until just after its last. */
export function filmSubtitles(lines: readonly { text: string; start: number; end: number }[]): string {
  return lines
    .filter((line) => line.text.trim() && line.end > line.start)
    .map((line, index) => `${index + 1}\n${stamp(line.start, ',')} --> ${stamp(line.end + 0.25, ',')}\n${line.text.trim().replace(/\s*\n\s*/g, ' ')}\n`)
    .join('\n');
}

/** A new shot with the defaults. */
export function blankShot(id: string, seconds: number = FILM_LIMITS.clip_s): FilmShot {
  return { id, narration: '', picture: '', motion: '', sound: '', cast: [], seconds, hold: 0, offset: 0, take: 0 };
}

const MOVES = ['slow push in', 'slow pan to the right', 'gentle drift upward', 'slow pull back', 'slow pan to the left', 'the camera holds still, small movements in the scene'];

/**
 * A storyboard without a language model: the premise's sentences, spread over the shots, become the narration, and
 * each line is also its own picture prompt. Plain, but it gives the user something to edit.
 */
export function plainStoryboard(premise: string, length: number, newId: (index: number) => string): FilmShot[] {
  const count = filmShotCount(length);
  const sentences = premise.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
  const words = filmWordsPerShot(length);
  // Long sentences are cut at commas, then at the word budget, so no line outgrows its shot.
  const pieces: string[] = [];
  for (const sentence of sentences.length ? sentences : [premise.trim() || 'A short film.']) {
    let rest = sentence.split(' ');
    while (rest.length > words + 3) {
      let cut = words;
      for (let i = Math.min(rest.length - 1, words + 2); i >= Math.max(3, words - 5); i -= 1) {
        if (/[,;:]$/.test(rest[i - 1] ?? '')) { cut = i; break; }
      }
      pieces.push(rest.slice(0, cut).join(' '));
      rest = rest.slice(cut);
    }
    pieces.push(rest.join(' '));
  }
  const used = Math.min(count, Math.max(2, pieces.length));
  const shots: FilmShot[] = [];
  for (let index = 0; index < used; index += 1) {
    // More pieces than shots: the last shot takes what is left.
    const text = index < used - 1 ? (pieces[index] ?? '') : pieces.slice(index).join(' ');
    const line = text.slice(0, FILM_LIMITS.narration);
    shots.push({ ...blankShot(newId(index)), narration: line, picture: (line || premise).slice(0, FILM_LIMITS.picture), motion: MOVES[index % MOVES.length] as string });
  }
  return shots;
}

/** Rough filming time left, in seconds: clips still to make at `clipMinutes` each (one pair of GPUs at a time). */
export function filmEta(clipsLeft: number, clipMinutes: number): number | null {
  return clipsLeft > 0 ? Math.round(clipsLeft * clipMinutes * 60) : null;
}

export function formatFilmTime(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}
