/**
 * LRC ("timed lyrics") parsing for the synced lyrics view. A line is `[mm:ss.xx]text`; one line may carry several
 * time tags (a repeated chorus), `[offset:+250]` shifts every time (milliseconds, positive = earlier), and other
 * `[tag:value]` lines (`ar`, `ti`, `length`, ...) are metadata. Lines without a time tag are dropped. Words in angle
 * brackets (`<00:01.20>`, the "enhanced LRC" word timing) are removed from the text.
 */

export interface LrcLine {
  /** Seconds from the start of the song. */
  time: number;
  text: string;
  /** A section heading such as `[Verse]` or `[Chorus]`, which the view shows as a small label. */
  section: boolean;
}

export interface Lrc {
  lines: LrcLine[];
  meta: Record<string, string>;
}

const TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META = /^\[([a-z#]+):([^\]]*)\]\s*$/i;
const WORD_TIME = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;
const SECTION = /^[[(]\s*(intro|verse|pre-?chorus|chorus|post-?chorus|bridge|hook|outro|interlude|instrumental|refrain|break|drop|solo|inst)\b[^\])]*[\])]\s*$/i;

function seconds(min: string, sec: string, frac: string | undefined): number {
  const f = frac ? Number(frac) / 10 ** frac.length : 0;
  return Number(min) * 60 + Number(sec) + f;
}

export function parseLrc(text: string): Lrc {
  const lines: LrcLine[] = [];
  const meta: Record<string, string> = {};
  let offset = 0;
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    TIME.lastIndex = 0;
    const times: number[] = [];
    let rest = line;
    // The time tags lead the line; collect them all.
    for (;;) {
      const m = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/.exec(rest);
      if (!m) break;
      times.push(seconds(m[1]!, m[2]!, m[3]));
      rest = rest.slice(m[0].length);
    }
    if (times.length === 0) {
      const m = META.exec(line);
      if (m) {
        const key = m[1]!.toLowerCase();
        meta[key] = m[2]!.trim();
        if (key === 'offset' && Number.isFinite(Number(m[2]))) offset = Number(m[2]) / 1000;
      }
      continue;
    }
    const words = rest.replace(WORD_TIME, '').replace(TIME, '').replace(/\s+/g, ' ').trim();
    const section = SECTION.test(words);
    for (const t of times) lines.push({ time: t, text: section ? words.replace(/^[[(]\s*|\s*[\])]$/g, '') : words, section });
  }
  for (const l of lines) l.time = Math.max(0, l.time - offset);
  lines.sort((a, b) => a.time - b.time);
  return { lines, meta };
}

/** Index of the line being sung at `t` seconds: the last line that has started, or -1 before the first. */
export function activeLine(lines: readonly LrcLine[], t: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((lines[mid]?.time ?? Infinity) <= t + 1e-6) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/**
 * How far through line `i` the song is at `t`, 0..1, for the karaoke sweep. A line ends where the next one starts;
 * the last line (and any line with a long gap after it) is given at most `maxLine` seconds.
 */
export function lineProgress(lines: readonly LrcLine[], i: number, t: number, duration?: number, maxLine = 8): number {
  const line = lines[i];
  if (!line) return 0;
  const next = lines[i + 1]?.time ?? (duration && duration > line.time ? duration : line.time + maxLine);
  const span = Math.min(maxLine, Math.max(0.25, next - line.time));
  return Math.min(1, Math.max(0, (t - line.time) / span));
}

/** True when the parsed file has at least one sung (non-section, non-empty) line with a time. */
export function hasSyncedWords(lrc: Lrc): boolean {
  return lrc.lines.some((l) => !l.section && l.text.length > 0);
}
