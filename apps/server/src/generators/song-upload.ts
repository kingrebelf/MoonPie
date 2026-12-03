import { ApiError } from '../http/errors.js';
import { decodeBlob, type Blob } from './uploads.js';

/**
 * "Sing my upload in a library voice" (`POST /v1/music/voice` with `song` instead of `job_id`): the checks made on an
 * uploaded song before it is stored as the job's input. The voice-swap worker reads WAV, FLAC, MP3 and OGG of at
 * most 600 s; the server refuses anything else up front, so a wrong file fails in the request and not minutes later
 * on the GPU. The length is read from the file's headers (no decoder, no ffmpeg): when a header cannot be read the
 * upload is still accepted and the worker's own 600 s check stands.
 */

const MIB = 1024 * 1024;

/** Largest uploaded song: fits the create routes' 128 MiB body limit even as base64 inside JSON. */
export const SONG_UPLOAD_MAX_BYTES = 90 * MIB;
/** The voice-swap worker's limit (workers/music-voice/manifest.json, engine.max_seconds). */
export const SONG_UPLOAD_MAX_SECONDS = 600;
/** Shorter than this there is nothing to sing. */
export const SONG_UPLOAD_MIN_SECONDS = 3;
/** File types the worker reads. */
export const SONG_UPLOAD_TYPES = ['wav', 'flac', 'mp3', 'ogg'] as const;
/** What the result's licence says: the server cannot know who owns an uploaded song. */
export const SONG_UPLOAD_LICENSE = 'user upload';
export const SONG_UPLOAD_LICENSE_NOTE = 'Made from a song you uploaded. Its rights stay with whoever owns that recording: it is marked not for commercial use unless you said, when you uploaded it, that you may use it commercially.';

export interface SongUpload {
  blob: Blob;
  /** Length read from the headers; null when they could not be read. */
  seconds: number | null;
}

/** Decode and check an uploaded song (multipart file part, base64 or a data: URL). */
export function checkSongUpload(value: unknown): SongUpload {
  const blob = decodeBlob(value, { label: 'song', maxBytes: SONG_UPLOAD_MAX_BYTES, families: ['audio'] });
  const ext = blob.type?.ext ?? '';
  if (!(SONG_UPLOAD_TYPES as readonly string[]).includes(ext)) throw new ApiError(422, 'invalid_request', 'song must be a WAV, FLAC, MP3 or OGG file (convert M4A or other formats first)');
  const seconds = audioSeconds(blob.bytes, ext);
  if (seconds !== null) {
    if (seconds > SONG_UPLOAD_MAX_SECONDS + 0.5) throw new ApiError(422, 'invalid_request', `song is ${Math.round(seconds)} s long; at most ${SONG_UPLOAD_MAX_SECONDS} s (10 minutes) can be sung in another voice`);
    if (seconds < SONG_UPLOAD_MIN_SECONDS) throw new ApiError(422, 'invalid_request', `song is only ${seconds.toFixed(1)} s long; it needs at least ${SONG_UPLOAD_MIN_SECONDS} s`);
  }
  return { blob, seconds: seconds === null ? null : Math.round(seconds * 100) / 100 };
}

/** Length in seconds of a WAV, FLAC, OGG (Vorbis or Opus) or MP3 file, from its headers; null when unknown. */
export function audioSeconds(bytes: Buffer, ext: string): number | null {
  try {
    const value = ext === 'wav' ? wavSeconds(bytes) : ext === 'flac' ? flacSeconds(bytes) : ext === 'ogg' ? oggSeconds(bytes) : ext === 'mp3' ? mp3Seconds(bytes) : null;
    return value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

function wavSeconds(b: Buffer): number | null {
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= b.length) {
    const id = b.toString('latin1', offset, offset + 4);
    const size = b.readUInt32LE(offset + 4);
    if (id === 'fmt ' && offset + 20 <= b.length) byteRate = b.readUInt32LE(offset + 16);
    if (id === 'data') {
      if (!byteRate) return null;
      // A streamed WAV may say 0 or 0xFFFFFFFF: count what is there.
      const available = b.length - offset - 8;
      const data = size === 0 || size === 0xffffffff || size > available ? available : size;
      return data / byteRate;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

function flacSeconds(b: Buffer): number | null {
  // "fLaC", then the STREAMINFO block (header 4 bytes): sample rate 20 bits, channels 3, bits 5, total samples 36.
  if (b.length < 26 || (b[4]! & 0x7f) !== 0) return null;
  const rate = (b[18]! << 12) | (b[19]! << 4) | (b[20]! >> 4);
  const total = (b[21]! & 0x0f) * 2 ** 32 + b.readUInt32BE(22);
  return rate && total ? total / rate : null;
}

function oggSeconds(b: Buffer): number | null {
  // The first page holds the codec header; the last page's granule position is the sample count.
  const segments = b[26] ?? 0;
  const packet = 27 + segments;
  let rate = 0;
  let skip = 0;
  if (b.toString('latin1', packet + 1, packet + 7) === 'vorbis' && b[packet] === 1) rate = b.readUInt32LE(packet + 12);
  else if (b.toString('latin1', packet, packet + 8) === 'OpusHead') {
    rate = 48_000;
    skip = b.readUInt16LE(packet + 10);
  } else return null;
  if (!rate) return null;
  const last = b.lastIndexOf('OggS', b.length - 27, 'latin1');
  if (last < 0) return null;
  const granule = Number(b.readBigInt64LE(last + 6));
  return granule > skip ? (granule - skip) / rate : null;
}

const MP3_RATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_RATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MP3_SAMPLE_RATES = [44100, 48000, 32000];

function mp3Seconds(b: Buffer): number | null {
  let offset = 0;
  if (b.toString('latin1', 0, 3) === 'ID3' && b.length >= 10) {
    const size = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
    offset = 10 + size + (b[5]! & 0x10 ? 10 : 0);
  }
  // The first frame sync within 64 KiB of the tag.
  const end = Math.min(b.length - 4, offset + 65_536);
  while (offset < end && !(b[offset] === 0xff && (b[offset + 1]! & 0xe0) === 0xe0)) offset += 1;
  if (offset >= end) return null;
  const h1 = b[offset + 1]!;
  const h2 = b[offset + 2]!;
  const h3 = b[offset + 3]!;
  const version = (h1 >> 3) & 0x03; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
  const layer = (h1 >> 1) & 0x03; // 1 = layer III
  if (version === 1 || layer !== 1) return null;
  const mpeg1 = version === 3;
  const bitrate = (mpeg1 ? MP3_RATES_V1 : MP3_RATES_V2)[(h2 >> 4) & 0x0f] ?? 0;
  const base = MP3_SAMPLE_RATES[(h2 >> 2) & 0x03];
  if (!bitrate || !base) return null;
  const sampleRate = mpeg1 ? base : version === 2 ? base / 2 : base / 4;
  const samplesPerFrame = mpeg1 ? 1152 : 576;
  const mono = (h3 >> 6) === 3;
  // A Xing/Info or VBRI header in the first frame counts the frames (variable bit rate files).
  const xing = offset + 4 + (mpeg1 ? (mono ? 17 : 32) : (mono ? 9 : 17));
  const tag = b.toString('latin1', xing, xing + 4);
  if ((tag === 'Xing' || tag === 'Info') && b.readUInt32BE(xing + 4) & 1) return (b.readUInt32BE(xing + 8) * samplesPerFrame) / sampleRate;
  if (b.toString('latin1', offset + 36, offset + 40) === 'VBRI') return (b.readUInt32BE(offset + 36 + 14) * samplesPerFrame) / sampleRate;
  // Constant bit rate: the bytes after the tag at that rate (an ID3v1 tag at the end is 128 bytes; ignored).
  return ((b.length - offset) * 8) / (bitrate * 1000);
}
