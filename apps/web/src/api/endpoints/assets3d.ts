/**
 * The 3D workbench of a finished 3D job: a preview GLB for a set of BuildOptions (decimation, debris, texture mode),
 * exports in every format with an export to poll when it is slow, and part detection. Shapes: `@moonpie/shared`
 * `assets3d.ts`; server: `apps/server/src/generators/api.ts` (assetPreview, assetExport, assetSegment, assetParts).
 */
import type { BuildOptions3d, ExportStatus3d, MeshParts, MeshPreviewStats, PreviewBaking, SegmentRequest } from '@moonpie/shared';
import { buildUrl, requestRaw } from '../http';
import { ROUTES, del, get, path, post, sig } from './core';
import type { CallOptions } from './core';

const jobPath = (id: string, tail: string): string => `${path(ROUTES.job, { id })}/${tail}`;
const headerNum = (res: Response, name: string): number | null => {
  const raw = res.headers.get(name);
  return raw !== null && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
};

export type PreviewAnswer = { kind: 'glb'; glb: Blob; stats: MeshPreviewStats } | { kind: 'baking'; baking: PreviewBaking };
export type ExportAnswer = { kind: 'file'; file: Blob } | { kind: 'queued'; export: ExportStatus3d };

export const assets3d = {
  /** A GLB for these options, or `baking` (202) while the PBR bake it needs runs on a GPU: ask again later. */
  async preview(id: string, options: BuildOptions3d, o?: CallOptions): Promise<PreviewAnswer> {
    const res = await requestRaw('POST', jobPath(id, 'preview'), { ...sig(o), body: options, headers: { Accept: '*/*' } });
    if (res.status === 202) return { kind: 'baking', baking: (await res.json()) as PreviewBaking };
    return {
      kind: 'glb',
      glb: await res.blob(),
      stats: { faces: headerNum(res, 'X-Mesh-Faces'), vertices: headerNum(res, 'X-Mesh-Vertices'), parts: headerNum(res, 'X-Mesh-Parts'), source_faces: headerNum(res, 'X-Mesh-Source-Faces') },
    };
  },
  /** The file at once when it is quick, else an export to poll with `exportStatus` (202). */
  async export(id: string, format: string, options: BuildOptions3d, filename?: string, o?: CallOptions): Promise<ExportAnswer> {
    const url = buildUrl(path(ROUTES.jobExport, { id, fmt: format }), { filename: filename || undefined });
    const res = await requestRaw('POST', url, { ...sig(o), body: options, headers: { Accept: '*/*' } });
    if (res.status === 202) return { kind: 'queued', export: (await res.json()) as ExportStatus3d };
    return { kind: 'file', file: await res.blob() };
  },
  exportStatus: (exportId: string, o?: CallOptions) => get<ExportStatus3d>(`/v1/exports/${encodeURIComponent(exportId)}`, o),
  async exportFile(exportId: string, o?: CallOptions): Promise<Blob> {
    const res = await requestRaw('GET', `/v1/exports/${encodeURIComponent(exportId)}/download`, { ...sig(o), headers: { Accept: '*/*' } });
    return res.blob();
  },
  /** Split the mesh into parts (stored with the job; previews and exports use them from now on). */
  segment: (id: string, body: SegmentRequest, o?: CallOptions) => post<MeshParts>(jobPath(id, 'segment'), body, o),
  parts: (id: string, o?: CallOptions) => get<MeshParts>(jobPath(id, 'parts'), o),
  /** Forget the parts: the mesh is one piece again. */
  clearParts: (id: string) => del<{ cleared: boolean }>(jobPath(id, 'parts')),
};
