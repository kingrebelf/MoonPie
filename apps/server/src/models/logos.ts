import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { isHubName } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { errorMessage, writeFileAtomic } from '../util/misc.js';
import type { HubClient } from './hub.js';

/** The largest logo kept. Hub avatars are a few KiB to ~200 KiB. */
export const LOGO_MAX_BYTES = 512 * 1024;
/** The whole cache; the logos used longest ago go first. */
export const LOGO_CACHE_MAX_BYTES = 32 * 1024 * 1024;
/** How long "this name has no logo" is remembered. */
const MISSING_TTL_MS = 24 * 3600_000;
/** After a failed fetch (hub offline, 429), how long before trying again. */
const RETRY_MS = 10 * 60_000;

const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

/** The picture's type from its first bytes. SVG and everything else is refused: only raster images reach the page. */
export function sniffImage(data: Buffer): keyof typeof TYPES | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (data.length >= 6 && /^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'gif';
  return null;
}

interface Meta {
  /** When the hub was last asked successfully. */
  fetched_at: number;
  /** The picture's extension, or null: the name has no avatar. */
  ext: keyof typeof TYPES | null;
  source: string | null;
}

export interface Logo {
  data: Buffer;
  type: string;
  /** Served from disk past its TTL because the hub could not be reached. */
  stale: boolean;
}

export interface LogoHooks {
  now?: () => number;
}

/**
 * The logos of model makers for the Models page: the Hugging Face avatar of a user or organisation, fetched by this
 * server through the hub client (API host, then the avatar CDN of `settings.models.logo_hosts`, every hop checked as
 * for downloads), checked to be a PNG, JPEG, WebP or GIF of at most 512 KiB, and kept in `state/hub-logos/` for
 * `logo_cache_days`. A stale logo is still served while the hub cannot be reached; a name without one is remembered
 * for a day. One fetch per name runs at a time.
 */
export class HubLogos {
  private readonly inflight = new Map<string, Promise<Logo | null>>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly dir: string,
    private readonly hub: HubClient,
    private readonly ttlDays: () => number,
    private readonly log: { warn: (obj: object, msg: string) => void } | null = null,
    private readonly hooks: LogoHooks = {},
  ) {}

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  private key(name: string): string {
    // Hub names are case-insensitive; the file name is the lower-case name (it only holds [a-z0-9._-]).
    return name.toLowerCase();
  }

  private readMeta(key: string): Meta | null {
    try {
      const meta = JSON.parse(readFileSync(join(this.dir, `${key}.json`), 'utf8')) as Meta;
      return typeof meta.fetched_at === 'number' ? meta : null;
    } catch {
      return null;
    }
  }

  private readImage(key: string, meta: Meta): Buffer | null {
    if (!meta.ext) return null;
    try {
      const data = readFileSync(join(this.dir, `${key}.${meta.ext}`));
      return sniffImage(data) === meta.ext ? data : null;
    } catch {
      return null;
    }
  }

  /** The logo of a hub user or organisation, or null when it has none (or logos are off and none is cached). */
  async get(name: string): Promise<Logo | null> {
    if (!isHubName(name)) throw new ApiError(400, 'invalid_request', `${name} is not a Hugging Face user or organisation name`);
    const key = this.key(name);
    const meta = this.readMeta(key);
    const cached = meta ? this.readImage(key, meta) : null;
    const age = meta ? this.now() - meta.fetched_at : Infinity;
    if (meta && cached && meta.ext && age < this.ttlDays() * 86_400_000) return { data: cached, type: TYPES[meta.ext] ?? 'application/octet-stream', stale: false };
    if (meta && !meta.ext && age < MISSING_TTL_MS) return null;
    const stale = (): Logo | null => (cached && meta?.ext ? { data: cached, type: TYPES[meta.ext] ?? 'application/octet-stream', stale: true } : null);
    // A recent failure: do not hammer an unreachable hub on every page view.
    if (this.now() - (this.failedAt.get(key) ?? -Infinity) < RETRY_MS) return stale();

    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.fetch(name, key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    try {
      return await pending;
    } catch (error) {
      this.failedAt.set(key, this.now());
      const old = stale();
      if (old) return old;
      if (error instanceof ApiError && (error.status === 404 || error.status === 400)) return null;
      throw error;
    }
  }

  private async fetch(name: string, key: string): Promise<Logo | null> {
    const url = await this.hub.avatarUrl(name);
    if (!url) {
      this.save(key, { fetched_at: this.now(), ext: null, source: null }, null);
      return null;
    }
    const image = await this.hub.logoImage(url, LOGO_MAX_BYTES);
    if (image.status === 404) {
      this.save(key, { fetched_at: this.now(), ext: null, source: url }, null);
      return null;
    }
    if (image.status !== 200) throw new ApiError(502, 'upstream_error', `the logo of ${name} answered HTTP ${image.status}`);
    if (image.truncated) throw new ApiError(502, 'upstream_error', `the logo of ${name} is larger than ${LOGO_MAX_BYTES} bytes`);
    const ext = sniffImage(image.body);
    if (!ext) {
      // An SVG or something else: never served. Remembered as "no logo" so the initials show.
      this.log?.warn({ name, type: image.type }, 'model library: a maker logo is not a PNG, JPEG, WebP or GIF; showing initials');
      this.save(key, { fetched_at: this.now(), ext: null, source: url }, null);
      return null;
    }
    this.save(key, { fetched_at: this.now(), ext, source: url }, image.body);
    this.failedAt.delete(key);
    return { data: image.body, type: TYPES[ext] ?? 'application/octet-stream', stale: false };
  }

  private save(key: string, meta: Meta, data: Buffer | null): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      for (const ext of Object.keys(TYPES)) if (ext !== meta.ext) rmSync(join(this.dir, `${key}.${ext}`), { force: true });
      if (data && meta.ext) writeFileAtomic(join(this.dir, `${key}.${meta.ext}`), data);
      writeFileAtomic(join(this.dir, `${key}.json`), JSON.stringify(meta));
      this.prune();
    } catch (error) {
      this.log?.warn({ key, error: errorMessage(error) }, 'model library: could not cache a maker logo');
    }
  }

  /** Keep the cache under its cap: the pictures written longest ago go first (with their meta files). */
  prune(max = LOGO_CACHE_MAX_BYTES): void {
    const files = readdirSync(this.dir).filter((file) => /\.(png|jpg|webp|gif)$/.test(file)).map((file) => {
      const stat = statSync(join(this.dir, file));
      return { file, size: stat.size, at: stat.mtimeMs };
    }).sort((a, b) => a.at - b.at);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    for (const f of files) {
      if (total <= max) break;
      rmSync(join(this.dir, f.file), { force: true });
      rmSync(join(this.dir, f.file.replace(/\.[a-z]+$/, '.json')), { force: true });
      total -= f.size;
    }
  }
}
