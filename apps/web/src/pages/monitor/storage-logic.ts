import { STORAGE_KINDS, type StorageDriveType, type StorageFilesystem, type StorageKind, type StorageNode } from '../../api';
import type { BarSegment } from '@moonpie/ui/charts';

/** Sizes as file managers write them: steps of 1024, called GB and TB. */
export function size(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let v = Math.max(0, bytes);
  let u = 0;
  while (v >= 999.5 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 || v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[u]}`;
}

export const KIND_META: Record<StorageKind, { label: string; hint: string; color: string }> = {
  models: { label: 'AI models', hint: 'Weights: safetensors, GGUF, NInfer, large .bin', color: 'var(--mp-series-1)' },
  images: { label: 'Images and 3D', hint: 'Pictures, textures, meshes, Blender files', color: 'var(--mp-series-2)' },
  video: { label: 'Video', hint: 'MP4, MKV, WebM ...', color: 'var(--mp-series-3)' },
  audio: { label: 'Sound', hint: 'WAV, MP3, FLAC ...', color: 'var(--mp-series-4)' },
  archives: { label: 'Archives and disk images', hint: 'Zip, tar, ISO, packages', color: 'var(--mp-series-5)' },
  data: { label: 'Databases, logs and datasets', hint: 'SQLite, logs, CSV, Parquet', color: 'var(--mp-series-6)' },
  code: { label: 'Programs and code', hint: 'Libraries, programs, source, documents', color: 'var(--mp-series-7)' },
  other: { label: 'Everything else', hint: 'Files with no known ending, and folders themselves', color: 'var(--mp-series-other)' },
};

export const TYPE_LABEL: Record<StorageDriveType | 'network', string> = { nvme: 'NVMe SSD', ssd: 'SSD', hdd: 'Hard drive', virtual: 'Virtual disk', network: 'Network drive', unknown: 'Drive' };

export type Fullness = 'ok' | 'warn' | 'full';
export const fullness = (pct: number): Fullness => (pct >= 90 ? 'full' : pct >= 80 ? 'warn' : 'ok');

/** Space in use that the scan did not account for: folders it may not open, and what changed since. */
export const unseen = (fs: StorageFilesystem): number => (fs.usage ? Math.max(0, fs.used_bytes - fs.usage.bytes) : 0);

/** How far the scanned files add up past the space in use, when that is enough to notice. */
export const surplus = (fs: StorageFilesystem): number => {
  const over = fs.usage ? fs.usage.bytes - fs.used_bytes : 0;
  return over > fs.used_bytes * 0.02 ? over : 0;
};

/** Used space by kind of file, then what the scan could not see, then free: adds up to the file system's size. */
export function segmentsOf(fs: StorageFilesystem): BarSegment[] {
  const out: BarSegment[] = [];
  const usage = fs.usage;
  if (usage && usage.bytes > 0) {
    // Files deleted since the scan would otherwise push the bar past what is in use now.
    const scale = Math.min(1, fs.used_bytes / usage.bytes);
    for (const kind of STORAGE_KINDS) {
      const use = usage.kinds.find((k) => k.kind === kind);
      if (use && use.bytes > 0) out.push({ id: kind, label: KIND_META[kind].label, value: use.bytes * scale, color: KIND_META[kind].color });
    }
    if (unseen(fs) > 0) out.push({ id: 'unseen', label: 'Not scanned', value: unseen(fs), color: 'var(--mp-series-other)', variant: 'soft', detail: 'Folders Moon-Pie may not open, or changed since the scan' });
  } else {
    out.push({ id: 'used', label: 'Used', value: fs.used_bytes, color: fullness(fs.used_pct) === 'full' ? 'var(--mp-danger)' : 'var(--mp-series-3)' });
  }
  if (fs.reserved_bytes > 0) out.push({ id: 'reserved', label: 'Reserved for the system', value: fs.reserved_bytes, color: 'var(--mp-ink-4)', variant: 'soft' });
  out.push({ id: 'free', label: 'Free', value: fs.free_bytes, variant: 'empty' });
  return out;
}

/** One plain sentence about where the space is heading. */
export function trendText(fs: StorageFilesystem): string {
  const t = fs.trend;
  if (!t) return 'Not enough history yet (needs a day)';
  const perDay = Math.abs(t.bytes_per_day);
  if (perDay < fs.total_bytes * 0.0001) return 'Steady';
  if (t.bytes_per_day < 0) return `Shrinking ${size(perDay)} a day`;
  const full = t.full_in_days;
  return `Growing ${size(perDay)} a day${full == null ? '' : full < 1 ? ', full within a day' : full < 60 ? `, full in about ${Math.round(full)} days` : `, full in about ${Math.round(full / 30)} months`}`;
}

// ------------------------------------------------------------------ treemap

export interface Rect { x: number; y: number; w: number; h: number }

/**
 * Squarified treemap (Bruls, Huizing, van Wijk): areas in proportion to `values` (largest first), each as close to
 * a square as the row allows. Returns one rectangle per value, in order.
 */
export function squarify(values: readonly number[], box: Rect): Rect[] {
  const total = values.reduce((a, v) => a + v, 0);
  const out: Rect[] = [];
  if (total <= 0 || box.w <= 0 || box.h <= 0) return values.map(() => ({ x: box.x, y: box.y, w: 0, h: 0 }));
  const scale = (box.w * box.h) / total;
  const areas = values.map((v) => Math.max(0, v) * scale);
  let { x, y, w, h } = box;
  const worst = (row: number, max: number, min: number, side: number): number => Math.max((side * side * max) / (row * row), (row * row) / (side * side * min));
  for (let i = 0; i < areas.length; ) {
    const side = Math.min(w, h);
    let sum = areas[i] as number;
    let end = i + 1;
    while (end < areas.length) {
      const next = sum + (areas[end] as number);
      if ((areas[end] as number) <= 0 || worst(next, areas[i] as number, areas[end] as number, side) > worst(sum, areas[i] as number, areas[end - 1] as number, side)) break;
      sum = next;
      end++;
    }
    const thick = side > 0 ? sum / side : 0;
    let at = 0;
    for (; i < end; i++) {
      const len = thick > 0 ? (areas[i] as number) / thick : 0;
      out.push(w >= h ? { x, y: y + at, w: thick, h: len } : { x: x + at, y, w: len, h: thick });
      at += len;
    }
    if (w >= h) {
      x += thick;
      w = Math.max(0, w - thick);
    } else {
      y += thick;
      h = Math.max(0, h - thick);
    }
  }
  return out;
}

export interface Tile {
  /** Child names from the folder on screen; empty for "small files". */
  path: string[];
  name: string;
  node: StorageNode | null;
  bytes: number;
  rect: Rect;
  /** A frame with its own tiles inside. */
  frame: boolean;
  level: number;
}

export const REST = 'Small files and folders';
const HEAD = 24;
const MAX_LEVEL = 4;

/** Tiles of `node`'s children, and inside the ones with room, of theirs. */
export function tilesOf(node: StorageNode, box: Rect, level = 0, path: string[] = []): Tile[] {
  const children = node.children ?? [];
  const rest = node.bytes - children.reduce((a, c) => a + c.bytes, 0);
  const items: { node: StorageNode | null; bytes: number }[] = children.map((c) => ({ node: c, bytes: c.bytes }));
  if (rest > node.bytes * 0.001) items.push({ node: null, bytes: rest });
  items.sort((a, b) => b.bytes - a.bytes);
  const rects = squarify(items.map((i) => i.bytes), box);
  return items.flatMap((item, i) => {
    const rect = rects[i] as Rect;
    const at = item.node ? [...path, item.node.name] : path;
    const frame = level < MAX_LEVEL && !!item.node?.children?.length && rect.w > 150 && rect.h > 110;
    const tile: Tile = { path: at, name: item.node?.name ?? REST, node: item.node, bytes: item.bytes, rect, frame, level };
    return frame ? [tile, ...tilesOf(item.node as StorageNode, { x: rect.x + 5, y: rect.y + HEAD, w: rect.w - 10, h: rect.h - HEAD - 5 }, level + 1, at)] : [tile];
  });
}

/** Follow child names down from the root, as far as they still exist (a new scan may have lost some). */
export function walkTo(root: StorageNode, path: readonly string[]): { node: StorageNode; path: string[] } {
  let node = root;
  const found: string[] = [];
  for (const name of path) {
    const next = node.children?.find((c) => c.name === name);
    if (!next?.children?.length) break;
    node = next;
    found.push(name);
  }
  return { node, path: found };
}
