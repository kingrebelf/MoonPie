import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Settings } from '@moonpie/shared';
import { hostAllowed } from '../../../admin/model-download.js';
import { ApiError } from '../../../http/errors.js';
import { errorMessage } from '../../../util/misc.js';
import { SsrfError, guardedStream, type Resolver } from '../../../util/ssrf.js';

/** Test hooks (a local fake hub). Code only: never request data, never `config.json`. */
export interface DatasetHubHooks {
  /** Default `https://huggingface.co`. */
  hubBase?: string;
  /** Default `https://datasets-server.huggingface.co`. */
  previewBase?: string;
  resolver?: Resolver;
  allowAddresses?: readonly string[];
  allowHttp?: boolean;
  /** Hosts a file request may be redirected to, beyond `settings.models.download_hosts`. */
  extraHosts?: readonly string[];
}

/** The hub's dataset JSON (the fields this server reads). */
export interface HubDatasetJson {
  id: string;
  author?: string;
  sha?: string;
  downloads?: number;
  likes?: number;
  lastModified?: string;
  gated?: boolean | string;
  private?: boolean;
  disabled?: boolean;
  description?: string;
  tags?: string[];
  cardData?: { license?: string | string[]; pretty_name?: string; task_categories?: string[]; tags?: string[] } & Record<string, unknown>;
  siblings?: { rfilename: string; size?: number }[];
}

const JSON_MAX = 8 * 1024 * 1024;
const ASSET_MAX = 8 * 1024 * 1024;
const HF_TOKEN_FILE = 'hf-token';

/** `owner/name` as a URL path, each part checked. */
export function datasetRepoPath(id: string): string {
  const parts = id.split('/');
  if (parts.length !== 2 || !parts.every((part) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(part)) || parts.some((part) => part.includes('..'))) {
    throw new ApiError(400, 'invalid_request', `${id} is not a Hugging Face dataset name (owner/name)`);
  }
  return parts.map(encodeURIComponent).join('/');
}

/**
 * A client of the public Hugging Face API for datasets: search, details, the dataset viewer's splits, sizes and first
 * rows, preview images, and the parquet files of a split (the Hub converts every public dataset to parquet).
 *
 * - **Where to**: `huggingface.co` and the dataset viewer `datasets-server.huggingface.co`; a file read may follow
 *   redirects to the hosts of `settings.models.download_hosts` (the CDN). Every hop is resolved, required to be public
 *   and pinned (`guardedStream`).
 * - **Token**: `secrets/hf-token` (the model library's), sent to those two Hugging Face hosts only, never to a CDN.
 * - **Budget**: `settings.models.hub_requests_per_min` requests a minute of its own; answers cached `hub_cache_ttl_s`.
 */
export class DatasetHub {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private stamps: number[] = [];
  readonly base: URL;
  readonly preview: URL;

  constructor(
    private readonly settings: () => Settings['models'],
    private readonly secretsDir: string,
    readonly hooks: DatasetHubHooks = {},
  ) {
    this.base = new URL(hooks.hubBase ?? 'https://huggingface.co');
    this.preview = new URL(hooks.previewBase ?? 'https://datasets-server.huggingface.co');
  }

  /** The token in `secrets/hf-token` when it is one printable token and only its owner may read the file. */
  token(): string | null {
    const file = join(this.secretsDir, HF_TOKEN_FILE);
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (!/^[\x21-\x7e]+$/.test(value)) return null;
      if ((statSync(file).mode & 0o077) !== 0) return null;
      return value;
    } catch {
      return null;
    }
  }

  private same(a: URL, b: URL): boolean {
    return a.hostname.toLowerCase() === b.hostname.toLowerCase() && a.protocol === b.protocol && a.port === b.port;
  }

  /** The two Hugging Face hosts the token may go to. */
  isHfHost(url: URL): boolean {
    return this.same(url, this.base) || this.same(url, this.preview);
  }

  checkProtocol(url: URL): void {
    if (url.protocol !== 'https:' && !(this.hooks.allowHttp && url.protocol === 'http:')) throw new SsrfError('only https is used to reach Hugging Face');
    if (url.username || url.password) throw new SsrfError('URLs with credentials are not used');
  }

  /** Hop check for file downloads: the hub, the viewer, or a download host. */
  checkFileHop(url: URL): void {
    this.checkProtocol(url);
    if (this.isHfHost(url)) return;
    if (hostAllowed(url.hostname, [...this.settings().download_hosts, ...(this.hooks.extraHosts ?? [])])) return;
    throw new SsrfError(`${url.hostname} is not a Hugging Face host this server may contact`);
  }

  private spend(): void {
    const now = Date.now();
    this.stamps = this.stamps.filter((at) => now - at < 60_000);
    const limit = this.settings().hub_requests_per_min;
    if (this.stamps.length >= limit) {
      const wait = Math.ceil((60_000 - (now - (this.stamps[0] ?? now))) / 1000);
      throw new ApiError(429, 'rate_limited', `the dataset browser asked Hugging Face ${limit} times in the last minute (settings.models.hub_requests_per_min); try again in ${wait} s`, { retryAfterS: wait });
    }
    this.stamps.push(now);
  }

  /** Open a stream to a URL (API, viewer or file), with the token where it may go. The caller consumes or destroys it. */
  async open(url: URL, options: { files?: boolean; range?: string; ifRange?: string; accept?: string; timeoutMs?: number; signal?: AbortSignal; token?: boolean } = {}): Promise<{ status: number; headers: Record<string, string>; body: IncomingMessage; url: string }> {
    // `token: false`: a caller the owner's token is not for (`generators.training.hub_token_for`) reads as anyone would.
    const token = options.token === false ? null : this.token();
    try {
      return await guardedStream(url.toString(), {
        headers: { accept: options.accept ?? 'application/json', 'accept-encoding': 'identity', ...(options.range ? { range: options.range } : {}), ...(options.ifRange ? { 'if-range': options.ifRange } : {}) },
        headersFor: (hop): Record<string, string> => (token && this.isHfHost(hop) ? { authorization: `Bearer ${token}` } : {}),
        timeoutMs: options.timeoutMs ?? 30_000,
        maxRedirects: 6,
        signal: options.signal,
        checkUrl: (hop) => {
          if (options.files) return this.checkFileHop(hop);
          this.checkProtocol(hop);
          if (!this.isHfHost(hop)) throw new SsrfError(`${hop.hostname} is not a Hugging Face host this server may contact`);
        },
        resolver: this.hooks.resolver,
        allowAddresses: this.hooks.allowAddresses,
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'upstream_error', `Hugging Face could not be reached: ${errorMessage(error)}`);
    }
  }

  private async read(url: URL, max: number, accept?: string, token = true): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
    this.spend();
    const response = await this.open(url, { accept, files: true, timeoutMs: 20_000, token });
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of response.body as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > max) {
          response.body.destroy();
          throw new ApiError(502, 'upstream_error', `the answer from Hugging Face is larger than ${max} bytes`);
        }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'upstream_error', `the answer from Hugging Face broke off: ${errorMessage(error)}`);
    }
    return { status: response.status, headers: response.headers, body: Buffer.concat(chunks) };
  }

  refuse(status: number, what: string): never {
    if (status === 404) throw new ApiError(404, 'not_found', `${what} was not found on Hugging Face`);
    if (status === 401 || status === 403) throw new ApiError(403, 'forbidden', `Hugging Face refused ${what} (HTTP ${status}): it is gated or private. Accept its terms on huggingface.co and put a token of that account in secrets/hf-token`);
    if (status === 429) throw new ApiError(429, 'rate_limited', 'Hugging Face is rate limiting this server; try again in a minute', { retryAfterS: 60 });
    throw new ApiError(502, 'upstream_error', `Hugging Face answered HTTP ${status} for ${what}`);
  }

  private async json<T>(url: URL, what: string, options: { nullOn?: number[]; token?: boolean } = {}): Promise<{ value: T | null; age: number }> {
    const token = options.token !== false;
    // Answers read with the token are never served to a caller without it.
    const key = `json:${token ? 'token' : 'anon'}:${url.toString()}`;
    const hit = this.cache.get(key);
    const ttl = this.settings().hub_cache_ttl_s * 1000;
    if (hit && Date.now() - hit.at < ttl) return { value: hit.value as T, age: Date.now() - hit.at };
    const response = await this.read(url, JSON_MAX, undefined, token);
    if (response.status !== 200) {
      if (options.nullOn?.includes(response.status)) return { value: null, age: 0 };
      this.refuse(response.status, what);
    }
    let value: T;
    try {
      value = JSON.parse(response.body.toString('utf8')) as T;
    } catch {
      throw new ApiError(502, 'upstream_error', `Hugging Face sent something that is not JSON for ${what}`);
    }
    if (this.cache.size > 400) for (const k of [...this.cache.keys()].slice(0, 100)) this.cache.delete(k);
    this.cache.set(key, { at: Date.now(), value });
    return { value, age: 0 };
  }

  async search(params: { q: string; sort: 'downloads' | 'trending' | 'recent' | 'likes'; filter: string | null; limit: number }, token = true): Promise<{ value: HubDatasetJson[]; age: number }> {
    const query = new URLSearchParams();
    if (params.q) query.set('search', params.q);
    if (params.filter) query.set('filter', params.filter);
    query.set('sort', { downloads: 'downloads', trending: 'trendingScore', recent: 'lastModified', likes: 'likes' }[params.sort]);
    query.set('direction', '-1');
    query.set('limit', String(params.limit));
    for (const field of ['cardData', 'downloads', 'likes', 'tags', 'gated', 'lastModified', 'description']) query.append('expand[]', field);
    const result = await this.json<HubDatasetJson[]>(new URL(`/api/datasets?${query.toString()}`, this.base), 'the dataset search', { token });
    return { value: Array.isArray(result.value) ? result.value : [], age: result.age };
  }

  async dataset(id: string, token = true): Promise<HubDatasetJson> {
    const result = await this.json<HubDatasetJson>(new URL(`/api/datasets/${datasetRepoPath(id)}`, this.base), id, { token });
    if (!result.value) this.refuse(404, id);
    return result.value;
  }

  async readme(id: string, revision = 'main', token = true): Promise<string | null> {
    const response = await this.read(new URL(`/datasets/${datasetRepoPath(id)}/raw/${encodeURIComponent(revision)}/README.md`, this.base), 256 * 1024, 'text/plain', token).catch(() => null);
    if (!response || response.status !== 200) return null;
    const text = response.body.toString('utf8').replace(/^---\n[\s\S]*?\n---\n?/, '');
    return text.slice(0, 64 * 1024);
  }

  /** The dataset viewer: splits (`/splits`), sizes (`/size`), the first rows (`/first-rows`). Null where it has none. */
  async viewer<T>(endpoint: 'splits' | 'size' | 'first-rows' | 'info', params: Record<string, string>, token = true): Promise<T | null> {
    const query = new URLSearchParams(params);
    const result = await this.json<T>(new URL(`/${endpoint}?${query.toString()}`, this.preview), `the dataset viewer (${endpoint}) of ${params.dataset}`, { nullOn: [400, 404, 422, 500, 501], token });
    return result.value;
  }

  /** The parquet files the Hub made of a split (`refs/convert/parquet`), as `resolve` URLs. */
  async parquetFiles(id: string, config: string, split: string, token = true): Promise<string[]> {
    const url = new URL(`/api/datasets/${datasetRepoPath(id)}/parquet/${encodeURIComponent(config)}/${encodeURIComponent(split)}`, this.base);
    const result = await this.json<unknown>(url, `the parquet files of ${id} (${config}/${split})`, { nullOn: [404], token });
    return Array.isArray(result.value) ? result.value.filter((item): item is string => typeof item === 'string') : [];
  }

  /** Is this a preview asset of the dataset viewer (the only images the asset proxy fetches)? */
  isAsset(raw: string): URL | null {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!this.same(url, this.preview) || url.username || url.password) return null;
    if (!/^\/(cached-)?assets\//.test(url.pathname)) return null;
    return url;
  }

  /** A preview image (at most 8 MiB, raster types only). */
  async asset(raw: string, token = true): Promise<{ type: string; body: Buffer }> {
    const url = this.isAsset(raw);
    if (!url) throw new ApiError(400, 'invalid_request', 'u: not a dataset viewer asset URL');
    const key = `asset:${token ? 'token' : 'anon'}:${url.pathname}`;
    const hit = this.cache.get(key);
    if (hit) return hit.value as { type: string; body: Buffer };
    const response = await this.read(url, ASSET_MAX, 'image/webp,image/png,image/jpeg,image/gif;q=0.8', token);
    if (response.status !== 200) this.refuse(response.status, 'the preview image');
    const type = sniffImage(response.body);
    if (!type) throw new ApiError(502, 'upstream_error', 'the preview is not a PNG, JPEG, WebP or GIF picture');
    const value = { type, body: response.body };
    // Small pictures only stay in memory.
    if (response.body.length < 512 * 1024) this.cache.set(key, { at: Date.now(), value });
    return value;
  }
}

/** The raster type of a picture by its magic bytes, or null. */
export function sniffImage(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.length >= 6 && /^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  return null;
}
