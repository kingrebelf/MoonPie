/**
 * 3D export formats as the desktop Studio shows them (the gallery's "Export as …" menu) and saves them: the labels
 * and hints come from `@moonpie/shared` (`EXPORT_FORMAT_INFO_3D`), Gaussian splats are never offered (no engine
 * writes them), and the saved file gets the extension of what the server really sends (glTF arrives zipped).
 */
import { EXPORT_FORMAT_INFO_3D, type ExportFormatInfo } from '@moonpie/shared';

/** The formats of `GET /v1/engines` the menu offers besides the main GLB download, in the Studio's order. */
export function exportMenuFormats(listed: readonly string[]): ExportFormatInfo[] {
  return EXPORT_FORMAT_INFO_3D.filter((f) => f.id !== 'glb' && listed.includes(f.id));
}

/**
 * The extension to save an export under. `named` is the extension of the name the server gave the file (from its
 * Content-Disposition), when it gave one. The desktop sends no options, so OBJ is the plain single-file kind unless
 * the server says it zipped it.
 */
export function exportFileExt(format: string, named?: string): string {
  if (format === 'gltf') return 'zip';
  if (format === 'obj') return named === 'zip' ? 'zip' : 'obj';
  return EXPORT_FORMAT_INFO_3D.find((f) => f.id === format)?.ext ?? format;
}
