import type { Settings } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { errorMessage } from '../util/misc.js';
import { SsrfError, guardedStream, type Resolver } from '../util/ssrf.js';
import { hostAllowed } from '../admin/model-download.js';
import { isHubName } from '@moonpie/shared';
import { GgufError, GgufNeedMore, parseGgufHeader, summarizeGguf, type GgufSummary } from './gguf.js';

/** Hooks for tests (a local fake hub). Code only: never request data, never `config.json`. */
export interface HubHooks {
  /** The hub's origin. Default `https://huggingface.co`. */
  baseUrl?: string;
  resolver?: Resolver;
  allowAddresses?: readonly string[];
  allowHttp?: boolean;
  /** Hosts a file request may be redirected to, beyond `settings.models.download_hosts`. */
  extraHosts?: readonly string[];
}

/** A hub model as the list and detail endpoints return it (the fields this server reads). */
export interface HubModelJson {
  id: string;
  author?: string;
  sha?: string;
  downloads?: number;
  likes?: number;
  trendingScore?: number;
  lastModified?: string;
  pipeline_tag?: string;
  gated?: boolean | string;
  private?: boolean;
  disabled?: boolean;
  tags?: string[];
  cardData?: { base_model?: string | string[]; license?: string; tags?: string[] } & Record<string, unknown>;
  gguf?: { total?: number; architecture?: string; context_length?: number; chat_template?: string; totalFileSize?: number } & Record<string, unknown>;
  siblings?: { rfilename: string; size?: number; lfs?: { sha256?: string; size?: number } }[];
  safetensors?: { total?: number } | null;
}

interface CacheEntry {
  at: number;
  value: unknown;
}

const JSON_MAX = 8 * 1024 * 1024;
const README_MAX = 64 * 1024;
/** The first bytes of a GGUF read remotely: enough for every architecture key (the tokenizer arrays come after them). */
export const REMOTE_HEADER_BYTES = 2 * 1024 * 1024;

/**
 * A small client for the public Hugging Face API, for the model library: search, repository details with file sizes,
 * README text and the first bytes of a GGUF (HTTP Range).
 *
 * - **Where to**: the API host only (`huggingface.co`); a file read may follow redirects to the hosts of
 *   `settings.models.download_hosts` (the CDN). Every hop is resolved, required to be public and pinned
 *   (`guardedStream`), as for downloads.
 * - **Token**: `secrets/hf-token`, sent to the API host only, never to a CDN.
 * - **Budget**: at most `settings.models.hub_requests_per_min` requests a minute for the whole server (429 beyond);
 *   answers are cached `hub_cache_ttl_s` seconds.
 */
export class HubClient {
  private readonly cache = new Map<string, CacheEntry>();
  private stamps: number[] = [];
  /** Logo requests have a budget of their own, so a page of logos never starves search and repository reads. */
  private logoStamps: number[] = [];
  private readonly base: URL;

  constructor(
    private readonly settings: () => Settings['models'],
    private readonly token: () => string | null,
    private readonly hooks: HubHooks = {},
  ) {
    this.base = new URL(hooks.baseUrl ?? 'https://huggingface.co');
  }

  /** The hub origin (for building `resolve` URLs a download uses). */
  get origin(): string {
    return this.base.origin;
  }

  private ttlMs(): number {
    return this.settings().hub_cache_ttl_s * 1000;
  }

  private cached<T>(key: string): { value: T; age: number } | null {
    const entry = this.cache.get(key);
    if (!entry) return null;
    const age = Date.now() - entry.at;
    if (age > this.ttlMs()) {
      this.cache.delete(key);
      return null;
    }
    return { value: entry.value as T, age };
  }

  private store(key: string, value: unknown): void {
    if (this.cache.size > 500) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100);
      for (const [k] of oldest) this.cache.delete(k);
    }
    this.cache.set(key, { at: Date.now(), value });
  }

  /** Take one request from the per-minute budget (the logos' own one for `logo`), or answer 429. */
  private spend(logo = false): void {
    const now = Date.now();
    const stamps = (logo ? this.logoStamps : this.stamps).filter((at) => now - at < 60_000);
    if (logo) this.logoStamps = stamps;
    else this.stamps = stamps;
    const limit = this.settings().hub_requests_per_min;
    if (stamps.length >= limit) {
      const wait = Math.ceil((60_000 - (now - (stamps[0] ?? now))) / 1000);
      throw new ApiError(429, 'rate_limited', `the model library asked Hugging Face ${limit} times in the last minute (settings.models.hub_requests_per_min); try again in ${wait} s`, { retryAfterS: wait });
    }
    stamps.push(now);
  }

  private apiHost(url: URL): boolean {
    return url.hostname.toLowerCase() === this.base.hostname.toLowerCase() && url.protocol === this.base.protocol && url.port === this.base.port;
  }

  private checkProtocol(url: URL): void {
    if (url.protocol !== 'https:' && !(this.hooks.allowHttp && url.protocol === 'http:')) throw new ApiError(400, 'invalid_request', 'only https is used to reach Hugging Face');
    if (url.username || url.password) throw new ApiError(400, 'invalid_request', 'URLs with credentials are not used');
  }

  /** GET a URL and read at most `max` bytes. `files`: redirects to the download hosts are allowed. */
  private async get(url: URL, options: { max: number; files?: boolean; logo?: boolean; range?: string; accept?: string; timeoutMs?: number }): Promise<{ status: number; headers: Record<string, string>; body: Buffer; url: string }> {
    this.spend(options.logo === true);
    const token = this.token();
    const fileHosts = [...this.settings().download_hosts, ...(this.hooks.extraHosts ?? [])];
    const logoHosts = this.settings().logo_hosts;
    if (options.logo && logoHosts.length === 0) throw new ApiError(404, 'not_found', 'logos are off on this server (settings.models.logo_hosts is empty)');
    let response;
    try {
      response = await guardedStream(url.toString(), {
        headers: { accept: options.accept ?? 'application/json', 'accept-encoding': 'identity', ...(options.range ? { range: options.range } : {}) },
        headersFor: (hop): Record<string, string> => (token && this.apiHost(hop) ? { authorization: `Bearer ${token}` } : {}),
        timeoutMs: options.timeoutMs ?? 20_000,
        maxRedirects: 5,
        checkUrl: (hop) => {
          this.checkProtocol(hop);
          if (this.apiHost(hop)) return;
          if (options.files && hostAllowed(hop.hostname, fileHosts)) return;
          // A logo lives on the avatar CDN only; the API host above answers where it is.
          if (options.logo && hostAllowed(hop.hostname, [...logoHosts, ...(this.hooks.extraHosts ?? [])])) return;
          throw new SsrfError(`${hop.hostname} is not a Hugging Face host this server may contact`);
        },
        resolver: this.hooks.resolver,
        allowAddresses: this.hooks.allowAddresses,
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'upstream_error', `Hugging Face could not be reached: ${errorMessage(error)}`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      response.body.on('data', (chunk: Buffer) => {
        if (size >= options.max) return;
        const room = options.max - size;
        chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
        size += Math.min(chunk.length, room);
        if (size >= options.max) {
          response.body.destroy();
          resolve();
        }
      });
      response.body.on('end', resolve);
      response.body.on('close', resolve);
      response.body.on('error', (error) => (size >= options.max ? resolve() : reject(error)));
    }).catch((error: unknown) => {
      throw new ApiError(502, 'upstream_error', `the answer from Hugging Face broke off: ${errorMessage(error)}`);
    });
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks), url: response.url };
  }

  private refuse(status: number, what: string): never {
    if (status === 404) throw new ApiError(404, 'not_found', `${what} was not found on Hugging Face`);
    if (status === 401 || status === 403) throw new ApiError(403, 'forbidden', `Hugging Face refused ${what} (HTTP ${status}): it is gated or private. Accept its terms on huggingface.co and put a token of that account in secrets/hf-token`);
    if (status === 429) throw new ApiError(429, 'rate_limited', 'Hugging Face is rate limiting this server; try again in a minute', { retryAfterS: 60 });
    throw new ApiError(502, 'upstream_error', `Hugging Face answered HTTP ${status} for ${what}`);
  }

  private async json<T>(path: string, what: string): Promise<{ value: T; age: number }> {
    const key = `json:${path}`;
    const hit = this.cached<T>(key);
    if (hit) return hit;
    const url = new URL(path, this.base);
    const response = await this.get(url, { max: JSON_MAX });
    if (response.status !== 200) this.refuse(response.status, what);
    let value: T;
    try {
      value = JSON.parse(response.body.toString('utf8')) as T;
    } catch {
      throw new ApiError(502, 'upstream_error', `Hugging Face sent something that is not JSON for ${what}`);
    }
    this.store(key, value);
    return { value, age: 0 };
  }

  /** `GET /api/models` with GGUF metadata expanded. */
  async search(params: { q: string; sort: 'downloads' | 'trending' | 'recent' | 'likes'; author: string | null; limit: number; gguf: boolean }): Promise<{ value: HubModelJson[]; age: number }> {
    const sort = { downloads: 'downloads', trending: 'trendingScore', recent: 'lastModified', likes: 'likes' }[params.sort];
    const query = new URLSearchParams();
    if (params.q) query.set('search', params.q);
    if (params.author) query.set('author', params.author);
    if (params.gguf) query.set('filter', 'gguf');
    query.set('sort', sort);
    query.set('direction', '-1');
    query.set('limit', String(params.limit));
    for (const field of ['downloads', 'likes', 'tags', 'pipeline_tag', 'lastModified', 'gated', 'gguf', 'trendingScore', 'author']) query.append('expand[]', field);
    return this.json<HubModelJson[]>(`/api/models?${query.toString()}`, 'the search');
  }

  /** One repository with every file's size (`?blobs=true`). */
  async repo(id: string): Promise<{ value: HubModelJson; age: number }> {
    return this.json<HubModelJson>(`/api/models/${repoPath(id)}?blobs=true`, id);
  }

  /** The README's text (front matter and markup stripped), at most 64 KiB read. Null when there is none. */
  async readme(id: string, revision: string): Promise<string | null> {
    const key = `readme:${id}@${revision}`;
    const hit = this.cached<string | null>(key);
    if (hit) return hit.value;
    const response = await this.get(new URL(`/${repoPath(id)}/raw/${encodeURIComponent(revision)}/README.md`, this.base), { max: README_MAX, accept: 'text/plain' });
    const text = response.status === 200 ? response.body.toString('utf8') : null;
    this.store(key, text);
    return text;
  }

  /** A text file of a repository (a chat template, `tokenizer_config.json`), at most 1 MiB. Null on 404. */
  async rawFile(id: string, revision: string, file: string): Promise<string | null> {
    const key = `raw:${id}@${revision}/${file}`;
    const hit = this.cached<string | null>(key);
    if (hit) return hit.value;
    const response = await this.get(new URL(`/${repoPath(id)}/resolve/${encodeURIComponent(revision)}/${file.split('/').map(encodeURIComponent).join('/')}`, this.base), { max: 1024 * 1024, files: true, accept: '*/*' });
    if (response.status === 404) {
      this.store(key, null);
      return null;
    }
    if (response.status !== 200) this.refuse(response.status, `${id}/${file}`);
    const text = response.body.toString('utf8');
    this.store(key, text);
    return text;
  }

  /**
   * Where the avatar of a user or organisation is: `GET /api/organizations/{name}/avatar`, then
   * `/api/users/{name}/avatar` (`{ "avatarUrl": "https://cdn-avatars.huggingface.co/..." }`). Null when neither exists.
   */
  async avatarUrl(name: string): Promise<string | null> {
    if (!isHubName(name)) throw new ApiError(400, 'invalid_request', `${name} is not a Hugging Face user or organisation name`);
    for (const kind of ['organizations', 'users']) {
      const response = await this.get(new URL(`/api/${kind}/${encodeURIComponent(name)}/avatar`, this.base), { max: 64 * 1024, logo: true, timeoutMs: 10_000 });
      if (response.status === 404) continue;
      if (response.status !== 200) this.refuse(response.status, `the avatar of ${name}`);
      let url: unknown;
      try {
        url = (JSON.parse(response.body.toString('utf8')) as { avatarUrl?: unknown }).avatarUrl;
      } catch {
        throw new ApiError(502, 'upstream_error', `Hugging Face sent something that is not JSON for the avatar of ${name}`);
      }
      if (typeof url !== 'string' || !url) return null;
      try {
        return new URL(url, this.base).toString();
      } catch {
        return null;
      }
    }
    return null;
  }

  /** A logo picture from the avatar CDN (`settings.models.logo_hosts`), at most `max` bytes read. */
  async logoImage(url: string, max: number): Promise<{ status: number; type: string; body: Buffer; truncated: boolean }> {
    const target = new URL(url);
    this.checkProtocol(target);
    const response = await this.get(target, { max: max + 1, logo: true, accept: 'image/webp,image/png,image/jpeg,image/gif;q=0.8', timeoutMs: 15_000 });
    return { status: response.status, type: (response.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '', body: response.body.subarray(0, max), truncated: response.body.length > max };
  }

  /** The `resolve` URL of a file (what a download fetches). */
  fileUrl(id: string, revision: string, file: string): string {
    return new URL(`/${repoPath(id)}/resolve/${encodeURIComponent(revision)}/${file.split('/').map(encodeURIComponent).join('/')}`, this.base).toString();
  }

  /**
   * The GGUF header of a remote file from its first bytes (an HTTP Range request, following the redirect to the CDN).
   * With `full`, reads on (up to 32 MiB) until the whole metadata is in, the chat template included; otherwise the
   * first 2 MiB, which hold every architecture key. Cached by repository revision and path.
   */
  async header(id: string, revision: string, file: string, full = false): Promise<{ summary: GgufSummary; complete: boolean }> {
    const key = `gguf:${id}@${revision}/${file}:${full ? 'full' : 'head'}`;
    const hit = this.cached<{ summary: GgufSummary; complete: boolean }>(key);
    if (hit) return hit.value;
    const url = new URL(this.fileUrl(id, revision, file));
    let bytes = REMOTE_HEADER_BYTES;
    const max = full ? 32 * 1024 * 1024 : REMOTE_HEADER_BYTES;
    for (;;) {
      const response = await this.get(url, { max: bytes, files: true, range: `bytes=0-${bytes - 1}`, accept: '*/*', timeoutMs: 30_000 });
      if (response.status !== 206 && response.status !== 200) this.refuse(response.status, `${id}/${file}`);
      try {
        const header = parseGgufHeader(response.body, { partial: !full });
        const result = { summary: summarizeGguf(header), complete: header.complete };
        this.store(key, result);
        return result;
      } catch (error) {
        if (error instanceof GgufNeedMore && full && bytes < max && response.body.length >= bytes) {
          bytes = Math.min(max, Math.max(bytes * 2, error.needed + 256 * 1024));
          continue;
        }
        if (error instanceof GgufError) throw new ApiError(422 as number, 'invalid_request', `${file} is not a readable GGUF file: ${error.message}`);
        if (error instanceof GgufNeedMore) throw new ApiError(502, 'upstream_error', `the GGUF header of ${file} is larger than ${max} bytes`);
        throw error;
      }
    }
  }
}

/** `owner/name` as a URL path, each part checked. */
export function repoPath(id: string): string {
  const parts = id.split('/');
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(part)) || parts.some((part) => part.includes('..'))) {
    throw new ApiError(400, 'invalid_request', `${id} is not a Hugging Face repository name (owner/name)`);
  }
  return parts.map(encodeURIComponent).join('/');
}
