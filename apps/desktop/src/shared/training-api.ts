/**
 * IPC channels of the Studio's Train tab (spread into the contract in ./api.ts): `/v1/training/*` on the active
 * server, called from main with the key (main/training.ts). Narrow on purpose: one channel per route, ids checked
 * against the contract's patterns, request bodies validated with the contract's own schemas.
 */
import { z } from 'zod';
import {
  ADAPTER_UPLOAD_MAX_BYTES, AdapterImportSchema, AdapterMixSchema, HUB_REPO,
  DATASET_FORMATS, DATASET_ID, DatasetImportSchema, DatasetPatchSchema, DatasetSynthesizeSchema, HyperSchema, TEACH_COURSE_ID, TRAIN_RUN_ID, TeachingCourseRequestSchema, TrainingEstimateSchema, TrainingExportRequestSchema, TrainingRunRequestSchema,
  type Dataset, type TeachingCourse, type TrainingEstimate, type TrainingInfo, type TrainingMetricPoint, type TrainingRun,
  DatasetBucketRequestSchema, DatasetCaptionRequestSchema, DatasetCheckRequestSchema, DatasetCreateRequestSchema, DatasetDedupeRequestSchema,
  DatasetDownloadRequestSchema, DatasetExportRequestSchema, DatasetFilterRequestSchema, DatasetFromChatsSchema, DatasetImagePatchSchema,
  DatasetImagesBulkSchema, DatasetLibraryPatchSchema, DatasetParseRequestSchema, DatasetRowsEditSchema, DatasetSplitRequestSchema,
  type CaptionModel, type DatasetDownloadsView, type DatasetExportFile, type DatasetImage, type DatasetImagesPage, type DatasetParseResult,
  type DatasetTemplate, type DatasetVersion, type HubCurated, type HubDatasetDetail, type HubPreview, type HubSearchResult,
} from '@moonpie/shared';

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const none = z.undefined().or(z.null()).optional();
const datasetId = z.string().regex(DATASET_ID, 'not a dataset id');
const runId = z.string().regex(TRAIN_RUN_ID, 'not a run id');
const courseId = z.string().regex(TEACH_COURSE_ID, 'not a course id');
/** Uploads go through main as bytes; 1 GiB is far above any sensible training file sent this way. */
export const TRAINING_UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;

export interface DatasetRowsPage {
  rows: Record<string, unknown>[];
  total: number;
  offset: number;
}
export interface TrainingSampleResult {
  samples: { prompt: string; output: string; base?: string | null }[];
  checkpoint?: number | null;
}

export const TrainingUploadSchema = z.object({
  filename: z.string().min(1).max(200).regex(/^[^/\\\0]+$/, 'a file name, not a path'),
  data: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the file must be bytes').refine((d) => d.byteLength > 0, 'the file is empty').refine((d) => d.byteLength <= TRAINING_UPLOAD_MAX_BYTES, 'the file is larger than 1 GiB'),
  name: z.string().trim().min(1).max(120).optional(),
  format: z.enum(DATASET_FORMATS).optional(),
});

/** An adapter upload goes through main as bytes: a zip, or adapter_config.json + the safetensors. Pickles never leave. */
export const AdapterUploadIpcSchema = z.object({
  files: z
    .array(
      z.object({
        filename: z.string().min(1).max(200).regex(/^[^/\\\0]+$/, 'a file name, not a path').refine((n) => !/\.(bin|pt|pth|pkl|pickle|ckpt)$/i.test(n), 'pickled weights can run code when loaded: only .safetensors'),
        data: z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the file must be bytes'),
      }),
    )
    .min(1)
    .max(12)
    .refine((files) => files.reduce((n, f) => n + f.data.byteLength, 0) <= ADAPTER_UPLOAD_MAX_BYTES, 'the adapter is larger than the upload limit'),
  name: z.string().trim().min(1).max(120).optional(),
  base: z.string().regex(HUB_REPO).optional(),
});

/* ------------------------------------------------------------------ the Dataset Library */

/** An image of an image dataset (the server's ids). */
export const DATASET_IMAGE_ID = /^[a-z0-9_-]{1,40}$/;
/** An export file of a dataset: a plain file name, never `.` or `..`. */
export const DATASET_EXPORT_FILE = /^[A-Za-z0-9._-]{1,200}$/;
/** A Hugging Face user or organisation name (for its logo). */
export const HUB_OWNER = /^[A-Za-z0-9][\w.-]{0,95}$/;
/** The only server path a preview asset may point at (the server's proxy for the preview host). */
export const HUB_ASSET_PATH = '/v1/training/hub/asset';
/** Image uploads go to main in batches of at most this many bytes (one bigger file, a zip say, goes alone). */
export const DATASET_IMAGES_BATCH_MAX_BYTES = 64 * 1024 * 1024;
/** A mask or control image sent through main. */
export const DATASET_IMAGE_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** Bytes answered over IPC (images, logos, preview assets); bigger answers are refused. */
export const LIBRARY_BYTES_MAX = 256 * 1024 * 1024;

/**
 * A preview asset URL as the server handed it out (`/v1/training/hub/asset?u=...`), rebuilt from its parts so the
 * renderer cannot point main anywhere else. Null when it is not one.
 */
export function hubAssetRoute(url: string): string | null {
  if (typeof url !== 'string' || url.length > 4096 || !url.startsWith(`${HUB_ASSET_PATH}?`)) return null;
  let u: URL;
  try {
    u = new URL(url, 'http://server.invalid');
  } catch {
    return null;
  }
  if (u.origin !== 'http://server.invalid' || u.pathname !== HUB_ASSET_PATH || !u.search || u.hash) return null;
  return `${HUB_ASSET_PATH}${u.search}`;
}

const imageId = z.string().regex(DATASET_IMAGE_ID, 'not an image id');
const exportFile = z.string().regex(DATASET_EXPORT_FILE, 'not an export file name').refine((f) => !/^\.+$/.test(f), 'not an export file name');
const hubRepo = z.string().max(200).regex(HUB_REPO, 'use owner/name');
const version = z.number().int().min(1).max(10_000_000);
const bytes = (max: number, what: string) =>
  z.custom<Uint8Array>((v) => v instanceof Uint8Array, 'the file must be bytes').refine((d) => d.byteLength > 0, 'the file is empty').refine((d) => d.byteLength <= max, `${what} is too large`);
/** A folder-relative file name (`cats/01.png`): no absolute paths, no `..`, no back-slashes. */
const relPath = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[^\\\0]+$/, 'a file name')
  .refine((p) => !p.startsWith('/') && !p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..'), 'a relative file name');

export const DatasetImagesUploadIpcSchema = z.object({
  id: datasetId,
  files: z
    .array(z.object({ path: relPath, data: bytes(TRAINING_UPLOAD_MAX_BYTES, 'the file') }))
    .min(1)
    .max(2000)
    .refine((files) => files.length === 1 || files.reduce((n, f) => n + f.data.byteLength, 0) <= DATASET_IMAGES_BATCH_MAX_BYTES, 'the batch is larger than 64 MB'),
});

/** Bytes for an <img> (the renderer makes a blob: URL of them). */
export interface LibraryBytes {
  type: string;
  data: Uint8Array;
}
export interface DatasetImagesAdded {
  added: number;
  corrupt: number;
  captions: number;
  skipped: { name: string; error: string }[];
  dataset: Dataset;
}

export const libraryChannels = {
  'training.hubCurated': ch<HubCurated>()(none),
  'training.hubSearch': ch<HubSearchResult>()(
    z.object({ q: z.string().max(200), sort: z.string().regex(/^[a-z_-]{1,20}$/, 'not a sort'), task: z.string().regex(/^[a-z0-9_-]{0,40}$/, 'not a task').optional(), limit: z.number().int().min(1).max(200).optional() }),
  ),
  'training.hubDataset': ch<HubDatasetDetail>()(z.object({ repo: hubRepo })),
  'training.hubPreview': ch<HubPreview>()(z.object({ repo: hubRepo, config: z.string().max(200), split: z.string().max(100) })),
  /** A Hub owner's logo; null when there is none (404). */
  'training.hubAvatar': ch<LibraryBytes | null>()(z.object({ name: z.string().regex(HUB_OWNER, 'not a Hub name') })),
  /** A preview image: only `/v1/training/hub/asset?...` URLs. */
  'training.hubAsset': ch<LibraryBytes>()(z.object({ url: z.string().max(4096).refine((u) => hubAssetRoute(u) !== null, 'not a preview asset URL') })),
  'training.libDownload': ch<Dataset>()(DatasetDownloadRequestSchema),
  'training.libDownloads': ch<DatasetDownloadsView>()(none),
  'training.libResume': ch<Dataset>()(z.object({ id: datasetId })),
  'training.libCancel': ch<Dataset>()(z.object({ id: datasetId })),
  'training.libCreate': ch<Dataset>()(DatasetCreateRequestSchema),
  'training.libPatch': ch<Dataset>()(z.object({ id: datasetId, patch: DatasetPatchSchema.extend(DatasetLibraryPatchSchema.shape) })),
  'training.libTags': ch<{ tag: string; count: number }[]>()(none),
  'training.libTemplates': ch<DatasetTemplate[]>()(none),
  'training.libParse': ch<DatasetParseResult>()(DatasetParseRequestSchema),
  'training.libRowsEdit': ch<Dataset>()(z.object({ id: datasetId, edit: DatasetRowsEditSchema })),
  /** Rows as stored (the `_raw` of each), for the row editor. */
  'training.libRawRows': ch<DatasetRowsPage>()(z.object({ id: datasetId, offset: z.number().int().min(0).max(100_000_000), limit: z.number().int().min(1).max(500) })),
  'training.libFromChats': ch<Dataset>()(z.object({ id: datasetId, req: DatasetFromChatsSchema })),
  'training.libVersions': ch<DatasetVersion[]>()(z.object({ id: datasetId })),
  'training.libSnapshot': ch<DatasetVersion>()(z.object({ id: datasetId, note: z.string().max(500).optional() })),
  'training.libRestore': ch<Dataset>()(z.object({ id: datasetId, version })),
  'training.libDropVersion': ch<void>()(z.object({ id: datasetId, version })),
  'training.libSplit': ch<{ datasets: Dataset[] }>()(z.object({ id: datasetId, req: DatasetSplitRequestSchema })),
  'training.libDedupe': ch<{ removed: number; kept: number; dataset: Dataset }>()(z.object({ id: datasetId, req: DatasetDedupeRequestSchema })),
  'training.libFilter': ch<{ removed: number; kept: number; dataset: Dataset }>()(z.object({ id: datasetId, req: DatasetFilterRequestSchema })),
  'training.libExports': ch<DatasetExportFile[]>()(z.object({ id: datasetId })),
  'training.libExportStart': ch<DatasetExportFile>()(z.object({ id: datasetId, req: DatasetExportRequestSchema })),
  /** Save dialog in main, then the file streams from the server to disk. Null: cancelled. */
  'training.libExportSave': ch<{ path: string } | null>()(z.object({ id: datasetId, file: exportFile })),
  'training.libExportRemove': ch<void>()(z.object({ id: datasetId, file: exportFile })),
  'training.libImages': ch<DatasetImagesPage>()(
    z.object({
      id: datasetId,
      offset: z.number().int().min(0).max(100_000_000),
      limit: z.number().int().min(1).max(500),
      q: z.string().max(500).optional(),
      flag: z.string().regex(/^[a-z_]{1,40}$/, 'not a flag').optional(),
      split: z.enum(['train', 'val', 'test']).optional(),
    }),
  ),
  'training.libImagesAdd': ch<DatasetImagesAdded>()(DatasetImagesUploadIpcSchema),
  'training.libImagePatch': ch<DatasetImage>()(z.object({ id: datasetId, image: imageId, patch: DatasetImagePatchSchema })),
  'training.libImagesBulk': ch<{ changed: number; dataset: Dataset }>()(z.object({ id: datasetId, bulk: DatasetImagesBulkSchema })),
  'training.libImageRemove': ch<void>()(z.object({ id: datasetId, image: imageId })),
  'training.libImageBytes': ch<LibraryBytes>()(z.object({ id: datasetId, image: imageId, kind: z.enum(['file', 'thumb', 'mask', 'control']), v: z.number().int().min(0).optional() })),
  'training.libImageFilePut': ch<DatasetImage>()(
    z.object({ id: datasetId, image: imageId, kind: z.enum(['mask', 'control']), data: bytes(DATASET_IMAGE_FILE_MAX_BYTES, 'the image'), type: z.string().regex(/^image\/[a-z0-9.+-]{1,40}$/).optional() }),
  ),
  'training.libImageFileRemove': ch<DatasetImage>()(z.object({ id: datasetId, image: imageId, kind: z.enum(['mask', 'control']) })),
  'training.libCaption': ch<Dataset>()(z.object({ id: datasetId, req: DatasetCaptionRequestSchema })),
  'training.libCheck': ch<Dataset>()(z.object({ id: datasetId, req: DatasetCheckRequestSchema })),
  'training.libBuckets': ch<{ changed: number; dataset: Dataset }>()(z.object({ id: datasetId, req: DatasetBucketRequestSchema })),
  'training.libCaptionModels': ch<CaptionModel[]>()(none),
} as const;

export const trainingChannels = {
  'training.info': ch<TrainingInfo>()(none),
  'training.estimate': ch<TrainingEstimate>()(TrainingEstimateSchema),
  'training.datasets': ch<Dataset[]>()(none),
  'training.dataset': ch<Dataset>()(z.object({ id: datasetId })),
  'training.datasetRows': ch<DatasetRowsPage>()(z.object({ id: datasetId, offset: z.number().int().min(0).max(100_000_000), limit: z.number().int().min(1).max(200) })),
  'training.datasetUpload': ch<Dataset>()(TrainingUploadSchema),
  'training.datasetImport': ch<Dataset>()(DatasetImportSchema),
  'training.datasetSynthesize': ch<Dataset>()(DatasetSynthesizeSchema),
  'training.datasetMix': ch<Dataset>()(z.object({ sources: z.array(datasetId).min(2).max(16), name: z.string().trim().min(1).max(120) })),
  'training.datasetPatch': ch<Dataset>()(z.object({ id: datasetId, patch: DatasetPatchSchema })),
  'training.datasetRemove': ch<void>()(z.object({ id: datasetId })),
  'training.runs': ch<TrainingRun[]>()(none),
  'training.run': ch<TrainingRun>()(z.object({ id: runId })),
  'training.runCreate': ch<TrainingRun>()(TrainingRunRequestSchema),
  'training.runCancel': ch<TrainingRun>()(z.object({ id: runId })),
  'training.runResume': ch<TrainingRun>()(z.object({ id: runId, patch: z.object({ name: z.string().trim().min(1).max(120).optional(), hyper: HyperSchema.partial().optional() }).strict().optional() })),
  'training.runSample': ch<TrainingSampleResult>()(z.object({ id: runId, prompts: z.array(z.string().min(1).max(4000)).min(1).max(8), checkpoint: z.number().int().min(0).optional(), compare_base: z.boolean().optional() })),
  'training.runExport': ch<TrainingRun>()(z.object({ id: runId, request: TrainingExportRequestSchema })),
  /** Points after `after` (a step). The renderer polls this while a run is active. */
  'training.runMetrics': ch<TrainingMetricPoint[]>()(z.object({ id: runId, after: z.number().int().min(0).optional() })),
  'training.runLogs': ch<string[]>()(z.object({ id: runId })),
  /** Teaching courses: a teacher model teaches a student chosen skills, round by round. */
  'training.courses': ch<TeachingCourse[]>()(none),
  'training.course': ch<TeachingCourse>()(z.object({ id: courseId })),
  'training.courseCreate': ch<TeachingCourse>()(TeachingCourseRequestSchema),
  'training.courseCancel': ch<TeachingCourse>()(z.object({ id: courseId })),
  'training.courseResume': ch<TeachingCourse>()(z.object({ id: courseId })),
  'training.courseRemove': ch<void>()(z.object({ id: courseId })),
  /** Outside LoRA adapters and mixing: each answers a run-like record (`origin` import / mix). */
  'training.adapterImport': ch<TrainingRun>()(AdapterImportSchema),
  'training.adapterUpload': ch<TrainingRun>()(AdapterUploadIpcSchema),
  'training.adapterMix': ch<TrainingRun>()(AdapterMixSchema),
  /* the Dataset Library (main/dataset-library.ts) */
  ...libraryChannels,
} as const;

export type TrainingChannel = keyof typeof trainingChannels;
