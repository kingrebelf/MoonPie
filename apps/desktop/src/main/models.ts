/**
 * The Models screen's calls to a Moon-Pie server (`/api/models/*`, the web UI's model library), and the uploads of
 * GGUF files from this computer. The renderer never sees the API key: it names a server profile, main builds the
 * request. Everything here except `access` needs an `admin` key; the server checks that, this module only avoids
 * calling what the key may not.
 *
 * Uploads are sent in the chunks the server asks for (`chunk_bytes`, under Cloudflare's 100 MB per request), so a
 * dropped connection or a server restart costs one chunk. An unfinished upload of the same file name and size is
 * continued instead of started again. Only real GGUF files (they start with the bytes `GGUF`) are sent.
 */
import { open, stat } from 'node:fs/promises';
import nodePath from 'node:path';
import { ROUTES, anyKnownMaker, path as routePath } from '@moonpie/shared';
import type { HardwareProfile, HubRepo, HubSearchResponse, LocalBrowse, LocalScan, ModelDownload, ModelDownloadList, ModelLibrary, ModelTest, ModelUpload, ModelUploadList, RecommendedResponse, RegisterModelResponse } from '@moonpie/shared';
import type { Handlers } from './ipc.js';
import { AppError } from './context.js';
import { clientFor, explain, listModels, statusOf, whoAmI, type ServerAuth } from './server-api.js';
import { filenameFromUrl, nextChunk, safeGgufName, type BulkResult, type LocalUploadView, type ModelsAccess, type ModelsChannel } from '../shared/models-api.js';

const LONG = 120_000;
/** One chunk may be 64 MiB over a slow line. */
const CHUNK_TIMEOUT = 15 * 60_000;
const MAX_LOCAL_UPLOADS = 50;
const LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const LOGO_MAX_BYTES = 512 * 1024;

export interface ModelServiceDeps {
  auth(serverId: string): ServerAuth;
  /** Ask for .gguf files with the native dialog; null when it was closed. */
  pickFiles?(): Promise<string[] | null>;
  /** Wait between retries of a failed chunk (tests make it short). */
  retryDelayMs?: number;
}

/** Run `fn` for each id, one after the other (the server does the heavy part), and say what failed. */
export async function bulk(ids: readonly string[], fn: (id: string) => Promise<unknown>): Promise<BulkResult> {
  const out: BulkResult = { done: [], failed: [] };
  for (const id of ids) {
    try {
      await fn(id);
      out.done.push(id);
    } catch (err) {
      out.failed.push({ id, error: explain(err) });
    }
  }
  return out;
}

/** True when the first four bytes of the file are the GGUF magic. */
export async function isGgufFile(file: string): Promise<boolean> {
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    return bytesRead === 4 && buf.toString('latin1') === 'GGUF';
  } finally {
    await fh.close();
  }
}

class UploadJob {
  view: LocalUploadView;
  private paused = false;
  private cancelled = false;
  private running = false;
  private controller: AbortController | null = null;
  private samples: { at: number; bytes: number }[] = [];

  constructor(
    private readonly service: ModelService,
    readonly serverId: string,
    readonly file: string,
    size: number,
  ) {
    this.view = { key: `${serverId}:${file}`, serverId, name: nodePath.basename(file), path: file, size, sent: 0, speed: 0, state: 'checking', error: null, resumed: false, upload: null };
  }

  private set(patch: Partial<LocalUploadView>): void {
    this.view = { ...this.view, ...patch };
  }

  get busy(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.view.state === 'complete' || this.cancelled) return;
    if (this.running) {
      // Resumed while the last chunk of a pause was still in flight: keep going instead of stopping after it.
      this.paused = false;
      if (this.view.state === 'paused') this.set({ state: 'sending' });
      return;
    }
    this.running = true;
    this.paused = false;
    const client = () => clientFor(this.service.auth(this.serverId), LONG);
    try {
      let upload = this.view.upload;
      if (!upload) {
        const filename = safeGgufName(this.view.name);
        // An unfinished upload of this file (same name and size) goes on where it stopped.
        const list = await client().json<ModelUploadList>(ROUTES.modelUploads);
        if (this.view.size > list.max_bytes) throw new AppError('too_large', `${this.view.name} is larger than this server takes (${Math.round(list.max_bytes / 1e9)} GB, settings.models.upload_max_bytes).`);
        upload = list.uploads.find((u) => u.filename === filename && u.size === this.view.size && u.state === 'receiving') ?? null;
        if (upload) this.set({ resumed: upload.received > 0 });
        else upload = await client().json<ModelUpload>(ROUTES.modelUploads, { body: { filename, size: this.view.size, overwrite: false } });
        if (this.cancelled) {
          // Cancelled while the server was being asked: drop what it just made, keep the view "cancelled".
          const id = upload.id;
          await client().json(routePath(ROUTES.modelUpload, { id }), { method: 'DELETE' }).catch(() => undefined);
          return;
        }
      }
      this.set({ upload, sent: upload.received, state: upload.state === 'complete' ? 'complete' : 'sending', error: null });
      await this.pump(upload);
    } catch (err) {
      if (!this.cancelled) this.set({ state: 'failed', error: explain(err), speed: 0 });
    } finally {
      this.running = false;
    }
  }

  private async pump(initial: ModelUpload): Promise<void> {
    let upload = initial;
    let failures = 0;
    const fh = await open(this.file, 'r');
    try {
      while (!this.cancelled) {
        if (upload.state === 'complete' || upload.state === 'failed' || upload.state === 'cancelled') break;
        if (this.paused) {
          this.set({ state: 'paused', speed: 0 });
          return;
        }
        const range = nextChunk(upload.received, upload.size, upload.chunk_bytes);
        const data = new Uint8Array(range ? range[1] - range[0] : 0);
        if (range) {
          const { bytesRead } = await fh.read(data, 0, data.length, range[0]);
          if (bytesRead !== data.length) throw new AppError('file_changed', 'The file changed on this computer while it was being sent.');
        } else this.set({ state: 'finishing' });
        this.controller = new AbortController();
        try {
          upload = await clientFor(this.service.auth(this.serverId), CHUNK_TIMEOUT).json<ModelUpload>(routePath(ROUTES.modelUpload, { id: upload.id }), {
            method: 'PUT',
            body: data,
            query: { offset: upload.received },
            headers: { 'content-type': 'application/octet-stream' },
            signal: this.controller.signal,
          });
          failures = 0;
          this.sample(upload.received);
          this.set({ upload, sent: upload.received, state: upload.state === 'complete' ? 'complete' : upload.received >= upload.size ? 'finishing' : 'sending' });
        } catch (err) {
          if (this.cancelled) return;
          const s = statusOf(err);
          if (s === 409) {
            // The server is at another offset (a chunk landed but its answer was lost): ask where, go on from there.
            upload = await clientFor(this.service.auth(this.serverId)).json<ModelUpload>(routePath(ROUTES.modelUpload, { id: upload.id }));
            this.set({ upload, sent: upload.received });
            continue;
          }
          if (this.paused) continue;
          failures++;
          if (failures > 3 || (s !== null && s < 500 && s !== 408 && s !== 429)) throw err;
          await new Promise((r) => setTimeout(r, (this.service.retryDelayMs ?? 1500) * failures));
          upload = await clientFor(this.service.auth(this.serverId))
            .json<ModelUpload>(routePath(ROUTES.modelUpload, { id: upload.id }))
            .catch(() => upload);
        } finally {
          this.controller = null;
        }
      }
    } finally {
      await fh.close();
    }
    if (upload.state === 'complete') this.set({ state: 'complete', upload, speed: 0 });
    else if (upload.state === 'failed') this.set({ state: 'failed', upload, error: upload.error, speed: 0 });
  }

  private sample(bytes: number): void {
    const now = Date.now();
    this.samples.push({ at: now, bytes });
    while (this.samples.length > 2 && now - (this.samples[0]?.at ?? now) > 10_000) this.samples.shift();
    const first = this.samples[0];
    const seconds = first ? (now - first.at) / 1000 : 0;
    this.set({ speed: first && seconds > 0 ? Math.round((bytes - first.bytes) / seconds) : 0 });
  }

  pause(): void {
    this.paused = true;
    if (!this.running && this.view.state !== 'complete' && this.view.state !== 'cancelled') this.set({ state: 'paused', speed: 0 });
  }

  async cancel(): Promise<void> {
    if (this.view.state === 'complete') return;
    this.cancelled = true;
    this.controller?.abort();
    const id = this.view.upload?.id;
    if (id) {
      await clientFor(this.service.auth(this.serverId))
        .json(routePath(ROUTES.modelUpload, { id }), { method: 'DELETE' })
        .catch(() => undefined);
    }
    this.set({ state: 'cancelled', speed: 0 });
  }
}

export class ModelService {
  private uploads = new Map<string, UploadJob>();
  readonly retryDelayMs: number | undefined;

  constructor(private readonly deps: ModelServiceDeps) {
    this.retryDelayMs = deps.retryDelayMs;
  }

  auth(serverId: string): ServerAuth {
    return this.deps.auth(serverId);
  }

  private c(serverId: string, timeout?: number) {
    return clientFor(this.deps.auth(serverId), timeout);
  }

  /** Who the key is, as far as models go. A key without admin gets the models it may use and `admin: false`. */
  async access(serverId: string): Promise<ModelsAccess> {
    const auth = this.deps.auth(serverId);
    const listed = await listModels(auth);
    let scopes: string[] = [];
    let admin = false;
    try {
      const who = await whoAmI(auth);
      if (who.status === 'ok') {
        scopes = who.info.scopes;
        admin = scopes.includes('admin');
      } else if (who.status === 'missing') {
        // A server from before whoami: the library route answers only an admin key.
        try {
          await clientFor(auth).json(ROUTES.modelHardware);
          admin = true;
          scopes = ['admin'];
        } catch {
          admin = false;
        }
      }
    } catch (err) {
      return { admin: false, scopes: [], models: listed.models, defaultModel: listed.defaultModel, error: explain(err) };
    }
    return { admin, scopes, models: listed.models, defaultModel: listed.defaultModel, error: listed.error ?? null };
  }

  library(serverId: string): Promise<ModelLibrary> {
    return this.c(serverId, 30_000).json<ModelLibrary>(ROUTES.modelLibrary);
  }

  hardware(serverId: string): Promise<HardwareProfile> {
    return this.c(serverId).json<HardwareProfile>(ROUTES.modelHardware);
  }

  applyAdapters(serverId: string, modelId: string): Promise<{ restarting: string[]; adapters: string[]; notes: string[] }> {
    return this.c(serverId).json(routePath(ROUTES.modelLlmApplyAdapters, { id: modelId }), { method: 'POST', body: {} });
  }

  setDefault(serverId: string, modelId: string): Promise<{ default_llm: string }> {
    return this.c(serverId).json(routePath(ROUTES.modelLlmDefault, { id: modelId }), { method: 'POST', body: {} });
  }

  async patch(serverId: string, modelId: string, patch: Record<string, unknown>): Promise<{ applied: string; notes: string[] }> {
    const res = await this.c(serverId, LONG).json<{ applied?: string; notes?: string[] }>(routePath(ROUTES.modelLlmEntry, { id: modelId }), { method: 'PATCH', body: patch });
    return { applied: String(res?.applied ?? 'live'), notes: Array.isArray(res?.notes) ? res.notes.map(String) : [] };
  }

  remove(serverId: string, modelIds: readonly string[], deleteFile: boolean): Promise<BulkResult> {
    return bulk(modelIds, (id) => this.c(serverId, LONG).json(routePath(ROUTES.modelLlmEntry, { id }), { method: 'DELETE', ...(deleteFile ? { query: { delete_file: 1 } } : {}) }));
  }

  test(serverId: string, modelId: string, start: boolean): Promise<ModelTest> {
    const route = routePath(ROUTES.modelLlmTest, { id: modelId });
    return start ? this.c(serverId, LONG).json<ModelTest>(route, { method: 'POST', body: {} }) : this.c(serverId).json<ModelTest>(route);
  }

  register(serverId: string, body: Record<string, unknown>): Promise<RegisterModelResponse> {
    return this.c(serverId, LONG).json<RegisterModelResponse>(ROUTES.modelLlm, { body });
  }

  hubSearch(serverId: string, q: string, sort: string, limit: number): Promise<HubSearchResponse> {
    return this.c(serverId, 30_000).json<HubSearchResponse>(ROUTES.modelHubSearch, { query: { filter: 'gguf', q, sort, limit } });
  }

  hubRecommended(serverId: string, use: string | null): Promise<RecommendedResponse> {
    return this.c(serverId, 30_000).json<RecommendedResponse>(ROUTES.modelHubRecommended, use ? { query: { use } } : {});
  }

  hubRepo(serverId: string, repo: string): Promise<HubRepo> {
    const [owner = '', name = ''] = repo.split('/');
    return this.c(serverId, 30_000).json<HubRepo>(routePath(ROUTES.modelHubRepo, { owner, name }));
  }

  /**
   * A maker's logo as a data URL for the window (its CSP allows `data:` pictures, never another host). The server
   * fetches it from Hugging Face and checks it is a PNG, JPEG, WebP or GIF; this checks the type and size again.
   * Null when the name has no logo, logos are off or the server cannot be reached. A known maker's logo comes from
   * the route every signed-in user may call (a server added with a key that is not an admin's still shows them).
   */
  async hubAvatar(serverId: string, name: string): Promise<string | null> {
    try {
      const res = await this.c(serverId, 20_000).raw(anyKnownMaker(name) ? routePath(ROUTES.modelMakerLogo, { name }) : routePath(ROUTES.modelHubAvatar, { name }), { headers: { accept: 'image/*' } });
      const type = (res.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
      if (!LOGO_TYPES.has(type)) return null;
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length === 0 || data.length > LOGO_MAX_BYTES) return null;
      return `data:${type};base64,${data.toString('base64')}`;
    } catch {
      return null;
    }
  }

  downloads(serverId: string): Promise<ModelDownloadList> {
    return this.c(serverId).json<ModelDownloadList>(ROUTES.modelDownloads);
  }

  async startDownloads(serverId: string, items: readonly { url: string; filename?: string }[]): Promise<{ started: ModelDownload[]; failed: { filename: string; error: string }[] }> {
    const started: ModelDownload[] = [];
    const failed: { filename: string; error: string }[] = [];
    for (const item of items) {
      const filename = item.filename ?? filenameFromUrl(item.url) ?? undefined;
      try {
        started.push(await this.c(serverId, 30_000).json<ModelDownload>(ROUTES.modelDownloads, { body: { url: item.url, ...(filename ? { filename } : {}) } }));
      } catch (err) {
        failed.push({ filename: filename ?? item.url, error: explain(err) });
      }
    }
    return { started, failed };
  }

  cancelDownloads(serverId: string, ids: readonly string[], keepPart: boolean): Promise<BulkResult> {
    return bulk(ids, (id) => this.c(serverId).json(routePath(ROUTES.modelDownload, { id }), { method: 'DELETE', ...(keepPart ? { query: { keep_part: 1 } } : {}) }));
  }

  resumeDownloads(serverId: string, ids: readonly string[]): Promise<BulkResult> {
    return bulk(ids, (id) => this.c(serverId).json(routePath(ROUTES.modelDownloadResume, { id }), { method: 'POST', body: {} }));
  }

  browse(serverId: string, dir: string | null): Promise<LocalBrowse> {
    return this.c(serverId, 30_000).json<LocalBrowse>(ROUTES.modelLocalBrowse, dir ? { query: { path: dir } } : {});
  }

  scan(serverId: string): Promise<LocalScan> {
    return this.c(serverId, LONG).json<LocalScan>(ROUTES.modelLocalScan, { method: 'POST', body: {} });
  }

  serverUploads(serverId: string): Promise<ModelUploadList> {
    return this.c(serverId).json<ModelUploadList>(ROUTES.modelUploads);
  }

  forgetUploads(serverId: string, ids: readonly string[]): Promise<BulkResult> {
    return bulk(ids, (id) => this.c(serverId).json(routePath(ROUTES.modelUpload, { id }), { method: 'DELETE' }));
  }

  /** Check each file and start sending it. Refuses what is not an absolute path to a regular GGUF file. */
  async startUploads(serverId: string, given?: readonly string[]): Promise<LocalUploadView[] | null> {
    const files = given?.length ? [...given] : await (this.deps.pickFiles?.() ?? Promise.resolve(null));
    if (!files || files.length === 0) return null;
    const out: LocalUploadView[] = [];
    for (const file of files) {
      if (!nodePath.isAbsolute(file) || !/\.gguf$/i.test(file)) throw new AppError('invalid_request', `${nodePath.basename(file)}: only .gguf files can be uploaded.`);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile() || info.size <= 0) throw new AppError('not_found', `${nodePath.basename(file)} is not a file this app can read.`);
      if (!(await isGgufFile(file))) throw new AppError('invalid_request', `${nodePath.basename(file)} is not a GGUF file (it does not start with "GGUF").`);
      const key = `${serverId}:${file}`;
      let job = this.uploads.get(key);
      if (!job || job.view.state === 'cancelled' || job.view.state === 'failed' || job.view.size !== info.size) {
        job = new UploadJob(this, serverId, file, info.size);
        this.uploads.delete(key);
        this.uploads.set(key, job);
        this.trim();
      }
      void job.start();
      out.push(job.view);
    }
    return out;
  }

  localUploads(serverId?: string): LocalUploadView[] {
    return [...this.uploads.values()].filter((j) => !serverId || j.serverId === serverId).map((j) => j.view).reverse();
  }

  async controlUpload(key: string, action: 'pause' | 'resume' | 'cancel' | 'dismiss'): Promise<LocalUploadView | null> {
    const job = this.uploads.get(key);
    if (!job) return null;
    if (action === 'pause') job.pause();
    else if (action === 'resume') void job.start();
    else if (action === 'cancel') await job.cancel();
    else {
      if (job.busy) job.pause();
      this.uploads.delete(key);
      return null;
    }
    return job.view;
  }

  /** Stop every upload (the app is quitting); the server keeps what it has for a later resume. */
  pauseAll(): void {
    for (const job of this.uploads.values()) job.pause();
  }

  private trim(): void {
    while (this.uploads.size > MAX_LOCAL_UPLOADS) {
      const oldest = [...this.uploads.entries()].find(([, j]) => !j.busy);
      if (!oldest) break;
      this.uploads.delete(oldest[0]);
    }
  }

  handlers(): Pick<Handlers, ModelsChannel> {
    return {
      'models.access': ({ serverId }) => this.access(serverId),
      'models.library': ({ serverId }) => this.library(serverId),
      'models.hardware': ({ serverId }) => this.hardware(serverId),
      'models.setDefault': ({ serverId, modelId }) => this.setDefault(serverId, modelId),
      'models.applyAdapters': ({ serverId, modelId }) => this.applyAdapters(serverId, modelId),
      'models.patch': ({ serverId, modelId, patch }) => this.patch(serverId, modelId, patch as Record<string, unknown>),
      'models.remove': ({ serverId, modelIds, deleteFile }) => this.remove(serverId, modelIds, deleteFile),
      'models.test': ({ serverId, modelId, start }) => this.test(serverId, modelId, start),
      'models.register': ({ serverId, body }) => this.register(serverId, body as Record<string, unknown>),
      'models.hub.search': ({ serverId, q, sort, limit }) => this.hubSearch(serverId, q, sort, limit),
      'models.hub.recommended': ({ serverId, use }) => this.hubRecommended(serverId, use),
      'models.hub.repo': ({ serverId, repo }) => this.hubRepo(serverId, repo),
      'models.hub.avatar': ({ serverId, name }) => this.hubAvatar(serverId, name),
      'models.downloads.list': ({ serverId }) => this.downloads(serverId),
      'models.downloads.start': ({ serverId, items }) => this.startDownloads(serverId, items),
      'models.downloads.cancel': ({ serverId, ids, keepPart }) => this.cancelDownloads(serverId, ids, keepPart),
      'models.downloads.resume': ({ serverId, ids }) => this.resumeDownloads(serverId, ids),
      'models.local.browse': ({ serverId, path }) => this.browse(serverId, path),
      'models.local.scan': ({ serverId }) => this.scan(serverId),
      'models.uploads.list': ({ serverId }) => this.serverUploads(serverId),
      'models.uploads.start': ({ serverId, paths }) => this.startUploads(serverId, paths),
      'models.uploads.local': (req) => this.localUploads(req?.serverId),
      'models.uploads.control': ({ key, action }) => this.controlUpload(key, action),
      'models.uploads.forget': ({ serverId, ids }) => this.forgetUploads(serverId, ids),
    };
  }
}
