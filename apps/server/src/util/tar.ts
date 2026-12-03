/** Minimal ustar writer and reader for backup archives: regular files only, names up to 100 bytes. */

export interface TarEntry {
  name: string;
  data: Buffer;
  mode?: number;
}

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

function header(entry: TarEntry): Buffer {
  const name = Buffer.from(entry.name, 'utf8');
  if (name.length > 100) throw new Error(`tar entry name too long: ${entry.name}`);
  const block = Buffer.alloc(512);
  name.copy(block, 0);
  block.write(octal(entry.mode ?? 0o600, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii');
  block.write(octal(0, 8), 116, 'ascii');
  block.write(octal(entry.data.length, 12), 124, 'ascii');
  block.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  block.write('        ', 148, 'ascii');
  block.write('0', 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return block;
}

export function packTar(entries: TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(header(entry), entry.data);
    const pad = (512 - (entry.data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

export function unpackTar(archive: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) break;
    const nameEnd = block.indexOf(0);
    const name = block.subarray(0, Math.min(nameEnd < 0 ? 100 : nameEnd, 100)).toString('utf8');
    const size = parseInt(block.subarray(124, 136).toString('ascii').replace(/[\0 ]/g, ''), 8);
    const type = String.fromCharCode(block[156] as number);
    if (!Number.isFinite(size) || size < 0) throw new Error('corrupt tar header');
    offset += 512;
    if (offset + size > archive.length) throw new Error('truncated tar archive');
    if (type === '0' || type === '\0') entries.push({ name, data: Buffer.from(archive.subarray(offset, offset + size)) });
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

// ---- streaming: archives larger than memory (backups with projects and the metrics database) ----

/** A file to put into a streamed archive: bytes in memory, or a file on disk read as the archive is produced. */
export type TarSource = { name: string; mode?: number; data: Buffer } | { name: string; mode?: number; file: string; size: number } | { name: string; mode?: number; directory: true };

function streamHeader(name: string, size: number, mode: number, type: '0' | '5' | 'x'): Buffer {
  const block = Buffer.alloc(512);
  Buffer.from(name, 'utf8').copy(block, 0, 0, 100);
  block.write(octal(mode, 8), 100, 'ascii');
  block.write(octal(0, 8), 108, 'ascii');
  block.write(octal(0, 8), 116, 'ascii');
  block.write(octal(size, 12), 124, 'ascii');
  block.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  block.write('        ', 148, 'ascii');
  block.write(type, 156, 'ascii');
  block.write('ustar\0', 257, 'ascii');
  block.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
  return block;
}

const padding = (size: number): Buffer => Buffer.alloc((512 - (size % 512)) % 512);

/** A PAX extended header carrying the real path of the next entry (names over 100 bytes). */
function paxPath(name: string): Buffer[] {
  const body = ` path=${name}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${length}${body}`) !== length) length += 1;
  const record = Buffer.from(`${length}${body}`, 'utf8');
  return [streamHeader('PaxHeader', record.length, 0o600, 'x'), record, padding(record.length)];
}

/**
 * A tar archive as a stream of chunks. Files on disk are read while the archive is produced and are written with
 * exactly the size announced: a file that shrank meanwhile is padded with zeros, one that grew is cut, so a live
 * directory can be archived without corrupting the stream. Names of any length (PAX headers).
 */
export async function* tarChunks(sources: Iterable<TarSource> | AsyncIterable<TarSource>, open: (file: string) => AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  for await (const source of sources) {
    const directory = 'directory' in source;
    const name = directory && !source.name.endsWith('/') ? `${source.name}/` : source.name;
    if (Buffer.byteLength(name) > 100) yield* paxPath(name);
    if (directory) {
      yield streamHeader(name, 0, source.mode ?? 0o700, '5');
      continue;
    }
    if ('data' in source) {
      yield streamHeader(name, source.data.length, source.mode ?? 0o600, '0');
      yield source.data;
      yield padding(source.data.length);
      continue;
    }
    yield streamHeader(name, source.size, source.mode ?? 0o600, '0');
    let sent = 0;
    try {
      for await (const chunk of open(source.file)) {
        const take = Math.min(chunk.length, source.size - sent);
        if (take > 0) yield take === chunk.length ? chunk : chunk.subarray(0, take);
        sent += take;
        if (sent >= source.size) break;
      }
    } catch {
      // The file vanished or became unreadable: its announced bytes are filled with zeros below.
    }
    for (let missing = source.size - sent; missing > 0; ) {
      const zeros = Buffer.alloc(Math.min(missing, 65536));
      yield zeros;
      missing -= zeros.length;
    }
    yield padding(source.size);
  }
  yield Buffer.alloc(1024);
}

export interface TarStreamEntry {
  name: string;
  size: number;
  mode: number;
  type: 'file' | 'directory' | 'other';
}

/** Where the bytes of one entry go. `write` may be async (back-pressure); `end` is called after the last byte. */
export interface TarSink {
  write(chunk: Buffer): void | Promise<void>;
  end(): void | Promise<void>;
}

/**
 * Read a tar stream entry by entry without holding it in memory. `onEntry` decides per entry: return a sink to
 * receive its bytes, or null to skip it. PAX and GNU long names are understood; links and devices are reported as
 * `other` and never followed. Throws on a corrupt or truncated archive.
 */
export async function readTarStream(source: AsyncIterable<Buffer>, onEntry: (entry: TarStreamEntry) => TarSink | null | Promise<TarSink | null>): Promise<void> {
  let pending: Buffer = Buffer.alloc(0);
  let state: 'header' | 'data' | 'meta' = 'header';
  let remaining = 0;
  let pad = 0;
  let sink: TarSink | null = null;
  let meta: Buffer[] = [];
  let metaType = '';
  let longName: string | null = null;
  let ended = false;

  const finishData = async (): Promise<void> => {
    if (state === 'data') await sink?.end();
    else {
      const buffer = Buffer.concat(meta);
      if (metaType === 'L') longName = buffer.toString('utf8').replace(/\0+$/, '');
      else if (metaType === 'x') {
        // PAX records: "<length> <key>=<value>\n", the length counting the whole record in bytes.
        for (let offset = 0; offset < buffer.length; ) {
          const space = buffer.indexOf(0x20, offset);
          const length = space < 0 ? NaN : Number(buffer.subarray(offset, space).toString('ascii'));
          if (!Number.isInteger(length) || length <= 0) break;
          const body = buffer.subarray(space + 1, offset + length).toString('utf8').replace(/\n$/, '');
          if (body.startsWith('path=')) longName = body.slice(5);
          offset += length;
        }
      }
      meta = [];
    }
    sink = null;
    state = 'header';
  };

  const onHeader = async (block: Buffer): Promise<void> => {
    if (block.every((byte) => byte === 0)) {
      ended = true;
      return;
    }
    const field = (start: number, length: number): string => {
      const raw = block.subarray(start, start + length);
      const end = raw.indexOf(0);
      return raw.subarray(0, end < 0 ? length : end).toString('utf8');
    };
    const size = parseInt(field(124, 12).trim() || '0', 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('corrupt tar header');
    const stored = parseInt(field(148, 8).trim() || '0', 8);
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += index >= 148 && index < 156 ? 32 : (block[index] as number);
    if (sum !== stored) throw new Error('corrupt tar header (checksum)');
    const flag = String.fromCharCode(block[156] as number);
    remaining = size;
    pad = (512 - (size % 512)) % 512;
    if (flag === 'x' || flag === 'L' || flag === 'g') {
      if (size > 1024 * 1024) throw new Error('corrupt tar header (extended header too large)');
      state = 'meta';
      metaType = flag;
      meta = [];
    } else {
      const prefix = field(345, 155);
      const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      longName = null;
      const type = flag === '0' || flag === '\0' ? (name.endsWith('/') ? 'directory' : 'file') : flag === '5' ? 'directory' : 'other';
      state = 'data';
      sink = await onEntry({ name, size, mode: parseInt(field(100, 8).trim() || '0', 8) & 0o777, type });
    }
    if (remaining === 0 && pad === 0) await finishData();
  };

  for await (const chunk of source) {
    if (ended) continue;
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    for (;;) {
      if (ended) break;
      if (state === 'header') {
        if (pending.length < 512) break;
        const block = pending.subarray(0, 512);
        pending = pending.subarray(512);
        await onHeader(block);
        continue;
      }
      if (remaining > 0) {
        if (pending.length === 0) break;
        const take = pending.subarray(0, Math.min(pending.length, remaining));
        pending = pending.subarray(take.length);
        remaining -= take.length;
        if (state === 'meta') meta.push(Buffer.from(take));
        else if (sink) await (sink as TarSink).write(take);
        continue;
      }
      if (pending.length < pad) break;
      pending = pending.subarray(pad);
      pad = 0;
      await finishData();
    }
  }
  if (!ended && (state !== 'header' || pending.length > 0)) throw new Error('truncated tar archive');
}
