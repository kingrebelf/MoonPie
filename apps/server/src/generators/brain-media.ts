import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dhashOf } from '@moonpie/shared';
import type { JobRecord, JobService } from './jobs.js';
import { ffmpeg, fileHead } from './media.js';
import { ffmpegInputFormat } from './uploads.js';

/**
 * The media side of Library Brain (generators/brain.ts): the picture the vision model is shown for a result, the
 * fingerprint of a picture, the sound a transcription hears and the weekly reel. All of it is ffmpeg on the CPU.
 */

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
const AUDIO_EXT = /\.(wav|mp3|flac|ogg|opus|aac|m4a)$/i;

/** The first output of a job that matches, as a path on disk. */
function outputOf(jobs: JobService, record: JobRecord, pattern: RegExp): string | null {
  for (const name of record.outputs) {
    if (!pattern.test(name)) continue;
    const path = jobs.file(record, name);
    if (path) return path;
  }
  return null;
}

/** The picture file of an image or cutout result. */
export function pictureFile(jobs: JobService, record: JobRecord): string | null {
  if (record.kind !== 'image' && record.kind !== 'cutout') return null;
  return outputOf(jobs, record, IMAGE_EXT);
}

export function videoFile(jobs: JobService, record: JobRecord): string | null {
  return record.kind === 'video' || record.kind === 'avatar' ? outputOf(jobs, record, /\.mp4$/i) : null;
}

export function audioFile(jobs: JobService, record: JobRecord): string | null {
  return record.kind === 'music' || record.kind === 'sound' || record.kind === 'voice' ? outputOf(jobs, record, AUDIO_EXT) : null;
}

/** A still that stands for the result: the picture itself, a 3D render or its input picture, a video's poster. */
export function stillFile(jobs: JobService, record: JobRecord): string | null {
  const picture = pictureFile(jobs, record);
  if (picture) return picture;
  if (record.kind === '3d') return jobs.file(record, 'thumb.jpg') ?? jobs.file(record, 'in0.png');
  if (record.kind === 'video' || record.kind === 'avatar') return jobs.file(record, 'poster.jpg');
  return null;
}

async function jpegOf(source: string, filter: string, families: ('image' | 'video')[]): Promise<Buffer | null> {
  let demuxer: string[] | null;
  try {
    demuxer = ffmpegInputFormat(fileHead(source), families);
  } catch {
    return null;
  }
  if (!demuxer) return null;
  const result = await ffmpeg(['-v', 'error', '-nostdin', ...demuxer, '-i', source, '-frames:v', '1', '-vf', filter, '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1'], { timeoutMs: 60_000, maxOutput: 8 * 1024 * 1024 });
  return result.code === 0 && result.stdout.length > 200 ? result.stdout : null;
}

export interface LookPicture {
  jpeg: Buffer;
  what: 'picture' | 'frames' | 'preview';
}

/**
 * What the vision model is shown for a result, as a JPEG no longer than `px` on a side: the picture; for a video a
 * sheet of four frames spread over the clip (its poster when the frames cannot be cut); for a 3D model its render.
 * Null when the result has nothing to look at.
 */
export async function lookPicture(jobs: JobService, record: JobRecord, px: number): Promise<LookPicture | null> {
  const fit = `scale='min(${px},iw)':'min(${px},ih)':force_original_aspect_ratio=decrease`;
  const video = videoFile(jobs, record);
  if (video) {
    const cell = Math.max(128, Math.round(px / 2));
    const sheet = await jpegOf(video, `select='not(mod(n\\,20))',scale=${cell}:-2,tile=2x2`, ['video']);
    if (sheet) return { jpeg: sheet, what: 'frames' };
  }
  const still = stillFile(jobs, record);
  if (!still) return null;
  // A cut-out's transparent parts are shown on mid grey, not black.
  const jpeg = await jpegOf(still, record.kind === 'cutout' ? `format=rgba,${fit},pad=iw:ih:0:0:color=0x808080,format=rgb24` : fit, ['image']);
  if (!jpeg) return null;
  return { jpeg, what: record.kind === '3d' ? 'preview' : video ? 'frames' : 'picture' };
}

/** The difference hash of a picture (16 hex characters), or null when it cannot be decoded. */
export async function pictureHash(source: string): Promise<string | null> {
  let demuxer: string[] | null;
  try {
    demuxer = ffmpegInputFormat(fileHead(source), ['image']);
  } catch {
    return null;
  }
  if (!demuxer) return null;
  const result = await ffmpeg(['-v', 'error', '-nostdin', ...demuxer, '-i', source, '-frames:v', '1', '-vf', 'scale=9:8:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1'], { timeoutMs: 30_000, maxOutput: 4096 });
  return result.code === 0 ? dhashOf(result.stdout) : null;
}

/** Up to three minutes of a result's sound as a small mono MP3, for a transcription. */
export async function listenClip(source: string): Promise<Buffer | null> {
  let demuxer: string[] | null;
  try {
    demuxer = ffmpegInputFormat(fileHead(source), ['audio', 'video']);
  } catch {
    return null;
  }
  if (!demuxer) return null;
  const result = await ffmpeg(['-v', 'error', '-nostdin', ...demuxer, '-i', source, '-vn', '-t', '180', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-f', 'mp3', 'pipe:1'], { timeoutMs: 120_000, maxOutput: 8 * 1024 * 1024 });
  return result.code === 0 && result.stdout.length > 1000 ? result.stdout : null;
}

// ---- the reel ----------------------------------------------------------------------------------------------------

const REEL_W = 1280;
const REEL_H = 720;
const REEL_FPS = 30;

/** A soft four-chord arpeggio as 16-bit stereo PCM at 44.1 kHz: the tune of a reel when no starred song is there. */
export function reelTune(seconds: number): Buffer {
  const rate = 44100;
  const total = Math.round(seconds * rate);
  const out = Buffer.alloc(total * 4);
  const chords = [
    [261.63, 329.63, 392.0, 523.25],
    [220.0, 261.63, 329.63, 440.0],
    [174.61, 220.0, 261.63, 349.23],
    [196.0, 246.94, 293.66, 392.0],
  ];
  const beat = 0.375;
  for (let i = 0; i < total; i += 1) {
    const t = i / rate;
    const step = Math.floor(t / beat);
    const chord = chords[Math.floor(step / 8) % chords.length] as number[];
    const note = chord[[0, 1, 2, 3, 2, 1, 2, 1][step % 8] as number] as number;
    const local = t - step * beat;
    const pluck = Math.exp(-local * 5) * (1 - Math.exp(-local * 400));
    const pad = 0.12 * (Math.sin(2 * Math.PI * (chord[0] as number) * 0.5 * t) + Math.sin(2 * Math.PI * (chord[2] as number) * 0.5 * t));
    const fade = Math.min(1, t / 0.5, (seconds - t) / 2);
    const sample = Math.max(-1, Math.min(1, (0.32 * pluck * (Math.sin(2 * Math.PI * note * t) + 0.3 * Math.sin(4 * Math.PI * note * t)) + pad) * Math.max(0, fade)));
    const value = Math.round(sample * 32767 * 0.8);
    out.writeInt16LE(value, i * 4);
    out.writeInt16LE(value, i * 4 + 2);
  }
  return out;
}

export interface ReelPart {
  /** A picture or a video file. */
  file: string;
  video: boolean;
}

/**
 * Cut stills and clips into one 1280 x 720 video of `seconds`, each part the same length, with `song` under it (faded
 * out at the end) or, without one, a small tune. Returns the length made, or an error in words.
 */
export async function makeReel(parts: readonly ReelPart[], song: string | null, seconds: number, target: string, workDir: string): Promise<{ ok: true; seconds: number } | { ok: false; error: string }> {
  if (parts.length < 2) return { ok: false, error: 'a reel needs at least two results' };
  const each = Math.max(2, Math.min(6, seconds / parts.length));
  const total = Math.round(each * parts.length * 100) / 100;
  mkdirSync(workDir, { recursive: true });
  const args: string[] = ['-y', '-v', 'error', '-nostdin'];
  const chains: string[] = [];
  const used: number[] = [];
  parts.forEach((part) => {
    let demuxer: string[] | null = null;
    try {
      demuxer = ffmpegInputFormat(fileHead(part.file), [part.video ? 'video' : 'image']);
    } catch {
      demuxer = null;
    }
    if (!demuxer) return;
    const index = used.length;
    used.push(index);
    args.push(...(part.video ? ['-t', String(each)] : []), ...demuxer, '-i', part.file);
    const fit = `scale=${REEL_W}:${REEL_H}:force_original_aspect_ratio=decrease,pad=${REEL_W}:${REEL_H}:(ow-iw)/2:(oh-ih)/2:color=0x0b0b14,setsar=1`;
    const frames = Math.round(each * REEL_FPS);
    chains.push(
      part.video
        ? `[${index}:v]fps=${REEL_FPS},${fit},tpad=stop_mode=clone:stop_duration=${each},trim=duration=${each},setpts=PTS-STARTPTS,format=yuv420p[v${index}]`
        : `[${index}:v]format=rgba,${fit},loop=loop=${frames}:size=1:start=0,trim=end_frame=${frames},setpts=N/${REEL_FPS}/TB,fps=${REEL_FPS},fade=t=in:st=0:d=0.3,format=yuv420p[v${index}]`,
    );
  });
  if (used.length < 2) return { ok: false, error: 'fewer than two of the starred results could be read' };
  const length = Math.round(each * used.length * 100) / 100;
  const audioIndex = used.length;
  let songDemuxer: string[] | null = null;
  if (song) {
    try {
      songDemuxer = ffmpegInputFormat(fileHead(song), ['audio']);
    } catch {
      songDemuxer = null;
    }
  }
  const tune = join(workDir, 'tune.raw');
  if (song && songDemuxer) args.push(...songDemuxer, '-i', song);
  else {
    writeFileSync(tune, reelTune(length));
    args.push('-f', 's16le', '-ar', '44100', '-ac', '2', '-i', tune);
  }
  const graph = `${chains.join(';')};${used.map((index) => `[v${index}]`).join('')}concat=n=${used.length}:v=1:a=0[v];[${audioIndex}:a]atrim=duration=${length},afade=t=out:st=${Math.max(0, length - 2)}:d=2,aresample=44100[a]`;
  args.push('-filter_complex', graph, '-map', '[v]', '-map', '[a]', '-t', String(length), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4', target);
  const result = await ffmpeg(args, { timeoutMs: 600_000 });
  rmSync(tune, { force: true });
  if (result.code !== 0 || !existsSync(target) || statSync(target).size < 1000) {
    rmSync(target, { force: true });
    return { ok: false, error: result.stderr.trim().split('\n').pop()?.slice(0, 200) || 'ffmpeg could not make the reel' };
  }
  void total;
  return { ok: true, seconds: length };
}
