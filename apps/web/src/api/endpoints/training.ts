/**
 * The Training studio (`/v1/training/*`, scope `training`, docs/TRAINING.md): datasets, runs, live metrics, exports.
 * Paths come from `TRAINING_ROUTES` of `@moonpie/shared`; the answers are its `Dataset`, `TrainingRun`,
 * `TrainingMetricPoint`, `TrainingInfo` and `TrainingEstimate`. List answers are read as `{<name>: [...]}` (or a bare
 * array), so the client does not care which the server picks.
 */
import { MEDIA_TRAINING_ROUTES, TRAINING_ROUTES } from '@moonpie/shared';
import type {
  ImageLora, ImageLoraEstimate, ImageLoraRequest, UsableImageLora,
  AdapterImport, AdapterMixRequest, Dataset, DatasetFormat, DatasetImport, DatasetPatch, DatasetSynthesize, TeachingCourse, TeachingCourseRequest, TrainingEstimate, TrainingExportRequest, TrainingInfo, TrainingMetricPoint, TrainingRun, TrainingRunRequest,
} from '@moonpie/shared';
import { del, get, patch, path, post, sseStream } from './core';
import type { CallOptions } from './core';
import { datasetLibrary } from './training-library';

export type TrainingEstimateRequest = Omit<TrainingRunRequest, 'name' | 'datasets'> & Partial<Pick<TrainingRunRequest, 'name' | 'datasets'>>;
export interface DatasetRowsPage { rows: Record<string, unknown>[]; total: number; offset: number }
export interface TrainingSampleRequest { prompts: string[]; checkpoint?: number; compare_base?: boolean }
export interface TrainingSampleResult { samples: { prompt: string; output: string; base?: string | null }[]; checkpoint?: number | null }
export interface TrainingResumePatch { name?: string; hyper?: Partial<TrainingRunRequest['hyper']> }

const R = TRAINING_ROUTES;

/** `{key: [...]}` or a bare array. */
export function listOf<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[];
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(inner) ? (inner as T[]) : [];
}

/** A dataset (or run) answer that may be wrapped as `{dataset: ...}`. */
function one<T>(v: unknown, key: string): T {
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return (inner && typeof inner === 'object' ? inner : v) as T;
}

/** A file as base64 (chunked: `btoa` of a huge string overflows the stack). */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/** One metric message of the SSE stream: a point, or a batch `{points}`. */
export function pointsOfEvent(data: unknown): TrainingMetricPoint[] {
  if (Array.isArray(data)) return data as TrainingMetricPoint[];
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    if (Array.isArray(o['points'])) return o['points'] as TrainingMetricPoint[];
    if (typeof o['step'] === 'number' && typeof o['t'] === 'number') return [o as unknown as TrainingMetricPoint];
  }
  return [];
}

export const training = {
  info: (o?: CallOptions) => get<TrainingInfo>(R.info, o),
  estimate: (body: TrainingEstimateRequest, o?: CallOptions) => post<TrainingEstimate>(R.estimate, body, o),

  datasets: {
    list: async (o?: CallOptions) => listOf<Dataset>(await get<unknown>(R.datasets, o), 'datasets'),
    get: async (id: string, o?: CallOptions) => one<Dataset>(await get<unknown>(path(R.dataset, { id }), o), 'dataset'),
    rows: async (id: string, offset = 0, limit = 20, o?: CallOptions): Promise<DatasetRowsPage> => {
      const r = await get<unknown>(path(R.datasetRows, { id }), o, { offset, limit });
      const rows = listOf<Record<string, unknown>>(r, 'rows');
      const total = r && typeof r === 'object' && !Array.isArray(r) && typeof (r as { total?: unknown }).total === 'number' ? (r as { total: number }).total : offset + rows.length;
      return { rows, total, offset };
    },
    /** JSON with the file as base64 (the route also takes multipart). */
    upload: async (file: File, opts: { name?: string; format?: DatasetFormat } = {}, o?: CallOptions) =>
      one<Dataset>(await post<unknown>(R.datasetUpload, { filename: file.name, data: await fileToBase64(file), ...opts }, o), 'dataset'),
    importHub: async (body: DatasetImport, o?: CallOptions) => one<Dataset>(await post<unknown>(R.datasetImport, body, o), 'dataset'),
    synthesize: async (body: DatasetSynthesize, o?: CallOptions) => one<Dataset>(await post<unknown>(R.datasetSynthesize, body, o), 'dataset'),
    mix: async (body: { sources: string[]; name: string }, o?: CallOptions) => one<Dataset>(await post<unknown>(R.datasetMix, body, o), 'dataset'),
    patch: async (id: string, body: DatasetPatch, o?: CallOptions) => one<Dataset>(await patch<unknown>(path(R.dataset, { id }), body, o), 'dataset'),
    remove: async (id: string, o?: CallOptions): Promise<void> => {
      await del<unknown>(path(R.dataset, { id }), o);
    },
  },

  runs: {
    list: async (o?: CallOptions) => listOf<TrainingRun>(await get<unknown>(R.runs, o), 'runs'),
    get: async (id: string, o?: CallOptions) => one<TrainingRun>(await get<unknown>(path(R.run, { id }), o), 'run'),
    create: async (body: TrainingRunRequest, o?: CallOptions) => one<TrainingRun>(await post<unknown>(R.runs, body, o), 'run'),
    cancel: async (id: string, o?: CallOptions) => one<TrainingRun>(await post<unknown>(path(R.runCancel, { id }), {}, o), 'run'),
    resume: async (id: string, body: TrainingResumePatch = {}, o?: CallOptions) => one<TrainingRun>(await post<unknown>(path(R.runResume, { id }), body, o), 'run'),
    sample: (id: string, body: TrainingSampleRequest, o?: CallOptions) => post<TrainingSampleResult>(path(R.runSample, { id }), body, o),
    export: async (id: string, body: TrainingExportRequest, o?: CallOptions) => one<TrainingRun>(await post<unknown>(path(R.runExport, { id }), body, o), 'run'),
    /** Points after `after` (a step), oldest first. */
    metrics: async (id: string, after?: number, o?: CallOptions) => listOf<TrainingMetricPoint>(await get<unknown>(path(R.runMetrics, { id }), o, after !== undefined ? { after } : undefined), 'points'),
    /** SSE: the points as they are logged (the server sends the backlog after `after` first). */
    async *metricStream(id: string, after?: number, o?: CallOptions): AsyncGenerator<TrainingMetricPoint, void, void> {
      for await (const msg of sseStream<unknown>(path(R.runMetrics, { id }), o, after !== undefined ? { after } : undefined)) {
        for (const p of pointsOfEvent(msg.data)) yield p;
      }
    },
    logs: async (id: string, o?: CallOptions) => listOf<string>(await get<unknown>(path(R.runLogs, { id }), o), 'lines'),
  },

  /** Teaching courses: a teacher model teaches a student chosen skills, round by round. */
  courses: {
    list: async (o?: CallOptions) => listOf<TeachingCourse>(await get<unknown>(R.courses, o), 'data'),
    get: (id: string, o?: CallOptions) => get<TeachingCourse>(path(R.course, { id }), o),
    create: (body: TeachingCourseRequest, o?: CallOptions) => post<TeachingCourse>(R.courses, body, o),
    cancel: (id: string, o?: CallOptions) => post<TeachingCourse>(path(R.courseCancel, { id }), {}, o),
    resume: (id: string, o?: CallOptions) => post<TeachingCourse>(path(R.courseResume, { id }), {}, o),
    remove: async (id: string, o?: CallOptions): Promise<void> => {
      await del<unknown>(path(R.course, { id }), o);
    },
  },
  /** Outside LoRA adapters and mixing: each answers a run-like record (`origin` import / mix). */
  adapters: {
    importHub: async (body: AdapterImport, o?: CallOptions) => one<TrainingRun>(await post<unknown>(R.adapterImport, body, o), 'run'),
    /** The files as base64 (a zip, or adapter_config.json + the safetensors). */
    upload: async (files: File[], opts: { name?: string; base?: string } = {}, o?: CallOptions) =>
      one<TrainingRun>(await post<unknown>(R.adapterUpload, { files: await Promise.all(files.map(async (f) => ({ filename: f.name, data: await fileToBase64(f) }))), ...opts }, o), 'run'),
    mix: async (body: AdapterMixRequest, o?: CallOptions) => one<TrainingRun>(await post<unknown>(R.adapterMix, body, o), 'run'),
  },

  /** Image LoRAs (FLUX.2 Klein) from image datasets, and the finished ones image generation may use. */
  imageLoras: {
    list: async (o?: CallOptions) => listOf<ImageLora>(await get<unknown>(MEDIA_TRAINING_ROUTES.imageLoras, o), 'data'),
    get: (id: string, o?: CallOptions) => get<ImageLora>(path(MEDIA_TRAINING_ROUTES.imageLora, { id }), o),
    create: (body: ImageLoraRequest, o?: CallOptions) => post<ImageLora>(MEDIA_TRAINING_ROUTES.imageLoras, body, o),
    estimate: (body: { pictures: number; steps?: number | 'auto'; resolution?: 512 | 768 | 1024; checkpoints?: number; prompts?: number; flip?: boolean }, o?: CallOptions) => post<ImageLoraEstimate>(MEDIA_TRAINING_ROUTES.imageLoraEstimate, body, o),
    cancel: (id: string, o?: CallOptions) => post<ImageLora>(path(MEDIA_TRAINING_ROUTES.imageLoraCancel, { id }), {}, o),
    remove: (id: string, o?: CallOptions) => del<{ id: string; deleted: boolean }>(path(MEDIA_TRAINING_ROUTES.imageLora, { id }), o),
    usable: async (o?: CallOptions) => listOf<UsableImageLora>(await get<unknown>(MEDIA_TRAINING_ROUTES.imageLorasUsable, o), 'data'),
  },

  /** The Dataset Library: Hub browser, downloads, builder, versions, tools, exports, image datasets. */
  library: datasetLibrary,
};
