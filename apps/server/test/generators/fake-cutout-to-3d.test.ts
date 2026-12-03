import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspect3dImage, minAlpha } from '../../src/generators/media.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * "Send to 3D" end to end against the stand-in workers as the web e2e server configures them
 * (apps/web/e2e/real-server.mjs): every model is `fake_worker.py --valid-media` and the cutout model's output file is
 * NOT marked `kind: "cutout"`. The server sends the stand-in the op name `cutout` (the fake manifest has that op), and
 * that op alone makes the worker write a PNG with a real alpha channel, which the 3D input rules then accept.
 */
describe('fake cutout -> to-3d', () => {
  let server: GenServer;
  let key: string;
  const mine = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key, ...options });
  const colourType = (file: Buffer): number => file.readUInt8(25);

  beforeAll(async () => {
    server = await startGenServer({
      workerPortBase: 9540,
      models: machineModels({
        image: fakeModel({ kind: 'image', home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, files: [{ name: 'image.png' }], args: ['--valid-media'] }),
        cutout: fakeModel({ kind: 'cutout', home: [2], eligible: [2, 1, 3, 0], vram_mb: 2000, files: [{ name: 'image.png' }], duration_s: 0.1, args: ['--valid-media'] }),
      }),
    });
    key = server.createKey({ name: 'to-3d', scopes: ['images', '3d'] }).key;
  });

  afterAll(async () => {
    await server?.close();
  });

  it('an opaque generated image is cut out (RGBA, transparent background, opaque subject) and accepted by the 3D Studio', async () => {
    const created = await mine('/v1/images/generations', { body: { prompt: 'a teapot' } });
    expect(created.status, created.text).toBe(202);
    const id = (created.json.ids as string[])[0] as string;
    expect(await waitJob(server, key, id, { timeoutMs: 40000 })).toMatchObject({ state: 'succeeded' });
    const picture = (await mine(`/v1/images/${id}/file`)).raw;
    expect(colourType(picture)).toBe(2); // plain RGB: nothing transparent, so to-3d has to cut it out
    expect(await minAlpha(picture)).toBe(255);

    const to3d = await mine(`/v1/images/${id}/to-3d`, { body: {} });
    expect(to3d.status, to3d.text).toBe(202);
    expect(to3d.json.cutout_id).toMatch(/^img_/);
    expect(await waitJob(server, key, to3d.json.job_id, { timeoutMs: 40000 })).toMatchObject({ kind: '3d', state: 'succeeded' });

    const cutout = (await mine(`/v1/images/${to3d.json.cutout_id}/file`)).raw;
    expect(cutout.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect([cutout.readUInt32BE(16), cutout.readUInt32BE(20), cutout.readUInt8(24), colourType(cutout)]).toEqual([192, 192, 8, 6]);
    expect(await minAlpha(cutout)).toBe(0);
    expect(await inspect3dImage(cutout)).toEqual({ background_method: 'existing_alpha' });

    // The cut-out already has transparency: sending it to 3D again does not cut it out a second time.
    const again = await mine(`/v1/images/${to3d.json.cutout_id}/to-3d`, { body: { resolution: '512' } });
    expect(again.status, again.text).toBe(202);
    expect(again.json.cutout_id).toBeNull();
    expect(await waitJob(server, key, again.json.job_id, { timeoutMs: 40000 })).toMatchObject({ kind: '3d', state: 'succeeded' });

    // The engine can be chosen (the chat's image_to_3d tool does): it gets its own default resolution.
    const pixal = await mine(`/v1/images/${to3d.json.cutout_id}/to-3d`, { body: { engine: 'pixal3d' } });
    expect(pixal.status, pixal.text).toBe(202);
    const made = await waitJob(server, key, pixal.json.job_id, { timeoutMs: 40000 });
    expect(made).toMatchObject({ kind: '3d', state: 'succeeded' });
    expect(JSON.stringify(made.params)).toContain('pixal3d');
    const wrong = await mine(`/v1/images/${to3d.json.cutout_id}/to-3d`, { body: { engine: 'nope' } });
    expect(wrong.status).toBe(422);
  });

  it('the cut-out of an uploaded PNG keeps its size and pixels, and goes to 3D as it is', async () => {
    const upload = await mine('/v1/images/cutout', { body: { image: png(64, 48, 'opaque').toString('base64') } });
    expect(upload.status, upload.text).toBe(202);
    expect(await waitJob(server, key, upload.json.id, { timeoutMs: 40000 })).toMatchObject({ kind: 'cutout', state: 'succeeded' });
    const cutout = (await mine(`/v1/images/${upload.json.id}/file`)).raw;
    expect([cutout.readUInt32BE(16), cutout.readUInt32BE(20), colourType(cutout)]).toEqual([64, 48, 6]);
    expect(await minAlpha(cutout)).toBe(0);
    expect(await inspect3dImage(cutout)).toEqual({ background_method: 'existing_alpha' });
    const to3d = await mine(`/v1/images/${upload.json.id}/to-3d`, { body: {} });
    expect(to3d.status, to3d.text).toBe(202);
    expect(to3d.json.cutout_id).toBeNull();
    expect(await waitJob(server, key, to3d.json.job_id, { timeoutMs: 40000 })).toMatchObject({ kind: '3d', state: 'succeeded' });
  });
});
