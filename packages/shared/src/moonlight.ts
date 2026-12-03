/**
 * Moonlight Shift (docs/MOONLIGHT.md): leave wishes during the day, the idle GPUs work through them at night, and
 * the results wait on a breakfast tray in the morning. Config section `moonlight`, owned by the moonlight module.
 */
import { z } from 'zod';
import { parseHhmm, systemTimeZone, zonedParts } from './schedules-time.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time as HH:MM (24-hour)');

export const MoonlightConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Work through the wish list at night. Off: wishes can still be left, but nothing runs until this is on again.'),
    start: hhmm.default('01:00').describe('Local time the night shift starts (HH:MM, 24-hour).'),
    end: hhmm.default('06:00').describe('Local time it stops starting new work (HH:MM). Earlier than `start` means the next morning. A job that is already running finishes.'),
    timezone: z.string().max(64).nullable().default(null).describe('IANA time zone of `start` and `end` (for example `America/Chicago`). Null: the server\'s own.'),
    days: z.array(z.number().int().min(0).max(6)).min(1).default([0, 1, 2, 3, 4, 5, 6]).describe('Days (0 = Sunday ... 6 = Saturday) on which a night shift starts.'),
    max_gpu_hours: z.number().min(0.1).max(96).default(4).describe('GPU time one night may use, in hours, summed over all cards. The shift stops starting work when its jobs have used this much.'),
    max_jobs: z.number().int().min(1).max(2000).default(80).describe('Jobs one night may start, all wishes together.'),
    max_jobs_per_wish: z.number().int().min(1).max(200).default(24).describe('Jobs one wish may become ("200 logo ideas" is cut to this many).'),
    max_wishes_per_owner: z.number().int().min(1).max(500).default(30).describe('Wishes one account may have waiting.'),
    parallel: z.number().int().min(1).max(8).default(3).describe('Night-shift jobs waiting or running at once. More use more cards at the same time.'),
    yield_to_people: z.boolean().default(true).describe('Start nothing new while someone has a job of their own waiting or running, and carry on once they are done.'),
    run_in_quiet_hours: z.boolean().default(false).describe('Work during the thermal quiet hours too. Off: the shift waits while quiet hours are in force (the fans stay quiet at night).'),
    judge: z.boolean().default(true).describe('Let the vision model look at each wish\'s pictures and mark the best few as top picks. Everything stays on the tray either way.'),
    picks_per_wish: z.number().int().min(1).max(10).default(3).describe('Top picks the judge marks per wish.'),
    allow_surprise: z.boolean().default(true).describe('Let people turn on "Surprise me": on a night with an empty wish list, new takes on their recent favourites.'),
    surprise_jobs: z.number().int().min(1).max(50).default(6).describe('Jobs a "Surprise me" night makes per person.'),
    expire_days: z.number().int().min(0).max(365).default(14).describe('Days after which night-shift results nobody kept are deleted. 0: never. Kept results are never deleted by this.'),
    notify: z.boolean().default(true).describe('Send a morning message with the top picks to the linked chats of whoever left the wishes.'),
    watts_per_gpu: z.number().min(1).max(1000).nullable().default(null).describe('Watts one busy GPU draws, for the electricity estimate. Null: the power cap of the thermal profile in force.'),
  })
  .prefault({});
export type MoonlightConfig = z.infer<typeof MoonlightConfigSchema>;

export const MOONLIGHT_JOB_KINDS = ['image', 'cutout', '3d', 'sound', 'music', 'video'] as const;
export type MoonlightJobKind = (typeof MOONLIGHT_JOB_KINDS)[number];

export const MOONLIGHT_LIMITS = {
  maxTextChars: 500,
  /** The JSON of a studio request kept with a wish (uploads included). */
  maxRequestBytes: 12 * 1024 * 1024,
} as const;

/** What a wish asks for: free text (planned at night), one studio request as its form made it, or a recipe run. */
export const WishRequestSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('job'), kind: z.enum(MOONLIGHT_JOB_KINDS), body: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('recipe'), recipe_id: z.string().min(1).max(64), inputs: z.record(z.string(), z.string()).default({}) }),
]);
export type WishRequest = z.infer<typeof WishRequestSchema>;

export const WishCreateSchema = z.object({
  /** What you want, in words. For a studio request or a recipe: its short label on the list. */
  text: z.string().trim().min(1, 'write the wish').max(MOONLIGHT_LIMITS.maxTextChars),
  /** A note for the planner ("flat, two colours"). */
  note: z.string().trim().max(300).optional(),
  request: WishRequestSchema.default({ type: 'text' }),
});
export type WishCreate = z.input<typeof WishCreateSchema>;

export type WishState = 'waiting' | 'running' | 'done' | 'failed' | 'cancelled';
export type WishSource = 'web' | 'studio' | 'chat' | 'surprise' | 'api';

export interface WishEstimate {
  jobs: number;
  /** GPU seconds, summed over cards. */
  gpu_s: number;
  kwh: number;
  disk_mb: number;
  /** `history`: from this server's own finished jobs; `default`: a rule of thumb (nothing of the kind was made yet). */
  basis: 'history' | 'default';
}

export interface Wish {
  id: string;
  text: string;
  note: string | null;
  /** `text`, `job` (with its kind) or `recipe`; a studio request's body is not echoed. */
  request: { type: 'text' } | { type: 'job'; kind: MoonlightJobKind } | { type: 'recipe'; recipe_id: string };
  source: WishSource;
  state: WishState;
  estimate: WishEstimate;
  /** The night it ran (`YYYY-MM-DD`, the date the shift started), once it has. */
  night: string | null;
  job_ids: string[];
  /** Why it stopped, or what was left out ("cut to 24 jobs"). */
  message: string | null;
  owner_name: string | null;
  created_at: number;
  finished_at: number | null;
}

export interface MoonlightWindow {
  start: string;
  end: string;
  zone: string;
  /** Epoch seconds of the next start (or of tonight's, while a shift is in its window). */
  next_start: number | null;
  /** In the window right now. */
  open: boolean;
}

export type MoonlightShiftState = 'off' | 'idle' | 'working' | 'yielding' | 'quiet_hours' | 'budget_spent' | 'finishing';

export interface MoonlightStatus {
  enabled: boolean;
  window: MoonlightWindow;
  shift: {
    state: MoonlightShiftState;
    /** In words: "waiting for 01:00", "paused: someone is using the GPUs". */
    reason: string;
    night: string | null;
    jobs_started: number;
    gpu_s_used: number;
  };
  /** The caller's waiting wishes, summed. */
  total: WishEstimate;
  limits: { max_gpu_hours: number; max_jobs: number; max_wishes: number };
  surprise: { allowed: boolean; on: boolean };
  /** The caller may change the settings (the owner). */
  can_configure: boolean;
  wishes: Wish[];
}

export type TrayVerdict = 'kept' | 'tossed' | null;

export interface TrayItem {
  job_id: string;
  wish_id: string;
  kind: string;
  title: string;
  state: string;
  top_pick: boolean;
  /** Why the judge picked it, when it said. */
  pick_reason: string | null;
  verdict: TrayVerdict;
  created_at: number;
}

export interface TrayNight {
  /** `YYYY-MM-DD`. */
  night: string;
  /** The dated library collection the results are in. */
  collection_id: string | null;
  wishes: { id: string; text: string; state: WishState; message: string | null; jobs: number }[];
  items: TrayItem[];
  counts: { total: number; kept: number; tossed: number; undecided: number; top_picks: number };
  /** Seconds of GPU time the night used. */
  gpu_s: number;
  /** When results nobody kept are deleted (epoch seconds), or null for never. */
  expires_at: number | null;
}

export const TrayVerdictSchema = z.object({
  /** Jobs and what to do with each: keep, toss (deleted now), or undo a keep. */
  items: z.array(z.object({ job_id: z.string().min(1).max(64), verdict: z.enum(['keep', 'toss', 'clear']) })).min(1).max(500),
});
/** "Keep picks, toss rest" for one night. */
export const TrayFinishSchema = z.object({ night: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

export const MoonlightPrefsSchema = z.object({ surprise_me: z.boolean() });
export const MoonlightSettingsPatchSchema = MoonlightConfigSchema.unwrap().partial();

export const MOONLIGHT_ROUTES = {
  status: '/v1/moonlight',
  wishes: '/v1/moonlight/wishes',
  wish: '/v1/moonlight/wishes/:id',
  estimate: '/v1/moonlight/estimate',
  tray: '/v1/moonlight/tray',
  trayVerdict: '/v1/moonlight/tray/verdict',
  trayFinish: '/v1/moonlight/tray/finish',
  prefs: '/v1/moonlight/prefs',
  /** Owner only: the `moonlight` config section. */
  settings: '/v1/moonlight/settings',
  /** Owner only: start a shift now, whatever the clock says (it still yields to people and keeps its budget). */
  runNow: '/v1/moonlight/run-now',
  stop: '/v1/moonlight/stop',
} as const;

// ---- the window (pure) ----------------------------------------------------------------------------------------

type WindowConfig = Pick<MoonlightConfig, 'start' | 'end' | 'timezone' | 'days'>;

/** Whether `nowMs` is inside the night window, and the date (`YYYY-MM-DD`) of the night it belongs to. */
export function moonlightNight(cfg: WindowConfig, nowMs: number, defaultZone: string = systemTimeZone()): { open: boolean; night: string } {
  const zone = cfg.timezone ?? defaultZone;
  const start = parseHhmm(cfg.start) ?? 60;
  const end = parseHhmm(cfg.end) ?? 360;
  const p = zonedParts(nowMs, zone);
  const minute = p.hour * 60 + p.minute;
  const today = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  const days = new Set(cfg.days);
  if (start === end) return { open: false, night: today };
  if (start < end) return { open: days.has(p.weekday) && minute >= start && minute < end, night: today };
  if (minute >= start) return { open: days.has(p.weekday), night: today };
  // The morning part of a window that crossed midnight belongs to yesterday's night.
  const y = zonedParts(nowMs - 86_400_000, zone);
  const yesterday = `${y.year}-${String(y.month).padStart(2, '0')}-${String(y.day).padStart(2, '0')}`;
  if (minute < end) return { open: days.has((p.weekday + 6) % 7), night: yesterday };
  return { open: false, night: today };
}

/** The next instant (epoch ms, to the minute) the window opens, within 8 days; null if it never does. */
export function nextMoonlightStart(cfg: WindowConfig, nowMs: number, defaultZone: string = systemTimeZone()): number | null {
  let t = Math.floor(nowMs / 60_000) * 60_000;
  let was = moonlightNight(cfg, t, defaultZone).open;
  for (let i = 0; i < 8 * 24 * 60; i += 1) {
    t += 60_000;
    const open = moonlightNight(cfg, t, defaultZone).open;
    if (open && !was) return t;
    was = open;
  }
  return null;
}

// ---- estimates and plans (pure) -------------------------------------------------------------------------------

/** Rules of thumb per job when this server has made nothing of the kind yet: GPU seconds and megabytes on disk. */
export const MOONLIGHT_DEFAULT_COST: Record<string, { gpu_s: number; disk_mb: number }> = {
  image: { gpu_s: 12, disk_mb: 2 },
  cutout: { gpu_s: 4, disk_mb: 2 },
  '3d': { gpu_s: 300, disk_mb: 60 },
  sound: { gpu_s: 25, disk_mb: 2 },
  music: { gpu_s: 240, disk_mb: 30 },
  video: { gpu_s: 420, disk_mb: 12 },
  speech: { gpu_s: 10, disk_mb: 1 },
  llm: { gpu_s: 15, disk_mb: 0 },
  assemble: { gpu_s: 0, disk_mb: 0 },
};

const NUMBER_WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, dozen: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50 };

export interface WishPlanGuess {
  kind: MoonlightJobKind;
  count: number;
  /** The wish without its count ("logo ideas for the bakery"). */
  subject: string;
  /** 3D "versions of my starred ...": made from the person's starred pictures instead of a prompt. */
  from_starred: boolean;
}

/** What a wish in words most likely asks for, without a language model: the kind, how many, and about what. */
export function guessWish(text: string): WishPlanGuess {
  const clean = text.replace(/\s+/g, ' ').trim();
  const lower = clean.toLowerCase();
  let count = 0;
  let subject = clean;
  const digits = /^(\d{1,4})\s+(.*)$/.exec(clean);
  if (digits) {
    count = Number(digits[1]);
    subject = digits[2] as string;
  } else {
    const word = /^([a-z]+)\s+(.*)$/i.exec(clean);
    const n = word ? NUMBER_WORDS[(word[1] as string).toLowerCase()] : undefined;
    if (word && n !== undefined) {
      count = n;
      subject = word[2] as string;
    }
  }
  const has = (re: RegExp): boolean => re.test(lower);
  let kind: MoonlightJobKind = 'image';
  if (has(/\b(3d|3-d|glb|stl|mesh(es)?|models? of)\b/)) kind = '3d';
  else if (has(/\b(songs?|music|tracks?|tunes?|jingles?|lo-?fi|beats?|instrumentals?)\b/)) kind = 'music';
  else if (has(/\b(videos?|clips?|films?|animations?|footage)\b/)) kind = 'video';
  else if (has(/\b(sounds?|sfx|sound effects?|foley|ambien(ce|t)|noises?)\b/)) kind = 'sound';
  const fromStarred = kind === '3d' && has(/\b(starred|favou?rites?|favou?rited)\b/);
  const fallback = kind === 'image' ? 4 : kind === 'sound' ? 3 : 1;
  return { kind, count: Math.max(1, count || fallback), subject: subject.replace(/^of\s+/i, '').trim() || clean, from_starred: fromStarred };
}

/** "2 h 35 min", "12 min", "under a minute". */
export function formatGpuTime(seconds: number): string {
  if (seconds < 50) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

/** The same with "about" where it reads right: "about 12 min", "under a minute". */
export function aboutGpuTime(seconds: number): string {
  const text = formatGpuTime(seconds);
  return text.startsWith('under') ? text : `about ${text}`;
}
