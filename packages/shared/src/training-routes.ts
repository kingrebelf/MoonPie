/**
 * Route tables of the Training studio and its Dataset Library, kept apart from `training.ts` and
 * `dataset-library.ts` so the web app's API client (loaded on every page) does not pull the method catalogues,
 * base-model list and schemas of those files into its first-load chunk. Both files re-export them.
 */

export const TRAINING_ROUTES = {
  /** GET: what can be trained here: GPUs, base model catalogue, methods, defaults, limits. */
  info: '/v1/training/info',
  datasets: '/v1/training/datasets',
  dataset: '/v1/training/datasets/:id',
  /** GET ?offset&limit: rows as the trainer will see them (after the column mapping). */
  datasetRows: '/v1/training/datasets/:id/rows',
  /** POST multipart or JSON {filename, data(base64)}: jsonl, json, csv, parquet, txt, md or a zip of txt/md. */
  datasetUpload: '/v1/training/datasets/upload',
  /** POST: import from the Hugging Face Hub (runs on the train worker). */
  datasetImport: '/v1/training/datasets/import',
  /** POST: a teacher model from the LLM library writes the dataset (distillation by data). */
  datasetSynthesize: '/v1/training/datasets/synthesize',
  /** POST {sources: ds ids, name}: concatenate and shuffle datasets of the same format. */
  datasetMix: '/v1/training/datasets/mix',
  runs: '/v1/training/runs',
  run: '/v1/training/runs/:id',
  /** GET ?after=step: metric points (from the run's metrics.jsonl; survives restarts). SSE with Accept: text/event-stream. */
  runMetrics: '/v1/training/runs/:id/metrics',
  /** GET: the worker's log lines (tail). */
  runLogs: '/v1/training/runs/:id/logs',
  runCancel: '/v1/training/runs/:id/cancel',
  /** POST: start a new run that continues from this run's last checkpoint with the same settings (or patched ones). */
  runResume: '/v1/training/runs/:id/resume',
  /** POST {prompts[], checkpoint?, compare_base?}: generate with the trained model (and the base) side by side. */
  runSample: '/v1/training/runs/:id/sample',
  /** POST TrainingExportRequest: merge, convert to GGUF, quantize, optionally add to the LLM library. */
  runExport: '/v1/training/runs/:id/export',
  /** GET: teaching courses; POST TeachingCourseRequest: a teacher teaches a student chosen skills, round by round (201). */
  courses: '/v1/training/courses',
  course: '/v1/training/courses/:id',
  courseCancel: '/v1/training/courses/:id/cancel',
  /** POST: continue an interrupted, failed or cancelled course from where it stopped. */
  courseResume: '/v1/training/courses/:id/resume',
  /** POST {prompt?}: quick VRAM/time estimate for a draft without starting it. */
  estimate: '/v1/training/estimate',
  /** POST AdapterImport: a PEFT LoRA adapter from the Hugging Face Hub (checked on the train worker); 202, a run-like record. */
  adapterImport: '/v1/training/adapters/import',
  /** POST AdapterUpload: a zip, or adapter_config.json + adapter_model.safetensors (base64); 202, a run-like record. */
  adapterUpload: '/v1/training/adapters/upload',
  /** POST AdapterMixRequest: combine adapters of one base with weights (PEFT add_weighted_adapter); 202, a run-like record. */
  adapterMix: '/v1/training/adapters/mix',
} as const;

export const DATASET_LIBRARY_ROUTES = {
  /** GET: curated collections (Unsloth's recommended sets, vision, image generation), with live Hub numbers when known. */
  hubCurated: '/v1/training/hub/curated',
  /** GET ?q&sort&task&limit: search Hugging Face datasets. */
  hubSearch: '/v1/training/hub/datasets',
  /** GET: one Hub dataset: card, licence, gated, configs and splits with rows and sizes, guessed format, methods. */
  hubDataset: '/v1/training/hub/datasets/:owner/:name',
  /** GET ?config&split: the first rows (images as proxied URLs). */
  hubPreview: '/v1/training/hub/datasets/:owner/:name/preview',
  /** GET ?u=<datasets-server asset URL>: a preview image, fetched through the server from the preview host only. */
  hubAsset: '/v1/training/hub/asset',
  /** GET: the logo of a Hub user or organisation (shared cache with the model library). */
  hubAvatar: '/v1/training/hub/avatar/:name',
  /** POST DatasetDownloadRequest: download a Hub dataset into the library (202; throttled, resumable). */
  download: '/v1/training/datasets/download',
  /** GET: downloads in progress and recent ones, plus the throttle in force. */
  downloads: '/v1/training/downloads',
  /** POST: continue a paused, failed or interrupted download (its partial files are kept). */
  datasetResume: '/v1/training/datasets/:id/resume',
  /** POST DatasetCreateRequest: an empty (or pre-filled) dataset made by hand. */
  datasetCreate: '/v1/training/datasets/new',
  /** GET: every tag in use, with counts. */
  datasetTags: '/v1/training/datasets/tags',
  /** GET: templates per format for the builder. */
  datasetTemplates: '/v1/training/datasets/templates',
  /** POST DatasetParseRequest: turn pasted text, CSV or JSON into rows of a format (nothing is stored). */
  datasetParse: '/v1/training/datasets/parse',
  /** PATCH DatasetRowsEdit: set, delete, insert and append rows (a snapshot is taken first when asked). */
  datasetRowsEdit: '/v1/training/datasets/:id/rows',
  /** POST {conversations: ids, ...}: add Moon-Pie chats as chat rows. */
  datasetFromChats: '/v1/training/datasets/:id/from-chats',
  /** GET: versions (snapshots); POST {note?}: take one. */
  datasetVersions: '/v1/training/datasets/:id/versions',
  /** POST: restore a version (the current state is snapshotted first). DELETE: drop it. */
  datasetVersion: '/v1/training/datasets/:id/versions/:version',
  datasetVersionRestore: '/v1/training/datasets/:id/versions/:version/restore',
  /** POST DatasetSplitRequest: new train / val / test datasets made from this one. */
  datasetSplit: '/v1/training/datasets/:id/split',
  /** POST DatasetDedupeRequest: drop duplicates (text: same row; images: same picture by perceptual hash). */
  datasetDedupe: '/v1/training/datasets/:id/dedupe',
  /** POST DatasetFilterRequest: keep rows that pass (dry_run counts only). */
  datasetFilter: '/v1/training/datasets/:id/filter',
  /** POST DatasetExportRequest: write an export file (202 while an image export renders); GET lists exports. */
  datasetExports: '/v1/training/datasets/:id/exports',
  /** GET: download an export; DELETE: remove it. */
  datasetExport: '/v1/training/datasets/:id/exports/:file',
  /** GET ?offset&limit&q&flag&split: image items; POST multipart (files, zips, captions .txt beside them): add images. */
  datasetImages: '/v1/training/datasets/:id/images',
  /** PATCH DatasetImagesBulk: bulk caption / tag edits, trigger word, find-replace, delete, split. */
  datasetImagesBulk: '/v1/training/datasets/:id/images/bulk',
  /** PATCH DatasetImagePatch, DELETE. */
  datasetImage: '/v1/training/datasets/:id/images/:image',
  /** GET: the picture (`file`), its thumbnail (`thumb`), mask (`mask`) or control image (`control`); PUT mask / control. */
  datasetImageFile: '/v1/training/datasets/:id/images/:image/:file',
  /** POST DatasetCaptionRequest: caption (and tag, judge, find the face of) images with a vision model (202). */
  datasetCaption: '/v1/training/datasets/:id/caption',
  /** POST DatasetCheckRequest: run the checks again (resolution, blur, corrupt, aspect, duplicates). */
  datasetCheck: '/v1/training/datasets/:id/check',
  /** POST DatasetBucketRequest: choose an aspect-ratio bucket and a crop for every image (face-aware when known). */
  datasetBuckets: '/v1/training/datasets/:id/buckets',
  /** GET: the vision models captioning may use. */
  captionModels: '/v1/training/caption-models',
} as const;
