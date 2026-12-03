import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ApiError } from '../http/errors.js';

/** What the first bytes of an upload say it is. The declared type and file name are never trusted. */
export interface Sniffed {
  mime: string;
  ext: string;
  family: 'image' | 'video' | 'audio';
}

const ascii = (bytes: Buffer, start: number, end: number): string => bytes.subarray(start, end).toString('latin1');

export function sniff(bytes: Buffer): Sniffed | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x89 && ascii(bytes, 1, 4) === 'PNG') return { mime: 'image/png', ext: 'png', family: 'image' };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg', family: 'image' };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return { mime: 'image/webp', ext: 'webp', family: 'image' };
  if (ascii(bytes, 0, 4) === 'GIF8') return { mime: 'image/gif', ext: 'gif', family: 'image' };
  if (ascii(bytes, 0, 2) === 'BM') return { mime: 'image/bmp', ext: 'bmp', family: 'image' };
  if (ascii(bytes, 0, 4) === 'II*\0' || ascii(bytes, 0, 4) === 'MM\0*') return { mime: 'image/tiff', ext: 'tiff', family: 'image' };
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WAVE') return { mime: 'audio/wav', ext: 'wav', family: 'audio' };
  if (ascii(bytes, 0, 4) === 'fLaC') return { mime: 'audio/flac', ext: 'flac', family: 'audio' };
  if (ascii(bytes, 0, 4) === 'OggS') return { mime: 'audio/ogg', ext: 'ogg', family: 'audio' };
  if (isAdts(bytes)) return { mime: 'audio/aac', ext: 'aac', family: 'audio' };
  if (isMp3(bytes)) return { mime: 'audio/mpeg', ext: 'mp3', family: 'audio' };
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (brand.startsWith('qt')) return { mime: 'video/quicktime', ext: 'mov', family: 'video' };
    if (brand === 'M4A ') return { mime: 'audio/mp4', ext: 'm4a', family: 'audio' };
    return { mime: 'video/mp4', ext: 'mp4', family: 'video' };
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    const head = bytes.subarray(0, 64).toString('latin1');
    return head.includes('webm') ? { mime: 'video/webm', ext: 'webm', family: 'video' } : { mime: 'video/x-matroska', ext: 'mkv', family: 'video' };
  }
  return null;
}

/** Raw AAC in ADTS frames: sync word 0xFFF, layer 00. */
function isAdts(bytes: Buffer): boolean {
  return bytes.length >= 7 && bytes[0] === 0xff && ((bytes[1] as number) & 0xf6) === 0xf0;
}

const MPEG_BITRATES: Record<string, number[]> = {
  // `${mpeg1}${layer}` -> kbit/s by index
  true1: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  true2: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  true3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  false1: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  false2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  false3: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MPEG_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/** Length of the MPEG audio frame whose header is at `offset`: 0 for a valid free-format header, null when invalid. */
export function mpegFrameLength(bytes: Buffer, offset: number): number | null {
  if (offset + 4 > bytes.length) return null;
  const b1 = bytes[offset + 1] as number;
  const b2 = bytes[offset + 2] as number;
  if (bytes[offset] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;
  const version = (b1 >> 3) & 3;
  const layerBits = (b1 >> 1) & 3;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (version === 1 || layerBits === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const layer = 4 - layerBits;
  const mpeg1 = version === 3;
  const bitrate = (MPEG_BITRATES[`${mpeg1}${layer}`] as number[])[bitrateIndex] as number * 1000;
  const rate = (MPEG_RATES[version] as number[])[rateIndex] as number;
  const padding = (b2 >> 1) & 1;
  if (bitrate === 0) return 0;
  if (layer === 1) return (Math.floor((12 * bitrate) / rate) + padding) * 4;
  if (layer === 3 && !mpeg1) return Math.floor((72 * bitrate) / rate) + padding;
  return Math.floor((144 * bitrate) / rate) + padding;
}

/**
 * An MPEG audio stream: optional ID3v2 tag(s), then a valid frame header. "ID3" alone is not enough: anything (a DASH
 * manifest, say) can follow a tag, and ffmpeg's probe would then pick the demuxer from what follows.
 */
export function isMp3(bytes: Buffer): boolean {
  let offset = 0;
  while (offset + 10 <= bytes.length && ascii(bytes, offset, offset + 3) === 'ID3') {
    let size = 0;
    for (let index = offset + 6; index < offset + 10; index += 1) {
      const byte = bytes[index] as number;
      if (byte & 0x80) return false;
      size = size * 128 + byte;
    }
    offset += 10 + size + (((bytes[offset + 5] as number) & 0x10) !== 0 ? 10 : 0);
  }
  // Some encoders pad after the tag.
  const limit = Math.min(bytes.length, offset + 4096);
  while (offset < limit && bytes[offset] === 0) offset += 1;
  return mpegFrameLength(bytes, offset) !== null;
}

/**
 * The ffmpeg demuxer for a sniffed upload: passed as `-f` so ffmpeg never probes user data (its probe would follow a
 * DASH or HLS playlist and fetch the URLs inside).
 */
export function demuxerFor(type: Sniffed): string {
  switch (type.ext) {
    case 'png':
      return 'png_pipe';
    case 'jpg':
      return 'jpeg_pipe';
    case 'webp':
      return 'webp_pipe';
    case 'gif':
      return 'gif';
    case 'bmp':
      return 'bmp_pipe';
    case 'tiff':
      return 'tiff_pipe';
    case 'wav':
      return 'wav';
    case 'flac':
      return 'flac';
    case 'ogg':
      return 'ogg';
    case 'mp3':
      return 'mp3';
    case 'aac':
      return 'aac';
    case 'webm':
    case 'mkv':
      return 'matroska';
    default:
      // mp4, m4a, mov
      return 'mov';
  }
}

/** `['-f', <demuxer>]` for bytes of one of `families`, or null when they are not such a file. */
export function ffmpegInputFormat(bytes: Buffer, families: Sniffed['family'][] = ['audio', 'video']): string[] | null {
  const type = sniff(bytes);
  if (!type || !families.includes(type.family)) return null;
  return ['-f', demuxerFor(type)];
}

/** Width and height from the header of a PNG, JPEG, GIF, BMP or WebP; null when they cannot be read cheaply. */
export function imageSize(bytes: Buffer): { width: number; height: number } | null {
  const kind = sniff(bytes);
  if (!kind || kind.family !== 'image') return null;
  try {
    if (kind.ext === 'png') return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    if (kind.ext === 'gif') return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    if (kind.ext === 'bmp') return { width: bytes.readInt32LE(18), height: Math.abs(bytes.readInt32LE(22)) };
    if (kind.ext === 'webp') {
      const format = ascii(bytes, 12, 16);
      if (format === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      if (format === 'VP8L') {
        const bits = bytes.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (format === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      return null;
    }
    if (kind.ext === 'tiff') {
      // The first IFD's ImageWidth (256) and ImageLength (257), SHORT or LONG.
      const le = bytes[0] === 0x49;
      const u16 = (at: number): number => (le ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at));
      const u32 = (at: number): number => (le ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at));
      const ifd = u32(4);
      const count = u16(ifd);
      let width = 0;
      let height = 0;
      for (let i = 0; i < count && i < 512; i += 1) {
        const entry = ifd + 2 + i * 12;
        const tag = u16(entry);
        if (tag !== 256 && tag !== 257) continue;
        const value = u16(entry + 2) === 3 ? u16(entry + 8) : u32(entry + 8);
        if (tag === 256) width = value;
        else height = value;
      }
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (kind.ext === 'jpg') {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) return null;
        const marker = bytes[offset + 1] as number;
        // Fill bytes (0xFF 0xFF ...) and markers without a length (TEM, RST0-7) are stepped over.
        if (marker === 0xff) {
          offset += 1;
          continue;
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
        }
        offset += 2 + length;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export interface BlobRules {
  /** Name used in messages: "Image 2", "reference image 1". */
  label: string;
  maxBytes: number;
  families?: Sniffed['family'][];
  /** Smallest and largest side, in pixels (images whose header can be read). */
  minSide?: number;
  maxSide?: number;
  /** Status for an oversized blob (legacy services differ: 413 or 422). */
  tooLargeStatus?: number;
  /** Raw PCM and other headerless data: skip type sniffing. */
  raw?: boolean;
}

export interface Blob {
  bytes: Buffer;
  type: Sniffed | null;
  size: { width: number; height: number } | null;
}

const megabytes = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))} MB`;

/** Decode a base64 string or `data:` URL (what the legacy public APIs accepted), `{base64}`, or raw bytes, and check it. */
export function decodeBlob(value: unknown, rules: BlobRules): Blob {
  let bytes: Buffer;
  if (Buffer.isBuffer(value)) bytes = value;
  else {
    let text = typeof value === 'string' ? value : typeof (value as { base64?: unknown } | null)?.base64 === 'string' ? (value as { base64: string }).base64 : null;
    if (text === null) throw new ApiError(422, 'invalid_request', `${rules.label} must be base64 or a data: URL`);
    const comma = text.startsWith('data:') ? text.indexOf(',') : -1;
    if (text.startsWith('data:')) {
      if (comma < 0 || !/;base64$/i.test(text.slice(0, comma))) throw new ApiError(422, 'invalid_request', `${rules.label} is not valid base64`);
      text = text.slice(comma + 1);
    }
    text = text.replace(/\s+/g, '');
    if (text.length === 0 || !/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) throw new ApiError(422, 'invalid_request', `${rules.label} is not valid base64`);
    // Refuse before allocating: 4 base64 characters are 3 bytes.
    if (text.length * 0.75 > rules.maxBytes + 3) throw tooLarge(rules);
    bytes = Buffer.from(text, 'base64');
  }
  if (bytes.length === 0) throw new ApiError(422, 'invalid_request', `${rules.label} is empty`);
  if (bytes.length > rules.maxBytes) throw tooLarge(rules);
  if (rules.raw) return { bytes, type: null, size: null };
  const type = sniff(bytes);
  const families = rules.families ?? ['image'];
  if (!type || !families.includes(type.family)) {
    throw new ApiError(422, 'invalid_request', `${rules.label} is not a readable ${families.join(' or ')}${families.includes('image') ? ' (PNG, JPEG, WebP, BMP, GIF or TIFF)' : ''}`);
  }
  const size = type.family === 'image' ? imageSize(bytes) : null;
  // A side limit holds only if the header can be read: a picture whose size cannot be read is refused, not let by.
  if (type.family === 'image' && !size && (rules.maxSide !== undefined || rules.minSide !== undefined)) {
    throw new ApiError(422, 'invalid_request', `${rules.label}: the size of this picture could not be read`);
  }
  if (size) {
    const short = Math.min(size.width, size.height);
    const long = Math.max(size.width, size.height);
    if (rules.minSide !== undefined && short < rules.minSide) throw new ApiError(422, 'invalid_request', `${rules.label} is too small (min ${rules.minSide} px)`);
    if (rules.maxSide !== undefined && long > rules.maxSide) throw new ApiError(422, 'invalid_request', `${rules.label} is too large (max ${rules.maxSide} px per side)`);
  }
  return { bytes, type, size };
}

function tooLarge(rules: BlobRules): ApiError {
  const status = rules.tooLargeStatus ?? 413;
  return new ApiError(status, status === 413 ? 'payload_too_large' : 'invalid_request', `${rules.label} is larger than ${megabytes(rules.maxBytes)}`);
}

/** Store a decoded upload under the job directory and return the `{path}` blob reference the worker takes. */
export function storeBlob(dir: string, name: string, blob: Blob): { path: string } {
  const file = join(dir, blob.type ? `${name}.${blob.type.ext}` : name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, blob.bytes, { mode: 0o640 });
  return { path: file };
}

export interface MultipartFile {
  field: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export interface Multipart {
  fields: Record<string, string>;
  files: MultipartFile[];
}

/** Parse a `multipart/form-data` body that arrived as one Buffer (the route's body limit bounds its size). */
export function parseMultipart(body: Buffer, contentType: string): Multipart {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) throw new ApiError(400, 'invalid_request', 'multipart body without a boundary');
  const delimiter = Buffer.from(`--${boundary}`);
  const out: Multipart = { fields: {}, files: [] };
  let position = body.indexOf(delimiter);
  while (position >= 0) {
    const start = position + delimiter.length;
    if (body.subarray(start, start + 2).toString('latin1') === '--') break;
    const next = body.indexOf(delimiter, start);
    if (next < 0) break;
    // Part: CRLF, headers, CRLF CRLF, content, CRLF.
    const headerEnd = body.indexOf('\r\n\r\n', start);
    if (headerEnd < 0 || headerEnd > next) throw new ApiError(400, 'invalid_request', 'malformed multipart body');
    const headers = body.subarray(start, headerEnd).toString('utf8');
    const content = body.subarray(headerEnd + 4, Math.max(headerEnd + 4, next - 2));
    const disposition = /content-disposition:\s*form-data;([^\r\n]*)/i.exec(headers)?.[1] ?? '';
    const name = /\bname="([^"]*)"/i.exec(disposition)?.[1];
    const filename = /\bfilename="([^"]*)"/i.exec(disposition)?.[1];
    if (name !== undefined) {
      // A view of the body, not a copy: an upload is held in memory once.
      if (filename !== undefined) out.files.push({ field: name, filename, contentType: /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1]?.trim() ?? 'application/octet-stream', bytes: content });
      else out.fields[name] = content.toString('utf8');
    }
    position = next;
  }
  return out;
}

/**
 * A request body as an object, whatever it was sent as: JSON, or multipart, where file parts become Buffers (a field
 * named `x[]` or repeated collects into an array) and text parts that look like JSON are parsed.
 */
export function bodyObject(body: unknown, contentType: string | undefined): Record<string, unknown> {
  if (Buffer.isBuffer(body)) {
    if (!/^multipart\/form-data/i.test(contentType ?? '')) throw new ApiError(415, 'invalid_request', 'send application/json or multipart/form-data');
    const parts = parseMultipart(body, contentType ?? '');
    const out: Record<string, unknown> = {};
    for (const [name, text] of Object.entries(parts.fields)) {
      let value: unknown = text;
      if (/^(\[|\{|-?\d+(\.\d+)?$|true$|false$|null$)/.test(text.trim())) {
        try {
          value = JSON.parse(text);
        } catch {
          value = text;
        }
      }
      out[name] = value;
    }
    for (const file of parts.files) {
      const name = file.field.replace(/\[\]$/, '');
      const existing = out[name];
      if (file.field.endsWith('[]') || existing !== undefined) out[name] = [...(Array.isArray(existing) ? existing : existing === undefined ? [] : [existing]), file.bytes];
      else out[name] = file.bytes;
    }
    return out;
  }
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid_request', 'send a JSON object');
  return body as Record<string, unknown>;
}
