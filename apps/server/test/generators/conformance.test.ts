import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { constraintRefuses } from '../../src/generators/jobs.js';
import { frameIndex, nearestAspect, pyRoundInt } from '../../src/generators/kinds.js';
import { inspect3dImage } from '../../src/generators/media.js';
import { usageReport } from '../../src/monitor/usage.js';
import { waitFor } from '../helpers.js';
import { fakeModel, machineModels, pictureModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Feature parity with the legacy services, behaviour by behaviour. Every test here is named in
 * test/generators/CONFORMANCE.md next to the legacy route, field or rule it covers (the legacy source is quoted there
 * by file and line). Workers are the GPU-free stand-in, so what is checked is everything the API process decided in
 * the legacy stack: validation, defaults, limits, wording, status words, answer shapes, file routes and accounting.
 */

type Studio = 'images' | '3d' | 'sound' | 'video';
const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('conformance: pure rules', () => {
  it('3d rules: transparency and black-border checks of studio_api.decode_image', async () => {
    const reason = async (bytes: Buffer): Promise<string> => inspect3dImage(bytes).then((info) => JSON.stringify(info), (error: Error) => error.message);
    expect(await reason(png(64, 64, 'alpha'))).toBe('{"background_method":"existing_alpha"}');
    expect(await reason(png(64, 64, 'black'))).toBe('{"background_method":"pure_black_border"}');
    expect(await reason(png(64, 64, 'opaque'))).toBe('An image has no transparency and no solid black background. Upload a cut-out PNG with transparency or a solid black background.');
    expect(await reason(png(64, 64, 'invisible'))).toBe('The transparency mask contains no visible object pixels');
    expect(await reason(png(31, 64))).toBe('Image sides must be at least 32 pixels');
    expect(await reason(png(4100, 32))).toBe('Image sides must be at most 4096 pixels');
    expect(await reason(Buffer.from('this is plainly not an image file'))).toBe('An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.');
    expect(await reason(Buffer.concat([png(64, 64).subarray(0, 60), Buffer.alloc(40)]))).toBe('An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.');
    expect(await reason(Buffer.alloc(0))).toBe('Each image must be between 1 byte and 16 MiB');
  });

  it('video rules: frame count, keyframe positions and the automatic aspect of video_api.py', () => {
    const frames = (seconds: number): number => Math.max(17, Math.min(81, pyRoundInt((seconds * 16) / 4) * 4 + 1));
    expect([1, 1.5, 2, 2.6, 3, 4.9, 5].map(frames)).toEqual([17, 25, 33, 41, 49, 81, 81]);
    // round() is Python's: halves go to the even neighbour (2.5 -> 2, 3.5 -> 4).
    expect([0.5, 1.5, 2.5, 3.5, 2.4, 2.6].map(pyRoundInt)).toEqual([0, 2, 2, 4, 2, 3]);
    expect(['start', 'first', 'middle', 'mid', 'end', 'last', 'END', '0.25', 0.5, 1].map((position) => frameIndex(position, 81))).toEqual([0, 0, 40, 40, 80, 80, 80, 20, 40, 80]);
    expect(() => frameIndex('sideways', 81)).toThrow('Keyframe position must be start, middle, end or a number 0-1');
    expect(() => frameIndex(1.5, 81)).toThrow('Keyframe position must be between 0 and 1');
    expect(() => frameIndex(-0.1, 81)).toThrow('Keyframe position must be between 0 and 1');
    // Nearest of the five nominal ratios by plain difference.
    expect([[1920, 1080], [1080, 1920], [1000, 1000], [640, 480], [480, 640], [1600, 1000], [1000, 800]].map(([w, h]) => nearestAspect(w as number, h as number))).toEqual(['16:9', '9:16', '1:1', '4:3', '3:4', '16:9', '4:3']);
  });

  it('3d gpu rule: a granted slot on an excluded GPU is refused', () => {
    expect(constraintRefuses(null, [3])).toBeNull();
    expect(constraintRefuses({ exclude_gpus: [3] }, [1])).toBeNull();
    expect(constraintRefuses({ exclude_gpus: [3] }, [3])).toBe('GPU 3 is excluded for this job');
    expect(constraintRefuses({ exclude_gpus: [3] }, [2, 3])).toBe('GPU 3 is excluded for this job');
    expect(constraintRefuses({ min_free_vram_mb: 4000 }, [3])).toBeNull();
  });
});

describe('conformance with the legacy services (flux_api.py, studio_api.py, sfx_api.py, video_api.py)', () => {
  let server: GenServer;
  const keys = {} as Record<Studio, string>;
  let all: string;
  beforeAll(async () => {
    server = await startGenServer({ models: pictureModels() });
    for (const studio of ['images', '3d', 'sound', 'video'] as Studio[]) keys[studio] = server.createKey({ name: `conformance ${studio}`, scopes: [studio] }).key;
    all = server.createKey({ name: 'everything' }).key;
  });
  afterAll(async () => {
    await server.close();
  });
  const call = (studio: Studio, path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key: keys[studio], port: server.studio[studio], ...options });
  const done = (studio: Studio, id: string, key = keys[studio]): ReturnType<typeof waitJob> => waitJob(server, key, id, { port: server.studio[studio], timeoutMs: 40000 });
  const detail = async (studio: Studio, path: string, body: unknown, method = 'POST'): Promise<[number, unknown]> => {
    const response = await call(studio, path, { method, body });
    return [response.status, response.json?.detail];
  };

  // ---- image ------------------------------------------------------------------------------------------------

  it('image: defaults (seed 42, 1024 x 1024, 4 steps), variations use seed + n, an explicit null seed is random', async () => {
    const created = await call('images', '/v1/images/generations', { body: { prompt: 'a red bicycle', variations: 3 } });
    expect(created.status).toBe(202);
    expect(Object.keys(created.json)).toEqual(['id', 'ids', 'status', 'status_url']);
    expect(created.json).toMatchObject({ status: 'queued', status_url: `/v1/jobs/${created.json.id}` });
    expect(created.json.ids).toHaveLength(3);
    const jobs = await Promise.all((created.json.ids as string[]).map((id) => done('images', id)));
    expect(jobs.map((job) => job.seed)).toEqual([42, 43, 44]);
    expect(jobs[0]).toMatchObject({ status: 'succeeded', stage: 'complete', progress: 1, model: 'fake-1', prompt: 'a red bicycle', width: 1024, height: 1024, steps: 4, kind: 'generate', name: null, favorite: false, parent_id: null, references: 0, reference_ids: [], error: null, result_url: `/v1/jobs/${jobs[0]!.id}/result`, thumb_url: `/v1/images/${jobs[0]!.id}/thumb` });
    for (const key of ['id', 'created_at', 'assigned_gpu', 'started_at', 'finished_at', 'elapsed_seconds', 'peak_allocated_gib']) expect(jobs[0], key).toHaveProperty(key);
    const random = await call('images', '/v1/images/generations', { body: { prompt: 'random seed', seed: null, steps: 12, width: 256, height: 1536 } });
    const job = await done('images', random.json.id);
    expect(job.seed).toBeGreaterThanOrEqual(0);
    expect(job.seed).toBeLessThan(2 ** 31);
    expect(job).toMatchObject({ steps: 12, width: 256, height: 1536 });
  });

  it('image: every limit of GenerateRequest and create_generation, with the legacy sentences', async () => {
    const post = (body: Record<string, unknown>): Promise<[number, unknown]> => detail('images', '/v1/images/generations', body);
    expect(await post({ prompt: 'x', width: 1000 })).toEqual([422, 'width and height must be multiples of 16']);
    expect(await post({ prompt: '   ' })).toEqual([422, 'prompt cannot be blank']);
    expect((await post({ prompt: '' }))[0]).toBe(422);
    expect((await post({}))[0]).toBe(422);
    expect((await post({ prompt: 'x'.repeat(8001) }))[0]).toBe(422);
    expect((await post({ prompt: 'x'.repeat(8000), width: 240 }))[0]).toBe(422);
    for (const body of [{ width: 1552 }, { height: 240 }, { steps: 0 }, { steps: 13 }, { variations: 0 }, { variations: 5 }, { seed: -1 }, { name: 'n'.repeat(81) }, { kind: 'k'.repeat(17) }]) expect((await post({ prompt: 'x', ...body }))[0], JSON.stringify(body)).toBe(422);
    const picture = b64(png(64, 64));
    expect(await post({ prompt: 'x', reference_images_base64: [picture, picture, picture, picture, picture] })).toEqual([422, 'reference_images_base64 takes at most 4 items']);
    expect(await post({ prompt: 'x', reference_images_base64: ['%%%'] })).toEqual([422, 'A reference image is not valid base64']);
    expect(await post({ prompt: 'x', reference_images_base64: [b64(Buffer.from('this is plainly not an image file'))] })).toEqual([422, 'A reference image could not be decoded']);
    expect(await post({ prompt: 'x', reference_image_ids: ['img_doesnotexist0000000'] })).toEqual([404, 'Unknown reference image img_doesnotexist0000000']);
    const first = await call('images', '/v1/images/generations', { body: { prompt: 'source', name: 'Source' } });
    await done('images', first.json.id);
    expect(await post({ prompt: 'x', reference_images_base64: [picture, picture, picture], reference_image_ids: [first.json.id, first.json.id] })).toEqual([422, 'At most four reference images are supported']);
    expect(await detail('images', `/v1/jobs/${first.json.id}`, undefined, 'GET')).toEqual([200, undefined]);
    expect(await detail('images', '/v1/jobs/img_00000000000000000000', undefined, 'GET')).toEqual([404, 'Unknown job id']);
    expect((await call('images', '/v1/models')).json).toEqual({ data: [{ id: 'fake-1', object: 'model', license: 'Apache-2.0', max_size: 1536, max_references: 4 }] });
  });

  it('image: reference editing with up to four pictures, by upload and by prior job id; kind and parent are kept', async () => {
    const source = await call('images', '/v1/images/generations', { body: { prompt: 'the original', name: 'Original' } });
    await done('images', source.json.id);
    const picture = b64(png(128, 96));
    const edit = await call('images', '/v1/images/generations', { body: { prompt: 'make it blue', reference_images_base64: [`data:image/png;base64,${picture}`, picture], reference_image_ids: [source.json.id, source.json.id], parent_id: source.json.id } });
    expect(edit.status, edit.text).toBe(202);
    const job = await done('images', edit.json.id);
    expect(job).toMatchObject({ kind: 'edit', references: 4, reference_ids: [source.json.id, source.json.id], parent_id: source.json.id, status: 'succeeded' });
    // The uploads are stored with the job; library references are read in place.
    expect(readdirSync(join(server.home, 'outputs', 'images', job.id, 'inputs')).sort()).toEqual(['reference-0.png', 'reference-1.png']);
    const variation = await call('images', '/v1/images/generations', { body: { prompt: 'the original', kind: 'variation', parent_id: source.json.id, seed: 7, variations: 2 } });
    const made = await Promise.all((variation.json.ids as string[]).map((id) => done('images', id)));
    expect(made.map((entry) => [entry.kind, entry.seed, entry.parent_id])).toEqual([['variation', 7, source.json.id], ['variation', 8, source.json.id]]);
    // Somebody else's image cannot be a reference.
    const stranger = server.createKey({ name: 'stranger', scopes: ['images'] }).key;
    const refused = await server.call('/v1/images/generations', { key: stranger, port: server.studio.images, body: { prompt: 'x', reference_image_ids: [source.json.id] } });
    expect([refused.status, refused.json.detail]).toEqual([404, `Unknown reference image ${source.json.id}`]);
  });

  it('image: the library, /thumb, /file, /derive, /cutout and delete behave as flux_api.py', async () => {
    const key = server.createKey({ name: 'library', scopes: ['images', '3d'] }).key;
    const mine = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key, port: server.studio.images, ...options });
    const created = await mine('/v1/images/generations', { body: { prompt: 'A Lighthouse at dusk', variations: 2, name: 'Lighthouse' } });
    const [first, second] = created.json.ids as [string, string];
    await Promise.all([done('images', first, key), done('images', second, key)]);
    // Rename and favourite: both optional; a null leaves the field alone, an empty name clears it.
    expect((await mine(`/v1/images/${second}`, { method: 'PATCH', body: { favorite: true } })).json).toMatchObject({ id: second, favorite: true, name: 'Lighthouse', status: 'succeeded' });
    expect((await mine(`/v1/images/${second}`, { method: 'PATCH', body: { name: '  Beacon  ', favorite: null } })).json).toMatchObject({ name: 'Beacon', favorite: true });
    expect((await mine(`/v1/images/${first}`, { method: 'PATCH', body: { name: '' } })).json.name).toBeNull();
    expect((await mine(`/v1/images/${first}`, { method: 'PATCH', body: { name: 'n'.repeat(81) } })).status).toBe(422);
    expect((await mine('/v1/images/img_00000000000000000000', { method: 'PATCH', body: { name: 'x' } })).json).toEqual({ detail: 'Unknown image id' });
    // List: newest first, `total` before paging, filters q (prompt or name), favorites, kind; limit clamped to 1..200.
    const list = (await mine('/v1/images')).json;
    expect(Object.keys(list)).toEqual(['total', 'images']);
    expect(list.total).toBe(2);
    expect(list.images.map((image: { id: string }) => image.id).sort()).toEqual([first, second].sort());
    expect((await mine('/v1/images?favorites=true')).json.images.map((image: { id: string }) => image.id)).toEqual([second]);
    expect((await mine('/v1/images?q=BEACON')).json.total).toBe(1);
    expect((await mine('/v1/images?q=lighthouse')).json.total).toBe(2);
    expect((await mine('/v1/images?kind=edit')).json).toEqual({ total: 0, images: [] });
    expect((await mine('/v1/images?limit=1&offset=1')).json).toMatchObject({ total: 2, images: [{}] });
    expect((await mine('/v1/images?limit=0')).json.images).toHaveLength(1);

    const thumb = await mine(`/v1/images/${first}/thumb?size=64`);
    expect([thumb.status, thumb.headers['content-type'], thumb.headers['cache-control']]).toEqual([200, 'image/jpeg', 'private, max-age=86400']);
    expect((await mine('/v1/images/img_00000000000000000000/thumb')).json).toEqual({ detail: 'Unknown image id' });
    const file = await mine(`/v1/images/${first}/file`);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="image-[A-Za-z0-9]{8}\.png"/);
    expect(file.headers['access-control-expose-headers']).toBe('Content-Disposition');
    const named = await mine(`/v1/images/${second}/file?format=webp&download=false&quality=5`);
    expect(named.headers['content-disposition']).toMatch(/^inline; filename="Beacon\.webp"/);
    expect(named.headers['content-type']).toBe('image/webp');
    expect((await mine(`/v1/images/${second}/file?format=jpg&filename=a%2Fb%3Ac&width=512`)).headers['content-disposition']).toMatch(/^attachment; filename="a_b_c\.jpg"/);
    expect((await mine(`/v1/images/${first}/file?format=gif`)).json).toEqual({ detail: 'format must be png, jpg or webp' });
    expect((await mine(`/v1/images/${first}/file?width=8`)).json).toEqual({ detail: 'Size must be between 16 and 8192 pixels' });
    expect((await mine(`/v1/images/${first}/file?height=9000`)).json).toEqual({ detail: 'Size must be between 16 and 8192 pixels' });

    const derived = await mine(`/v1/images/${second}/derive`, { body: { crop: [0, 0, 64, 64], rotate: 270, flip_y: true, width: 32 } });
    expect(derived.status, derived.text).toBe(201);
    expect(derived.json).toMatchObject({ kind: 'edit-tool', parent_id: second, name: 'Beacon (edited)', favorite: false, status: 'succeeded', prompt: 'A Lighthouse at dusk', seed: 43, steps: 4 });
    expect((await mine(`/v1/images/${first}/derive`, { body: { rotate: 90 } })).json.name).toBeNull();
    expect((await mine(`/v1/images/${second}/derive`, { body: { name: 'Given' } })).json.name).toBe('Given');
    expect((await mine(`/v1/images/${first}/derive`, { body: { rotate: 45 } })).json).toEqual({ detail: 'rotate must be a multiple of 90' });
    expect((await mine(`/v1/images/${first}/derive`, { body: { width: 8 } })).status).toBe(422);
    expect((await mine(`/v1/images/${first}/derive`, { body: { crop: [0, 0, 64] } })).status).toBe(422);
    const cutout = await mine(`/v1/images/${second}/cutout`, { method: 'POST' });
    expect(cutout.status, cutout.text).toBe(201);
    expect(cutout.json).toMatchObject({ kind: 'cutout', has_alpha: true, parent_id: second, name: 'Beacon (cutout)', status: 'succeeded', prompt: 'A Lighthouse at dusk' });
    expect((await mine('/v1/images?kind=cutout')).json.images.map((image: { id: string }) => image.id)).toEqual([cutout.json.id]);

    // to-3d: the object is cut out unless the picture already has transparency; the 3D Studio's input rules apply.
    const to3d = await mine(`/v1/images/${first}/to-3d`, { body: {} });
    expect(to3d.status, to3d.text).toBe(202);
    expect(Object.keys(to3d.json)).toEqual(['job_id', 'cutout_id', 'studio_url']);
    expect(to3d.json.cutout_id).toMatch(/^img_/);
    const asset = await waitJob(server, key, to3d.json.job_id, { timeoutMs: 40000 });
    // Defaults of To3DRequest: resolution 1536_cascade, seed 42; the name falls back to the first 60 characters of the prompt.
    expect(asset).toMatchObject({ kind: '3d', state: 'succeeded', name: 'A Lighthouse at dusk', params: { resolution: '1536_cascade', seed: 42, engine: 'trellis2', inputs: 1 } });
    const fromCutout = await mine(`/v1/images/${cutout.json.id}/to-3d`, { body: { resolution: '512', seed: 9, name: 'Cut' } });
    expect(fromCutout.json).toMatchObject({ cutout_id: null });
    expect((await waitJob(server, key, fromCutout.json.job_id, { timeoutMs: 40000 })).params).toMatchObject({ resolution: '512', seed: 9 });
    // Without the cut-out an opaque picture is refused by the 3D Studio's rules, in the image service's words.
    const refused = await mine(`/v1/images/${first}/to-3d`, { body: { remove_background: false } });
    expect(refused.status).toBe(502);
    expect(refused.json.detail).toMatch(/^3D Studio refused the image: \{"detail":"Image 1: An image has no transparency and no solid black background\./);

    // Delete: unknown ids are "already deleted", duplicates count once, an active image refuses the whole batch.
    const busy = await mine('/v1/images/generations', { body: { prompt: 'still running', _dev: { duration_s: 3 } } });
    const refusedDelete = await mine('/v1/images', { method: 'DELETE', body: { ids: [first, busy.json.id] } });
    expect([refusedDelete.status, refusedDelete.json.detail]).toEqual([409, 'Wait for 1 selected image(s) to finish before deleting']);
    expect((await mine(`/v1/images/${busy.json.id}`, { method: 'DELETE' })).status).toBe(409);
    await mine(`/v1/jobs/${busy.json.id}/cancel`, { method: 'POST' });
    const bulk = await mine('/v1/images', { method: 'DELETE', body: { ids: [first, first, 'img_00000000000000000000'] } });
    expect(bulk.json).toEqual({ deleted: [first], already_deleted: ['img_00000000000000000000'] });
    expect((await mine('/v1/images', { method: 'DELETE', body: { ids: [] } })).status).toBe(422);
    expect((await mine('/v1/images', { method: 'DELETE', body: { ids: ['../../etc'] } })).status).toBe(422);
    expect((await mine(`/v1/images/${second}`, { method: 'DELETE' })).json).toEqual({ deleted: second, already_deleted: false });
    expect((await mine(`/v1/images/${second}`, { method: 'DELETE' })).json).toEqual({ deleted: second, already_deleted: true });
    expect((await mine(`/v1/jobs/${second}/result`)).json).toEqual({ detail: 'Unknown job id' });
  });

  it('image: the queue holds 12 active images, then answers 429 as the legacy service', async () => {
    const key = server.createKey({ name: 'queue', scopes: ['images'] }).key;
    const post = (variations: number): ReturnType<GenServer['call']> => server.call('/v1/images/generations', { key, port: server.studio.images, body: { prompt: 'fill the queue', variations, _dev: { duration_s: 2 } } });
    const made: string[] = [];
    for (let batch = 0; batch < 3; batch += 1) {
      const response = await post(4);
      expect(response.status, response.text).toBe(202);
      made.push(...(response.json.ids as string[]));
    }
    const full = await post(1);
    expect([full.status, full.json.detail]).toEqual([429, 'Generation queue is full; poll an existing job']);
    // Waiting jobs say what the legacy job said while it waited for its GPU.
    const waiting = (await server.call(`/v1/jobs/${made.at(-1)}`, { key, port: server.studio.images })).json;
    expect(waiting).toMatchObject({ status: 'queued', stage: 'Waiting for a GPU to become available', progress: 0 });
    await Promise.all(made.map((id) => server.call(`/v1/jobs/${id}/cancel`, { key, port: server.studio.images, method: 'POST' })));
    await waitFor(async () => (await post(1)).status === 202, 15000, 'the queue to have room again');
  });

  // ---- 3D ---------------------------------------------------------------------------------------------------

  it('3d: the input pictures are checked at submit; the 202 answer says whether a black background was removed', async () => {
    const post = (body: Record<string, unknown>): Promise<[number, unknown]> => detail('3d', '/v1/assets', body);
    const alpha = await call('3d', '/v1/assets', { body: { image_base64: `data:image/png;base64,${b64(png(256, 256))}`, name: 'Chair' } });
    expect(alpha.status, alpha.text).toBe(202);
    expect(Object.keys(alpha.json)).toEqual(['id', 'ids', 'status', 'status_url', 'background_removed']);
    expect(alpha.json).toMatchObject({ status: 'queued', background_removed: false, status_url: `/v1/jobs/${alpha.json.id}` });
    const black = await call('3d', '/v1/assets', { body: { image_base64: b64(png(256, 256, 'black')) } });
    expect(black.json.background_removed).toBe(true);
    expect((await call('3d', `/v1/jobs/${black.json.id}`)).json.preparation).toEqual([{ background_method: 'pure_black_border' }]);
    expect((await call('3d', `/v1/jobs/${alpha.json.id}`)).json.preparation).toEqual([{ background_method: 'existing_alpha' }]);
    // The same flag is on the unified route.
    expect((await server.call('/v1/assets', { key: all, body: { image: b64(png(64, 64, 'black')) } })).json.background_removed).toBe(true);
    expect(await post({ image_base64: b64(png(64, 64, 'opaque')) })).toEqual([422, 'Image 1: An image has no transparency and no solid black background. Upload a cut-out PNG with transparency or a solid black background.']);
    expect(await post({ image_base64: b64(png(64, 64, 'invisible')) })).toEqual([422, 'Image 1: The transparency mask contains no visible object pixels']);
    expect(await post({ image_base64: b64(png(16, 64)) })).toEqual([422, 'Image 1: Image sides must be at least 32 pixels']);
    expect(await post({ image_base64: '%%%' })).toEqual([422, 'Image 1: Image data is not valid base64']);
    expect(await post({ image_base64: b64(Buffer.from('this is plainly not an image file')) })).toEqual([422, 'Image 1: An image could not be decoded. Use a supported PNG, JPEG, WebP, BMP, GIF, or TIFF image.']);
    expect(await post({ images_base64: [b64(png()), b64(png(64, 64, 'opaque'))] })).toEqual([422, 'Image 2: An image has no transparency and no solid black background. Upload a cut-out PNG with transparency or a solid black background.']);
    expect(await post({})).toEqual([422, 'Provide image_base64 or images_base64']);
    expect(await post({ images_base64: [] })).toEqual([422, 'Provide image_base64 or images_base64']);
    await Promise.all([done('3d', alpha.json.id), done('3d', black.json.id)]);
  });

  it('3d: multi-view inputs, engines, resolutions, sampler parameters, variations and the queue limit', async () => {
    const picture = b64(png(128, 128));
    const post = (body: Record<string, unknown>): Promise<[number, unknown]> => detail('3d', '/v1/assets', body);
    expect(await post({ images_base64: [picture, picture], engine: 'pixal3d' })).toEqual([422, 'Pixal3D does not support multi-view input']);
    expect(await post({ image_base64: picture, engine: 'pixal3d', resolution: '512' })).toEqual([422, 'Pixal3D currently supports only 1024 cascade']);
    expect(await post({ image_base64: picture, params: { nope: 1 } })).toEqual([422, 'Unknown parameter nope']);
    expect(await post({ image_base64: picture, params: { ss_steps: 51 } })).toEqual([422, 'ss_steps must be between 1 and 50']);
    expect(await post({ image_base64: picture, params: { tex_cfg: -1 } })).toEqual([422, 'tex_cfg must be between 0 and 20']);
    for (const body of [{ engine: 'trellis1' }, { mode: 'magic' }, { seed: -1 }, { variations: 5 }, { name: 'n'.repeat(81) }, { images_base64: Array.from({ length: 9 }, () => picture) }]) expect((await post({ image_base64: picture, ...body }))[0], JSON.stringify(body)).toBe(422);

    const multi = await call('3d', '/v1/assets', { body: { images_base64: [picture, picture, picture], mode: 'multidiffusion', seed: 5, variations: 2, resolution: '1536_cascade', smooth_shading: true, params: { ss_steps: 12.7, shape_cfg: 6.5 }, name: 'Three views' } });
    expect(multi.status, multi.text).toBe(202);
    const jobs = await Promise.all((multi.json.ids as string[]).map((id) => done('3d', id)));
    expect(jobs.map((job) => job.seed)).toEqual([5, 6]);
    expect(jobs[0]).toMatchObject({ engine: 'trellis2', mode: 'multidiffusion', inputs: 3, resolution: '1536_cascade', smooth_shading: true, gaussian: false, params: { ss_steps: 12, shape_cfg: 6.5 }, name: 'Three views', status: 'succeeded', stage: 'complete' });
    for (const key of ['glb_url', 'geometry_url', 'has_parts', 'has_thumb', 'has_gaussian', 'assigned_gpu', 'faces', 'peak_allocated_gib', 'elapsed_seconds', 'finished_at', 'error', 'preparation']) expect(jobs[0], key).toHaveProperty(key);
    // Every resolution of the engine, and none (the record then says null, as the legacy record did).
    for (const resolution of ['512', '1024', '1024_cascade', '1536_cascade', null]) {
      const response = await call('3d', '/v1/assets', { body: { image_base64: picture, resolution } });
      expect(response.status, String(resolution)).toBe(202);
      expect((await call('3d', `/v1/jobs/${response.json.id}`)).json.resolution).toBe(resolution);
      await call('3d', `/v1/jobs/${response.json.id}/cancel`, { method: 'POST' });
    }
    const pixal = await call('3d', '/v1/assets', { body: { image_base64: picture, engine: 'pixal3d', resolution: '1024_cascade' } });
    expect((await done('3d', pixal.json.id)).engine).toBe('pixal3d');
    // The three saved inputs of the multi-view job.
    for (const index of [0, 1, 2]) expect((await call('3d', `/v1/jobs/${jobs[0]!.id}/input/${index}`)).status, `input ${index}`).toBe(200);
    expect(await detail('3d', `/v1/jobs/${jobs[0]!.id}/input/7`, undefined, 'GET')).toEqual([404, 'No saved input image']);

    const engines = (await call('3d', '/v1/engines')).json;
    // No engine writes a Gaussian splat, so it is not listed (an imported legacy job's splat still downloads).
    expect(engines.formats).toEqual(['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz']);
    expect(engines.engines.map((engine: { id: string }) => engine.id)).toEqual(['trellis2', 'pixal3d']);
    expect(engines.engines[0]).toMatchObject({ name: 'TRELLIS.2 (4B)', summary: 'PBR materials (colour, roughness, metallic). Multi-view is experimental.', features: { multiview: true, gaussian: false, pbr: true, resolution: true }, resolutions: ['512', '1024', '1024_cascade', '1536_cascade'], default_resolution: '1024_cascade', presets: { Fast: { resolution: '512' }, Standard: { resolution: '1024_cascade' }, High: { resolution: '1536_cascade' } }, available: true, reason: null });
    expect(engines.engines[1]).toMatchObject({ name: 'Pixal3D', summary: 'Pixel-aligned PBR generation. Single-image, 1024 cascade.', features: { multiview: false }, resolutions: ['1024_cascade'], presets: { Standard: { resolution: '1024_cascade' } } });
    expect(engines.engines[0].params).toEqual({
      ss_steps: { label: 'Structure steps', min: 1, max: 50, default: 12, step: 1 },
      ss_cfg: { label: 'Structure guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
      shape_steps: { label: 'Shape steps', min: 1, max: 50, default: 12, step: 1 },
      shape_cfg: { label: 'Shape guidance', min: 0, max: 20, default: 7.5, step: 0.5 },
      tex_steps: { label: 'Texture steps', min: 1, max: 50, default: 12, step: 1 },
      tex_cfg: { label: 'Texture guidance', min: 0, max: 20, default: 1.0, step: 0.5 },
    });
    expect((await call('3d', '/v1/models')).json).toEqual({ data: [{ id: 'TRELLIS.2 (4B)', object: 'model' }, { id: 'Pixal3D', object: 'model' }] });

    // 8 active jobs, then 429.
    const key = server.createKey({ name: 'queue 3d', scopes: ['3d'] }).key;
    const fill = (variations: number): ReturnType<GenServer['call']> => server.call('/v1/assets', { key, port: server.studio['3d'], body: { image_base64: picture, variations, _dev: { duration_s: 2 } } });
    await waitFor(async () => (await call('3d', '/health')).json.engines.trellis2.queued === 0, 30000, 'the 3D queue to drain');
    const ids = [...((await fill(4)).json.ids as string[]), ...((await fill(4)).json.ids as string[])];
    const full = await fill(1);
    expect([full.status, full.json.detail]).toEqual([429, 'The 3D queue is full; wait for a job to finish']);
    const running = await waitJob(server, key, ids[0] as string, { port: server.studio['3d'], until: (job) => job.status === 'running' });
    expect(running.stage).toMatch(/^Starting on GPU \d$|^preparing$|^generating$|^saving$/);
    const busy = await server.call(`/v1/jobs/${ids[0]}`, { key, port: server.studio['3d'], method: 'DELETE' });
    expect([busy.status, busy.json.detail]).toEqual([409, 'Wait for the job to finish before deleting it']);
    await Promise.all(ids.map((id) => server.call(`/v1/jobs/${id}/cancel`, { key, port: server.studio['3d'], method: 'POST' })));
  });

  it('3d: preview with mesh statistics headers, every export format, the asynchronous export flow, thumbnails and the library', async () => {
    const created = await call('3d', '/v1/assets', { body: { image_base64: b64(png(128, 128)), name: 'Lamp' } });
    const id = created.json.id as string;
    expect((await call('3d', `/v1/jobs/${id}/glb`)).status).toBeGreaterThanOrEqual(200);
    await done('3d', id);
    // Preview: a GLB with the mesh statistics in headers the page may read.
    const preview = await call('3d', `/v1/jobs/${id}/preview`, { body: { target_faces: 50000, texture: 'vertex' } });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.headers['content-type']).toBe('model/gltf-binary');
    for (const header of ['x-mesh-faces', 'x-mesh-vertices', 'x-mesh-parts', 'x-mesh-source-faces']) expect(preview.headers, header).toHaveProperty(header);
    expect(preview.headers['access-control-expose-headers']).toBe('X-Mesh-Faces, X-Mesh-Vertices, X-Mesh-Parts, X-Mesh-Source-Faces');
    // A PBR preview never waits for the bake: 202 while it runs.
    const baking = await call('3d', `/v1/jobs/${id}/preview`, { body: { texture: 'pbr', target_faces: 200000, texture_size: 4096 } });
    expect(baking.status).toBe(202);
    expect(Object.keys(baking.json)).toEqual(['status', 'elapsed_seconds', 'message']);
    expect(baking.json.status).toBe('baking');
    expect(baking.json.message).toMatch(/^(Preparing the PBR bake|Waiting for a GPU to become available( \(queue position \d+\))?|GPU \S+ is switching to TRELLIS for this export|GPU \S+ is baking PBR textures)$/);

    // Every format of the legacy FORMATS table is accepted; two answer with the stored files.
    for (const fmt of ['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply']) {
      const exported = await call('3d', `/v1/jobs/${id}/export/${fmt}?filename=My%20Lamp`, { body: { target_faces: 20000 } });
      expect(exported.status, `${fmt}: ${exported.text.slice(0, 200)}`).toBe(200);
      expect(exported.headers['content-disposition'], fmt).toMatch(/^attachment; filename="My Lamp\./);
      expect(exported.headers['access-control-expose-headers']).toBe('Content-Disposition');
    }
    const npz = await call('3d', `/v1/jobs/${id}/export/npz`, { body: {} });
    expect([npz.status, npz.headers['content-type']]).toEqual([200, 'application/x-npz']);
    expect(npz.headers['content-disposition']).toMatch(/^attachment; filename="trellis-[A-Za-z0-9]{8}\.npz"/);
    expect(await detail('3d', `/v1/jobs/${id}/export/gaussian`, {})).toEqual([404, 'This job was generated without a Gaussian splat']);
    expect(await detail('3d', `/v1/jobs/${id}/export/dae`, {})).toEqual([422, 'Unknown export format']);
    expect(await detail('3d', `/v1/jobs/${id}/export/GLB`, {})).toEqual([422, 'Unknown export format']);

    // A PBR export that is not cached runs as an export to poll: 202, Location, Retry-After, the legacy record.
    const queued = await call('3d', `/v1/jobs/${id}/export/fbx?filename=lamp`, { body: { texture: 'pbr', target_faces: 100000, texture_size: 2048 } });
    expect(queued.status, queued.text).toBe(202);
    expect(queued.headers.location).toBe(`/v1/exports/${queued.json.id}`);
    expect(queued.headers['retry-after']).toBe('2');
    expect(queued.json).toEqual({ id: queued.json.id, job_id: id, format: 'fbx', status: 'queued', message: 'Export queued', status_url: `/v1/exports/${queued.json.id}`, download_url: null, created_at: expect.any(Number), updated_at: expect.any(Number) });
    const early = await call('3d', `/v1/exports/${queued.json.id}/download`);
    if (early.status !== 200) expect([early.status, early.json.detail]).toEqual([409, 'Export is not ready for download']);
    const seen = new Set<string>();
    let status = queued;
    for (let attempt = 0; attempt < 300 && !['succeeded', 'failed'].includes(status.json.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await call('3d', `/v1/exports/${queued.json.id}`);
      seen.add(`${status.json.status}: ${status.json.message}`);
      if (status.json.queue) expect(Object.keys(status.json.queue)).toEqual(['request_id', 'state', 'gpu', 'queue_position', 'message']);
    }
    expect(status.json).toMatchObject({ status: 'succeeded', message: 'Export ready to download', download_url: `/v1/exports/${queued.json.id}/download` });
    // Only the legacy statuses and messages were ever shown.
    for (const entry of seen) expect(entry).toMatch(/^(queued: Export queued|running: Preparing export|running: Preparing the PBR bake|(queued|running): Waiting for a GPU to become available( \(queue position \d+\))?|running: GPU \S+ is switching to TRELLIS for this export|running: GPU \S+ is baking PBR textures|succeeded: Export ready to download)$/);
    const download = await call('3d', `/v1/exports/${queued.json.id}/download`);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/^attachment; filename="lamp\./);
    expect(await detail('3d', '/v1/exports/a3d_00000000000000000000', undefined, 'GET')).toEqual([404, 'Unknown export']);
    expect(await detail('3d', `/v1/exports/${id}`, undefined, 'GET')).toEqual([404, 'Unknown export']);

    // Thumbnails: a JPEG under 400 kB, only for a job with a mesh.
    expect(await detail('3d', `/v1/jobs/${id}/thumb`, undefined, 'GET')).toEqual([404, 'No thumbnail yet']);
    const put = (bytes: Buffer): ReturnType<GenServer['call']> => call('3d', `/v1/jobs/${id}/thumb`, { method: 'PUT', body: bytes, headers: { 'content-type': 'image/jpeg' } });
    expect((await put(png(64, 64))).json).toEqual({ saved: true });
    expect((await put(Buffer.alloc(400_001, 1))).json).toEqual({ detail: 'Thumbnail must be a JPEG under 400 KB' });
    expect((await put(Buffer.from('not an image at all, just text'))).json).toEqual({ detail: 'Thumbnail is not a valid image' });
    const thumb = await call('3d', `/v1/jobs/${id}/thumb`);
    expect([thumb.status, thumb.headers['content-type'], thumb.headers['cache-control']]).toEqual([200, 'image/jpeg', 'private, max-age=3600']);
    expect((await call('3d', `/v1/jobs/${id}`)).json).toMatchObject({ has_thumb: true, has_parts: false, has_gaussian: false });

    // The library: newest first, 40 by default, every state, no derived work (bakes, exports, previews).
    const list = (await call('3d', '/v1/jobs?limit=80')).json;
    expect(Object.keys(list)).toEqual(['total', 'jobs']);
    expect(list.jobs.every((job: { engine?: string; glb_url?: string; status: string }) => job.engine !== undefined)).toBe(true);
    expect(list.jobs.map((job: { created_at: number }) => job.created_at)).toEqual([...list.jobs.map((job: { created_at: number }) => job.created_at)].sort((a, b) => b - a));
    expect(list.jobs.some((job: { id: string }) => job.id === queued.json.id)).toBe(false);
    expect(list.total).toBe(list.jobs.length);
    expect((await call('3d', '/v1/jobs')).json.jobs.length).toBeLessThanOrEqual(40);
    // Rename needs a name; an empty one clears it.
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'PATCH', body: {} })).status).toBe(422);
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'PATCH', body: { name: ' Desk lamp ' } })).json.name).toBe('Desk lamp');
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'PATCH', body: { name: '' } })).json.name).toBeNull();
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id });
    expect(await detail('3d', `/v1/jobs/${id}/preview`, {})).toEqual([404, 'Unknown job id']);
  });

  // ---- sound ------------------------------------------------------------------------------------------------

  it('sound: engine selection (MOSS, Stable Audio 3), defaults per engine, the seconds caps and the request limits', async () => {
    const moss = await call('sound', '/v1/sounds', { body: { prompt: '  glass shattering  ', variations: 2, seed: 100 } });
    expect(moss.status).toBe(202);
    expect(Object.keys(moss.json)).toEqual(['id', 'ids', 'status', 'status_url']);
    const sa3 = await call('sound', '/v1/sounds', { body: { prompt: 'door creak', engine: 'sa3', seconds: 30, steps: 0, cfg_scale: null, name: 'Creak', negative_prompt: 'music' } });
    const draft = await call('sound', '/v1/sounds', { body: { prompt: 'rain', steps: 20, cfg_scale: 6.5, window_seconds: 7, normalize: false, seconds: 0.5 } });
    const jobs = await Promise.all([...(moss.json.ids as string[]), sa3.json.id, draft.json.id].map((id: string) => done('sound', id)));
    expect(jobs[0]).toMatchObject({ prompt: 'glass shattering', engine: 'moss', seconds: 5, seed: 100, steps: 40, cfg_scale: 4, negative_prompt: '', normalize: true, name: null, window_seconds: null, status: 'succeeded', audio_url: `/v1/jobs/${jobs[0]!.id}/audio` });
    expect(jobs[1]!.seed).toBe(101);
    expect(jobs[2]).toMatchObject({ engine: 'sa3', seconds: 30, steps: 8, cfg_scale: 1, name: 'Creak', negative_prompt: 'music' });
    expect(jobs[3]).toMatchObject({ engine: 'moss', steps: 20, cfg_scale: 6.5, window_seconds: 7, normalize: false, seconds: 0.5 });
    // The engine decides the model (and so the GPU worker) the job runs on.
    const models = server.app.ctx.db.all<{ id: string; model: string }>("SELECT id, model FROM jobs WHERE kind = 'sound'");
    expect(models.find((row) => row.id === jobs[0]!.id)!.model).toBe('sound');
    expect(models.find((row) => row.id === jobs[2]!.id)!.model).toBe('sound-sa3');
    const post = (body: Record<string, unknown>): Promise<[number, unknown]> => detail('sound', '/v1/sounds', body);
    expect(await post({ prompt: 'boom', engine: 'midi' })).toEqual([422, 'engine must be moss or sa3']);
    // Each engine has its own cap: MOSS 30 s, Stable Audio 3 47 s (the legacy API stopped both at 30 s).
    expect(await post({ prompt: 'boom', seconds: 31 })).toEqual([422, 'Maximum length for MOSS-SoundEffect v2.0 is 30 seconds']);
    const long = await call('sound', '/v1/sounds', { body: { prompt: 'long rumble', engine: 'sa3', seconds: 47 } });
    expect(long.status).toBe(202);
    expect(await done('sound', long.json.id)).toMatchObject({ engine: 'sa3', seconds: 47 });
    for (const body of [{ prompt: 'x' }, { prompt: 'p'.repeat(601) }, { seconds: 0.4 }, { seconds: 30.5 }, { engine: 'sa3', seconds: 47.5 }, { steps: 151 }, { cfg_scale: 0.5 }, { cfg_scale: 12.5 }, { variations: 5 }, { seed: 2 ** 31 }, { window_seconds: 1 }, { window_seconds: 31 }, { negative_prompt: 'n'.repeat(301) }, { name: 'n'.repeat(81) }]) {
      expect((await post({ prompt: 'boom', ...body }))[0], JSON.stringify(body).slice(0, 40)).toBe(422);
    }
    expect((await call('sound', '/v1/models')).json).toEqual({
      data: [
        { id: 'moss', object: 'model', name: 'MOSS-SoundEffect v2.0', available: true, max_seconds: 30, sample_rate: 48000, channels: 1, license: 'Apache-2.0', default_steps: 40, default_cfg_scale: 4 },
        { id: 'sa3', object: 'model', name: 'Stable Audio 3 Small SFX', available: true, max_seconds: 47, sample_rate: 44100, channels: 2, license: 'Stability AI Community License + Gemma Terms', default_steps: 8, default_cfg_scale: 1 },
      ],
    });
    const health = (await server.call('/health', { port: server.studio.sound })).json;
    expect(Object.keys(health)).toEqual(['ok', 'engines', 'model_state', 'error', 'model', 'sample_rate', 'max_seconds', 'dtype', 'queued']);
    expect(health.engines.sa3).toMatchObject({ label: 'Stable Audio 3 Small SFX', steps: 8, cfg_scale: 1, max_seconds: 47, sample_rate: 44100, channels: 2 });
  });

  it('sound: audio in wav, flac, mp3 and ogg with the export options; clip, peaks, naming and delete', async () => {
    const created = await call('sound', '/v1/sounds', { body: { prompt: 'a very long description of a thunderstorm rolling over the hills at night', seconds: 4 } });
    const id = created.json.id as string;
    expect(await detail('sound', `/v1/jobs/${id}/audio`, undefined, 'GET')).toEqual([409, 'This sound is not ready yet']);
    expect(await detail('sound', `/v1/jobs/${id}/peaks`, undefined, 'GET')).toEqual([409, 'This sound is not ready yet']);
    expect(await detail('sound', `/v1/jobs/${id}/clip`, { start: 0, end: 1 })).toEqual([409, 'This sound is not ready yet']);
    const busy = await call('sound', `/v1/jobs/${id}`, { method: 'DELETE' });
    expect([busy.status, busy.json.detail]).toEqual([409, 'Wait for the sound to finish before deleting it']);
    await done('sound', id);
    for (const [format, mime] of [['wav', 'audio/wav'], ['flac', 'audio/flac'], ['mp3', 'audio/mpeg'], ['ogg', 'audio/ogg']] as const) {
      const audio = await call('sound', `/v1/jobs/${id}/audio?format=${format}&sample_rate=22050&channels=mono&normalize=true&gain_db=-3&fade_in=0.1&fade_out=0.2&trim_start=0.5&trim_end=3`);
      expect([audio.status, audio.headers['content-type']], format).toEqual([200, mime]);
      expect(audio.headers['content-disposition']).toMatch(new RegExp(`^attachment; filename="sound-[A-Za-z0-9]{8}\\.${format}"`));
      expect(audio.headers['access-control-expose-headers']).toBe('Content-Disposition');
    }
    // The conversions ran on the CPU worker sound-post, not on the GPU worker sound (which loads a 15 GB model first).
    expect(server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE model = 'sound-post'")!.n).toBeGreaterThanOrEqual(4);
    const inline = await call('sound', `/v1/jobs/${id}/audio?download=false&filename=Storm%3F`);
    expect(inline.headers['content-disposition']).toMatch(/^inline; filename="Storm_\.wav"/);
    expect(await detail('sound', `/v1/jobs/${id}/audio?format=aac`, undefined, 'GET')).toEqual([422, 'Format must be wav, flac, mp3 or ogg']);
    expect((await call('sound', `/v1/jobs/${id}/audio?gain_db=31`)).status).toBe(422);
    expect((await call('sound', `/v1/jobs/${id}/audio?fade_in=11`)).status).toBe(422);

    const peaks = await call('sound', `/v1/jobs/${id}/peaks?points=300`);
    expect(peaks.status).toBe(200);
    expect(Object.keys(peaks.json)).toEqual(['duration', 'peaks']);
    // A cut is a new library item named after the first 60 characters of the name or prompt.
    const cut = await call('sound', `/v1/jobs/${id}/clip`, { body: { start: 0.5, end: 2 } });
    expect(cut.status, cut.text).toBe(201);
    expect(cut.json).toMatchObject({ name: 'a very long description of a thunderstorm rolling over the h (cut)', clip_of: id, clip: { mode: 'keep', start: 0.5, end: 2 }, status: 'succeeded', engine: 'moss', audio_url: `/v1/jobs/${cut.json.id}/audio` });
    await call('sound', `/v1/jobs/${id}`, { method: 'PATCH', body: { name: 'Storm' } });
    const chopped = await call('sound', `/v1/jobs/${id}/clip`, { body: { mode: 'remove', start: 1, end: 2, fade_in: 0.05, fade_out: 0.5 } });
    expect(chopped.json).toMatchObject({ name: 'Storm (chopped)', clip: { mode: 'remove', start: 1, end: 2 } });
    expect((await call('sound', `/v1/jobs/${id}/clip`, { body: { start: 0, end: 1, name: 'Mine' } })).json.name).toBe('Mine');
    expect(await detail('sound', `/v1/jobs/${id}/clip`, { mode: 'reverse', start: 0, end: 1 })).toEqual([422, 'mode must be keep or remove']);
    for (const body of [{ start: -1, end: 1 }, { start: 0, end: 0 }, { start: 0 }, { start: 0, end: 1, fade_out: 11 }, { start: 0, end: 1, name: 'n'.repeat(81) }]) expect((await detail('sound', `/v1/jobs/${id}/clip`, body))[0], JSON.stringify(body).slice(0, 50)).toBe(422);
    // The library lists generations and cuts, newest first, without exports and peaks.
    const list = (await call('sound', '/v1/jobs?limit=120')).json;
    expect(list.jobs.map((job: { id: string }) => job.id)).toEqual(expect.arrayContaining([id, cut.json.id, chopped.json.id]));
    expect(list.jobs.every((job: { engine?: string }) => job.engine !== undefined)).toBe(true);
    expect((await call('sound', `/v1/jobs/${id}`, { method: 'PATCH', body: {} })).status).toBe(422);
    expect((await call('sound', `/v1/jobs/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id });
    expect(await detail('sound', `/v1/jobs/${id}`, undefined, 'GET')).toEqual([404, 'Unknown job id']);
  });

  // ---- video ------------------------------------------------------------------------------------------------

  it('video: text, image, keyframe (first / middle / last frame) and reference modes; what the Easy and Advanced forms send', async () => {
    const post = async (body: Record<string, unknown>): Promise<Record<string, any>> => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const response = await call('video', '/v1/videos', { body: { prompt: 'a fox runs through snow', ...body } });
      expect(response.status, response.text).toBe(202);
      expect(Object.keys(response.json)).toEqual(['id', 'ids', 'status', 'status_url', 'width', 'height', 'num_frames', 'steps', 'mode']);
      const job = (await call('video', `/v1/jobs/${response.json.id}`)).json;
      await Promise.all((response.json.ids as string[]).map((id) => call('video', `/v1/jobs/${id}/cancel`, { method: 'POST' })));
      return { ...response.json, job };
    };
    const landscape = b64(png(640, 480));
    const portrait = `data:image/png;base64,${b64(png(480, 832))}`;
    // Easy: {seconds, quality, resolution: "480p", aspect: "auto"} and the picture as `image`.
    expect(await post({ seconds: 3, quality: 'fast', resolution: '480p', aspect: 'auto' })).toMatchObject({ mode: 'text', width: 832, height: 480, num_frames: 49, steps: 4 });
    const easy = await post({ seconds: 5, quality: 'quality', resolution: '480p', aspect: 'auto', image: portrait });
    expect(easy).toMatchObject({ mode: 'image', width: 480, height: 832, num_frames: 81, steps: 8 });
    expect(easy.job).toMatchObject({ aspect: '9:16', resolution: '480p', fps: 16, seconds: 5.06, quality: 'quality', guidance: 1, conditioning_scale: 1, negative_prompt: '', model: 'Wan 2.2 VACE-Fun A14B', name: null });
    expect(easy.job.inputs).toEqual([{ kind: 'keyframe', frame: 0, url: `/v1/jobs/${easy.id}/inputs/keyframe-0.png` }]);
    expect(easy.job.seed).toBeLessThan(2 ** 31);
    // Advanced: resolution, quality, aspect, seconds, variations, guidance, conditioning_scale, negative_prompt, steps, seed.
    const advanced = await post({ resolution: '720p', quality: 'fast', aspect: '4:3', seconds: 2.6, variations: 2, guidance: 3.5, conditioning_scale: 1.5, negative_prompt: ' blurry ', steps: 6, seed: 11 });
    expect(advanced).toMatchObject({ mode: 'text', width: 1088, height: 816, num_frames: 41, steps: 6 });
    expect(advanced.ids).toHaveLength(2);
    expect(advanced.job).toMatchObject({ seed: 11, guidance: 3.5, conditioning_scale: 1.5, negative_prompt: 'blurry', quality: 'fast', seconds: 2.56 });
    expect((await call('video', `/v1/jobs/${advanced.ids[1]}`)).json.seed).toBe(12);
    // Keyframes: the page sends start / middle / end; first and last frame alone is start + end.
    const keyed = await post({ resolution: '480p', aspect: 'auto', keyframes: [{ image: landscape, position: 'start' }, { image: landscape, position: 'middle' }, { image: landscape, position: 'end' }] });
    expect(keyed).toMatchObject({ mode: 'keyframes', width: 720, height: 544, num_frames: 81 });
    expect(keyed.job.inputs.map((input: { frame: number }) => input.frame)).toEqual([0, 40, 80]);
    expect((await post({ keyframes: [{ image: landscape, position: 'first' }, { image: landscape, position: 'last' }], seconds: 2 })).job.inputs.map((input: { frame: number }) => input.frame)).toEqual([0, 32]);
    // One keyframe that is not the first frame is still "keyframes"; one at the start is "image".
    expect(await post({ keyframes: [{ image: landscape, position: 'end' }] })).toMatchObject({ mode: 'keyframes' });
    expect(await post({ keyframes: [{ image: landscape }] })).toMatchObject({ mode: 'image' });
    // `image` is keyframe 1; two keyframes on one frame: the later one is used.
    const same = await post({ image: landscape, keyframes: [{ image: landscape, position: 0 }, { image: landscape, position: '0.5' }] });
    expect(same.job.inputs).toEqual([{ kind: 'keyframe', frame: 0, url: `/v1/jobs/${same.id}/inputs/keyframe-1.png` }, { kind: 'keyframe', frame: 40, url: `/v1/jobs/${same.id}/inputs/keyframe-2.png` }]);
    // References: subject / object / scene; the scene decides the automatic aspect, a subject does not.
    const references = await post({ references: [{ image: portrait, role: 'scene' }, { image: landscape }, { image: landscape, role: 'object' }] });
    expect(references).toMatchObject({ mode: 'references', width: 480, height: 832 });
    expect(references.job.inputs.map((input: { kind: string; url: string }) => [input.kind, input.url.split('/').pop()])).toEqual([['scene', 'reference-0-scene.png'], ['subject', 'reference-1-subject.png'], ['object', 'reference-2-object.png']]);
    expect(await post({ references: [{ image: portrait }] })).toMatchObject({ mode: 'references', width: 832, height: 480 });
    expect(await post({ image: landscape, references: [{ image: landscape }] })).toMatchObject({ mode: 'keyframes+references' });
    // 480p and 720p sizes of every aspect.
    for (const [resolution, sizes] of Object.entries({ '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [640, 640], '4:3': [720, 544], '3:4': [544, 720] }, '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960], '4:3': [1088, 816], '3:4': [816, 1088] } })) {
      for (const [aspect, [width, height]] of Object.entries(sizes)) expect(await post({ resolution, aspect, seconds: 1 }), `${resolution} ${aspect}`).toMatchObject({ width, height, num_frames: 17 });
    }
    expect((await call('video', '/v1/models')).json.data[0]).toEqual({ id: 'wan2.2-vace-fun-a14b', object: 'model', name: 'Wan 2.2 VACE-Fun A14B', license: 'Apache-2.0', fps: 16, max_seconds: 5, resolutions: { '480p': { '16:9': [832, 480], '9:16': [480, 832], '1:1': [640, 640], '4:3': [720, 544], '3:4': [544, 720] }, '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [960, 960], '4:3': [1088, 816], '3:4': [816, 1088] } }, quality_steps: { fast: 4, quality: 8 }, modes: ['text', 'image', 'keyframes', 'references'], notes: 'Lightning 4-step distillation fused in; weights stored fp8, computed fp16 on V100.' });
  });

  it('video: every limit of VideoRequest and the picture checks, with the legacy sentences', async () => {
    const picture = b64(png(64, 64));
    const post = (body: Record<string, unknown>): Promise<[number, unknown]> => detail('video', '/v1/videos', { prompt: 'go on', ...body });
    for (const body of [{ prompt: 'x' }, { prompt: 'p'.repeat(2001) }, { negative_prompt: 'n'.repeat(601) }, { seconds: 0.9 }, { seconds: 5.1 }, { resolution: '1080p' }, { aspect: '21:9' }, { quality: 'best' }, { steps: 1 }, { steps: 31 }, { steps: 0 }, { guidance: 0.5 }, { guidance: 8.5 }, { conditioning_scale: 2.1 }, { seed: 2 ** 31 }, { variations: 5 }, { name: 'n'.repeat(81) }, { keyframes: Array.from({ length: 6 }, () => ({ image: picture })) }, { references: Array.from({ length: 4 }, () => ({ image: picture })) }, { references: [{ image: picture, role: 'villain' }] }]) {
      expect((await post(body))[0], JSON.stringify(body).slice(0, 50)).toBe(422);
    }
    expect(await post({ image: b64(png(32, 128)) })).toEqual([422, 'Keyframe 1 is too small (min 64 px)']);
    expect(await post({ image: picture, keyframes: [{ image: picture }, { image: '%%%' }] })).toEqual([422, 'Keyframe 3 is not valid base64']);
    expect(await post({ keyframes: [{ image: b64(Buffer.from('this is plainly not an image file')) }] })).toEqual([422, 'Keyframe 1 is not a readable image']);
    expect(await post({ references: [{ image: picture }, { image: b64(png(128, 48)) }] })).toEqual([422, 'Reference 2 is too small (min 64 px)']);
    expect(await post({ keyframes: [{ image: picture, position: 'sideways' }] })).toEqual([422, 'Keyframe position must be start, middle, end or a number 0-1']);
    expect(await post({ keyframes: [{ image: picture, position: 1.2 }] })).toEqual([422, 'Keyframe position must be between 0 and 1']);
    expect(await post({ image: b64(Buffer.concat([png(), Buffer.alloc(13 * 1024 * 1024)])) })).toEqual([413, 'Keyframe 1 is larger than 12 MB']);
  });

  it('video: progress stage names, files, last-frame, and cancel as video_api.py (failed, stage cancelled, error Cancelled)', async () => {
    // The video model is not loaded: the first job waits for a GPU, the model loads on the pair, then the worker's stages.
    await waitFor(() => !server.pool.scheduler.snapshot().replicas.some((replica) => replica.model === 'video'), 20000, 'the video model to leave the GPUs');
    const created = await call('video', '/v1/videos', { body: { prompt: 'a lantern sways', seconds: 2, name: 'Lantern: night/1', image: b64(png(832, 480)), _dev: { duration_s: 1.5, steps: 6, stages: ['preparing', 'denoising step 1 of 4', 'encoding video'] } } });
    const id = created.json.id as string;
    const stages: string[] = [];
    const job = await waitJob(server, keys.video, id, {
      port: server.studio.video,
      timeoutMs: 40000,
      until: (current) => {
        if (stages.at(-1) !== `${current.status}: ${current.stage}`) stages.push(`${current.status}: ${current.stage}`);
        return ['succeeded', 'failed'].includes(current.status);
      },
    });
    expect(stages).toContain('queued: Loading the video model on GPUs 2 + 1 (first job after idle: ~1-2 min)');
    for (const stage of stages) expect(stage).toMatch(/^(queued: Waiting for a GPU( · position \d+)?|queued: Loading the video model on GPUs? [\d+ ]+\(first job after idle: ~1-2 min\)|running: (Starting|preparing|denoising step \d+ of \d+|encoding video|step \d+ of \d+)|succeeded: complete)$/);
    expect(stages.at(-1)).toBe('succeeded: complete');
    expect(job).toMatchObject({ status: 'succeeded', stage: 'complete', progress: 1, mode: 'image', num_frames: 33, seconds: 2.06, name: 'Lantern: night/1', video_url: `/v1/jobs/${id}/video`, poster_url: `/v1/jobs/${id}/poster`, last_frame_url: `/v1/jobs/${id}/last-frame` });
    for (const key of ['assigned_gpu', 'started_at', 'frames', 'duration', 'elapsed_seconds', 'peak_vram_mib', 'finished_at', 'total_seconds', 'error', 'inputs']) expect(job, key).toHaveProperty(key);
    const mp4 = await call('video', `/v1/jobs/${id}/video`);
    expect([mp4.status, mp4.headers['content-type']]).toEqual([200, 'video/mp4']);
    expect(mp4.headers['content-disposition']).toMatch(/^inline; filename="Lantern_ night_1\.mp4"/);
    expect((await call('video', `/v1/jobs/${id}/video?download=true`)).headers['content-disposition']).toMatch(/^attachment; filename="Lantern_ night_1\.mp4"/);
    // The final frame, lossless: sent back as `image` it continues the shot.
    const last = await call('video', `/v1/jobs/${id}/last-frame`);
    expect([last.status, last.headers['content-type']]).toEqual([200, 'image/png']);
    expect((await call('video', `/v1/jobs/${id}/poster`)).headers['content-type']).toBe('image/jpeg');
    expect((await call('video', `/v1/jobs/${id}/inputs/keyframe-0.png`)).status).toBe(200);
    expect(await detail('video', `/v1/jobs/${id}/inputs/keyframe-9.png`, undefined, 'GET')).toEqual([404, 'Unknown input']);
    expect(await detail('video', `/v1/jobs/${id}/cancel`, undefined)).toEqual([409, 'Only queued or running jobs can be cancelled']);

    // Cancel: a queued job and a running one. The legacy page polls until `succeeded` or `failed`.
    const pair = await call('video', '/v1/videos', { body: { prompt: 'two to cancel', variations: 2, _dev: { duration_s: 8, steps: 40 } } });
    const [running, waiting] = pair.json.ids as [string, string];
    await waitJob(server, keys.video, running, { port: server.studio.video, until: (current) => current.status === 'running' });
    expect(await detail('video', `/v1/jobs/${running}/video`, undefined, 'GET')).toEqual([409, 'This video is not ready yet']);
    expect(await detail('video', `/v1/jobs/${running}/poster`, undefined, 'GET')).toEqual([404, 'No poster frame']);
    expect(await detail('video', `/v1/jobs/${running}/last-frame`, undefined, 'GET')).toEqual([404, 'No final frame']);
    expect(await detail('video', `/v1/jobs/${running}`, undefined, 'DELETE')).toEqual([409, 'Wait for the video to finish before deleting it']);
    for (const target of [waiting, running]) {
      const cancelled = await call('video', `/v1/jobs/${target}/cancel`, { method: 'POST' });
      expect(cancelled.status).toBe(200);
      expect(cancelled.json).toMatchObject({ id: target, status: 'failed', stage: 'cancelled', error: 'Cancelled' });
      expect(cancelled.json).not.toHaveProperty('video_url');
    }
    // The unified surface names the state for what it is.
    expect((await server.call(`/v1/jobs/${running}`, { key: keys.video })).json).toMatchObject({ state: 'cancelled', error: null });
    // The GPUs are free for the next job at once.
    const next = await call('video', '/v1/videos', { body: { prompt: 'after the cancel', seconds: 1 } });
    expect((await done('video', next.json.id)).status).toBe('succeeded');
    const list = (await call('video', '/v1/jobs?limit=120')).json;
    expect(list.jobs.find((entry: { id: string }) => entry.id === running)).toMatchObject({ status: 'failed', stage: 'cancelled' });
    expect((await call('video', `/v1/jobs/${running}`, { method: 'PATCH', body: { name: 'Stopped' } })).json.name).toBe('Stopped');
    expect((await call('video', `/v1/jobs/${running}`, { method: 'DELETE' })).json).toEqual({ deleted: running });
    const health = (await server.call('/health', { port: server.studio.video })).json;
    expect(Object.keys(health)).toEqual(['ok', 'model', 'model_state', 'install', 'loaded_on_gpu', 'worker', 'queue_available', 'queue', 'active_jobs']);
  });

  // ---- voice ------------------------------------------------------------------------------------------------

  it('voice: /v1/audio/speech is the OpenAI call (formats, errors, stream_format) and /v1/audio/voices lists the voices', async () => {
    const speak = (body: Record<string, unknown>): ReturnType<GenServer['call']> => server.call('/v1/audio/speech', { key: all, body });
    for (const [format, mime] of [[undefined, 'audio/mpeg'], ['mp3', 'audio/mpeg'], ['opus', 'audio/opus'], ['aac', 'audio/aac'], ['flac', 'audio/flac'], ['wav', 'audio/wav'], ['pcm', 'audio/pcm']] as const) {
      const response = await speak({ model: 'gpt-4o-mini-tts', input: 'Hello there.', voice: 'alloy', ...(format ? { response_format: format } : {}), speed: 1.25, instructions: 'calmly', stream_format: 'audio' });
      expect([response.status, response.headers['content-type']], String(format)).toEqual([200, mime]);
      expect(response.headers['x-moonpie-job']).toMatch(/^tts_/);
      expect(response.raw.length).toBeGreaterThan(0);
    }
    // Errors are OpenAI's shape, 400 with the parameter named.
    const cases: [Record<string, unknown>, string][] = [
      [{ input: 'x', response_format: 'midi' }, 'response_format'],
      [{ input: '' }, 'input'],
      [{}, 'input'],
      [{ input: 'x'.repeat(4097) }, 'input'],
      [{ input: 'x', speed: 5 }, 'speed'],
      [{ input: 'x', voice: 7 }, 'voice'],
      [{ input: 'x', stream_format: 'chunks' }, 'stream_format'],
    ];
    for (const [body, param] of cases) {
      const response = await speak(body);
      expect(response.status, JSON.stringify(body).slice(0, 40)).toBe(400);
      expect(response.json.error).toMatchObject({ type: 'invalid_request_error', param });
      expect(typeof response.json.error.message).toBe('string');
    }
    // stream_format "sse": OpenAI's audio events, ending with speech.audio.done (test/generators/speech-pro.test.ts).
    const streamed = await speak({ input: 'x', stream_format: 'sse' });
    expect([streamed.status, streamed.headers['content-type']]).toEqual([200, 'text/event-stream']);
    expect(streamed.text).toContain('event: speech.audio.delta');
    expect(streamed.text).toContain('event: speech.audio.done');
    expect((await server.call('/v1/audio/speech', { body: { input: 'x' } })).status).toBe(401);
    expect((await server.call('/v1/audio/speech', { key: keys.images, body: { input: 'x' } })).status).toBe(403);
    // Voices: from the running voice process; cached for when none is up.
    const voices = await server.call('/v1/audio/voices', { key: all });
    expect(voices.status).toBe(200);
    expect(voices.json).toMatchObject({ object: 'list', default: 'af_heart', response_formats: ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] });
    expect(voices.json.openai).toMatchObject({ alloy: 'af_alloy', echo: 'am_echo', fable: 'bm_fable', onyx: 'am_onyx', nova: 'af_nova', shimmer: 'af_sky' });
    expect(voices.json.data.find((voice: { id: string }) => voice.id === 'af_heart')).toMatchObject({ object: 'voice', name: 'Heart', language: 'English (US)', gender: 'female' });
    expect(voices.json.data.find((voice: { id: string }) => voice.id === 'alloy')).toEqual({ object: 'voice', id: 'alloy', name: 'Alloy', alias_of: 'af_alloy', type: 'builtin', engine: 'kokoro' });
    expect((await server.call('/v1/audio/voices', { key: keys.sound })).status).toBe(403);
  });

  // ---- route declarations and accounting ------------------------------------------------------------------

  it('auth: every generator route declares its rule to the registry: one scope per kind, any generator scope on the shared job surface', async () => {
    const routes = server.app.ctx.routes.list();
    const unified = routes.filter((route) => route.profiles.includes('public-api') && /^\/v1\/(images|assets|sounds|videos|audio|jobs|exports|engines|avatars)/.test(route.path));
    expect(unified.filter((route) => route.auth === 'public').map((route) => `${route.method} ${route.path}`)).toEqual([]);
    // One job surface serves six scopes: any one of them opens it, and the handler narrows to the kinds it covers.
    // (Translate is on it too, opened by voice or sound: generators/translate.ts.)
    const shared = unified.filter((route) => typeof route.auth === 'object' && 'anyScope' in route.auth).map((route) => `${route.method} ${route.path}`);
    expect(shared.sort()).toEqual(['DELETE /v1/jobs/:id', 'GET /v1/jobs', 'GET /v1/jobs/:id', 'GET /v1/jobs/:id/events', 'GET /v1/jobs/:id/files/*', 'GET /v1/jobs/:id/result', 'GET /v1/jobs/:id/thumb', 'GET /v1/jobs/:id/translate', 'PATCH /v1/jobs/:id', 'POST /v1/jobs/:id/callback/redeliver', 'POST /v1/jobs/:id/cancel', 'POST /v1/jobs/:id/rerun', 'POST /v1/jobs/:id/translate', 'POST /v1/jobs/:id/translate/preview', 'POST /v1/jobs/bulk-delete', 'POST /v1/jobs/bulk-download', 'POST /v1/jobs/bulk-update']);
    // The media library's bulk routes and webhook redelivery serve the media kinds; the core job routes training runs too.
    const media = ['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render'];
    for (const route of unified.filter((entry) => typeof entry.auth === 'object' && 'anyScope' in entry.auth)) {
      // Translate serves clips (voice) and songs (sound) only.
      const scopes = /\/translate/.test(route.path) ? ['voice', 'sound'] : /bulk-|callback/.test(route.path) ? media : [...media, 'training'];
      expect(route.auth, `${route.method} ${route.path}`).toEqual({ anyScope: scopes });
    }
    const expected: [RegExp, string][] = [[/^\/v1\/images/, 'images'], [/^\/v1\/(assets|engines|exports)/, '3d'], [/^\/v1\/jobs\/:id\/(glb|geometry|preview|export|segment|parts|thumb|input\/)/, '3d'], [/^\/v1\/sounds|^\/v1\/jobs\/:id\/(audio|clip|peaks)/, 'sound'], [/^\/v1\/videos|^\/v1\/jobs\/:id\/(video|poster|last-frame|inputs\/|extend$|sequence$|foley)/, 'video'], [/^\/v1\/audio/, 'voice'], [/^\/v1\/avatars/, 'avatar']];
    for (const route of unified.filter((entry) => !(typeof entry.auth === 'object' && 'anyScope' in entry.auth))) {
      const scope = expected.find(([pattern]) => pattern.test(route.path))?.[1];
      expect(route.auth, `${route.method} ${route.path}`).toEqual({ scope });
    }
    expect(unified.length).toBeGreaterThan(50);
    // Behaviour is what it was: no key 401, a key without the scope 403 naming it, the owner's scope 2xx.
    for (const [path, scope, own] of [['/v1/images', 'images', keys.images], ['/v1/engines', '3d', keys['3d']], ['/v1/audio/voices', 'voice', all]] as const) {
      const none = await server.call(path, { port: server.publicPort });
      expect([none.status, none.json.error.code], path).toEqual([401, 'unauthorized']);
      const wrong = await server.call(path, { port: server.publicPort, key: keys.video });
      expect([wrong.status, wrong.json.error.code, wrong.json.error.message], path).toEqual([403, 'scope_denied', `this API key does not have the ${scope} scope`]);
      expect((await server.call(path, { port: server.publicPort, key: own })).status, path).toBe(200);
    }
    // The shared surface: any generator scope opens it, and shows only jobs of the kinds the key may use.
    expect((await server.call('/v1/jobs', { port: server.publicPort })).status).toBe(401);
    const soundJobs = (await server.call('/v1/jobs', { port: server.publicPort, key: keys.sound })).json.jobs as { kind: string }[];
    expect(soundJobs.length).toBeGreaterThan(0);
    expect(soundJobs.every((job) => job.kind === 'sound')).toBe(true);
    const llmOnly = server.createKey({ name: 'llm only', scopes: ['llm'] }).key;
    expect((await server.call('/v1/jobs', { port: server.publicPort, key: llmOnly })).status).toBe(403);
    // The studio adapters declare their studio's scope too, and answer every refusal in FastAPI's shape (`renderError`).
    const studioRoutes = routes.filter((route) => route.profiles.some((profile) => String(profile).startsWith('studio:')) && route.path.startsWith('/v1/'));
    expect(studioRoutes.length).toBeGreaterThan(20);
    expect(studioRoutes.filter((route) => route.auth === 'public' || !route.renderError).map((route) => `${route.method} ${route.path}`)).toEqual([]);
    expect((await server.call('/v1/jobs', { port: server.studio.sound })).json).toEqual({ detail: 'Missing or invalid bearer token' });
  });

  it('usage: every job writes a usage event in the units the monitor counts, including what the legacy stack never recorded', async () => {
    const key = server.createKey({ name: 'usage' });
    const mine = (path: string, body: unknown): ReturnType<GenServer['call']> => server.call(path, { key: key.key, body });
    const picture = b64(png(128, 128));
    const images = await mine('/v1/images/generations', { prompt: 'two pictures', variations: 2 });
    const failed = await mine('/v1/images/generations', { prompt: 'this one fails', _dev: { fail: 'error' } });
    const asset = await mine('/v1/assets', { image_base64: picture });
    const pixal = await mine('/v1/assets', { image_base64: picture, engine: 'pixal3d' });
    const sound = await mine('/v1/sounds', { prompt: 'a short beep', seconds: 2 });
    const video = await mine('/v1/videos', { prompt: 'a short clip', seconds: 2 });
    const wait = (id: string): ReturnType<typeof waitJob> => waitJob(server, key.key, id, { timeoutMs: 60000 });
    const finished = await Promise.all([...(images.json.ids as string[]), failed.json.id, asset.json.id, pixal.json.id, sound.json.id, video.json.id].map((id: string) => wait(id)));
    expect(finished.map((job) => job.state)).toEqual(['succeeded', 'succeeded', 'failed', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    const cutout = await server.call(`/v1/images/${images.json.id}/cutout`, { key: key.key, method: 'POST' });
    expect(cutout.status, cutout.text).toBe(201);
    expect((await mine('/v1/audio/speech', { input: 'Count me.' })).status).toBe(200);
    // Derived work: a thumbnail (not usage), a plain export and a PBR export with its bake (usage, but not assets).
    expect((await server.call(`/v1/images/${images.json.id}/thumb`, { key: key.key })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${asset.json.id}/export/obj`, { key: key.key, method: 'POST', body: {} })).status).toBe(200);
    const exported = await server.call(`/v1/jobs/${asset.json.id}/export/glb`, { key: key.key, method: 'POST', body: { texture: 'pbr', target_faces: 100000, texture_size: 1024 } });
    expect(exported.status, exported.text).toBe(202);
    await waitFor(async () => (await server.call(`/v1/exports/${exported.json.id}`, { key: key.key })).json.status === 'succeeded', 30000, 'the PBR export');
    await waitFor(() => server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE key_id = ? AND state IN ('queued','loading','running')", key.api_key.id)!.n === 0, 30000, 'the pre-bakes to end');

    const rows = server.app.ctx.db.all<{ kind: string; model: string; op: string | null; jobs: number; units: number; failed: number }>(
      "SELECT u.kind, u.model, json_extract(j.params, '$.meta.logical_op') AS op, u.jobs, u.units, u.failed FROM usage_events u LEFT JOIN jobs j ON j.id = u.request_id WHERE u.key_id = ? ORDER BY u.id",
      key.api_key.id,
    );
    const count = (kind: string, op: string, where: (row: (typeof rows)[number]) => boolean = () => true): number => rows.filter((row) => row.kind === kind && row.op === op && where(row)).length;
    // One event per job: pictures count 1 each, a failure counts as failed with no units.
    expect(rows.filter((row) => row.kind === 'image' && row.op === 'generate').map((row) => [row.jobs, row.units, row.failed])).toEqual([[1, 1, 0], [1, 1, 0], [1, 0, 1]]);
    expect(count('cutout', 'cutout', (row) => row.jobs === 1 && row.units === 1 && row.model === 'cutout')).toBe(1);
    expect(count('3d', 'generate', (row) => row.jobs === 1 && row.units === 1)).toBe(1);
    // Pixal3D runs were never recorded by the legacy Studio.
    expect(count('3d', 'generate_pixal', (row) => row.jobs === 1 && row.units === 1)).toBe(1);
    // Seconds of audio and of footage.
    expect(rows.find((row) => row.kind === 'sound')).toMatchObject({ jobs: 1, units: 2, failed: 0, model: 'sound' });
    expect(rows.find((row) => row.kind === 'video')).toMatchObject({ jobs: 1, units: 2.06, failed: 0, model: 'video' });
    expect(rows.find((row) => row.kind === 'voice')).toMatchObject({ jobs: 1, failed: 0, model: 'voice' });
    // Exports and bakes: recorded, without counting as an asset or against the daily job quota.
    expect(count('3d', 'export', (row) => row.jobs === 0 && row.units === 0 && row.model === '3d-post')).toBe(2);
    expect(count('3d', 'bake', (row) => row.jobs === 0 && row.model === '3d')).toBeGreaterThanOrEqual(1);
    expect(rows.some((row) => row.op === 'thumb' || row.op === 'preview')).toBe(false);
    expect(server.app.ctx.usage.dayJobs(key.api_key.id)).toBe(9);
    // What the monitor's usage table makes of it.
    const report = usageReport(server.app.ctx.db, '1h', 'key', Date.now() / 1000).rows.find((row) => row.id === key.api_key.id)!;
    expect(report.totals).toMatchObject({ images: 2, cutouts: 1, assets_3d: 2, sounds: 1, videos: 1, video_seconds: 2.06, speech: 1, failed: 1, jobs: 9 });
    expect(report.totals.generation_seconds).toBeGreaterThan(0);
  });
});

describe('conformance: rules that need their own machine', () => {
  it('video RAM gate: a job that waits for host RAM says so in the legacy words', async () => {
    const video = fakeModel({ kind: 'video', eligible: [2, 1], vram_mb: 30000, files: [{ name: 'video.mp4' }, { name: 'poster.jpg' }, { name: 'last.png' }], duration_s: 0.3, extra: { host_ram_mb: 62000, gpus_per_replica: 2, pairs: [[2, 1]], solo_after_s: 3, max_replicas: 1 } });
    const server = await startGenServer({ models: { video } });
    try {
      const key = server.createKey({ name: 'video', scopes: ['video'] }).key;
      server.probe.hostRamMb = 40000;
      const created = await server.call('/v1/videos', { key, port: server.studio.video, body: { prompt: 'waits for memory' } });
      expect(created.status, created.text).toBe(202);
      await waitFor(async () => /^Host RAM/.test((await server.call(`/v1/jobs/${created.json.id}`, { key, port: server.studio.video })).json.stage), 10000, 'the RAM gate to show');
      const waiting = (await server.call(`/v1/jobs/${created.json.id}`, { key, port: server.studio.video })).json;
      expect(waiting).toMatchObject({ status: 'queued', stage: 'Host RAM: only 40000 MiB available; the video worker needs 62000 MiB' });
      // The legacy pool failed the job; here it runs as soon as the memory is there.
      server.probe.hostRamMb = 200000;
      expect((await waitJob(server, key, created.json.id, { port: server.studio.video, timeoutMs: 30000 })).status).toBe('succeeded');
    } finally {
      await server.close();
    }
  });

  it('3d GPU 3 rule: a PBR bake over the budget is not run on GPU 3; a small one is', { timeout: 90_000 }, async () => {
    // The rule as the pool reads it from the 3D worker's manifest (`gpu3_pbr_budget`): over 125000, never GPU 3.
    const rule = { ops: { bake: { gpu: { rules: [{ over: 125000, exclude_gpus: [3] }] } } } };
    const threeD = (eligible: number[]): Record<string, unknown> => fakeModel({ kind: '3d', home: [3], eligible, vram_mb: 22000, files: [{ name: 'mesh.npz' }, { name: 'voxels.t2vox.pt' }], duration_s: 0.2, extra: rule });
    const post = machineModels()['3d-post'];
    const server = await startGenServer({ models: { '3d': threeD([3, 1]), '3d-post': post } });
    try {
      const api = server.generators.api!;
      const pool = server.pool.scheduler;
      // cost = faces * (texture_size / 4096)^2; at most 125000 may use GPU 3.
      expect(api.bakeCost(500_000, 4096)).toBe(500_000);
      expect(api.bakeCost(500_000, 2048)).toBe(125_000);
      expect(pool.constraintFor('3d', 'bake', api.bakeCost(100_000, 4096))).toBeUndefined();
      expect(pool.constraintFor('3d', 'bake', api.bakeCost(500_000, 2048))).toBeUndefined();
      expect(pool.constraintFor('3d', 'bake', api.bakeCost(500_001, 2048))).toMatchObject({ exclude_gpus: [3] });
      expect(pool.constraintFor('3d', 'bake', api.bakeCost(500_000, 4096))).toMatchObject({ exclude_gpus: [3] });
      expect(pool.constraintFor('3d', 'generate', 1e9)).toBeUndefined();
      const key = server.createKey({ name: '3d', scopes: ['3d'] }).key;
      const call = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key, port: server.studio['3d'], ...options });
      const created = await call('/v1/assets', { body: { image_base64: b64(png(64, 64)) } });
      expect((await waitJob(server, key, created.json.id, { port: server.studio['3d'], timeoutMs: 30000 })).assigned_gpu).toBe(3);
      const bakes = (): { state: string; gpu: number | null; key: string; cost: number }[] =>
        server.app.ctx.db.all("SELECT state, gpu, json_extract(params, '$.meta.cache_key') AS key, json_extract(params, '$.meta.gpu_cost') AS cost FROM jobs WHERE json_extract(params, '$.meta.logical_op') = 'bake' ORDER BY created_at");
      // The bakes the Studio asks for first (100000 faces at 2048 and 4096) are inside the budget and run on GPU 3.
      expect((await call(`/v1/jobs/${created.json.id}/preview`, { body: { texture: 'pbr', target_faces: 100000, texture_size: 2048 } })).status).toBe(202);
      expect((await call(`/v1/jobs/${created.json.id}/export/glb`, { body: { texture: 'pbr', target_faces: 100000, texture_size: 4096 } })).status).toBe(202);
      await waitFor(() => bakes().filter((bake) => bake.state === 'succeeded').length === 2, 30000, 'the small bakes');
      expect(bakes().map((bake) => [bake.key, bake.cost, bake.gpu])).toEqual([['pbr-100000-2048-1', 25000, 3], ['pbr-100000-4096-1', 100000, 3]]);
      // A 500k-face, 4096 px bake is over it: the pool gives it a replica on another GPU (GPU 1), never GPU 3.
      const big = await call(`/v1/jobs/${created.json.id}/export/glb`, { body: { texture: 'pbr', target_faces: 500000, texture_size: 4096 } });
      expect(big.status, big.text).toBe(202);
      await waitFor(async () => (await call(`/v1/exports/${big.json.id}`)).json.status === 'succeeded', 40000, 'the big export');
      expect(bakes().find((bake) => bake.key === 'pbr-500000-4096-1')).toEqual({ state: 'succeeded', gpu: 1, key: 'pbr-500000-4096-1', cost: 500000 });
    } finally {
      await server.close();
    }
    // With GPU 3 as the only place for the 3D model, the big bake waits (it is never run there) and says why.
    const only = await startGenServer({ models: { '3d': threeD([3]), '3d-post': post } });
    try {
      const key = only.createKey({ name: '3d', scopes: ['3d'] }).key;
      const call = (path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => only.call(path, { key, port: only.studio['3d'], ...options });
      const created = await call('/v1/assets', { body: { image_base64: b64(png(64, 64)) } });
      await waitJob(only, key, created.json.id, { port: only.studio['3d'], timeoutMs: 30000 });
      const big = await call(`/v1/jobs/${created.json.id}/export/glb`, { body: { texture: 'pbr', target_faces: 500000, texture_size: 4096 } });
      expect(big.status, big.text).toBe(202);
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const bake = only.app.ctx.db.get<{ id: string; state: string; gpu: number | null }>("SELECT id, state, gpu FROM jobs WHERE json_extract(params, '$.meta.logical_op') = 'bake'")!;
      expect(bake).toMatchObject({ state: 'queued', gpu: null });
      expect((await only.call(`/v1/jobs/${bake.id}`, { key })).json.waiting_reason).toMatch(/GPU 3/);
      expect(['queued', 'running']).toContain((await call(`/v1/exports/${big.json.id}`)).json.status);
      expect(existsSync(join(only.home, 'outputs', '3d', created.json.id, 'mesh.npz'))).toBe(true);
    } finally {
      await only.close();
    }
  });

  it('voice: speech uses the avatar\'s voice process while the avatar is on, instead of loading a second copy', async () => {
    const models = machineModels();
    const server = await startGenServer({ models: { avatar: models.avatar, voice: models.voice } });
    try {
      const key = server.createKey({ name: 'voice', scopes: ['voice', 'avatar'] }).key;
      // Off: the fallback list, no model is loaded just to list voices.
      const offline = (await server.call('/v1/audio/voices', { key })).json;
      expect(offline.source).toBe('builtin');
      expect(offline.data.filter((voice: { alias_of?: string }) => !voice.alias_of)).toHaveLength(36);
      expect(server.pool.scheduler.snapshot().replicas).toEqual([]);
      await server.call('/avatar/api/power', { key, body: { on: true } });
      await waitFor(async () => (await server.call('/avatar/api/state', { key })).json.power.state === 'on', 15000, 'the avatar to switch on');
      const spoken = await server.call('/v1/audio/speech', { key, body: { input: 'Through the avatar.' } });
      expect(spoken.status, spoken.text).toBe(200);
      const job = server.app.ctx.db.get<{ model: string; replica: string; worker: string }>("SELECT model, replica, json_extract(params, '$.meta.worker') AS worker FROM jobs WHERE id = ?", spoken.headers['x-moonpie-job'] as string)!;
      expect(job).toMatchObject({ model: 'avatar', worker: 'voice' });
      expect(server.pool.scheduler.snapshot().replicas.map((replica) => replica.model)).toEqual(['avatar']);
      // It is still accounted as voice.
      expect(server.app.ctx.db.get<{ kind: string; model: string }>("SELECT kind, model FROM usage_events WHERE kind = 'voice'")).toEqual({ kind: 'voice', model: 'voice' });
      // The voice list now comes from the worker and is remembered.
      expect((await server.call('/v1/audio/voices', { key })).json.data.filter((voice: { alias_of?: string }) => !voice.alias_of).map((voice: { id: string }) => voice.id)).toEqual(['af_heart', 'am_michael']);
      await server.call('/avatar/api/power', { key: server.createKey({ name: 'admin', scopes: ['avatar', 'admin'] }).key, body: { on: false } });
      expect((await server.call('/v1/audio/voices', { key })).json.source).toMatch(/^cached:/);
      // Off again: speech loads the voice model itself.
      await waitFor(() => !server.pool.scheduler.snapshot().replicas.some((replica) => replica.model === 'avatar'), 15000, 'the avatar workers to unload');
      const own = await server.call('/v1/audio/speech', { key, body: { input: 'On my own.' } });
      expect(own.status, own.text).toBe(200);
      expect(server.app.ctx.db.get<{ model: string }>('SELECT model FROM jobs WHERE id = ?', own.headers['x-moonpie-job'] as string)!.model).toBe('voice');
    } finally {
      await server.close();
    }
  });
});
