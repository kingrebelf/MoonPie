/**
 * Daily Slice (docs/DAILY-SLICE.md): a short briefing at a set time about what happened on the server while its
 * owner was away (agent runs, finished jobs, new results, server health, today's schedules), spoken by a host voice
 * and sent to the owner's linked chats; every edition also stays on its page. Pure data and logic here; the server
 * module is `apps/server/src/slice/`.
 */
import { z } from 'zod';
import { WEEKDAY_NAMES, addDays, isValidTimeZone, localToMs, parseHhmm, weekdayOf, zonedParts } from './schedules-time.js';

export const SLICE_ROUTES = {
  info: '/api/daily-slice/info',
  settings: '/api/daily-slice/settings',
  preview: '/api/daily-slice/preview',
  run: '/api/daily-slice/run',
  editions: '/api/daily-slice/editions',
  edition: '/api/daily-slice/editions/:id',
  editionAudio: '/api/daily-slice/editions/:id/audio',
  editionVideo: '/api/daily-slice/editions/:id/video',
} as const;

export const SliceConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Daily Slice as a whole. Off: its routes answer 404 and no briefing is made or sent.'),
    use_llm: z.boolean().default(true).describe('Let the language model word the spoken briefing from the gathered facts. Off: built-in sentences.'),
    max_words: z.number().int().min(60).max(600).default(250).describe('Longest spoken briefing, in words (about 150 words per minute).'),
    allow_video: z.boolean().default(true).describe('Let users choose the video format (an Avatar studio talking video at `batch` class; tens of minutes of GPU time per briefing).'),
    video_lead_min: z.number().int().min(10).max(360).default(60).describe('Minutes before the delivery time that a video briefing starts rendering.'),
    keep_editions: z.number().int().min(1).max(1000).default(30).describe('Briefings kept per user; older ones are deleted with their audio and video.'),
    missed_grace_min: z.number().int().min(0).max(1440).default(180).describe('A briefing missed while the server was off is still made when the server is back within this many minutes; later it is skipped.'),
  })
  .prefault({});
export type SliceConfig = z.infer<typeof SliceConfigSchema>;

export const SLICE_SECTIONS = ['agents', 'jobs', 'results', 'health', 'schedules'] as const;
export type SliceSection = (typeof SLICE_SECTIONS)[number];
export const SLICE_SECTION_LABELS: Record<SliceSection, { title: string; about: string; scope: string | null }> = {
  agents: { title: 'Agents', about: 'Scheduled runs and agent sessions that finished or failed', scope: 'agents' },
  jobs: { title: 'Jobs', about: 'Generation jobs that finished, failed or are still running', scope: null },
  results: { title: 'New results', about: 'The newest pictures, songs, videos and models, with links', scope: null },
  health: { title: 'Server health', about: 'Incidents, restarts and disk space', scope: 'monitor:read' },
  schedules: { title: 'Today', about: 'Schedules that will run in the next 24 hours', scope: 'agents' },
};
export const SLICE_FORMATS = ['voice', 'video', 'text'] as const;
export type SliceFormat = (typeof SLICE_FORMATS)[number];

const sectionFlags = z.object({ agents: z.boolean().default(true), jobs: z.boolean().default(true), results: z.boolean().default(true), health: z.boolean().default(true), schedules: z.boolean().default(true) }).prefault({});

export const SliceSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  /** Local time of day, `HH:MM`. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time must be HH:MM').default('07:30'),
  /** Days of the week it arrives on: 0 = Sunday ... 6 = Saturday. */
  days: z.array(z.number().int().min(0).max(6)).max(7).default([1, 2, 3, 4, 5]),
  timezone: z.string().max(64).refine((zone) => zone === '' || isValidTimeZone(zone), 'unknown time zone').default(''),
  sections: sectionFlags,
  format: z.enum(SLICE_FORMATS).default('voice'),
  host_name: z.string().trim().max(40).default('Captain Biscuit'),
  voice: z.string().trim().max(80).default('af_heart'),
  /** The Avatar studio profile that presents the video format. */
  avatar_profile: z.string().max(80).nullable().default(null),
  /** Send it to the owner's linked chats (Telegram, Discord, Slack, Matrix). */
  deliver_chat: z.boolean().default(true),
  /** Send the text by email too (needs outgoing mail and a verified address). */
  deliver_email: z.boolean().default(false),
});
export type SliceSettings = z.infer<typeof SliceSettingsSchema>;

export interface SliceLine {
  section: SliceSection;
  /** One sentence. */
  text: string;
  /** A page of the web UI with the details. */
  link: string | null;
  level: 'info' | 'good' | 'warn';
}

export interface SliceEdition {
  id: string;
  created_at: number;
  /** When it is (or was) due to be sent. */
  deliver_at: number;
  /** The period it covers, epoch seconds. */
  window_from: number;
  window_to: number;
  reason: 'scheduled' | 'manual';
  /** `preparing`: being written or spoken; `ready`: playable; `failed`: see `error`. */
  status: 'preparing' | 'ready' | 'failed';
  format: SliceFormat;
  host_name: string;
  headline: string;
  lines: SliceLine[];
  /** What the host says. */
  script: string;
  audio_url: string | null;
  video_url: string | null;
  /** `rendering` while the Avatar studio works on the video. */
  video_state: 'none' | 'rendering' | 'ready' | 'failed';
  /** Per channel: `sent`, `skipped: <why>`, `failed: <why>`. Empty until it is sent. */
  delivery: Record<string, string>;
  delivered_at: number | null;
  error: string | null;
}

export interface SliceInfo {
  enabled: boolean;
  settings: SliceSettings;
  /** Epoch seconds of the next briefing; null while it is off. */
  next_at: number | null;
  /** Sections this account may use (the others need a scope it does not have). */
  sections: Record<SliceSection, boolean>;
  can_speak: boolean;
  can_video: boolean;
  video_why_not: string | null;
  /** Linked chats with notifications on. */
  linked_chats: number;
  email_ready: boolean;
  voices: { id: string; name: string }[];
  avatar_profiles: { id: string; name: string }[];
  server_timezone: string;
}

// ---- facts ---------------------------------------------------------------------------------------------------------

export interface SliceFacts {
  agents?: { runs_ok: number; runs_failed: number; failures: { name: string; error: string; link: string }[]; sessions_finished: number; sessions_failed: number };
  jobs?: { done: Record<string, number>; failed: number; active: number; failures: { name: string; kind: string }[] };
  results?: { total: number; items: { id: string; kind: string; name: string; link: string }[] };
  health?: { incidents_opened: number; open: { title: string; severity: string }[]; disk_percent: number | null; restarted_at: number | null };
  schedules?: { total: number; upcoming: { name: string; at: number }[] };
}

const KIND_WORD: Record<string, [string, string]> = {
  image: ['picture', 'pictures'], cutout: ['cutout', 'cutouts'], '3d': ['3D model', '3D models'], sound: ['sound', 'sounds'], music: ['song', 'songs'],
  video: ['video', 'videos'], avatar: ['avatar video', 'avatar videos'], voice: ['voice clip', 'voice clips'], train: ['training run', 'training runs'],
};
const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
const list = (parts: string[]): string => (parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1] as string}`);
const quote = (name: string): string => `"${name.replace(/\s+/g, ' ').trim().slice(0, 60)}"`;

/** `HH:MM` in `timeZone` for an epoch-seconds time. */
export function clockText(atS: number, timeZone: string): string {
  const parts = zonedParts(atS * 1000, timeZone);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

/** The rundown: at most one line per section, in section order. A section with nothing to report says so briefly. */
export function sliceLines(facts: SliceFacts, timeZone: string): SliceLine[] {
  const lines: SliceLine[] = [];
  const a = facts.agents;
  if (a) {
    const runs = a.runs_ok + a.runs_failed;
    const bits: string[] = [];
    if (runs > 0) bits.push(`${count(runs, 'scheduled run', 'scheduled runs')} finished${a.runs_failed ? `, ${a.runs_failed} failed` : ', all fine'}`);
    const sessions = a.sessions_finished + a.sessions_failed;
    if (sessions > 0) bits.push(`${count(sessions, 'agent session', 'agent sessions')} ended${a.sessions_failed ? `, ${a.sessions_failed} with an error` : ''}`);
    const first = a.failures[0];
    const why = first ? ` ${quote(first.name)} failed${first.error ? `: ${first.error.replace(/\s+/g, ' ').slice(0, 90)}` : ''}.` : '';
    lines.push({ section: 'agents', text: bits.length ? `${bits.join('; ')}.${why}` : 'No agent runs while you were away.', link: first?.link ?? '/agents', level: a.runs_failed + a.sessions_failed > 0 ? 'warn' : bits.length ? 'good' : 'info' });
  }
  const j = facts.jobs;
  if (j) {
    const made = Object.entries(j.done).filter(([, n]) => n > 0).sort((x, y) => y[1] - x[1]).map(([kind, n]) => count(n, (KIND_WORD[kind] ?? [kind, kind])[0], (KIND_WORD[kind] ?? [kind, kind])[1]));
    const bits: string[] = [];
    if (made.length) bits.push(`${list(made)} finished`);
    if (j.failed) bits.push(`${count(j.failed, 'job', 'jobs')} failed${j.failures[0] ? ` (${quote(j.failures[0].name)})` : ''}`);
    if (j.active) bits.push(`${count(j.active, 'job is', 'jobs are')} still in the queue`);
    lines.push({ section: 'jobs', text: bits.length ? `${bits.join('; ')}.` : 'No generation jobs ran.', link: '/library', level: j.failed ? 'warn' : made.length ? 'good' : 'info' });
  }
  const r = facts.results;
  if (r && r.total > 0) {
    const names = r.items.slice(0, 3).map((item) => `${(KIND_WORD[item.kind] ?? [item.kind])[0]} ${quote(item.name)}`);
    lines.push({ section: 'results', text: `New in your Library: ${list(names)}${r.total > names.length ? `, and ${r.total - names.length} more` : ''}.`, link: r.items[0]?.link ?? '/library', level: 'good' });
  }
  const h = facts.health;
  if (h) {
    const bits: string[] = [];
    if (h.open.length) bits.push(`${count(h.open.length, 'incident is', 'incidents are')} open: ${h.open.slice(0, 2).map((i) => i.title).join('; ')}`);
    else if (h.incidents_opened) bits.push(`${count(h.incidents_opened, 'incident', 'incidents')} opened and closed again`);
    if (h.restarted_at !== null) bits.push(`the server restarted at ${clockText(h.restarted_at, timeZone)}`);
    if (h.disk_percent !== null && h.disk_percent >= 85) bits.push(`the data disk is ${Math.round(h.disk_percent)}% full`);
    const calm = bits.length === 0;
    const text = calm ? `Server healthy, no incidents${h.disk_percent !== null ? `, disk at ${Math.round(h.disk_percent)}%` : ''}.` : `${bits.join('; ')}.`;
    lines.push({ section: 'health', text: text.charAt(0).toUpperCase() + text.slice(1), link: '/incidents', level: h.open.length || (h.disk_percent ?? 0) >= 85 ? 'warn' : calm ? 'good' : 'info' });
  }
  const s = facts.schedules;
  if (s) {
    const next = s.upcoming.slice(0, 3).map((u) => `${quote(u.name)} at ${clockText(u.at, timeZone)}`);
    lines.push({ section: 'schedules', text: s.total ? `Today: ${list(next)}${s.total > next.length ? `, and ${s.total - next.length} more` : ''}.` : 'Nothing is scheduled for the next 24 hours.', link: '/agents/schedules', level: 'info' });
  }
  return lines;
}

/** The one-line summary shown as the message title: the first warning, else the first good news. */
export function sliceHeadline(lines: readonly SliceLine[]): string {
  const pick = lines.find((line) => line.level === 'warn') ?? lines.find((line) => line.level === 'good') ?? lines[0];
  return pick ? pick.text.replace(/\s+/g, ' ').slice(0, 140) : 'A quiet night: nothing to report.';
}

const ORDINALS = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth', 'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth', 'twenty-first', 'twenty-second', 'twenty-third', 'twenty-fourth', 'twenty-fifth', 'twenty-sixth', 'twenty-seventh', 'twenty-eighth', 'twenty-ninth', 'thirtieth', 'thirty-first'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "Good morning" / "Good afternoon" / "Good evening" and the spoken date, for `atMs` in `timeZone`. */
export function greeting(atMs: number, timeZone: string): { hello: string; date: string } {
  const parts = zonedParts(atMs, timeZone);
  const hello = parts.hour < 12 ? 'Good morning' : parts.hour < 18 ? 'Good afternoon' : 'Good evening';
  return { hello, date: `${WEEKDAY_NAMES[weekdayOf(parts)] as string} the ${ORDINALS[parts.day] as string} of ${MONTHS[parts.month - 1] as string}` };
}

/** Text as a voice reads it well: no quotes, links or symbols a speech engine stumbles over. */
export function speakable(text: string): string {
  return text.replace(/["“”]/g, '').replace(/(\d+)%/g, '$1 percent').replace(/\b3D\b/g, 'three D').replace(/\s+/g, ' ').trim();
}

/** Cut a script at a sentence end so it has at most `maxWords` words. */
export function capWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text.trim();
  const cut = words.slice(0, maxWords).join(' ');
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > cut.length / 2 ? cut.slice(0, end + 1) : `${cut}.`;
}

/** The spoken briefing without a language model: greeting, date, the lines, sign-off. */
export function sliceScript(lines: readonly SliceLine[], hostName: string, atMs: number, timeZone: string, maxWords = 250): string {
  const { hello, date } = greeting(atMs, timeZone);
  const body = lines.length ? lines.map((line) => speakable(line.text)) : ['It was a quiet night: nothing to report.'];
  return capWords([`${hello}. This is ${hostName} with your Daily Slice for ${date}.`, ...body, 'That is your slice. Have a good one.'].join(' '), maxWords);
}

/** The messages that ask a language model to word the briefing. The lines are the only facts it may use. */
export function sliceMessages(lines: readonly SliceLine[], hostName: string, atMs: number, timeZone: string, maxWords: number): { role: 'system' | 'user'; content: string }[] {
  const { hello, date } = greeting(atMs, timeZone);
  const system = [
    `You are ${hostName}, the friendly host of "Daily Slice", a short spoken briefing about one person's own AI server.`,
    `Write the script you read aloud: natural spoken English, at most ${maxWords} words, plain text only (no lists, headings, emoji or stage directions).`,
    `Start with "${hello}" and the date, cover every fact below in the given order, lead with anything that failed or needs attention, and end with one short sign-off.`,
    'Use only the facts given: never invent numbers, names, causes, weather or news. Write numbers so they read well aloud.',
  ].join(' ');
  const user = [`Date: ${date}`, 'Facts:', ...(lines.length ? lines.map((line) => `- [${line.section}] ${line.text}`) : ['- Nothing happened: it was a quiet night.'])].join('\n');
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

/** The text of the chat message: headline, the lines as bullets, the link to the page. */
export function sliceMessageText(lines: readonly SliceLine[], link: string): string {
  const body = lines.length ? lines.map((line) => `· ${line.text}`) : ['· A quiet night: nothing to report.'];
  return [...body, '', `Play it and see the details: ${link}`].join('\n');
}

// ---- timing --------------------------------------------------------------------------------------------------------

/**
 * The next delivery time (epoch ms) strictly after `afterMs` for a time of day and a set of weekdays in `timeZone`;
 * null when no day is chosen or the time is not valid. A local time that does not exist on a day (clocks go forward)
 * moves to the next valid minute, as `localToMs` does.
 */
export function nextSliceTime(settings: Pick<SliceSettings, 'time' | 'days'>, timeZone: string, afterMs: number): number | null {
  const minute = parseHhmm(settings.time);
  if (minute === null || settings.days.length === 0) return null;
  const today = zonedParts(afterMs, timeZone);
  for (let offset = 0; offset <= 8; offset += 1) {
    const date = addDays({ year: today.year, month: today.month, day: today.day }, offset);
    if (!settings.days.includes(weekdayOf(date))) continue;
    const at = localToMs({ ...date, hour: Math.floor(minute / 60), minute: minute % 60, second: 0 }, timeZone);
    if (at > afterMs) return at;
  }
  return null;
}
