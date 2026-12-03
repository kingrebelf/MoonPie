import { spawn } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { ffmpegInputFormat, imageSize, sniff, type Sniffed } from './uploads.js';

/**
 * Small ffmpeg helpers for checks the legacy APIs made on pixels before answering a request (the 3D Studio's
 * transparency / black-border rules, the image studio's "has transparency" test, the avatar's look poster and voice
 * sample). The legacy services used Pillow and ffmpeg in process; this server has no image library, so it asks
 * ffmpeg for raw pixels. Without an ffmpeg binary the pixel checks are skipped (the worker still makes them).
 */

let binary = 'ffmpeg';
/** `config.generators.ffmpeg`: the ffmpeg binary (name on PATH or absolute path). */
export function setFfmpeg(path: string): void {
  binary = path || 'ffmpeg';
}

/** The ffmpeg binary in use (for callers that stream through a long-lived ffmpeg process of their own). */
export function ffmpegBinary(): string {
  return binary;
}

export interface FfmpegResult {
  /** Exit code; null when the binary could not be started. */
  code: number | null;
  stdout: Buffer;
  stderr: string;
}

/** Only local files and pipes may be opened, nested opens (playlists, references) included. */
export const PROTOCOL_WHITELIST = 'file,pipe,fd';
/** The demuxers ffmpeg may use on any input: audio, video and image formats; no dash, hls, concat and the like. */
export const FORMAT_WHITELIST = [
  'wav', 'mp3', 'flac', 'ogg', 'mov', 'mp4', 'm4a', 'matroska', 'webm', 'aac',
  's16le', 'f32le', 'rawvideo',
  'image2', 'image2pipe', 'png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif', 'gif_pipe', 'bmp_pipe', 'tiff_pipe',
].join(',');
export const INPUT_GUARD = ['-protocol_whitelist', PROTOCOL_WHITELIST, '-format_whitelist', FORMAT_WHITELIST];

/**
 * `args` with INPUT_GUARD before every `-i`. ffmpeg picks a demuxer by probing, and a file that is really a DASH or
 * HLS playlist makes it fetch the URLs inside (http, file, ...): every ffmpeg this server starts goes through here.
 */
export function guardInputs(args: string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg === '-i' && index + 1 < args.length) out.push(...INPUT_GUARD);
    out.push(arg);
  }
  return out;
}

export function ffmpeg(rawArgs: string[], options: { input?: Buffer; maxOutput?: number; timeoutMs?: number } = {}): Promise<FfmpegResult> {
  const args = guardInputs(rawArgs);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp' } });
    } catch {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: 'ffmpeg could not be started' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let missing = false;
    const limit = options.maxOutput ?? 64 * 1024 * 1024;
    const timer = setTimeout(() => child.kill('SIGKILL'), options.timeoutMs ?? 120_000);
    child.on('error', () => {
      missing = true;
      clearTimeout(timer);
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: 'ffmpeg is not installed' });
    });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString('utf8');
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? Buffer.alloc(0));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!missing) resolve({ code: size > limit ? 1 : (code ?? 1), stdout: Buffer.concat(chunks), stderr });
    });
  });
}

export interface Pixels {
  width: number;
  height: number;
  /** RGBA, 8 bits per channel, row by row. */
  data: Buffer;
}

/**
 * Decode a picture (file path or bytes) to RGBA. `null` = no ffmpeg on this machine; `'undecodable'` = ffmpeg could
 * not read it. EXIF rotation may or may not be applied: callers only use rotation-invariant facts.
 */
export async function decodeRgba(source: Buffer | string, maxSide = 8192): Promise<Pixels | 'undecodable' | null> {
  const fromFile = typeof source === 'string';
  const demuxer = ffmpegInputFormat(fromFile ? fileHead(source) : source, ['image']);
  if (!demuxer) return 'undecodable';
  const result = await ffmpeg(['-v', 'error', '-nostdin', ...demuxer, '-i', fromFile ? source : 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgba', '-c:v', 'pam', '-f', 'image2pipe', 'pipe:1'], {
    input: fromFile ? undefined : source,
    maxOutput: maxSide * maxSide * 4 + 4096,
    timeoutMs: 60_000,
  });
  if (result.code === null) return null;
  if (result.code !== 0) return 'undecodable';
  const end = result.stdout.indexOf('ENDHDR\n');
  if (end < 0 || result.stdout.subarray(0, 2).toString('latin1') !== 'P7') return 'undecodable';
  const header = result.stdout.subarray(0, end).toString('latin1');
  const width = Number(/WIDTH (\d+)/.exec(header)?.[1]);
  const height = Number(/HEIGHT (\d+)/.exec(header)?.[1]);
  const depth = Number(/DEPTH (\d+)/.exec(header)?.[1]);
  const data = result.stdout.subarray(end + 7);
  if (!width || !height || depth !== 4 || data.length < width * height * 4) return 'undecodable';
  return { width, height, data: data.subarray(0, width * height * 4) };
}

/** Lowest alpha value of a picture; 255 when it has no transparency. `null` when it cannot be told. */
export async function minAlpha(source: Buffer | string): Promise<number | null> {
  const pixels = await decodeRgba(source);
  if (pixels === null || pixels === 'undecodable') return null;
  let lowest = 255;
  for (let offset = 3; offset < pixels.data.length; offset += 4) {
    const alpha = pixels.data[offset] as number;
    if (alpha < lowest) {
      lowest = alpha;
      if (lowest === 0) break;
    }
  }
  return lowest;
}

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_SIDE = 4096;
const BLACK_BACKGROUND_THRESHOLD = 24;
const SUPPORTED = new Set(['png', 'jpg', 'webp', 'bmp', 'gif', 'tiff']);

export class ImageRuleError extends Error {}

export type BackgroundMethod = 'existing_alpha' | 'pure_black_border';

/**
 * The 3D Studio's input rules (legacy `studio_api.decode_image`): size and format limits, then either existing
 * transparency (with visible pixels) or a solid black background connected to the border. Returns how the background
 * will be handled, or `null` when the pixels could not be examined here (no ffmpeg): the worker then decides.
 * Throws `ImageRuleError` with the legacy sentence.
 */
export async function inspect3dImage(bytes: Buffer): Promise<{ background_method: BackgroundMethod } | null> {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw new ImageRuleError('Each image must be between 1 byte and 16 MiB');
  const type = sniff(bytes);
  const undecodable = 'An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.';
  if (!type) throw new ImageRuleError(undecodable);
  if (type.family !== 'image' || !SUPPORTED.has(type.ext)) throw new ImageRuleError('Use a PNG, JPEG, WebP, BMP, GIF, or TIFF image');
  // The size from the header first: a small file that declares a huge picture is refused before it is decoded.
  const declared = imageSize(bytes);
  if (declared) {
    if (Math.max(declared.width, declared.height) > MAX_IMAGE_SIDE) throw new ImageRuleError(`Image sides must be at most ${MAX_IMAGE_SIDE} pixels`);
    if (declared.width < 32 || declared.height < 32) throw new ImageRuleError('Image sides must be at least 32 pixels');
  }
  const pixels = await decodeRgba(bytes, MAX_IMAGE_SIDE * 2);
  if (pixels === null) return null;
  if (pixels === 'undecodable') throw new ImageRuleError(undecodable);
  const { width, height, data } = pixels;
  if (Math.max(width, height) > MAX_IMAGE_SIDE) throw new ImageRuleError(`Image sides must be at most ${MAX_IMAGE_SIDE} pixels`);
  if (width < 32 || height < 32) throw new ImageRuleError('Image sides must be at least 32 pixels');
  const count = width * height;
  let lowest = 255;
  let visible = false;
  for (let index = 0; index < count; index += 1) {
    const alpha = data[index * 4 + 3] as number;
    if (alpha < lowest) lowest = alpha;
    if (alpha > 204) visible = true;
  }
  if (lowest < 255) {
    if (!visible) throw new ImageRuleError('The transparency mask contains no visible object pixels');
    return { background_method: 'existing_alpha' };
  }
  // No transparency: black (every channel <= 24) pixels connected to the border are the background.
  const black = new Uint8Array(count);
  for (let index = 0; index < count; index += 1) {
    const offset = index * 4;
    black[index] = Math.max(data[offset] as number, data[offset + 1] as number, data[offset + 2] as number) <= BLACK_BACKGROUND_THRESHOLD ? 1 : 0;
  }
  // The legacy code concatenates the four edges (corners count twice).
  let borderBlack = 0;
  for (let x = 0; x < width; x += 1) borderBlack += (black[x] as number) + (black[(height - 1) * width + x] as number);
  for (let y = 0; y < height; y += 1) borderBlack += (black[y * width] as number) + (black[y * width + width - 1] as number);
  if (borderBlack / (2 * width + 2 * height) < 0.35) {
    throw new ImageRuleError('An image has no transparency and no solid black background. Upload a cut-out PNG with transparency or a solid black background.');
  }
  // Flood from the black border pixels through black pixels, 8-connected (scipy `binary_propagation`, 3x3 ones).
  const seen = new Uint8Array(count);
  const stack = new Int32Array(count);
  let top = 0;
  let removed = 0;
  const seed = (index: number): void => {
    if (black[index] === 1 && seen[index] === 0) {
      seen[index] = 1;
      stack[top++] = index;
      removed += 1;
    }
  };
  for (let x = 0; x < width; x += 1) {
    seed(x);
    seed((height - 1) * width + x);
  }
  for (let y = 0; y < height; y += 1) {
    seed(y * width);
    seed(y * width + width - 1);
  }
  while (top > 0) {
    const index = stack[--top] as number;
    const x = index % width;
    const y = (index - x) / width;
    for (let dy = -1; dy <= 1; dy += 1) {
      const ny = y + dy;
      if (ny < 0 || ny >= height) continue;
      for (let dx = -1; dx <= 1; dx += 1) {
        const nx = x + dx;
        if (nx < 0 || nx >= width || (dx === 0 && dy === 0)) continue;
        seed(ny * width + nx);
      }
    }
  }
  if (removed < 32) throw new ImageRuleError('No removable black background was found at the image edges');
  return { background_method: 'pure_black_border' };
}

/**
 * The first bytes of a file (enough to get past an ID3 tag), for sniffing a file this server is about to hand to
 * ffmpeg. An unreadable file gives an empty buffer, which sniffs as nothing.
 */
export function fileHead(path: string, bytes = 1024 * 1024): Buffer {
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Legacy look poster: the first frame, at most 512 px wide (`ffmpeg -frames:v 1 -vf scale='min(512,iw)':-2`). */
export async function makePoster(source: string, target: string, families: Sniffed['family'][] = ['image', 'video']): Promise<boolean> {
  // The demuxer comes from the first bytes, never from ffmpeg's probe.
  const demuxer = ffmpegInputFormat(fileHead(source), families);
  if (!demuxer) return false;
  const result = await ffmpeg(['-y', '-v', 'error', '-nostdin', ...demuxer, '-i', source, '-frames:v', '1', '-vf', "scale='min(512,iw)':-2", target], { timeoutMs: 120_000 });
  return result.code === 0;
}

/**
 * Legacy `make_voice`: up to 20 s of speech, silence at the start removed, rumble cut, loudness evened out, mono
 * 24 kHz. `inputFormat` is `['-f', 's16le', '-ar', '16000', '-ac', '1']` for raw call audio.
 */
export async function makeVoiceSample(source: string, target: string, given: string[] = []): Promise<boolean> {
  const inputFormat = given.length ? given : ffmpegInputFormat(fileHead(source), ['audio', 'video']);
  if (!inputFormat) return false;
  const result = await ffmpeg(
    ['-y', '-v', 'error', '-nostdin', ...inputFormat, '-i', source, '-ac', '1', '-ar', '24000', '-af', 'highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,loudnorm=I=-20', '-t', '20', target],
    { timeoutMs: 120_000 },
  );
  return result.code === 0;
}
