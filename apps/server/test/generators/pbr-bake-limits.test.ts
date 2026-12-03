import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PBR_BAKES_PER_KEY } from '../../src/generators/api.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * PBR bakes run on a GPU but are hidden jobs started by previews and exports. They are made only at the workbench's
 * sizes, one at a time per model and a few per key, and they count against the key's daily quota.
 */

const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('PBR bakes are limited like other GPU work', () => {
  let server: GenServer;
  beforeAll(async () => {
    // Slow bakes, so they are still running while the test asks for more.
    const threeD = fakeModel({ kind: '3d', home: [1], eligible: [1, 2], vram_mb: 22000, files: [{ name: 'mesh.npz' }, { name: 'voxels.t2vox.pt' }], duration_s: 3 });
    server = await startGenServer({ models: { '3d': threeD, '3d-post': machineModels()['3d-post'] } });
  });
  afterAll(async () => {
    await server.close();
  });

  it('snaps bake sizes to the fixed ones the viewer uses', () => {
    const api = server.generators.api!;
    expect(api.bakeRequest({ target_faces: 123_457, texture_size: 1000 }, 2048)).toEqual({ faces: 200_000, size: 1024, key: 'pbr-200000-1024-1' });
    expect(api.bakeRequest({ target_faces: 1000, texture_size: 4096 }, 2048)).toEqual({ faces: 10_000, size: 2048, key: 'pbr-10000-2048-1' });
    expect(api.bakeRequest({ target_faces: 2_000_000, texture_size: 99_999 }, 4096)).toEqual({ faces: 500_000, size: 4096, key: 'pbr-500000-4096-1' });
    expect(api.bakeRequest({}, 4096)).toEqual({ faces: 500_000, size: 2048, key: 'pbr-500000-2048-1' });
    // Every face count between 1k and 2M lands on one of five keys per texture size.
    const keys = new Set<string>();
    for (let faces = 1000; faces <= 2_000_000; faces += 997) keys.add(api.bakeRequest({ target_faces: faces, texture_size: 2048 }, 2048).key);
    expect(keys.size).toBe(5);
  });

  it('one bake per model at a time, a few per key, and they count against the daily quota', async () => {
    const { key } = server.createKey({ name: 'baker', scopes: ['3d'] });
    const call = (path: string, body: Record<string, unknown>, as = key): ReturnType<GenServer['call']> => server.call(path, { key: as, port: server.studio['3d'], body });
    const ids: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const created = await call('/v1/assets', { image_base64: b64(png(64, 64)) });
      expect(created.status, created.text).toBe(202);
      ids.push(created.json.id);
    }
    for (const id of ids) await waitJob(server, key, id, { port: server.studio['3d'], timeoutMs: 30000 });

    const preview = (id: string, faces: number): ReturnType<GenServer['call']> => call(`/v1/jobs/${id}/preview`, { texture: 'pbr', target_faces: faces, texture_size: 2048 });
    expect((await preview(ids[0]!, 100_000)).status).toBe(202);
    // The same bake again is the same job; another size of the same model waits for it.
    expect((await preview(ids[0]!, 100_000)).status).toBe(202);
    const second = await preview(ids[0]!, 50_000);
    expect(second.status).toBe(429);
    expect(second.text).toMatch(/already running/);
    // A key has at most PBR_BAKES_PER_KEY bakes at once.
    expect(PBR_BAKES_PER_KEY).toBe(2);
    expect((await preview(ids[1]!, 100_000)).status).toBe(202);
    const third = await preview(ids[2]!, 100_000);
    expect(third.status).toBe(429);
    expect(third.text).toMatch(/per key/);

    // The bakes count as pending jobs of the key: a quota of what is already running refuses another job.
    const limited = server.createKey({ name: 'small quota', scopes: ['3d'], daily_job_quota: 2 });
    const asset = await call('/v1/assets', { image_base64: b64(png(64, 64)) }, limited.key);
    expect(asset.status, asset.text).toBe(202);
    await waitJob(server, limited.key, asset.json.id, { port: server.studio['3d'], timeoutMs: 30000 });
    expect((await call(`/v1/jobs/${asset.json.id}/preview`, { texture: 'pbr', target_faces: 10_000, texture_size: 512 }, limited.key)).status).toBe(202);
    const over = await call('/v1/assets', { image_base64: b64(png(64, 64)) }, limited.key);
    expect(over.status, over.text).toBe(429);
  });
});
