/**
 * Pie Radio (docs/PIE-RADIO.md): stations that play the owner's Library songs that fit a style, with a host who
 * speaks between songs and new songs composed in the background at `batch` priority. Pure data and logic here (the
 * web UI, the mock server and the server share it); the server module is `apps/server/src/radio/`.
 */
import { z } from 'zod';

export const RADIO_ROUTES = {
  info: '/api/radio/info',
  stations: '/api/radio/stations',
  station: '/api/radio/stations/:id',
  queue: '/api/radio/stations/:id/queue',
  next: '/api/radio/stations/:id/next',
  vote: '/api/radio/stations/:id/vote',
  request: '/api/radio/stations/:id/request',
  songAudio: '/api/radio/stations/:id/songs/:job/audio',
  breakAudio: '/api/radio/stations/:id/breaks/:job/audio',
  jingleAudio: '/api/radio/stations/:id/jingle',
} as const;

export const RADIO_STATION_ID_RE = /^rad_[A-Za-z0-9]{6,40}$/;

export const RadioConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Pie Radio as a whole. Off: its routes answer 404 and nothing is composed.'),
    max_stations: z.number().int().min(1).max(200).default(12).describe('Stations one user or key may save.'),
    compose_new_songs: z.boolean().default(true).describe('Compose new songs in the background (ACE-Step, `batch` class) while a station is playing. Off: stations only play Library songs.'),
    songs_per_hour: z.number().int().min(0).max(60).default(4).describe('New songs one owner\'s stations may start per hour. 0 = none.'),
    songs_per_day: z.number().int().min(0).max(500).default(24).describe('New songs one owner\'s stations may start per day. 0 = none.'),
    song_seconds: z.number().int().min(20).max(600).default(150).describe('Length of a composed song, in seconds.'),
    song_quality: z.enum(['fast', 'high']).default('fast').describe('Quality preset of composed songs: `fast` (ACE-Step turbo) or `high`.'),
    keep_days: z.number().int().min(0).max(3650).default(7).describe('Days a composed song nobody liked is kept before it is deleted. 0 = keep them all.'),
    host_llm: z.boolean().default(true).describe('Let the language model write the host\'s lines (and lyrics of sung songs). Off: the host uses built-in sentences and new songs are instrumental.'),
    idle_after_s: z.number().int().min(30).max(3600).default(120).describe('Seconds after the last player check-in before a station counts as off air and stops composing.'),
  })
  .prefault({});
export type RadioConfig = z.infer<typeof RadioConfigSchema>;

export const RADIO_VOCALS = ['instrumental', 'mixed', 'songs'] as const;
export type RadioVocals = (typeof RADIO_VOCALS)[number];

const short = (max: number) => z.string().trim().max(max);

export const RadioHostSchema = z
  .object({
    /** The host speaks between songs. */
    enabled: z.boolean().default(true),
    name: short(40).default('Captain Biscuit'),
    /** A voice of `GET /v1/audio/voices` (built-in or the owner's library). */
    voice: short(80).default('af_heart'),
    /** A break after this many songs. */
    every: z.number().int().min(1).max(12).default(3),
    /** The host may say the time of day. */
    say_time: z.boolean().default(true),
    /** The host may mention what finished on the server for this owner (jobs, scheduled runs). Off for an office. */
    mention_activity: z.boolean().default(false),
  })
  .prefault({});
export type RadioHost = z.infer<typeof RadioHostSchema>;

export const RadioStationInputSchema = z.object({
  name: short(60).min(1),
  /** The station's sound in words: genre, mood, instruments, tempo ("lo-fi, warm keys, 70-85 bpm"). */
  style: short(400).min(2),
  vocals: z.enum(RADIO_VOCALS).default('instrumental'),
  /** Share of new (composed) songs among the songs played: 0 = Library only, 1 = only new music. */
  new_share: z.number().min(0).max(1).default(0.5),
  /** A short station jingle (Stable Audio) before the host speaks. */
  jingle: z.boolean().default(true),
  host: RadioHostSchema,
  color: z.enum(['violet', 'mint', 'gold', 'rose', 'ice', 'orchid']).default('violet'),
});
export type RadioStationInput = z.infer<typeof RadioStationInputSchema>;

export interface RadioStation extends RadioStationInput {
  id: string;
  /** What this station's listeners liked so far, as style words ("warm keys, vinyl crackle"); '' until there are likes. */
  taste: string;
  likes: number;
  dislikes: number;
  plays: number;
  /** A check-in arrived within `radio.idle_after_s`. */
  on_air: boolean;
  created_at: number;
  updated_at: number;
}

export type RadioItemType = 'song' | 'break';
export type RadioItemState = 'ready' | 'composing' | 'waiting' | 'failed';

export interface RadioItem {
  /** Stable while the item is in the queue. */
  id: string;
  type: RadioItemType;
  state: RadioItemState;
  /** The song or speech job. */
  job_id: string | null;
  title: string;
  /** Where it came from, in words ("from your Library · liked", "New song · composed 14 minutes ago"). */
  subtitle: string;
  /** Style words of a song. */
  style: string;
  /** `library`: an existing song; `new`: composed by this station; `request`: asked for by the listener. */
  origin: 'library' | 'new' | 'request' | 'host';
  audio_url: string | null;
  /** Played before the host's line when the station has a jingle. */
  jingle_url: string | null;
  cover_url: string | null;
  duration_s: number | null;
  /** 0..1 while composing. */
  progress: number;
  /** What the host says (breaks). */
  text: string | null;
  vote: 'up' | 'down' | null;
}

export interface RadioQueue {
  station: RadioStation;
  now: RadioItem | null;
  /** Up next, in order. */
  next: RadioItem[];
  /** Songs being composed for this station that are not in `next` yet. */
  composing: RadioItem[];
  /** Why nothing new is composed right now, in words; null while composing is possible. */
  compose_note: string | null;
  /** Library songs this station can draw from. */
  library_matches: number;
  /** True when no Library song fits the style and the station plays the whole Library instead. */
  widened: boolean;
}

export interface RadioPreset {
  id: string;
  name: string;
  style: string;
  vocals: RadioVocals;
  color: RadioStationInput['color'];
  blurb: string;
}

export interface RadioInfo {
  enabled: boolean;
  presets: RadioPreset[];
  max_stations: number;
  /** New songs can be composed here (the setting is on and ACE-Step is installed and healthy). */
  can_compose: boolean;
  /** The host can speak (a voice model is installed). */
  can_speak: boolean;
  can_jingle: boolean;
  compose_why_not: string | null;
  voices: { id: string; name: string }[];
  limits: { songs_per_hour: number; songs_per_day: number; song_seconds: number; keep_days: number };
}

export const RADIO_PRESETS: readonly RadioPreset[] = [
  { id: 'lofi-bakery', name: 'Lo-fi bakery', style: 'lo-fi hip hop, warm electric piano, soft drums, vinyl crackle, 70-85 bpm, cosy', vocals: 'instrumental', color: 'gold', blurb: 'Warm keys for slow mornings.' },
  { id: 'synthwave-drive', name: 'Synthwave drive', style: 'synthwave, retro analog synths, driving bass, gated drums, neon night, 100-118 bpm', vocals: 'mixed', color: 'orchid', blurb: 'Neon roads after dark.' },
  { id: 'rainy-tram', name: 'Rainy tram', style: 'ambient piano, soft rain, mellow pads, slow, reflective, 60-75 bpm', vocals: 'instrumental', color: 'ice', blurb: 'Soft keys for grey days.' },
  { id: 'kitchen-jazz', name: 'Kitchen jazz', style: 'jazz trio, upright bass, brushed drums, piano, swing, relaxed', vocals: 'instrumental', color: 'rose', blurb: 'A trio while the pan heats.' },
  { id: 'deep-focus', name: 'Deep focus', style: 'ambient electronic, minimal, slow evolving pads, no drums, calm', vocals: 'instrumental', color: 'mint', blurb: 'Nothing that asks for attention.' },
  { id: 'campfire-folk', name: 'Campfire folk', style: 'indie folk, acoustic guitar, warm vocals, harmonica, gentle, mid-tempo', vocals: 'songs', color: 'violet', blurb: 'Songs with stories in them.' },
];

// ---- matching and programme logic (pure) --------------------------------------------------------------------------

const STOP = new Set(['a', 'an', 'and', 'the', 'of', 'in', 'on', 'at', 'for', 'with', 'no', 'to', 'by', 'bpm', 'music', 'song', 'songs', 'feel', 'style', 'vocal', 'vocals', 'voice']);

/**
 * The words a style is made of, lower-case, without filler and numbers. A hyphenated word counts joined, so "lo-fi"
 * and "lofi" are the same word ("lo-fi hip-hop, 70-85 bpm" gives lofi, hiphop, hip, hop).
 */
export function styleTokens(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9#'-]+/)) {
    const word = raw.replace(/^[-']+|[-']+$/g, '');
    if (word.length < 2 || STOP.has(word) || /^\d[\d-]*$/.test(word)) continue;
    out.add(word.replace(/-/g, ''));
    if (word.includes('-')) for (const part of word.split('-')) if (part.length > 2 && !STOP.has(part)) out.add(part);
  }
  return [...out];
}

/** The first part of a style ("lo-fi hip hop" of "lo-fi hip hop, warm keys, 70-85 bpm"): what kind of music it is. */
export function genreTokens(style: string): string[] {
  return styleTokens(style.split(/[,;\n]+/).find((part) => styleTokens(part).length > 0) ?? '');
}

export interface RadioCandidate {
  job_id: string;
  /** Title, style prompt and tags joined. */
  text: string;
  favorite: boolean;
  vote: 'up' | 'down' | null;
  /** Composed by this station. */
  station_made: boolean;
  /** Seconds since it last played on this station; null: never. */
  last_played_ago_s: number | null;
  plays: number;
  created_at: number;
}

/** How well a song fits a station: the share of the station's style words found in the song's words (0..1). */
export function fitScore(stationTokens: readonly string[], songText: string): number {
  if (stationTokens.length === 0) return 0;
  const words = new Set(styleTokens(songText));
  let hit = 0;
  for (const token of stationTokens) if (words.has(token)) hit += 1;
  return hit / stationTokens.length;
}

/**
 * The order a station would play its candidates in: disliked songs never, songs made for the station and songs that
 * fit first, liked ones favoured, recently played ones pushed back. A song fits when it shares a word with the
 * station's genre (the first part of its style), or matches at least half as many style words as the best match: one
 * shared word such as "piano" does not put a jazz trio on a lo-fi station. `rand` (0..1) breaks ties so a station
 * does not repeat itself. Returns `widened: true` when nothing fits and the whole Library is used.
 */
export function rankCandidates(style: string, candidates: readonly RadioCandidate[], rand: () => number = Math.random): { ranked: (RadioCandidate & { score: number; fit: number })[]; widened: boolean; matches: number } {
  const tokens = styleTokens(style);
  const genre = new Set(genreTokens(style));
  const scored = candidates
    .filter((c) => c.vote !== 'down')
    .map((c) => {
      const words = c.station_made ? [] : styleTokens(c.text);
      return { ...c, fit: c.station_made ? 1 : fitScore(tokens, c.text), genre: c.station_made || words.some((word) => genre.has(word)) };
    });
  const best = scored.reduce((max, c) => (c.station_made ? max : Math.max(max, c.fit)), 0);
  const fitting = scored.filter((c) => c.fit > 0 && (c.genre || c.fit >= best / 2));
  const widened = fitting.length === 0 && scored.length > 0;
  const pool = widened ? scored : fitting;
  const ranked = pool
    .map(({ genre: inGenre, ...c }) => {
      let score = c.fit * 3 + (inGenre ? 1 : 0) + (c.vote === 'up' ? 1.5 : 0) + (c.favorite ? 0.75 : 0) + rand() * 1.2;
      if (c.last_played_ago_s !== null) {
        // Just played: far back. The penalty fades over six hours.
        score -= 6 * Math.max(0, 1 - c.last_played_ago_s / 21_600);
        score -= Math.min(1, c.plays * 0.1);
      } else if (c.station_made) score += 1; // a new song nobody heard yet goes near the front
      return { ...c, score };
    })
    .sort((a, b) => b.score - a.score || (a.job_id < b.job_id ? -1 : 1));
  return { ranked, widened, matches: fitting.length };
}

/** The style words liked songs have in common, most frequent first: the station's "taste" memory. */
export function tasteOf(likedTexts: readonly string[], stationStyle: string, max = 6): string {
  const own = new Set(styleTokens(stationStyle));
  const counts = new Map<string, number>();
  for (const text of likedTexts) {
    for (const phrase of text.toLowerCase().split(/[,;\n]+/).map((p) => p.trim()).filter((p) => p.length > 2 && p.length <= 40)) {
      if (styleTokens(phrase).every((token) => own.has(token))) continue;
      counts.set(phrase, (counts.get(phrase) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, max).map(([phrase]) => phrase).join(', ');
}

const TITLE_A = ['Flour', 'Midnight', 'Paper', 'Velvet', 'Copper', 'Quiet', 'Amber', 'Slow', 'Neon', 'Honey', 'Silver', 'Morning', 'Rainy', 'Golden', 'Distant', 'Soft', 'Late', 'Paper', 'Cinnamon', 'Blue'];
const TITLE_B = ['Dust', 'Tram', 'Lantern', 'Window', 'Counter', 'Harbour', 'Kettle', 'Avenue', 'Garden', 'Signal', 'Staircase', 'Postcard', 'Orchard', 'Balcony', 'Crossing', 'Oven', 'Drift', 'Shoreline', 'Rooftop', 'Hour'];
const MOODS = ['a little brighter', 'a little slower', 'with a gentle intro', 'with a long outro', 'more spacious', 'with a warmer bass', 'a touch dreamier', 'with a playful melody', 'more intimate', 'with a steady groove'];

export interface ComposeBrief {
  title: string;
  /** The style prompt for the music model. */
  prompt: string;
  instrumental: boolean;
}

/**
 * A brief for the next new song without a language model: the station's style, what its listeners liked, one mood
 * word for variety, and a made-up title that is not among `usedTitles`. `rand` makes it testable.
 */
export function composeBrief(station: Pick<RadioStationInput, 'style' | 'vocals'> & { taste: string }, usedTitles: readonly string[], rand: () => number = Math.random, request = ''): ComposeBrief {
  const used = new Set(usedTitles.map((t) => t.toLowerCase()));
  let title = '';
  for (let attempt = 0; attempt < 40 && (!title || used.has(title.toLowerCase())); attempt += 1) {
    title = `${TITLE_A[Math.floor(rand() * TITLE_A.length)] as string} ${TITLE_B[Math.floor(rand() * TITLE_B.length)] as string}`;
  }
  const wish = request.trim().replace(/\s+/g, ' ').slice(0, 200);
  const parts = [wish, station.style.trim(), station.taste, wish ? '' : (MOODS[Math.floor(rand() * MOODS.length)] as string)].filter(Boolean);
  return { title, prompt: parts.join(', ').slice(0, 900), instrumental: station.vocals !== 'songs' };
}

/** "ten past nine", "half past three", "nearly noon": how a radio host says the time. */
export function spokenTime(hour: number, minute: number): string {
  const names = ['twelve', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'];
  const h = (n: number): string => names[((n % 12) + 12) % 12] as string;
  const rounded = Math.round(minute / 5) * 5;
  if (rounded === 0) return `${h(hour)} o'clock`;
  if (rounded === 60) return `${h(hour + 1)} o'clock`;
  if (rounded === 15) return `quarter past ${h(hour)}`;
  if (rounded === 30) return `half past ${h(hour)}`;
  if (rounded === 45) return `quarter to ${h(hour + 1)}`;
  const words: Record<number, string> = { 5: 'five', 10: 'ten', 20: 'twenty', 25: 'twenty-five' };
  return rounded < 30 ? `${words[rounded] as string} past ${h(hour)}` : `${words[60 - rounded] as string} to ${h(hour + 1)}`;
}

export interface HostFacts {
  station: string;
  host: string;
  /** The song that just played; null at the start of a session. */
  previous: string | null;
  /** The song coming up. */
  upcoming: string | null;
  /** Whether the next song is one the station composed. */
  upcoming_new: boolean;
  /** "ten past nine", or null when the host does not say the time. */
  time: string | null;
  /** One thing that finished on the server ("your video Harbour at dawn finished rendering"); null: nothing to say. */
  news: string | null;
}

/** The host's line without a language model: short, always true to the facts. `rand` picks the wording. */
export function hostLine(facts: HostFacts, rand: () => number = Math.random): string {
  const pick = (options: string[]): string => options[Math.floor(rand() * options.length)] as string;
  const out: string[] = [];
  if (facts.previous) out.push(pick([`That was ${facts.previous}.`, `You just heard ${facts.previous}.`, `${facts.previous}, right here on ${facts.station}.`]));
  else out.push(pick([`This is ${facts.station}.`, `You are listening to ${facts.station}.`]));
  if (facts.time) out.push(pick([`It is ${facts.time}.`, `The time is ${facts.time}.`]));
  if (facts.news) out.push(`${facts.news.replace(/[.!\s]+$/, '')}.`);
  if (facts.upcoming) out.push(facts.upcoming_new ? pick([`Next, something brand new: ${facts.upcoming}.`, `Coming up, a song nobody has heard yet: ${facts.upcoming}.`]) : pick([`Next up, ${facts.upcoming}.`, `Coming up: ${facts.upcoming}.`]));
  out.push(pick([`I am ${facts.host}. Stay close.`, `${facts.host} here, keeping you company.`, `More music with ${facts.host}.`]));
  return out.join(' ');
}

/** The messages that ask a language model for the host's line. The facts are data; the model adds no others. */
export function hostMessages(facts: HostFacts): { role: 'system' | 'user'; content: string }[] {
  const system = [
    `You are ${facts.host}, the warm, brief host of a small personal radio station called "${facts.station}".`,
    'Write what you say between two songs: 2 to 4 short spoken sentences, at most 60 words, plain text only.',
    'Use only the facts given. Do not invent news, weather, names or times. No stage directions, no emoji, no quotes around the text.',
  ].join(' ');
  const lines = [
    facts.previous ? `The song that just played: ${facts.previous}` : 'This is the start of the listening session.',
    facts.upcoming ? `The next song: ${facts.upcoming}${facts.upcoming_new ? ' (a brand-new song composed for this station a moment ago)' : ''}` : '',
    facts.time ? `The time now: ${facts.time}` : 'Do not mention the time.',
    facts.news ? `One thing to mention about the listener's server: ${facts.news}` : '',
  ].filter(Boolean);
  return [{ role: 'system', content: system }, { role: 'user', content: lines.join('\n') }];
}

/** A model's answer as one spoken line: thinking blocks, quotes and markdown removed, cut at 480 characters. */
export function cleanSpoken(text: string, maxChars = 480): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_#`>]+/g, '').replace(/\s+/g, ' ').trim();
  out = out.replace(/^["'“”]+|["'“”]+$/g, '').trim();
  if (out.length <= maxChars) return out;
  const cut = out.slice(0, maxChars);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > maxChars / 2 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}
