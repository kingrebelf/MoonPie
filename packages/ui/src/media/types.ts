/**
 * Structural copies of the media-tool types of `@moonpie/shared` (`packages/shared/src/media.ts`). `@moonpie/ui`
 * does not depend on `@moonpie/shared`; these are kept assignment-compatible with it (the web pins that in
 * `apps/web/test/agents/media.test.ts`), so a `MediaResultMeta` from the shared package can be passed as is.
 */

/** Kind of a media result card. */
export type MediaResultKind = 'image' | 'cutout' | '3d' | 'sound' | 'music' | 'speech' | 'video' | 'render';

/** One file a media tool saved (workspace-relative `path`, absolute `abs_path`). */
export interface MediaFile {
  path: string;
  abs_path: string;
  mime: string;
  bytes: number;
  role: 'main' | 'glb' | 'poster' | 'thumb' | 'export' | 'extra';
  width?: number;
  height?: number;
  /** Seconds (sound, music, speech, video). */
  duration?: number;
  job_id?: string;
}

/** `tool_call_finished.meta.media` of a media tool. */
export interface MediaResultMeta {
  kind: MediaResultKind;
  /** The tool that made it (`generate_image`, `image_to_3d`, ...). */
  tool: string;
  prompt?: string;
  settings: Record<string, unknown>;
  job_ids: string[];
  files: MediaFile[];
  metadata?: Record<string, unknown>;
  elapsed_s?: number;
  /** What the engine's licence allows for these files (music). */
  license?: MediaLicense;
}

/** The licence terms of a result (`commercial_use: false`: LeVo 2 songs are personal/research/education only). */
export interface MediaLicense {
  engine: string;
  name: string;
  commercial_use: boolean;
  note: string;
}

/** `tool_call_progress.data` of a media tool. */
export interface MediaProgressData {
  type: 'media_progress';
  tool: string;
  job_id?: string;
  /** `submitting`, `queued`, `loading`, `running`, `downloading`, `exporting`, `done`. */
  stage: string;
  /** 0..1, when known. */
  progress?: number;
  queue_position?: number | null;
  message: string;
  eta_s?: number;
  index?: number;
  count?: number;
}

/** Follow-ups a result card offers. */
export type MediaQuickAction = 'variations' | 'higher_quality' | 'cut_out' | 'make_3d' | 'add_sound' | 'use_as_reference';

/**
 * Turns a file into something `<img>`, `<audio>`, `<video>` and the GLB loader can load: an object URL, a `blob:`
 * URL, a same-origin URL that needs no extra headers, a `file://`-like URL of the desktop. A rejected promise shows
 * the file as missing.
 */
export type MediaUrlResolver = (file: MediaFile) => string | Promise<string>;
