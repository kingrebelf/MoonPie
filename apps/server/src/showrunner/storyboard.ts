import { FILM_LIMITS, filmShotCount, filmWordsPerShot, type FilmShot } from '@moonpie/shared';
import { isRecord } from '../util/misc.js';

/**
 * The storyboard a language model writes for a film: one schema-checked reply with a title, a line for the score and
 * a list of shots (narration, picture prompt, camera note, sound cue, who is in it).
 */

export interface StoryboardAsk {
  premise: string;
  length: number;
  style: string;
  /** The cast: the name the writer uses and how the character looks. */
  cast: { id: string; name: string; look: string }[];
}

export interface StoryboardDraft {
  title: string;
  score: string;
  shots: Omit<FilmShot, 'id'>[];
}

export const STORYBOARD_SYSTEM =
  'You are the writer and storyboard artist of a short narrated film. You get a premise, a length, a look and a cast, and you ' +
  'write the whole film as a list of shots. Reply with exactly one JSON object and nothing else.\n' +
  'Rules:\n' +
  '- "title": a short title. "score": one line describing instrumental music for the film (instruments, mood, tempo).\n' +
  '- "shots": exactly the number of shots asked for, in story order, telling a complete little story with a beginning, a turn and an ending.\n' +
  '- each shot\'s "narration" is one sentence the narrator says over it, within the word limit given; plain spoken language, no stage directions.\n' +
  '- each shot\'s "picture" describes the first frame for an image model: who and what is seen, where, the light, the framing. ' +
  'It must stand alone: the image model knows no names and has not read the other shots, so describe each character by their look every time.\n' +
  '- each shot\'s "motion" says in a few words how the shot moves (camera and action), for a video model: for example "slow push in as he lifts the lamp".\n' +
  '- each shot\'s "sound" is a short description of one sound heard in it (not music, not speech), or an empty string.\n' +
  '- each shot\'s "cast" lists the names of the cast members seen in it (exactly as given), or is empty.';

export const STORYBOARD_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'score', 'shots'],
  properties: {
    title: { type: 'string' },
    score: { type: 'string' },
    shots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['narration', 'picture', 'motion', 'sound', 'cast'],
        properties: { narration: { type: 'string' }, picture: { type: 'string' }, motion: { type: 'string' }, sound: { type: 'string' }, cast: { type: 'array', items: { type: 'string' } } },
      },
    },
  },
};

export function storyboardPrompt(ask: StoryboardAsk): string {
  const count = filmShotCount(ask.length);
  const cast = ask.cast.length ? ask.cast.map((member) => `- ${member.name}: ${member.look || 'no description'}`).join('\n') : '(no fixed cast: invent who is needed)';
  return [
    `Premise: ${ask.premise}`,
    `Length: about ${ask.length} seconds, so write exactly ${count} shots.`,
    `Narration: at most ${filmWordsPerShot(ask.length)} words per shot.`,
    `Look of the pictures: ${ask.style || 'your choice; keep it the same in every shot'}`,
    `Cast:\n${cast}`,
  ].join('\n');
}

const clean = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** The model's reply as a storyboard: fields trimmed to their limits, cast names turned into ids, empty shots dropped. */
export function parseStoryboard(reply: Record<string, unknown>, ask: StoryboardAsk): StoryboardDraft | null {
  if (!Array.isArray(reply.shots)) return null;
  const byName = new Map(ask.cast.map((member) => [member.name.toLowerCase(), member.id]));
  const shots: Omit<FilmShot, 'id'>[] = [];
  // Every shot is planned at the film's length shared out (five seconds); a longer line makes its own shot longer.
  const planned = Math.max(2, Math.min(FILM_LIMITS.max_shot_s, Math.round((ask.length / filmShotCount(ask.length)) * 2) / 2));
  for (const raw of reply.shots.slice(0, FILM_LIMITS.shots)) {
    if (!isRecord(raw)) continue;
    const narration = clean(raw.narration, FILM_LIMITS.narration);
    const picture = clean(raw.picture, FILM_LIMITS.picture);
    if (!narration && !picture) continue;
    const names = Array.isArray(raw.cast) ? raw.cast : [];
    // The words of the shot, for a whole-word look-up of cast names (no pattern is built from the names).
    const words = ` ${`${picture} ${narration}`.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
    const cast = [...new Set(names.flatMap((name) => (typeof name === 'string' && byName.has(name.trim().toLowerCase()) ? [byName.get(name.trim().toLowerCase()) as string] : [])))];
    // A picture prompt that names a cast member counts too: models forget the list now and then.
    for (const member of ask.cast) if (!cast.includes(member.id) && words.includes(` ${member.name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `)) cast.push(member.id);
    shots.push({
      narration, picture: picture || narration, motion: clean(raw.motion, FILM_LIMITS.motion), sound: clean(raw.sound, FILM_LIMITS.sound), cast: cast.slice(0, FILM_LIMITS.cast),
      seconds: planned, hold: 0, offset: 0, take: 0,
    });
  }
  if (shots.length < 2) return null;
  return { title: clean(reply.title, FILM_LIMITS.title), score: clean(reply.score, FILM_LIMITS.score), shots };
}

export const DAILIES_SYSTEM =
  'You check clips of a short film for technical faults, like an assistant watching the dailies. You see a few frames of one ' +
  'clip, in order, and the description of what the shot should show. Reply with exactly one JSON object: {"ok": true or false, ' +
  '"reason": "one short sentence"}. Say ok false only for clear faults: a picture that falls apart or melts, bodies or faces ' +
  'that deform badly, a scene that changes into something else entirely, frames that are black, blank or noise. Small ' +
  'differences from the description, odd style and little motion are fine: say ok true.';

export const DAILIES_SCHEMA = { type: 'object', additionalProperties: false, required: ['ok', 'reason'], properties: { ok: { type: 'boolean' }, reason: { type: 'string' } } };
