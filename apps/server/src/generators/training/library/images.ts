import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CropSchema, DatasetBucketRequestSchema, DatasetCaptionRequestSchema, DatasetCheckRequestSchema, DatasetImagePatchSchema, DatasetImagesBulkSchema,
  IMAGE_FLAGS, aspectBuckets, cropFor, fillCaptionTemplate, nearestBucket, stripTrigger, tagsToPhrase,
  type CaptionModel, type Crop, type DatasetExportRequest, type DatasetImage, type DatasetImagesPage, type ImageFlag,
  llmSeesPictures,
} from '@moonpie/shared';
import { principalAllows, type Principal } from '../../../auth/principal.js';
import type { AppContext } from '../../../context.js';
import type { Row } from '../../../db/database.js';
import { ApiError } from '../../../http/errors.js';
import { randomId } from '../../../util/crypto.js';
import { errorMessage, isRecord, nowS } from '../../../util/misc.js';
import { regexOverTexts } from '../../../util/regex-worker.js';
import type { DatasetRow, DatasetStore } from '../datasets.js';
import { parseBody } from '../datasets.js';
import { parseMultipart } from '../../uploads.js';
import { sniffImage } from './hub.js';
import type { DatasetLibrary, LibraryTaskState, Who } from './library.js';
import { seededOrder } from './library.js';
import type { DatasetTools } from './tools.js';

interface ImageRow extends Row {
  id: string;
  dataset_id: string;
  name: string;
  file: string;
  sha256: string;
  width: number;
  height: number;
  bytes: number;
  phash: string | null;
  sharpness: number | null;
  caption: string;
  tags: string;
  extra: string;
  crop: string | null;
  bucket: string | null;
  face: string | null;
  subject: string | null;
  mask: string | null;
  control: string | null;
  split: string;
  flags: string;
  excluded: number;
  position: number;
  created_at: number;
  updated_at: number;
}

const json = <T>(text: string | null | undefined, fallback: T): T => {
  try {
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
};

const STORED = /^[0-9a-f]{64}\.(png|jpg|jpeg|webp)$/;
const IMAGE_ID = /^[a-z0-9_-]{1,40}$/;
/** Files one upload may hold. */
const UPLOAD_FILES_MAX = 2000;
/** Longest a bulk caption replace's regex may run over all pictures (SEC-02). */
const REGEX_BUDGET_MS = 5_000;

/** 64-bit hashes as hex: the number of differing bits. */
/** Pictures one image dataset may hold (checks and dedupe look at all of them at once). */
export const MAX_IMAGES_PER_DATASET = 50_000;

export function hamming(a: string, b: string): number {
  let distance = 0;
  for (let i = 0; i < a.length && i < b.length; i += 4) {
    let x = Number.parseInt(a.slice(i, i + 4), 16) ^ Number.parseInt(b.slice(i, i + 4), 16);
    while (x) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

/** A picture's crop or box as stored (with `auto` when the server chose it). */
type StoredCrop = Crop & { auto?: boolean };

/**
 * Groups of near-duplicate pictures (perceptual hash within `distance`), each sorted best first (largest).
 *
 * Not every pair is compared: two 64-bit hashes at most `distance` bits apart agree exactly on at least one of
 * `distance + 1` slices of their bits (pigeonhole), so only pictures that share a slice are compared. For the default
 * distance (4) that is a few comparisons per picture instead of one per pair: 50,000 pictures take well under a second.
 */
export function duplicateGroups(items: readonly { id: string; phash: string | null; width: number; height: number }[], distance: number): string[][] {
  const withHash = items.filter((item) => item.phash && /^[0-9a-f]{16}$/.test(item.phash));
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root) as string;
    parent.set(id, root);
    return root;
  };
  for (const item of withHash) parent.set(item.id, item.id);
  // Equal hashes are one group outright; only one of each takes part in the comparisons.
  const firstOf = new Map<string, (typeof withHash)[number]>();
  for (const item of withHash) {
    const first = firstOf.get(item.phash as string);
    if (first) parent.set(item.id, first.id);
    else firstOf.set(item.phash as string, item);
  }
  const distinct = [...firstOf.values()];
  const slices = Math.min(64, Math.max(1, distance + 1));
  const bits = distinct.map((item) => BigInt(`0x${item.phash as string}`));
  for (let slice = 0; slice < slices; slice += 1) {
    const from = Math.floor((slice * 64) / slices);
    const width = Math.floor(((slice + 1) * 64) / slices) - from;
    const mask = (1n << BigInt(width)) - 1n;
    const buckets = new Map<bigint, number[]>();
    bits.forEach((value, index) => {
      const key = (value >> BigInt(from)) & mask;
      const bucket = buckets.get(key);
      if (bucket) bucket.push(index);
      else buckets.set(key, [index]);
    });
    for (const bucket of buckets.values()) {
      for (let i = 0; i < bucket.length; i += 1) {
        for (let j = i + 1; j < bucket.length; j += 1) {
          const a = distinct[bucket[i] as number] as (typeof withHash)[number];
          const b = distinct[bucket[j] as number] as (typeof withHash)[number];
          if (find(a.id) === find(b.id)) continue;
          if (hamming(a.phash as string, b.phash as string) <= distance) parent.set(find(b.id), find(a.id));
        }
      }
    }
  }
  const groups = new Map<string, (typeof withHash)[number][]>();
  for (const item of withHash) {
    const root = find(item.id);
    const group = groups.get(root);
    if (group) group.push(item);
    else groups.set(root, [item]);
  }
  return [...groups.values()].filter((group) => group.length > 1).map((group) => group.sort((a, b) => b.width * b.height - a.width * a.height).map((item) => item.id));
}

/** The prompt that asks a vision model for a caption, tags, a judgement and boxes as JSON. */
export function captionPrompt(style: string, options: { boxes: boolean; nsfw: boolean; extra?: string; trigger?: string }): string {
  const what =
    style === 'booru'
      ? '"tags": 15-40 lowercase Danbooru-style tags with underscores (subject, appearance, clothing, pose, setting, style, lighting), most important first; "caption": the same tags joined with ", "'
      : style === 'both'
        ? '"caption": one or two plain sentences describing the picture; "tags": 10-30 lowercase Danbooru-style tags with underscores'
        : style === 'short'
          ? '"caption": one short sentence (under 20 words); "tags": 5-10 lowercase tags'
          : '"caption": a detailed, factual description in natural language (subject, appearance, clothing, pose, setting, composition, lighting, style), 2-4 sentences, no opinions; "tags": 5-15 lowercase tags';
  const lines = [
    'You caption images for training an image model. Look at the picture and answer with ONE JSON object and nothing else:',
    `{${what}`,
    options.nsfw ? ', "nsfw": true if the picture shows nudity, sexual content or graphic violence, else false' : '',
    options.boxes ? ', "face": [x1, y1, x2, y2] box of the main person\'s face or null, "subject": [x1, y1, x2, y2] box of the main subject or null, coordinates from 0 to 1000 relative to the picture\'s width and height' : '',
    '}',
    options.trigger ? `Do not name the subject; the word "${options.trigger}" will be added in front of the caption.` : '',
    options.extra ? `Also: ${options.extra}` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/** Read the vision model's answer leniently. */
export function parseCaptionAnswer(text: string, width: number, height: number): { caption: string; tags: string[]; nsfw: boolean | null; face: Crop | null; subject: Crop | null } {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  let value: Record<string, unknown> = {};
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1)) as unknown;
      if (isRecord(parsed)) value = parsed;
    } catch {
      value = {};
    }
  }
  const box = (raw: unknown): Crop | null => {
    if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    let [x1, y1, x2, y2] = raw as number[];
    // 0-1 fractions are read as such; otherwise 0-1000.
    const scale = Math.max(x1 as number, y1 as number, x2 as number, y2 as number) <= 1.0001 ? 1 : 1000;
    x1 = Math.max(0, Math.min(1, (x1 as number) / scale));
    x2 = Math.max(0, Math.min(1, (x2 as number) / scale));
    y1 = Math.max(0, Math.min(1, (y1 as number) / scale));
    y2 = Math.max(0, Math.min(1, (y2 as number) / scale));
    if (x2 <= x1 || y2 <= y1) return null;
    return { x: Math.round(x1 * width), y: Math.round(y1 * height), w: Math.max(1, Math.round((x2 - x1) * width)), h: Math.max(1, Math.round((y2 - y1) * height)) };
  };
  const tags = Array.isArray(value.tags) ? value.tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim().toLowerCase()).filter(Boolean).slice(0, 100) : typeof value.tags === 'string' ? value.tags.split(',').map((tag) => tag.trim().toLowerCase()).filter(Boolean) : [];
  let caption = typeof value.caption === 'string' ? value.caption.trim() : '';
  if (!caption && start < 0) caption = cleaned.split('\n').filter(Boolean).join(' ').slice(0, 2000);
  return { caption, tags, nsfw: typeof value.nsfw === 'boolean' ? value.nsfw : null, face: box(value.face), subject: box(value.subject) };
}

/** A vision call through the server's own LLM gateway as the caller. */
export type VisionCall = (principal: Principal, model: string, image: Buffer, mime: string, prompt: string, signal: AbortSignal) => Promise<string>;

/**
 * The pictures of image datasets (`dataset_images`, one row per picture). Files are content-addressed under the
 * dataset folder (`images/<sha256>.<ext>`, `thumbs/<sha256>.webp` and `thumbs/<sha256>.m.jpg` for vision models), so
 * a snapshot copies only rows and a picture added twice is stored once. Masks and control images are stored the same
 * way and referenced from their picture's row.
 */
export class DatasetImages {
  vision: VisionCall;

  constructor(
    private readonly ctx: AppContext,
    private readonly store: DatasetStore,
    private readonly library: DatasetLibrary,
    private readonly tools: () => DatasetTools,
    vision: VisionCall,
  ) {
    this.vision = vision;
  }

  imagesDir(id: string): string {
    return join(this.store.dir(id), 'images');
  }

  thumbsDir(id: string): string {
    return join(this.store.dir(id), 'thumbs');
  }

  count(id: string): number {
    return this.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM dataset_images WHERE dataset_id = ?', id)?.n ?? 0;
  }

  private rows(id: string): ImageRow[] {
    return this.ctx.db.all<ImageRow>('SELECT * FROM dataset_images WHERE dataset_id = ? ORDER BY position, id', id);
  }

  private one(datasetId: string, imageId: string): ImageRow {
    if (!IMAGE_ID.test(imageId)) throw new ApiError(404, 'not_found', 'Unknown image');
    const row = this.ctx.db.get<ImageRow>('SELECT * FROM dataset_images WHERE dataset_id = ? AND id = ?', datasetId, imageId);
    if (!row) throw new ApiError(404, 'not_found', 'Unknown image');
    return row;
  }

  private requireImageSet(principal: Principal, id: string): DatasetRow {
    const row = this.store.require(principal, id);
    if (row.modality !== 'image') throw new ApiError(409, 'conflict', 'This is a text dataset; images belong to image datasets');
    return row;
  }

  view(row: ImageRow): DatasetImage {
    const crop = json<StoredCrop | null>(row.crop, null);
    const strip = (value: StoredCrop | null): Crop | null => (value ? { x: value.x, y: value.y, w: value.w, h: value.h } : null);
    const base = `/v1/training/datasets/${row.dataset_id}/images/${row.id}`;
    return {
      id: row.id,
      name: row.name,
      width: row.width,
      height: row.height,
      bytes: row.bytes,
      sha256: row.sha256,
      phash: row.phash,
      sharpness: row.sharpness,
      caption: row.caption,
      tags: json<string[]>(row.tags, []),
      extra: json<Record<string, unknown>>(row.extra, {}),
      crop: strip(crop),
      bucket: json<{ w: number; h: number } | null>(row.bucket, null),
      face: strip(json<StoredCrop | null>(row.face, null)),
      subject: strip(json<StoredCrop | null>(row.subject, null)),
      has_mask: Boolean(row.mask),
      has_control: Boolean(row.control),
      split: (['train', 'val', 'test'].includes(row.split) ? row.split : 'train') as DatasetImage['split'],
      flags: json<ImageFlag[]>(row.flags, []),
      excluded: row.excluded === 1,
      position: row.position,
      created_at: row.created_at,
      updated_at: row.updated_at,
      thumb_url: `${base}/thumb?v=${Math.round(row.updated_at)}`,
      url: `${base}/file`,
    };
  }

  private settingsOf(row: DatasetRow): { trigger: string; caption_template: string } {
    const meta = this.library.meta(row);
    return { trigger: typeof meta.trigger === 'string' ? meta.trigger : '', caption_template: typeof meta.caption_template === 'string' ? meta.caption_template : '{trigger}, {caption}' };
  }

  // ---- list ----------------------------------------------------------------------------------------------------

  list(principal: Principal, id: string, query: { offset: number; limit: number; q?: string; flag?: string; split?: string }): DatasetImagesPage {
    const dataset = this.requireImageSet(principal, id);
    const where = ['dataset_id = ?'];
    const args: (string | number)[] = [id];
    if (query.q) {
      where.push("(LOWER(caption) LIKE ? ESCAPE '\\' OR LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(tags) LIKE ? ESCAPE '\\')");
      const like = `%${query.q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
      args.push(like, like, like);
    }
    if (query.flag === 'excluded') where.push('excluded = 1');
    else if (query.flag === 'clean') where.push("flags = '[]' AND excluded = 0");
    else if (query.flag && (IMAGE_FLAGS as readonly string[]).includes(query.flag)) {
      where.push('EXISTS (SELECT 1 FROM json_each(dataset_images.flags) WHERE json_each.value = ?)');
      args.push(query.flag);
    }
    if (query.split && ['train', 'val', 'test'].includes(query.split)) {
      where.push('split = ?');
      args.push(query.split);
    }
    const clause = where.join(' AND ');
    const total = this.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM dataset_images WHERE ${clause}`, ...args)?.n ?? 0;
    const rows = this.ctx.db.all<ImageRow>(`SELECT * FROM dataset_images WHERE ${clause} ORDER BY position, id LIMIT ? OFFSET ?`, ...args, query.limit, query.offset);
    const flags: Partial<Record<ImageFlag, number>> = {};
    for (const flag of this.ctx.db.all<{ value: string; n: number }>('SELECT json_each.value AS value, COUNT(*) AS n FROM dataset_images, json_each(dataset_images.flags) WHERE dataset_id = ? GROUP BY json_each.value', id)) {
      if ((IMAGE_FLAGS as readonly string[]).includes(flag.value)) flags[flag.value as ImageFlag] = flag.n;
    }
    return { images: rows.map((row) => this.view(row)), total, offset: query.offset, flags, ...this.settingsOf(dataset) };
  }

  // ---- files ---------------------------------------------------------------------------------------------------

  /** The path and type of a picture, its thumbnail, its mask or its control image. */
  filePath(principal: Principal, id: string, imageId: string, kind: string): { path: string; type: string } {
    this.requireImageSet(principal, id);
    const row = this.one(id, imageId);
    const typeOf = (name: string): string => (name.endsWith('.png') ? 'image/png' : name.endsWith('.webp') ? 'image/webp' : 'image/jpeg');
    if (kind === 'file') {
      if (!STORED.test(row.file)) throw new ApiError(404, 'not_found', 'The picture is missing');
      return { path: join(this.imagesDir(id), row.file), type: typeOf(row.file) };
    }
    if (kind === 'thumb') {
      const thumb = join(this.thumbsDir(id), `${row.sha256}.webp`);
      if (existsSync(thumb) && /^[0-9a-f]{64}$/.test(row.sha256)) return { path: thumb, type: 'image/webp' };
      return { path: join(this.imagesDir(id), row.file), type: typeOf(row.file) };
    }
    if (kind === 'mask' || kind === 'control') {
      const ref = json<{ file?: string } | null>(kind === 'mask' ? row.mask : row.control, null);
      if (!ref?.file || !STORED.test(ref.file)) throw new ApiError(404, 'not_found', `This picture has no ${kind}`);
      return { path: join(this.imagesDir(id), ref.file), type: typeOf(ref.file) };
    }
    throw new ApiError(404, 'not_found', 'Unknown file kind (file, thumb, mask or control)');
  }

  /** PUT a mask or control image (a multipart `file` part, or raw image bytes). */
  putFile(principal: Principal, id: string, imageId: string, kind: string, body: unknown, contentType: string | undefined): DatasetImage {
    if (kind !== 'mask' && kind !== 'control') throw new ApiError(404, 'not_found', 'Only a mask or a control image can be set');
    this.requireImageSet(principal, id);
    const row = this.one(id, imageId);
    let bytes: Buffer | null = null;
    if (Buffer.isBuffer(body)) {
      if (/^multipart\/form-data/i.test(contentType ?? '')) bytes = parseMultipart(body, contentType ?? '').files[0]?.bytes ?? null;
      else bytes = body;
    } else if (isRecord(body) && typeof body.data === 'string') bytes = Buffer.from(body.data.replace(/^data:[^,]*;base64,/, ''), 'base64');
    if (!bytes || bytes.length === 0) throw new ApiError(422, 'invalid_request', 'file: send a PNG, JPEG or WebP picture', { param: 'file' });
    const type = sniffImage(bytes);
    if (!type || type === 'image/gif') throw new ApiError(422, 'invalid_request', 'file: send a PNG, JPEG or WebP picture', { param: 'file' });
    const sha = createHash('sha256').update(bytes).digest('hex');
    const file = `${sha}.${type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg'}`;
    mkdirSync(this.imagesDir(id), { recursive: true });
    const path = join(this.imagesDir(id), file);
    if (!existsSync(path)) writeFileSync(path, bytes, { mode: 0o640 });
    this.ctx.db.run(`UPDATE dataset_images SET ${kind} = ?, updated_at = ? WHERE dataset_id = ? AND id = ?`, JSON.stringify({ file, sha256: sha }), nowS(), id, imageId);
    this.library.touchDisk(id);
    return this.view(this.one(id, row.id));
  }

  removeFile(principal: Principal, id: string, imageId: string, kind: string): DatasetImage {
    if (kind !== 'mask' && kind !== 'control') throw new ApiError(404, 'not_found', 'Only a mask or a control image can be removed');
    this.requireImageSet(principal, id);
    this.one(id, imageId);
    this.ctx.db.run(`UPDATE dataset_images SET ${kind} = NULL, updated_at = ? WHERE dataset_id = ? AND id = ?`, nowS(), id, imageId);
    return this.view(this.one(id, imageId));
  }

  // ---- adding pictures -----------------------------------------------------------------------------------------

  /** Insert ingested records (from the tool), skipping pictures already in the set. Returns how many were added. */
  insertRecords(id: string, records: readonly Record<string, unknown>[], extraFor?: (record: Record<string, unknown>) => { caption?: string; tags?: string[]; extra?: Record<string, unknown> }): { added: number; duplicates: number; captions: number; over: number } {
    const have = new Set(this.ctx.db.all<{ sha256: string }>('SELECT sha256 FROM dataset_images WHERE dataset_id = ?', id).map((row) => row.sha256));
    // At most MAX_IMAGES_PER_DATASET: checks and dedupe work on the whole set at once.
    let room = Math.max(0, MAX_IMAGES_PER_DATASET - have.size);
    let over = 0;
    let position = (this.ctx.db.get<{ n: number | null }>('SELECT MAX(position) AS n FROM dataset_images WHERE dataset_id = ?', id)?.n ?? -1) + 1;
    let added = 0;
    let duplicates = 0;
    let captions = 0;
    const now = nowS();
    this.ctx.db.transaction(() => {
      for (const record of records) {
        if (record.corrupt === true || typeof record.file !== 'string' || typeof record.sha256 !== 'string' || !STORED.test(record.file)) continue;
        if (have.has(record.sha256)) {
          duplicates += 1;
          continue;
        }
        if (room <= 0) {
          over += 1;
          continue;
        }
        room -= 1;
        have.add(record.sha256);
        const given = extraFor?.(record) ?? {};
        const caption = (given.caption ?? (typeof record.caption === 'string' ? record.caption : '')).trim();
        if (caption) captions += 1;
        const tags = given.tags ?? (Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === 'string') : []);
        const ref = (value: unknown): string | null => (isRecord(value) && typeof value.file === 'string' && STORED.test(value.file) ? JSON.stringify({ file: value.file, sha256: value.sha256 }) : null);
        const flags: ImageFlag[] = caption ? [] : ['no_caption'];
        this.ctx.db.run(
          'INSERT INTO dataset_images (id, dataset_id, name, file, sha256, width, height, bytes, phash, sharpness, caption, tags, extra, mask, control, split, flags, position, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          `im_${randomId(12)}`, id, String(record.name ?? record.file).slice(0, 300), record.file, record.sha256,
          Number(record.width) || 0, Number(record.height) || 0, Number(record.bytes) || 0,
          typeof record.phash === 'string' ? record.phash : null, typeof record.sharpness === 'number' ? record.sharpness : null,
          caption, JSON.stringify(tags), JSON.stringify(given.extra ?? {}), ref(record.mask), ref(record.control), 'train', JSON.stringify(flags), position, now, now,
        );
        position += 1;
        added += 1;
      }
    });
    this.library.touchDisk(id);
    this.store.update(id, { rows: this.count(id) });
    return { added, duplicates, captions, over };
  }

  /**
   * `POST /datasets/{id}/images`: pictures, zips of pictures, and caption `.txt` / `.json` files beside them (a
   * multipart form, one `file` part each, the file name being the path inside a dropped folder; or JSON
   * `{files: [{filename, data}]}`). The tool checks, stores and thumbnails them; corrupt files are reported.
   */
  async add(who: Who, id: string, body: unknown, contentType: string | undefined, maxBytes: number): Promise<{ added: number; corrupt: number; captions: number; duplicates: number; skipped: { name: string; error: string }[]; dataset: ReturnType<DatasetStore['get']> }> {
    const dataset = this.requireImageSet(who.principal, id);
    if (dataset.state !== 'ready') throw new ApiError(409, 'conflict', `Pictures can be added to a ready dataset (this one is ${dataset.state})`);
    let files: { name: string; bytes: Buffer }[] = [];
    if (Buffer.isBuffer(body)) {
      if (!/^multipart\/form-data/i.test(contentType ?? '')) throw new ApiError(415, 'invalid_request', 'send multipart/form-data or application/json');
      files = parseMultipart(body, contentType ?? '').files.map((part) => ({ name: part.filename || 'upload', bytes: part.bytes }));
    } else if (isRecord(body) && Array.isArray(body.files)) {
      files = body.files.filter(isRecord).map((file) => ({ name: String(file.filename ?? 'upload'), bytes: Buffer.from(String(file.data ?? '').replace(/^data:[^,]*;base64,/, ''), 'base64') }));
    }
    if (files.length === 0) throw new ApiError(422, 'invalid_request', 'file: send at least one picture, zip or folder', { param: 'file' });
    if (files.length > UPLOAD_FILES_MAX) throw new ApiError(413, 'payload_too_large', `at most ${UPLOAD_FILES_MAX} files per upload; send them in batches`);
    const total = files.reduce((sum, file) => sum + file.bytes.length, 0);
    if (total > maxBytes) throw new ApiError(413, 'payload_too_large', `the upload is larger than ${Math.round(maxBytes / 1024 / 1024)} MiB; send it in batches`);
    const batch = join(this.store.dir(id), 'incoming', randomId(10));
    mkdirSync(batch, { recursive: true });
    const task: LibraryTaskState | null = this.library.tasks.has(id) ? null : { kind: 'ingest', done: 0, total: files.length, detail: 'Reading pictures', abort: new AbortController() };
    if (task) this.library.tasks.set(id, task);
    try {
      // Written under numbered names (never by the sent path); the path is passed as the name for caption pairing.
      const specFiles = files.map((file, index) => {
        const safeName = file.name.replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').join('/').slice(0, 300) || `file-${index}`;
        const ext = (/\.([A-Za-z0-9]{1,8})$/.exec(safeName)?.[1] ?? 'bin').toLowerCase();
        const path = join(batch, `${String(index).padStart(5, '0')}.${ext}`);
        writeFileSync(path, file.bytes, { mode: 0o600 });
        return { path, name: safeName };
      });
      const out = join(batch, 'items.jsonl');
      const result = await this.tools().run('ingest', { files: specFiles, images_dir: this.imagesDir(id), thumbs_dir: this.thumbsDir(id), out }, {
        onProgress: (progress) => {
          if (task) {
            task.done = progress.progress;
            task.total = progress.total || task.total;
          }
        },
      });
      const records = existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map((line) => json<Record<string, unknown>>(line, {})) : [];
      const inserted = this.insertRecords(id, records);
      const skipped = (Array.isArray(result.skipped) ? result.skipped : []).filter(isRecord).map((item) => ({ name: String(item.name ?? ''), error: String(item.error ?? '') }));
      if (inserted.duplicates) skipped.push({ name: `${inserted.duplicates} file(s)`, error: 'already in this dataset (same picture)' });
      if (inserted.over) skipped.push({ name: `${inserted.over} file(s)`, error: `the dataset holds at most ${MAX_IMAGES_PER_DATASET} pictures` });
      // Done before the answer is built, so the dataset it carries shows no ingest task.
      if (task && this.library.tasks.get(id) === task) this.library.tasks.delete(id);
      return { added: inserted.added, corrupt: Number(result.corrupt) || 0, captions: inserted.captions, duplicates: inserted.duplicates, skipped: skipped.slice(0, 200), dataset: this.store.get(who.principal, id) };
    } finally {
      rmSync(batch, { recursive: true, force: true });
      if (task && this.library.tasks.get(id) === task) this.library.tasks.delete(id);
    }
  }

  // ---- edits -----------------------------------------------------------------------------------------------------

  patch(principal: Principal, id: string, imageId: string, body: unknown): DatasetImage {
    this.requireImageSet(principal, id);
    const row = this.one(id, imageId);
    const patch = parseBody(DatasetImagePatchSchema, body);
    const fields: Record<string, string | number | null> = {};
    let flags = json<ImageFlag[]>(row.flags, []);
    if (patch.caption !== undefined) {
      fields.caption = patch.caption;
      flags = patch.caption.trim() ? flags.filter((flag) => flag !== 'no_caption') : [...new Set([...flags, 'no_caption' as const])];
    }
    if (patch.tags !== undefined) fields.tags = JSON.stringify([...new Set(patch.tags)]);
    if (patch.crop !== undefined) {
      if (patch.crop) {
        const crop = CropSchema.parse(patch.crop);
        if (crop.x + crop.w > row.width || crop.y + crop.h > row.height) throw new ApiError(422, 'invalid_request', `crop: must lie inside the picture (${row.width} × ${row.height})`, { param: 'crop' });
        fields.crop = JSON.stringify(crop);
      } else fields.crop = null;
    }
    if (patch.split !== undefined) fields.split = patch.split;
    if (patch.excluded !== undefined) fields.excluded = patch.excluded ? 1 : 0;
    if (patch.extra !== undefined) fields.extra = JSON.stringify(patch.extra);
    if (patch.clear_flags) flags = flags.filter((flag) => !patch.clear_flags?.includes(flag));
    fields.flags = JSON.stringify(flags);
    const keys = Object.keys(fields);
    this.ctx.db.run(`UPDATE dataset_images SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE dataset_id = ? AND id = ?`, ...keys.map((key) => fields[key] ?? null), nowS(), id, imageId);
    return this.view(this.one(id, imageId));
  }

  remove(principal: Principal, id: string, imageId: string): { deleted: true } {
    this.requireImageSet(principal, id);
    this.one(id, imageId);
    this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ? AND id = ?', id, imageId);
    this.store.update(id, { rows: this.count(id) });
    return { deleted: true };
  }

  async bulk(who: Who, id: string, body: unknown): Promise<{ changed: number; dataset: ReturnType<DatasetStore['get']> }> {
    const dataset = this.requireImageSet(who.principal, id);
    const input = parseBody(DatasetImagesBulkSchema, body);
    const settings = this.settingsOf(dataset);
    // Dataset-level settings first.
    const metaPatch: Record<string, unknown> = {};
    if (input.trigger !== undefined) metaPatch.trigger = input.trigger.trim();
    if (input.caption_template !== undefined) metaPatch.caption_template = input.caption_template;
    if (Object.keys(metaPatch).length) this.library.setMeta(id, metaPatch);
    const trigger = (metaPatch.trigger as string | undefined) ?? settings.trigger;
    const template = (metaPatch.caption_template as string | undefined) ?? settings.caption_template;
    const touchesImages = input.apply_template || input.find !== undefined || input.add_tags.length || input.remove_tags.length || input.convert || input.prefix !== undefined || input.suffix !== undefined || input.split !== undefined || input.excluded !== undefined || input.delete;
    if (!touchesImages) return { changed: 0, dataset: this.store.get(who.principal, id) };
    let targets = this.rows(id);
    if (!input.all) {
      const ids = new Set(input.ids ?? []);
      if (ids.size === 0) throw new ApiError(422, 'invalid_request', 'ids: name the pictures, or send all: true', { param: 'ids' });
      targets = targets.filter((row) => ids.has(row.id));
    }
    if (targets.length === 0) return { changed: 0, dataset: this.store.get(who.principal, id) };
    // A user's regex may backtrack for hours: it runs in the regex worker with a deadline, before anything is written
    // (SEC-02). A plain find string is escaped, cannot backtrack, and is replaced in place below.
    let replaced: { captions: string[] | null; tags: string[][] | null } | null = null;
    if (!input.delete && input.regex && input.find !== undefined && input.find !== '') {
      try {
        new RegExp(input.find, 'gi');
      } catch (error) {
        throw new ApiError(422, 'invalid_request', `find: ${errorMessage(error)}`, { param: 'find' });
      }
      const task = { op: 'replace' as const, pattern: input.find, flags: 'gi', replacement: input.replace };
      const captions = input.target !== 'tags' ? ((await regexOverTexts(task, targets.map((row) => row.caption), REGEX_BUDGET_MS)) as string[]) : null;
      let tags: string[][] | null = null;
      if (input.target !== 'caption') {
        const lists = targets.map((row) => json<string[]>(row.tags, []));
        const flat = (await regexOverTexts(task, lists.flat(), REGEX_BUDGET_MS)) as string[];
        let at = 0;
        tags = lists.map((list) => list.map(() => flat[at++] as string));
      }
      replaced = { captions, tags };
    }
    if (input.snapshot) this.library.snapshot(this.store.row(id) as DatasetRow, input.delete ? `Before deleting ${targets.length} pictures` : 'Before a bulk edit', true);
    if (input.delete) {
      this.ctx.db.transaction(() => {
        for (const row of targets) this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ? AND id = ?', id, row.id);
      });
      this.store.update(id, { rows: this.count(id) });
      return { changed: targets.length, dataset: this.store.get(who.principal, id) };
    }
    let pattern: RegExp | null = null;
    if (!replaced && input.find !== undefined && input.find !== '') {
      pattern = new RegExp(input.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    }
    let changed = 0;
    const now = nowS();
    this.ctx.db.transaction(() => {
      for (const [index, row] of targets.entries()) {
        let caption = row.caption;
        let tags = json<string[]>(row.tags, []);
        if (replaced) {
          if (replaced.captions) caption = replaced.captions[index] as string;
          if (replaced.tags) tags = (replaced.tags[index] as string[]).map((tag) => tag.trim()).filter(Boolean);
        } else if (pattern) {
          if (input.target !== 'tags') caption = caption.replace(pattern, input.replace);
          if (input.target !== 'caption') tags = tags.map((tag) => tag.replace(pattern as RegExp, input.replace).trim()).filter(Boolean);
        }
        if (input.remove_tags.length) {
          const drop = new Set(input.remove_tags.map((tag) => tag.toLowerCase()));
          tags = tags.filter((tag) => !drop.has(tag.toLowerCase()));
        }
        if (input.add_tags.length) tags = [...new Set([...tags, ...input.add_tags])];
        if (input.convert === 'tags_to_caption' && tags.length) caption = tagsToPhrase(tags);
        if (input.convert === 'caption_to_tags' && caption.trim()) tags = [...new Set(caption.split(',').map((part) => part.trim().toLowerCase().replace(/\s+/g, '_')).filter(Boolean))];
        if (input.apply_template) caption = fillCaptionTemplate(template, { trigger, caption, tags, name: row.name });
        if (input.prefix) caption = caption.startsWith(input.prefix) ? caption : `${input.prefix}${caption}`;
        if (input.suffix) caption = caption.endsWith(input.suffix) ? caption : `${caption}${input.suffix}`;
        const split = input.split ?? row.split;
        const excluded = input.excluded === undefined ? row.excluded : input.excluded ? 1 : 0;
        const tagsJson = JSON.stringify(tags);
        if (caption === row.caption && tagsJson === row.tags && split === row.split && excluded === row.excluded) continue;
        let flags = json<ImageFlag[]>(row.flags, []);
        flags = caption.trim() ? flags.filter((flag) => flag !== 'no_caption') : [...new Set([...flags, 'no_caption' as const])];
        this.ctx.db.run('UPDATE dataset_images SET caption = ?, tags = ?, split = ?, excluded = ?, flags = ?, updated_at = ? WHERE dataset_id = ? AND id = ?', caption, tagsJson, split, excluded, JSON.stringify(flags), now, id, row.id);
        changed += 1;
      }
    });
    return { changed, dataset: this.store.get(who.principal, id) };
  }

  // ---- checks, dedupe, filter, split, buckets ---------------------------------------------------------------------

  /** Flags from the stored measurements and the thresholds; the NSFW judgement of the captioner is kept. */
  async check(who: Who, id: string, body: unknown): Promise<ReturnType<DatasetStore['get']>> {
    const dataset = this.requireImageSet(who.principal, id);
    const input = parseBody(DatasetCheckRequestSchema, body);
    this.library.setMeta(id, { checks: input });
    let rows = this.rows(id);
    // Pictures without measurements (or whose file vanished) are probed first.
    const missing = rows.filter((row) => row.phash === null || row.sharpness === null || !existsSync(join(this.imagesDir(id), row.file)));
    const corrupt = new Set<string>();
    if (missing.length) {
      const result = await this.tools().run('probe', { dir: this.imagesDir(id), names: missing.map((row) => row.file) });
      const probes = Array.isArray(result.images) ? result.images.filter(isRecord) : [];
      this.ctx.db.transaction(() => {
        missing.forEach((row, index) => {
          const probe = probes.find((item) => item.name === row.file) ?? probes[index];
          if (!probe || probe.corrupt === true) {
            corrupt.add(row.id);
            return;
          }
          this.ctx.db.run('UPDATE dataset_images SET phash = ?, sharpness = ?, width = ?, height = ? WHERE dataset_id = ? AND id = ?', typeof probe.phash === 'string' ? probe.phash : null, typeof probe.sharpness === 'number' ? probe.sharpness : null, Number(probe.width) || row.width, Number(probe.height) || row.height, id, row.id);
        });
      });
      rows = this.rows(id);
    }
    const duplicates = new Set<string>();
    for (const group of duplicateGroups(rows, input.dup_distance)) for (const dup of group.slice(1)) duplicates.add(dup);
    const now = nowS();
    this.ctx.db.transaction(() => {
      for (const row of rows) {
        const flags = new Set<ImageFlag>(json<ImageFlag[]>(row.flags, []).filter((flag) => flag === 'nsfw'));
        if (corrupt.has(row.id)) flags.add('corrupt');
        if (Math.min(row.width, row.height) < input.min_side) flags.add('low_res');
        if (row.sharpness !== null && row.sharpness < input.blur_threshold) flags.add('blurry');
        const aspect = row.width && row.height ? Math.max(row.width / row.height, row.height / row.width) : 1;
        if (aspect > input.max_aspect) flags.add('aspect');
        if (duplicates.has(row.id)) flags.add('duplicate');
        if (!row.caption.trim()) flags.add('no_caption');
        const next = JSON.stringify([...flags]);
        if (next !== row.flags) this.ctx.db.run('UPDATE dataset_images SET flags = ?, updated_at = ? WHERE dataset_id = ? AND id = ?', next, now, id, row.id);
      }
    });
    void dataset;
    return this.store.get(who.principal, id);
  }

  dedupe(dataset: DatasetRow, distance: number, dryRun: boolean): { removed: number; kept: number } {
    const rows = this.rows(dataset.id);
    const drop = new Set<string>();
    for (const group of duplicateGroups(rows, distance)) for (const dup of group.slice(1)) drop.add(dup);
    if (!dryRun && drop.size) {
      this.library.snapshot(dataset, `Before removing ${drop.size} duplicate pictures`, true);
      this.ctx.db.transaction(() => {
        for (const imageId of drop) this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ? AND id = ?', dataset.id, imageId);
      });
      this.store.update(dataset.id, { rows: this.count(dataset.id) });
    }
    return { removed: drop.size, kept: rows.length - drop.size };
  }

  filterFlags(dataset: DatasetRow, flags: string[], dryRun: boolean): { removed: number; kept: number } {
    const rows = this.rows(dataset.id);
    const drop = rows.filter((row) => json<string[]>(row.flags, []).some((flag) => flags.includes(flag)));
    if (!dryRun && drop.length) {
      if (drop.length === rows.length) throw new ApiError(422, 'invalid_request', 'The filter would remove every picture');
      this.library.snapshot(dataset, `Before dropping ${drop.length} flagged pictures`, true);
      this.ctx.db.transaction(() => {
        for (const row of drop) this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ? AND id = ?', dataset.id, row.id);
      });
      this.store.update(dataset.id, { rows: this.count(dataset.id) });
    }
    return { removed: drop.length, kept: rows.length - drop.length };
  }

  splitInPlace(dataset: DatasetRow, ratios: { train: number; val: number; test: number }, seed: number): number {
    const rows = this.rows(dataset.id);
    const order = seededOrder(rows.length, seed);
    const nVal = Math.round(rows.length * ratios.val);
    const nTest = Math.round(rows.length * ratios.test);
    let changed = 0;
    this.ctx.db.transaction(() => {
      order.forEach((index, rank) => {
        const row = rows[index] as ImageRow;
        const split = rank < nVal ? 'val' : rank < nVal + nTest ? 'test' : 'train';
        if (split !== row.split) {
          this.ctx.db.run('UPDATE dataset_images SET split = ? WHERE dataset_id = ? AND id = ?', split, dataset.id, row.id);
          changed += 1;
        }
      });
    });
    return changed;
  }

  /** Choose a bucket and a crop for every picture (face first, then the subject, then the middle). */
  buckets(who: Who, id: string, body: unknown): { changed: number; dataset: ReturnType<DatasetStore['get']> } {
    this.requireImageSet(who.principal, id);
    const input = parseBody(DatasetBucketRequestSchema, body);
    const list = aspectBuckets(input.resolution);
    let changed = 0;
    const now = nowS();
    this.ctx.db.transaction(() => {
      for (const row of this.rows(id)) {
        if (!row.width || !row.height) continue;
        const current = json<StoredCrop | null>(row.crop, null);
        const manual = current !== null && current.auto !== true;
        const bucket = manual && input.keep_manual ? nearestBucket(current.w, current.h, list) : nearestBucket(row.width, row.height, list);
        let crop: StoredCrop | null = current;
        if (!(manual && input.keep_manual)) {
          const face = input.face_aware ? json<StoredCrop | null>(row.face, null) : null;
          const subject = input.face_aware ? json<StoredCrop | null>(row.subject, null) : null;
          crop = { ...cropFor(row.width, row.height, bucket, face ?? subject, Boolean(face)), auto: true };
        }
        this.ctx.db.run('UPDATE dataset_images SET crop = ?, bucket = ?, updated_at = ? WHERE dataset_id = ? AND id = ?', crop ? JSON.stringify(crop) : null, JSON.stringify(bucket), now, id, row.id);
        changed += 1;
      }
    });
    this.library.setMeta(id, { buckets: { target: input.target, resolution: input.resolution } });
    return { changed, dataset: this.store.get(who.principal, id) };
  }

  // ---- captioning ---------------------------------------------------------------------------------------------------

  captionModels(principal: Principal): { models: CaptionModel[] } {
    const allowed = this.ctx.accounts.models(principal);
    const ready = new Set(this.ctx.replicas.listReplicas().filter((replica) => replica.state === 'ready').map((replica) => replica.model));
    const models = this.ctx.models
      .list()
      .filter((model) => llmSeesPictures(model as Parameters<typeof llmSeesPictures>[0]) && this.ctx.models.allowedFor(allowed, model))
      .map((model) => ({ id: model.id, label: model.label || model.id, loaded: ready.has(model.id) }));
    return { models: models.sort((a, b) => Number(b.loaded) - Number(a.loaded)) };
  }

  /** `POST /datasets/{id}/caption`: a vision model of the LLM library captions the pictures in the background. */
  caption(who: Who, id: string, body: unknown, defaultModel: string): ReturnType<DatasetStore['get']> {
    const dataset = this.requireImageSet(who.principal, id);
    const input = parseBody(DatasetCaptionRequestSchema, body);
    if (this.library.tasks.has(id)) throw new ApiError(409, 'conflict', 'Another task runs on this dataset; wait for it or cancel it');
    const choices = this.captionModels(who.principal).models;
    const model = input.model ?? (defaultModel || choices[0]?.id);
    if (!model || !choices.some((choice) => choice.id === model)) throw new ApiError(422, 'invalid_request', choices.length ? `model: one of ${choices.map((choice) => choice.id).join(', ')} (LLM library models with vision)` : 'No model of the LLM library can see pictures (add one with an mmproj file)', { param: 'model' });
    if (!principalAllows(who.principal, 'llm')) throw new ApiError(403, 'forbidden', 'Captioning uses a language model: this needs the llm scope as well as training');
    // Checks the caller may use that model (as chat would), now rather than in the background.
    this.ctx.llm.admit(who.principal, model, 'batch');
    let rows = this.rows(id);
    if (input.ids?.length) {
      const ids = new Set(input.ids);
      rows = rows.filter((row) => ids.has(row.id));
    }
    if (!input.overwrite) rows = rows.filter((row) => !row.caption.trim());
    if (rows.length === 0) throw new ApiError(422, 'invalid_request', 'Every chosen picture has a caption already (send overwrite: true to caption them again)');
    const abort = new AbortController();
    const task: LibraryTaskState = { kind: 'caption', done: 0, total: rows.length, detail: `Captioning with ${model}`, abort };
    this.library.tasks.set(id, task);
    const trigger = this.settingsOf(dataset).trigger;
    const prompt = captionPrompt(input.style, { boxes: input.boxes, nsfw: input.nsfw, ...(input.prompt ? { extra: input.prompt } : {}), ...(trigger ? { trigger } : {}) });
    void (async () => {
      let failed = 0;
      let lastError = '';
      // Medium copies for pictures stored before they existed.
      const missing = rows.filter((row) => !existsSync(join(this.thumbsDir(id), `${row.sha256}.m.jpg`)));
      if (missing.length) await this.tools().run('medium', { dir: this.imagesDir(id), thumbs_dir: this.thumbsDir(id), files: missing.map((row) => row.file) }).catch(() => undefined);
      let next = 0;
      const worker = async (): Promise<void> => {
        while (!abort.signal.aborted) {
          const row = rows[next];
          next += 1;
          if (!row) return;
          try {
            const medium = join(this.thumbsDir(id), `${row.sha256}.m.jpg`);
            const bytes = readFileSync(existsSync(medium) ? medium : join(this.imagesDir(id), row.file));
            const mime = existsSync(medium) ? 'image/jpeg' : (sniffImage(bytes) ?? 'image/jpeg');
            const answer = await this.vision(who.principal, model, bytes, mime, prompt, abort.signal);
            const parsed = parseCaptionAnswer(answer, row.width, row.height);
            if (!parsed.caption && parsed.tags.length === 0) throw new Error('the model gave no caption');
            const current = this.ctx.db.get<ImageRow>('SELECT * FROM dataset_images WHERE dataset_id = ? AND id = ?', id, row.id);
            if (!current) continue;
            let flags = json<ImageFlag[]>(current.flags, []).filter((flag) => flag !== 'no_caption' && (parsed.nsfw === null || flag !== 'nsfw'));
            if (parsed.nsfw) flags = [...flags, 'nsfw'];
            const caption = parsed.caption || tagsToPhrase(parsed.tags);
            this.ctx.db.run(
              'UPDATE dataset_images SET caption = ?, tags = ?, flags = ?, face = COALESCE(?, face), subject = COALESCE(?, subject), updated_at = ? WHERE dataset_id = ? AND id = ?',
              caption, JSON.stringify(parsed.tags.length ? parsed.tags : json<string[]>(current.tags, [])), JSON.stringify([...new Set(flags)]),
              parsed.face ? JSON.stringify(parsed.face) : null, parsed.subject ? JSON.stringify(parsed.subject) : null, nowS(), id, row.id,
            );
          } catch (error) {
            if (abort.signal.aborted) return;
            failed += 1;
            lastError = errorMessage(error);
          } finally {
            task.done += 1;
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(input.concurrency, rows.length) }, () => worker()));
      this.library.setMeta(id, { detail: `Captioned ${task.done - failed} of ${rows.length} pictures${failed ? `; ${failed} failed (${lastError})` : ''}${abort.signal.aborted ? '; cancelled' : ''}` });
    })()
      .catch((error: unknown) => this.library.setMeta(id, { detail: `Captioning failed: ${errorMessage(error)}` }))
      .finally(() => this.library.tasks.delete(id));
    return this.store.get(who.principal, id);
  }

  // ---- versions -------------------------------------------------------------------------------------------------------

  snapshotRows(id: string, dir: string): void {
    writeFileSync(join(dir, 'images.json'), JSON.stringify(this.rows(id)), { mode: 0o640 });
  }

  restoreRows(id: string, dir: string): void {
    const file = join(dir, 'images.json');
    if (!existsSync(file)) return;
    const rows = json<ImageRow[]>(readFileSync(file, 'utf8'), []);
    this.ctx.db.transaction(() => {
      this.ctx.db.run('DELETE FROM dataset_images WHERE dataset_id = ?', id);
      for (const row of rows) {
        const keys = Object.keys(row).filter((key) => /^[a-z0-9_]+$/.test(key));
        this.ctx.db.run(`INSERT INTO dataset_images (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`, ...keys.map((key) => (row as Record<string, string | number | null>)[key] ?? null));
      }
    });
  }

  // ---- training (image LoRAs, ../image-loras.ts) ---------------------------------------------------------------------

  /**
   * The pictures an image LoRA trains on: not excluded, not flagged (a missing caption is not a flag here), each with
   * its file, its caption as written (no trigger or template: the LoRA run adds its own), its tags and its crop (set by
   * hand, or the bucket crop centred on the face or subject at `resolution`).
   */
  trainingItems(dataset: DatasetRow, resolution: number): { id: string; name: string; path: string; caption: string; tags: string[]; crop: [number, number, number, number] | null }[] {
    const list = aspectBuckets(resolution);
    return this.rows(dataset.id)
      .filter((row) => row.excluded !== 1 && !json<string[]>(row.flags, []).some((flag) => flag !== 'no_caption'))
      .map((row) => {
        const crop = json<StoredCrop | null>(row.crop, null);
        const face = json<StoredCrop | null>(row.face, null);
        const subject = json<StoredCrop | null>(row.subject, null);
        let box: Crop | null = crop && crop.auto !== true ? crop : null;
        if (!box) {
          const bucket = nearestBucket(row.width, row.height, list);
          box = cropFor(row.width, row.height, bucket, face ?? subject, Boolean(face));
        }
        return {
          id: row.id, name: row.name, path: join(this.imagesDir(dataset.id), row.file), caption: row.caption.trim(), tags: json<string[]>(row.tags, []),
          crop: box ? [Math.round(box.x), Math.round(box.y), Math.round(box.w), Math.round(box.h)] as [number, number, number, number] : null,
        };
      });
  }

  /** The dataset's trigger word ('' when none). */
  triggerOf(dataset: DatasetRow): string {
    return this.settingsOf(dataset).trigger;
  }

  // ---- export ---------------------------------------------------------------------------------------------------------

  /** Render an image export with the tool (captions with trigger and template applied, buckets chosen if missing). */
  async render(dataset: DatasetRow, request: DatasetExportRequest, out: string, signal: AbortSignal, progress: (done: number, total: number) => void): Promise<void> {
    const id = dataset.id;
    const { trigger, caption_template: template } = this.settingsOf(dataset);
    const list = aspectBuckets(request.resolution);
    const rows = this.rows(id).filter((row) => !(request.skip_flagged && (row.excluded === 1 || json<string[]>(row.flags, []).some((flag) => flag !== 'no_caption'))));
    if (rows.length === 0) throw new Error('no pictures to export (every one is flagged or excluded; untick "skip flagged")');
    const items = rows.map((row) => {
      const tags = json<string[]>(row.tags, []);
      let caption = row.caption;
      if (request.trigger && trigger) caption = template.includes('{trigger}') ? fillCaptionTemplate(template, { trigger, caption, tags, name: row.name }) : `${trigger}, ${stripTrigger(caption, trigger)}`;
      const crop = json<StoredCrop | null>(row.crop, null);
      const stored = json<{ w: number; h: number } | null>(row.bucket, null);
      const bucket = request.format === 'diffusion' ? (crop && crop.auto !== true ? nearestBucket(crop.w, crop.h, list) : stored && list.some((item) => item.w === stored.w && item.h === stored.h) ? stored : nearestBucket(row.width, row.height, list)) : null;
      const face = json<StoredCrop | null>(row.face, null);
      const subject = json<StoredCrop | null>(row.subject, null);
      const finalCrop = request.format === 'diffusion' && bucket ? (crop && (crop.auto !== true || (stored?.w === bucket.w && stored.h === bucket.h)) ? crop : cropFor(row.width, row.height, bucket, face ?? subject, Boolean(face))) : null;
      return {
        id: row.id, name: row.name, file: row.file, width: row.width, height: row.height, caption: caption.trim(), tags,
        crop: finalCrop ? { x: finalCrop.x, y: finalCrop.y, w: finalCrop.w, h: finalCrop.h } : null, bucket,
        mask: json<{ file?: string } | null>(row.mask, null)?.file ?? null, control: json<{ file?: string } | null>(row.control, null)?.file ?? null,
        split: row.split, extra: json<Record<string, unknown>>(row.extra, {}),
      };
    });
    const itemsFile = `${out}.items.tmp`;
    writeFileSync(itemsFile, items.map((item) => `${JSON.stringify(item)}\n`).join(''), { mode: 0o640 });
    try {
      await this.tools().run('render', { items: itemsFile, images_dir: this.imagesDir(id), out_zip: out, layout: request.format === 'parquet' ? 'hf' : request.format === 'jsonl' ? 'vlm' : request.format, resolution: request.resolution, instruction: request.instruction, name: dataset.name }, {
        signal,
        onProgress: (step) => progress(step.progress, step.total || items.length),
      });
    } finally {
      rmSync(itemsFile, { force: true });
    }
  }
}

/** The shape of a stored crop when only the four numbers are wanted. */
export function cropOnly(value: StoredCrop | null): Crop | null {
  return value ? { x: value.x, y: value.y, w: value.w, h: value.h } : null;
}
