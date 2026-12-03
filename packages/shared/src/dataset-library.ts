import { z } from 'zod';
import { DATASET_FORMATS, DATASET_ID, ColumnMappingSchema, type DatasetFormat, type TrainingMethod } from './training.js';

/**
 * The Dataset Library of the Training studio (docs/TRAINING.md#dataset-library): a browser of Hugging Face datasets
 * (curated collections first), throttled downloads into the library, versions and snapshots, splits, dedupe,
 * filtering, exports, a hand builder for text rows and image datasets (captions, tags, crops, masks, control images,
 * checks, auto-captioning by a vision model of the LLM library).
 *
 * Routes are under `/v1/training/*`, scope `training`, like the rest of the studio.
 */

export { DATASET_LIBRARY_ROUTES } from './training-routes.js';

/* ------------------------------------------------------------------ kinds and states */

export const DATASET_MODALITIES = ['text', 'image'] as const;
export type DatasetModality = (typeof DATASET_MODALITIES)[number];

/** How an image dataset is meant: captions (diffusion LoRA), VQA / instructions (VLM), or pairs (before → after, control). */
export const IMAGE_DATASET_KINDS = ['caption', 'vqa', 'paired'] as const;
export type ImageDatasetKind = (typeof IMAGE_DATASET_KINDS)[number];

export const IMAGE_KIND_LABEL: Record<ImageDatasetKind, string> = {
  caption: 'Image + caption',
  vqa: 'Image question / answer (VQA)',
  paired: 'Paired images (before → after, control)',
};

/** The task labels of the browser (what a set is good for). */
export const HUB_TASKS = ['chat', 'instruction', 'preference', 'reasoning', 'text', 'vqa', 'caption', 'ocr', 'image-gen'] as const;
export type HubTask = (typeof HUB_TASKS)[number];
export const HUB_TASK_LABEL: Record<HubTask, string> = {
  chat: 'Chat',
  instruction: 'Instructions',
  preference: 'Preferences (DPO/ORPO)',
  reasoning: 'Reasoning / GRPO',
  text: 'Raw text',
  vqa: 'Vision Q&A',
  caption: 'Image captions',
  ocr: 'OCR',
  'image-gen': 'Image generation',
};

/** The format label the browser shows: a training format, or an image layout. */
export type HubFormat = DatasetFormat | 'image-caption' | 'vqa' | 'paired';
export const HUB_FORMAT_LABEL: Record<HubFormat, string> = {
  chat: 'Chat (ShareGPT / ChatML)',
  instruction: 'Alpaca',
  completion: 'Prompt / completion',
  text: 'Text',
  preference: 'Preference pairs',
  kto: 'Good / bad (KTO)',
  prompt_answer: 'Prompt + answer (GRPO)',
  'image-caption': 'Image + caption',
  vqa: 'VQA (image + chat)',
  paired: 'Paired images',
};

/** Which studio methods (and outside trainers) a set suits. */
export type SuitedFor = TrainingMethod | 'vlm' | 'flux-lora' | 'sdxl-lora';
export const SUITED_LABEL: Record<SuitedFor, string> = {
  sft: 'SFT', cpt: 'Continued pre-training', dpo: 'DPO', orpo: 'ORPO', simpo: 'SimPO', kto: 'KTO', grpo: 'GRPO', distill: 'Distil', pretrain: 'Pre-train',
  vlm: 'VLM fine-tune', 'flux-lora': 'FLUX LoRA', 'sdxl-lora': 'SDXL LoRA',
};

/* ------------------------------------------------------------------ the browser */

export interface HubDatasetCard {
  /** owner/name */
  id: string;
  author: string;
  title: string;
  blurb: string | null;
  task: HubTask | null;
  format: HubFormat | null;
  modality: DatasetModality;
  suited: SuitedFor[];
  /** Rows of the default split, when the Hub says. */
  rows: number | null;
  /** Download size in bytes (parquet), when known. */
  bytes: number | null;
  license: string | null;
  gated: boolean;
  downloads: number | null;
  likes: number | null;
  updated_at: string | null;
  tags: string[];
  /** Curated: why it is on the list (e.g. "Used in Unsloth's Llama 3.1 notebook"). */
  note?: string;
  /** Curated: a sensible default subset, split and mapping. */
  config?: string;
  split?: string;
  mapping?: Record<string, string>;
  /** Already in the library (ids of datasets downloaded from this repo that the caller can see). */
  in_library: string[];
}

export interface HubCollection {
  id: string;
  title: string;
  blurb: string;
  items: HubDatasetCard[];
}

export interface HubCurated {
  collections: HubCollection[];
  /** Live numbers could not be read for some (they show the built-in values). */
  errors: string[];
}

export const HUB_DATASET_SORTS = ['downloads', 'trending', 'recent', 'likes'] as const;

export interface HubSearchResult {
  results: HubDatasetCard[];
  cached_s: number;
}

export interface HubSplitInfo {
  config: string;
  split: string;
  rows: number | null;
  /** Bytes of its parquet files. */
  bytes: number | null;
}

export interface HubDatasetDetail extends HubDatasetCard {
  sha: string | null;
  /** README text (front matter removed), at most 64 KiB. */
  readme: string | null;
  splits: HubSplitInfo[];
  /** Column names and their Hub feature types (e.g. "Image", "string", "list<struct>"). */
  features: { name: string; type: string }[];
  /** Columns holding images. */
  image_columns: string[];
  /** A guessed library format and mapping for the default split. */
  guess: { modality: DatasetModality; format: DatasetFormat | null; image_kind: ImageDatasetKind | null; mapping: Record<string, string> };
  /** Whether the server has a Hugging Face token for gated sets. */
  token: boolean;
}

export interface HubPreview {
  config: string;
  split: string;
  columns: { name: string; type: string }[];
  /** Up to 20 rows; image cells are `{ "image": <proxied url> }`. */
  rows: Record<string, unknown>[];
  truncated: boolean;
}

/* ------------------------------------------------------------------ downloads */

export const DatasetDownloadRequestSchema = z.object({
  repo: z.string().regex(/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/, 'use owner/name'),
  config: z.string().max(200).optional(),
  split: z.string().max(100).default('train'),
  revision: z.string().max(100).optional(),
  /** Rows to keep (0: all). Downloads stop after the parquet shards that hold them. */
  max_rows: z.number().int().min(0).max(10_000_000).default(0),
  name: z.string().trim().min(1).max(120).optional(),
  /** Text sets: the training format; guessed when absent. */
  format: z.enum(DATASET_FORMATS).optional(),
  mapping: ColumnMappingSchema.optional(),
  /** Image sets: how to read them; guessed when absent. */
  image_kind: z.enum(IMAGE_DATASET_KINDS).optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
});
export type DatasetDownloadRequest = z.infer<typeof DatasetDownloadRequestSchema>;

export interface DatasetDownloadProgress {
  dataset_id: string;
  name: string;
  repo: string;
  state: 'queued' | 'downloading' | 'converting' | 'paused' | 'done' | 'failed' | 'cancelled';
  bytes: number;
  total: number | null;
  files_done: number;
  files_total: number;
  speed_bps: number;
  eta_s: number | null;
  error: string | null;
}

export interface DatasetDownloadsView {
  downloads: DatasetDownloadProgress[];
  /** The throttle in force (generators.training.download_connections / download_max_mb_s). */
  limits: { connections: number; max_bytes_per_s: number };
}

/* ------------------------------------------------------------------ library */

/** Extra fields the library adds to a dataset. */
export interface DatasetLibraryFields {
  modality: DatasetModality;
  image_kind: ImageDatasetKind | null;
  tags: string[];
  description: string;
  /** The current version number (1 for a new dataset; each snapshot adds one). */
  version: number;
  /** Bytes on disk of everything (rows, images, thumbnails, versions, exports). */
  disk_bytes: number;
  /** Image datasets: number of images. */
  images: number;
  /** Where it was split from, mixed from, etc. */
  parent_id: string | null;
  /** The Hub repo, subset, split and licence of a downloaded dataset. */
  hub: { repo: string; config: string | null; split: string; revision: string | null; license: string | null; gated: boolean } | null;
  /** A download in progress or paused. */
  download: DatasetDownloadProgress | null;
  /** A background task (captioning, checks, export render) in progress. */
  task: { kind: 'caption' | 'check' | 'export' | 'ingest'; done: number; total: number; detail: string | null } | null;
  /** The account the dataset belongs to (user id), when known. */
  account: string | null;
}

export const DatasetCreateRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  modality: z.enum(DATASET_MODALITIES).default('text'),
  format: z.enum(DATASET_FORMATS).default('chat'),
  image_kind: z.enum(IMAGE_DATASET_KINDS).default('caption'),
  description: z.string().max(4000).default(''),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  /** Start from a template's rows (DATASET_TEMPLATES id). */
  template: z.string().max(64).optional(),
  /** Rows to start with (text datasets). */
  rows: z.array(z.record(z.string(), z.unknown())).max(50_000).default([]),
});
export type DatasetCreateRequest = z.infer<typeof DatasetCreateRequestSchema>;

/** The library's PATCH adds tags and a description to the studio's. */
export const DatasetLibraryPatchSchema = z.object({
  tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  description: z.string().max(4000).optional(),
  image_kind: z.enum(IMAGE_DATASET_KINDS).optional(),
});

export const DatasetRowsEditSchema = z.object({
  /** Replace these rows (index in the current file). */
  set: z.array(z.object({ index: z.number().int().min(0), row: z.record(z.string(), z.unknown()) })).max(10_000).default([]),
  /** Remove these rows. */
  delete: z.array(z.number().int().min(0)).max(100_000).default([]),
  /** Add rows at the end. */
  append: z.array(z.record(z.string(), z.unknown())).max(50_000).default([]),
  /** Take a snapshot before the change. */
  snapshot: z.boolean().default(false),
  /** The version the editor read; a different current version answers 409 (someone else changed it). */
  base_version: z.number().int().min(1).optional(),
});
export type DatasetRowsEdit = z.infer<typeof DatasetRowsEditSchema>;

export const DATASET_PARSE_KINDS = ['auto', 'jsonl', 'json', 'csv', 'tsv', 'qa', 'text'] as const;
export const DatasetParseRequestSchema = z.object({
  text: z.string().max(20 * 1024 * 1024),
  kind: z.enum(DATASET_PARSE_KINDS).default('auto'),
  format: z.enum(DATASET_FORMATS).default('chat'),
  /** CSV / TSV: the first line names the columns. */
  header: z.boolean().default(true),
  /** Column mapping onto the format's fields (applied to the parsed rows). */
  mapping: ColumnMappingSchema.optional(),
});
export type DatasetParseRequest = z.infer<typeof DatasetParseRequestSchema>;
export interface DatasetParseResult {
  kind: string;
  columns: string[];
  rows: Record<string, unknown>[];
  /** Rows in the format (after mapping); unusable ones are counted, not dropped. */
  usable: number;
  warnings: string[];
}

export const DatasetFromChatsSchema = z.object({
  conversations: z.array(z.string().min(1).max(200)).min(1).max(500),
  /** Keep the system prompt as the first message. */
  include_system: z.boolean().default(true),
  /** Only the last N exchanges of each chat (0: all). */
  last_turns: z.number().int().min(0).max(200).default(0),
});

export interface DatasetVersion {
  version: number;
  note: string;
  rows: number;
  images: number;
  bytes: number;
  created_at: number;
  /** Made by the server before a change (dedupe, filter, bulk edit, restore). */
  auto: boolean;
}

export const DatasetSplitRequestSchema = z.object({
  train: z.number().min(0).max(1).default(0.9),
  val: z.number().min(0).max(1).default(0.1),
  test: z.number().min(0).max(1).default(0),
  seed: z.number().int().min(0).default(42),
  /** Image datasets: write the split onto the images instead of making new datasets. */
  in_place: z.boolean().default(false),
});
export type DatasetSplitRequest = z.infer<typeof DatasetSplitRequestSchema>;

export const DatasetDedupeRequestSchema = z.object({
  /** Text: exact rows, or rows equal after lower-casing and collapsing white space. */
  mode: z.enum(['exact', 'normalized', 'prompt']).default('normalized'),
  /** Images: largest Hamming distance (of 64 bits) between perceptual hashes counted as the same picture. */
  distance: z.number().int().min(0).max(20).default(4),
  dry_run: z.boolean().default(false),
});
export type DatasetDedupeRequest = z.infer<typeof DatasetDedupeRequestSchema>;

export const DatasetFilterRequestSchema = z.object({
  min_chars: z.number().int().min(0).optional(),
  max_chars: z.number().int().min(1).optional(),
  /** Keep only rows whose text contains this (case-insensitive). */
  contains: z.string().max(500).optional(),
  /** Drop rows whose text contains this. */
  excludes: z.string().max(500).optional(),
  /** A JavaScript regular expression the text must match. */
  regex: z.string().max(500).optional(),
  /** Drop rows the trainer could not use (a required field is missing). */
  drop_unusable: z.boolean().default(true),
  /** Images: drop flagged images (any of these flags). */
  drop_flags: z.array(z.enum(['low_res', 'blurry', 'corrupt', 'nsfw', 'aspect', 'duplicate', 'no_caption'])).default([]),
  dry_run: z.boolean().default(false),
});
export type DatasetFilterRequest = z.infer<typeof DatasetFilterRequestSchema>;

export const DATASET_EXPORT_FORMATS = ['jsonl', 'parquet', 'sharegpt', 'chatml', 'alpaca', 'hf', 'csv', 'images_zip', 'diffusion', 'vlm'] as const;
export type DatasetExportFormat = (typeof DATASET_EXPORT_FORMATS)[number];
export const DATASET_EXPORT_LABEL: Record<DatasetExportFormat, string> = {
  jsonl: 'JSON lines (as trained)',
  parquet: 'Parquet',
  sharegpt: 'ShareGPT (conversations / from / value)',
  chatml: 'ChatML (messages / role / content)',
  alpaca: 'Alpaca (instruction / input / output)',
  hf: 'Hugging Face folder (zip: parquet per split + card)',
  csv: 'CSV',
  images_zip: 'Zip of images + caption .txt files',
  diffusion: 'Diffusion LoRA kit (FLUX / SDXL: cropped images, captions, metadata.jsonl, masks, controls)',
  vlm: 'VLM fine-tune (Unsloth vision: images + messages JSONL)',
};
export const TEXT_EXPORTS: readonly DatasetExportFormat[] = ['jsonl', 'parquet', 'sharegpt', 'chatml', 'alpaca', 'hf', 'csv'];
export const IMAGE_EXPORTS: readonly DatasetExportFormat[] = ['diffusion', 'vlm', 'images_zip', 'hf', 'parquet', 'jsonl'];

export const DIFFUSION_TARGETS = ['flux', 'sdxl', 'sd15'] as const;
export type DiffusionTarget = (typeof DIFFUSION_TARGETS)[number];

export const DatasetExportRequestSchema = z.object({
  format: z.enum(DATASET_EXPORT_FORMATS),
  /** Image exports: which model the buckets suit and the base resolution. */
  target: z.enum(DIFFUSION_TARGETS).default('flux'),
  resolution: z.number().int().min(256).max(2048).default(1024),
  /** Prepend the dataset's trigger word to every caption. */
  trigger: z.boolean().default(true),
  /** Leave out flagged and excluded images. */
  skip_flagged: z.boolean().default(true),
  /** VLM export: the user turn for caption rows. */
  instruction: z.string().max(2000).default('Describe this image.'),
});
export type DatasetExportRequest = z.infer<typeof DatasetExportRequestSchema>;

export interface DatasetExportFile {
  file: string;
  format: DatasetExportFormat;
  bytes: number;
  created_at: number;
  url: string;
  state: 'ready' | 'rendering' | 'failed';
  error: string | null;
}

/* ------------------------------------------------------------------ images */

export const IMAGE_FLAGS = ['low_res', 'blurry', 'corrupt', 'nsfw', 'aspect', 'duplicate', 'no_caption'] as const;
export type ImageFlag = (typeof IMAGE_FLAGS)[number];
export const IMAGE_FLAG_LABEL: Record<ImageFlag, string> = {
  low_res: 'Low resolution',
  blurry: 'Blurry',
  corrupt: 'Corrupt',
  nsfw: 'NSFW',
  aspect: 'Unusual aspect',
  duplicate: 'Duplicate',
  no_caption: 'No caption',
};

/** A crop in source pixels. */
export const CropSchema = z.object({ x: z.number().int().min(0), y: z.number().int().min(0), w: z.number().int().min(1), h: z.number().int().min(1) });
export type Crop = z.infer<typeof CropSchema>;

export interface DatasetImage {
  id: string;
  /** The original file name. */
  name: string;
  width: number;
  height: number;
  bytes: number;
  sha256: string;
  /** 64-bit perceptual hash, hex. */
  phash: string | null;
  /** Variance of the Laplacian on a 512 px grey copy (low: blurry). */
  sharpness: number | null;
  caption: string;
  tags: string[];
  /** Extra columns of a downloaded row (e.g. question / answer of a VQA set). */
  extra: Record<string, unknown>;
  crop: Crop | null;
  /** The bucket chosen for it (width × height at the export resolution). */
  bucket: { w: number; h: number } | null;
  /** Boxes the vision model found, in source pixels. */
  face: Crop | null;
  subject: Crop | null;
  has_mask: boolean;
  has_control: boolean;
  split: 'train' | 'val' | 'test';
  flags: ImageFlag[];
  /** Left out of exports by hand. */
  excluded: boolean;
  position: number;
  created_at: number;
  updated_at: number;
  thumb_url: string;
  url: string;
}

export interface DatasetImagesPage {
  images: DatasetImage[];
  total: number;
  offset: number;
  /** Counts per flag over the whole dataset. */
  flags: Partial<Record<ImageFlag, number>>;
  trigger: string;
  caption_template: string;
}

export const DatasetImagePatchSchema = z.object({
  caption: z.string().max(20_000).optional(),
  tags: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  crop: CropSchema.nullable().optional(),
  split: z.enum(['train', 'val', 'test']).optional(),
  excluded: z.boolean().optional(),
  extra: z.record(z.string(), z.unknown()).optional(),
  /** Clear a flag set by a check (e.g. "nsfw" judged wrongly). */
  clear_flags: z.array(z.enum(IMAGE_FLAGS)).optional(),
});
export type DatasetImagePatch = z.infer<typeof DatasetImagePatchSchema>;

export const DatasetImagesBulkSchema = z.object({
  /** Which images: ids, or all (optionally those with a flag / in a split / matching q). */
  ids: z.array(z.string().max(40)).max(100_000).optional(),
  all: z.boolean().default(false),
  /** The dataset's trigger word (stored on the dataset; exports put it first). */
  trigger: z.string().max(100).optional(),
  /** A template applied to every caption: `{trigger}`, `{caption}`, `{tags}`, `{name}`. */
  caption_template: z.string().max(2000).optional(),
  apply_template: z.boolean().default(false),
  find: z.string().max(2000).optional(),
  replace: z.string().max(2000).default(''),
  regex: z.boolean().default(false),
  /** Applies to captions, tags or both. */
  target: z.enum(['caption', 'tags', 'both']).default('caption'),
  add_tags: z.array(z.string().trim().min(1).max(200)).max(100).default([]),
  remove_tags: z.array(z.string().trim().min(1).max(200)).max(100).default([]),
  /** Booru tags → a sentence (`tags_to_caption`), or the caption's comma parts → tags (`caption_to_tags`). */
  convert: z.enum(['tags_to_caption', 'caption_to_tags']).optional(),
  prefix: z.string().max(500).optional(),
  suffix: z.string().max(500).optional(),
  split: z.enum(['train', 'val', 'test']).optional(),
  excluded: z.boolean().optional(),
  delete: z.boolean().default(false),
  snapshot: z.boolean().default(true),
});
export type DatasetImagesBulk = z.infer<typeof DatasetImagesBulkSchema>;

export const CAPTION_STYLES = ['natural', 'booru', 'both', 'short'] as const;
export const DatasetCaptionRequestSchema = z.object({
  /** An LLM library model with vision (GET /caption-models); default the setting or the first one. */
  model: z.string().max(200).optional(),
  style: z.enum(CAPTION_STYLES).default('natural'),
  /** Extra words for the captioner (what to stress, what to leave out). */
  prompt: z.string().max(4000).optional(),
  /** Caption images that already have one too. */
  overwrite: z.boolean().default(false),
  ids: z.array(z.string().max(40)).max(100_000).optional(),
  /** Also find the face and the main subject (boxes for face-aware cropping). */
  boxes: z.boolean().default(true),
  /** Also judge whether the picture is NSFW (sets the nsfw flag). */
  nsfw: z.boolean().default(true),
  concurrency: z.number().int().min(1).max(8).default(2),
});
export type DatasetCaptionRequest = z.infer<typeof DatasetCaptionRequestSchema>;

export const DatasetCheckRequestSchema = z.object({
  /** Shorter side below this is low resolution. */
  min_side: z.number().int().min(64).max(4096).default(512),
  /** Sharpness (Laplacian variance) below this is blurry. */
  blur_threshold: z.number().min(0).max(10_000).default(60),
  /** Width / height beyond this (or below its inverse) is an unusual aspect. */
  max_aspect: z.number().min(1).max(10).default(2.5),
  /** Perceptual hash distance for duplicates. */
  dup_distance: z.number().int().min(0).max(20).default(4),
});
export type DatasetCheckRequest = z.infer<typeof DatasetCheckRequestSchema>;

export const DatasetBucketRequestSchema = z.object({
  target: z.enum(DIFFUSION_TARGETS).default('flux'),
  resolution: z.number().int().min(256).max(2048).default(1024),
  /** Centre the crop on the face (else the subject, else the middle). */
  face_aware: z.boolean().default(true),
  /** Keep crops set by hand. */
  keep_manual: z.boolean().default(true),
});
export type DatasetBucketRequest = z.infer<typeof DatasetBucketRequestSchema>;

export interface CaptionModel {
  id: string;
  label: string;
  /** Loaded right now (captioning starts at once). */
  loaded: boolean;
}

/* ------------------------------------------------------------------ helpers both sides use */

/** Aspect-ratio buckets: sides multiple of 64, area about resolution², aspect 1:4 … 4:1. */
export function aspectBuckets(resolution: number, step = 64): { w: number; h: number }[] {
  const area = resolution * resolution;
  const out: { w: number; h: number }[] = [];
  const seen = new Set<string>();
  for (let w = Math.max(step, Math.round(resolution / 2 / step) * step); w <= resolution * 2; w += step) {
    const h = Math.max(step, Math.round(area / w / step) * step);
    const ratio = w / h;
    if (ratio < 0.25 || ratio > 4 || w * h > area * 1.05) continue;
    const key = `${w}x${h}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ w, h });
    }
  }
  return out.sort((a, b) => a.w / a.h - b.w / b.h);
}

/** The bucket whose aspect is closest to the image's. */
export function nearestBucket(width: number, height: number, buckets: readonly { w: number; h: number }[]): { w: number; h: number } {
  const ratio = Math.log(width / height);
  let best = buckets[0] ?? { w: 1024, h: 1024 };
  let gap = Infinity;
  for (const bucket of buckets) {
    const d = Math.abs(Math.log(bucket.w / bucket.h) - ratio);
    if (d < gap) {
      gap = d;
      best = bucket;
    }
  }
  return best;
}

/**
 * The largest crop of the bucket's aspect inside the image, centred on `focus` (a face or subject box) when given,
 * else on the middle; a face is kept whole and placed in the upper third when the crop allows.
 */
export function cropFor(width: number, height: number, bucket: { w: number; h: number }, focus?: Crop | null, face = false): Crop {
  const target = bucket.w / bucket.h;
  let w = width;
  let h = Math.round(width / target);
  if (h > height) {
    h = height;
    w = Math.round(height * target);
  }
  let cx = width / 2;
  let cy = height / 2;
  if (focus) {
    cx = focus.x + focus.w / 2;
    cy = focus.y + focus.h / 2;
    // A face sits a little above the middle in a portrait crop.
    if (face && h > focus.h * 2) cy = focus.y + focus.h / 2 + h * 0.15;
  }
  const x = Math.round(Math.min(Math.max(0, cx - w / 2), width - w));
  const y = Math.round(Math.min(Math.max(0, cy - h / 2), height - h));
  return { x, y, w, h };
}

/** Booru tags ("1girl, red_hair, smile") as a plain phrase list. */
export function tagsToPhrase(tags: readonly string[]): string {
  return tags.map((tag) => tag.replace(/_/g, ' ').trim()).filter(Boolean).join(', ');
}

/** A caption without a leading trigger word (so a template is never applied twice). */
export function stripTrigger(caption: string, trigger: string): string {
  const word = trigger.trim();
  if (!word) return caption;
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Only the whole word: a trigger "cat" never cuts "catherine".
  return caption.replace(new RegExp(`^\\s*(?:${escaped}(?![\\p{L}\\p{N}_])\\s*[,.:;-]?\\s*)+`, 'iu'), '');
}

/** A caption template filled in (a trigger already at the start of the caption is not repeated). */
export function fillCaptionTemplate(template: string, values: { trigger: string; caption: string; tags: readonly string[]; name: string }): string {
  const caption = template.includes('{trigger}') ? stripTrigger(values.caption, values.trigger) : values.caption;
  return template
    .replaceAll('{trigger}', values.trigger)
    .replaceAll('{caption}', caption)
    .replaceAll('{tags}', tagsToPhrase(values.tags))
    .replaceAll('{name}', values.name.replace(/\.[A-Za-z0-9]+$/, ''))
    .replace(/\s+,/g, ',')
    .replace(/^[\s,]+|[\s,]+$/g, '')
    .replace(/ {2,}/g, ' ');
}

/** What the builder offers per format: columns for the grid and a few example rows. */
export interface DatasetTemplate {
  id: string;
  title: string;
  description: string;
  modality: DatasetModality;
  format: DatasetFormat;
  image_kind?: ImageDatasetKind;
  rows: Record<string, unknown>[];
  caption_template?: string;
}

export const DATASET_TEMPLATES: readonly DatasetTemplate[] = [
  {
    id: 'chat-assistant', title: 'Chat assistant', modality: 'text', format: 'chat',
    description: 'Conversations with a system prompt: the persona, tone or skill you want.',
    rows: [{ messages: [{ role: 'system', content: 'You are a concise, friendly support assistant for Moon-Pie.' }, { role: 'user', content: 'How do I reset my password?' }, { role: 'assistant', content: 'Open Settings → Account → Reset password, then follow the email link.' }] }],
  },
  {
    id: 'alpaca', title: 'Instruction / answer (Alpaca)', modality: 'text', format: 'instruction',
    description: 'One instruction, optional input, the answer you want.',
    rows: [{ instruction: 'Summarise the text in one sentence.', input: 'The meeting moved from Tuesday to Thursday because the room was booked.', output: 'The meeting is now on Thursday because the room was taken on Tuesday.' }],
  },
  {
    id: 'completion', title: 'Prompt / completion', modality: 'text', format: 'completion',
    description: 'A prompt and the exact continuation.',
    rows: [{ prompt: 'Q: What is the capital of France?\nA:', completion: ' Paris.' }],
  },
  {
    id: 'preference', title: 'Preference pairs (DPO / ORPO)', modality: 'text', format: 'preference',
    description: 'A prompt with a better and a worse answer.',
    rows: [{ prompt: 'Explain recursion to a child.', chosen: 'It is when something is explained using a smaller copy of itself, like a doll inside a doll.', rejected: 'Recursion is a function invoking itself with a base case to terminate the call stack.' }],
  },
  {
    id: 'kto', title: 'Good / bad answers (KTO)', modality: 'text', format: 'kto',
    description: 'Answers marked good or bad, no pairs needed.',
    rows: [{ prompt: 'Write a haiku about rain.', completion: 'Soft rain on the roof / the gutters hum their old song / the street smells of stone', label: true }],
  },
  {
    id: 'grpo', title: 'Reasoning prompts (GRPO)', modality: 'text', format: 'prompt_answer',
    description: 'Questions with a short, checkable answer for reward functions.',
    rows: [{ prompt: 'A train travels 60 km in 45 minutes. What is its speed in km/h?', answer: '80' }],
  },
  {
    id: 'text', title: 'Raw text (pre-training)', modality: 'text', format: 'text',
    description: 'Paragraphs of the domain you want the model to know.',
    rows: [{ text: 'Moon-Pie is a self-hosted AI studio. It serves chat, images, voice, music and training from one server.' }],
  },
  {
    id: 'image-lora', title: 'Character / style LoRA (images)', modality: 'image', format: 'text', image_kind: 'caption',
    description: 'Images with captions and a trigger word, for a FLUX or SDXL LoRA.',
    rows: [], caption_template: '{trigger}, {caption}',
  },
  {
    id: 'image-vqa', title: 'Vision Q&A (VLM)', modality: 'image', format: 'chat', image_kind: 'vqa',
    description: 'Images with a question and an answer each, for fine-tuning a vision language model.',
    rows: [], caption_template: '{caption}',
  },
  {
    id: 'image-paired', title: 'Paired images (edit / control)', modality: 'image', format: 'text', image_kind: 'paired',
    description: 'A target image with its control or "before" image and an instruction caption.',
    rows: [], caption_template: '{caption}',
  },
];

/** Methods a library dataset suits, for its card. */
export function suitedFor(modality: DatasetModality, format: DatasetFormat | null, imageKind: ImageDatasetKind | null): SuitedFor[] {
  if (modality === 'image') {
    if (imageKind === 'vqa') return ['vlm'];
    if (imageKind === 'paired') return ['flux-lora'];
    return ['flux-lora', 'sdxl-lora', 'vlm'];
  }
  switch (format) {
    case 'chat':
    case 'instruction':
    case 'completion':
      return ['sft', 'distill'];
    case 'preference':
      return ['dpo', 'orpo', 'simpo'];
    case 'kto':
      return ['kto'];
    case 'prompt_answer':
      return ['grpo', 'distill'];
    case 'text':
      return ['cpt', 'pretrain'];
    default:
      return [];
  }
}

export const DATASET_ID_PATTERN = DATASET_ID;
