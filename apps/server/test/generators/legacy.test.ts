import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DocRoute } from '../../src/generators/routes.js';
import { legacyDocs } from '../../src/generators/index.js';
import { pictureModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

type Studio = 'images' | '3d' | 'sound' | 'video';
const b64 = (bytes: Buffer): string => bytes.toString('base64');
const has = (object: Record<string, unknown>, keys: string[]): string[] => keys.filter((key) => !(key in object));

/**
 * The routes of every legacy service, transcribed from the legacy studios' own route tables (summarised in
 * CONFORMANCE.md). `open` = reachable without a key in the legacy service.
 */
const SPEC: Record<Studio, [method: string, path: string, open?: boolean][]> = {
  images: [
    ['GET', '/health', true],
    ['GET', '/docs', true],
    ['GET', '/openapi.json', true],
    ['GET', '/v1/models'],
    ['POST', '/v1/images/generations'],
    ['GET', '/v1/jobs/{job_id}'],
    ['GET', '/v1/jobs/{job_id}/result'],
    ['GET', '/v1/images'],
    ['DELETE', '/v1/images'],
    ['PATCH', '/v1/images/{job_id}'],
    ['DELETE', '/v1/images/{job_id}'],
    ['GET', '/v1/images/{job_id}/thumb'],
    ['GET', '/v1/images/{job_id}/file'],
    ['POST', '/v1/images/{job_id}/cutout'],
    ['POST', '/v1/images/{job_id}/derive'],
    ['POST', '/v1/images/{job_id}/to-3d'],
  ],
  '3d': [
    ['GET', '/health', true],
    ['GET', '/docs', true],
    ['GET', '/openapi.json', true],
    ['GET', '/v1/models'],
    ['GET', '/v1/engines'],
    ['POST', '/v1/assets'],
    ['GET', '/v1/jobs'],
    ['GET', '/v1/jobs/{job_id}'],
    ['PATCH', '/v1/jobs/{job_id}'],
    ['DELETE', '/v1/jobs/{job_id}'],
    ['GET', '/v1/jobs/{job_id}/glb'],
    ['GET', '/v1/jobs/{job_id}/geometry'],
    ['POST', '/v1/jobs/{job_id}/preview'],
    ['POST', '/v1/jobs/{job_id}/export/{fmt}'],
    ['GET', '/v1/exports/{job_id}'],
    ['GET', '/v1/exports/{job_id}/download'],
    ['POST', '/v1/jobs/{job_id}/segment'],
    ['GET', '/v1/jobs/{job_id}/parts'],
    ['DELETE', '/v1/jobs/{job_id}/parts'],
    ['GET', '/v1/jobs/{job_id}/thumb'],
    ['PUT', '/v1/jobs/{job_id}/thumb'],
    ['GET', '/v1/jobs/{job_id}/input/{index}'],
  ],
  sound: [
    ['GET', '/health', true],
    ['GET', '/docs', true],
    ['GET', '/openapi.json', true],
    ['GET', '/v1/models'],
    ['POST', '/v1/sounds'],
    ['GET', '/v1/jobs'],
    ['GET', '/v1/jobs/{job_id}'],
    ['PATCH', '/v1/jobs/{job_id}'],
    ['DELETE', '/v1/jobs/{job_id}'],
    ['GET', '/v1/jobs/{job_id}/audio'],
    ['POST', '/v1/jobs/{job_id}/clip'],
    ['GET', '/v1/jobs/{job_id}/peaks'],
  ],
  video: [
    ['GET', '/health', true],
    ['GET', '/docs', true],
    ['GET', '/openapi.json', true],
    ['GET', '/v1/models'],
    ['POST', '/v1/videos'],
    ['GET', '/v1/jobs'],
    ['GET', '/v1/jobs/{job_id}'],
    ['PATCH', '/v1/jobs/{job_id}'],
    ['POST', '/v1/jobs/{job_id}/cancel'],
    ['DELETE', '/v1/jobs/{job_id}'],
    ['GET', '/v1/jobs/{job_id}/video'],
    ['GET', '/v1/jobs/{job_id}/poster'],
    ['GET', '/v1/jobs/{job_id}/last-frame'],
    ['GET', '/v1/jobs/{job_id}/inputs/{name}'],
  ],
};

/** Field names of the legacy job objects (spec `public_image`, `public_job`, the sound and video job objects). */
const JOB_FIELDS: Record<Studio, string[]> = {
  images: ['id', 'status', 'stage', 'progress', 'model', 'created_at', 'prompt', 'width', 'height', 'seed', 'steps', 'kind', 'name', 'favorite', 'parent_id', 'references', 'reference_ids', 'assigned_gpu', 'started_at', 'finished_at', 'elapsed_seconds', 'peak_allocated_gib', 'error'],
  '3d': ['id', 'status', 'stage', 'progress', 'created_at', 'engine', 'seed', 'mode', 'params', 'gaussian', 'resolution', 'smooth_shading', 'name', 'inputs', 'preparation', 'assigned_gpu', 'faces', 'peak_allocated_gib', 'elapsed_seconds', 'finished_at', 'error'],
  sound: ['id', 'status', 'created_at', 'prompt', 'engine', 'seconds', 'seed', 'steps', 'cfg_scale', 'negative_prompt', 'normalize', 'name', 'window_seconds', 'assigned_gpu', 'started_at', 'finished_at', 'elapsed_seconds', 'sample_rate', 'duration', 'error'],
  video: ['id', 'status', 'stage', 'progress', 'created_at', 'prompt', 'negative_prompt', 'mode', 'width', 'height', 'aspect', 'resolution', 'num_frames', 'fps', 'seconds', 'quality', 'steps', 'guidance', 'conditioning_scale', 'seed', 'name', 'model', 'assigned_gpu', 'started_at', 'frames', 'duration', 'elapsed_seconds', 'peak_vram_mib', 'finished_at', 'total_seconds', 'error', 'inputs'],
};
const SUCCESS_URLS: Record<Studio, string[]> = {
  images: ['result_url', 'thumb_url'],
  '3d': ['glb_url', 'geometry_url', 'has_parts', 'has_thumb', 'has_gaussian'],
  sound: ['audio_url'],
  video: ['video_url', 'poster_url', 'last_frame_url'],
};
const CREATE: Record<Studio, { path: string; body: Record<string, unknown>; extra: string[] }> = {
  images: { path: '/v1/images/generations', body: { prompt: 'a red bicycle', variations: 2 }, extra: [] },
  '3d': { path: '/v1/assets', body: { image_base64: b64(png(256, 256)), variations: 2 }, extra: ['background_removed'] },
  sound: { path: '/v1/sounds', body: { prompt: 'rain on a tin roof', variations: 2 }, extra: [] },
  video: { path: '/v1/videos', body: { prompt: 'waves at sunset', variations: 2, seconds: 2 }, extra: ['width', 'height', 'num_frames', 'steps', 'mode'] },
};
const SCOPE: Record<Studio, string> = { images: 'images', '3d': '3d', sound: 'sound', video: 'video' };

describe('legacy studio adapters: conformance with the legacy studios (CONFORMANCE.md)', () => {
  let server: GenServer;
  const keys = {} as Record<Studio, string>;
  const jobs = {} as Record<Studio, string>;
  beforeAll(async () => {
    server = await startGenServer({ models: pictureModels() });
    for (const studio of Object.keys(SPEC) as Studio[]) keys[studio] = server.createKey({ name: `legacy ${studio}`, scopes: [SCOPE[studio] as 'images'] }).key;
  });
  afterAll(async () => {
    await server.close();
  });
  const call = (studio: Studio, path: string, options: Parameters<GenServer['call']>[1] = {}): ReturnType<GenServer['call']> => server.call(path, { key: keys[studio], port: server.studio[studio], ...options });

  describe.each(Object.keys(SPEC) as Studio[])('studio:%s', (studio) => {
    it('documents exactly the routes of the legacy service, and every one of them exists', async () => {
      const documented = legacyDocs(server.generators.api!, studio).map((route: DocRoute) => `${route.method} ${route.path.replace(/:([A-Za-z]+)/g, (_m, name: string) => `{${name === 'id' ? 'job_id' : name}}`)}`);
      for (const [method, path] of SPEC[studio]) expect(documented, `${method} ${path}`).toContain(`${method} ${path}`);
      // The adapters add only cancel (video had it already) and the progress stream.
      const added = documented.filter((route) => !SPEC[studio].some(([method, path]) => `${method} ${path}` === route));
      expect(added.sort()).toEqual([...(studio === 'video' ? [] : ['POST /v1/jobs/{job_id}/cancel']), 'GET /v1/jobs/{job_id}/events'].sort());
      const openapi = await server.call('/openapi.json', { port: server.studio[studio] });
      expect(openapi.status).toBe(200);
      for (const [method, path] of SPEC[studio]) expect(openapi.json.paths[path]?.[method.toLowerCase()], `${method} ${path}`).toBeDefined();
      const docs = await server.call('/docs', { port: server.studio[studio] });
      expect(docs.status).toBe(200);
      expect(docs.headers['content-type']).toMatch(/^text\/html/);
      for (const [, path] of SPEC[studio]) expect(docs.text).toContain(path);
    });

    it('every /v1 route needs the bearer key and answers 401 {"detail": "Missing or invalid bearer token"} without it', async () => {
      for (const [method, path, open] of SPEC[studio]) {
        const concrete = path.replace('{job_id}', 'img_00000000000000000000').replace('{fmt}', 'glb').replace('{index}', '0').replace('{name}', 'keyframe-0.png');
        const response = await server.call(concrete, { method, port: server.studio[studio], ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });
        if (open) expect(response.status, `${method} ${path}`).toBe(200);
        else {
          expect(response.status, `${method} ${path}`).toBe(401);
          expect(response.json, `${method} ${path}`).toEqual({ detail: 'Missing or invalid bearer token' });
        }
        // A wrong key, and a key of another service, are refused too (a key of one service never worked on another).
        if (!open) {
          expect((await server.call(concrete, { method, port: server.studio[studio], key: 'not-a-key', ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) })).json).toEqual({ detail: 'Missing or invalid bearer token' });
          const other = keys[studio === 'sound' ? 'video' : 'sound'];
          expect((await server.call(concrete, { method, port: server.studio[studio], key: other, ...(method === 'GET' || method === 'DELETE' ? {} : { body: {} }) })).status, `${method} ${path} with another service's key`).toBe(403);
        }
      }
    });

    it('has no admin, internal or unified-only routes', async () => {
      for (const path of ['/api/pool', '/api/keys', '/internal/offload', '/internal/place', '/internal/execute', '/v1/chat/completions', '/v1/audio/speech', '/avatar/health']) {
        const response = await server.call(path, { port: server.studio[studio], key: keys[studio], method: path.startsWith('/internal') || path.includes('completions') || path.includes('speech') ? 'POST' : 'GET', body: path.startsWith('/internal') ? { gpu: 2 } : undefined });
        expect(response.status, path).toBe(404);
      }
    });

    it('creates jobs with the legacy answer, and reports them in the legacy job object with the legacy status words', async () => {
      const spec = CREATE[studio];
      const created = await call(studio, spec.path, { body: spec.body });
      expect(created.status, created.text).toBe(202);
      expect(has(created.json, ['id', 'ids', 'status', 'status_url', ...spec.extra])).toEqual([]);
      expect(created.json).toMatchObject({ status: 'queued', status_url: `/v1/jobs/${created.json.id}` });
      expect(created.json.ids).toHaveLength(2);
      expect(created.json.ids[0]).toBe(created.json.id);
      jobs[studio] = created.json.id;

      const statuses = new Set<string>();
      const job = await waitJob(server, keys[studio], created.json.id, {
        port: server.studio[studio],
        timeoutMs: 30000,
        until: (current) => {
          statuses.add(current.status);
          // While it runs the object already has every field of the legacy one.
          if (current.status !== 'succeeded') expect(has(current, JOB_FIELDS[studio].filter((field) => studio !== 'sound' || !['stage', 'progress'].includes(field)))).toEqual([]);
          return ['succeeded', 'failed', 'cancelled'].includes(current.status);
        },
      });
      for (const status of statuses) expect(['queued', 'running', 'succeeded']).toContain(status);
      expect(job.status).toBe('succeeded');
      expect(has(job, [...JOB_FIELDS[studio], ...SUCCESS_URLS[studio]])).toEqual([]);
      expect(job).not.toHaveProperty('state');
      expect(job.error).toBeNull();
      if (studio !== 'sound') expect(job.stage).toBe('complete');
      await waitJob(server, keys[studio], created.json.ids[1], { port: server.studio[studio], timeoutMs: 30000 });
    });

    it('answers errors as {"detail": ...} with the legacy status codes', async () => {
      const unknown = await call(studio, '/v1/jobs/img_00000000000000000000');
      expect(unknown.status).toBe(404);
      expect(unknown.json).toEqual({ detail: 'Unknown job id' });
      expect((await call(studio, '/v1/jobs/not-an-id')).json).toEqual({ detail: 'Unknown job id' });
      const invalid = await call(studio, CREATE[studio].path, { body: { ...CREATE[studio].body, prompt: studio === '3d' ? undefined : '', image_base64: studio === '3d' ? 'AAAA' : undefined, variations: 1 } });
      expect(invalid.status).toBe(422);
      expect(typeof invalid.json.detail).toBe('string');
      expect(invalid.json.error).toBeUndefined();
    });
  });

  it('health answers in the shape of each legacy service', async () => {
    const images = (await server.call('/health', { port: server.studio.images })).json;
    expect(has(images, ['ok', 'model', 'visible_gpu', 'gpu', 'queued'])).toEqual([]);
    expect(images).toMatchObject({ ok: true, model: 'fake-1', queued: 0 });
    const threeD = (await server.call('/health', { port: server.studio['3d'] })).json;
    expect(threeD).toMatchObject({ ok: true, blender: true, engines: { trellis2: { available: true, queued: 0, reason: null, eligible_gpus: [1, 2, 3, 0] }, pixal3d: { available: true } } });
    const sound = (await server.call('/health', { port: server.studio.sound })).json;
    expect(has(sound, ['ok', 'engines', 'model_state', 'error', 'model', 'sample_rate', 'max_seconds', 'dtype', 'queued'])).toEqual([]);
    expect(sound).toMatchObject({ ok: true, model: 'MOSS-SoundEffect v2.0', model_state: 'ready', sample_rate: 48000, max_seconds: 30 });
    expect(has(sound.engines.sa3, ['state', 'error', 'sample_rate', 'channels', 'label', 'license', 'steps', 'cfg_scale', 'max_seconds'])).toEqual([]);
    expect(sound.engines.sa3).toMatchObject({ label: 'Stable Audio 3 Small SFX', steps: 8, cfg_scale: 1, max_seconds: 47, sample_rate: 44100, channels: 2 });
    const video = (await server.call('/health', { port: server.studio.video })).json;
    expect(has(video, ['ok', 'model', 'model_state', 'install', 'loaded_on_gpu', 'worker', 'queue_available', 'queue', 'active_jobs'])).toEqual([]);
    expect(video).toMatchObject({ ok: true, model: 'Wan 2.2 VACE-Fun A14B', queue_available: true, install: { installed: true }, queue: { eligible_gpus: [2, 1] } });
    // The LLM health of the main listener is untouched.
    expect((await server.call('/health')).json).not.toHaveProperty('engines');
  });

  it('model lists answer in the shape of each legacy service', async () => {
    expect((await call('images', '/v1/models')).json).toEqual({ data: [{ id: 'fake-1', object: 'model', license: 'Apache-2.0', max_size: 1536, max_references: 4 }] });
    expect((await call('3d', '/v1/models')).json).toEqual({ data: [{ id: 'TRELLIS.2 (4B)', object: 'model' }, { id: 'Pixal3D', object: 'model' }] });
    const sound = (await call('sound', '/v1/models')).json.data;
    expect(sound.map((model: { id: string }) => model.id)).toEqual(['moss', 'sa3']);
    expect(sound[0]).toEqual({ id: 'moss', object: 'model', name: 'MOSS-SoundEffect v2.0', available: true, max_seconds: 30, sample_rate: 48000, channels: 1, license: 'Apache-2.0', default_steps: 40, default_cfg_scale: 4 });
    const video = (await call('video', '/v1/models')).json.data[0];
    expect(video).toMatchObject({ id: 'wan2.2-vace-fun-a14b', object: 'model', license: 'Apache-2.0', fps: 16, max_seconds: 5, quality_steps: { fast: 4, quality: 8 }, modes: ['text', 'image', 'keyframes', 'references'] });
    expect(video.resolutions['480p']['16:9']).toEqual([832, 480]);
    expect(video.resolutions['720p']['3:4']).toEqual([816, 1088]);
    const engines = (await call('3d', '/v1/engines')).json;
    // Gaussian splats are not listed: no engine writes them (the export route still serves an imported one).
    expect(engines.formats).toEqual(['glb', 'gltf', 'obj', 'fbx', 'blend', 'usdz', 'stl', 'ply', 'npz']);
    expect(engines.engines[0]).toMatchObject({ id: 'trellis2', name: 'TRELLIS.2 (4B)', default_resolution: '1024_cascade', resolutions: ['512', '1024', '1024_cascade', '1536_cascade'], features: { multiview: true, gaussian: false, pbr: true, resolution: true }, summary: 'PBR materials (colour, roughness, metallic). Multi-view is experimental.', presets: { Fast: { resolution: '512' }, Standard: { resolution: '1024_cascade' }, High: { resolution: '1536_cascade' } } });
    expect(engines.engines[0].params.ss_cfg).toEqual({ label: 'Structure guidance', min: 0, max: 20, default: 7.5, step: 0.5 });
  });

  it('images: library, rename and favourite, thumb, file, derive, cutout, to-3d, delete', async () => {
    const id = jobs.images;
    const library = await call('images', '/v1/images?limit=10');
    expect(library.json.total).toBe(2);
    expect(library.json.images[0].created_at).toBeGreaterThanOrEqual(library.json.images[1].created_at);
    expect(library.json.images.map((image: { id: string }) => image.id)).toContain(id);
    expect((await call('images', '/v1/images?q=BICYCLE')).json.total).toBe(2);
    expect((await call('images', '/v1/images?q=nothing-like-this')).json.total).toBe(0);

    const patched = await call('images', `/v1/images/${id}`, { method: 'PATCH', body: { name: 'Bike', favorite: true } });
    expect(patched.json).toMatchObject({ id, name: 'Bike', favorite: true, kind: 'generate' });
    expect((await call('images', '/v1/images?favorites=true')).json.images.map((image: { id: string }) => image.id)).toEqual([id]);
    expect((await call('images', `/v1/images/${id}`, { method: 'PATCH', body: { name: '   ' } })).json.name).toBeNull();
    expect((await call('images', `/v1/images/${id}`, { method: 'PATCH', body: { name: 'x'.repeat(81) } })).status).toBe(422);

    const result = await call('images', `/v1/jobs/${id}/result`);
    expect(result.headers['content-type']).toBe('image/png');
    expect(result.headers['content-disposition']).toContain(`filename="${id}.png"`);
    const thumb = await call('images', `/v1/images/${id}/thumb?size=512`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/jpeg');
    expect(thumb.headers['cache-control']).toBe('private, max-age=86400');
    const file = await call('images', `/v1/images/${id}/file`);
    expect(file.headers['content-disposition']).toMatch(/^attachment; filename="image-[a-z0-9]{8}\.png"/);
    expect(file.headers['access-control-expose-headers']).toBe('Content-Disposition');
    const inline = await call('images', `/v1/images/${id}/file?format=jpg&download=false&filename=My%20Bike&width=512`);
    expect(inline.headers['content-disposition']).toMatch(/^inline; filename="My Bike\.jpg"/);
    expect(inline.headers['content-type']).toBe('image/jpeg');
    expect((await call('images', `/v1/images/${id}/file?format=gif`)).status).toBe(422);

    const derived = await call('images', `/v1/images/${id}/derive`, { body: { rotate: 90, flip_x: true, name: 'Turned' } });
    expect(derived.status, derived.text).toBe(201);
    expect(derived.json).toMatchObject({ kind: 'edit-tool', parent_id: id, name: 'Turned', status: 'succeeded', prompt: 'a red bicycle' });
    expect((await call('images', `/v1/images/${id}/derive`, { body: { rotate: 45 } })).status).toBe(422);
    const cutout = await call('images', `/v1/images/${id}/cutout`, { method: 'POST' });
    expect(cutout.status, cutout.text).toBe(201);
    expect(cutout.json).toMatchObject({ kind: 'cutout', has_alpha: true, parent_id: id, status: 'succeeded' });
    expect((await call('images', '/v1/images?kind=cutout')).json.images.map((image: { id: string }) => image.id)).toEqual([cutout.json.id]);

    // to-3d needs the 3d scope as well: the legacy service looked up a 3D key by its label instead.
    expect((await call('images', `/v1/images/${id}/to-3d`, { body: {} })).status).toBe(403);
    const both = server.createKey({ name: 'both', scopes: ['images', '3d'] });
    const mine = await server.call('/v1/images/generations', { key: both.key, port: server.studio.images, body: { prompt: 'a teapot' } });
    await waitJob(server, both.key, mine.json.id, { port: server.studio.images });
    const to3d = await server.call(`/v1/images/${mine.json.id}/to-3d`, { key: both.key, port: server.studio.images, body: { name: 'Teapot' } });
    expect(to3d.status, to3d.text).toBe(202);
    expect(has(to3d.json, ['job_id', 'cutout_id', 'studio_url'])).toEqual([]);
    expect(to3d.json.job_id).toMatch(/^a3d_/);
    expect(to3d.json.cutout_id).toMatch(/^img_/);
    expect((await waitJob(server, both.key, to3d.json.job_id, { port: server.studio['3d'], timeoutMs: 30000 })).status).toBe('succeeded');

    const bulk = await call('images', '/v1/images', { method: 'DELETE', body: { ids: [derived.json.id, 'img_00000000000000000000'] } });
    expect(bulk.json).toEqual({ deleted: [derived.json.id], already_deleted: ['img_00000000000000000000'] });
    expect((await call('images', '/v1/images', { method: 'DELETE', body: { ids: ['../../etc'] } })).status).toBe(422);
    expect((await call('images', `/v1/images/${cutout.json.id}`, { method: 'DELETE' })).json).toEqual({ deleted: cutout.json.id, already_deleted: false });
    expect((await call('images', `/v1/images/${cutout.json.id}`, { method: 'DELETE' })).json).toEqual({ deleted: cutout.json.id, already_deleted: true });
    expect((await call('images', `/v1/jobs/${cutout.json.id}`)).status).toBe(404);
  });

  it('3d: list, glb, geometry, preview, export (sync and the async export-id flow), parts, thumbnail, delete', async () => {
    const id = jobs['3d'];
    const list = await call('3d', '/v1/jobs?limit=5');
    expect(list.json.total).toBeGreaterThanOrEqual(2);
    expect(list.json.jobs.map((job: { id: string }) => job.id)).toContain(id);
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'PATCH', body: { name: 'Chair' } })).json.name).toBe('Chair');

    const glb = await call('3d', `/v1/jobs/${id}/glb`);
    expect(glb.status, glb.text).toBe(200);
    expect(glb.headers['content-type']).toBe('model/gltf-binary');
    expect(glb.headers['content-disposition']).toContain(`attachment; filename="${id}.glb"`);
    const geometry = await call('3d', `/v1/jobs/${id}/geometry`);
    expect(geometry.headers['content-type']).toBe('application/x-npz');
    expect(geometry.raw.length).toBe(8192);
    expect((await call('3d', `/v1/jobs/${id}/input/0`)).headers['content-type']).toBe('image/png');
    expect((await call('3d', `/v1/jobs/${id}/input/7`)).status).toBe(404);

    const preview = await call('3d', `/v1/jobs/${id}/preview`, { body: { target_faces: 5000, texture: 'vertex' } });
    expect(preview.status, preview.text).toBe(200);
    expect(preview.headers['content-type']).toBe('model/gltf-binary');
    for (const header of ['x-mesh-faces', 'x-mesh-vertices', 'x-mesh-parts', 'x-mesh-source-faces']) expect(preview.headers).toHaveProperty(header);

    // A PBR preview never blocks on the bake: 202 with a message, then the GLB once it is baked.
    const baking = await call('3d', `/v1/jobs/${id}/preview`, { body: { target_faces: 100000, texture: 'pbr', texture_size: 2048 } });
    expect(baking.status).toBe(202);
    expect(has(baking.json, ['status', 'elapsed_seconds', 'message'])).toEqual([]);
    expect(baking.json.status).toBe('baking');
    let baked = baking;
    for (let attempt = 0; attempt < 100 && baked.status === 202; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      baked = await call('3d', `/v1/jobs/${id}/preview`, { body: { target_faces: 100000, texture: 'pbr', texture_size: 2048 } });
    }
    expect(baked.status).toBe(200);

    // Export: quick ones are a file; PBR in another format is an export to poll.
    const direct = await call('3d', `/v1/jobs/${id}/export/npz?filename=my%20mesh`, { body: {} });
    expect(direct.status).toBe(200);
    expect(direct.headers['content-disposition']).toContain('filename="my mesh.npz"');
    const sync = await call('3d', `/v1/jobs/${id}/export/stl`, { body: { target_faces: 2000 } });
    expect(sync.status, sync.text).toBe(200);
    expect(sync.headers['content-disposition']).toMatch(/^attachment; filename="trellis-[a-z0-9]{8}\./);
    expect((await call('3d', `/v1/jobs/${id}/export/exe`, { body: {} })).status).toBe(422);
    expect((await call('3d', `/v1/jobs/${id}/export/gaussian`, { body: {} })).status).toBe(404);

    const queued = await call('3d', `/v1/jobs/${id}/export/fbx?filename=chair`, { body: { texture: 'pbr', target_faces: 50000, texture_size: 4096 } });
    expect(queued.status, queued.text).toBe(202);
    expect(queued.headers.location).toBe(`/v1/exports/${queued.json.id}`);
    expect(queued.headers['retry-after']).toBe('2');
    expect(has(queued.json, ['id', 'job_id', 'format', 'status', 'message', 'status_url', 'download_url', 'created_at', 'updated_at'])).toEqual([]);
    expect(queued.json).toMatchObject({ job_id: id, format: 'fbx', status_url: `/v1/exports/${queued.json.id}`, download_url: null });
    expect(['queued', 'running']).toContain(queued.json.status);
    const early = await call('3d', `/v1/exports/${queued.json.id}/download`);
    if (early.status !== 200) expect(early.json).toEqual({ detail: 'Export is not ready for download' });
    let status = queued;
    for (let attempt = 0; attempt < 150 && !['succeeded', 'failed'].includes(status.json.status); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = await call('3d', `/v1/exports/${queued.json.id}`);
      expect(['queued', 'running', 'succeeded']).toContain(status.json.status);
    }
    expect(status.json).toMatchObject({ status: 'succeeded', download_url: `/v1/exports/${queued.json.id}/download` });
    const download = await call('3d', `/v1/exports/${queued.json.id}/download`);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/^attachment; filename="chair\./);
    expect((await call('3d', '/v1/exports/a3d_00000000000000000000')).json).toEqual({ detail: 'Unknown export' });
    // The bake ran on the GPU worker under a lease, the export on the CPU worker.
    const models = server.app.ctx.db.all<{ model: string; op: string }>("SELECT model, json_extract(params, '$.meta.logical_op') AS op FROM jobs WHERE json_extract(params, '$.meta.parent_id') = ? ORDER BY created_at", id);
    expect(models).toEqual(expect.arrayContaining([{ model: '3d', op: 'bake' }, { model: '3d-post', op: 'export' }, { model: '3d-post', op: 'preview' }]));

    expect((await call('3d', `/v1/jobs/${id}/parts`)).json).toEqual({ parts: null });
    const segment = await call('3d', `/v1/jobs/${id}/segment`, { body: { method: 'cluster', count: 4 } });
    expect(segment.status, segment.text).toBe(200);
    expect(segment.json).toHaveProperty('parts');
    expect((await call('3d', `/v1/jobs/${id}/parts`, { method: 'DELETE' })).json).toEqual({ cleared: true });

    expect((await call('3d', `/v1/jobs/${id}/thumb`)).json).toEqual({ detail: 'No thumbnail yet' });
    const put = await call('3d', `/v1/jobs/${id}/thumb`, { method: 'PUT', body: png(256, 256), headers: { 'content-type': 'image/png' } });
    expect(put.json).toEqual({ saved: true });
    expect((await call('3d', `/v1/jobs/${id}/thumb`, { method: 'PUT', body: Buffer.from('not an image at all, really'), headers: { 'content-type': 'image/jpeg' } })).status).toBe(422);
    expect((await call('3d', `/v1/jobs/${id}/thumb`, { method: 'PUT', body: Buffer.concat([png(), Buffer.alloc(400_000)]), headers: { 'content-type': 'image/png' } })).status).toBe(413);
    const thumb = await call('3d', `/v1/jobs/${id}/thumb`);
    expect(thumb.status).toBe(200);
    expect(thumb.headers['cache-control']).toBe('private, max-age=3600');
    expect((await call('3d', `/v1/jobs/${id}`)).json).toMatchObject({ has_thumb: true, has_parts: false });

    // A job with no mesh yet answers 409, and cannot be deleted while it runs.
    const slow = await call('3d', '/v1/assets', { body: { image_base64: b64(png()), _dev: { duration_s: 3 } } });
    expect((await call('3d', `/v1/jobs/${slow.json.id}/glb`)).status).toBe(409);
    expect((await call('3d', `/v1/jobs/${slow.json.id}/glb`)).json).toEqual({ detail: 'This job has no mesh yet' });
    expect((await call('3d', `/v1/jobs/${slow.json.id}`, { method: 'DELETE' })).status).toBe(409);
    await call('3d', `/v1/jobs/${slow.json.id}/cancel`, { method: 'POST' });
    expect((await call('3d', `/v1/jobs/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id });
    expect((await call('3d', `/v1/jobs/${id}`)).status).toBe(404);
  });

  it('sound: list, audio export options, peaks, clip, rename, delete', async () => {
    const id = jobs.sound;
    expect((await call('sound', '/v1/jobs?limit=120')).json.jobs.map((job: { id: string }) => job.id)).toContain(id);
    const job = (await call('sound', `/v1/jobs/${id}`)).json;
    expect(job).toMatchObject({ engine: 'moss', steps: 40, cfg_scale: 4, seconds: 5, normalize: true, negative_prompt: '', audio_url: `/v1/jobs/${id}/audio` });
    expect(job.seed).toBeGreaterThanOrEqual(0);
    // Variation n uses seed + n.
    const siblings = (await call('sound', '/v1/jobs?limit=120')).json.jobs.filter((entry: { prompt: string }) => entry.prompt === 'rain on a tin roof').map((entry: { seed: number }) => entry.seed).sort((a: number, b: number) => a - b);
    expect(siblings[1] - siblings[0]).toBe(1);

    const wav = await call('sound', `/v1/jobs/${id}/audio`);
    expect(wav.headers['content-type']).toBe('audio/wav');
    expect(wav.headers['content-disposition']).toMatch(/^attachment; filename="sound-[a-z0-9]{8}\.wav"/);
    expect(wav.headers['access-control-expose-headers']).toBe('Content-Disposition');
    const mp3 = await call('sound', `/v1/jobs/${id}/audio?format=mp3&gain_db=-3&fade_in=0.2&trim_start=0.5&stereo=true&filename=Rain&download=false`);
    expect(mp3.status, mp3.text).toBe(200);
    expect(mp3.headers['content-type']).toBe('audio/mpeg');
    expect(mp3.headers['content-disposition']).toMatch(/^inline; filename="Rain\.mp3"/);
    expect((await call('sound', `/v1/jobs/${id}/audio?format=aiff`)).status).toBe(422);
    expect((await call('sound', `/v1/jobs/${id}/audio?gain_db=99`)).status).toBe(422);
    const peaks = await call('sound', `/v1/jobs/${id}/peaks?points=300`);
    expect(peaks.status).toBe(200);
    expect(has(peaks.json, ['duration', 'peaks'])).toEqual([]);

    const clip = await call('sound', `/v1/jobs/${id}/clip`, { body: { mode: 'keep', start: 0.5, end: 2.0 } });
    expect(clip.status, clip.text).toBe(201);
    expect(clip.json).toMatchObject({ clip_of: id, clip: { mode: 'keep', start: 0.5, end: 2 }, name: 'rain on a tin roof (cut)', status: 'succeeded' });
    expect((await call('sound', `/v1/jobs/${id}/clip`, { body: { mode: 'remove', start: 0, end: 1, name: 'Chop' } })).json.name).toBe('Chop');
    expect((await call('sound', `/v1/jobs/${id}/clip`, { body: { mode: 'shuffle', start: 0, end: 1 } })).status).toBe(422);

    // A sound that is not ready has no audio; it cannot be deleted either (legacy wording).
    const slow = await call('sound', '/v1/sounds', { body: { prompt: 'slow one', _dev: { duration_s: 3 } } });
    expect((await call('sound', `/v1/jobs/${slow.json.id}/audio`)).json).toEqual({ detail: 'This sound is not ready yet' });
    expect((await call('sound', `/v1/jobs/${slow.json.id}`, { method: 'DELETE' })).json).toEqual({ detail: 'Wait for the sound to finish before deleting it' });
    await call('sound', `/v1/jobs/${slow.json.id}/cancel`, { method: 'POST' });
    expect((await call('sound', `/v1/jobs/${id}`, { method: 'PATCH', body: { name: 'Rain' } })).json.name).toBe('Rain');
    expect((await call('sound', `/v1/jobs/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id });
    // SA3: the engine picks the model; each engine has its own cap (MOSS 30 s, SA3 47 s; legacy stopped both at 30 s).
    const sa3 = await call('sound', '/v1/sounds', { body: { prompt: 'sa3 engine', engine: 'sa3', seconds: 3 } });
    expect((await waitJob(server, keys.sound, sa3.json.id, { port: server.studio.sound })).engine).toBe('sa3');
    expect((await call('sound', '/v1/sounds', { body: { prompt: 'too long', engine: 'sa3', seconds: 48 } })).status).toBe(422);
    expect((await call('sound', '/v1/sounds', { body: { prompt: 'too long', seconds: 40 } })).status).toBe(422);
  });

  it('video: all modes, files, inputs, and cancel reported as the legacy API did (failed, stage cancelled)', async () => {
    const id = jobs.video;
    const job = (await call('video', `/v1/jobs/${id}`)).json;
    expect(job).toMatchObject({ mode: 'text', width: 832, height: 480, aspect: '16:9', resolution: '480p', num_frames: 33, fps: 16, quality: 'quality', steps: 8, guidance: 1, conditioning_scale: 1, model: 'Wan 2.2 VACE-Fun A14B', inputs: [] });
    expect(job.total_seconds).toBeGreaterThanOrEqual(job.elapsed_seconds);
    const mp4 = await call('video', `/v1/jobs/${id}/video`);
    expect(mp4.headers['content-type']).toBe('video/mp4');
    expect(mp4.headers['content-disposition']).toMatch(/^inline; filename="video-[a-z0-9]{8}\.mp4"/);
    expect((await call('video', `/v1/jobs/${id}/video?download=true`)).headers['content-disposition']).toMatch(/^attachment/);
    expect((await call('video', `/v1/jobs/${id}/video`, { headers: { range: 'bytes=10-19' } })).status).toBe(206);
    expect((await call('video', `/v1/jobs/${id}/poster`)).headers['content-type']).toBe('image/jpeg');
    expect((await call('video', `/v1/jobs/${id}/last-frame`)).headers['content-type']).toBe('image/png');
    expect((await call('video', `/v1/jobs/${id}/inputs/keyframe-0.png`)).json).toEqual({ detail: 'Unknown input' });
    expect((await call('video', `/v1/jobs/${id}/inputs/..%2F..%2Fconfig.json`)).status).toBe(404);

    const modes: [Record<string, unknown>, string, number][] = [
      [{ image: b64(png(640, 640)) }, 'image', 1],
      [{ keyframes: [{ image: b64(png()), position: 'start' }, { image: b64(png()), position: 'end' }] }, 'keyframes', 2],
      [{ references: [{ image: b64(png()), role: 'scene' }] }, 'references', 1],
      [{ keyframes: [{ image: b64(png()), position: 0.5 }], references: [{ image: b64(png()) }] }, 'keyframes+references', 2],
    ];
    for (const [extra, mode, inputs] of modes) {
      const created = await call('video', '/v1/videos', { body: { prompt: `mode ${mode}`, seconds: 5, resolution: '720p', aspect: '1:1', ...extra } });
      expect(created.status, created.text).toBe(202);
      expect(created.json).toMatchObject({ mode, width: 960, height: 960, num_frames: 81, steps: 8 });
      const current = (await call('video', `/v1/jobs/${created.json.id}`)).json;
      expect(current.inputs).toHaveLength(inputs);
      expect(current.inputs[0].url).toMatch(new RegExp(`^/v1/jobs/${created.json.id}/inputs/(keyframe|reference)-0`));
      expect((await call('video', current.inputs[0].url)).status).toBe(200);
      if (mode === 'keyframes') expect(current.inputs.map((input: { frame: number }) => input.frame)).toEqual([0, 80]);
      // The stored paths of the uploads are private.
      expect(JSON.stringify(current)).not.toContain(server.home);
      const cancelled = await call('video', `/v1/jobs/${created.json.id}/cancel`, { method: 'POST' });
      expect(cancelled.status).toBe(200);
      // The legacy cancel: status `failed`, stage `cancelled`, error `Cancelled` (the pages poll until succeeded or failed).
      expect(cancelled.json).toMatchObject({ status: 'failed', stage: 'cancelled', error: 'Cancelled' });
    }
    expect((await call('video', `/v1/jobs/${id}/cancel`, { method: 'POST' })).json).toEqual({ detail: 'Only queued or running jobs can be cancelled' });
    expect((await call('video', `/v1/jobs/${id}/cancel`, { method: 'POST' })).status).toBe(409);
    expect((await call('video', `/v1/jobs/${id}`, { method: 'DELETE' })).json).toEqual({ deleted: id });
  });

  it('a job of one service is not visible on another service\'s listener', async () => {
    const all = server.createKey({ name: 'all' });
    const image = await server.call('/v1/images/generations', { key: all.key, body: { prompt: 'cross' } });
    await waitJob(server, all.key, image.json.id);
    expect((await server.call(`/v1/jobs/${image.json.id}`, { key: all.key, port: server.studio.images })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${image.json.id}`, { key: all.key, port: server.studio.sound })).status).toBe(404);
    expect((await server.call('/v1/jobs', { key: all.key, port: server.studio.sound })).json.jobs.every((job: { engine?: string }) => job.engine !== undefined)).toBe(true);
  });
});
