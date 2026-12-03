/**
 * The 3D workbench: the rules of workbench3d.ts and the mock routes it calls (preview, export with polling, parts).
 */
import { describe, expect, it } from 'vitest';
import { EXPORT_FORMAT_INFO_3D } from '@moonpie/shared';
import type { JobList } from '@moonpie/shared';
import { buildOptions, exportExt, facesWord, formatBlocked, initialWorkbench, offeredFormats, partsState, problems } from '../../src/pages/studio/workbench3d';
import { harness } from '../contract/harness';

const info = (id: string) => EXPORT_FORMAT_INFO_3D.find((f) => f.id === id)!;

describe('workbench rules', () => {
  it('never offers Gaussian splats, and hides the Blender formats when the server has no Blender', () => {
    expect(EXPORT_FORMAT_INFO_3D.map((f) => f.id)).not.toContain('gaussian');
    expect(offeredFormats(['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz', 'gaussian']).map((f) => f.id)).toEqual(['glb', 'gltf', 'fbx', 'obj', 'usdz', 'blend', 'stl', 'ply', 'npz']);
    expect(offeredFormats(['glb', 'obj', 'stl']).map((f) => f.id)).toEqual(['glb', 'obj', 'stl']);
    expect(offeredFormats(undefined).some((f) => f.blender)).toBe(false);
  });

  it('blocks formats that cannot carry PBR materials', () => {
    expect(formatBlocked(info('gltf'), 'pbr')).toMatch(/cannot carry PBR/);
    expect(formatBlocked(info('ply'), 'pbr')).toMatch(/cannot carry PBR/);
    for (const id of ['glb', 'fbx', 'blend', 'obj', 'usdz', 'stl', 'npz']) expect(formatBlocked(info(id), 'pbr'), id).toBeNull();
    expect(formatBlocked(info('gltf'), 'baked')).toBeNull();
  });

  it('sends only what differs from the defaults, and no placement with a preview', () => {
    const s = { ...initialWorkbench(), texture: 'pbr' as const, textureSize: 4096 as const, targetFaces: 50_000, removeDebris: 0.05, pivot: 'bottom' as const, upAxis: 'Z' as const, height: 1.8,
      parts: { '0': { visible: true, color: null, name: null }, '2': { visible: false, color: '#ff0000', name: 'Wheels' } } };
    expect(buildOptions(s, 'export')).toEqual({ texture: 'pbr', smooth: true, target_faces: 50_000, remove_debris: 0.05, texture_size: 4096, part_state: { '2': { visible: false, color: '#ff0000', name: 'Wheels' } }, pivot: 'bottom', up_axis: 'Z', height: 1.8 });
    // The server bakes a PBR preview at 2048 at most.
    expect(buildOptions(s, 'preview')).toEqual({ texture: 'pbr', smooth: true, target_faces: 50_000, remove_debris: 0.05, texture_size: 2048, part_state: { '2': { visible: false, color: '#ff0000', name: 'Wheels' } } });
    expect(buildOptions(initialWorkbench(false), 'export')).toEqual({ texture: 'vertex', smooth: false });
  });

  it('explains what is wrong in plain words', () => {
    const base = initialWorkbench();
    expect(problems(base)).toEqual([]);
    expect(problems({ ...base, targetFaces: 50 })[0]).toMatch(/Face target/);
    expect(problems({ ...base, height: -1 })[0]).toMatch(/Height/);
    expect(problems({ ...base, texture: 'baked' })[0]).toMatch(/400,000 faces/);
    expect(problems({ ...base, texture: 'baked' }, 300_000)).toEqual([]);
    expect(problems({ ...base, texture: 'baked', targetFaces: 100_000 }, 900_000)).toEqual([]);
    expect(problems({ ...base, texture: 'pbr', format: 'ply' })[0]).toMatch(/PLY cannot carry PBR/);
    expect(problems({ ...base, filename: 'a/b' })[0]).toMatch(/File name/);
  });

  it('names the downloaded file after what the server sends', () => {
    expect(exportExt('gltf', 'vertex')).toBe('zip');
    expect(exportExt('obj', 'vertex')).toBe('obj');
    expect(exportExt('obj', 'baked')).toBe('zip');
    expect(exportExt('fbx', 'pbr')).toBe('fbx');
    expect(facesWord(null)).toBe('Full detail');
    expect(facesWord(50_000)).toBe('Game ready');
    expect(partsState([{ id: 3, name: 'Body', share: 1, min: [0, 0, 0], max: [1, 1, 1], color: '#123456' }], { '3': { visible: false } })).toEqual({ '3': { visible: false } });
  });
});

describe('workbench mock routes', () => {
  const firstMesh = async (h: ReturnType<typeof harness>): Promise<string> => {
    const list = (await h.json('/v1/jobs?kind=3d&state=succeeded')) as JobList;
    const id = list.jobs[0]?.id;
    expect(id).toBeTruthy();
    return id as string;
  };

  it('previews with mesh statistics, and answers 202 while a PBR bake runs', async () => {
    const h = harness();
    const id = await firstMesh(h);
    const res = await h.call('POST', `/v1/jobs/${id}/preview`, { target_faces: 1000, texture: 'vertex' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('model/gltf-binary');
    expect(Number(res.headers.get('x-mesh-faces'))).toBeLessThanOrEqual(1000);
    const baking = await h.call('POST', `/v1/jobs/${id}/preview`, { texture: 'pbr', texture_size: 2048 });
    expect(baking.status).toBe(202);
    expect(await baking.json()).toMatchObject({ status: 'baking' });
    expect((await h.call('POST', `/v1/jobs/${id}/preview`, { texture: 'pbr', texture_size: 2048 })).status).toBe(200);
    expect((await h.call('POST', `/v1/jobs/${id}/preview`, { texture: 'chrome' })).status).toBe(422);
  });

  it('exports at once or as an export to poll; gaussian is not a format', async () => {
    const h = harness();
    const id = await firstMesh(h);
    const stl = await h.call('POST', `/v1/jobs/${id}/export/stl?filename=lamp`, { target_faces: 2000 });
    expect(stl.status).toBe(200);
    expect(stl.headers.get('content-disposition')).toBe('attachment; filename="lamp.stl"');
    const queued = await h.call('POST', `/v1/jobs/${id}/export/fbx`, { texture: 'pbr', texture_size: 4096 });
    expect(queued.status).toBe(202);
    const ticket = (await queued.json()) as { id: string; status: string };
    expect(ticket.status).toBe('queued');
    expect((await h.call('GET', `/v1/exports/${ticket.id}/download`)).status).toBe(409);
    h.world.tick(5);
    expect(await h.json(`/v1/exports/${ticket.id}`)).toMatchObject({ status: 'succeeded', download_url: `/v1/exports/${ticket.id}/download` });
    expect((await h.call('GET', `/v1/exports/${ticket.id}/download`)).status).toBe(200);
    expect((await h.call('POST', `/v1/jobs/${id}/export/gaussian`, {})).status).toBe(404);
    expect(((await h.json('/v1/engines')) as { formats: string[] }).formats).not.toContain('gaussian');
  });

  it('detects, lists and clears parts', async () => {
    const h = harness();
    const id = await firstMesh(h);
    expect(await h.json(`/v1/jobs/${id}/parts`)).toEqual({ parts: null });
    const made = (await (await h.call('POST', `/v1/jobs/${id}/segment`, { method: 'cluster', count: 4 })).json()) as { parts: { id: number; color: string }[] };
    expect(made.parts).toHaveLength(4);
    expect(made.parts[0]?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(((await h.json(`/v1/jobs/${id}/parts`)) as { parts: unknown[] }).parts).toHaveLength(4);
    expect(await (await h.call('DELETE', `/v1/jobs/${id}/parts`)).json()).toEqual({ cleared: true });
    expect(await h.json(`/v1/jobs/${id}/parts`)).toEqual({ parts: null });
  });
});
