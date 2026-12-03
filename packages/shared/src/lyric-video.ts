/**
 * Lyric Video: "Make video" on a song (docs/LYRIC-VIDEO.md). Karaoke (lines light up over the cover), Visualiser
 * (cover, title and a moving waveform) or Music video (one looping scene per section under the lyrics). The browser
 * previews it at once from the same timed lines the server renders with ffmpeg; the MP4 is a NEW video next to the
 * song (`parent_id`).
 *
 * Timed lines come from what the server already has: ACE-Step's `lyrics.lrc`, or a faster-whisper transcription of
 * the vocals lined up with the written lyrics. Timings are per line; inside a line the words are spread by their
 * syllables, which is what the karaoke sweep follows.
 */
import type { JobView } from './generators.js';
import type { Lrc } from './lrc.js';
import { countSyllables, type TimedSegment } from './translate.js';

export const LYRIC_VIDEO_STYLES = ['karaoke', 'visualiser', 'music_video'] as const;
export type LyricVideoStyle = (typeof LYRIC_VIDEO_STYLES)[number];

export const LYRIC_VIDEO_STYLE_INFO: Record<LyricVideoStyle, { label: string; hint: string; gpu: boolean; suffix: string }> = {
  karaoke: { label: 'Karaoke', hint: 'Lines light up over the cover. CPU only, about a minute.', gpu: false, suffix: 'karaoke video' },
  visualiser: { label: 'Visualiser', hint: 'Cover, title and a moving waveform. CPU only.', gpu: false, suffix: 'visualiser' },
  music_video: { label: 'Music video', hint: 'One looping scene per section, painted then animated. Uses the image and video models: a night job.', gpu: true, suffix: 'music video' },
};

export const LYRIC_VIDEO_SHAPE_IDS = ['tall', 'square', 'wide'] as const;
export type LyricVideoShape = (typeof LYRIC_VIDEO_SHAPE_IDS)[number];

/** Frame sizes of the export (H.264, 30 frames a second). `aspect` is what the video model is asked for (music video). */
export const LYRIC_VIDEO_SHAPES: Record<LyricVideoShape, { label: string; width: number; height: number; aspect: '9:16' | '1:1' | '16:9' }> = {
  tall: { label: '9:16 tall', width: 1080, height: 1920, aspect: '9:16' },
  square: { label: '1:1', width: 1080, height: 1080, aspect: '1:1' },
  wide: { label: '16:9', width: 1920, height: 1080, aspect: '16:9' },
};
export const LYRIC_VIDEO_FPS = 30;

export const LYRIC_VIDEO_FONT_IDS = ['fraunces', 'figtree', 'mono'] as const;
export type LyricVideoFont = (typeof LYRIC_VIDEO_FONT_IDS)[number];
/** The app's own typefaces. `family` is the name inside the font file (what the renderer asks for); `css` is the browser's. */
export const LYRIC_VIDEO_FONTS: Record<LyricVideoFont, { label: string; family: string; css: string }> = {
  fraunces: { label: 'Fraunces', family: 'Fraunces', css: "'Fraunces Variable', 'Fraunces', Georgia, serif" },
  figtree: { label: 'Figtree', family: 'Figtree Light', css: "'Figtree Variable', 'Figtree', system-ui, sans-serif" },
  mono: { label: 'JetBrains Mono', family: 'JetBrains Mono', css: "'JetBrains Mono Variable', 'JetBrains Mono', ui-monospace, monospace" },
};

/** Highlight colours of the sung words (the app's accents). */
export const LYRIC_VIDEO_ACCENTS = { gold: '#FFCB58', violet: '#B79CFF', mint: '#7FE7C4', rose: '#FF8FB3', ice: '#8FD3FF' } as const;
export type LyricVideoAccent = keyof typeof LYRIC_VIDEO_ACCENTS;

export const LYRIC_VIDEO_LIMITS = {
  /** Longest song that can be rendered, seconds. */
  max_seconds: 600,
  /** Lines of one request (edited lines included). */
  lines: 400,
  line_chars: 200,
  title: 80,
  /** Scenes of a music video (the server setting `generators.lyric_video.max_scenes` may lower it). */
  scenes: 12,
  scene_prompt: 600,
} as const;

export interface LyricWord {
  start: number;
  end: number;
  text: string;
}

export interface LyricLine {
  /** Seconds from the start of the song. */
  start: number;
  end: number;
  text: string;
  /** The section the line is in (`Verse`, `Chorus`, ...), when the lyrics name sections. */
  section?: string | null;
}

/** Where the line times came from. */
export type LyricTiming = 'lrc' | 'aligned' | 'heard' | 'edited' | 'none';
export const LYRIC_TIMING_WORDS: Record<LyricTiming, string> = {
  lrc: 'Timed by the song engine (ACE-Step).',
  aligned: 'Timed by listening to the vocals and lining them up with the written lyrics.',
  heard: 'Written down by listening to the vocals: check the words.',
  edited: 'Your own lines and times.',
  none: 'No timed lyrics yet.',
};

export interface LyricSection {
  label: string;
  start: number;
  end: number;
  /** The words sung in it, for the scene prompt. */
  text: string;
  /** Sections with the same key show the same scene (a chorus that comes back). */
  key: string;
}

export interface LyricVideoScene {
  key: string;
  label: string;
  prompt: string;
}

/** `GET /v1/music/{id}/lyric-video`: what this song can become, and the lines to preview. */
export interface LyricVideoOptions {
  job_id: string;
  title: string;
  duration: number;
  available: boolean;
  reason: string | null;
  styles: { id: LyricVideoStyle; label: string; hint: string; available: boolean; reason: string | null }[];
  shapes: { id: LyricVideoShape; label: string; width: number; height: number }[];
  fonts: { id: LyricVideoFont; label: string }[];
  accents: Record<string, string>;
  lines: LyricLine[];
  timing: LyricTiming;
  /** True when the lines can be had by listening to the song first (`POST .../lyric-video/lines`). */
  can_transcribe: boolean;
  instrumental: boolean;
  cover_url: string | null;
  audio_url: string;
  /** Shown before rendering when the song may not be used commercially (LeVo). */
  license_note: string | null;
  /** Music video: the sections that would each get a scene. */
  sections: LyricSection[];
  max_scenes: number;
  /** Videos already made from this song, newest first. */
  videos: { job_id: string; name: string | null; state: string; style: LyricVideoStyle; shape: LyricVideoShape; created_at: number }[];
}

export interface LyricVideoRequest {
  style?: LyricVideoStyle;
  shape?: LyricVideoShape;
  font?: LyricVideoFont;
  accent?: LyricVideoAccent;
  /** Shown on the video. Default: the song's name. */
  title?: string | null;
  /** Show the title (karaoke: in the intro and small above the lines; visualiser: under the cover). Default true. */
  show_title?: boolean;
  /** Visualiser: also show the line being sung. Default true when the song has timed lines. */
  show_lyrics?: boolean;
  /** Your own lines and times instead of the server's (after editing in the dialog). */
  lines?: LyricLine[];
  /** Music video: your own scene prompts, by section key. */
  scenes?: LyricVideoScene[];
  name?: string | null;
}

/** `params.lyric_video` of the rendered video. */
export interface LyricVideoInfo {
  source_job_id: string;
  style: LyricVideoStyle;
  shape: LyricVideoShape;
  font: LyricVideoFont;
  accent: LyricVideoAccent;
  title: string;
  timing: LyricTiming;
  lines: number;
  scenes?: (LyricVideoScene & { image_job?: string | null; video_job?: string | null })[];
}

export type LyricVideoJob = JobView;

export class LyricVideoError extends Error {
  constructor(message: string, readonly param?: string) {
    super(message);
    this.name = 'LyricVideoError';
  }
}

const round = (value: number): number => Math.round(value * 1000) / 1000;
const SECTION_TAG = /^[[(]\s*((?:intro|verse|pre-?chorus|chorus|post-?chorus|bridge|hook|outro|interlude|instrumental|refrain|break|drop|solo|inst)\b[^\])]*)[\])]\s*$/i;

/** Longest a line stays lit when nothing follows it soon. */
const MAX_LINE_S = 8;

function closeLines(lines: { start: number; text: string; section: string | null }[], duration: number): LyricLine[] {
  const out: LyricLine[] = [];
  lines.forEach((line, index) => {
    const next = lines[index + 1]?.start ?? (duration > line.start ? duration : line.start + MAX_LINE_S);
    const end = Math.min(next, line.start + MAX_LINE_S);
    if (end - line.start < 0.05) return;
    out.push({ start: round(line.start), end: round(Math.max(end, line.start + 0.3)), text: line.text, section: line.section });
  });
  return out;
}

/** The sung lines of an LRC file with their ends (a line ends where the next begins, at most 8 s later). */
export function linesFromLrc(lrc: Lrc, duration: number): LyricLine[] {
  let section: string | null = null;
  const sung: { start: number; text: string; section: string | null }[] = [];
  const all = lrc.lines.filter((line) => line.section || line.text.length > 0);
  // A section heading ends the line before it too, so the last line of a verse does not hang through the break.
  const stops: number[] = [];
  for (const line of all) {
    if (line.section) {
      section = line.text.replace(/\s+/g, ' ').trim() || null;
      stops.push(line.time);
      continue;
    }
    sung.push({ start: line.time, text: line.text, section });
  }
  const closed = closeLines(sung, duration);
  return closed.map((line) => {
    const stop = stops.find((time) => time > line.start + 0.3 && time < line.end);
    return stop === undefined ? line : { ...line, end: round(stop) };
  });
}

/** Transcribed segments as lines (long ones are kept whole: the words are what was heard). */
export function linesFromSegments(segments: readonly TimedSegment[], duration: number): LyricLine[] {
  const out: LyricLine[] = [];
  for (const segment of segments) {
    const text = segment.text.replace(/\s+/g, ' ').trim();
    if (!text || !(segment.end > segment.start)) continue;
    const start = Math.max(0, segment.start);
    const end = duration > 0 ? Math.min(duration, segment.end) : segment.end;
    if (end - start < 0.05) continue;
    out.push({ start: round(start), end: round(end), text, section: null });
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Written lyrics as `{ text, section }` lines: blank lines dropped, `[Verse]` headings turned into the section. */
export function writtenLines(lyrics: string): { text: string; section: string | null }[] {
  const out: { text: string; section: string | null }[] = [];
  let section: string | null = null;
  for (const raw of lyrics.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const tag = SECTION_TAG.exec(line);
    if (tag) {
      section = (tag[1] as string).trim();
      continue;
    }
    // Other bracketed directions ("[guitar solo]", "(spoken)") are not sung.
    if (/^\[[^\]]*\]$/.test(line)) continue;
    out.push({ text: line, section });
  }
  return out;
}

const bare = (word: string): string => word.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');

/** The words of a line with times: the line's span shared out by syllables (a long word takes longer to sing). */
export function wordsOf(line: Pick<LyricLine, 'start' | 'end' | 'text'>, language?: string | null): LyricWord[] {
  const words = line.text.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const weights = words.map((word) => Math.max(1, countSyllables(word, language)));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const span = Math.max(0.05, line.end - line.start);
  let at = line.start;
  return words.map((text, index) => {
    const length = (span * (weights[index] as number)) / total;
    const word = { start: round(at), end: round(at + length), text };
    at += length;
    return word;
  });
}

/**
 * Written lyrics timed by what was heard. The heard words (spread inside their segments) and the written words are
 * lined up by their longest common run of words; a written line starts when its first matched word was heard, and
 * lines nothing matched are placed between their neighbours by length. Null when too little matches to trust
 * (under a third of the written words): the caller then shows the lines as heard.
 */
export function alignLyrics(lyrics: string, heard: readonly TimedSegment[], duration: number): LyricLine[] | null {
  const written = writtenLines(lyrics);
  if (!written.length) return null;
  const heardWords: { time: number; end: number; word: string }[] = [];
  for (const segment of heard) {
    // The listener's own word times when it gave them: a segment can start long before its first word (an intro).
    const timed = segment.words?.length ? segment.words : wordsOf({ start: segment.start, end: segment.end, text: segment.text });
    for (const word of timed) {
      const key = bare(word.text);
      if (key) heardWords.push({ time: word.start, end: word.end, word: key });
    }
  }
  const lineWords: { line: number; index: number; word: string }[] = [];
  written.forEach((line, lineIndex) => {
    line.text.split(/\s+/).filter(Boolean).forEach((word, index) => {
      const key = bare(word);
      if (key) lineWords.push({ line: lineIndex, index, word: key });
    });
  });
  const n = lineWords.length;
  const m = heardWords.length;
  if (!n || !m || n * m > 4_000_000) return null;
  // Longest common subsequence, kept as one flat table.
  const table = new Uint16Array((n + 1) * (m + 1));
  const at = (i: number, j: number): number => table[i * (m + 1) + j] as number;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * (m + 1) + j] = (lineWords[i] as { word: string }).word === (heardWords[j] as { word: string }).word ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  if (at(0, 0) < Math.max(2, n / 3)) return null;
  const first = new Map<number, { time: number; index: number }>();
  const last = new Map<number, number>();
  for (let i = 0, j = 0; i < n && j < m;) {
    const a = lineWords[i] as { line: number; index: number; word: string };
    const b = heardWords[j] as { time: number; end: number; word: string };
    if (a.word === b.word) {
      if (!first.has(a.line)) first.set(a.line, { time: b.time, index: a.index });
      last.set(a.line, b.end);
      i += 1;
      j += 1;
    } else if (at(i + 1, j) >= at(i, j + 1)) i += 1;
    else j += 1;
  }
  // A line whose first matched word is not its first word started a little earlier.
  const starts: (number | null)[] = written.map((_line, index) => {
    const hit = first.get(index);
    return hit ? Math.max(0, hit.time - hit.index * 0.28) : null;
  });
  // Lines nothing matched: between the anchored lines around them, by syllables.
  const weights = written.map((line) => Math.max(1, countSyllables(line.text)));
  const songEnd = duration > 0 ? duration : Math.max(...heard.map((segment) => segment.end), 0);
  for (let i = 0; i < starts.length; i += 1) {
    if (starts[i] !== null) continue;
    let before = i - 1;
    while (before >= 0 && starts[before] === null) before -= 1;
    let after = i + 1;
    while (after < starts.length && starts[after] === null) after += 1;
    const from = before >= 0 ? (last.get(before) ?? (starts[before] as number) + 1) : (heard[0]?.start ?? 0);
    const to = after < starts.length ? (starts[after] as number) : Math.max(from, Math.min(songEnd, from + (after - before - 1) * 4));
    let total = 0;
    for (let k = before + 1; k < after; k += 1) total += weights[k] as number;
    let acc = 0;
    for (let k = before + 1; k < after; k += 1) {
      starts[k] = from + ((to - from) * acc) / Math.max(1, total);
      acc += weights[k] as number;
    }
  }
  // Never backwards.
  let floor = 0;
  const timed = written.map((line, index) => {
    const start = Math.max(floor, starts[index] ?? floor);
    floor = start + 0.05;
    return { start, text: line.text, section: line.section };
  });
  const closed = closeLines(timed, songEnd);
  // A line ends soon after its last heard word, not at the next line, so breaks stay empty.
  return closed.map((line) => {
    const index = timed.findIndex((entry) => Math.abs(entry.start - line.start) < 0.0006 && entry.text === line.text);
    const heardEnd = last.get(index);
    return heardEnd !== undefined && heardEnd + 0.6 < line.end && heardEnd > line.start ? { ...line, end: round(heardEnd + 0.6) } : line;
  });
}

/** Index of the line being sung at `t`, or -1 (before the first line, or between lines once one has ended). */
export function lyricLineAt(lines: readonly LyricLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lines[mid] as LyricLine).start <= t + 1e-6) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found >= 0 && t <= (lines[found] as LyricLine).end + 1e-6 ? found : -1;
}

/** Index of the last line that has started at `t` (it may have ended), or -1. */
export function lyricLineBefore(lines: readonly LyricLine[], t: number): number {
  let found = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i] as LyricLine).start <= t + 1e-6) found = i;
    else break;
  }
  return found;
}

/** How far through its words a line is at `t`, 0..1 (the karaoke sweep; the same sum the renderer's word tags make). */
export function lyricSweep(line: LyricLine, t: number): number {
  if (t <= line.start) return 0;
  if (t >= line.end) return 1;
  return (t - line.start) / Math.max(0.05, line.end - line.start);
}

/**
 * The parts of a song that each get a scene in a music video. Named sections are used when the lyrics have them
 * (a chorus that returns keeps its key, so it shows the same scene); otherwise the lines are cut where the singing
 * pauses. Never more than `maxScenes` different keys: the shortest sections are folded into their neighbours' scene.
 * The sections cover the song from 0 to `duration` without gaps.
 */
export function lyricSections(lines: readonly LyricLine[], duration: number, maxScenes: number): LyricSection[] {
  const end = duration > 0 ? duration : (lines[lines.length - 1]?.end ?? 0);
  if (!lines.length || end <= 0) return end > 0 ? [{ label: 'Song', start: 0, end: round(end), text: '', key: 'song' }] : [];
  const named = lines.some((line) => line.section);
  const groups: { label: string; lines: LyricLine[] }[] = [];
  if (named) {
    for (const line of lines) {
      const label = line.section ?? 'Song';
      const current = groups[groups.length - 1];
      // The same heading twice in a row with a long gap is two sections (verse, break, verse).
      if (current && current.label === label && line.start - (current.lines[current.lines.length - 1] as LyricLine).end < 12) current.lines.push(line);
      else groups.push({ label, lines: [line] });
    }
  } else {
    const target = Math.max(12, end / Math.max(1, Math.min(maxScenes, 8)));
    for (const line of lines) {
      const current = groups[groups.length - 1];
      const gap = current ? line.start - (current.lines[current.lines.length - 1] as LyricLine).end : 0;
      const length = current ? (current.lines[current.lines.length - 1] as LyricLine).end - (current.lines[0] as LyricLine).start : 0;
      if (current && !(length >= target || (gap > 3 && length >= target / 2))) current.lines.push(line);
      else groups.push({ label: `Part ${groups.length + 1}`, lines: [line] });
    }
  }
  const keyOf = (label: string): string => label.toLowerCase().replace(/\s*\d+\s*$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'part';
  const sections: LyricSection[] = groups.map((group, index) => {
    const start = index === 0 ? 0 : (group.lines[0] as LyricLine).start;
    const text = group.lines.map((line) => line.text).join('\n');
    // Named sections share a scene only when they are the same kind AND sing the same words (a chorus); verses differ.
    const same = named ? groups.findIndex((other) => other.label.replace(/\s*\d+\s*$/, '').toLowerCase() === group.label.replace(/\s*\d+\s*$/, '').toLowerCase() && other.lines.map((l) => bare(l.text)).join(' ') === group.lines.map((l) => bare(l.text)).join(' ')) : index;
    const key = named ? `${keyOf(group.label)}-${same + 1}` : `part-${index + 1}`;
    return { label: group.label, start: round(start), end: 0, text, key };
  });
  sections.forEach((section, index) => {
    section.end = round(sections[index + 1]?.start ?? end);
  });
  // Too many scenes: the shortest sections borrow the scene of the section before them (or after, for the first).
  const cap = Math.max(1, Math.min(maxScenes, LYRIC_VIDEO_LIMITS.scenes));
  for (;;) {
    const keys = [...new Set(sections.map((section) => section.key))];
    if (keys.length <= cap) break;
    const length = (key: string): number => sections.filter((section) => section.key === key).reduce((sum, section) => sum + section.end - section.start, 0);
    const shortest = keys.reduce((a, b) => (length(b) < length(a) ? b : a));
    const index = sections.findIndex((section) => section.key === shortest);
    const neighbour = sections[index - 1] ?? sections.find((section) => section.key !== shortest);
    if (!neighbour) break;
    for (const section of sections) if (section.key === shortest) section.key = neighbour.key;
  }
  return sections.filter((section) => section.end - section.start > 0.05);
}

// ---- layout: the same numbers for the browser's preview and the server's renderer ---------------------------------

export interface LyricLayout {
  width: number;
  height: number;
  /** Where the cover is shown as a card: centre and side, in pixels. Null: no card (no cover, or a music video). */
  card: { x: number; y: number; size: number } | null;
  /** Centre of the line being sung, and the width lines wrap in. */
  lyrics: { x: number; y: number; width: number; size: number };
  /** Where the title sits when shown small. */
  title: { x: number; y: number; size: number };
  /** Visualiser: the waveform strip. */
  wave: { x: number; y: number; width: number; height: number } | null;
}

/** Where things sit for a style in a shape. `cover` false moves the words to the middle. */
export function lyricLayout(style: LyricVideoStyle, shape: LyricVideoShape, cover: boolean): LyricLayout {
  const { width: w, height: h } = LYRIC_VIDEO_SHAPES[shape];
  const card = cover && style !== 'music_video';
  if (style === 'visualiser') {
    if (shape === 'wide') {
      return {
        width: w, height: h, card: card ? { x: Math.round(w * 0.27), y: Math.round(h * 0.46), size: Math.round(h * 0.6) } : null,
        lyrics: { x: Math.round(w * (card ? 0.7 : 0.5)), y: Math.round(h * 0.3), width: Math.round(w * (card ? 0.5 : 0.8)), size: 54 },
        title: { x: Math.round(w * (card ? 0.27 : 0.5)), y: Math.round(h * 0.88), size: 44 },
        wave: { x: Math.round(w * (card ? 0.46 : 0.1)), y: Math.round(h * 0.52), width: Math.round(w * (card ? 0.48 : 0.8)), height: Math.round(h * 0.3) },
      };
    }
    const tall = shape === 'tall';
    const size = Math.round(w * (tall ? 0.7 : 0.48));
    const cy = Math.round(h * (tall ? 0.33 : 0.3));
    return {
      width: w, height: h, card: card ? { x: w / 2, y: cy, size } : null,
      title: { x: w / 2, y: Math.round(card ? cy + size / 2 + (tall ? 90 : 62) : h * 0.2), size: tall ? 60 : 46 },
      wave: { x: Math.round(w * 0.08), y: Math.round(h * (tall ? 0.63 : 0.66)), width: Math.round(w * 0.84), height: Math.round(h * (tall ? 0.16 : 0.17)) },
      lyrics: { x: w / 2, y: Math.round(h * (tall ? 0.86 : 0.9)), width: Math.round(w * 0.86), size: tall ? 50 : 40 },
    };
  }
  if (shape === 'wide') {
    return {
      width: w, height: h, card: card ? { x: Math.round(w * 0.25), y: h / 2, size: Math.round(h * 0.62) } : null,
      lyrics: { x: Math.round(w * (card ? 0.7 : 0.5)), y: Math.round(h * (card ? 0.5 : style === 'music_video' ? 0.74 : 0.52)), width: Math.round(w * (card ? 0.5 : 0.8)), size: style === 'music_video' ? 64 : 68 },
      title: { x: Math.round(w * (card ? 0.7 : 0.5)), y: Math.round(h * 0.09), size: 34 },
      wave: null,
    };
  }
  const tall = shape === 'tall';
  const size = Math.round(w * (tall ? 0.66 : 0.42));
  const cy = Math.round(h * (tall ? 0.29 : 0.27));
  return {
    width: w, height: h, card: card ? { x: w / 2, y: cy, size } : null,
    lyrics: { x: w / 2, y: Math.round(h * (card ? (tall ? 0.7 : 0.73) : style === 'music_video' ? (tall ? 0.72 : 0.74) : 0.52)), width: Math.round(w * 0.86), size: tall ? 76 : 60 },
    title: { x: w / 2, y: Math.round(h * (tall ? 0.065 : 0.06)), size: tall ? 38 : 32 },
    wave: null,
  };
}

/** The size that lets the longest line sit in two rows of the block (never under 60% of the wanted size). */
export function fitFontSize(lines: readonly Pick<LyricLine, 'text'>[], wanted: number, blockWidth: number, mono = false): number {
  const longest = lines.reduce((max, line) => Math.max(max, line.text.length), 0);
  if (!longest) return wanted;
  // An average glyph is about half the font size wide (a monospaced one 0.6).
  const perChar = mono ? 0.62 : 0.5;
  const fits = (2 * blockWidth) / (perChar * longest * 1.06);
  return Math.round(Math.max(wanted * 0.6, Math.min(wanted, fits)));
}

/** A request's own lines, checked: text, times in order inside the song. Throws a {@link LyricVideoError}. */
export function cleanLyricLines(input: unknown, duration: number): LyricLine[] {
  if (!Array.isArray(input)) throw new LyricVideoError('lines must be a list of {start, end, text}', 'lines');
  if (input.length > LYRIC_VIDEO_LIMITS.lines) throw new LyricVideoError(`At most ${LYRIC_VIDEO_LIMITS.lines} lines`, 'lines');
  const out: LyricLine[] = [];
  input.forEach((raw, index) => {
    const at = `lines[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LyricVideoError('Each line must be an object', at);
    const line = raw as Record<string, unknown>;
    const text = typeof line.text === 'string' ? line.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return;
    if (text.length > LYRIC_VIDEO_LIMITS.line_chars) throw new LyricVideoError(`A line is at most ${LYRIC_VIDEO_LIMITS.line_chars} characters`, `${at}.text`);
    if (typeof line.start !== 'number' || !Number.isFinite(line.start) || line.start < 0) throw new LyricVideoError('start must be a time in seconds, 0 or later', `${at}.start`);
    if (typeof line.end !== 'number' || !Number.isFinite(line.end) || line.end <= line.start) throw new LyricVideoError('end must be later than start', `${at}.end`);
    if (duration > 0 && line.start >= duration) throw new LyricVideoError('start is past the end of the song', `${at}.start`);
    const previous = out[out.length - 1];
    if (previous && line.start < previous.start) throw new LyricVideoError('lines must be in the order they are sung', `${at}.start`);
    // Two lines never show at once: the earlier one ends where the next begins.
    if (previous && previous.end > line.start) previous.end = round(line.start);
    const section = typeof line.section === 'string' && line.section.trim() ? line.section.trim().slice(0, 40) : null;
    out.push({ start: round(line.start), end: round(duration > 0 ? Math.min(line.end, duration) : line.end), text, section });
  });
  return out.filter((line) => line.end - line.start >= 0.05);
}

/** The lyric-video info of a job object, or null. */
export function lyricVideoInfoOf(params: Record<string, unknown> | undefined | null): LyricVideoInfo | null {
  const raw = params?.['lyric_video'];
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<LyricVideoInfo>;
  if (typeof value.source_job_id !== 'string' || typeof value.style !== 'string') return null;
  return value as LyricVideoInfo;
}
