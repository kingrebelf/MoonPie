import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATASET_FORMATS, DATASET_ID, DatasetLibraryPatchSchema, DatasetImportSchema, DatasetPatchSchema, DatasetSynthesizeSchema, DatasetUploadSchema,
  type Dataset, type DatasetFormat, type DatasetState,
} from '@moonpie/shared';
import { z } from 'zod';
import { isAdmin, principalActor, principalAllows, type Principal } from '../../auth/principal.js';
import type { AppContext } from '../../context.js';
import type { Row } from '../../db/database.js';
import { ApiError } from '../../http/errors.js';
import { randomId } from '../../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../../util/misc.js';
import type { JobRecord, JobService } from '../jobs.js';
import type { Caller, Generators } from '../kinds.js';
import { parseMultipart } from '../uploads.js';
import { applyMapping, guessFormat, promptOf, rowUsable, sniffDataset, textRows, type UploadKind } from './formats.js';
import { CappedLines, eachJsonl, eachJsonlAsync, jsonlPage } from './files.js';
import { SYNTH_FORMAT, runSynthesis, type TeacherCall } from './synth.js';
import { DATASET_OUTPUT, TRAIN_OPS, datasetGuess, importSpec, inspectSpec, type DatasetFile } from './worker-spec.js';

const MIB = 1024 * 1024;
const PREVIEW_ROWS = 5;

/** A mix holds at most this many rows and bytes (413 above); it is shuffled through files of about MIX_BUCKET_BYTES. */
const MIX_MAX_ROWS = 10_000_000;
const MIX_MAX_BYTES = 8 * 1024 * 1024 * 1024;
const MIX_BUCKET_BYTES = 64 * 1024 * 1024;

/** Settings the store reads (`generators.training`). */
export interface TrainingSettings {
  model: string;
  upload_max_mb: number;
  log_lines: number;
  synth_max_rows: number;
  download_connections: number;
  download_max_mb_s: number;
  caption_model: string;
  image_upload_max_mb: number;
  /** Who the Dataset Library uses the server's Hugging Face token for. */
  hub_token_for?: 'admin' | 'all';
}

interface DatasetRow extends Row {
  id: string;
  owner: string;
  name: string;
  format: string;
  source: string;
  origin: string | null;
  state: string;
  job_id: string | null;
  error: string | null;
  rows: number;
  tokens_est: number;
  columns: string;
  mapping: string;
  preview: string;
  bytes: number;
  file: string | null;
  progress: number;
  meta: string;
  created_at: number;
  updated_at: number;
  /** The Dataset Library's columns (migration 13). */
  modality: string;
  tags: string;
  description: string;
  account: string | null;
  version: number;
  parent_id: string | null;
}

/** What the Dataset Library (library/library.ts) adds to the store: its fields on every view, and hooks. */
export interface DatasetStoreLibrary {
  fields(row: DatasetRow): import('@moonpie/shared').DatasetLibraryFields;
  /** Stop what the library runs for a dataset (a download, a captioning) before it is deleted. */
  beforeRemove(row: DatasetRow): void;
  /** Cancel a library task (pause a download); false when none runs. */
  cancel(row: DatasetRow): Promise<boolean>;
}

export type { DatasetRow };

/** A Zod parse whose failure is a 422 naming the field. */
export function parseBody<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join('.') || 'body';
    throw new ApiError(422, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`, { param: where });
  }
  return parsed.data;
}

const json = <T>(text: string, fallback: T): T => {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
};

export const DatasetMixSchema = z.object({
  sources: z.array(z.string().regex(DATASET_ID)).min(2).max(16),
  name: z.string().trim().min(1).max(120),
  /** Rows to keep in all (0: every row). */
  max_rows: z.number().int().min(0).max(5_000_000).default(0),
  seed: z.number().int().min(0).default(0),
});

/**
 * Training datasets (`/v1/training/datasets`): a `training_datasets` row each, and the rows themselves in
 * `outputs/train-data/<id>/data.jsonl`. They come from uploads (normalised on the server for JSON lines and plain text,
 * by the training worker's `dataset_inspect` for everything else), from the Hugging Face Hub (`dataset_import` on the
 * worker), from a teacher model of the LLM library (synthesis, on the server), or from mixing other datasets.
 *
 * Owners see their own datasets (by key or by user, like generator jobs); admins see all.
 */
export class DatasetStore {
  /** Running syntheses, by dataset id. */
  private readonly synths = new Map<string, AbortController>();
  private readonly synthDone = new Map<string, Promise<void>>();
  /** Set by the Dataset Library. */
  library: DatasetStoreLibrary | null = null;

  constructor(
    private readonly ctx: AppContext,
    private readonly jobs: JobService,
    private readonly gen: Generators,
    private readonly settings: () => TrainingSettings,
    /** A teacher call as the caller (the LLM gateway; tests stub it). */
    public teacherFor: (principal: Principal, model: string) => TeacherCall,
  ) {}

  // ---- paths and rows -------------------------------------------------------------------------------------

  root(): string {
    return join(this.ctx.paths.outputs, 'train-data');
  }

  dir(id: string): string {
    if (!DATASET_ID.test(id)) throw new ApiError(404, 'not_found', 'Unknown dataset id');
    return join(this.root(), id);
  }

  newId(): string {
    return `ds_${randomId(20)}`;
  }

  row(id: string): DatasetRow | null {
    if (!DATASET_ID.test(id)) return null;
    return this.ctx.db.get<DatasetRow>('SELECT * FROM training_datasets WHERE id = ?', id) ?? null;
  }

  /** The user account behind a principal (the session's user, or the person who made the key), or null. */
  accountOf(principal: Principal): string | null {
    try {
      return this.ctx.accounts?.ofPrincipal(principal)?.id ?? (principal.kind === 'session' ? principal.user.id : null);
    } catch {
      return principal.kind === 'session' ? principal.user.id : null;
    }
  }

  /** Admins (the owner) see every dataset; others see what they or their keys made (same account). */
  visible(principal: Principal, row: DatasetRow): boolean {
    if (isAdmin(principal) || row.owner === principalActor(principal)) return true;
    const account = this.accountOf(principal);
    return account !== null && row.account === account;
  }

  /** The dataset, or a 404 that does not tell whether somebody else's dataset has this id. */
  require(principal: Principal, id: string): DatasetRow {
    const row = this.row(id);
    if (!row || !this.visible(principal, row)) throw new ApiError(404, 'not_found', 'Unknown dataset id');
    return row;
  }

  update(id: string, fields: Partial<Omit<DatasetRow, 'id'>>): void {
    const keys = Object.keys(fields);
    if (keys.length === 0) return;
    this.ctx.db.run(`UPDATE training_datasets SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((key) => (fields as Record<string, string | number | null>)[key] ?? null), nowS(), id);
  }

  insert(row: { id: string; owner: string; name: string; format: DatasetFormat; source: Dataset['source']; origin: string | null; state: DatasetState; mapping?: Record<string, string>; meta?: Record<string, unknown>; account?: string | null; modality?: 'text' | 'image'; tags?: string[]; description?: string; parent_id?: string | null }): void {
    const now = nowS();
    this.ctx.db.run(
      'INSERT INTO training_datasets (id, owner, name, format, source, origin, state, mapping, meta, file, created_at, updated_at, account, modality, tags, description, parent_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      row.id, row.owner, row.name, row.format, row.source, row.origin, row.state, JSON.stringify(row.mapping ?? {}), JSON.stringify(row.meta ?? {}), join(this.dir(row.id), 'data.jsonl'), now, now,
      row.account ?? null, row.modality ?? 'text', JSON.stringify(row.tags ?? []), row.description ?? '', row.parent_id ?? null,
    );
  }

  /** The account a new dataset of this principal belongs to. */
  ownerFields(principal: Principal): { owner: string; account: string | null } {
    return { owner: principalActor(principal), account: this.accountOf(principal) };
  }

  view(row: DatasetRow): Dataset & { progress: number; detail: string | null } {
    const meta = json<Record<string, unknown>>(row.meta, {});
    return {
      id: row.id,
      name: row.name,
      format: row.format as DatasetFormat,
      source: row.source as Dataset['source'],
      origin: row.origin,
      state: row.state as DatasetState,
      job_id: row.job_id,
      error: row.error,
      rows: row.rows,
      tokens_est: row.tokens_est,
      columns: json<string[]>(row.columns, []),
      mapping: json<Record<string, string>>(row.mapping, {}),
      preview: json<Record<string, unknown>[]>(row.preview, []),
      created_at: row.created_at,
      owner: row.owner,
      bytes: row.bytes,
      progress: row.progress,
      detail: typeof meta.detail === 'string' ? meta.detail : null,
      ...(this.library ? { library: this.library.fields(row) } : {}),
    };
  }

  get(principal: Principal, id: string): ReturnType<DatasetStore['view']> {
    return this.view(this.require(principal, id));
  }

  list(principal: Principal, filter: { q?: string; format?: string; state?: string; tag?: string; modality?: string; limit: number; offset: number }): { total: number; datasets: ReturnType<DatasetStore['view']>[] } {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (!isAdmin(principal)) {
      const account = this.accountOf(principal);
      if (account) {
        where.push('(owner = ? OR account = ?)');
        args.push(principalActor(principal), account);
      } else {
        where.push('owner = ?');
        args.push(principalActor(principal));
      }
    }
    if (filter.tag) {
      where.push('EXISTS (SELECT 1 FROM json_each(training_datasets.tags) WHERE LOWER(json_each.value) = ?)');
      args.push(filter.tag.toLowerCase());
    }
    if (filter.modality) {
      where.push('modality = ?');
      args.push(filter.modality);
    }
    if (filter.format) {
      where.push('format = ?');
      args.push(filter.format);
    }
    if (filter.state) {
      where.push('state = ?');
      args.push(filter.state);
    }
    if (filter.q) {
      where.push("(LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(origin, '')) LIKE ? ESCAPE '\\' OR LOWER(description) LIKE ? ESCAPE '\\' OR LOWER(tags) LIKE ? ESCAPE '\\')");
      const like = `%${filter.q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      args.push(like, like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM training_datasets ${clause}`, ...args)?.n ?? 0;
    const rows = this.ctx.db.all<DatasetRow>(`SELECT * FROM training_datasets ${clause} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, filter.limit, filter.offset);
    return { total, datasets: rows.map((row) => this.view(row)) };
  }

  /** What a run hands the worker for this dataset (it must be ready). */
  fileFor(principal: Principal, id: string): { file: DatasetFile; row: DatasetRow } {
    const row = this.require(principal, id);
    if (row.state !== 'ready') throw new ApiError(409, 'conflict', `Dataset ${row.name} is not ready (${row.state})`);
    if (!row.file || !existsSync(row.file)) throw new ApiError(409, 'conflict', `The rows of dataset ${row.name} are missing on disk`);
    return { row, file: { path: row.file, format: row.format as DatasetFormat, mapping: json<Record<string, string>>(row.mapping, {}) } };
  }

  /**
   * Count the rows, read the columns (of the first rows) and a preview, estimate tokens (characters / 4) and the size.
   * With `guess`, the format is guessed from the columns.
   */
  async refreshStats(id: string, options: { guess?: boolean } = {}): Promise<void> {
    const file = join(this.dir(id), 'data.jsonl');
    let rows = 0;
    let chars = 0;
    const columns: string[] = [];
    const preview: Record<string, unknown>[] = [];
    await eachJsonl(file, (row, index) => {
      rows += 1;
      chars += JSON.stringify(row).length;
      if (index < 200) for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
      if (preview.length < PREVIEW_ROWS) preview.push(row);
    });
    let bytes = 0;
    try {
      bytes = statSync(file).size;
    } catch {
      bytes = 0;
    }
    const fields: Partial<DatasetRow> = { rows, tokens_est: Math.round(chars / 4), columns: JSON.stringify(columns), preview: JSON.stringify(preview).length > 200_000 ? '[]' : JSON.stringify(preview), bytes, file };
    if (options.guess) fields.format = guessFormat(columns);
    this.update(id, fields);
  }

  // ---- change ---------------------------------------------------------------------------------------------

  patch(principal: Principal, id: string, body: unknown): ReturnType<DatasetStore['view']> {
    const row = this.require(principal, id);
    const patch = parseBody(DatasetPatchSchema, body);
    const fields: Partial<DatasetRow> = {};
    if (patch.name !== undefined) fields.name = patch.name;
    if (patch.format !== undefined) fields.format = patch.format;
    if (patch.mapping !== undefined) fields.mapping = JSON.stringify(patch.mapping);
    const extra = parseBody(DatasetLibraryPatchSchema, body);
    if (extra.tags !== undefined) fields.tags = JSON.stringify([...new Set(extra.tags.map((tag) => tag.toLowerCase()))]);
    if (extra.description !== undefined) fields.description = extra.description;
    if (extra.image_kind !== undefined) fields.meta = JSON.stringify({ ...json<Record<string, unknown>>(row.meta, {}), image_kind: extra.image_kind });
    this.update(row.id, fields);
    return this.get(principal, id);
  }

  /** Is a training run that has not finished reading this dataset? */
  private inUse(id: string): boolean {
    return this.jobs.activeJobs().some(({ record }) => record.kind === 'train' && Array.isArray(record.params.meta.datasets) && (record.params.meta.datasets as unknown[]).includes(id));
  }

  remove(principal: Principal, id: string): { id: string; deleted: true } {
    const row = this.require(principal, id);
    if (row.state === 'generating' || row.state === 'importing') throw new ApiError(409, 'conflict', 'This dataset is still being filled; cancel it first');
    if (this.inUse(id)) throw new ApiError(409, 'conflict', 'A training run that has not finished uses this dataset');
    this.library?.beforeRemove(row);
    rmSync(this.dir(id), { recursive: true, force: true });
    this.ctx.db.run('DELETE FROM training_datasets WHERE id = ?', id);
    this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ?', id);
    return { id, deleted: true };
  }

  /** Rows as the trainer will see them (after the mapping), with the stored row beside each. */
  async rows(principal: Principal, id: string, offset: number, limit: number, raw = false): Promise<Record<string, unknown>> {
    const row = this.require(principal, id);
    const format = row.format as DatasetFormat;
    const mapping = json<Record<string, string>>(row.mapping, {});
    const page = await jsonlPage(join(this.dir(id), 'data.jsonl'), offset, limit);
    const rows = page.rows.map((stored) => {
      const mapped = applyMapping(stored, format, mapping);
      return { ...mapped, _usable: rowUsable(mapped, format), ...(raw ? { _raw: stored } : {}) };
    });
    return { object: 'list', id, format, mapping, total: page.total, offset, limit, rows };
  }

  // ---- upload ---------------------------------------------------------------------------------------------

  /** `POST /datasets/upload`: JSON `{filename, data (base64), name?, format?, mapping?}` or a multipart form (`file`). */
  async upload(caller: Caller & { principal: Principal }, body: unknown, contentType: string | undefined): Promise<ReturnType<DatasetStore['view']>> {
    const maxBytes = this.settings().upload_max_mb * MIB;
    let bytes: Buffer;
    let input: { filename: string; name?: string; format?: DatasetFormat; mapping?: Record<string, string> };
    if (Buffer.isBuffer(body)) {
      if (!/^multipart\/form-data/i.test(contentType ?? '')) throw new ApiError(415, 'invalid_request', 'send application/json or multipart/form-data');
      const parts = parseMultipart(body, contentType ?? '');
      const file = parts.files.find((part) => part.field === 'file') ?? parts.files[0];
      if (!file) throw new ApiError(422, 'invalid_request', 'file: missing (a multipart part named "file")', { param: 'file' });
      bytes = file.bytes;
      const mapping = parts.fields.mapping ? json<unknown>(parts.fields.mapping, null) : undefined;
      input = parseBody(DatasetUploadSchema.omit({ data: true }), {
        filename: parts.fields.filename || file.filename || 'upload',
        ...(parts.fields.name ? { name: parts.fields.name } : {}),
        ...(parts.fields.format ? { format: parts.fields.format } : {}),
        ...(mapping !== undefined ? { mapping } : {}),
      });
    } else {
      const parsed = parseBody(DatasetUploadSchema, body);
      const text = parsed.data.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(text)) throw new ApiError(422, 'invalid_request', 'data: not valid base64', { param: 'data' });
      if (text.length * 0.75 > maxBytes + 3) throw new ApiError(413, 'payload_too_large', `the file is larger than ${this.settings().upload_max_mb} MiB`);
      bytes = Buffer.from(text, 'base64');
      input = parsed;
    }
    if (bytes.length === 0) throw new ApiError(422, 'invalid_request', 'the file is empty');
    if (bytes.length > maxBytes) throw new ApiError(413, 'payload_too_large', `the file is larger than ${this.settings().upload_max_mb} MiB`);
    const kind = sniffDataset(bytes, input.filename);
    if (!kind) throw new ApiError(422, 'invalid_request', 'Unsupported file: send JSON lines, JSON, CSV, Parquet, plain text, Markdown, or a zip of text files');
    const owner = principalActor(caller.principal);
    const id = this.newId();
    const dir = this.dir(id);
    mkdirSync(dir, { recursive: true });
    const name = input.name ?? (input.filename.replace(/\.[A-Za-z0-9]+$/, '').slice(0, 120) || 'Dataset');
    // Guessed from the columns once the rows are read, unless given.
    const format: DatasetFormat = input.format ?? 'text';
    try {
      if (kind === 'jsonl' || kind === 'txt') {
        this.insert({ id, owner, account: this.accountOf(caller.principal), name, format, source: 'upload', origin: input.filename, state: 'importing', ...(input.mapping ? { mapping: input.mapping } : {}) });
        const target = join(dir, 'data.jsonl');
        if (kind === 'jsonl') {
          writeFileSync(target, bytes, { mode: 0o640 });
        } else {
          writeFileSync(target, `${textRows(bytes.toString('utf8')).map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o640 });
        }
        await this.refreshStats(id, { guess: kind === 'jsonl' && !input.format });
        const stored = this.row(id) as DatasetRow;
        if (stored.rows === 0) {
          this.update(id, { state: 'failed', error: kind === 'jsonl' ? 'No JSON object lines were found in the file' : 'The file holds no text' });
        } else this.update(id, { state: 'ready', progress: 1 });
        return this.get(caller.principal, id);
      }
      // Everything else is read by the training worker (pandas, pyarrow) and written back as JSON lines.
      const source = join(dir, `source.${kind === 'md' ? 'md' : kind}`);
      writeFileSync(source, bytes, { mode: 0o640 });
      this.insert({ id, owner, account: this.accountOf(caller.principal), name, format, source: 'upload', origin: input.filename, state: 'importing', ...(input.mapping ? { mapping: input.mapping } : {}), meta: { format_given: input.format !== undefined, upload_kind: kind } });
      const job = this.workerJob(caller, id, TRAIN_OPS.datasetInspect, inspectSpec(source), `Read ${input.filename}`);
      this.update(id, { job_id: job.id });
      return this.get(caller.principal, id);
    } catch (error) {
      // Nothing half-made stays behind: the caller sees the error and may try again.
      rmSync(dir, { recursive: true, force: true });
      this.ctx.db.run('DELETE FROM training_datasets WHERE id = ?', id);
      throw error;
    }
  }

  private workerJob(caller: Caller, datasetId: string, op: string, spec: Record<string, unknown>, name: string): JobRecord {
    const model = this.settings().model;
    this.jobs.admit(caller.principal, 'train', model, 1);
    return this.gen.trainJob(caller, { model, op, spec, lease: false, meta: { hidden: true, dataset_id: datasetId, name } });
  }

  // ---- import ---------------------------------------------------------------------------------------------

  /** `POST /datasets/import`: a Hugging Face dataset, read by the training worker. */
  import(caller: Caller & { principal: Principal }, body: unknown): ReturnType<DatasetStore['view']> {
    const input = parseBody(DatasetImportSchema, body);
    const id = this.newId();
    mkdirSync(this.dir(id), { recursive: true });
    const origin = `${input.repo}${input.subset ? `/${input.subset}` : ''}:${input.split}`;
    this.insert({ id, ...this.ownerFields(caller.principal), name: input.name ?? input.repo.split('/')[1] ?? input.repo, format: input.format ?? 'text', source: 'huggingface', origin, state: 'importing', ...(input.mapping ? { mapping: input.mapping } : {}), meta: { format_given: input.format !== undefined } });
    try {
      const job = this.workerJob(caller, id, TRAIN_OPS.datasetImport, importSpec({ repo: input.repo, ...(input.subset ? { subset: input.subset } : {}), split: input.split, ...(input.revision ? { revision: input.revision } : {}), maxRows: input.max_rows }), `Import ${input.repo}`);
      this.update(id, { job_id: job.id });
    } catch (error) {
      rmSync(this.dir(id), { recursive: true, force: true });
      this.ctx.db.run('DELETE FROM training_datasets WHERE id = ?', id);
      throw error;
    }
    return this.get(caller.principal, id);
  }

  /** A dataset job (import, inspection) finished: take its rows, or note why not. */
  async onJobDone(record: JobRecord): Promise<void> {
    const id = record.params.meta.dataset_id;
    if (typeof id !== 'string') return;
    const row = this.row(id);
    if (!row || row.job_id !== record.id || row.state !== 'importing') return;
    if (record.state !== 'succeeded') {
      this.update(id, { state: 'failed', error: record.error?.message ?? (record.state === 'cancelled' ? 'cancelled' : 'the import failed'), progress: 0 });
      return;
    }
    const produced = this.jobs.file(record, DATASET_OUTPUT.data);
    if (!produced) {
      this.update(id, { state: 'failed', error: `the worker wrote no ${DATASET_OUTPUT.data}` });
      return;
    }
    try {
      renameSync(produced, join(this.dir(id), 'data.jsonl'));
      const meta = json<Record<string, unknown>>(row.meta, {});
      await this.refreshStats(id, { guess: meta.format_given !== true });
      // The worker's own reading (`format_guess`, `mapping_guess`) wins over the guess from column names; a format or
      // mapping the caller gave wins over both.
      const guess = datasetGuess(record.params.result);
      if (meta.format_given !== true && guess.format && (DATASET_FORMATS as readonly string[]).includes(guess.format)) this.update(id, { format: guess.format });
      const mapping = json<Record<string, string>>(row.mapping, {});
      if (Object.keys(mapping).length === 0 && guess.mapping && Object.keys(guess.mapping).length > 0) this.update(id, { mapping: JSON.stringify(guess.mapping) });
      const stored = this.row(id) as DatasetRow;
      this.update(id, stored.rows > 0 ? { state: 'ready', progress: 1, error: null } : { state: 'failed', error: 'The dataset has no rows' });
    } catch (error) {
      this.update(id, { state: 'failed', error: errorMessage(error) });
    }
  }

  // ---- synthesis ------------------------------------------------------------------------------------------

  /**
   * `POST /datasets/synthesize`: a teacher model of the LLM library writes the rows, on the server, through the same
   * queue as chat (as the caller: the key needs the `llm` scope and may use that model). Runs in the background; the
   * dataset shows `generating` with its progress until it ends, and can be cancelled.
   */
  synthesize(caller: Caller & { principal: Principal }, body: unknown): ReturnType<DatasetStore['view']> {
    const request = parseBody(DatasetSynthesizeSchema, body);
    if (!principalAllows(caller.principal, 'llm')) throw new ApiError(403, 'forbidden', 'Writing a dataset uses a language model: this needs the llm scope as well as training');
    // Checks the teacher exists and the caller may use it (404 / 403 now, not in the background).
    this.ctx.llm.admit(caller.principal, request.teacher, 'batch');
    // The source dataset must be ready and the caller's (its prompts are read in the background).
    if (request.from_dataset) this.fileFor(caller.principal, request.from_dataset);
    const count = Math.min(request.count, this.settings().synth_max_rows);
    const id = this.newId();
    mkdirSync(this.dir(id), { recursive: true });
    this.insert({ id, ...this.ownerFields(caller.principal), name: request.name, format: SYNTH_FORMAT[request.kind], source: 'synthetic', origin: request.teacher, state: 'generating', meta: { synth: { kind: request.kind, count, from_dataset: request.from_dataset ?? null, min_quality: request.min_quality } } });
    const abort = new AbortController();
    this.synths.set(id, abort);
    const done = this.runSynth(caller.principal, id, request, count, request.from_dataset !== undefined, abort).catch((error: unknown) => {
      this.ctx.log.warn({ dataset: id, error: errorMessage(error) }, 'dataset synthesis failed');
    });
    this.synthDone.set(id, done);
    void done.finally(() => this.synthDone.delete(id));
    return this.get(caller.principal, id);
  }

  /** Resolves once a synthesis has ended (at once when none is running for this dataset). */
  async synthesisSettled(id: string): Promise<void> {
    await this.synthDone.get(id);
  }

  private async runSynth(principal: Principal, id: string, request: z.infer<typeof DatasetSynthesizeSchema>, count: number, fromDataset: boolean, abort: AbortController): Promise<void> {
    const partial = join(this.dir(id), 'data.jsonl.partial');
    let lastWrite = 0;
    try {
      let prompts: string[] | null = null;
      if (fromDataset && request.from_dataset) {
        const { row } = this.fileFor(principal, request.from_dataset);
        const format = row.format as DatasetFormat;
        const mapping = json<Record<string, string>>(row.mapping, {});
        prompts = [];
        const collected = prompts;
        await eachJsonl(row.file as string, (stored) => {
          const prompt = promptOf(applyMapping(stored, format, mapping));
          if (prompt) collected.push(prompt);
          return collected.length < count;
        });
        if (prompts.length === 0) throw new Error('the source dataset has no prompts');
      }
      writeFileSync(partial, '', { mode: 0o640 });
      const result = await runSynthesis({
        request,
        prompts,
        count,
        teacher: this.teacherFor(principal, request.teacher),
        signal: abort.signal,
        onRow: (row) => appendFileSync(partial, `${JSON.stringify(row)}\n`),
        onProgress: (kept, attempted) => {
          const now = Date.now();
          if (now - lastWrite < 1000 && attempted < count) return;
          lastWrite = now;
          const total = prompts ? Math.min(count, prompts.length) : count;
          this.update(id, { progress: Math.min(1, attempted / Math.max(1, total)), rows: kept, meta: JSON.stringify({ ...json<Record<string, unknown>>(this.row(id)?.meta ?? '{}', {}), detail: `${kept} of ${total} rows written` }) });
        },
      });
      renameSync(partial, join(this.dir(id), 'data.jsonl'));
      await this.refreshStats(id);
      const cancelled = abort.signal.aborted;
      const detail = `${result.kept} rows kept, ${result.dropped} dropped${result.failed ? `, ${result.failed} teacher calls failed (${result.lastError})` : ''}${cancelled ? '; cancelled' : ''}`;
      const meta = JSON.stringify({ ...json<Record<string, unknown>>(this.row(id)?.meta ?? '{}', {}), detail });
      if (result.kept === 0) this.update(id, { state: 'failed', error: cancelled ? 'cancelled before any row was written' : `the teacher wrote no usable rows${result.lastError ? ` (${result.lastError})` : ''}`, meta });
      else this.update(id, { state: 'ready', progress: 1, error: null, meta });
    } catch (error) {
      rmSync(partial, { force: true });
      this.update(id, { state: 'failed', error: abort.signal.aborted ? 'cancelled' : errorMessage(error) });
    } finally {
      this.synths.delete(id);
    }
  }

  /** Stop a synthesis (the rows written so far are kept) or an import. */
  async cancel(principal: Principal, id: string): Promise<ReturnType<DatasetStore['view']>> {
    const row = this.require(principal, id);
    const synth = this.synths.get(id);
    if (this.library && (await this.library.cancel(row))) return this.get(principal, id);
    if (synth) {
      synth.abort();
      // Let the runner settle the record.
      for (let i = 0; i < 50 && this.synths.has(id); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } else if (row.state === 'importing' && row.job_id && this.jobs.isActive(row.job_id)) {
      await this.jobs.cancel(row.job_id);
      const job = this.jobs.get(row.job_id);
      if (job && !this.jobs.isActive(job.id)) await this.onJobDone(job);
    } else throw new ApiError(409, 'conflict', 'Nothing is running for this dataset');
    return this.get(principal, id);
  }

  // ---- mix ------------------------------------------------------------------------------------------------

  /** `POST /datasets/mix`: datasets of one format, concatenated (after their mappings) and shuffled. */
  async mix(caller: Caller & { principal: Principal }, body: unknown): Promise<ReturnType<DatasetStore['view']>> {
    const input = parseBody(DatasetMixSchema, body);
    const sources = [...new Set(input.sources)].map((id) => this.fileFor(caller.principal, id));
    const format = sources[0]?.file.format as DatasetFormat;
    const other = sources.find((source) => source.file.format !== format);
    if (other) throw new ApiError(422, 'invalid_request', `Only datasets of one format can be mixed: ${other.row.name} is ${other.file.format}, not ${format}`, { param: 'sources' });
    const totalBytes = sources.reduce((sum, source) => sum + (existsSync(source.file.path) ? statSync(source.file.path).size : 0), 0);
    if (totalBytes > MIX_MAX_BYTES) throw new ApiError(413, 'payload_too_large', `Those datasets add up to more than ${Math.round(MIX_MAX_BYTES / 1024 / 1024)} MB; mix fewer or smaller ones`);
    // Seeded (mulberry32), so a mix can be made again the same.
    let state = input.seed || Math.floor(Math.random() * 2 ** 31);
    const seed = state;
    const random = (): number => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const shuffle = (lines: string[]): void => {
      for (let i = lines.length - 1; i > 0; i -= 1) {
        const j = Math.floor(random() * (i + 1));
        [lines[i], lines[j]] = [lines[j] as string, lines[i] as string];
      }
    };
    const id = this.newId();
    const dir = this.dir(id);
    mkdirSync(dir, { recursive: true });
    const limits = { rows: MIX_MAX_ROWS, bytes: MIX_MAX_BYTES, what: 'The mix' };
    const out = new CappedLines(join(dir, 'data.jsonl'), limits);
    // Never every row in memory: rows go to buckets of about MIX_BUCKET_BYTES at random (one bucket for small
    // mixes: then this is a plain Fisher-Yates of all rows), each bucket is shuffled in turn and written out.
    const bucketCount = Math.max(1, Math.ceil(totalBytes / MIX_BUCKET_BYTES));
    const buckets = bucketCount > 1 ? Array.from({ length: bucketCount }, (_, index) => new CappedLines(join(dir, `mix-${index}.tmp`), limits)) : [];
    const small: string[] = [];
    let seen = 0;
    try {
      for (const source of sources) {
        await eachJsonlAsync(source.file.path, async (stored) => {
          const mapped = applyMapping(stored, format, source.file.mapping);
          if (!rowUsable(mapped, format)) return;
          seen += 1;
          if (seen > MIX_MAX_ROWS) throw new ApiError(413, 'payload_too_large', `The mix would have more than ${MIX_MAX_ROWS} rows`);
          if (buckets.length) await (buckets[Math.floor(random() * buckets.length)] as CappedLines).write(JSON.stringify(mapped));
          else small.push(JSON.stringify(mapped));
        });
      }
      const wanted = input.max_rows > 0 ? input.max_rows : Number.POSITIVE_INFINITY;
      const emit = async (lines: string[]): Promise<void> => {
        shuffle(lines);
        for (const line of lines) {
          if (out.rows >= wanted) return;
          await out.write(line);
        }
      };
      if (buckets.length) {
        for (const [index, bucket] of buckets.entries()) {
          await bucket.close();
          const file = join(dir, `mix-${index}.tmp`);
          await emit(readFileSync(file, 'utf8').split('\n').filter(Boolean));
          rmSync(file, { force: true });
        }
      } else await emit(small);
      await out.close();
    } catch (error) {
      out.destroy();
      for (const bucket of buckets) bucket.destroy();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
    if (out.rows === 0) {
      rmSync(dir, { recursive: true, force: true });
      throw new ApiError(422, 'invalid_request', 'The datasets have no usable rows to mix');
    }
    this.insert({ id, ...this.ownerFields(caller.principal), name: input.name, format, source: 'mix', origin: sources.map((source) => source.row.name).join(' + ').slice(0, 500), state: 'ready', meta: { sources: sources.map((source) => source.row.id), seed } });
    await this.refreshStats(id);
    this.update(id, { progress: 1 });
    return this.get(caller.principal, id);
  }

  // ---- lifecycle ------------------------------------------------------------------------------------------

  /** After a restart: finish imports whose job ended meanwhile; syntheses that were running are gone. */
  async recover(): Promise<void> {
    const rows = this.ctx.db.all<DatasetRow>("SELECT * FROM training_datasets WHERE state IN ('importing','generating')");
    for (const row of rows) {
      if (row.state === 'generating') {
        if (this.synths.has(row.id)) continue;
        rmSync(join(this.dir(row.id), 'data.jsonl.partial'), { force: true });
        this.update(row.id, { state: 'failed', error: 'The server restarted while this dataset was being written; make it again' });
        continue;
      }
      const job = row.job_id ? this.jobs.get(row.job_id) : null;
      if (!job) this.update(row.id, { state: 'failed', error: 'The job that was filling this dataset is gone' });
      else if (!this.jobs.isActive(job.id)) await this.onJobDone(job);
    }
  }

  stop(): void {
    for (const abort of this.synths.values()) abort.abort();
  }

  /** Every job event of a dataset job ends here (wired in training/index.ts). */
  isDatasetJob(record: JobRecord): boolean {
    return record.kind === 'train' && typeof record.params.meta.dataset_id === 'string' && isRecord(record.params.meta);
  }
}

export type { UploadKind };
