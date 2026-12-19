/**
 * Render (docs/RENDER.md): a Blender scene rendered by Cycles on the server's GPUs. A scene comes as a `.blend` file
 * and/or a Python script that builds it; the server cuts the work into pieces (frame ranges of an animation, strips of
 * one picture) and runs them side by side on up to `gpus` cards, then joins them. Shared by the server
 * (generators/render.ts), the web page and the agents' `render_scene` tool.
 */

export const RENDER_MODES = ['still', 'animation'] as const;
export type RenderMode = (typeof RENDER_MODES)[number];
/** Output of a still: PNG (default), JPEG or OpenEXR (EXR is never split into strips). */
export const RENDER_STILL_FORMATS = ['png', 'jpg', 'exr'] as const;
/** Output of an animation: an MP4 (plus the PNG frames in a zip), or only the frames as PNG or EXR. */
export const RENDER_ANIMATION_FORMATS = ['mp4', 'png', 'exr'] as const;
export type RenderFormat = (typeof RENDER_STILL_FORMATS)[number] | (typeof RENDER_ANIMATION_FORMATS)[number];
export const RENDER_DEVICES = ['CUDA', 'OPTIX'] as const;
export type RenderDevice = (typeof RENDER_DEVICES)[number];

export const RENDER_LIMITS = {
  /** Largest `.blend` upload, MiB. External textures must be packed into it (File > External Data > Pack Resources). */
  blend_mb: 256,
  /** Longest Python script, characters. */
  script_chars: 200_000,
  /** Picture size, pixels per side. */
  min_side: 16,
  max_side: 8192,
  samples: [1, 8192] as [number, number],
  /** Frames in one animation (after `frame_step`). */
  max_frames: 2400,
  /** Highest frame number Blender accepts. */
  max_frame_number: 1_048_574,
  fps: [1, 120] as [number, number],
  /** Rows two strips of one picture render twice, so the denoiser sees past each seam (cropped away when joining). */
  strip_overlap: 24,
  /** Pieces per GPU an animation is cut into: a few each, so a GPU that finishes early takes the next one. */
  pieces_per_gpu: 4,
} as const;

/** A preview: low samples, half size, one GPU, one frame. For an agent checking a scene before the real render. */
export const RENDER_PREVIEW = { samples: 16, scale: 0.5 } as const;

export interface RenderFrames {
  start: number;
  end: number;
  step: number;
}

/** One piece of an animation: frames `start..end` by `step`. */
export interface RenderFramePiece {
  kind: 'frames';
  index: number;
  start: number;
  end: number;
  step: number;
  /** How many frames it renders. */
  count: number;
  /** Position of its first frame in the whole animation (0-based), so the joined frames keep their order. */
  offset: number;
}

/**
 * One horizontal strip of a still, in pixel rows counted from the top. Rows `render_top..render_bottom` are rendered
 * (the strip plus the overlap the denoiser needs); rows `top..bottom` are kept when the strips are joined.
 */
export interface RenderStripPiece {
  kind: 'strip';
  index: number;
  top: number;
  bottom: number;
  render_top: number;
  render_bottom: number;
  /** Blender's render border, as fractions of the height counted from the bottom (`border_min_y`, `border_max_y`). */
  border_min_y: number;
  border_max_y: number;
}

export type RenderPiece = RenderFramePiece | RenderStripPiece;

/** The frame numbers of a range: `start, start + step, ...` up to `end`. */
export function renderFrameList(frames: RenderFrames): number[] {
  const step = Math.max(1, Math.floor(frames.step));
  const out: number[] = [];
  for (let frame = frames.start; frame <= frames.end; frame += step) out.push(frame);
  return out;
}

/**
 * Cut an animation into contiguous pieces: about `pieces_per_gpu` per GPU (never more pieces than frames), as even as
 * possible. Frames that come first are rendered first, so a cancelled render keeps a usable beginning.
 */
export function planRenderFrames(frames: RenderFrames, gpus: number, perGpu: number = RENDER_LIMITS.pieces_per_gpu): RenderFramePiece[] {
  const list = renderFrameList(frames);
  if (!list.length) return [];
  const step = Math.max(1, Math.floor(frames.step));
  const count = Math.max(1, Math.min(list.length, Math.max(1, Math.floor(gpus)) * Math.max(1, Math.floor(perGpu))));
  const pieces: RenderFramePiece[] = [];
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const size = Math.floor(list.length / count) + (index < list.length % count ? 1 : 0);
    const first = list[offset] as number;
    const last = list[offset + size - 1] as number;
    pieces.push({ kind: 'frames', index, start: first, end: last, step, count: size, offset });
    offset += size;
  }
  return pieces;
}

/**
 * Cut one picture of `height` rows into `strips` horizontal strips of (nearly) equal height. Each renders `overlap`
 * extra rows above and below (clamped to the picture), which are cropped away when the strips are stacked again.
 */
export function planRenderStrips(height: number, strips: number, overlap: number = RENDER_LIMITS.strip_overlap): RenderStripPiece[] {
  const rows = Math.max(1, Math.floor(height));
  const count = Math.max(1, Math.min(Math.floor(strips), Math.floor(rows / 8) || 1));
  const pad = count > 1 ? Math.max(0, Math.floor(overlap)) : 0;
  const pieces: RenderStripPiece[] = [];
  let top = 0;
  for (let index = 0; index < count; index += 1) {
    const size = Math.floor(rows / count) + (index < rows % count ? 1 : 0);
    const bottom = top + size;
    const renderTop = Math.max(0, top - pad);
    const renderBottom = Math.min(rows, bottom + pad);
    pieces.push({
      kind: 'strip', index, top, bottom, render_top: renderTop, render_bottom: renderBottom,
      // Blender measures the border from the bottom of the picture.
      border_min_y: (rows - renderBottom) / rows,
      border_max_y: (rows - renderTop) / rows,
    });
    top = bottom;
  }
  return pieces;
}

/** Progress of a render job (`metadata.render` on the job while it runs, and in its result). */
export interface RenderProgress {
  stage: 'waiting' | 'scene' | 'rendering' | 'joining' | 'done';
  mode: RenderMode;
  pieces: number;
  done: number;
  /** Pieces running right now. */
  running: number;
  /** GPUs asked for, and the GPUs pieces have run on so far. */
  gpus: number;
  gpus_used: number[];
  frames: number;
  width: number | null;
  height: number | null;
}

/** What a scene says about itself (the `prepare` step's `scene.json`). Every field may be missing. */
export interface RenderSceneInfo {
  frame_start?: number;
  frame_end?: number;
  frame_current?: number;
  frame_step?: number;
  fps?: number;
  width?: number;
  height?: number;
  samples?: number;
  camera?: boolean;
  engine?: string;
  blender?: string;
  objects?: number;
}

/** `POST /v1/renders`: the scene (a `.blend` as base64 and / or a Python script) and how to render it. */
export interface RenderRequest {
  /** The `.blend` file, base64 or a data URL (uncompressed; its own scripts never run). */
  blend?: string | null;
  /** A Python script that builds or changes the scene (runs after the `.blend` is opened). */
  script?: string | null;
  mode?: RenderMode;
  format?: RenderFormat;
  /** The frame of a still (default: the scene's current frame). */
  frame?: number;
  frame_start?: number;
  frame_end?: number;
  frame_step?: number;
  width?: number;
  height?: number;
  samples?: number;
  fps?: number;
  /** How many GPUs may work on it at once (1 to `max_gpus`). */
  gpus?: number;
  denoise?: boolean;
  transparent?: boolean;
  /** Half size, few samples, one GPU: a quick look before the real render. */
  preview?: boolean;
  seed?: number;
  name?: string;
}

/** `GET /v1/renders`: whether rendering can be used here, and its limits. */
export interface RenderInfo {
  enabled: boolean;
  available: boolean;
  reason: string | null;
  max_gpus: number;
  default_gpus: number;
  gpu0: boolean;
  scripts: boolean;
  sandbox: 'required' | 'off';
  device: RenderDevice;
  modes: readonly RenderMode[];
  formats: { still: readonly string[]; animation: readonly string[] };
  limits: typeof RENDER_LIMITS;
  preview: typeof RENDER_PREVIEW;
}
