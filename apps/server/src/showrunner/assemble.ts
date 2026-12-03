import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FILM_FPS, filmSubtitles, type FilmMix, type TimelineShot } from '@moonpie/shared';
import { ffmpeg } from '../generators/media.js';

/**
 * Assembling a film (docs/SHOWRUNNER.md "The timeline"): ffmpeg on the CPU, no worker and no GPU. Two steps, so a
 * nudge re-renders only what changed:
 *   1. every shot becomes a silent segment of exactly its length (its clips joined and trimmed, or a slow pan and zoom
 *      over its picture when it has no clip), kept in the film's folder under a name made of its inputs;
 *   2. the segments are cross-faded in order, and the narration, the score (lowered under the voice) and the sounds
 *      are laid on the timeline; subtitles are burned in when asked.
 */

export interface ShotSource {
  /** The clips of the chosen take, in order; empty: pan over the picture. */
  clips: string[];
  /** Frames to drop at the start of each clip (a continuation repeats the end of the clip before it). */
  trims: number[];
  /** The shot's picture (the pan when there are no clips). */
  picture: string | null;
  /** Seconds skipped at the start of the clips. */
  offset: number;
  length: number;
}

export interface AssembleInput {
  width: number;
  height: number;
  shots: ShotSource[];
  timeline: { shots: TimelineShot[]; total: number; crossfade: number };
  /** One per shot: the narration file, or null. */
  voices: (string | null)[];
  /** One per shot: the sound file, or null. */
  sounds: (string | null)[];
  music: string | null;
  mix: FilmMix;
  /** The narration lines, for the subtitles. */
  lines: string[];
  threads: number;
}

const fixed = (value: number): string => (Math.round(value * 1000) / 1000).toFixed(3);

/** A name for a shot's segment that changes whenever anything it is made of does. */
export function segmentKey(shot: ShotSource, width: number, height: number, index: number): string {
  const stamp = (file: string): string => {
    try {
      const stat = statSync(file);
      return `${file}:${stat.size}:${Math.round(stat.mtimeMs)}`;
    } catch {
      return `${file}:missing`;
    }
  };
  const parts = [width, height, fixed(shot.length), fixed(shot.offset), shot.clips.map(stamp).join('|'), shot.trims.join(','), shot.clips.length ? '' : `${shot.picture ? stamp(shot.picture) : 'blank'}:move${index % MOVES}`];
  return createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 16);
}

const MOVES = 4;

/** The pan and zoom over a still picture: four gentle moves, taken in turn so neighbouring shots differ. */
export function panFilter(index: number, frames: number, width: number, height: number): string {
  const n = Math.max(1, frames);
  // Work on a picture three times the frame so the slow zoom moves by sub-pixel steps without visible jitter.
  const big = `scale=${width * 3}:${height * 3}:force_original_aspect_ratio=increase,crop=${width * 3}:${height * 3},setsar=1`;
  const centre = "x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'";
  const moves = [
    `z='1+0.10*on/${n}':${centre}`,
    `z='1.10-0.10*on/${n}':${centre}`,
    `z='1.08':x='(iw-iw/zoom)*on/${n}':y='ih/2-(ih/zoom/2)'`,
    `z='1.08':x='(iw-iw/zoom)*(1-on/${n})':y='ih/2-(ih/zoom/2)'`,
  ];
  return `${big},zoompan=${moves[index % MOVES] as string}:d=${n}:s=${width}x${height}:fps=${FILM_FPS},format=yuv420p`;
}

/** The ffmpeg arguments that render one shot's silent segment. */
export function segmentArgs(shot: ShotSource, index: number, width: number, height: number, out: string, threads: number): string[] {
  const length = fixed(shot.length);
  const encode = ['-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-r', String(FILM_FPS), '-threads', String(threads), '-f', 'mp4', out];
  if (!shot.clips.length) {
    const frames = Math.max(2, Math.round(shot.length * FILM_FPS));
    if (!shot.picture) return ['-y', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', `color=c=black:s=${width}x${height}:r=${FILM_FPS}:d=${length}`, '-t', length, ...encode];
    return ['-y', '-v', 'error', '-nostdin', '-i', shot.picture, '-filter_complex', `[0:v]${panFilter(index, frames, width, height)}[out]`, '-map', '[out]', '-frames:v', String(frames), ...encode];
  }
  const chains = shot.clips.map((_file, n) => {
    const trim = shot.trims[n] ?? 0;
    const cut = trim > 0 ? `trim=start_frame=${trim},setpts=PTS-STARTPTS,` : '';
    return `[${n}:v]${cut}fps=${FILM_FPS},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p[c${n}]`;
  });
  const joined = shot.clips.length > 1 ? `${shot.clips.map((_f, n) => `[c${n}]`).join('')}concat=n=${shot.clips.length}:v=1:a=0[j]` : '[c0]null[j]';
  // Skip the nudged start, hold the last frame when the clips are shorter than the shot, then cut to the length.
  const skip = shot.offset > 0 ? `trim=start=${fixed(shot.offset)},setpts=PTS-STARTPTS,` : '';
  const graph = `${chains.join(';')};${joined};[j]${skip}tpad=stop_mode=clone:stop_duration=${length},trim=duration=${length},setpts=PTS-STARTPTS[out]`;
  return ['-y', '-v', 'error', '-nostdin', ...shot.clips.flatMap((file) => ['-i', file]), '-filter_complex', graph, '-map', '[out]', ...encode];
}

/** A path inside an ffmpeg filter argument: `\`, `:`, `'`, `,`, `[` and `]` are special there. */
export function filterPath(file: string): string {
  return file.replace(/\\/g, '/').replace(/([:',\[\]])/g, '\\$1');
}

/** The ffmpeg arguments of the final pass: segments cross-faded, the sound laid on the timeline. */
export function finalArgs(input: AssembleInput, segments: string[], out: string, subtitles: string | null): string[] {
  const { timeline, mix } = input;
  const total = fixed(timeline.total);
  const args: string[] = ['-y', '-v', 'error', '-nostdin'];
  for (const file of segments) args.push('-i', file);
  const graph: string[] = [];
  // ---- picture
  let last = '[0:v]';
  if (segments.length > 1 && timeline.crossfade > 0) {
    for (let index = 1; index < segments.length; index += 1) {
      const label = `[x${index}]`;
      graph.push(`${last}[${index}:v]xfade=transition=fade:duration=${fixed(timeline.crossfade)}:offset=${fixed((timeline.shots[index] as TimelineShot).start)}${label}`);
      last = label;
    }
  } else if (segments.length > 1) {
    graph.push(`${segments.map((_f, index) => `[${index}:v]`).join('')}concat=n=${segments.length}:v=1:a=0[x]`);
    last = '[x]';
  }
  const burn = subtitles ? `subtitles=filename='${filterPath(subtitles)}':force_style='FontSize=${input.height >= input.width ? 13 : 18},Outline=1.2,Shadow=0,MarginV=${Math.round(input.height * 0.06)}'` : 'null';
  graph.push(`${last}${burn},format=yuv420p[vout]`);
  // ---- sound: every input becomes 48 kHz stereo before it is placed
  let next = segments.length;
  const fmt = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo';
  const delay = (seconds: number): string => {
    const ms = Math.max(0, Math.round(seconds * 1000));
    return `adelay=${ms}|${ms}`;
  };
  const voiceLabels: string[] = [];
  input.voices.forEach((file, index) => {
    if (!file) return;
    args.push('-i', file);
    const shot = timeline.shots[index] as TimelineShot;
    graph.push(`[${next}:a]${fmt},${delay(shot.voice_start)},volume=${fixed(mix.narration)}[n${index}]`);
    voiceLabels.push(`[n${index}]`);
    next += 1;
  });
  const beds: string[] = [];
  let voiceKey: string | null = null;
  if (voiceLabels.length) {
    const wantKey = Boolean(input.music) && mix.duck && mix.music > 0;
    graph.push(`${voiceLabels.join('')}amix=inputs=${voiceLabels.length}:normalize=0:dropout_transition=0${wantKey ? ',asplit=2[narr][key]' : '[narr]'}`);
    beds.push('[narr]');
    if (wantKey) voiceKey = '[key]';
  }
  if (input.music && mix.music > 0) {
    args.push('-stream_loop', '-1', '-i', input.music);
    const fadeAt = Math.max(0, timeline.total - 1.5);
    graph.push(`[${next}:a]${fmt},atrim=duration=${total},afade=t=in:d=0.6,afade=t=out:st=${fixed(fadeAt)}:d=1.5,volume=${fixed(mix.music)}[mus]`);
    if (voiceKey) {
      graph.push(`[mus]${voiceKey}sidechaincompress=threshold=0.02:ratio=9:attack=40:release=600:makeup=1[duck]`);
      beds.push('[duck]');
    } else beds.push('[mus]');
    next += 1;
  }
  input.sounds.forEach((file, index) => {
    if (!file || mix.sound <= 0) return;
    args.push('-i', file);
    const shot = timeline.shots[index] as TimelineShot;
    const hear = Math.max(0.2, shot.length);
    graph.push(`[${next}:a]${fmt},atrim=duration=${fixed(hear)},afade=t=out:st=${fixed(Math.max(0, hear - 0.4))}:d=0.4,${delay(shot.start)},volume=${fixed(mix.sound)}[s${index}]`);
    beds.push(`[s${index}]`);
    next += 1;
  });
  // A silent bed keeps the sound track as long as the picture, whatever else there is.
  graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${total}[bed]`);
  beds.push('[bed]');
  graph.push(`${beds.join('')}amix=inputs=${beds.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95,atrim=duration=${total}[aout]`);
  args.push(
    '-filter_complex', graph.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', total,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FILM_FPS),
    '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-threads', String(input.threads), '-f', 'mp4', out,
  );
  return args;
}

export interface AssembleResult {
  video: string;
  poster: string | null;
  lastFrame: string | null;
  subtitles: string | null;
  seconds: number;
  /** Things that went differently (subtitles could not be burned in...). */
  notes: string[];
}

const lastLine = (stderr: string): string => stderr.trim().split('\n').pop() ?? '';

/**
 * Render the film into `dir` (`cut.mp4`, `cut.jpg`, `cut-last.png`, `cut.srt`). Throws an Error with one sentence
 * when ffmpeg is missing or fails. `report(done, of)` is called as segments finish.
 */
export async function assembleFilm(dir: string, input: AssembleInput, report: (done: number, of: number) => void = () => undefined, stopped: () => boolean = () => false): Promise<AssembleResult> {
  const notes: string[] = [];
  const segments: string[] = [];
  const wanted = new Set<string>();
  for (const [index, shot] of input.shots.entries()) {
    if (stopped()) throw new Error('cancelled');
    const name = `seg_${segmentKey(shot, input.width, input.height, index)}.mp4`;
    const file = join(dir, name);
    wanted.add(name);
    if (!existsSync(file)) {
      const tmp = `${file}.part`;
      const made = await ffmpeg(segmentArgs(shot, index, input.width, input.height, tmp, input.threads), { timeoutMs: 600_000 });
      if (made.code === null) throw new Error('ffmpeg is not installed on this server, so a film cannot be assembled');
      if (made.code !== 0) {
        rmSync(tmp, { force: true });
        throw new Error(`Shot ${index + 1} could not be rendered${made.stderr ? `: ${lastLine(made.stderr)}` : ''}`);
      }
      renameSync(tmp, file);
    }
    segments.push(file);
    report(index + 1, input.shots.length + 1);
  }
  // Segments of earlier cuts that this cut does not use.
  for (const name of readdirSync(dir)) if (/^seg_[0-9a-f]{16}\.mp4(\.part)?$/.test(name) && !wanted.has(name)) rmSync(join(dir, name), { force: true });

  // A cue for every shot whose line was spoken.
  const cues = input.lines.flatMap((text, index) => {
    const shot = input.timeline.shots[index] as TimelineShot;
    return input.voices[index] ? [{ text, start: shot.voice_start, end: shot.voice_end }] : [];
  });
  const srt = filmSubtitles(cues);
  const srtFile = join(dir, 'cut.srt');
  if (srt) writeFileSync(srtFile, srt, { mode: 0o640 });
  else rmSync(srtFile, { force: true });

  const out = join(dir, 'cut.mp4');
  const tmp = join(dir, 'cut.part.mp4');
  const burn = input.mix.subtitles && srt ? srtFile : null;
  let done = await ffmpeg(finalArgs(input, segments, tmp, burn), { timeoutMs: 1_800_000 });
  if (done.code !== 0 && done.code !== null && burn) {
    // No libass, or no font it can use: the film is still made, with the subtitles beside it.
    notes.push('The subtitles could not be burned into the picture on this server; they are kept as a separate file.');
    done = await ffmpeg(finalArgs(input, segments, tmp, null), { timeoutMs: 1_800_000 });
  }
  if (done.code === null) throw new Error('ffmpeg is not installed on this server, so a film cannot be assembled');
  if (done.code !== 0) {
    rmSync(tmp, { force: true });
    throw new Error(`The film could not be assembled${done.stderr ? `: ${lastLine(done.stderr)}` : ''}`);
  }
  if (stopped()) {
    rmSync(tmp, { force: true });
    throw new Error('cancelled');
  }
  renameSync(tmp, out);
  const poster = join(dir, 'cut.jpg');
  const lastFrame = join(dir, 'cut-last.png');
  const at = fixed(Math.min(Math.max(0.5, input.timeline.total * 0.2), Math.max(0, input.timeline.total - 0.2)));
  await ffmpeg(['-y', '-v', 'error', '-nostdin', '-ss', at, '-i', out, '-frames:v', '1', '-q:v', '3', '-update', '1', poster], { timeoutMs: 60_000 });
  await ffmpeg(['-y', '-v', 'error', '-nostdin', '-sseof', '-1', '-i', out, '-update', '1', lastFrame], { timeoutMs: 60_000 });
  report(input.shots.length + 1, input.shots.length + 1);
  return { video: out, poster: existsSync(poster) ? poster : null, lastFrame: existsSync(lastFrame) ? lastFrame : null, subtitles: srt ? srtFile : null, seconds: input.timeline.total, notes };
}

/** Seconds of an audio or video file, read from ffmpeg's own report; null when it cannot be read. */
export async function mediaSeconds(file: string): Promise<number | null> {
  const result = await ffmpeg(['-hide_banner', '-nostdin', '-i', file], { timeoutMs: 30_000 });
  const match = /Duration:\s*(\d+):(\d\d):(\d\d(?:\.\d+)?)/.exec(result.stderr);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 100) / 100 : null;
}

/** A few frames of a clip, spread over its length, as JPEG bytes (the dailies check looks at them). */
export async function sampleFrames(file: string, count: number, dir: string): Promise<Buffer[]> {
  const seconds = (await mediaSeconds(file)) ?? 0;
  const frames: Buffer[] = [];
  for (let index = 0; index < count; index += 1) {
    const at = seconds > 0 ? (seconds * (index + 0.5)) / count : 0;
    const out = join(dir, `daily-${index}.jpg`);
    const made = await ffmpeg(['-y', '-v', 'error', '-nostdin', '-ss', fixed(at), '-i', file, '-frames:v', '1', '-vf', 'scale=512:-2', '-q:v', '5', '-update', '1', out], { timeoutMs: 60_000 });
    if (made.code === 0 && existsSync(out)) {
      frames.push(readFileSync(out));
      rmSync(out, { force: true });
    }
  }
  return frames;
}
