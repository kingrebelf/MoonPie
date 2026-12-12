/**
 * The Studio's Train tab in main: every `/v1/training/*` call of the active server with the key (which never reaches
 * the renderer). Channels and their validation are in shared/training-api.ts; answers are the contract's shapes,
 * list answers read as `{<name>: [...]}` or a bare array.
 */
import { TRAINING_ROUTES, path, type Dataset, type TeachingCourse, type TrainingEstimate, type TrainingInfo, type TrainingMetricPoint, type TrainingRun } from '@moonpie/shared';
import type { DatasetRowsPage, TrainingChannel, TrainingSampleResult } from '../shared/training-api.js';
import { libraryHandlers, type LibraryDeps } from './dataset-library.js';
import type { Handlers } from './ipc.js';
import { genFetch, genJson } from './media.js';
import type { ServerAuth } from './server-api.js';

const R = TRAINING_ROUTES;

export function listOf<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[];
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(inner) ? (inner as T[]) : [];
}
function one<T>(v: unknown, key: string): T {
  const inner = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return (inner && typeof inner === 'object' ? inner : v) as T;
}

export interface TrainingDeps {
  /** The active server. */
  auth: () => ServerAuth;
  /** For tests: replaces the HTTP call. */
  request?: (auth: ServerAuth, route: string, init: { method?: string; json?: unknown; timeoutMs?: number }) => Promise<unknown>;
  /** For tests: replaces the byte, multipart and streaming calls of the Dataset Library. */
  fetch?: LibraryDeps['fetch'];
  /** The Dataset Library's export save dialog (main/index.ts); null when cancelled. */
  saveTarget?: LibraryDeps['saveTarget'];
}

export function trainingHandlers(deps: TrainingDeps): Pick<Handlers, TrainingChannel> {
  const call = async <T>(route: string, init: { method?: string; json?: unknown; timeoutMs?: number } = {}): Promise<T> => {
    const auth = deps.auth();
    if (deps.request) return (await deps.request(auth, route, init)) as T;
    if (init.method === 'DELETE') {
      await genFetch(auth, route, { method: 'DELETE', timeoutMs: init.timeoutMs ?? 30_000 });
      return undefined as T;
    }
    return genJson<T>(auth, route, { ...(init.method ? { method: init.method } : {}), ...(init.json !== undefined ? { json: init.json } : {}), timeoutMs: init.timeoutMs ?? 30_000 });
  };
  const q = (route: string, query: Record<string, string | number | undefined>): string => {
    const s = Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
    return s ? `${route}?${s}` : route;
  };
  return {
    ...libraryHandlers({ auth: deps.auth, request: call, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.saveTarget ? { saveTarget: deps.saveTarget } : {}) }),
    'training.info': () => call<TrainingInfo>(R.info),
    'training.estimate': (req) => call<TrainingEstimate>(R.estimate, { method: 'POST', json: req }),
    'training.datasets': async () => listOf<Dataset>(await call<unknown>(R.datasets), 'datasets'),
    'training.dataset': async ({ id }) => one<Dataset>(await call<unknown>(path(R.dataset, { id })), 'dataset'),
    'training.datasetRows': async ({ id, offset, limit }): Promise<DatasetRowsPage> => {
      const r = await call<unknown>(q(path(R.datasetRows, { id }), { offset, limit }));
      const rows = listOf<Record<string, unknown>>(r, 'rows');
      const total = r && typeof r === 'object' && typeof (r as { total?: unknown }).total === 'number' ? (r as { total: number }).total : offset + rows.length;
      return { rows, total, offset };
    },
    'training.datasetUpload': async ({ filename, data, name, format }) =>
      one<Dataset>(await call<unknown>(R.datasetUpload, { method: 'POST', json: { filename, data: Buffer.from(data).toString('base64'), ...(name ? { name } : {}), ...(format ? { format } : {}) }, timeoutMs: 10 * 60_000 }), 'dataset'),
    'training.datasetImport': async (req) => one<Dataset>(await call<unknown>(R.datasetImport, { method: 'POST', json: req }), 'dataset'),
    'training.datasetSynthesize': async (req) => one<Dataset>(await call<unknown>(R.datasetSynthesize, { method: 'POST', json: req }), 'dataset'),
    'training.datasetMix': async (req) => one<Dataset>(await call<unknown>(R.datasetMix, { method: 'POST', json: req }), 'dataset'),
    'training.datasetPatch': async ({ id, patch }) => one<Dataset>(await call<unknown>(path(R.dataset, { id }), { method: 'PATCH', json: patch }), 'dataset'),
    'training.datasetRemove': async ({ id }) => {
      await call<void>(path(R.dataset, { id }), { method: 'DELETE' });
    },
    'training.runs': async () => listOf<TrainingRun>(await call<unknown>(R.runs), 'runs'),
    'training.run': async ({ id }) => one<TrainingRun>(await call<unknown>(path(R.run, { id })), 'run'),
    'training.runCreate': async (req) => one<TrainingRun>(await call<unknown>(R.runs, { method: 'POST', json: req }), 'run'),
    'training.runCancel': async ({ id }) => one<TrainingRun>(await call<unknown>(path(R.runCancel, { id }), { method: 'POST', json: {} }), 'run'),
    'training.runResume': async ({ id, patch }) => one<TrainingRun>(await call<unknown>(path(R.runResume, { id }), { method: 'POST', json: patch ?? {} }), 'run'),
    'training.runSample': ({ id, ...body }) => call<TrainingSampleResult>(path(R.runSample, { id }), { method: 'POST', json: body, timeoutMs: 5 * 60_000 }),
    'training.runExport': async ({ id, request }) => one<TrainingRun>(await call<unknown>(path(R.runExport, { id }), { method: 'POST', json: request }), 'run'),
    'training.runMetrics': async ({ id, after }) => listOf<TrainingMetricPoint>(await call<unknown>(q(path(R.runMetrics, { id }), { after })), 'points'),
    'training.runLogs': async ({ id }) => listOf<string>(await call<unknown>(path(R.runLogs, { id })), 'lines'),
    'training.courses': async () => listOf<TeachingCourse>(await call<unknown>(R.courses), 'data'),
    'training.course': ({ id }) => call<TeachingCourse>(path(R.course, { id })),
    'training.courseCreate': (req) => call<TeachingCourse>(R.courses, { method: 'POST', json: req }),
    'training.courseCancel': ({ id }) => call<TeachingCourse>(path(R.courseCancel, { id }), { method: 'POST', json: {} }),
    'training.courseResume': ({ id }) => call<TeachingCourse>(path(R.courseResume, { id }), { method: 'POST', json: {} }),
    'training.courseRemove': async ({ id }) => {
      await call<void>(path(R.course, { id }), { method: 'DELETE' });
    },
    'training.adapterImport': async (req) => one<TrainingRun>(await call<unknown>(R.adapterImport, { method: 'POST', json: req }), 'run'),
    'training.adapterUpload': async ({ files, name, base }) =>
      one<TrainingRun>(await call<unknown>(R.adapterUpload, { method: 'POST', json: { files: files.map((f) => ({ filename: f.filename, data: Buffer.from(f.data).toString('base64') })), ...(name ? { name } : {}), ...(base ? { base } : {}) }, timeoutMs: 10 * 60_000 }), 'run'),
    'training.adapterMix': async (req) => one<TrainingRun>(await call<unknown>(R.adapterMix, { method: 'POST', json: req }), 'run'),
  };
}
