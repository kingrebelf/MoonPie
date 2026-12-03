/**
 * The Dataset Library of the Training studio (`/v1/training/*`, scope `training`; docs/TRAINING.md#dataset-library):
 * the Hugging Face browser, throttled downloads, the hand builder, versions, tools, exports and image datasets. Paths
 * come from `DATASET_LIBRARY_ROUTES` of `@moonpie/shared`; answers are its shapes. Lists are read wrapped or bare.
 */
import { DATASET_LIBRARY_ROUTES } from '@moonpie/shared';
import type {
  CaptionModel, Dataset, DatasetBucketRequest, DatasetCaptionRequest, DatasetCheckRequest, DatasetCreateRequest, DatasetDedupeRequest, DatasetDownloadRequest,
  DatasetDownloadsView, DatasetExportFile, DatasetExportRequest, DatasetFilterRequest, DatasetImage, DatasetImagePatch, DatasetImagesBulk, DatasetImagesPage,
  DatasetParseRequest, DatasetParseResult, DatasetRowsEdit, DatasetSplitRequest, DatasetTemplate, DatasetVersion, HubCurated, HubDatasetDetail, HubPreview, HubSearchResult,
} from '@moonpie/shared';
import { del, get, patch, path, post, put } from './core';
import type { CallOptions } from './core';

const L = DATASET_LIBRARY_ROUTES;

function listOf<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[];
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(inner) ? (inner as T[]) : [];
}
function one<T>(v: unknown, key: string): T {
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return (inner && typeof inner === 'object' ? inner : v) as T;
}
/** `owner/name` as two path segments, each encoded. */
const repoPath = (route: string, repo: string): string => {
  const [owner = '', name = ''] = repo.split('/');
  return route.replace(':owner', encodeURIComponent(owner)).replace(':name', encodeURIComponent(name));
};
const imagePath = (id: string, image: string, file?: string): string =>
  file ? path(L.datasetImageFile, { id, image, file }) : path(L.datasetImage, { id, image });

export type ImageFileKind = 'file' | 'thumb' | 'mask' | 'control';

/** The multipart body of an image upload: one part `file` per file, its filename the folder-relative path. */
export function imagesForm(files: readonly { file: Blob & { name?: string }; path?: string }[]): FormData {
  const form = new FormData();
  for (const f of files) form.append('file', f.file, f.path ?? f.file.name ?? 'image');
  return form;
}

/** One row of `GET .../rows?raw=1`: the stored row (`_raw`), with the server's `_usable` kept beside it. */
export function rawRowOf(r: Record<string, unknown>): Record<string, unknown> {
  const raw = r['_raw'];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return r['_usable'] === undefined ? { ...(raw as Record<string, unknown>) } : { ...(raw as Record<string, unknown>), _usable: r['_usable'] };
  return r;
}

export const datasetLibrary = {
  hub: {
    curated: (o?: CallOptions) => get<HubCurated>(L.hubCurated, o),
    search: (q: { q: string; sort: string; task?: string; limit?: number }, o?: CallOptions) =>
      get<HubSearchResult>(L.hubSearch, o, { q: q.q, sort: q.sort, ...(q.task ? { task: q.task } : {}), ...(q.limit ? { limit: q.limit } : {}) }),
    dataset: (repo: string, o?: CallOptions) => get<HubDatasetDetail>(repoPath(L.hubDataset, repo), o),
    preview: (repo: string, config: string, split: string, o?: CallOptions) => get<HubPreview>(repoPath(L.hubPreview, repo), o, { ...(config ? { config } : {}), split }),
    avatarUrl: (name: string): string => path(L.hubAvatar, { name }),
  },
  download: async (body: Partial<DatasetDownloadRequest> & { repo: string }, o?: CallOptions) => one<Dataset>(await post<unknown>(L.download, body, o), 'dataset'),
  downloads: (o?: CallOptions) => get<DatasetDownloadsView>(L.downloads, o),
  resume: async (id: string, o?: CallOptions) => one<Dataset>(await post<unknown>(path(L.datasetResume, { id }), {}, o), 'dataset'),
  cancel: async (id: string, o?: CallOptions) => one<Dataset>(await post<unknown>(path('/v1/training/datasets/:id/cancel', { id }), {}, o), 'dataset'),
  create: async (body: Partial<DatasetCreateRequest> & { name: string }, o?: CallOptions) => one<Dataset>(await post<unknown>(L.datasetCreate, body, o), 'dataset'),
  patch: async (id: string, body: Record<string, unknown>, o?: CallOptions) => one<Dataset>(await patch<unknown>(path('/v1/training/datasets/:id', { id }), body, o), 'dataset'),
  tags: async (o?: CallOptions) => listOf<{ tag: string; count: number }>(await get<unknown>(L.datasetTags, o), 'tags'),
  templates: async (o?: CallOptions) => listOf<DatasetTemplate>(await get<unknown>(L.datasetTemplates, o), 'templates'),
  parse: (body: Partial<DatasetParseRequest> & { text: string }, o?: CallOptions) => post<DatasetParseResult>(L.datasetParse, body, o),
  rawRows: async (id: string, offset: number, limit: number, o?: CallOptions) => {
    const r = await get<unknown>(path(L.datasetRowsEdit, { id }), o, { offset, limit, raw: 1 });
    const rows = listOf<Record<string, unknown>>(r, 'rows').map(rawRowOf);
    const total = r && typeof r === 'object' && !Array.isArray(r) && typeof (r as { total?: unknown }).total === 'number' ? (r as { total: number }).total : offset + rows.length;
    return { rows, total, offset };
  },
  editRows: async (id: string, body: Partial<DatasetRowsEdit>, o?: CallOptions) => one<Dataset>(await patch<unknown>(path(L.datasetRowsEdit, { id }), body, o), 'dataset'),
  fromChats: async (id: string, body: { conversations: string[]; include_system?: boolean; last_turns?: number }, o?: CallOptions) =>
    one<Dataset>(await post<unknown>(path(L.datasetFromChats, { id }), body, o), 'dataset'),
  versions: async (id: string, o?: CallOptions) => listOf<DatasetVersion>(await get<unknown>(path(L.datasetVersions, { id }), o), 'versions'),
  snapshot: async (id: string, note?: string, o?: CallOptions) => one<DatasetVersion>(await post<unknown>(path(L.datasetVersions, { id }), note ? { note } : {}, o), 'version'),
  restore: async (id: string, version: number, o?: CallOptions) => one<Dataset>(await post<unknown>(path(L.datasetVersionRestore, { id, version: String(version) }), {}, o), 'dataset'),
  dropVersion: async (id: string, version: number, o?: CallOptions): Promise<void> => {
    await del<unknown>(path(L.datasetVersion, { id, version: String(version) }), o);
  },
  split: async (id: string, body: Partial<DatasetSplitRequest>, o?: CallOptions) => ({ datasets: listOf<Dataset>(await post<unknown>(path(L.datasetSplit, { id }), body, o), 'datasets') }),
  dedupe: (id: string, body: Partial<DatasetDedupeRequest>, o?: CallOptions) => post<{ removed: number; kept: number; dataset: Dataset }>(path(L.datasetDedupe, { id }), body, o),
  filter: (id: string, body: Partial<DatasetFilterRequest>, o?: CallOptions) => post<{ removed: number; kept: number; dataset: Dataset }>(path(L.datasetFilter, { id }), body, o),
  exports: async (id: string, o?: CallOptions) => listOf<DatasetExportFile>(await get<unknown>(path(L.datasetExports, { id }), o), 'exports'),
  exportStart: async (id: string, body: Partial<DatasetExportRequest> & { format: DatasetExportRequest['format'] }, o?: CallOptions) =>
    one<DatasetExportFile>(await post<unknown>(path(L.datasetExports, { id }), body, o), 'export'),
  exportUrl: (id: string, file: string): string => path(L.datasetExport, { id, file }),
  exportRemove: async (id: string, file: string, o?: CallOptions): Promise<void> => {
    await del<unknown>(path(L.datasetExport, { id, file }), o);
  },
  images: (id: string, q: { offset: number; limit: number; q?: string; flag?: string; split?: string }, o?: CallOptions) =>
    get<DatasetImagesPage>(path(L.datasetImages, { id }), o, { offset: q.offset, limit: q.limit, ...(q.q ? { q: q.q } : {}), ...(q.flag ? { flag: q.flag } : {}), ...(q.split ? { split: q.split } : {}) }),
  addImages: (id: string, files: readonly { file: File; path?: string }[], o?: CallOptions) =>
    post<{ added: number; corrupt: number; captions: number; skipped: { name: string; error: string }[]; dataset: Dataset }>(path(L.datasetImages, { id }), imagesForm(files), o),
  bulkImages: (id: string, body: Partial<DatasetImagesBulk>, o?: CallOptions) => patch<{ changed: number; dataset: Dataset }>(path(L.datasetImagesBulk, { id }), body, o),
  patchImage: async (id: string, image: string, body: DatasetImagePatch, o?: CallOptions) => one<DatasetImage>(await patch<unknown>(imagePath(id, image), body, o), 'image'),
  removeImage: async (id: string, image: string, o?: CallOptions): Promise<void> => {
    await del<unknown>(imagePath(id, image), o);
  },
  imageUrl: (id: string, image: string, kind: ImageFileKind, v?: number): string => `${imagePath(id, image, kind)}${v != null ? `?v=${encodeURIComponent(String(v))}` : ''}`,
  putImageFile: async (id: string, image: string, kind: 'mask' | 'control', file: Blob, o?: CallOptions) => {
    const form = new FormData();
    form.append('file', file, (file as File).name || `${kind}.png`);
    return one<DatasetImage>(await put<unknown>(imagePath(id, image, kind), form, o), 'image');
  },
  removeImageFile: async (id: string, image: string, kind: 'mask' | 'control', o?: CallOptions) => one<DatasetImage>(await del<unknown>(imagePath(id, image, kind), o), 'image'),
  caption: async (id: string, body: Partial<DatasetCaptionRequest>, o?: CallOptions) => one<Dataset>(await post<unknown>(path(L.datasetCaption, { id }), body, o), 'dataset'),
  check: async (id: string, body: Partial<DatasetCheckRequest>, o?: CallOptions) => one<Dataset>(await post<unknown>(path(L.datasetCheck, { id }), body, o), 'dataset'),
  buckets: (id: string, body: Partial<DatasetBucketRequest>, o?: CallOptions) => post<{ changed: number; dataset: Dataset }>(path(L.datasetBuckets, { id }), body, o),
  captionModels: async (o?: CallOptions) => listOf<CaptionModel>(await get<unknown>(L.captionModels, o), 'models'),
};
