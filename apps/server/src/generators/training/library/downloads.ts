import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  DATASET_FORMATS, DatasetDownloadRequestSchema,
  type DatasetDownloadProgress, type DatasetDownloadRequest, type DatasetDownloadsView, type DatasetFormat, type ImageDatasetKind,
} from '@moonpie/shared';
import type { Principal } from '../../../auth/principal.js';
import type { AppContext } from '../../../context.js';
import { ApiError } from '../../../http/errors.js';
import { errorMessage, isRecord, nowS } from '../../../util/misc.js';
import type { DatasetRow, DatasetStore } from '../datasets.js';
import { parseBody } from '../datasets.js';
import { applyMapping } from '../formats.js';
import { eachJsonl } from '../files.js';
import type { DatasetBrowser } from './browser.js';
import { MAX_IMAGES_PER_DATASET, type DatasetImages } from './images.js';
import type { DatasetLibrary, Who } from './library.js';
import type { Throttle } from './throttle.js';
import type { DatasetTools } from './tools.js';

/** One file of a download plan. */
interface PlanFile {
  url: string;
  name: string;
  size: number | null;
  done: boolean;
}

/** What `meta.download` holds: the plan and where it stands (rewritten at changes of state and every few seconds). */
interface DownloadMeta {
  state: DatasetDownloadProgress['state'];
  repo: string;
  config: string;
  split: string;
  revision: string | null;
  kind: 'parquet' | 'jsonl' | 'json' | 'csv';
  files: PlanFile[];
  max_rows: number;
  modality: 'text' | 'image';
  image_kind: ImageDatasetKind | null;
  mapping: Record<string, string>;
  format_given: boolean;
  bytes: number;
  total: number | null;
  error: string | null;
  started_at: number;
  /** false: started by a caller the owner's Hugging Face token is not for; fetched without it. */
  token?: boolean;
}

interface Live {
  abort: AbortController;
  bytes: number;
  samples: { at: number; bytes: number }[];
  speed: number;
  /** Set by pause(): stop and keep the partial files. */
  paused: boolean;
}

const json = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

/**
 * Downloads of Hugging Face datasets into the Dataset Library. A download is a dataset in state `downloading` whose
 * `meta.download` holds the plan: the parquet files the Hub converted the split to (or the repo's own JSON lines /
 * CSV files), only as many shards as `max_rows` needs. Files are fetched one connection each under the shared
 * throttle (at most `download_connections` at a time and `download_max_mb_s` in all, for every dataset download),
 * to `download/<n>.<ext>.part` with resume (Range + If-Range on the ETag). Then the dataset tool reads them: text rows
 * to `data.jsonl`, pictures to `images/` with thumbnails and rows in `dataset_images`. The downloaded files are
 * removed once the dataset is ready. Pause keeps the parts; resume continues them; a restart resumes by itself.
 */
export class DatasetDownloads {
  private readonly live = new Map<string, Live>();
  private readonly queue: string[] = [];
  private stopped = false;

  constructor(
    private readonly ctx: AppContext,
    private readonly store: DatasetStore,
    private readonly library: DatasetLibrary,
    private readonly browser: DatasetBrowser,
    private readonly images: DatasetImages,
    private readonly throttle: Throttle,
    private readonly tools: () => DatasetTools,
    private readonly limits: () => { connections: number; bytesPerS: number },
  ) {}

  private meta(row: DatasetRow): DownloadMeta | null {
    const meta = json<Record<string, unknown>>(row.meta, {});
    return isRecord(meta.download) ? (meta.download as unknown as DownloadMeta) : null;
  }

  private save(id: string, download: DownloadMeta): void {
    this.library.setMeta(id, { download });
  }

  private dir(id: string): string {
    return join(this.store.dir(id), 'download');
  }

  /** The download fields of a dataset for its view. */
  progress(row: DatasetRow): DatasetDownloadProgress | null {
    const download = this.meta(row);
    if (!download || download.state === 'done') return null;
    const live = this.live.get(row.id);
    const bytes = live ? live.bytes : download.bytes;
    const speed = live?.speed ?? 0;
    return {
      dataset_id: row.id,
      name: row.name,
      repo: download.repo,
      state: download.state,
      bytes,
      total: download.total,
      files_done: download.files.filter((file) => file.done).length,
      files_total: download.files.length,
      speed_bps: speed,
      eta_s: download.total !== null && speed > 0 ? Math.ceil((download.total - bytes) / speed) : null,
      error: download.error,
    };
  }

  list(principal: Principal): DatasetDownloadsView {
    const rows = this.ctx.db.all<DatasetRow>("SELECT * FROM training_datasets WHERE json_extract(meta, '$.download.state') IS NOT NULL AND json_extract(meta, '$.download.state') != 'done' ORDER BY created_at DESC LIMIT 100");
    const limits = this.limits();
    return {
      downloads: rows.filter((row) => this.store.visible(principal, row)).map((row) => this.progress(row)).filter((item): item is DatasetDownloadProgress => item !== null),
      limits: { connections: limits.connections, max_bytes_per_s: limits.bytesPerS },
    };
  }

  // ---- start ------------------------------------------------------------------------------------------------

  /** `POST /datasets/download`: plan the download (files, sizes) now, fetch in the background. */
  async start(who: Who, body: unknown): Promise<ReturnType<DatasetStore['get']>> {
    const input: DatasetDownloadRequest = parseBody(DatasetDownloadRequestSchema, body);
    // `detail` refuses a private or gated repo to a caller the owner's token is not for.
    const detail = await this.browser.detail(who.principal, input.repo);
    const token = this.browser.tokenFor(who.principal);
    const split = detail.splits.find((item) => (!input.config || item.config === input.config) && item.split === input.split)
      ?? (input.config ? undefined : detail.splits.find((item) => item.split === input.split));
    let config = split?.config ?? input.config ?? 'default';
    let files: PlanFile[] = [];
    let kind: DownloadMeta['kind'] = 'parquet';
    if (split || detail.splits.length > 0) {
      if (!split) throw new ApiError(422, 'invalid_request', `split: ${input.repo} has ${[...new Set(detail.splits.map((item) => `${item.config}/${item.split}`))].slice(0, 12).join(', ')}`, { param: 'split' });
      config = split.config;
      const urls = await this.hub().parquetFiles(detail.id, split.config, split.split, token);
      files = urls.map((url, index) => ({ url, name: `${String(index).padStart(4, '0')}.parquet`, size: null, done: false }));
      // Only the shards that hold the rows asked for (shards are about equal).
      if (input.max_rows > 0 && split.rows && files.length > 1) {
        const needed = Math.min(files.length, Math.max(1, Math.ceil((files.length * input.max_rows) / split.rows)));
        files = files.slice(0, needed);
      }
    }
    if (files.length === 0) {
      // No viewer: the repo's own data files (JSON lines, JSON, CSV, parquet) whose path names the split.
      const repoFiles = (await this.hub().dataset(detail.id, token)).siblings ?? [];
      const data = repoFiles.filter((file) => /\.(parquet|jsonl|json|csv)$/i.test(file.rfilename) && !/(^|\/)\./.test(file.rfilename) && !/dataset_info|README/i.test(file.rfilename));
      const named = data.filter((file) => new RegExp(`(^|[/_.-])${input.split.replace(/[^A-Za-z0-9]/g, '')}([/_.-]|$)`, 'i').test(file.rfilename));
      const chosen = (named.length ? named : data).slice(0, 200);
      if (chosen.length === 0) throw new ApiError(422, 'invalid_request', `${input.repo} has no parquet conversion and no data files this server can read (parquet, JSON lines, JSON, CSV)`);
      const ext = (/\.([a-z]+)$/i.exec(chosen[0]?.rfilename ?? '')?.[1] ?? 'parquet').toLowerCase() as DownloadMeta['kind'];
      kind = ext;
      files = chosen.filter((file) => file.rfilename.toLowerCase().endsWith(`.${ext}`)).map((file, index) => ({
        url: new URL(`/datasets/${detail.id.split('/').map(encodeURIComponent).join('/')}/resolve/${encodeURIComponent(input.revision ?? 'main')}/${file.rfilename.split('/').map(encodeURIComponent).join('/')}`, this.hub().base).toString(),
        name: `${String(index).padStart(4, '0')}.${ext}`,
        size: file.size ?? null,
        done: false,
      }));
    }
    const image = detail.guess.modality === 'image';
    const imageKind = image ? (input.image_kind ?? detail.guess.image_kind ?? 'caption') : null;
    const mapping = { ...detail.guess.mapping, ...(input.mapping ?? {}) };
    const format: DatasetFormat = image ? 'text' : (input.format ?? detail.guess.format ?? 'text');
    const estimated = split?.bytes ? Math.round((split.bytes * files.length) / Math.max(1, (await this.hub().parquetFiles(detail.id, config, split.split, token).catch(() => files.map((file) => file.url))).length)) : files.every((file) => file.size !== null) ? files.reduce((sum, file) => sum + (file.size ?? 0), 0) : null;
    const id = this.store.newId();
    mkdirSync(this.dir(id), { recursive: true });
    const download: DownloadMeta = {
      state: 'queued', repo: detail.id, config, split: split?.split ?? input.split, revision: input.revision ?? null, kind, files, max_rows: input.max_rows,
      modality: image ? 'image' : 'text', image_kind: imageKind, mapping, format_given: input.format !== undefined, bytes: 0, total: estimated, error: null, started_at: nowS(),
      ...(token ? {} : { token: false }),
    };
    this.store.insert({
      id, ...this.store.ownerFields(who.principal),
      name: input.name ?? detail.title ?? detail.id.split('/')[1] ?? detail.id,
      format, source: 'huggingface', origin: `${detail.id}${config !== 'default' ? `/${config}` : ''}:${download.split}`, state: 'downloading',
      modality: image ? 'image' : 'text', tags: [...new Set(input.tags.map((tag) => tag.toLowerCase()))], description: detail.note ?? detail.blurb ?? '',
      mapping: image ? {} : mapping,
      meta: {
        download,
        hub: { repo: detail.id, config, split: download.split, revision: input.revision ?? detail.sha ?? null, license: detail.license, gated: detail.gated },
        format_given: input.format !== undefined,
        ...(image ? { image_kind: imageKind, image_mapping: mapping, trigger: '', caption_template: '{caption}' } : {}),
      },
    });
    this.enqueue(id);
    return this.store.get(who.principal, id);
  }

  private hub(): DatasetBrowser['hub'] {
    return this.browser.hub;
  }

  // ---- queue -------------------------------------------------------------------------------------------------

  private enqueue(id: string): void {
    if (!this.queue.includes(id) && !this.live.has(id)) this.queue.push(id);
    this.pump();
  }

  /** Datasets download one after another (each may use every connection of the throttle). */
  private pump(): void {
    if (this.stopped || this.live.size > 0) return;
    const id = this.queue.shift();
    if (!id) return;
    const live: Live = { abort: new AbortController(), bytes: 0, samples: [], speed: 0, paused: false };
    this.live.set(id, live);
    void this.run(id, live)
      .catch((error: unknown) => this.ctx.log.warn({ dataset: id, error: errorMessage(error) }, 'dataset download failed'))
      .finally(() => {
        this.live.delete(id);
        this.pump();
      });
  }

  private async run(id: string, live: Live): Promise<void> {
    const row = this.store.row(id);
    const download = row ? this.meta(row) : null;
    if (!row || !download) return;
    download.state = 'downloading';
    download.error = null;
    this.store.update(id, { state: 'downloading', error: null });
    this.save(id, download);
    const dir = this.dir(id);
    mkdirSync(dir, { recursive: true });
    // Bytes already on disk count as progress.
    live.bytes = download.files.reduce((sum, file) => sum + this.have(join(dir, file.name), file.done), 0);
    let lastSave = Date.now();
    try {
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          if (live.abort.signal.aborted) return;
          const file = download.files[next];
          next += 1;
          if (!file) return;
          if (file.done && existsSync(join(dir, file.name))) continue;
          await this.fetchFile(file, join(dir, file.name), live, () => {
            if (Date.now() - lastSave > 3000) {
              lastSave = Date.now();
              download.bytes = live.bytes;
              this.save(id, download);
            }
          }, download.token !== false);
          file.done = true;
          download.bytes = live.bytes;
          this.save(id, download);
        }
      };
      const lanes = Math.max(1, Math.min(this.limits().connections, download.files.length));
      await Promise.all(Array.from({ length: lanes }, () => worker()));
      if (live.abort.signal.aborted) throw new Error(live.paused ? 'paused' : 'cancelled');
      download.state = 'converting';
      download.total = live.bytes;
      download.bytes = live.bytes;
      this.save(id, download);
      await this.convert(id, download, live);
      download.state = 'done';
      this.save(id, download);
      rmSync(dir, { recursive: true, force: true });
      this.library.touchDisk(id);
    } catch (error) {
      download.bytes = live.bytes;
      if (this.stopped) {
        // The server is stopping: it carries on after the restart.
        download.state = 'queued';
      } else if (live.paused) {
        download.state = 'paused';
        this.store.update(id, { state: 'paused' });
      } else {
        download.state = live.abort.signal.aborted ? 'cancelled' : 'failed';
        download.error = live.abort.signal.aborted ? 'cancelled' : errorMessage(error);
        this.store.update(id, { state: live.abort.signal.aborted ? 'paused' : 'failed', error: download.error });
      }
      this.save(id, download);
    }
  }

  private have(path: string, done: boolean): number {
    try {
      return done ? statSync(path).size : statSync(`${path}.part`).size;
    } catch {
      return 0;
    }
  }

  /** One file, resumed from its `.part` when the server still has the same version (ETag). */
  private async fetchFile(file: PlanFile, path: string, live: Live, tick: () => void, token = true): Promise<void> {
    const part = `${path}.part`;
    const metaFile = `${part}.json`;
    for (let attempt = 0; ; attempt += 1) {
      const release = await this.throttle.slot(live.abort.signal);
      try {
        const saved = json<{ url?: string; etag?: string | null } | null>(existsSync(metaFile) ? readFileSync(metaFile, 'utf8') : null, null);
        let have = 0;
        try {
          have = statSync(part).size;
        } catch {
          have = 0;
        }
        const resumable = have > 0 && saved?.url === file.url && typeof saved.etag === 'string';
        if (!resumable && have > 0) {
          live.bytes -= have;
          rmSync(part, { force: true });
          have = 0;
        }
        const response = await this.hub().open(new URL(file.url), { files: true, accept: '*/*', timeoutMs: 60_000, signal: live.abort.signal, token, ...(resumable ? { range: `bytes=${have}-`, ifRange: saved.etag as string } : {}) });
        if (response.status === 401 || response.status === 403) {
          response.body.destroy();
          this.hub().refuse(response.status, 'the download');
        }
        if (response.status === 416 && resumable) {
          response.body.destroy();
          renameSync(part, path);
          return;
        }
        if (response.status === 200 && have > 0) {
          live.bytes -= have;
          have = 0;
        } else if (response.status !== 200 && response.status !== 206) {
          response.body.destroy();
          throw new Error(`the Hub answered HTTP ${response.status} for ${file.name}`);
        }
        const length = Number(response.headers['content-length']);
        if (Number.isFinite(length) && file.size === null) file.size = have + length;
        writeFileSync(metaFile, JSON.stringify({ url: file.url, etag: response.headers.etag ?? null }), { mode: 0o600 });
        const out = createWriteStream(part, { flags: have > 0 ? 'a' : 'w', mode: 0o640 });
        try {
          for await (const chunk of response.body as AsyncIterable<Buffer>) {
            await this.throttle.take(chunk.length, live.abort.signal);
            if (!out.write(chunk)) await new Promise<void>((resolve) => out.once('drain', resolve));
            live.bytes += chunk.length;
            this.sample(live);
            tick();
          }
        } finally {
          await new Promise<void>((resolve) => out.end(resolve));
        }
        if (live.abort.signal.aborted) throw new Error('aborted');
        if (file.size !== null && statSync(part).size < file.size) throw new Error('the connection ended early');
        renameSync(part, path);
        rmSync(metaFile, { force: true });
        return;
      } catch (error) {
        if (live.abort.signal.aborted || error instanceof ApiError || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 2000 * (attempt + 1)));
      } finally {
        release();
      }
    }
  }

  private sample(live: Live): void {
    const now = Date.now();
    const last = live.samples[live.samples.length - 1];
    if (last && now - last.at < 250) return;
    live.samples.push({ at: now, bytes: live.bytes });
    while (live.samples.length > 2 && now - (live.samples[0] as { at: number }).at > 8000) live.samples.shift();
    const first = live.samples[0] as { at: number; bytes: number };
    const seconds = (now - first.at) / 1000;
    live.speed = seconds > 0 ? Math.max(0, Math.round((live.bytes - first.bytes) / seconds)) : 0;
  }

  // ---- convert -----------------------------------------------------------------------------------------------

  private async convert(id: string, download: DownloadMeta, live: Live): Promise<void> {
    const dir = this.dir(id);
    const rowsFile = join(this.store.dir(id), 'data.jsonl');
    const imagesFile = join(dir, 'images.jsonl');
    const image = download.modality === 'image';
    await this.tools().run('convert', {
      files: download.files.map((file) => join(dir, file.name)),
      kind: download.kind,
      out_rows: rowsFile,
      out_images: imagesFile,
      images_dir: join(this.store.dir(id), 'images'),
      thumbs_dir: join(this.store.dir(id), 'thumbs'),
      // An image dataset holds at most MAX_IMAGES_PER_DATASET pictures: no more rows are extracted than that.
      max_rows: image ? Math.min(download.max_rows || MAX_IMAGES_PER_DATASET, MAX_IMAGES_PER_DATASET) : download.max_rows,
    }, { signal: live.abort.signal });
    if (image) {
      const records: Record<string, unknown>[] = [];
      await eachJsonl(imagesFile, (record) => {
        records.push(record);
      });
      const mapping = download.mapping;
      const imageColumn = mapping.image ?? null;
      const controlColumn = mapping.control ?? null;
      // One picture per row (the mapped image column, else the first); a control column becomes the control image.
      const byRow = new Map<number, Record<string, unknown>[]>();
      for (const record of records) byRow.set(Number(record.row), [...(byRow.get(Number(record.row)) ?? []), record]);
      const chosen: Record<string, unknown>[] = [];
      for (const [index, list] of byRow) {
        const main = list.find((record) => !imageColumn || record.column === imageColumn) ?? list[0];
        if (!main) continue;
        const control = controlColumn ? list.find((record) => record.column === controlColumn) : undefined;
        chosen.push({ ...main, ...(control ? { control: { file: control.file, sha256: control.sha256 } } : {}), _row: index });
      }
      chosen.sort((a, b) => Number(a._row) - Number(b._row));
      chosen.splice(MAX_IMAGES_PER_DATASET);
      // Only the rows of the pictures kept, not the whole table.
      const wanted = new Set(chosen.map((record) => Number(record._row)));
      const rows = new Map<number, Record<string, unknown>>();
      await eachJsonl(rowsFile, (row, index) => {
        if (wanted.has(index)) rows.set(index, row);
      });
      this.images.insertRecords(id, chosen, (record) => {
        const row = rows.get(Number(record._row)) ?? {};
        const text = (value: unknown): string => (typeof value === 'string' ? value : Array.isArray(value) ? value.filter((item) => typeof item === 'string').join(', ') : value === undefined || value === null ? '' : JSON.stringify(value));
        const extra: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(row)) {
          if (key === imageColumn || key === controlColumn || (isRecord(value) && '_image' in value) || (Array.isArray(value) && value.some((item) => isRecord(item) && '_image' in item))) continue;
          extra[key] = value;
        }
        if (mapping.question) extra.question = text(row[mapping.question]);
        if (mapping.answer) extra.answer = text(row[mapping.answer]);
        if (mapping.messages && Array.isArray(row[mapping.messages])) extra.messages = applyMapping({ messages: row[mapping.messages] }, 'chat', {}).messages;
        const caption = mapping.caption ? text(row[mapping.caption]) : mapping.answer ? text(row[mapping.answer]) : '';
        return { caption, extra };
      });
      this.store.update(id, { rows: this.images.count(id), state: this.images.count(id) > 0 ? 'ready' : 'failed', progress: 1, ...(this.images.count(id) > 0 ? { error: null } : { error: 'No readable pictures were found' }) });
      return;
    }
    await this.store.refreshStats(id, { guess: !download.format_given && !(download.mapping && Object.keys(download.mapping).length) });
    const stored = this.store.row(id) as DatasetRow;
    if (!download.format_given && Object.keys(download.mapping).length === 0) {
      // Nothing to add: refreshStats guessed the format from the columns.
    } else if (!(DATASET_FORMATS as readonly string[]).includes(stored.format)) this.store.update(id, { format: 'text' });
    this.store.update(id, stored.rows > 0 ? { state: 'ready', progress: 1, error: null } : { state: 'failed', error: 'The download holds no rows' });
  }

  // ---- control -----------------------------------------------------------------------------------------------

  /** Pause a running or queued download (its files stay); true when there was one. */
  pause(row: DatasetRow): boolean {
    const download = this.meta(row);
    if (!download || download.state === 'done') return false;
    const queued = this.queue.indexOf(row.id);
    if (queued >= 0) {
      this.queue.splice(queued, 1);
      download.state = 'paused';
      this.save(row.id, download);
      this.store.update(row.id, { state: 'paused' });
      return true;
    }
    const live = this.live.get(row.id);
    if (!live) return false;
    live.paused = true;
    live.abort.abort();
    return true;
  }

  resume(who: Who, id: string): ReturnType<DatasetStore['get']> {
    const row = this.store.require(who.principal, id);
    const download = this.meta(row);
    if (!download || download.state === 'done') throw new ApiError(409, 'conflict', 'This dataset has no download to continue');
    if (this.live.has(id) || this.queue.includes(id)) return this.store.get(who.principal, id);
    download.state = 'queued';
    download.error = null;
    this.save(id, download);
    this.store.update(id, { state: 'downloading', error: null });
    this.enqueue(id);
    return this.store.get(who.principal, id);
  }

  /** Stop for good (before a delete). */
  stopFor(id: string): void {
    const queued = this.queue.indexOf(id);
    if (queued >= 0) this.queue.splice(queued, 1);
    const live = this.live.get(id);
    if (live) live.abort.abort();
  }

  /** After a restart: downloads that were running or queued carry on. */
  recover(): void {
    const rows = this.ctx.db.all<DatasetRow>("SELECT * FROM training_datasets WHERE state = 'downloading'");
    for (const row of rows) {
      const download = this.meta(row);
      if (!download) {
        this.store.update(row.id, { state: 'failed', error: 'The download record is missing' });
        continue;
      }
      this.enqueue(row.id);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const live of this.live.values()) {
      live.paused = true;
      live.abort.abort();
    }
  }
}
