/**
 * The caller's side of the 3D workbench requests (`POST /v1/jobs/{id}/preview`, `…/export/{fmt}`, `…/segment`).
 *
 * The 3D post worker reads its mesh from `source_dir`, the parts from `parts_dir` and a baked PBR model from `pbr_glb`.
 * Those are paths on this server, and the server fills them in for the job the caller may see. A caller must never
 * set them: a path of their own would let them read another user's mesh (the worker accepts anything under
 * $MOONPIE_HOME/outputs). These helpers keep only the keys a caller may set, so the server's own values always win.
 */
import { isRecord } from '../util/misc.js';

/** Keys of the worker's BuildOptions that only the server sets. */
export const SERVER_ONLY_BUILD_KEYS = ['source_dir', 'parts_dir', 'pbr_glb', 'fmt', 'stem', 'filename'] as const;

/** Every format `POST /v1/jobs/{id}/export/{fmt}` accepts (`gaussian` only for imported legacy jobs that have one). */
export const EXPORT_FORMATS_3D = ['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz', 'gaussian'] as const;

/**
 * The formats `GET /v1/engines` lists. No current engine writes a Gaussian splat (`features.gaussian` is false for
 * all of them), so it is not advertised; `fbx` and `blend` need Blender (the `3d-post` worker).
 */
export function listedExportFormats(blender: boolean): string[] {
  return EXPORT_FORMATS_3D.filter((format) => format !== 'gaussian' && (blender || (format !== 'fbx' && format !== 'blend')));
}

/**
 * The BuildOptions a caller may set (the 3D post worker's preview / export schema minus SERVER_ONLY_BUILD_KEYS). An
 * allowlist: a key the worker learns later is not passed through until it is named here.
 */
export const CALLER_BUILD_KEYS = ['texture', 'texture_size', 'target_faces', 'remove_debris', 'smooth', 'pivot', 'up_axis', 'height', 'part_state', 'boxes', 'remove_wipers', 'clean_wheels', 'wheel_style'] as const;

/** The fields of a request body a caller may set; everything else (paths, names, unknown keys) is dropped. */
export function callerBuildOptions(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  const out: Record<string, unknown> = {};
  for (const key of CALLER_BUILD_KEYS) if (input[key] !== undefined) out[key] = input[key];
  return out;
}

/** The fields of a segment request a caller may set (the rest of the body is ignored). */
export const SEGMENT_KEYS = ['method', 'count', 'min_share', 'position_weight', 'normal_weight', 'color_weight'] as const;

export function callerSegmentOptions(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {};
  const out: Record<string, unknown> = {};
  for (const key of SEGMENT_KEYS) if (input[key] !== undefined) out[key] = input[key];
  return out;
}
