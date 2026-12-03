/**
 * Model management in the desktop app (the Models screen): the IPC channels and the pure helpers the screen and the
 * main process share. Every call goes from main (`main/models.ts`) so the API key never enters the renderer.
 *
 * What the server offers here is the web UI's model library (`/api/models/*`, docs/API.md "Model library"): the
 * installed models with their size and GPU fit, the default model, Hugging Face search and recommendations, server
 * side downloads with progress, adding a GGUF that is already on the server or uploading one from this computer.
 * All of it needs an `admin` key; a key without it sees the models it may use and nothing else.
 *
 * The channels are spread into the contract in `api.ts`.
 */
import { z } from 'zod';
import { ModelPatchSchema, RegisterModelRequestSchema, pickDraft, roleOf } from '@moonpie/shared';
import type {
  FitResult,
  HardwareProfile,
  HubRepo,
  HubSearchResponse,
  LocalBrowse,
  LocalScan,
  ModelDownload,
  ModelDownloadList,
  ModelLibrary,
  ModelTest,
  ModelUpload,
  ModelUploadList,
  RecommendedResponse,
  RegisterModelResponse,
} from '@moonpie/shared';
import type { ModelInfo } from './types.js';

export type { FitResult, HardwareProfile, HubRepo, HubSearchResponse, LocalBrowse, LocalScan, ModelDownload, ModelDownloadList, ModelLibrary, ModelTest, ModelUpload, ModelUploadList, RecommendedResponse, RegisterModelResponse };

/* ---------------------------------------------------------------- IPC */

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const serverId = z.string().min(1).max(200);
/** Download and upload ids of the server (`dl_…`, `up_…`): kept loose, they go into a URL encoded. */
const itemId = z.string().regex(/^[A-Za-z0-9_.:-]{1,120}$/, 'not an id');
/** A model id as the registry allows it (`RegisterModelRequestSchema.id`). */
export const ModelIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/, 'not a model id');
/** `owner/name` of a Hugging Face repository. */
export const RepoIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/, 'not a repository (owner/name)');
/** A file name the server accepts under models/llm. */
export const GgufNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.gguf$/i, 'letters, digits, dot, dash and underscore, ending .gguf');
const httpsUrl = z
  .string()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'must be an https link without credentials');

const DownloadItemSchema = z.object({ url: httpsUrl, filename: GgufNameSchema.optional() });

/** Several items at once (mass actions): at most 200, each id once. */
const ids = z
  .array(itemId)
  .min(1)
  .max(200)
  .transform((list) => [...new Set(list)]);
const modelIds = z
  .array(ModelIdSchema)
  .min(1)
  .max(200)
  .transform((list) => [...new Set(list)]);

/** What the server answered for the key: whether it may manage models, and the models it may use. */
export interface ModelsAccess {
  admin: boolean;
  scopes: string[];
  models: ModelInfo[];
  defaultModel: string | null;
  /** Set when the server could not be asked. */
  error: string | null;
}

/** The outcome of a mass action: what worked and why the rest did not. */
export interface BulkResult {
  done: string[];
  failed: { id: string; error: string }[];
}

export const LOCAL_UPLOAD_STATES = ['checking', 'sending', 'paused', 'finishing', 'complete', 'failed', 'cancelled'] as const;
export type LocalUploadState = (typeof LOCAL_UPLOAD_STATES)[number];

/** An upload this app is sending from a file on this computer. */
export interface LocalUploadView {
  key: string;
  serverId: string;
  name: string;
  /** Where the file is on this computer. */
  path: string;
  size: number;
  sent: number;
  /** Bytes per second over the last chunks. */
  speed: number;
  state: LocalUploadState;
  error: string | null;
  /** The server already had part of the file. */
  resumed: boolean;
  upload: ModelUpload | null;
}

export const HUB_SORT_IDS = ['downloads', 'trending', 'recent', 'likes'] as const;
export const USE_IDS = ['general', 'coding', 'uncensored', 'vision', 'small', 'reasoning'] as const;

export const modelsApi = {
  /** Whether this key may manage models (admin), the models it may use and the server's default. Never throws for a 403. */
  'models.access': ch<ModelsAccess>()(z.object({ serverId })),
  'models.library': ch<ModelLibrary>()(z.object({ serverId })),
  'models.hardware': ch<HardwareProfile>()(z.object({ serverId })),
  'models.setDefault': ch<{ default_llm: string }>()(z.object({ serverId, modelId: ModelIdSchema })),
  'models.patch': ch<{ applied: string; notes: string[] }>()(z.object({ serverId, modelId: ModelIdSchema, patch: ModelPatchSchema })),
  /** Remove one or many models from the registry; `deleteFile` also deletes their GGUF under models/llm. */
  'models.remove': ch<BulkResult>()(z.object({ serverId, modelIds, deleteFile: z.boolean().default(false) })),
  'models.test': ch<ModelTest>()(z.object({ serverId, modelId: ModelIdSchema, start: z.boolean().default(false) })),
  /** Add a GGUF as a language model (`dry_run` for the form's preview). */
  'models.register': ch<RegisterModelResponse>()(z.object({ serverId, body: RegisterModelRequestSchema })),
  /** "Restart to apply": the base's replicas finish their requests, stop, and load again with every LoRA adapter registered for it. */
  'models.applyAdapters': ch<{ restarting: string[]; adapters: string[]; notes: string[] }>()(z.object({ serverId, modelId: ModelIdSchema })),

  'models.hub.search': ch<HubSearchResponse>()(z.object({ serverId, q: z.string().max(200), sort: z.enum(HUB_SORT_IDS).default('downloads'), limit: z.number().int().min(1).max(100).default(40) })),
  'models.hub.recommended': ch<RecommendedResponse>()(z.object({ serverId, use: z.enum(USE_IDS).nullable().default(null) })),
  /** The logo of a hub user or organisation as a `data:image/...` URL (fetched and cached by the server), or null. */
  'models.hub.avatar': ch<string | null>()(z.object({ serverId, name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/) })),
  'models.hub.repo': ch<HubRepo>()(z.object({ serverId, repo: RepoIdSchema })),

  'models.downloads.list': ch<ModelDownloadList>()(z.object({ serverId })),
  /** Queue one or several downloads (a model's parts with its projector and drafter) in that order. */
  'models.downloads.start': ch<{ started: ModelDownload[]; failed: { filename: string; error: string }[] }>()(z.object({ serverId, items: z.array(DownloadItemSchema).min(1).max(64) })),
  /** Cancel running ones or forget finished ones, many at once. `keepPart` keeps a partial file to resume later. */
  'models.downloads.cancel': ch<BulkResult>()(z.object({ serverId, ids, keepPart: z.boolean().default(false) })),
  'models.downloads.resume': ch<BulkResult>()(z.object({ serverId, ids })),

  'models.local.browse': ch<LocalBrowse>()(z.object({ serverId, path: z.string().min(1).max(4096).nullable().default(null) })),
  'models.local.scan': ch<LocalScan>()(z.object({ serverId })),

  /** Uploads the server holds (unfinished ones, and finished ones not added yet). */
  'models.uploads.list': ch<ModelUploadList>()(z.object({ serverId })),
  /** Upload a .gguf from this computer. Without `path` a file dialog asks; null when it was closed. */
  'models.uploads.start': ch<LocalUploadView[] | null>()(z.object({ serverId, paths: z.array(z.string().min(1).max(4096)).max(20).optional() })),
  /** The uploads this app is sending (or sent) since it started. */
  'models.uploads.local': ch<LocalUploadView[]>()(z.object({ serverId: serverId.optional() }).optional()),
  'models.uploads.control': ch<LocalUploadView | null>()(z.object({ key: z.string().min(1).max(600), action: z.enum(['pause', 'resume', 'cancel', 'dismiss']) })),
  /** Delete uploads on the server (unfinished or not added), many at once. */
  'models.uploads.forget': ch<BulkResult>()(z.object({ serverId, ids })),
} as const;

export type ModelsChannel = keyof typeof modelsApi;

/* ------------------------------------------------------------ helpers */

/** Bytes as GB the way the web library writes them. */
export function gb(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return '–';
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e11 ? 0 : 1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  if (bytes >= 1e3) return `${Math.round(bytes / 1e3)} kB`;
  return `${bytes} B`;
}
export const gbMb = (mb: number | null | undefined): string => (mb == null ? '–' : `${(mb / 1024).toFixed(1)} GB`);
export const ctxWords = (ctx: number): string => (ctx >= 1024 && ctx % 1024 === 0 ? `${ctx / 1024}k` : String(ctx));
export const compact = (n: number | null | undefined): string => (n == null ? '–' : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
export const paramsWords = (n: number | null | undefined): string | null => (n ? (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B` : `${Math.round(n / 1e6)}M`) : null);

export const FIT_LABEL: Record<FitResult['verdict'], { tone: 'ok' | 'info' | 'warn' | 'danger'; label: (f: Pick<FitResult, 'gpus_needed'>) => string }> = {
  fits_one_gpu: { tone: 'ok', label: () => 'Fits one GPU' },
  fits_split: { tone: 'info', label: (f) => `Needs ${f.gpus_needed} GPUs` },
  needs_cpu_offload: { tone: 'warn', label: () => 'CPU offload' },
  too_big: { tone: 'danger', label: () => 'Too big' },
};

/** States of a download that still move. */
export const ACTIVE_DOWNLOAD = new Set<ModelDownload['state']>(['queued', 'downloading', 'verifying']);
export const isActiveDownload = (d: Pick<ModelDownload, 'state'>): boolean => ACTIVE_DOWNLOAD.has(d.state);

/** Counts for the Downloads tab and its badge. */
export function downloadSummary(list: readonly Pick<ModelDownload, 'state' | 'bytes' | 'total' | 'speed_bps'>[]): { active: number; done: number; stopped: number; bytes: number; total: number; speed: number } {
  let active = 0;
  let done = 0;
  let stopped = 0;
  let bytes = 0;
  let total = 0;
  let speed = 0;
  for (const d of list) {
    if (ACTIVE_DOWNLOAD.has(d.state)) {
      active++;
      bytes += d.bytes;
      total += d.total ?? d.bytes;
      speed += d.speed_bps;
    } else if (d.state === 'done') done++;
    else stopped++;
  }
  return { active, done, stopped, bytes, total, speed };
}

/** Which downloads a "select all of this kind" button picks. */
export function selectDownloads(list: readonly Pick<ModelDownload, 'id' | 'state'>[], which: 'all' | 'finished' | 'failed' | 'active'): string[] {
  return list
    .filter((d) => (which === 'all' ? true : which === 'active' ? ACTIVE_DOWNLOAD.has(d.state) : which === 'finished' ? d.state === 'done' : d.state === 'failed' || d.state === 'cancelled' || d.state === 'interrupted'))
    .map((d) => d.id);
}

/**
 * The file name a download of `path` from `repo` gets in models/llm: projectors and drafts carry the repo name
 * (they are named alike across repositories). The same rule as the web library's repository page.
 */
export function downloadName(repo: string, path: string, role: 'model' | 'mmproj' | 'draft'): string {
  const base = path.split('/').pop() ?? path;
  if (role === 'model') return base.replace(/[^A-Za-z0-9._-]+/g, '-');
  const repoName = repo.split('/')[1] ?? 'model';
  const marked = role === 'draft' && roleOf(base) !== 'draft' ? `draft-${base}` : base;
  return `${repoName}-${marked}`.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** The projector offered first: an f16 one (not bf16), else the first. */
export function defaultMmproj<T extends { path: string }>(list: readonly T[]): T | undefined {
  return list.find((m) => /f16/i.test(m.path) && !/bf16/i.test(m.path)) ?? list[0];
}

/** The drafter offered first (MTP before others, see `pickDraft`). */
export function defaultDraft<T extends { path: string }>(list: readonly T[]): T | undefined {
  return pickDraft(list);
}

/** What to queue for one variant of a repository: its parts, then the chosen projector and drafter. */
export function variantDownloads(
  repo: Pick<HubRepo, 'id' | 'mmproj' | 'drafts'>,
  variant: Pick<HubRepo['variants'][number], 'files'>,
  options: { mmproj?: string | null; draft?: string | null } = {},
): { url: string; filename: string; role: 'model' | 'mmproj' | 'draft' }[] {
  const out: { url: string; filename: string; role: 'model' | 'mmproj' | 'draft' }[] = variant.files.map((f) => ({ url: f.url, filename: downloadName(repo.id, f.path, 'model'), role: 'model' as const }));
  const mm = options.mmproj ? repo.mmproj.find((m) => m.path === options.mmproj) : undefined;
  if (mm) out.push({ url: mm.url, filename: downloadName(repo.id, mm.path, 'mmproj'), role: 'mmproj' });
  const dr = options.draft ? repo.drafts.find((d) => d.path === options.draft) : undefined;
  if (dr) out.push({ url: dr.url, filename: downloadName(repo.id, dr.path, 'draft'), role: 'draft' });
  return out;
}

/** A file name the server accepts for an upload: letters, digits, dot, dash, underscore, ending `.gguf`. */
export function safeGgufName(name: string): string {
  const base = name.replace(/\.gguf$/i, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 180) || 'model';
  return `${base}.gguf`;
}

/** The next chunk to send: `[start, end)`, or null when everything is there. */
export function nextChunk(received: number, size: number, chunkBytes: number): [number, number] | null {
  if (received >= size) return null;
  return [received, Math.min(size, received + Math.max(1, chunkBytes))];
}

/** The file name of a Hugging Face `resolve` link, made safe for models/llm; null when it is not a .gguf link. */
export function filenameFromUrl(url: string): string | null {
  try {
    const last = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
    return /\.gguf$/i.test(last) ? safeGgufName(last) : null;
  } catch {
    return null;
  }
}

/** Downloads that finished, are models (not projectors or drafts, not a later part) and are not added yet. */
export function readyToAdd(list: readonly ModelDownload[], registeredPaths: ReadonlySet<string>): ModelDownload[] {
  return list.filter((d) => {
    if (d.state !== 'done' || d.registered || registeredPaths.has(d.path)) return false;
    if (roleOf(d.filename) !== 'model') return false;
    const part = /-(\d{5})-of-\d{5}\.gguf$/i.exec(d.filename);
    return !part || part[1] === '00001';
  });
}

/** Totals of the installed models for the Library header. */
export function librarySummary(lib: Pick<ModelLibrary, 'llm'>): { count: number; bytes: number; running: number; fitsOne: number; enabled: number } {
  let bytes = 0;
  let running = 0;
  let fitsOne = 0;
  let enabled = 0;
  for (const m of lib.llm) {
    bytes += m.file?.size ?? 0;
    if (m.replicas.some((r) => r.state === 'ready' || r.state === 'starting')) running++;
    if (m.fit?.verdict === 'fits_one_gpu') fitsOne++;
    if (m.model.enabled !== false) enabled++;
  }
  return { count: lib.llm.length, bytes, running, fitsOne, enabled };
}
