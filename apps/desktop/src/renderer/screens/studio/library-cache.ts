/**
 * Renderer helpers of the Dataset Library host (training.tsx): a blob: URL cache for image bytes fetched through main,
 * and batching of image uploads under the per-call cap of the IPC contract.
 */
import { DATASET_IMAGES_BATCH_MAX_BYTES, type LibraryBytes } from '../../../shared/training-api';

/**
 * blob: URLs of image bytes main fetched (thumbnails, pictures, logos, preview assets), most recently used last.
 * Bounded by count and bytes; an evicted URL is revoked. In-flight fetches are shared so a grid asks once per image.
 */
export class BlobUrlCache {
  private readonly urls = new Map<string, { url: string | null; bytes: number }>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private total = 0;
  constructor(
    private readonly maxEntries = 600,
    private readonly maxBytes = 256 * 1024 * 1024,
    private readonly make: (b: LibraryBytes) => string = (b) => URL.createObjectURL(new Blob([b.data as Uint8Array<ArrayBuffer>], { type: b.type })),
    private readonly revoke: (url: string) => void = (url) => URL.revokeObjectURL(url),
  ) {}

  get size(): number {
    return this.urls.size;
  }

  get(key: string, load: () => Promise<LibraryBytes | null>): Promise<string | null> {
    const hit = this.urls.get(key);
    if (hit) {
      this.urls.delete(key);
      this.urls.set(key, hit);
      return Promise.resolve(hit.url);
    }
    const inflight = this.pending.get(key);
    if (inflight) return inflight;
    const p = load()
      .then((b) => {
        const entry = { url: b ? this.make(b) : null, bytes: b?.data.byteLength ?? 0 };
        this.urls.set(key, entry);
        this.total += entry.bytes;
        this.evict();
        return entry.url;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, p);
    return p;
  }

  private evict(): void {
    for (const [key, entry] of this.urls) {
      if (this.urls.size <= this.maxEntries && this.total <= this.maxBytes) break;
      if (this.urls.size === 1) break;
      this.urls.delete(key);
      this.total -= entry.bytes;
      if (entry.url) this.revoke(entry.url);
    }
  }
}

/** Files split into batches of at most `max` bytes for main (a single bigger file, a zip say, goes alone). */
export function uploadBatches<T extends { size: number }>(files: readonly T[], max = DATASET_IMAGES_BATCH_MAX_BYTES, maxCount = 500): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length && (bytes + f.size > max || cur.length >= maxCount)) {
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
