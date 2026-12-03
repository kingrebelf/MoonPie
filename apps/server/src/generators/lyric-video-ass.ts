/**
 * The subtitle script (ASS) and the ffmpeg filter graph of a lyric video (generators/lyric-video.ts). Pure: the same
 * input always gives the same text, so the layout is tested without ffmpeg.
 *
 * The script is written at the frame's own size. Each sung line appears three times: small and dim below while the
 * line before it is sung, large with a karaoke sweep while it is sung (one `\kf` tag per word, the word's share of the
 * line by syllables), and small and dim above while the next line is sung.
 */
import {
  LYRIC_VIDEO_ACCENTS, LYRIC_VIDEO_FONTS, LYRIC_VIDEO_FPS, LYRIC_VIDEO_SHAPES, fitFontSize, lyricLayout, wordsOf,
  type LyricLine, type LyricVideoAccent, type LyricVideoFont, type LyricVideoShape, type LyricVideoStyle,
} from '@moonpie/shared';

// The layout is shared with the browser's preview, so what is previewed is what is rendered.
export { fitFontSize, lyricLayout, type LyricLayout } from '@moonpie/shared';

/** `#RRGGBB` as ASS `&HAABBGGRR` (alpha 00 = solid). */
export function assColour(hex: string, alpha = 0): string {
  const clean = hex.replace('#', '');
  const r = clean.slice(0, 2);
  const g = clean.slice(2, 4);
  const b = clean.slice(4, 6);
  return `&H${alpha.toString(16).padStart(2, '0').toUpperCase()}${b}${g}${r}`.toUpperCase();
}

/** Seconds as ASS time `H:MM:SS.cc`. */
export function assTime(seconds: number): string {
  const cs = Math.max(0, Math.round(seconds * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}

/** Text that cannot start an override block or a line break of its own. */
export function assText(text: string): string {
  return text.replace(/[{}]/g, (ch) => (ch === '{' ? '(' : ')')).replace(/\\/g, '/').replace(/[\r\n]+/g, ' ').trim();
}

export interface AssInput {
  style: LyricVideoStyle;
  shape: LyricVideoShape;
  font: LyricVideoFont;
  accent: LyricVideoAccent;
  title: string;
  showTitle: boolean;
  /** Visualiser: whether the sung line is shown at all. */
  showLyrics: boolean;
  lines: readonly LyricLine[];
  duration: number;
  cover: boolean;
  language?: string | null;
}

/** The whole subtitle script. */
export function buildAss(input: AssInput): string {
  const layout = lyricLayout(input.style, input.shape, input.cover);
  const font = LYRIC_VIDEO_FONTS[input.font];
  const accent = LYRIC_VIDEO_ACCENTS[input.accent];
  const visualiser = input.style === 'visualiser';
  const lines = visualiser && !input.showLyrics ? [] : input.lines;
  const size = fitFontSize(lines, layout.lyrics.size, layout.lyrics.width, input.font === 'mono');
  const small = Math.round(size * 0.56);
  const outline = Math.max(2, Math.round(size / 22));
  const marginL = Math.max(0, Math.round(layout.lyrics.x - layout.lyrics.width / 2));
  const marginR = Math.max(0, Math.round(layout.width - layout.lyrics.x - layout.lyrics.width / 2));
  // Figtree's file holds its light weight as the default: it is drawn bold so thin strokes survive video.
  const bold = input.font === 'fraunces' ? 0 : -1;
  const style = (name: string, fontName: string, fontSize: number, primary: string, secondary: string, isBold: number, border: number, shadow: number): string =>
    `Style: ${name},${fontName},${fontSize},${primary},${secondary},${assColour('#0B0718', 0x30)},${assColour('#000000', 0x80)},${isBold},0,0,0,100,100,0,0,1,${border},${shadow},5,${marginL},${marginR},0,1`;
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${layout.width}`,
    `PlayResY: ${layout.height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // Karaoke: the secondary colour is the word not yet sung, the primary the word sung.
    style('Sung', font.family, size, assColour(accent), assColour('#FFFFFF'), bold, outline, 2),
    style('Dim', font.family, small, assColour('#FFFFFF', 0x70), assColour('#FFFFFF', 0x70), bold, Math.max(1, outline - 1), 0),
    style('Title', LYRIC_VIDEO_FONTS.fraunces.family, layout.title.size, assColour('#FFFFFF', visualiser ? 0 : 0x38), assColour('#FFFFFF'), 0, 2, 0),
    style('Intro', LYRIC_VIDEO_FONTS.fraunces.family, Math.round(size * 1.15), assColour('#FFFFFF'), assColour('#FFFFFF'), 0, outline, 2),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const events: string[] = [];
  const say = (layer: number, start: number, end: number, styleName: string, text: string): void => {
    if (end - start < 0.04) return;
    events.push(`Dialogue: ${layer},${assTime(start)},${assTime(end)},${styleName},,0,0,0,,${text}`);
  };
  const { x, y } = layout.lyrics;
  const title = assText(input.title);
  const first = lines[0];
  if (input.showTitle && title) {
    if (visualiser) {
      say(0, 0, input.duration, 'Title', `{\\an5\\pos(${layout.title.x},${layout.title.y})\\fad(400,400)}${title}`);
    } else {
      // Large in the middle of the words' place until the first line is near, then small at the top.
      const introEnd = first ? Math.max(0, first.start - 1.2) : input.duration;
      if (introEnd > 1.5) say(1, 0, introEnd, 'Intro', `{\\an5\\pos(${x},${y})\\fad(500,500)}${title}`);
      say(0, 0, input.duration, 'Title', `{\\an5\\pos(${layout.title.x},${layout.title.y})\\fad(600,600)}${title}`);
    }
  }
  // Rows above and below the sung line: clear of two rows of it.
  const offset = Math.round(size * 1.28 + small * 0.9);
  lines.forEach((line, index) => {
    const previous = lines[index - 1];
    const next = lines[index + 1];
    const words = wordsOf(line, input.language);
    // The line comes in a moment early so the first word is on screen when it is sung.
    const lead = Math.min(0.25, Math.max(0, line.start - (previous?.end ?? 0)), line.start);
    const leadCs = Math.round(lead * 100);
    let sweep = leadCs > 0 ? `{\\k${leadCs}}` : '';
    words.forEach((word, i) => {
      const cs = Math.max(1, Math.round((word.end - word.start) * 100));
      sweep += `{\\kf${cs}}${assText(word.text)}${i < words.length - 1 ? ' ' : ''}`;
    });
    say(2, line.start - lead, line.end, 'Sung', `{\\an5\\pos(${x},${y})\\fad(${leadCs > 5 ? 180 : 0},220)}${sweep}`);
    if (visualiser) return;
    // Waiting below: from when the line before starts (or three seconds ahead after a break) until it is sung.
    const waitFrom = previous && line.start - previous.end < 3 ? previous.start : Math.max(previous?.end ?? 0, line.start - 3);
    say(1, waitFrom, line.start - lead, 'Dim', `{\\an5\\pos(${x},${y + offset})\\fad(250,120)}${assText(line.text)}`);
    // Lingering above while the next line is sung, when it follows closely.
    if (next && next.start - line.end < 3) say(1, Math.max(line.end, next.start - 0.25), next.end, 'Dim', `{\\an5\\pos(${x},${y - offset})\\fad(200,300)}${assText(line.text)}`);
  });
  return `${[...head, ...events].join('\n')}\n`;
}

/** A path inside a filter graph: `\`, `:`, `'` and the graph's own separators escaped. */
export function filterPath(path: string): string {
  return path.replace(/\\/g, '\\\\\\\\').replace(/:/g, '\\\\:').replace(/'/g, "\\\\\\'").replace(/([,;[\]])/g, '\\$1');
}

export interface GraphInput {
  style: LyricVideoStyle;
  shape: LyricVideoShape;
  accent: LyricVideoAccent;
  duration: number;
  /** Input numbers: the background (a still, or the scenes film of a music video), the card still, the audio. */
  background: number;
  /** True when the background is a film (a music video): it is not zoomed, only fitted. */
  film: boolean;
  card: number | null;
  audio: number;
  ass: string;
  fontsDir: string;
  cover: boolean;
}

/** The filter graph: a slowly growing background, the cover card, the waveform (visualiser), then the words. */
export function lyricGraph(input: GraphInput): string {
  const layout = lyricLayout(input.style, input.shape, input.cover);
  const { width: w, height: h } = layout;
  const parts: string[] = [];
  if (input.film) {
    parts.push(`[${input.background}:v]fps=${LYRIC_VIDEO_FPS},scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,format=yuv420p[bg]`);
  } else {
    // The still is 12% larger than the frame; it grows a further tenth over the song under a fixed crop (a slow push in).
    const grow = 0.1;
    const d = Math.max(1, input.duration).toFixed(2);
    const zoom = `(1+${grow}*min(t/${d},1))`;
    parts.push(`[${input.background}:v]fps=${LYRIC_VIDEO_FPS},scale=w='2*trunc(${w}*${zoom}/2)':h='2*trunc(${h}*${zoom}/2)':eval=frame:flags=bilinear,crop=${w}:${h},setsar=1,format=yuv420p[bg]`);
  }
  let last = 'bg';
  if (input.card !== null && layout.card) {
    const cx = Math.round(layout.card.x - layout.card.size / 2);
    const cy = Math.round(layout.card.y - layout.card.size / 2);
    parts.push(`[${last}][${input.card}:v]overlay=${cx}:${cy}:format=auto[carded]`);
    last = 'carded';
  }
  if (input.style === 'visualiser' && layout.wave) {
    const colour = LYRIC_VIDEO_ACCENTS[input.accent].replace('#', '0x');
    parts.push(`[${input.audio}:a]aformat=channel_layouts=mono,showwaves=s=${layout.wave.width}x${layout.wave.height}:mode=cline:rate=${LYRIC_VIDEO_FPS}:colors=${colour}:scale=sqrt:draw=full,format=rgba[wave]`);
    parts.push(`[${last}][wave]overlay=${layout.wave.x}:${layout.wave.y}:format=auto[waved]`);
    last = 'waved';
  }
  parts.push(`[${last}]ass=${filterPath(input.ass)}:fontsdir=${filterPath(input.fontsDir)},format=yuv420p[out]`);
  return parts.join(';');
}

const NIGHT_SIDE = 8;
/** The app's night sky as 8 x 8 raw RGB pixels: violet at the top left, through indigo, to near black at the bottom right. */
export function nightGradient(): Buffer {
  const stops = [[0x4b, 0x2a, 0x8a], [0x1a, 0x10, 0x30], [0x0b, 0x07, 0x18]] as const;
  const out = Buffer.alloc(NIGHT_SIDE * NIGHT_SIDE * 3);
  for (let y = 0; y < NIGHT_SIDE; y += 1) {
    for (let x = 0; x < NIGHT_SIDE; x += 1) {
      const t = ((x + y * 1.6) / ((NIGHT_SIDE - 1) * 2.6)) * 2;
      const from = stops[Math.min(1, Math.floor(t))] as readonly number[];
      const to = stops[Math.min(2, Math.floor(t) + 1)] as readonly number[];
      const f = Math.min(1, t - Math.min(1, Math.floor(t)));
      for (let c = 0; c < 3; c += 1) out[(y * NIGHT_SIDE + x) * 3 + c] = Math.round((from[c] as number) + ((to[c] as number) - (from[c] as number)) * f);
    }
  }
  return out;
}

/**
 * The background still: the cover filling the frame (12% larger, for the push in), blurred and darkened. Without a
 * cover: the app's night gradient, from a tiny picture given on stdin (`input`) and scaled up, because ffmpeg's own
 * picture generators are not among the inputs the server allows.
 */
export function backgroundArgs(cover: string | null, shape: LyricVideoShape, out: string): { args: string[]; input?: Buffer } {
  const { width, height } = LYRIC_VIDEO_SHAPES[shape];
  const w = 2 * Math.round((width * 1.12) / 2);
  const h = 2 * Math.round((height * 1.12) / 2);
  const shade = `drawbox=x=0:y=0:w=${w}:h=${h}:color=0x0B0718@0.42:t=fill`;
  if (cover) {
    // Blurred small then scaled up: the same look as a wide blur at a fraction of the cost.
    return { args: ['-y', '-v', 'error', '-nostdin', '-i', cover, '-frames:v', '1', '-vf', `scale=${Math.round(w / 8)}:${Math.round(h / 8)}:force_original_aspect_ratio=increase,crop=${Math.round(w / 8)}:${Math.round(h / 8)},gblur=sigma=9,scale=${w}:${h}:flags=bicubic,eq=saturation=1.25,${shade},vignette=PI/4.2,format=rgb24`, out] };
  }
  return { args: ['-y', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${NIGHT_SIDE}x${NIGHT_SIDE}`, '-i', 'pipe:0', '-frames:v', '1', '-vf', `scale=${w}:${h}:flags=bicubic,gblur=sigma=30,vignette=PI/4,format=rgb24`, out], input: nightGradient() };
}

/** The cover as a card: `size` pixels square with rounded corners (a soft-edged alpha mask). */
export function cardArgs(cover: string, size: number, out: string): string[] {
  const r = Math.round(size * 0.06);
  // Alpha: 255 inside the rounded square, falling to 0 over one pixel at the corner arcs.
  const corner = `if(gt(abs(X-${size / 2}),${size / 2 - r})*gt(abs(Y-${size / 2}),${size / 2 - r}),255*clip(${r}+0.5-hypot(abs(X-${size / 2})-${size / 2 - r},abs(Y-${size / 2})-${size / 2 - r}),0,1),255)`;
  return ['-y', '-v', 'error', '-nostdin', '-i', cover, '-frames:v', '1', '-vf', `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size},format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${corner}'`, out];
}
