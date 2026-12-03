/**
 * The rules of the 3D workbench (ExportPanel.tsx), kept free of React so they can be tested: which formats a texture
 * mode allows, the BuildOptions a set of choices sends, and the name and extension of the downloaded file.
 * The limits mirror workers/3d/manifest.post.json and workers/3d/studio_post.py (export_asset).
 */
import { BAKED_MAX_FACES_3D, EXPORT_FORMAT_INFO_3D } from '@moonpie/shared';
import type { BuildOptions3d, ExportFormat3d, ExportFormatInfo, MeshPart, PartState3d, Pivot3d, TextureMode3d, TextureSize3d, UpAxis3d } from '@moonpie/shared';

export interface WorkbenchState {
  format: ExportFormat3d;
  texture: TextureMode3d;
  textureSize: TextureSize3d;
  /** null keeps every face. */
  targetFaces: number | null;
  /** 0 to 0.5. */
  removeDebris: number;
  smooth: boolean;
  pivot: Pivot3d;
  upAxis: UpAxis3d;
  /** In model units (metres in most engines); 0 keeps the size. */
  height: number;
  parts: Record<string, PartState3d>;
  /** The file name without its extension (empty: the server's default). */
  filename: string;
}

export const MIN_FACES = 100;
export const MAX_FACES = 5_000_000;
export const MAX_HEIGHT = 100_000;
/** A PBR preview is baked at most at 2048 (the server's cap); exports go to 4096. */
export const PREVIEW_MAX_TEXTURE = 2048;

export function initialWorkbench(smooth = true): WorkbenchState {
  return { format: 'glb', texture: 'vertex', textureSize: 2048, targetFaces: null, removeDebris: 0, smooth, pivot: 'keep', upAxis: 'Y', height: 0, parts: {}, filename: '' };
}

/** The formats offered: those the server lists (Blender ones only when it has Blender), in the Studio's order. */
export function offeredFormats(listed: readonly string[] | undefined): ExportFormatInfo[] {
  if (!listed || listed.length === 0) return EXPORT_FORMAT_INFO_3D.filter((f) => !f.blender);
  return EXPORT_FORMAT_INFO_3D.filter((f) => listed.includes(f.id));
}

/** Why a format cannot be exported with this texture mode, or null when it can. */
export function formatBlocked(format: ExportFormatInfo, texture: TextureMode3d): string | null {
  if (texture === 'pbr' && !format.pbr && format.id !== 'npz') return `${format.label} cannot carry PBR materials. Pick vertex colours or a baked texture, or another format.`;
  return null;
}

/** Problems that stop an export or preview, in plain words (empty when the choices are fine). */
export function problems(s: WorkbenchState, sourceFaces: number | null = null): string[] {
  const out: string[] = [];
  if (s.targetFaces !== null && (!Number.isInteger(s.targetFaces) || s.targetFaces < MIN_FACES || s.targetFaces > MAX_FACES)) out.push(`Face target must be a whole number from ${MIN_FACES.toLocaleString('en')} to ${MAX_FACES.toLocaleString('en')}.`);
  if (!Number.isFinite(s.height) || s.height < 0 || s.height > MAX_HEIGHT) out.push(`Height must be between 0 and ${MAX_HEIGHT.toLocaleString('en')}.`);
  if (s.removeDebris < 0 || s.removeDebris > 0.5) out.push('Debris removal must be between 0 and 50 %.');
  const faces = s.targetFaces ?? sourceFaces;
  if (s.texture === 'baked' && (faces === null || faces > BAKED_MAX_FACES_3D)) out.push(`A baked texture needs ${BAKED_MAX_FACES_3D.toLocaleString('en')} faces or fewer: set a face target.`);
  const format = EXPORT_FORMAT_INFO_3D.find((f) => f.id === s.format);
  const blocked = format ? formatBlocked(format, s.texture) : null;
  if (blocked) out.push(blocked);
  if (s.filename && !/^[\w .()-]{1,80}$/.test(s.filename)) out.push('File name: letters, digits, spaces, dots, dashes and brackets only, at most 80.');
  return out;
}

/** Only the part settings that differ from "visible, own colour, own name". */
function changedParts(parts: Record<string, PartState3d>): Record<string, PartState3d> | null {
  const out: Record<string, PartState3d> = {};
  for (const [id, p] of Object.entries(parts)) {
    const entry: PartState3d = {};
    if (p.visible === false) entry.visible = false;
    if (p.color) entry.color = p.color;
    if (p.name) entry.name = p.name.slice(0, 48);
    if (Object.keys(entry).length > 0) out[id] = entry;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** The BuildOptions of an export (every choice) or of a preview (the viewer shows the mesh, so no transform). */
export function buildOptions(s: WorkbenchState, purpose: 'export' | 'preview'): BuildOptions3d {
  const out: BuildOptions3d = { texture: s.texture, smooth: s.smooth };
  if (s.targetFaces !== null) out.target_faces = s.targetFaces;
  if (s.removeDebris > 0) out.remove_debris = Math.round(s.removeDebris * 1000) / 1000;
  if (s.texture !== 'vertex') out.texture_size = purpose === 'preview' ? (Math.min(s.textureSize, PREVIEW_MAX_TEXTURE) as TextureSize3d) : s.textureSize;
  const parts = changedParts(s.parts);
  if (parts) out.part_state = parts;
  if (purpose === 'export') {
    if (s.pivot !== 'keep') out.pivot = s.pivot;
    if (s.upAxis !== 'Y') out.up_axis = s.upAxis;
    if (s.height > 0) out.height = s.height;
  }
  return out;
}

/** The extension of the file an export answers with (gltf zipped; obj zipped when it carries a texture). */
export function exportExt(format: ExportFormat3d, texture: TextureMode3d): string {
  if (format === 'gltf') return 'zip';
  if (format === 'obj') return texture === 'vertex' ? 'obj' : 'zip';
  return EXPORT_FORMAT_INFO_3D.find((f) => f.id === format)?.ext ?? format;
}

/** The parts' starting state: each part visible with its own colour. */
export function partsState(parts: readonly MeshPart[] | null | undefined, previous: Record<string, PartState3d> = {}): Record<string, PartState3d> {
  const out: Record<string, PartState3d> = {};
  for (const p of parts ?? []) out[String(p.id)] = previous[String(p.id)] ?? { visible: true, color: null, name: null };
  return out;
}

/** Rough size of the face target as a word, for the decimation readout. */
export function facesWord(faces: number | null): string {
  if (faces === null) return 'Full detail';
  if (faces >= 200_000) return 'High detail';
  if (faces >= 50_000) return 'Game ready';
  if (faces >= 10_000) return 'Low poly';
  return 'Very low poly';
}
