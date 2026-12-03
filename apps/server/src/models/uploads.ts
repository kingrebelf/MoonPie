import { createHash, type Hash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, truncateSync, writeSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ModelUploadCreateSchema, type ModelUpload, type ModelUploadCreate, type Settings } from '@moonpie/shared';
import type { Logger } from 'pino';
import { ApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, writeFileAtomic } from '../util/misc.js';
import { GgufError, isGgufMagic, readGgufFile, summarizeGguf } from './gguf.js';
import { metaOf } from './meta.js';

export interface UploadHooks {
  /** Free bytes on the disk holding `dir`. */
  freeBytes?: (dir: string) => number;
}

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,190}\.gguf$/;
/** Where partial uploads live, inside the models directory (hidden: the library's browser skips it). */
export const UPLOAD_DIR = '.uploads';
const ID = /^up_[a-z0-9]{12}$/;
const FINISHED_KEPT = 30;

interface Upload {
  view: ModelUpload;
  overwrite: boolean;
  /** The hash of the bytes so far, while it is known in memory (it is rebuilt from the part file after a restart). */
  hash: Hash | null;
  hashedTo: number;
  busy: boolean;
}

function defaultFree(dir: string): number {
  const stat = statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

/**
 * Resumable chunked uploads of GGUF files from the browser into `models/llm/` (`/api/models/uploads*`).
 *
 * - `create` checks the name, the size cap (`settings.models.upload_max_bytes`) and the disk (size + reserve), and
 *   returns an id and the chunk size. Nothing is written yet.
 * - `put(id, offset, bytes)` appends one chunk. `offset` must be what the server has (`received`): a client that
 *   lost track asks `GET` and goes on from there, so a reload of the page, a dropped connection or a server restart
 *   only costs the chunk that was in flight. A chunk is written whole or not at all (the request body is complete
 *   before the handler runs); the record is written after the bytes, and on start the part file is cut back to the
 *   recorded length.
 * - The first chunk must start with the GGUF magic. sha256 is computed while the chunks arrive (after a restart it is
 *   rebuilt once from the part file). When the last byte is in, the header is read: a file that is not a valid
 *   GGUF is removed; a good one is renamed into `models/llm/` (refusing to replace a file unless `overwrite`).
 * - Partial files and their records are in `models/llm/.uploads/`: `<id>.part` and `<id>.json`.
 */
export class ModelUploads {
  private readonly uploads = new Map<string, Upload>();

  constructor(
    private readonly modelsDir: string,
    private readonly settings: () => Settings['models'],
    private readonly log: Logger,
    private readonly hooks: UploadHooks = {},
  ) {
    this.load();
  }

  private llmDir(): string {
    return join(this.modelsDir, 'llm');
  }

  private dir(): string {
    return join(this.llmDir(), UPLOAD_DIR);
  }

  private part(id: string): string {
    return join(this.dir(), `${id}.part`);
  }

  private record(id: string): string {
    return join(this.dir(), `${id}.json`);
  }

  chunkBytes(): number {
    return this.settings().upload_chunk_bytes;
  }

  private persist(upload: Upload): void {
    try {
      writeFileAtomic(this.record(upload.view.id), JSON.stringify({ version: 1, view: upload.view, overwrite: upload.overwrite }), 0o600);
    } catch (error) {
      this.log.warn({ upload: upload.view.id, error: errorMessage(error) }, 'could not save an upload record; it will not survive a restart');
    }
  }

  /** Pick up what a previous run left: every record, its part file cut back to the recorded length. */
  private load(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir());
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!ID.test(id)) continue;
      try {
        const stored = JSON.parse(readFileSync(this.record(id), 'utf8')) as unknown;
        if (!isRecord(stored) || !isRecord(stored.view)) continue;
        const view = stored.view as unknown as ModelUpload;
        if (view.id !== id || !FILE_NAME.test(view.filename)) continue;
        if (view.state === 'receiving' || view.state === 'verifying') {
          let have = 0;
          try {
            have = statSync(this.part(id)).size;
          } catch {
            have = 0;
          }
          const received = Math.min(view.received, have);
          if (have > received) truncateSync(this.part(id), received);
          view.received = received;
          // A verification the server did not finish is done again when the client sends its (empty) last call.
          view.state = 'receiving';
          view.sha256 = null;
        }
        view.chunk_bytes = this.chunkBytes();
        this.uploads.set(id, { view, overwrite: stored.overwrite === true, hash: null, hashedTo: 0, busy: false });
      } catch {
        continue;
      }
    }
  }

  list(): ModelUpload[] {
    return [...this.uploads.values()].map((u) => ({ ...u.view, chunk_bytes: this.chunkBytes() })).sort((a, b) => b.created_at - a.created_at);
  }

  get(id: string): ModelUpload | null {
    const upload = this.uploads.get(id);
    return upload ? { ...upload.view, chunk_bytes: this.chunkBytes() } : null;
  }

  private free(): number {
    return (this.hooks.freeBytes ?? defaultFree)(this.llmDir());
  }

  create(input: ModelUploadCreate, actor: string): ModelUpload {
    const parsed = ModelUploadCreateSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'invalid_request', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`);
    }
    const body = parsed.data;
    if (!FILE_NAME.test(body.filename) || body.filename.includes('..') || basename(body.filename) !== body.filename) {
      throw new ApiError(400, 'invalid_request', 'filename: use letters, digits, dot, dash and underscore, ending in .gguf (no folders)');
    }
    const max = this.settings().upload_max_bytes;
    if (body.size > max) throw new ApiError(413, 'payload_too_large', `the file is ${body.size} bytes; uploads may be at most ${max} bytes (settings.models.upload_max_bytes)`);
    const target = join(this.llmDir(), body.filename);
    if (existsSync(target) && !body.overwrite) throw new ApiError(409, 'conflict', `${body.filename} already exists in models/llm; send overwrite: true to replace it`);
    for (const other of this.uploads.values()) {
      if (other.view.filename === body.filename && (other.view.state === 'receiving' || other.view.state === 'verifying')) {
        throw new ApiError(409, 'conflict', `${body.filename} is already being uploaded (${other.view.id}); resume that one or cancel it`);
      }
    }
    mkdirSync(this.dir(), { recursive: true, mode: 0o750 });
    const reserve = this.settings().disk_reserve_mb * 1024 * 1024;
    const pending = [...this.uploads.values()].filter((u) => u.view.state === 'receiving').reduce((sum, u) => sum + (u.view.size - u.view.received), 0);
    if (body.size + pending + reserve > this.free()) {
      throw new ApiError(507 as number, 'payload_too_large', `not enough disk space: the file needs ${body.size} bytes (plus ${pending} for uploads under way) and ${this.settings().disk_reserve_mb} MiB must stay free (settings.models.disk_reserve_mb)`);
    }
    const now = nowS();
    const view: ModelUpload = {
      id: `up_${randomId(12).toLowerCase()}`,
      filename: body.filename,
      size: body.size,
      received: 0,
      state: 'receiving',
      chunk_bytes: this.chunkBytes(),
      sha256: null,
      expected_sha256: body.sha256?.toLowerCase() ?? null,
      path: null,
      meta: null,
      error: null,
      created_at: now,
      updated_at: now,
      created_by: actor,
      registered: null,
    };
    const upload: Upload = { view, overwrite: body.overwrite, hash: createHash('sha256'), hashedTo: 0, busy: false };
    // The part file exists from the start, so `received` and the file length always agree.
    closeSync(openSync(this.part(view.id), 'w', 0o640));
    this.uploads.set(view.id, upload);
    this.persist(upload);
    this.prune();
    return this.get(view.id) as ModelUpload;
  }

  /** The hash state up to `received`: kept in memory while chunks arrive; rebuilt from the part file after a restart. */
  private async hashUpTo(upload: Upload): Promise<Hash> {
    if (upload.hash && upload.hashedTo === upload.view.received) return upload.hash;
    const hash = createHash('sha256');
    if (upload.view.received > 0) {
      for await (const chunk of createReadStream(this.part(upload.view.id), { start: 0, end: upload.view.received - 1, highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk as Buffer);
    }
    upload.hash = hash;
    upload.hashedTo = upload.view.received;
    return hash;
  }

  /**
   * Append one chunk at `offset`. A chunk at the wrong offset answers 409 with the offset the server has (in the
   * message and in `received` of a fresh `GET`). An empty body at `offset == size` finishes an upload whose last
   * chunk arrived before a restart interrupted the verification.
   */
  async put(id: string, offset: number, chunk: Buffer): Promise<ModelUpload> {
    const upload = this.uploads.get(id);
    if (!upload) throw new ApiError(404, 'not_found', `no upload ${id}`);
    const { view } = upload;
    if (view.state !== 'receiving') throw new ApiError(409, 'conflict', `upload ${id} is ${view.state}; it takes no more data`);
    if (upload.busy) throw new ApiError(409, 'conflict', `a chunk of upload ${id} is being written; send one chunk at a time`);
    if (!Number.isInteger(offset) || offset < 0) throw new ApiError(400, 'invalid_request', 'offset: a whole number of bytes');
    if (offset !== view.received) throw new ApiError(409, 'conflict', `the server has ${view.received} bytes of this upload; send the chunk at offset=${view.received}`);
    if (chunk.length > this.chunkBytes()) throw new ApiError(413, 'payload_too_large', `a chunk may be at most ${this.chunkBytes()} bytes (settings.models.upload_chunk_bytes)`);
    if (offset + chunk.length > view.size) throw new ApiError(400, 'invalid_request', `the chunk runs past the announced size of ${view.size} bytes`);
    if (chunk.length === 0 && offset !== view.size) throw new ApiError(400, 'invalid_request', 'an empty chunk only finishes a complete upload');
    if (offset === 0 && chunk.length > 0 && !isGgufMagic(chunk)) {
      throw new ApiError(400, 'invalid_request', 'this is not a GGUF file: it does not start with "GGUF"');
    }
    upload.busy = true;
    try {
      const reserve = this.settings().disk_reserve_mb * 1024 * 1024;
      if (chunk.length > 0 && this.free() - chunk.length < reserve) {
        throw new ApiError(507 as number, 'payload_too_large', `the models disk is down to its reserve of ${this.settings().disk_reserve_mb} MiB; the upload stops here and can be resumed when there is room`);
      }
      const hash = await this.hashUpTo(upload);
      if (chunk.length > 0) {
        const fd = openSync(this.part(id), 'r+');
        try {
          let written = 0;
          while (written < chunk.length) written += writeSync(fd, chunk, written, chunk.length - written, offset + written);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        hash.update(chunk);
        view.received += chunk.length;
        upload.hashedTo = view.received;
        view.updated_at = nowS();
        this.persist(upload);
      }
      if (view.received === view.size) await this.finish(upload, hash);
      return this.get(id) as ModelUpload;
    } finally {
      upload.busy = false;
    }
  }

  private async finish(upload: Upload, hash: Hash): Promise<void> {
    const { view } = upload;
    view.state = 'verifying';
    this.persist(upload);
    view.sha256 = hash.digest('hex');
    upload.hash = null;
    const fail = (message: string): void => {
      rmSync(this.part(view.id), { force: true });
      view.state = 'failed';
      view.error = message;
      view.updated_at = nowS();
      this.persist(upload);
    };
    if (view.expected_sha256 && view.sha256 !== view.expected_sha256) {
      fail(`sha256 mismatch: expected ${view.expected_sha256}, the file has ${view.sha256}; it was removed`);
      return;
    }
    try {
      const header = await readGgufFile(this.part(view.id), { max: 64 * 1024 * 1024 });
      view.meta = metaOf(summarizeGguf(header));
    } catch (error) {
      fail(`not a valid GGUF file: ${error instanceof GgufError ? error.message : errorMessage(error)}; it was removed`);
      return;
    }
    const target = join(this.llmDir(), view.filename);
    if (existsSync(target) && !upload.overwrite) {
      fail(`${view.filename} appeared in models/llm while uploading; the upload was removed`);
      return;
    }
    renameSync(this.part(view.id), target);
    view.path = target;
    view.state = 'complete';
    view.updated_at = nowS();
    this.persist(upload);
  }

  /** Mark an upload as registered under a model id. */
  markRegistered(id: string, model: string): void {
    const upload = this.uploads.get(id);
    if (!upload) return;
    upload.view.registered = model;
    this.persist(upload);
  }

  /** Cancel (removing the partial file) or forget a finished upload (its file stays). */
  cancel(id: string): ModelUpload | null {
    const upload = this.uploads.get(id);
    if (!upload) return null;
    if (upload.busy) throw new ApiError(409, 'conflict', `a chunk of upload ${id} is being written; try again in a moment`);
    const view = { ...upload.view };
    rmSync(this.part(id), { force: true });
    rmSync(this.record(id), { force: true });
    this.uploads.delete(id);
    if (view.state === 'receiving' || view.state === 'verifying') view.state = 'cancelled';
    return view;
  }

  private prune(): void {
    const done = [...this.uploads.values()].filter((u) => u.view.state !== 'receiving' && u.view.state !== 'verifying').sort((a, b) => b.view.updated_at - a.view.updated_at);
    for (const upload of done.slice(FINISHED_KEPT)) {
      rmSync(this.record(upload.view.id), { force: true });
      this.uploads.delete(upload.view.id);
    }
  }
}
