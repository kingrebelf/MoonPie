/**
 * What the Lyric Video dialog shows at a moment of the song (the same lines and layout the server renders), the
 * settings it keeps, and what it sends. Pure, so it is tested without a browser.
 */
import {
  LYRIC_VIDEO_FONTS, LYRIC_VIDEO_SHAPES, fitFontSize, lyricLayout, lyricLineBefore, wordsOf,
  type LyricLine, type LyricSection, type LyricVideoAccent, type LyricVideoFont, type LyricVideoOptions, type LyricVideoRequest, type LyricVideoScene, type LyricVideoShape, type LyricVideoStyle,
} from '@moonpie/shared';

export interface LyricSettings {
  style: LyricVideoStyle;
  shape: LyricVideoShape;
  font: LyricVideoFont;
  accent: LyricVideoAccent;
  title: string;
  showTitle: boolean;
  showLyrics: boolean;
}

export function defaultSettings(options: Pick<LyricVideoOptions, 'title' | 'styles'>): LyricSettings {
  const style = options.styles.find((s) => s.available)?.id ?? 'karaoke';
  return { style, shape: 'tall', font: 'fraunces', accent: 'gold', title: options.title, showTitle: true, showLyrics: true };
}

export interface FrameWord {
  text: string;
  /** 0 not sung yet, 1 sung, between: how far through the word the song is. */
  sung: number;
}

export interface PreviewFrame {
  /** The title large in the words' place (a long intro before the first line). */
  intro: boolean;
  /** The line being sung, word by word. */
  current: FrameWord[] | null;
  /** Dim above: the line just sung, while the next one is. */
  above: string | null;
  /** Dim below: the line that comes next. */
  below: string | null;
  /** The section the song is in, for the music video's scene. */
  section: LyricSection | null;
}

/**
 * What is on screen at `t` seconds: the renderer's rules (generators/lyric-video-ass.ts) for one moment. A line comes
 * in a quarter second early; the next line waits below from when the line before it starts (three seconds ahead after
 * a break); the line before lingers above when the next follows within three seconds.
 */
export function frameAt(lines: readonly LyricLine[], t: number, style: LyricVideoStyle, sections: readonly LyricSection[] = [], language?: string | null): PreviewFrame {
  const section = sections.find((s) => t >= s.start && t < s.end) ?? sections[sections.length - 1] ?? null;
  const first = lines[0];
  const frame: PreviewFrame = { intro: style !== 'visualiser' && (!first ? true : first.start - 1.2 > 1.5 && t < first.start - 1.2), current: null, above: null, below: null, section };
  if (!lines.length) return frame;
  const lead = 0.25;
  const before = lyricLineBefore(lines, t + lead);
  const line = before >= 0 ? (lines[before] as LyricLine) : null;
  const singing = line !== null && t <= line.end;
  if (line && singing) {
    frame.current = wordsOf(line, language).map((word) => ({ text: word.text, sung: t <= word.start ? 0 : t >= word.end ? 1 : (t - word.start) / Math.max(0.01, word.end - word.start) }));
  }
  if (style === 'visualiser') return frame;
  const next = lines[before + 1];
  if (next) {
    const waitFrom = line && next.start - line.end < 3 ? line.start : Math.max(line?.end ?? 0, next.start - 3);
    if (t >= waitFrom) frame.below = next.text;
  }
  const previous = singing ? lines[before - 1] : undefined;
  if (singing && previous && line && line.start - previous.end < 3) frame.above = previous.text;
  return frame;
}

export interface PreviewBox {
  width: number;
  height: number;
  /** The font size the renderer picks so the longest line fits two rows. */
  size: number;
  layout: ReturnType<typeof lyricLayout>;
  fontCss: string;
}

/** The frame's real size and layout for these settings (the preview scales it down with a CSS transform). */
export function previewBox(settings: Pick<LyricSettings, 'style' | 'shape' | 'font' | 'showLyrics'>, lines: readonly LyricLine[], cover: boolean): PreviewBox {
  const layout = lyricLayout(settings.style, settings.shape, cover);
  const shown = settings.style === 'visualiser' && !settings.showLyrics ? [] : lines;
  return { width: LYRIC_VIDEO_SHAPES[settings.shape].width, height: LYRIC_VIDEO_SHAPES[settings.shape].height, size: fitFontSize(shown, layout.lyrics.size, layout.lyrics.width, settings.font === 'mono'), layout, fontCss: LYRIC_VIDEO_FONTS[settings.font].css };
}

/** `count` bar heights (0..1) of the waveform around `t`: the visualiser's strip, from the song's peaks. */
export function waveWindow(peaks: readonly number[], duration: number, t: number, count: number, windowSeconds = 1.2): number[] {
  if (!peaks.length || !(duration > 0)) return Array.from({ length: count }, () => 0);
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const at = t - windowSeconds / 2 + (windowSeconds * i) / Math.max(1, count - 1);
    const index = Math.round((at / duration) * (peaks.length - 1));
    const value = at < 0 || at > duration ? 0 : Math.abs(peaks[Math.min(peaks.length - 1, Math.max(0, index))] ?? 0);
    out.push(Math.min(1, Math.sqrt(value)));
  }
  return out;
}

/** Edited lines: a typed start moves a line (and ends the one before it there); text is trimmed on send. */
export function setLineStart(lines: readonly LyricLine[], index: number, start: number, duration: number): LyricLine[] {
  const line = lines[index];
  if (!line || !Number.isFinite(start)) return [...lines];
  const floor = index > 0 ? (lines[index - 1] as LyricLine).start + 0.1 : 0;
  const ceiling = Math.min(lines[index + 1]?.start ?? duration, duration) - 0.1;
  const at = Math.round(Math.min(Math.max(start, floor), Math.max(floor, ceiling)) * 100) / 100;
  return lines.map((entry, i) => {
    if (i === index) return { ...entry, start: at, end: Math.max(entry.end, at + 0.1) };
    if (i === index - 1 && entry.end > at) return { ...entry, end: at };
    return entry;
  });
}

export function setLineText(lines: readonly LyricLine[], index: number, text: string): LyricLine[] {
  return lines.map((entry, i) => (i === index ? { ...entry, text } : entry));
}

/** The different scenes of a music video (a returning chorus counted once), with the user's prompts where written. */
export function sceneRows(sections: readonly LyricSection[], prompts: Readonly<Record<string, string>>): (LyricVideoScene & { seconds: number; text: string })[] {
  const out: (LyricVideoScene & { seconds: number; text: string })[] = [];
  for (const section of sections) {
    const row = out.find((scene) => scene.key === section.key);
    if (row) row.seconds += section.end - section.start;
    else out.push({ key: section.key, label: section.label, prompt: prompts[section.key] ?? '', seconds: section.end - section.start, text: section.text });
  }
  return out;
}

/** What `POST /v1/music/{id}/lyric-video` is sent. Lines go only when the user edited them. */
export function toRequest(settings: LyricSettings, extra: { editedLines: LyricLine[] | null; prompts: Readonly<Record<string, string>>; sections: readonly LyricSection[]; songTitle: string }): LyricVideoRequest {
  const scenes = settings.style === 'music_video' ? sceneRows(extra.sections, extra.prompts).filter((scene) => scene.prompt.trim().length >= 4).map((scene) => ({ key: scene.key, label: scene.label, prompt: scene.prompt.trim() })) : [];
  return {
    style: settings.style, shape: settings.shape, font: settings.font, accent: settings.accent,
    ...(settings.title.trim() && settings.title.trim() !== extra.songTitle ? { title: settings.title.trim() } : {}),
    show_title: settings.showTitle,
    ...(settings.style === 'visualiser' ? { show_lyrics: settings.showLyrics } : {}),
    ...(extra.editedLines ? { lines: extra.editedLines.filter((line) => line.text.trim()).map((line) => ({ start: line.start, end: line.end, text: line.text.trim(), ...(line.section ? { section: line.section } : {}) })) } : {}),
    ...(scenes.length ? { scenes } : {}),
  };
}

/** "about a minute and a half": how long a CPU render of `duration` seconds takes (measured: 60 s in about 34 s). */
export function renderEstimate(duration: number, style: LyricVideoStyle, scenes: number): string {
  if (style === 'music_video') {
    const minutes = Math.max(5, Math.round(scenes * 7));
    return `${scenes} scene${scenes === 1 ? '' : 's'} to paint and animate: about ${minutes >= 90 ? `${Math.round(minutes / 30) / 2} hours` : `${minutes} minutes`} of the video model, behind everyone else's work`;
  }
  const seconds = Math.max(10, duration * 0.6 + 5);
  return seconds < 50 ? 'under a minute on the CPU' : seconds < 100 ? 'about a minute and a half on the CPU' : `about ${Math.round(seconds / 60)} minutes on the CPU`;
}
