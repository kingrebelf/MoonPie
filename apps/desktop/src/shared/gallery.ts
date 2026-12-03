/**
 * Pure helpers of the desktop Studio gallery: sorting, the "show only" filter, multi-select (click, shift-click
 * ranges, select all / failed / none / invert), the request that "Run again" sends, and the summary of a bulk
 * action. The renderer (screens/studio/Gallery.tsx) and main (main/studio-gallery.ts) both use them; tests in
 * test/studio-gallery.test.ts.
 */
import type { JobView } from '@moonpie/shared';
import type { StudioCreateKind, StudioTab } from './media.js';

export type GallerySort = 'newest' | 'oldest' | 'name';
export const GALLERY_SORTS: readonly GallerySort[] = ['newest', 'oldest', 'name'];

/** "Show only": everything, the finished ones, or what failed or was cancelled. */
export type GalleryShow = 'all' | 'ok' | 'failed';

/**
 * The `state` queries of `GET /v1/jobs` for a "show only" choice (empty: no filter). The server takes one state per
 * request, so "failed" is two requests whose pages `mergeJobPages` joins.
 */
export function stateQueriesOf(show: GalleryShow): string[] {
  return show === 'ok' ? ['succeeded'] : show === 'failed' ? ['failed', 'cancelled'] : [];
}

/** Several pages of `GET /v1/jobs` as one: newest first, each job once, at most `limit`. */
export function mergeJobPages<T extends Pick<JobView, 'id' | 'created_at'>>(pages: readonly (readonly T[])[], limit: number): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const page of pages) {
    for (const j of page) {
      if (seen.has(j.id)) continue;
      seen.add(j.id);
      out.push(j);
    }
  }
  return out.sort((a, b) => b.created_at - a.created_at).slice(0, limit);
}

/* ---------------------------------------------------- "Only mine" / "Everyone" */

/** Whose jobs the Studio lists (docs/API.md "Whose jobs a list shows"). */
export type GalleryOwner = 'me' | 'all';

/** Where the renderer remembers the choice: one map of tab to choice per server and key (the account behind it). */
export const OWNER_VIEW_STORAGE = 'moonpie.desktop.ownerView';

/** The account a choice belongs to: the active server and its key (the key's last four characters tell keys apart). */
export function ownerAccountKey(server: { id: string; keyTail: string | null } | null): string {
  return server ? `${server.id}:${server.keyTail ?? 'nokey'}` : 'none';
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function readChoices(storage: Store | null, account: string): Record<string, GalleryOwner> {
  try {
    const raw = JSON.parse(storage?.getItem(`${OWNER_VIEW_STORAGE}.${account}`) ?? '{}') as Record<string, unknown>;
    const out: Record<string, GalleryOwner> = {};
    if (raw && typeof raw === 'object') for (const [tab, view] of Object.entries(raw)) if (view === 'me' || view === 'all') out[tab] = view;
    return out;
  } catch {
    return {};
  }
}

/** One tab's choice for an account; "Only mine" until it was changed. */
export function readOwnerView(storage: Store | null, account: string, tab: string): GalleryOwner {
  return readChoices(storage, account)[tab] ?? 'me';
}

/** Remember one tab's choice for an account (other tabs and accounts are kept). */
export function writeOwnerView(storage: Store | null, account: string, tab: string, view: GalleryOwner): void {
  try {
    storage?.setItem(`${OWNER_VIEW_STORAGE}.${account}`, JSON.stringify({ ...readChoices(storage, account), [tab]: view }));
  } catch {
    /* storage is off: this visit only */
  }
}

/** The title a tile shows: the name, else the prompt or spoken line, else the kind and the end of the id. */
export function galleryTitle(job: Pick<JobView, 'name' | 'params' | 'id'> & { kind?: string }): string {
  const p = job.params ?? {};
  const prompt = typeof p.prompt === 'string' ? p.prompt : typeof p.input === 'string' ? p.input : '';
  if (job.name || prompt) return job.name || prompt;
  const kind = job.kind;
  const noun = kind === '3d' ? '3D model' : kind === 'cutout' ? 'Cutout' : kind === 'sound' ? 'Sound' : kind === 'music' ? 'Song' : kind === 'voice' ? 'Speech' : kind === 'video' ? 'Clip' : 'Picture';
  return `${noun} ${job.id.slice(-6)}`;
}

/** The jobs in the chosen order (a new array; the server lists newest first, ties keep their order). */
export function sortJobs<T extends Pick<JobView, 'id' | 'name' | 'params' | 'created_at'> & { kind?: string }>(jobs: readonly T[], sort: GallerySort): T[] {
  const list = [...jobs];
  if (sort === 'newest') return list.sort((a, b) => b.created_at - a.created_at);
  if (sort === 'oldest') return list.sort((a, b) => a.created_at - b.created_at);
  return list.sort((a, b) => galleryTitle(a).localeCompare(galleryTitle(b), undefined, { sensitivity: 'base', numeric: true }));
}

/** The jobs a "show only" choice keeps (the server filters too; this keeps the page right between reloads). */
export function filterShown<T extends Pick<JobView, 'state'>>(jobs: readonly T[], show: GalleryShow): T[] {
  if (show === 'ok') return jobs.filter((j) => j.state === 'succeeded');
  if (show === 'failed') return jobs.filter((j) => j.state === 'failed' || j.state === 'cancelled');
  return [...jobs];
}

/* ---------------------------------------------------------- selection */

export interface Selection {
  ids: ReadonlySet<string>;
  /** The last tile clicked without shift: the start of a shift-click range. */
  anchor: string | null;
}
export const EMPTY_SELECTION: Selection = { ids: new Set(), anchor: null };

/**
 * One click on a tile while selecting. Without shift it toggles the tile and makes it the anchor; with shift it
 * selects every tile from the anchor to this one in the shown order (and keeps what was selected before).
 */
export function clickSelect(sel: Selection, id: string, order: readonly string[], shift = false): Selection {
  const next = new Set(sel.ids);
  if (shift && sel.anchor && sel.anchor !== id) {
    const a = order.indexOf(sel.anchor);
    const b = order.indexOf(id);
    if (a >= 0 && b >= 0) {
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) next.add(order[i]!);
      return { ids: next, anchor: sel.anchor };
    }
  }
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return { ids: next, anchor: id };
}

export type SelectPreset = 'all' | 'none' | 'invert' | 'failed' | 'unstarred';

/** A quick choice of the selection menu over the shown jobs. */
export function presetSelect(jobs: readonly Pick<JobView, 'id' | 'state' | 'favorite'>[], preset: SelectPreset, current: ReadonlySet<string> = new Set()): Selection {
  let ids: string[];
  if (preset === 'all') ids = jobs.map((j) => j.id);
  else if (preset === 'none') ids = [];
  else if (preset === 'invert') ids = jobs.filter((j) => !current.has(j.id)).map((j) => j.id);
  else if (preset === 'failed') ids = jobs.filter((j) => j.state === 'failed' || j.state === 'cancelled').map((j) => j.id);
  else ids = jobs.filter((j) => !j.favorite).map((j) => j.id);
  return { ids: new Set(ids), anchor: null };
}

/** The selection with ids no longer shown dropped (after a reload, a delete or a new filter). */
export function pruneSelection(sel: Selection, shown: readonly string[]): Selection {
  const keep = new Set(shown);
  const ids = [...sel.ids].filter((id) => keep.has(id));
  if (ids.length === sel.ids.size) return sel;
  return { ids: new Set(ids), anchor: sel.anchor && keep.has(sel.anchor) ? sel.anchor : null };
}

/* ---------------------------------------------------------- run again */

/** The Studio tab that makes a kind of job. */
export const TAB_OF_KIND: Record<string, StudioTab> = { image: 'images', cutout: 'images', '3d': '3d', sound: 'sound', music: 'music', video: 'video', voice: 'voice', avatar: 'avatar' };

const CREATE_KINDS = new Set<string>(['image', 'cutout', '3d', 'sound', 'music', 'video']);

export interface RerunRequest {
  /** The create kind (`studio.create`); null when the Studio cannot send it again by itself (speech, avatar). */
  kind: StudioCreateKind | null;
  body: Record<string, unknown>;
  /** What was uploaded and is not kept by the server (the form is filled in and waits for it), or null. */
  uploads: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The request that made a job, rebuilt from the parameters the server kept (the web Studio's `requestOf`). Pictures
 * of earlier jobs come back as `moonpie-job:<id>` references, which main turns into the picture; uploads are not
 * kept, so `uploads` says what would have to be added again.
 */
export function rerunRequest(job: Pick<JobView, 'kind' | 'params' | 'name' | 'parent_id'>): RerunRequest {
  const p = job.params ?? {};
  const body: Record<string, unknown> = {};
  const keep = (keys: string[]): void => {
    for (const k of keys) if (p[k] !== null && p[k] !== undefined && p[k] !== '') body[k] = p[k];
  };
  let uploads: string | null = null;
  switch (job.kind) {
    case 'image': {
      keep(['prompt', 'width', 'height', 'seed', 'steps', 'negative_prompt', 'guidance']);
      const ids = Array.isArray(p.reference_ids) ? (p.reference_ids as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      if (ids.length) body.reference_image_ids = ids;
      const inline = (num(p.references) ?? 0) - ids.length;
      if (inline > 0) uploads = `${inline} reference picture${inline === 1 ? '' : 's'}`;
      break;
    }
    case 'cutout':
      if (job.parent_id) body.image_id = job.parent_id;
      else uploads = 'the picture';
      break;
    case '3d':
      keep(['engine', 'seed', 'mode', 'resolution', 'gaussian', 'smooth_shading']);
      if (p.params && typeof p.params === 'object' && Object.keys(p.params).length) body.params = p.params;
      if (job.parent_id && (num(p.inputs) ?? 1) <= 1) body.image_base64 = `moonpie-job:${job.parent_id}`;
      else uploads = (num(p.inputs) ?? 1) > 1 ? `${String(p.inputs)} pictures` : 'the picture';
      break;
    case 'sound':
      keep(['prompt', 'engine', 'seconds', 'seed', 'steps', 'cfg_scale', 'negative_prompt', 'normalize', 'window_seconds']);
      break;
    case 'music':
      keep(['engine', 'prompt', 'lyrics', 'instrumental', 'negative_prompt', 'vocal', 'seconds', 'seed', 'bpm', 'key', 'time_signature', 'quality', 'style_strength', 'weirdness', 'stems', 'normalize']);
      if (typeof p.reference === 'string' && p.reference !== 'upload') body.reference_job_id = p.reference;
      else if (p.reference === 'upload') uploads = 'the reference audio';
      break;
    case 'video': {
      keep(['prompt', 'negative_prompt', 'resolution', 'aspect', 'seconds', 'quality', 'steps', 'guidance', 'conditioning_scale', 'seed']);
      const inputs = Array.isArray(p.inputs) ? p.inputs.length : 0;
      if (inputs > 0) uploads = `${inputs} input picture${inputs === 1 ? '' : 's'}`;
      break;
    }
    default:
      break;
  }
  if (job.name) body.name = job.name;
  return { kind: CREATE_KINDS.has(job.kind) ? (job.kind as StudioCreateKind) : null, body, uploads };
}

/* ------------------------------------------------------- bulk results */

export interface BulkResult {
  /** Ids the action went through for. */
  done: string[];
  /** Ids it did not, with the server's reason. */
  failed: { id: string; error: string }[];
}

export interface BulkDeleteResult extends BulkResult {
  /** True when the server's bulk route did it in one request; false when it went job by job. */
  bulk: boolean;
}

export interface BulkDownloadResult extends BulkResult {
  /** The folder the files went to (null: the user cancelled the folder picker). */
  folder: string | null;
}

/** One line for a toast: "Deleted 12 items" / "Deleted 10 of 12 items; 2 failed: <first reason>". */
export function bulkSummary(verb: string, r: BulkResult): string {
  const total = r.done.length + r.failed.length;
  const noun = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
  if (!r.failed.length) return `${verb} ${noun(r.done.length)}`;
  if (!r.done.length) return `Nothing ${verb.toLowerCase()}: ${r.failed[0]!.error}`;
  return `${verb} ${r.done.length} of ${noun(total)}; ${r.failed.length} failed: ${r.failed[0]!.error}`;
}

/** Run `fn` over `items`, at most `limit` at a time, collecting what went through and what failed (never throws). */
export async function eachLimited<T extends string>(items: readonly T[], limit: number, fn: (item: T) => Promise<unknown>): Promise<BulkResult> {
  const done: string[] = [];
  const failed: { id: string; error: string }[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
        done.push(item);
      } catch (e) {
        failed.push({ id: item, error: e instanceof Error ? e.message : String(e) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  const order = new Map(items.map((id, i) => [id as string, i]));
  done.sort((a, b) => order.get(a)! - order.get(b)!);
  failed.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return { done, failed };
}

/** Details of a job as label/value rows (the Details dialog), skipping empty values and long blobs. */
export function detailRows(job: Pick<JobView, 'id' | 'kind' | 'model' | 'state' | 'created_at' | 'started_at' | 'finished_at' | 'params' | 'metadata' | 'parent_id' | 'files'>): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const add = (label: string, v: unknown): void => {
    if (v === null || v === undefined || v === '') return;
    const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
    if (!s || s.length > 400 || s.startsWith('data:')) return;
    rows.push({ label, value: s });
  };
  add('Model', job.model);
  add('State', job.state);
  if (job.started_at && job.finished_at && job.finished_at >= job.started_at) add('Took', `${Math.max(0.1, Math.round((job.finished_at - job.started_at) * 10) / 10)} s`);
  const meta = job.metadata ?? {};
  add('Seed', job.params?.seed ?? meta.seed);
  if (num(meta.width) && num(meta.height)) add('Size', `${String(meta.width)} × ${String(meta.height)}`);
  add('Length', num(meta.duration) !== null ? `${Math.round((meta.duration as number) * 10) / 10} s` : null);
  add('Made from', job.parent_id);
  if (job.files?.length) add('Files', job.files.map((f) => f.name).join(', '));
  const skip = new Set(['prompt', 'input', 'lyrics', 'seed', 'meta', 'name']);
  for (const [k, v] of Object.entries(job.params ?? {})) if (!skip.has(k)) add(k.replace(/_/g, ' '), v);
  return rows;
}
