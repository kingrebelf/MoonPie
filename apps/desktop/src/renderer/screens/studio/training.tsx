/**
 * The Train tab: the shared Training studio (`@moonpie/ui/training`, the same as the web Studio's), with every call
 * through main (`training.*`, shared/training-api.ts) so the key stays there. Live metrics are polled (no stream over
 * IPC): the studio asks for the points after the last step every few seconds while a run is active.
 */
import { useMemo } from 'react';
import { TrainingStudio, type TrainingHost } from '@moonpie/ui/training';
import { call, errorMessage } from '../../lib/ipc';
import { BlobUrlCache, uploadBatches } from './library-cache';

const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
  try {
    return await fn(...a);
  } catch (e) {
    throw new Error(errorMessage(e));
  }
};

type LibraryHost = NonNullable<TrainingHost['library']>;
type ImageFileKind = Parameters<LibraryHost['imageSrc']>[2];

const imageCache = new BlobUrlCache();

/** The Dataset Library over IPC (`training.hub*` / `training.lib*`, main/dataset-library.ts). */
export function desktopLibraryHost(): LibraryHost {
  const imageBytes = (id: string, image: string, kind: ImageFileKind, v?: number) => call('training.libImageBytes', { id, image, kind, ...(v !== undefined ? { v } : {}) });
  return {
    hub: {
      curated: wrap(() => call('training.hubCurated')),
      search: wrap(({ q, sort, task, limit }) => call('training.hubSearch', { q, sort, ...(task ? { task } : {}), ...(limit !== undefined ? { limit } : {}) })),
      dataset: wrap((repo) => call('training.hubDataset', { repo })),
      preview: wrap((repo, config, split) => call('training.hubPreview', { repo, config, split })),
      avatarSrc: (name) => imageCache.get(`avatar:${name}`, () => call('training.hubAvatar', { name })).catch(() => null),
      assetSrc: wrap(async (url) => (await imageCache.get(`asset:${url}`, () => call('training.hubAsset', { url }))) ?? ''),
    },
    download: wrap((req) => call('training.libDownload', req as never)),
    downloads: wrap(() => call('training.libDownloads')),
    resume: wrap((id) => call('training.libResume', { id })),
    cancel: wrap((id) => call('training.libCancel', { id })),
    create: wrap((req) => call('training.libCreate', req as never)),
    patch: wrap((id, patch) => call('training.libPatch', { id, patch: patch as never })),
    tags: wrap(() => call('training.libTags')),
    templates: wrap(() => call('training.libTemplates')),
    parse: wrap((req) => call('training.libParse', req as never)),
    editRows: wrap((id, edit) => call('training.libRowsEdit', { id, edit: edit as never })),
    rawRows: wrap((id, offset, limit) => call('training.libRawRows', { id, offset, limit })),
    fromChats: wrap((id, req) => call('training.libFromChats', { id, req: req as never })),
    versions: wrap((id) => call('training.libVersions', { id })),
    snapshot: wrap((id, note) => call('training.libSnapshot', { id, ...(note ? { note } : {}) })),
    restore: wrap((id, version) => call('training.libRestore', { id, version })),
    dropVersion: wrap((id, version) => call('training.libDropVersion', { id, version })),
    split: wrap((id, req) => call('training.libSplit', { id, req: req as never })),
    dedupe: wrap((id, req) => call('training.libDedupe', { id, req: req as never })),
    filter: wrap((id, req) => call('training.libFilter', { id, req: req as never })),
    exports: wrap((id) => call('training.libExports', { id })),
    exportStart: wrap((id, req) => call('training.libExportStart', { id, req: req as never })),
    exportSave: wrap(async (id, file) => {
      await call('training.libExportSave', { id, file: file.file });
    }),
    exportRemove: wrap((id, file) => call('training.libExportRemove', { id, file })),
    images: wrap((id, q) => call('training.libImages', { id, offset: q.offset, limit: q.limit, ...(q.q ? { q: q.q } : {}), ...(q.flag ? { flag: q.flag } : {}), ...(q.split ? { split: q.split as 'train' | 'val' | 'test' } : {}) })),
    addImages: wrap(async (id, files, onProgress) => {
      const items = files.map((f) => ({ file: f.file, path: f.path || f.file.name, size: f.file.size }));
      const total = items.reduce((n, f) => n + f.size, 0);
      const sum = { added: 0, corrupt: 0, captions: 0, skipped: [] as { name: string; error: string }[] };
      let dataset: Awaited<ReturnType<LibraryHost['addImages']>>['dataset'] | null = null;
      let sent = 0;
      onProgress?.(0, total);
      for (const batch of uploadBatches(items)) {
        const r = await call('training.libImagesAdd', { id, files: await Promise.all(batch.map(async (f) => ({ path: f.path, data: new Uint8Array(await f.file.arrayBuffer()) }))) });
        sum.added += r.added;
        sum.corrupt += r.corrupt;
        sum.captions += r.captions;
        sum.skipped.push(...r.skipped);
        dataset = r.dataset;
        sent += batch.reduce((n, f) => n + f.size, 0);
        onProgress?.(sent, total);
      }
      if (!dataset) throw new Error('No files to add.');
      return { ...sum, dataset };
    }),
    patchImage: wrap((id, image, patch) => call('training.libImagePatch', { id, image, patch: patch as never })),
    bulkImages: wrap((id, bulk) => call('training.libImagesBulk', { id, bulk: bulk as never })),
    removeImage: wrap((id, image) => call('training.libImageRemove', { id, image })),
    imageSrc: wrap(async (id, image, kind, v) => (await imageCache.get(`img:${id}/${image}/${kind}@${v ?? 0}`, () => imageBytes(id, image, kind, v))) ?? ''),
    putImageFile: wrap(async (id, image, kind, file) =>
      call('training.libImageFilePut', { id, image, kind, data: new Uint8Array(await file.arrayBuffer()), ...(/^image\/[a-z0-9.+-]{1,40}$/.test(file.type) ? { type: file.type } : {}) }),
    ),
    removeImageFile: wrap((id, image, kind) => call('training.libImageFileRemove', { id, image, kind })),
    caption: wrap((id, req) => call('training.libCaption', { id, req: req as never })),
    check: wrap((id, req) => call('training.libCheck', { id, req: req as never })),
    buckets: wrap((id, req) => call('training.libBuckets', { id, req: req as never })),
    captionModels: wrap(() => call('training.libCaptionModels')),
  };
}

export function desktopTrainingHost(): TrainingHost {
  return {
    library: desktopLibraryHost(),
    info: wrap(() => call('training.info')),
    estimate: wrap((req) => call('training.estimate', req)),
    datasets: {
      list: wrap(() => call('training.datasets')),
      get: wrap((id) => call('training.dataset', { id })),
      rows: wrap((id, offset, limit) => call('training.datasetRows', { id, offset, limit })),
      upload: wrap(async (file, opts) => call('training.datasetUpload', { filename: file.name, data: new Uint8Array(await file.arrayBuffer()), ...(opts?.name ? { name: opts.name } : {}), ...(opts?.format ? { format: opts.format } : {}) })),
      importHub: wrap((req) => call('training.datasetImport', req)),
      synthesize: wrap((req) => call('training.datasetSynthesize', req)),
      mix: wrap((req) => call('training.datasetMix', req)),
      patch: wrap((id, patch) => call('training.datasetPatch', { id, patch })),
      remove: wrap((id) => call('training.datasetRemove', { id })),
    },
    runs: {
      list: wrap(() => call('training.runs')),
      get: wrap((id) => call('training.run', { id })),
      create: wrap((req) => call('training.runCreate', req)),
      cancel: wrap((id) => call('training.runCancel', { id })),
      resume: wrap((id, patch) => call('training.runResume', { id, ...(patch ? { patch } : {}) })),
      sample: wrap((id, req) => call('training.runSample', { id, ...req })),
      export: wrap((id, request) => call('training.runExport', { id, request })),
      metrics: wrap((id, after) => call('training.runMetrics', { id, ...(after !== undefined ? { after } : {}) })),
      logs: wrap((id) => call('training.runLogs', { id })),
    },
    courses: {
      list: wrap(() => call('training.courses')),
      get: wrap((id) => call('training.course', { id })),
      create: wrap((req) => call('training.courseCreate', req)),
      cancel: wrap((id) => call('training.courseCancel', { id })),
      resume: wrap((id) => call('training.courseResume', { id })),
      remove: wrap((id) => call('training.courseRemove', { id })),
    },
    adapters: {
      importHub: wrap((req) => call('training.adapterImport', req)),
      upload: wrap(async (files, opts) => call('training.adapterUpload', { files: await Promise.all(files.map(async (f) => ({ filename: f.name, data: new Uint8Array(await f.arrayBuffer()) }))), ...(opts?.name ? { name: opts.name } : {}), ...(opts?.base ? { base: opts.base } : {}) })),
      mix: wrap((req) => call('training.adapterMix', req)),
    },
  };
}

export function TrainingPanel() {
  const host = useMemo(() => desktopTrainingHost(), []);
  return (
    <div className="studio__training" data-testid="studio-training">
      <TrainingStudio host={host} storageKey="moonpie.desktop.training" />
    </div>
  );
}
