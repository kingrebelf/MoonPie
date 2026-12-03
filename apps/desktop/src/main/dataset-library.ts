/**
 * The Dataset Library of the Train tab in main (shared/training-api.ts `libraryChannels`): every
 * `/v1/training/hub/*` and library route of the active server with the key. URLs are built here from validated
 * parts only; the one URL the renderer hands over (a preview asset) is checked against the server's asset proxy
 * path and rebuilt. Image bytes come back as {type, data} for the renderer to turn into blob: URLs; exports stream
 * from the server straight to the file the user picks.
 */
import { createWriteStream, promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import {
  DATASET_LIBRARY_ROUTES, TRAINING_ROUTES, path,
  type CaptionModel, type Dataset, type DatasetDownloadsView, type DatasetExportFile, type DatasetImage, type DatasetImagesPage, type DatasetParseResult,
  type DatasetTemplate, type DatasetVersion, type HubCurated, type HubDatasetDetail, type HubPreview, type HubSearchResult,
} from '@moonpie/shared';
import { hubAssetRoute, LIBRARY_BYTES_MAX, libraryChannels, type DatasetImagesAdded, type DatasetRowsPage, type LibraryBytes } from '../shared/training-api.js';
import type { Handlers } from './ipc.js';
import { GenHttpError, genFetch } from './media.js';
import type { ServerAuth } from './server-api.js';

const L = DATASET_LIBRARY_ROUTES;
type LibraryChannel = keyof typeof libraryChannels;

export interface RawInit {
  method?: string;
  json?: unknown;
  body?: FormData;
  timeoutMs?: number;
}

export interface LibraryDeps {
  auth: () => ServerAuth;
  /** JSON calls (tests replace the HTTP call). Undefined for DELETE. */
  request: <T>(route: string, init?: { method?: string; json?: unknown; timeoutMs?: number }) => Promise<T>;
  /** Byte, multipart and streaming calls; tests replace it. */
  fetch?: (auth: ServerAuth, route: string, init: RawInit) => Promise<Response>;
  /** Where to save an export (a save dialog); null when cancelled. */
  saveTarget?: (name: string) => Promise<string | null>;
}

export function queryRoute(route: string, query: Record<string, string | number | boolean | undefined>): string {
  const s = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  return s ? `${route}?${s}` : route;
}

/** `owner/name` (already checked against HUB_REPO) into the route's two segments. */
export function hubRoute(template: string, repo: string): string {
  const [owner, name] = repo.split('/') as [string, string];
  return path(template, { owner, name });
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}
function list<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[];
  const inner = obj(v)[key];
  return Array.isArray(inner) ? (inner as T[]) : [];
}
function one<T>(v: unknown, key: string): T {
  const inner = obj(v)[key];
  return (inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : v) as T;
}

async function readBytes(res: Response): Promise<LibraryBytes> {
  const len = Number(res.headers.get('content-length'));
  if (Number.isFinite(len) && len > LIBRARY_BYTES_MAX) throw new GenHttpError(413, 'too_large', 'The image is too large to show.');
  const data = new Uint8Array(await res.arrayBuffer());
  if (data.byteLength > LIBRARY_BYTES_MAX) throw new GenHttpError(413, 'too_large', 'The image is too large to show.');
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  return { type: /^image\/[a-z0-9.+-]+$/.test(type) ? type : 'application/octet-stream', data };
}

export function libraryHandlers(deps: LibraryDeps): Pick<Handlers, LibraryChannel> {
  const call = deps.request;
  const raw = (route: string, init: RawInit = {}): Promise<Response> => {
    const auth = deps.auth();
    if (deps.fetch) return deps.fetch(auth, route, init);
    return genFetch(auth, route, { ...(init.method ? { method: init.method } : {}), ...(init.json !== undefined ? { json: init.json } : {}), ...(init.body ? { body: init.body } : {}), timeoutMs: init.timeoutMs ?? 60_000 });
  };
  const ds = (id: string) => path(TRAINING_ROUTES.dataset, { id });
  const datasetOf = async (route: string, init?: { method?: string; json?: unknown; timeoutMs?: number }) => one<Dataset>(await call<unknown>(route, init), 'dataset');
  const imageOf = async (route: string, init?: { method?: string; json?: unknown; timeoutMs?: number }) => one<DatasetImage>(await call<unknown>(route, init), 'image');

  return {
    'training.hubCurated': () => call<HubCurated>(L.hubCurated),
    'training.hubSearch': ({ q, sort, task, limit }) => call<HubSearchResult>(queryRoute(L.hubSearch, { q, sort, task, limit })),
    'training.hubDataset': ({ repo }) => call<HubDatasetDetail>(hubRoute(L.hubDataset, repo)),
    'training.hubPreview': ({ repo, config, split }) => call<HubPreview>(queryRoute(hubRoute(L.hubPreview, repo), { config, split }), { timeoutMs: 60_000 }),
    'training.hubAvatar': async ({ name }) => {
      try {
        return await readBytes(await raw(path(L.hubAvatar, { name }), { timeoutMs: 20_000 }));
      } catch (err) {
        if (err instanceof GenHttpError && err.status === 404) return null;
        throw err;
      }
    },
    'training.hubAsset': async ({ url }) => {
      const route = hubAssetRoute(url);
      if (!route) throw new GenHttpError(400, 'invalid_request', 'Not a preview image.');
      return readBytes(await raw(route, { timeoutMs: 60_000 }));
    },

    'training.libDownload': (req) => datasetOf(L.download, { method: 'POST', json: req }),
    'training.libDownloads': () => call<DatasetDownloadsView>(L.downloads),
    'training.libResume': ({ id }) => datasetOf(path(L.datasetResume, { id }), { method: 'POST', json: {} }),
    'training.libCancel': ({ id }) => datasetOf(`${ds(id)}/cancel`, { method: 'POST', json: {} }),
    'training.libCreate': (req) => datasetOf(L.datasetCreate, { method: 'POST', json: req }),
    'training.libPatch': ({ id, patch }) => datasetOf(ds(id), { method: 'PATCH', json: patch }),
    'training.libTags': async () => list<{ tag: string; count: number }>(await call<unknown>(L.datasetTags), 'tags'),
    'training.libTemplates': async () => list<DatasetTemplate>(await call<unknown>(L.datasetTemplates), 'templates'),
    'training.libParse': (req) => call<DatasetParseResult>(L.datasetParse, { method: 'POST', json: req, timeoutMs: 120_000 }),
    'training.libRowsEdit': ({ id, edit }) => datasetOf(path(L.datasetRowsEdit, { id }), { method: 'PATCH', json: edit, timeoutMs: 120_000 }),
    'training.libRawRows': async ({ id, offset, limit }): Promise<DatasetRowsPage> => {
      const r = await call<unknown>(queryRoute(path(L.datasetRowsEdit, { id }), { offset, limit, raw: 1 }));
      const rows = list<Record<string, unknown>>(r, 'rows').map((row) => {
        const inner = obj(row)._raw;
        return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>) : row;
      });
      const total = obj(r).total;
      return { rows, total: typeof total === 'number' ? total : offset + rows.length, offset };
    },
    'training.libFromChats': ({ id, req }) => datasetOf(path(L.datasetFromChats, { id }), { method: 'POST', json: req, timeoutMs: 120_000 }),
    'training.libVersions': async ({ id }) => list<DatasetVersion>(await call<unknown>(path(L.datasetVersions, { id })), 'versions'),
    'training.libSnapshot': ({ id, note }) => call<DatasetVersion>(path(L.datasetVersions, { id }), { method: 'POST', json: note ? { note } : {}, timeoutMs: 120_000 }),
    'training.libRestore': ({ id, version }) => datasetOf(path(L.datasetVersionRestore, { id, version }), { method: 'POST', json: {}, timeoutMs: 120_000 }),
    'training.libDropVersion': async ({ id, version }) => {
      await call<void>(path(L.datasetVersion, { id, version }), { method: 'DELETE' });
    },
    'training.libSplit': async ({ id, req }) => ({ datasets: list<Dataset>(await call<unknown>(path(L.datasetSplit, { id }), { method: 'POST', json: req, timeoutMs: 120_000 }), 'datasets') }),
    'training.libDedupe': ({ id, req }) => call(path(L.datasetDedupe, { id }), { method: 'POST', json: req, timeoutMs: 300_000 }),
    'training.libFilter': ({ id, req }) => call(path(L.datasetFilter, { id }), { method: 'POST', json: req, timeoutMs: 300_000 }),
    'training.libExports': async ({ id }) => list<DatasetExportFile>(await call<unknown>(path(L.datasetExports, { id })), 'exports'),
    'training.libExportStart': async ({ id, req }) => one<DatasetExportFile>(await call<unknown>(path(L.datasetExports, { id }), { method: 'POST', json: req, timeoutMs: 300_000 }), 'export'),
    'training.libExportSave': async ({ id, file }) => {
      if (!deps.saveTarget) throw new GenHttpError(0, 'unsupported', 'Saving is not available here.');
      const target = await deps.saveTarget(file);
      if (!target) return null;
      const res = await raw(path(L.datasetExport, { id, file }), { timeoutMs: 6 * 60 * 60_000 });
      if (!res.body) throw new GenHttpError(0, 'empty', 'The server sent no file.');
      await fs.mkdir(nodePath.dirname(target), { recursive: true });
      const partial = `${target}.part`;
      try {
        await pipeline(Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>), createWriteStream(partial, { mode: 0o644 }));
        await fs.rename(partial, target);
      } catch (err) {
        await fs.rm(partial, { force: true });
        throw err;
      }
      return { path: target };
    },
    'training.libExportRemove': async ({ id, file }) => {
      await call<void>(path(L.datasetExport, { id, file }), { method: 'DELETE' });
    },

    'training.libImages': ({ id, offset, limit, q, flag, split }) => call<DatasetImagesPage>(queryRoute(path(L.datasetImages, { id }), { offset, limit, q, flag, split })),
    'training.libImagesAdd': async ({ id, files }): Promise<DatasetImagesAdded> => {
      const form = new FormData();
      for (const f of files) form.append('file', new Blob([f.data as Uint8Array<ArrayBuffer>]), f.path);
      const res = await raw(path(L.datasetImages, { id }), { method: 'POST', body: form, timeoutMs: 30 * 60_000 });
      const r = obj(await res.json());
      const n = (k: string) => (typeof r[k] === 'number' ? (r[k] as number) : 0);
      return { added: n('added'), corrupt: n('corrupt'), captions: n('captions'), skipped: list<{ name: string; error: string }>(r.skipped, 'skipped'), dataset: one<Dataset>(r.dataset, 'dataset') };
    },
    'training.libImagePatch': ({ id, image, patch }) => imageOf(path(L.datasetImage, { id, image }), { method: 'PATCH', json: patch }),
    'training.libImagesBulk': ({ id, bulk }) => call(path(L.datasetImagesBulk, { id }), { method: 'PATCH', json: bulk, timeoutMs: 300_000 }),
    'training.libImageRemove': async ({ id, image }) => {
      await call<void>(path(L.datasetImage, { id, image }), { method: 'DELETE' });
    },
    'training.libImageBytes': async ({ id, image, kind, v }) => readBytes(await raw(queryRoute(path(L.datasetImageFile, { id, image, file: kind }), { v }), { timeoutMs: 120_000 })),
    'training.libImageFilePut': async ({ id, image, kind, data, type }) => {
      const form = new FormData();
      form.append('file', new Blob([data as Uint8Array<ArrayBuffer>], type ? { type } : {}), `${kind}.png`);
      const res = await raw(path(L.datasetImageFile, { id, image, file: kind }), { method: 'PUT', body: form, timeoutMs: 120_000 });
      return one<DatasetImage>(await res.json(), 'image');
    },
    'training.libImageFileRemove': async ({ id, image, kind }) => one<DatasetImage>(await (await raw(path(L.datasetImageFile, { id, image, file: kind }), { method: 'DELETE' })).json(), 'image'),
    'training.libCaption': ({ id, req }) => datasetOf(path(L.datasetCaption, { id }), { method: 'POST', json: req }),
    'training.libCheck': ({ id, req }) => datasetOf(path(L.datasetCheck, { id }), { method: 'POST', json: req }),
    'training.libBuckets': ({ id, req }) => call(path(L.datasetBuckets, { id }), { method: 'POST', json: req, timeoutMs: 300_000 }),
    'training.libCaptionModels': async () => list<CaptionModel>(await call<unknown>(L.captionModels), 'models'),
  };
}
