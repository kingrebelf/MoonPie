/**
 * Render (server: `generators/render.ts`, docs/RENDER.md): a Blender scene rendered by Cycles on one or more GPUs.
 * The `.blend` goes as base64 in JSON; a scene can also be only a Python script that builds it.
 */
import type { JobCreated, RenderInfo, RenderRequest } from '@moonpie/shared';
import { get, post } from './core';
import type { CallOptions } from './core';

export const RENDER_ROUTE = '/v1/renders';

/** A picked file as base64 (no data URL prefix). */
export async function blendBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) text += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(text);
}

/** Why a picked file cannot be the scene (null when it can). */
export function blendProblem(head: Uint8Array, size: number, maxMb: number): string | null {
  if (size === 0) return 'The file is empty.';
  if (size > maxMb * 1024 * 1024) return `The file is larger than ${maxMb} MB.`;
  const magic = String.fromCharCode(...head.subarray(0, 7));
  if (magic === 'BLENDER') return null;
  if (head[0] === 0x28 && head[1] === 0xb5) return 'This .blend is compressed. In Blender, save it with File > Save As and Compress turned off.';
  if (head[0] === 0x1f && head[1] === 0x8b) return 'This .blend is gzip-compressed. Save it again with Compress turned off.';
  return 'This is not a Blender file.';
}

export const render = {
  /** Whether rendering can be used here, how many GPUs and its limits. */
  info: (o?: CallOptions) => get<RenderInfo>(RENDER_ROUTE, o),
  /** Start a render (202, one `render` job; `metadata.render` shows its progress). */
  create: (body: RenderRequest, o?: CallOptions) => post<JobCreated>(RENDER_ROUTE, body, o),
};
