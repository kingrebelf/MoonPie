import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  MODEL_DOWNLOAD_STATES, ManagedLlmModelSchema, ModelDownloadRequestSchema,
  type ManagedLlmModel, type ModelChecksum, type ModelDownload, type ModelDownloadRequest, type ModelDownloadState, type Settings,
} from '@moonpie/shared';
import type { Logger } from 'pino';
import type { ConfigStore } from '../config/store.js';
import type { Paths } from '../config/paths.js';
import { ApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';
import { errorMessage, isRecord, nowS, writeFileAtomic } from '../util/misc.js';
import { bandwidthGuard } from '../util/bandwidth.js';
import { SsrfError, guardedStream, type Resolver } from '../util/ssrf.js';

/** Hooks for tests. Only `createApp` options reach them: never request data, never `config.json`. */
export interface ModelDownloadHooks {
  resolver?: Resolver;
  /** Addresses to treat as public (the loopback fixture). */
  allowAddresses?: readonly string[];
  /** Accept `http:` URLs. Production is https only. */
  allowHttp?: boolean;
  /** Hosts allowed in addition to `settings.models.download_hosts`. */
  extraHosts?: readonly string[];
  /** Free bytes on the file system holding `dir`. */
  freeBytes?: (dir: string) => number;
  /** Automatic resume attempts after a dropped connection, and the pause before each. */
  retries?: number;
  retryDelayMs?: number;
  /** Longest silence of the remote before the attempt fails. */
  idleTimeoutMs?: number;
  /** Hosts that get the Hugging Face token besides `huggingface.co` (the fixture standing in for it). */
  hfHosts?: readonly string[];
}

interface Job {
  state: ModelDownload;
  request: { url: string; overwrite: boolean; register: ManagedLlmModel | null };
  abort: AbortController;
  /** Set by `cancel`: whether the partial file stays. */
  keepPart: boolean;
  samples: { at: number; bytes: number }[];
  lastEmit: number;
}

interface PartMeta {
  url: string;
  etag: string | null;
  total: number | null;
}

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,190}\.gguf$/;
const FINISHED_KEPT = 50;
const QUEUE_MAX = 20;
/** The list of downloads, under `state/`: what `GET /api/models/downloads` shows after a restart. */
const STATE_FILE = 'model-downloads.json';
/** `secrets/hf-token`: a Hugging Face access token for gated and private repositories. */
export const HF_TOKEN_SECRET = 'hf-token';
/** The only host the token is sent to. The CDN hosts a `resolve` link redirects to take a signed URL, not the token. */
const HF_HOSTS: readonly string[] = ['huggingface.co'];
const ACTIVE: readonly ModelDownloadState[] = ['queued', 'downloading', 'verifying'];
/** At rest without the file: these can be run again (`resume`). */
const RESUMABLE: readonly ModelDownloadState[] = ['interrupted', 'failed', 'cancelled'];

export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((raw) => {
    const pattern = raw.toLowerCase();
    return pattern.startsWith('*.') ? name.endsWith(pattern.slice(1)) && name.length > pattern.length - 1 : name === pattern;
  });
}

/** sha256 of a file, read as a stream: the event loop stays free however large the file is. */
export async function sha256File(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { highWaterMark: 4 * 1024 * 1024, signal })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function defaultFreeBytes(dir: string): number {
  const stat = statfsSync(dir);
  return Number(stat.bavail) * Number(stat.bsize);
}

interface Events {
  update: [ModelDownload];
}

/**
 * Downloads of LLM weights (GGUF) into `models/llm/`, for `/api/models/downloads`.
 *
 * - **Where from**: https only, and only hosts on `settings.models.download_hosts`; every redirect hop is checked
 *   against the same list, resolved, required to be a public address and pinned to it (`guardedStream`), so neither a
 *   redirect nor DNS can point the server at an internal service. URLs with credentials are refused.
 * - **Where to**: a sanitised file name directly in `models/llm/`. The transfer goes to `<name>.part` and is renamed
 *   only when complete (and verified, when a sha256 was given), so a half file never looks like a model.
 * - **Resume**: a `.part` of the same URL is continued with `Range` + `If-Range` (the ETag is kept in
 *   `<name>.part.json`); a server that answers 200 instead restarts the file. A dropped connection is retried a few
 *   times by itself; after that, or after a cancel that kept the part, sending the same request again resumes.
 * - **Disk**: refused before the first byte when the announced size plus `disk_reserve_mb` does not fit; aborted when
 *   the stream runs past the announced size or (with no announced size) into the reserve.
 * - **The list** is kept in `state/model-downloads.json` (rewritten at every change of state, not per chunk), so it
 *   survives a restart. What was queued or running when the server stopped, or died, comes back as `interrupted`;
 *   `resume` runs an interrupted, failed or cancelled download again under its id, continuing its partial file.
 * - **Gated repositories**: a token in `secrets/hf-token` is sent as `Authorization: Bearer` to `huggingface.co` and
 *   to no other host: it is decided per hop, so the CDN a `resolve` link redirects to never sees it. The token is
 *   read when a transfer starts; it is never logged, returned, or written to the list or the part file.
 */
export class ModelDownloads extends EventEmitter<Events> {
  private readonly jobs = new Map<string, Job>();
  private readonly waiting: Job[] = [];
  private running = 0;
  private stopped = false;

  constructor(
    private readonly paths: Paths,
    private readonly config: ConfigStore,
    private readonly log: Logger,
    private readonly hooks: ModelDownloadHooks = {},
  ) {
    super();
    this.load();
  }

  private stateFile(): string {
    return join(this.paths.state, STATE_FILE);
  }

  /** Write the list. Called at changes of state only, so a multi-gigabyte transfer costs a handful of small writes. */
  private persist(): void {
    try {
      const downloads = [...this.jobs.values()].map((job) => ({ state: job.state, request: job.request }));
      writeFileAtomic(this.stateFile(), JSON.stringify({ version: 1, downloads }), 0o600);
    } catch (error) {
      this.log.warn({ error: errorMessage(error) }, 'could not save the list of model downloads; it will not survive a restart');
    }
  }

  /**
   * Read the list a previous run left. Nothing in it is trusted further than a request would be: the file name is
   * checked again and the path is derived from it, and a download only runs again through `resume`, which repeats
   * the checks of `start`. Downloads that were under way are now `interrupted`: nobody is transferring them.
   */
  private load(): void {
    let stored: unknown;
    try {
      stored = JSON.parse(readFileSync(this.stateFile(), 'utf8'));
    } catch {
      return; // no list yet, or an unreadable one: start empty
    }
    const entries = isRecord(stored) && Array.isArray(stored.downloads) ? stored.downloads : [];
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
    const number = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    let changed = false;
    for (const entry of entries) {
      if (!isRecord(entry) || !isRecord(entry.state) || !isRecord(entry.request)) continue;
      const { state: was, request } = entry;
      const id = text(was.id);
      const filename = text(was.filename);
      const url = text(request.url);
      const stateName = MODEL_DOWNLOAD_STATES.find((name) => name === was.state);
      if (!id || !filename || !url || !stateName || !FILE_NAME.test(filename) || this.jobs.has(id)) continue;
      const register = request.register ? ManagedLlmModelSchema.safeParse(request.register) : null;
      const path = join(this.dir(), filename);
      const state: ModelDownload = {
        id,
        state: stateName,
        url,
        filename,
        path,
        bytes: number(was.bytes) ?? 0,
        total: number(was.total),
        speed_bps: 0,
        eta_s: null,
        resumed_from: number(was.resumed_from) ?? 0,
        queue_position: null,
        expected_sha256: text(was.expected_sha256),
        sha256: text(was.sha256),
        registered: text(was.registered),
        error: text(was.error),
        created_at: number(was.created_at) ?? nowS(),
        started_at: number(was.started_at),
        finished_at: number(was.finished_at),
        created_by: text(was.created_by) ?? 'unknown',
        resumable: false,
        partial_bytes: 0,
      };
      if (ACTIVE.includes(state.state)) {
        state.state = 'interrupted';
        state.error = 'the server stopped before this download finished';
        state.finished_at = nowS();
        state.bytes = this.partBytes(path, url);
        changed = true;
      }
      this.jobs.set(id, { state, request: { url, overwrite: request.overwrite === true, register: register?.success ? register.data : null }, abort: new AbortController(), keepPart: true, samples: [], lastEmit: 0 });
    }
    if (changed) this.persist();
  }

  /** Size of the partial file at `path`, when it is one of `url` (the only kind a transfer continues). */
  private partBytes(path: string, url: string): number {
    try {
      return this.readMeta(`${path}.part`)?.url === url ? statSync(`${path}.part`).size : 0;
    } catch {
      return 0;
    }
  }

  private hfWarned = false;

  /**
   * The token in `secrets/hf-token`, or null. Read from the file each time (a transfer start, a list request), so
   * putting the file there needs no restart; the value goes nowhere but into the request header of `hfHeaders`.
   */
  private hfToken(): string | null {
    const file = join(this.paths.secrets, HF_TOKEN_SECRET);
    let value: string;
    let mode: number;
    try {
      value = readFileSync(file, 'utf8').trim();
      mode = statSync(file).mode;
    } catch {
      return null;
    }
    if (value === '') return null;
    const usable = /^[\x21-\x7e]+$/.test(value);
    if ((!usable || (mode & 0o077) !== 0) && !this.hfWarned) {
      this.hfWarned = true;
      // Says which file and what is wrong with it; never what is in it.
      if (!usable) this.log.warn({ file: `secrets/${HF_TOKEN_SECRET}` }, 'secrets/hf-token is ignored: it must hold one token on one line, nothing else');
      else this.log.warn({ file: `secrets/${HF_TOKEN_SECRET}`, mode: (mode & 0o777).toString(8) }, 'secrets/hf-token is readable by other users; run chmod 600 on it');
    }
    return usable ? value : null;
  }

  /** The token for the model library's Hugging Face client (sent to huggingface.co only, like downloads). */
  hubToken(): string | null {
    return this.hfToken();
  }

  /** Whether a Hugging Face token is in place (for the API: the fact, never the token). */
  hfTokenConfigured(): boolean {
    return this.hfToken() !== null;
  }

  private isHfUrl(url: URL): boolean {
    if (url.protocol !== 'https:' && !(this.hooks.allowHttp && url.protocol === 'http:')) return false;
    return [...HF_HOSTS, ...(this.hooks.hfHosts ?? [])].includes(url.hostname.toLowerCase().replace(/\.$/, ''));
  }

  private get settings(): Settings['models'] {
    return this.config.settings.models;
  }

  private dir(): string {
    return join(this.paths.models, 'llm');
  }

  private hosts(): string[] {
    return [...this.settings.download_hosts, ...(this.hooks.extraHosts ?? [])];
  }

  /** The rule every URL of a transfer must pass: the first one and each redirect target. Throws ApiError 400. */
  private checkUrl(url: URL): void {
    if (url.protocol !== 'https:' && !(this.hooks.allowHttp && url.protocol === 'http:')) throw new ApiError(400, 'invalid_request', 'url: only https URLs can be downloaded');
    if (url.username || url.password) throw new ApiError(400, 'invalid_request', 'url: URLs with credentials are not allowed');
    if (!hostAllowed(url.hostname, this.hosts())) {
      throw new ApiError(400, 'invalid_request', `url: ${url.hostname} is not on the download allow-list (settings.models.download_hosts)`);
    }
  }

  /** Validate and queue a download. Throws ApiError for anything wrong with the request. */
  start(input: ModelDownloadRequest, actor: string): ModelDownload {
    if (this.stopped) throw new ApiError(503, 'model_unavailable', 'the server is shutting down');
    const parsed = ModelDownloadRequestSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new ApiError(400, 'invalid_request', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`);
    }
    const request = parsed.data;
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      throw new ApiError(400, 'invalid_request', 'url: not a valid URL');
    }
    this.checkUrl(url);
    let fromUrl = '';
    try {
      fromUrl = decodeURIComponent(url.pathname.split('/').pop() ?? '');
    } catch {
      fromUrl = '';
    }
    const filename = request.filename ?? fromUrl;
    // The name is used as given or refused: no silent rewriting, no directories, nothing hidden.
    if (!FILE_NAME.test(filename) || filename.includes('..') || basename(filename) !== filename) {
      throw new ApiError(400, 'invalid_request', 'filename: use letters, digits, dot, dash and underscore, ending in .gguf (no directories)');
    }
    const path = join(this.dir(), filename);
    this.checkTarget(filename, path, request.overwrite);

    let register: ManagedLlmModel | null = null;
    if (request.register) {
      const model = ManagedLlmModelSchema.safeParse({ ...request.register, type: 'llama-server', gguf: path });
      if (!model.success) {
        const issue = model.error.issues[0];
        throw new ApiError(400, 'invalid_request', `register.${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}`);
      }
      this.checkRegister(model.data);
      register = model.data;
    }

    const state: ModelDownload = {
      id: `dl_${randomId(12)}`,
      state: 'queued',
      url: url.toString(),
      filename,
      path,
      bytes: 0,
      total: null,
      speed_bps: 0,
      eta_s: null,
      resumed_from: 0,
      queue_position: null,
      expected_sha256: request.sha256?.toLowerCase() ?? null,
      sha256: null,
      registered: null,
      error: null,
      created_at: nowS(),
      started_at: null,
      finished_at: null,
      created_by: actor,
      resumable: false,
      partial_bytes: 0,
    };
    const job: Job = { state, request: { url: url.toString(), overwrite: request.overwrite, register }, abort: new AbortController(), keepPart: true, samples: [], lastEmit: 0 };
    this.jobs.set(state.id, job);
    this.waiting.push(job);
    this.prune();
    this.pump();
    this.persist();
    return this.view(job);
  }

  /** The file may be written and nothing else is writing it, and there is room in the line. Throws ApiError. */
  private checkTarget(filename: string, path: string, overwrite: boolean): void {
    if (existsSync(path) && !overwrite) throw new ApiError(409, 'conflict', `${filename} already exists in models/llm; send overwrite: true to replace it`);
    for (const job of this.jobs.values()) {
      if (job.state.filename === filename && ACTIVE.includes(job.state.state)) {
        throw new ApiError(409, 'conflict', `${filename} is already being downloaded (${job.state.id})`);
      }
    }
    if (this.waiting.length >= QUEUE_MAX) throw new ApiError(429, 'rate_limited', 'too many downloads are waiting; try again when some have finished', { retryAfterS: 60 });
  }

  private checkRegister(model: ManagedLlmModel): void {
    const taken = new Set(this.config.value.models.llm.flatMap((entry) => [entry.id, ...entry.aliases]).map((name) => name.toLowerCase()));
    const clash = [model.id, ...model.aliases].find((name) => taken.has(name.toLowerCase()));
    if (clash) throw new ApiError(409, 'conflict', `register: a model or alias named ${clash} already exists`);
  }

  /**
   * Run an interrupted, failed or cancelled download again, under the same id and with what it was asked for (URL,
   * sha256, overwrite, register). Its partial file is continued when the remote confirms it is unchanged. Everything
   * `start` checks is checked again: the allow-list, the target or the registry may have changed since.
   * Returns null when the id is unknown; throws ApiError 409 when the download is not at rest.
   */
  resume(id: string): ModelDownload | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (this.stopped) throw new ApiError(503, 'model_unavailable', 'the server is shutting down');
    const { state } = job;
    if (!RESUMABLE.includes(state.state)) throw new ApiError(409, 'conflict', `download ${id} is ${state.state}; only an interrupted, failed or cancelled download can be resumed`);
    this.checkUrl(new URL(job.request.url));
    this.checkTarget(state.filename, state.path, job.request.overwrite);
    if (job.request.register) this.checkRegister(job.request.register);
    Object.assign(state, { state: 'queued', error: null, sha256: null, registered: null, started_at: null, finished_at: null, speed_bps: 0, eta_s: null } satisfies Partial<ModelDownload>);
    state.bytes = this.partBytes(state.path, job.request.url);
    job.abort = new AbortController();
    job.keepPart = true;
    job.samples = [];
    this.waiting.push(job);
    this.emitUpdate(job, true);
    this.pump();
    this.persist();
    return this.view(job);
  }

  list(): ModelDownload[] {
    return [...this.jobs.values()].map((job) => this.view(job)).sort((a, b) => b.created_at - a.created_at);
  }

  get(id: string): ModelDownload | null {
    const job = this.jobs.get(id);
    return job ? this.view(job) : null;
  }

  /**
   * Cancel a queued or running download; `keepPart` leaves the partial file for a later resume. A download at rest is
   * forgotten: the finished file of a `done` one stays, the partial file of an interrupted, failed or cancelled one
   * goes with it unless `keepPart` (or unless another download of the same file is using it right now).
   * Returns the last state, or null when the id is unknown.
   */
  cancel(id: string, keepPart: boolean): ModelDownload | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    const { state } = job;
    if (state.state === 'queued') {
      this.waiting.splice(this.waiting.indexOf(job), 1);
      if (!keepPart) this.removePart(state.path);
      this.finish(job, 'cancelled', null);
    } else if (state.state === 'downloading' || state.state === 'verifying') {
      job.keepPart = keepPart;
      job.abort.abort(new Error('cancelled'));
    } else {
      const view = this.view(job);
      this.jobs.delete(id);
      const inUse = [...this.jobs.values()].some((other) => other.state.filename === state.filename && ACTIVE.includes(other.state.state));
      if (!keepPart && state.state !== 'done' && !inUse && this.partBytes(state.path, job.request.url) > 0) this.removePart(state.path);
      this.persist();
      return view;
    }
    return this.view(job);
  }

  /** Abort every transfer (shutdown). Partial files stay and the downloads are listed as `interrupted` after the restart. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const job of this.waiting.splice(0)) this.finish(job, 'interrupted', 'the server stopped');
    const active = [...this.jobs.values()].filter((job) => job.state.state === 'downloading' || job.state.state === 'verifying');
    for (const job of active) {
      job.keepPart = true;
      job.abort.abort(new Error('the server stopped'));
    }
    const deadline = Date.now() + 5000;
    while (this.running > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  }

  /** sha256 of a registered managed model's GGUF. */
  async checksum(id: string, expected?: string): Promise<ModelChecksum> {
    const model = this.config.value.models.llm.find((entry) => entry.id === id);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
    if (model.type !== 'llama-server') throw new ApiError(400, 'invalid_request', `${id} is an external model; it has no file to check`);
    let size: number;
    try {
      size = statSync(model.gguf).size;
    } catch {
      throw new ApiError(409, 'conflict', `${model.gguf} does not exist or is not readable by the server`);
    }
    const sha256 = await sha256File(model.gguf);
    return { id, file: model.gguf, size, sha256, matches: expected ? sha256 === expected.toLowerCase() : null };
  }

  private view(job: Job): ModelDownload {
    const { state } = job;
    const position = state.state === 'queued' ? this.waiting.indexOf(job) + 1 : 0;
    const transferring = state.state === 'downloading' || state.state === 'verifying';
    // While a transfer runs its own counter is the truth (and this is called for every progress frame); at rest, the disk is.
    const partial = state.state === 'done' ? 0 : transferring ? state.bytes : this.partBytes(state.path, job.request.url);
    return { ...state, queue_position: position > 0 ? position : null, resumable: RESUMABLE.includes(state.state), partial_bytes: partial };
  }

  private emitUpdate(job: Job, force = false): void {
    const now = Date.now();
    if (!force && now - job.lastEmit < 250) return;
    job.lastEmit = now;
    this.emit('update', this.view(job));
  }

  private finish(job: Job, state: 'done' | 'failed' | 'cancelled' | 'interrupted', error: string | null): void {
    job.state.state = state;
    job.state.error = error;
    job.state.finished_at = nowS();
    job.state.speed_bps = 0;
    job.state.eta_s = null;
    this.emitUpdate(job, true);
    this.prune();
    this.persist();
  }

  /** Keep every unfinished download and the newest finished ones. */
  private prune(): void {
    const finished = [...this.jobs.values()].filter((job) => job.state.finished_at !== null).sort((a, b) => (b.state.finished_at ?? 0) - (a.state.finished_at ?? 0));
    for (const job of finished.slice(FINISHED_KEPT)) this.jobs.delete(job.state.id);
  }

  private removePart(path: string): void {
    rmSync(`${path}.part`, { force: true });
    rmSync(`${path}.part.json`, { force: true });
  }

  private pump(): void {
    // The bandwidth guard's connection cap (`download_max_connections`) applies on top of the per-library limit.
    const guard = bandwidthGuard(this.config);
    while (!this.stopped && this.running < this.settings.max_concurrent_downloads && guard.freeConnections() > 0 && this.waiting.length > 0) {
      const job = this.waiting.shift() as Job;
      this.running += 1;
      const release = guard.hold();
      job.state.state = 'downloading';
      job.state.started_at = nowS();
      this.emitUpdate(job, true);
      this.persist();
      void this.run(job)
        .catch((error: unknown) => this.log.error({ err: error, download: job.state.id }, 'model download crashed'))
        .finally(() => {
          release();
          this.running -= 1;
          for (const other of this.waiting) this.emitUpdate(other, true);
          this.pump();
        });
    }
  }

  private async run(job: Job): Promise<void> {
    const { state } = job;
    const part = `${state.path}.part`;
    const retries = this.hooks.retries ?? 4;
    try {
      mkdirSync(this.dir(), { recursive: true });
      for (let attempt = 0; ; attempt += 1) {
        const outcome = await this.transfer(job, part);
        if (outcome === 'complete') break;
        // The connection dropped part-way. What arrived is on disk: go on from there.
        if (attempt >= retries) throw new Error(`the connection dropped ${attempt + 1} times; ${state.bytes} bytes are kept, send the same request again to resume`);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, this.hooks.retryDelayMs ?? 2000 * (attempt + 1));
          job.abort.signal.addEventListener('abort', () => (clearTimeout(timer), reject(job.abort.signal.reason as Error)), { once: true });
        });
      }
      if (state.expected_sha256) {
        state.state = 'verifying';
        this.emitUpdate(job, true);
        this.persist();
        state.sha256 = await sha256File(part, job.abort.signal);
        if (state.sha256 !== state.expected_sha256) {
          this.removePart(state.path);
          throw new Error(`sha256 mismatch: expected ${state.expected_sha256}, the file has ${state.sha256}; it was removed`);
        }
      }
      if (existsSync(state.path) && !job.request.overwrite) throw new Error(`${state.filename} appeared in models/llm while downloading; the download is kept as ${state.filename}.part`);
      renameSync(part, state.path);
      rmSync(`${part}.json`, { force: true });
      if (job.request.register) {
        try {
          this.config.patch({ models: { llm: [...this.config.value.models.llm, job.request.register] } });
          state.registered = job.request.register.id;
        } catch (error) {
          // The file is good; only the registry entry failed (the config changed meanwhile).
          this.finish(job, 'failed', `downloaded, but the model could not be registered: ${errorMessage(error)}`);
          return;
        }
      }
      this.finish(job, 'done', null);
    } catch (error) {
      if (job.abort.signal.aborted) {
        if (!job.keepPart) this.removePart(state.path);
        if (this.stopped) this.finish(job, 'interrupted', 'the server stopped');
        else this.finish(job, 'cancelled', null);
      } else this.finish(job, 'failed', error instanceof ApiError || error instanceof SsrfError || error instanceof Error ? error.message : String(error));
    }
  }

  private readMeta(part: string): PartMeta | null {
    try {
      return JSON.parse(readFileSync(`${part}.json`, 'utf8')) as PartMeta;
    } catch {
      return null;
    }
  }

  /** One attempt. `complete`: the part file holds the whole file. `dropped`: the connection ended early. Throws for anything final. */
  private async transfer(job: Job, part: string): Promise<'complete' | 'dropped'> {
    const { state } = job;
    const reserve = this.settings.disk_reserve_mb * 1024 * 1024;
    const free = (): number => (this.hooks.freeBytes ?? defaultFreeBytes)(this.dir());
    const meta = this.readMeta(part);
    let have = 0;
    try {
      have = statSync(part).size;
    } catch {
      have = 0;
    }
    // A partial file is only continued when it is known to be of this URL and the server can tell us it is unchanged.
    const resumable = have > 0 && meta?.url === job.request.url && typeof meta.etag === 'string';
    if (!resumable && have > 0) {
      this.removePart(state.path);
      have = 0;
    }
    const headers: Record<string, string> = { 'accept-encoding': 'identity' };
    if (resumable) {
      headers.range = `bytes=${have}-`;
      headers['if-range'] = meta.etag as string;
    }
    const token = this.hfToken();
    const response = await guardedStream(job.request.url, {
      headers,
      // Asked per hop: huggingface.co gets the token, the host it redirects to does not.
      headersFor: (url): Record<string, string> => (token && this.isHfUrl(url) ? { authorization: `Bearer ${token}` } : {}),
      timeoutMs: this.hooks.idleTimeoutMs ?? 60_000,
      maxRedirects: 5,
      signal: job.abort.signal,
      checkUrl: (url) => this.checkUrl(url),
      resolver: this.hooks.resolver,
      allowAddresses: this.hooks.allowAddresses,
    });
    const body = response.body;
    const length = Number(response.headers['content-length']);
    const announced = Number.isFinite(length) && length >= 0 && response.headers['content-length'] !== undefined ? length : null;
    let total: number | null;
    if (response.status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers['content-range'] ?? '');
      if (!range || Number(range[1]) !== have) {
        body.destroy();
        this.removePart(state.path);
        throw new Error('the server answered the resume request with a range that does not continue the partial file; it was discarded, try again');
      }
      total = range[3] === '*' ? (announced === null ? null : have + announced) : Number(range[3]);
    } else if (response.status === 200) {
      // No resume (or the file changed on the server): start over.
      if (have > 0) rmSync(part, { force: true });
      have = 0;
      total = announced;
    } else if (response.status === 416 && resumable) {
      body.destroy();
      const size = /^bytes \*\/(\d+)$/.exec(response.headers['content-range'] ?? '');
      if (size && Number(size[1]) === have) {
        state.bytes = have;
        state.total = have;
        return 'complete';
      }
      this.removePart(state.path);
      return 'dropped';
    } else if ((response.status === 401 || response.status === 403) && this.isHfUrl(new URL(response.url))) {
      body.destroy();
      throw new Error(
        token
          ? `Hugging Face refused the download (HTTP ${response.status}): the token in secrets/${HF_TOKEN_SECRET} may not read this repository. Accept the model's terms on huggingface.co with that account, or put a token there that has read access, then resume`
          : `Hugging Face refused the download (HTTP ${response.status}): the repository is gated or private. Put an access token of an account that may read it in secrets/${HF_TOKEN_SECRET} (file mode 0600), then resume`,
      );
    } else {
      body.destroy();
      throw new Error(`the download server answered HTTP ${response.status}`);
    }
    state.resumed_from = have;
    state.bytes = have;
    state.total = total;
    job.samples = [{ at: Date.now(), bytes: have }];
    const remaining = total === null ? 0 : total - have;
    if (remaining + reserve > free()) {
      body.destroy();
      throw new Error(
        total === null
          ? `less than the reserve of ${this.settings.disk_reserve_mb} MiB is free on the models disk`
          : `not enough disk space: the file needs ${remaining} more bytes and ${this.settings.disk_reserve_mb} MiB must stay free (settings.models.disk_reserve_mb)`,
      );
    }
    writeFileAtomic(`${part}.json`, JSON.stringify({ url: job.request.url, etag: response.headers.etag ?? null, total } satisfies PartMeta), 0o600);
    this.emitUpdate(job, true);
    this.persist();

    const out = createWriteStream(part, { flags: have > 0 ? 'a' : 'w', mode: 0o640 });
    let failure: Error | null = null;
    let sinceCheck = 0;
    const guard = bandwidthGuard(this.config);
    try {
      await new Promise<void>((resolve, reject) => {
        out.on('error', reject);
        body.on('error', reject);
        body.on('aborted', () => reject(new Error('dropped')));
        body.on('end', resolve);
        body.on('data', (chunk: Buffer) => {
          state.bytes += chunk.length;
          sinceCheck += chunk.length;
          if (total !== null && state.bytes > total) {
            failure = new Error(`the server sent more than the ${total} bytes it announced; the download was stopped and removed`);
            body.destroy(failure);
            return;
          }
          // Without an announced size the only bound is the disk itself: look every 64 MiB.
          if (total === null && sinceCheck >= 64 * 1024 * 1024) {
            sinceCheck = 0;
            if (free() < reserve) {
              failure = new Error(`the models disk is down to its reserve of ${this.settings.disk_reserve_mb} MiB; the download was stopped and removed`);
              body.destroy(failure);
              return;
            }
          }
          // Pause for whatever the bandwidth cap (settings.models.download_max_mb_s) says this chunk costs; pausing
          // the stream stops reading the socket, so TCP slows the sender down. Disk backpressure pauses it too.
          const owed = guard.reserve(chunk.length);
          let holds = 0;
          const hold = (): void => {
            if (holds++ === 0) body.pause();
          };
          const release = (): void => {
            if (--holds === 0 && !job.abort.signal.aborted) body.resume();
          };
          if (owed > 0) {
            hold();
            setTimeout(release, owed).unref();
          }
          if (!out.write(chunk)) {
            hold();
            out.once('drain', release);
          }
          this.progress(job);
        });
      });
    } catch (error) {
      await new Promise<void>((resolve) => out.end(resolve));
      if (failure) {
        this.removePart(state.path);
        throw failure as Error;
      }
      if (job.abort.signal.aborted) throw error;
      return 'dropped';
    }
    await new Promise<void>((resolve, reject) => out.end((error?: Error | null) => (error ? reject(error) : resolve())));
    if (total !== null && state.bytes < total) return 'dropped';
    state.total = state.bytes;
    return 'complete';
  }

  private progress(job: Job): void {
    const now = Date.now();
    const { state, samples } = job;
    const last = samples[samples.length - 1];
    if (!last || now - last.at >= 250) {
      samples.push({ at: now, bytes: state.bytes });
      while (samples.length > 2 && now - (samples[0] as { at: number }).at > 8000) samples.shift();
      const first = samples[0] as { at: number; bytes: number };
      const seconds = (now - first.at) / 1000;
      state.speed_bps = seconds > 0 ? Math.round((state.bytes - first.bytes) / seconds) : 0;
      state.eta_s = state.total !== null && state.speed_bps > 0 ? Math.ceil((state.total - state.bytes) / state.speed_bps) : null;
    }
    this.emitUpdate(job);
  }
}
