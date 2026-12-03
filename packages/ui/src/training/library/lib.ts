/**
 * Pure helpers of the Dataset Library screens (no React): library fields with defaults, filters, download numbers,
 * upload batching, the row editor's field access, crops and selection. Tests import them directly.
 */
import {
  METHOD_FORMATS, TRAINING_METHODS,
  type Crop, type Dataset, type DatasetDownloadProgress, type DatasetDownloadsView, type DatasetFormat, type DatasetLibraryFields, type DatasetRowsEdit, type DatasetTemplate,
  type TrainingMethod,
} from '@moonpie/shared';
import { formatBytes } from '../../lib/format';
import { FORMAT_FIELDS } from '../model';

/* ------------------------------------------------------------------ library fields */

export const LIBRARY_DEFAULTS: DatasetLibraryFields = {
  modality: 'text', image_kind: null, tags: [], description: '', version: 1, disk_bytes: 0, images: 0, parent_id: null, hub: null, download: null, task: null, account: null,
};

/** The dataset's library fields; a server without the library gives the defaults (a text dataset). */
export function libOf(ds: Dataset): DatasetLibraryFields {
  return ds.library ?? { ...LIBRARY_DEFAULTS, disk_bytes: ds.bytes };
}
export const isImageDataset = (ds: Dataset): boolean => libOf(ds).modality === 'image';

/** Something is happening to it: the studio polls faster. */
export function isBusyDataset(ds: Dataset): boolean {
  const lib = ds.library;
  return ds.state === 'importing' || ds.state === 'generating' || ds.state === 'downloading' || Boolean(lib?.task) || (lib?.download != null && ['queued', 'downloading', 'converting'].includes(lib.download.state));
}

export interface LibraryFilter {
  q: string;
  tags: string[];
  modality: '' | 'text' | 'image';
  /** A text format, or `image:<kind>`. */
  format: string;
}
export const EMPTY_FILTER: LibraryFilter = { q: '', tags: [], modality: '', format: '' };

export function filterLibrary(list: readonly Dataset[], f: LibraryFilter): Dataset[] {
  const q = f.q.trim().toLowerCase();
  return list.filter((ds) => {
    const lib = libOf(ds);
    if (f.modality && lib.modality !== f.modality) return false;
    if (f.format) {
      if (f.format.startsWith('image:')) {
        if (lib.modality !== 'image' || lib.image_kind !== f.format.slice(6)) return false;
      } else if (lib.modality === 'image' || ds.format !== f.format) return false;
    }
    if (f.tags.length && !f.tags.every((t) => lib.tags.includes(t))) return false;
    if (q) {
      const hay = [ds.name, ds.origin ?? '', lib.description, lib.hub?.repo ?? '', ...lib.tags].join('\n').toLowerCase();
      if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
    }
    return true;
  });
}

/** Tags in use, most used first (when the host has no `tags()` answer yet). */
export function tagCounts(list: readonly Dataset[]): { tag: string; count: number }[] {
  const n = new Map<string, number>();
  for (const ds of list) for (const t of libOf(ds).tags) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** Tags typed as "a, b c" → a clean, unique list (max 20, 40 chars each, like the schema). */
export function cleanTags(tags: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of tags) {
    const t = raw.trim().slice(0, 40);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 20);
}

/* ------------------------------------------------------------------ downloads */

export function speedText(bps: number): string {
  return bps > 0 ? `${formatBytes(bps)}/s` : '–';
}

export function etaText(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s) || s < 0) return '';
  if (s < 60) return `${Math.max(1, Math.round(s))} s left`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min left`;
  const h = Math.floor(m / 60);
  return `${h} h ${m % 60} min left`;
}

/** "2 connections · 5 MB/s" (0 bytes/s: no limit). */
export function throttleText(limits: DatasetDownloadsView['limits'] | null | undefined): string {
  if (!limits) return '';
  const conn = `${limits.connections} connection${limits.connections === 1 ? '' : 's'}`;
  return limits.max_bytes_per_s > 0 ? `${conn} · ${formatBytes(limits.max_bytes_per_s, 0)}/s` : `${conn} · no speed limit`;
}

export function downloadFraction(p: Pick<DatasetDownloadProgress, 'bytes' | 'total' | 'files_done' | 'files_total' | 'state'>): number | null {
  if (p.state === 'done') return 1;
  if (p.total && p.total > 0) return Math.min(1, p.bytes / p.total);
  if (p.files_total > 0) return Math.min(1, p.files_done / p.files_total);
  return null;
}

export const isActiveDownload = (p: Pick<DatasetDownloadProgress, 'state'>): boolean => p.state === 'queued' || p.state === 'downloading' || p.state === 'converting';

/* ------------------------------------------------------------------ uploads */

export const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i;
export const CAPTION_EXT = /\.(txt|caption|json)$/i;
export const ZIP_EXT = /\.zip$/i;
export const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,.gif,.bmp,.tif,.tiff,.txt,.caption,.json,.zip,image/*';

/** Files the image upload sends (pictures, caption files, zips); the rest is listed as skipped. */
export function sortUploads<T extends { name: string; path?: string }>(files: readonly T[]): { send: T[]; skipped: T[] } {
  const send: T[] = [];
  const skipped: T[] = [];
  for (const f of files) {
    const n = f.path ?? f.name;
    if (/(^|\/)(\.|__MACOSX\/)/.test(n)) skipped.push(f);
    else if (IMAGE_EXT.test(n) || CAPTION_EXT.test(n) || ZIP_EXT.test(n)) send.push(f);
    else skipped.push(f);
  }
  return { send, skipped };
}

/**
 * Batches for upload: at most `maxCount` files or `maxBytes` per call (a single bigger file goes alone). A caption
 * file travels in the same batch as the picture of the same name where possible, so the server can pair them.
 */
export function batchFiles<T extends { size: number; name: string; path?: string }>(files: readonly T[], maxCount = 40, maxBytes = 64 * 1024 * 1024): T[][] {
  const stem = (f: T) => (f.path ?? f.name).replace(/\.[^./]+$/, '');
  const sorted = [...files].sort((a, b) => stem(a).localeCompare(stem(b)) || (CAPTION_EXT.test(a.name) ? 1 : 0) - (CAPTION_EXT.test(b.name) ? 1 : 0));
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const f of sorted) {
    const pairsWithLast = cur.length > 0 && CAPTION_EXT.test(f.name) && stem(cur[cur.length - 1]!) === stem(f);
    if (cur.length && !pairsWithLast && (cur.length >= maxCount || bytes + f.size > maxBytes)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.size;
  }
  if (cur.length) out.push(cur);
  return out;
}

interface FsEntry { isFile: boolean; isDirectory: boolean; name: string; fullPath?: string }
interface FsFileEntry extends FsEntry { file(ok: (f: File) => void, fail?: (e: unknown) => void): void }
interface FsDirEntry extends FsEntry { createReader(): { readEntries(ok: (list: FsEntry[]) => void, fail?: (e: unknown) => void): void } }

/** Walks a dropped folder entry (webkitGetAsEntry) and returns each file with its folder-relative path. */
async function walkEntry(entry: FsEntry, prefix: string, out: { file: File; path?: string }[], limit: number): Promise<void> {
  if (out.length >= limit) return;
  if (entry.isFile) {
    const file = await new Promise<File | null>((ok) => (entry as FsFileEntry).file(ok, () => ok(null)));
    if (file) out.push({ file, path: `${prefix}${entry.name}` });
    return;
  }
  if (!entry.isDirectory) return;
  const reader = (entry as FsDirEntry).createReader();
  // readEntries answers in chunks (100 in Chrome): read until it gives an empty list.
  for (;;) {
    const list = await new Promise<FsEntry[]>((ok) => reader.readEntries(ok, () => ok([])));
    if (!list.length) break;
    for (const e of list) await walkEntry(e, `${prefix}${entry.name}/`, out, limit);
    if (out.length >= limit) return;
  }
}

/** Files of a drop: plain files, and folders walked recursively with their relative paths. */
export async function filesFromDrop(dt: DataTransfer, limit = 20_000): Promise<{ file: File; path?: string }[]> {
  const out: { file: File; path?: string }[] = [];
  const items = dt.items ? [...dt.items] : [];
  const entries = items.map((it) => (it.kind === 'file' && typeof (it as { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry === 'function' ? (it as unknown as { webkitGetAsEntry(): FsEntry | null }).webkitGetAsEntry() : null));
  if (entries.some((e) => e?.isDirectory)) {
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e) await walkEntry(e, '', out, limit);
      else {
        const f = items[i]?.getAsFile();
        if (f) out.push({ file: f });
      }
    }
    return out;
  }
  for (const f of [...(dt.files ?? [])].slice(0, limit)) out.push({ file: f });
  return out;
}

/** Files of an <input type=file webkitdirectory>: their `webkitRelativePath`. */
export function filesFromInput(list: FileList | null): { file: File; path?: string }[] {
  return [...(list ?? [])].map((file) => {
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    return rel ? { file, path: rel } : { file };
  });
}

/* ------------------------------------------------------------------ rows */

/** The stored column of a format field: the mapping's, else the field's own name. */
export const columnOf = (mapping: Record<string, string>, field: string): string => mapping[field] || field;

export interface ChatTurn { role: string; content: string }

/** Messages of a chat cell, ShareGPT (from/value) or ChatML (role/content), or a JSON string of them. */
export function readTurns(v: unknown): { turns: ChatTurn[]; style: 'chatml' | 'sharegpt' } {
  let list = v;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch {
      return { turns: list ? [{ role: 'user', content: list as string }] : [], style: 'chatml' };
    }
  }
  if (!Array.isArray(list)) return { turns: [], style: 'chatml' };
  const sharegpt = list.some((m) => m && typeof m === 'object' && 'from' in (m as object));
  const turns = list.map((m) => {
    const o = (m ?? {}) as Record<string, unknown>;
    const raw = String(o['role'] ?? o['from'] ?? 'user').toLowerCase();
    const role = raw === 'human' ? 'user' : raw === 'gpt' || raw === 'model' || raw === 'bot' ? 'assistant' : raw;
    return { role, content: String(o['content'] ?? o['value'] ?? '') };
  });
  return { turns, style: sharegpt ? 'sharegpt' : 'chatml' };
}

export function writeTurns(turns: readonly ChatTurn[], style: 'chatml' | 'sharegpt'): Record<string, string>[] {
  if (style === 'sharegpt') return turns.map((t) => ({ from: t.role === 'user' ? 'human' : t.role === 'assistant' ? 'gpt' : t.role, value: t.content }));
  return turns.map((t) => ({ role: t.role, content: t.content }));
}

/** A new, empty row in the stored columns of the format. */
export function emptyRow(format: DatasetFormat, mapping: Record<string, string> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of FORMAT_FIELDS[format]) {
    const col = columnOf(mapping, f.field);
    out[col] = f.field === 'messages' ? [{ role: 'user', content: '' }, { role: 'assistant', content: '' }] : f.field === 'label' ? true : '';
  }
  return out;
}

/** What keeps a row from being trained on (null: fine). Mirrors the server's `_usable`. */
export function rowProblem(format: DatasetFormat, mapping: Record<string, string>, row: Record<string, unknown>): string | null {
  for (const f of FORMAT_FIELDS[format]) {
    if (!f.required) continue;
    const v = row[columnOf(mapping, f.field)];
    if (f.field === 'messages') {
      const { turns } = readTurns(v);
      if (!turns.some((t) => t.role === 'assistant' && t.content.trim())) return 'No assistant answer.';
      continue;
    }
    if (f.field === 'label') {
      if (typeof v !== 'boolean' && v !== 'true' && v !== 'false' && v !== 1 && v !== 0) return 'Mark it good or bad.';
      continue;
    }
    if (v == null || (typeof v === 'string' && !v.trim())) return `${f.label} is empty.`;
  }
  return null;
}

/** The server's `_usable` of a row: true, or the reason (false / a sentence) it cannot be used. */
export function usableNote(row: Record<string, unknown>): string | null {
  const u = row['_usable'];
  if (u === undefined || u === true) return null;
  if (typeof u === 'string') return u || 'Not usable';
  return 'The trainer cannot use this row.';
}

/** A row without the editor's own keys. */
export function stripMeta(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (k !== '_usable' && k !== '_raw') out[k] = v;
  return out;
}

/** The edit to send: changed rows, deleted rows and new rows. */
export function rowsEdit(
  edited: ReadonlyMap<number, Record<string, unknown>>,
  deleted: ReadonlySet<number>,
  appended: readonly Record<string, unknown>[],
  opts: { snapshot: boolean; base_version?: number },
): Partial<DatasetRowsEdit> {
  const set = [...edited].filter(([i]) => !deleted.has(i)).map(([index, row]) => ({ index, row: stripMeta(row) }));
  const out: Partial<DatasetRowsEdit> = { set, delete: [...deleted].sort((a, b) => a - b), append: appended.map(stripMeta), snapshot: opts.snapshot };
  if (opts.base_version) out.base_version = opts.base_version;
  return out;
}

/** A 409 from the host: someone else changed the dataset since it was read. */
export function isConflict(e: unknown): boolean {
  if (e && typeof e === 'object' && (e as { status?: unknown }).status === 409) return true;
  return e instanceof Error && /\b409\b|conflict|changed since|stale|newer version/i.test(e.message);
}

export const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Parsed rows (any columns) → rows of the format's stored columns, through the chosen column per field. */
export function applyImportMapping(rows: readonly Record<string, unknown>[], format: DatasetFormat, pick: Record<string, string>, target: Record<string, string> = {}): Record<string, unknown>[] {
  return rows.map((r) => {
    const out: Record<string, unknown> = {};
    for (const f of FORMAT_FIELDS[format]) {
      const src = pick[f.field];
      if (!src) continue;
      let v = r[src];
      if (f.field === 'label' && typeof v === 'string') v = /^(true|1|yes|good|up|👍)$/i.test(v.trim());
      out[columnOf(target, f.field)] = v;
    }
    return out;
  });
}

/* ------------------------------------------------------------------ runs */

/** The method a run of this dataset should use: the current one when it fits, else the first that does (SFT first). */
export function methodForFormat(current: TrainingMethod, format: DatasetFormat): TrainingMethod {
  if (METHOD_FORMATS[current].includes(format)) return current;
  return TRAINING_METHODS.find((m) => m !== 'pretrain' && METHOD_FORMATS[m].includes(format)) ?? 'sft';
}

/* ------------------------------------------------------------------ templates */

export function templateGroups(list: readonly DatasetTemplate[]): { text: DatasetTemplate[]; image: DatasetTemplate[] } {
  return { text: list.filter((t) => t.modality === 'text'), image: list.filter((t) => t.modality === 'image') };
}

/* ------------------------------------------------------------------ split */

/** Three shares that add up to 1 after one of them moved (the others give way in proportion). */
export function rebalance(shares: { train: number; val: number; test: number }, key: 'train' | 'val' | 'test', value: number): { train: number; val: number; test: number } {
  const v = Math.min(1, Math.max(0, value));
  const others = (['train', 'val', 'test'] as const).filter((k) => k !== key);
  const rest = others.reduce((n, k) => n + shares[k], 0);
  const left = 1 - v;
  const out = { ...shares, [key]: v };
  for (const k of others) out[k] = rest > 0 ? (shares[k] / rest) * left : left / others.length;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return { train: round(out.train), val: round(out.val), test: round(out.test) };
}

/* ------------------------------------------------------------------ selection */

/** Click / shift-click / ctrl-click selection over an ordered list of ids. */
export function clickSelect(order: readonly string[], selected: ReadonlySet<string>, anchor: string | null, id: string, mode: 'single' | 'toggle' | 'range'): Set<string> {
  if (mode === 'range' && anchor && order.includes(anchor)) {
    const a = order.indexOf(anchor);
    const b = order.indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const out = new Set(selected);
    for (const x of order.slice(lo, hi + 1)) out.add(x);
    return out;
  }
  if (mode === 'toggle' || mode === 'range') {
    const out = new Set(selected);
    if (out.has(id)) out.delete(id);
    else out.add(id);
    return out;
  }
  return selected.size === 1 && selected.has(id) ? new Set() : new Set([id]);
}

/* ------------------------------------------------------------------ crops */

/** The crop as percentages of the picture (for an overlay on a thumbnail). */
export function cropBox(crop: Crop | null | undefined, width: number, height: number): { left: string; top: string; width: string; height: string } | null {
  if (!crop || width <= 0 || height <= 0) return null;
  const pct = (n: number) => `${Math.max(0, Math.min(100, n * 100)).toFixed(2)}%`;
  return { left: pct(crop.x / width), top: pct(crop.y / height), width: pct(crop.w / width), height: pct(crop.h / height) };
}

export const ASPECT_PRESETS: readonly { id: string; label: string; ratio: number | null }[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '2:3', label: '2:3', ratio: 2 / 3 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '3:4', label: '3:4', ratio: 3 / 4 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '9:16', label: '9:16', ratio: 9 / 16 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
];

/** Inside the picture, whole pixels, at least 8 px. */
export function clampCrop(c: Crop, width: number, height: number): Crop {
  const w = Math.max(8, Math.min(width, Math.round(c.w)));
  const h = Math.max(8, Math.min(height, Math.round(c.h)));
  const x = Math.max(0, Math.min(width - w, Math.round(c.x)));
  const y = Math.max(0, Math.min(height - h, Math.round(c.y)));
  return { x, y, w, h };
}

/** The largest crop of this aspect around the current crop's centre. */
export function fitAspect(c: Crop, ratio: number, width: number, height: number): Crop {
  let w = c.w;
  let h = w / ratio;
  if (h > height) {
    h = height;
    w = h * ratio;
  }
  if (w > width) {
    w = width;
    h = w / ratio;
  }
  const cx = c.x + c.w / 2;
  const cy = c.y + c.h / 2;
  return clampCrop({ x: cx - w / 2, y: cy - h / 2, w, h }, width, height);
}

export type CropHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se';

/** A crop dragged by a handle by (dx, dy) source pixels, keeping the aspect when one is set. */
export function dragCrop(start: Crop, handle: CropHandle, dx: number, dy: number, ratio: number | null, width: number, height: number): Crop {
  if (handle === 'move') {
    return { ...start, x: Math.max(0, Math.min(width - start.w, Math.round(start.x + dx))), y: Math.max(0, Math.min(height - start.h, Math.round(start.y + dy))) };
  }
  const left = handle === 'nw' || handle === 'sw';
  const top = handle === 'nw' || handle === 'ne';
  // The corner opposite the handle stays put.
  const ax = left ? start.x + start.w : start.x;
  const ay = top ? start.y + start.h : start.y;
  let w = Math.max(8, left ? start.w - dx : start.w + dx);
  let h = Math.max(8, top ? start.h - dy : start.h + dy);
  const maxW = left ? ax : width - ax;
  const maxH = top ? ay : height - ay;
  w = Math.min(w, maxW);
  h = Math.min(h, maxH);
  if (ratio) {
    if (w / h > ratio) w = h * ratio;
    else h = w / ratio;
  }
  return clampCrop({ x: left ? ax - w : ax, y: top ? ay - h : ay, w, h }, width, height);
}

/** The bucket (w × h) label of an image. */
export const bucketText = (b: { w: number; h: number } | null | undefined): string => (b ? `${b.w}×${b.h}` : '');
