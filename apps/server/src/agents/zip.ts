import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib';

/** A small ZIP writer (streaming) and reader (store and deflate, no ZIP64, no encryption): enough for project export and upload. */

export interface ZipInput {
  /** `/` separated, relative. A trailing `/` makes a directory entry. */
  path: string;
  data: Buffer;
  /** Epoch milliseconds. */
  mtimeMs?: number;
  mode?: number;
}

function dosTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/** Bit 3: CRC and sizes follow the data in a data descriptor (streamed entries). Bit 11: UTF-8 names. */
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const MAX_OFFSET = 0xfffffffe;

interface EntryHeader {
  name: Buffer;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressed: number;
  size: number;
}

function localHeader(h: EntryHeader): Buffer {
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(h.flags, 6);
  local.writeUInt16LE(h.method, 8);
  local.writeUInt16LE(h.time, 10);
  local.writeUInt16LE(h.date, 12);
  local.writeUInt32LE(h.crc, 14);
  local.writeUInt32LE(h.compressed, 18);
  local.writeUInt32LE(h.size, 22);
  local.writeUInt16LE(h.name.length, 26);
  local.writeUInt16LE(0, 28);
  return local;
}

function centralHeader(h: EntryHeader, isDir: boolean, fileMode: number | undefined, offset: number): Buffer {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE((3 << 8) | 20, 4); // made by: unix
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(h.flags, 8);
  header.writeUInt16LE(h.method, 10);
  header.writeUInt16LE(h.time, 12);
  header.writeUInt16LE(h.date, 14);
  header.writeUInt32LE(h.crc, 16);
  header.writeUInt32LE(h.compressed, 20);
  header.writeUInt32LE(h.size, 24);
  header.writeUInt16LE(h.name.length, 28);
  const mode = isDir ? 0o040755 : 0o100000 | ((fileMode ?? 0o644) & 0o777);
  header.writeUInt32LE(((mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
  header.writeUInt32LE(offset, 42);
  return header;
}

function endRecord(count: number, directoryLength: number, directoryOffset: number): Buffer {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directoryLength, 12);
  end.writeUInt32LE(directoryOffset, 16);
  return end;
}

/**
 * An archive built wholly in memory, with synchronous deflate. Only for small archives (tests, fixtures): responses
 * use {@link zipStream}, which never holds a whole file or the archive in memory and deflates off the main thread.
 */
export class ZipWriter {
  private readonly chunks: Buffer[] = [];
  private readonly central: Buffer[] = [];
  private offset = 0;
  private count = 0;

  add(entry: ZipInput): void {
    if (this.count >= 65_535) throw new Error('too many files for a zip archive');
    const name = Buffer.from(entry.path, 'utf8');
    const isDir = entry.path.endsWith('/');
    const raw = isDir ? Buffer.alloc(0) : entry.data;
    const deflated = raw.length > 0 ? deflateRawSync(raw, { level: 6 }) : raw;
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    if (raw.length > MAX_OFFSET || this.offset + body.length > MAX_OFFSET) throw new Error('the archive would be larger than 4 GB');
    const header: EntryHeader = { name, flags: FLAG_UTF8, method: useDeflate ? 8 : 0, ...dosTime(entry.mtimeMs ?? Date.now()), crc: crc32(raw), compressed: body.length, size: raw.length };
    this.chunks.push(localHeader(header), name, body);
    this.central.push(centralHeader(header, isDir, entry.mode, this.offset), name);
    this.offset += 30 + name.length + body.length;
    this.count += 1;
  }

  finish(): Buffer {
    const directory = Buffer.concat(this.central);
    return Buffer.concat([...this.chunks, directory, endRecord(this.count, directory.length, this.offset)]);
  }
}

/** Already-compressed formats: stored, not deflated again (saves CPU for nothing). */
const STORED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'mp4', 'webm', 'mov', 'mkv', 'mp3', 'ogg', 'opus', 'flac', 'm4a', 'aac', 'glb', 'zip', 'gz', 'xz', 'zst', 'bz2', '7z', 'gguf', 'safetensors']);

export function storedType(path: string): boolean {
  const dot = path.lastIndexOf('.');
  return dot > path.lastIndexOf('/') && STORED_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

export interface ZipStreamEntry {
  /** `/` separated, relative. A trailing `/` makes a directory entry. */
  path: string;
  /** Epoch milliseconds. */
  mtimeMs?: number;
  mode?: number;
  /**
   * The bytes: a buffer, or a function called when the entry's turn comes that opens the file (at most the bytes it
   * should contribute). `null` from the function leaves the entry out (the file went away meanwhile).
   */
  data?: Buffer | (() => Promise<Readable | null>);
}

/**
 * A zip archive as a stream: each entry is written as it is read (local header, data, data descriptor), deflated by
 * `zlib`'s thread pool, then the central directory at the end. Memory stays at a few chunks whatever the sizes; the
 * caller bounds the total before it starts. Already-compressed types are stored. No ZIP64: past 4 GB it fails.
 */
export function zipStream(entries: Iterable<ZipStreamEntry> | AsyncIterable<ZipStreamEntry>): Readable {
  return Readable.from(zipChunks(entries), { objectMode: false });
}

/** The whole archive of {@link zipStream} in one buffer (tests and small archives). */
export async function zipBuffer(entries: Iterable<ZipStreamEntry> | AsyncIterable<ZipStreamEntry>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of zipStream(entries)) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** A file's bytes as a stream: the first `size` bytes of an open handle, which the stream closes. */
export function handleSource(handle: FileHandle, size: number): Readable {
  if (size <= 0) {
    void handle.close().catch(() => undefined);
    return Readable.from([]);
  }
  return handle.createReadStream({ start: 0, end: size - 1, autoClose: true });
}

async function* zipChunks(entries: Iterable<ZipStreamEntry> | AsyncIterable<ZipStreamEntry>): AsyncGenerator<Buffer> {
  const central: Buffer[] = [];
  let offset = 0;
  let count = 0;
  for await (const entry of entries) {
    if (count >= 65_535) throw new Error('too many files for a zip archive');
    const isDir = entry.path.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : (entry.data ?? Buffer.alloc(0));
    const source: Readable | Buffer | null = typeof data === 'function' ? await data() : data;
    if (source === null) continue;
    const name = Buffer.from(entry.path, 'utf8');
    const method = isDir || storedType(entry.path) || (Buffer.isBuffer(source) && source.length === 0) ? 0 : 8;
    const header: EntryHeader = { name, flags: FLAG_UTF8 | FLAG_DESCRIPTOR, method, ...dosTime(entry.mtimeMs ?? Date.now()), crc: 0, compressed: 0, size: 0 };
    const start = offset;
    yield localHeader(header);
    yield name;
    offset += 30 + name.length;
    const input: Iterable<Buffer> | AsyncIterable<Buffer> = Buffer.isBuffer(source) ? [source] : (source as AsyncIterable<Buffer>);
    let crc = 0;
    let size = 0;
    let compressed = 0;
    const counted = async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of input) {
        crc = crc32(chunk, crc);
        size += chunk.length;
        if (size > MAX_OFFSET) throw new Error('a file is larger than 4 GB');
        yield chunk;
      }
    };
    const deflate = method === 8 ? createDeflateRaw({ level: 6 }) : null;
    try {
      if (deflate) {
        const feeding = pipeline(Readable.from(counted()), deflate).catch((error: unknown) => {
          deflate.destroy(error as Error);
        });
        for await (const out of deflate) {
          compressed += (out as Buffer).length;
          if (offset + compressed > MAX_OFFSET) throw new Error('the archive would be larger than 4 GB');
          yield out as Buffer;
        }
        await feeding;
      } else {
        for await (const chunk of counted()) {
          compressed += chunk.length;
          if (offset + compressed > MAX_OFFSET) throw new Error('the archive would be larger than 4 GB');
          yield chunk;
        }
      }
    } finally {
      deflate?.destroy();
      if (!Buffer.isBuffer(source)) (source as Readable).destroy();
    }
    offset += compressed;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressed, 8);
    descriptor.writeUInt32LE(size, 12);
    yield descriptor;
    offset += 16;
    central.push(centralHeader({ ...header, crc: crc >>> 0, compressed, size }, isDir, entry.mode, start), name);
    count += 1;
  }
  const directory = Buffer.concat(central);
  if (offset + directory.length > MAX_OFFSET) throw new Error('the archive would be larger than 4 GB');
  yield directory;
  yield endRecord(count, directory.length, offset);
}

export interface ZipEntry {
  path: string;
  directory: boolean;
  /** Not a regular file or directory (symbolic link, device): never extracted. */
  special: boolean;
  size: number;
  mode: number;
  read(): Buffer;
}

export class ZipError extends Error {}

/**
 * Entries of an archive, in directory order. Sizes come from the central directory and are enforced while
 * inflating, so a lying header cannot expand past `maxEntryBytes` (zip bombs).
 */
export function readZip(archive: Buffer, limits: { maxEntries: number; maxEntryBytes: number }): ZipEntry[] {
  let end = -1;
  for (let i = archive.length - 22; i >= Math.max(0, archive.length - 22 - 65_535); i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new ZipError('not a zip archive');
  const count = archive.readUInt16LE(end + 10);
  const dirOffset = archive.readUInt32LE(end + 16);
  if (count === 0xffff || dirOffset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
  if (count > limits.maxEntries) throw new ZipError(`the archive has ${count} entries; the limit is ${limits.maxEntries}`);
  const entries: ZipEntry[] = [];
  let at = dirOffset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > archive.length || archive.readUInt32LE(at) !== 0x02014b50) throw new ZipError('the archive directory is damaged');
    const madeBy = archive.readUInt16LE(at + 4) >> 8;
    const flags = archive.readUInt16LE(at + 8);
    const method = archive.readUInt16LE(at + 10);
    const compressed = archive.readUInt32LE(at + 20);
    const size = archive.readUInt32LE(at + 24);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const external = archive.readUInt32LE(at + 38);
    const localOffset = archive.readUInt32LE(at + 42);
    const path = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 0x1) throw new ZipError('encrypted archives are not supported');
    if (compressed === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
    const unixMode = madeBy === 3 ? external >>> 16 : 0;
    const type = unixMode & 0o170000;
    const directory = path.endsWith('/') || type === 0o040000;
    const special = type !== 0 && type !== 0o100000 && type !== 0o040000;
    entries.push({
      path,
      directory,
      special,
      size,
      mode: unixMode & 0o777,
      read: () => {
        if (size > limits.maxEntryBytes) throw new ZipError(`${path} is ${size} bytes; the limit is ${limits.maxEntryBytes}`);
        if (localOffset + 30 > archive.length || archive.readUInt32LE(localOffset) !== 0x04034b50) throw new ZipError(`${path}: damaged entry`);
        const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
        const body = archive.subarray(start, start + compressed);
        if (body.length !== compressed) throw new ZipError(`${path}: truncated entry`);
        // The size the limits were checked against must be the size of what is returned.
        if (method === 0) {
          if (compressed !== size) throw new ZipError(`${path}: stored entry is ${compressed} bytes but says ${size}`);
          return Buffer.from(body);
        }
        if (method !== 8) throw new ZipError(`${path}: unsupported compression method ${method}`);
        let out: Buffer;
        try {
          out = inflateRawSync(body, { maxOutputLength: Math.max(1, Math.min(limits.maxEntryBytes, size)) });
        } catch {
          throw new ZipError(`${path}: could not be decompressed (or is larger than it says)`);
        }
        if (out.length !== size) throw new ZipError(`${path}: decompressed to ${out.length} bytes but says ${size}`);
        return out;
      },
    });
  }
  return entries;
}

/**
 * One archive at a time per caller (per route): building one costs a request's worth of disk reads and deflate, and a
 * few parallel ones from one key would starve everyone else. `take` returns the release, or null when one is running.
 */
export class ArchiveSlots {
  private readonly busy = new Set<string>();

  take(actor: string): (() => void) | null {
    if (this.busy.has(actor)) return null;
    this.busy.add(actor);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.busy.delete(actor);
    };
  }
}
