import { request } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { routeScopes } from '../../src/http/registry.js';
import { fakeModel, pictureModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * The generator surface after the hardening pass: the registry authenticates every generator route (no route
 * authenticates in its handler any more), a studio page's job routes belong to that studio, the unified job object
 * carries `favorite` and a thumbnail for every kind, the unified `to-3d` refusal is a sentence with a code, and
 * `/v1/audio/speech` cancels its job when the client leaves and only then.
 */
describe('generators: registry auth, studio scoping, job view, speech disconnect', () => {
  let server: GenServer;
  let all: string;
  const keys: Record<string, string> = {};
  const finished = (key: string, id: string, port?: number): Promise<Record<string, any>> => waitJob(server, key, id, { port, timeoutMs: 40000 }); // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    server = await startGenServer({
      workerPortBase: 9580,
      models: pictureModels({ voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 1.5, steps: 15 }) }),
    });
    all = server.createKey({ name: 'all' }).key;
    for (const scope of ['images', '3d', 'sound', 'video', 'voice'] as const) keys[scope] = server.createKey({ name: scope, scopes: [scope] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it('no generator route is registered public to authenticate in its handler', () => {
    const open = server.app.ctx.routes.list().filter((def) => def.auth === 'public' && /^\/(v1|api\/studio\/v1|avatar\/api)\//.test(def.path)).map((def) => `${def.method} ${def.path}`);
    // The legacy `/v1/active-model` of the LLM is the one open `/v1` route, by design.
    expect(open).toEqual(['GET /v1/active-model']);
    const shared = server.app.ctx.routes.forProfile('full').find((def) => def.method === 'GET' && def.path === '/v1/jobs');
    expect(routeScopes(shared!.auth)).toEqual(['images', '3d', 'sound', 'video', 'avatar', 'voice', 'render', 'training']);
    for (const studio of ['images', '3d', 'sound', 'video'] as const) {
      const defs = server.app.ctx.routes.forProfile(`studio:${studio}`).filter((def) => def.path.startsWith('/v1/') || def.path.startsWith('/api/studio/v1/'));
      expect(defs.length).toBeGreaterThan(8);
      for (const def of defs) expect(routeScopes(def.auth), `${studio} ${def.method} ${def.path}`).toEqual([studio]);
    }
  });

  it('refuses before the body is read, in the error shape of the surface', async () => {
    // A body far over what an anonymous caller may send is refused for the missing key, not buffered.
    const big = 'x'.repeat(3 * 1024 * 1024);
    const unified = await server.call('/v1/jobs/img_x', { method: 'PATCH', body: { name: big } });
    expect([unified.status, unified.json.error.code]).toEqual([401, 'unauthorized']);
    const legacy = await server.call('/v1/images/generations', { port: server.studio.images, body: { prompt: big } });
    expect([legacy.status, legacy.json]).toEqual([401, { detail: 'Missing or invalid bearer token' }]);
    const wrongScope = await server.call('/v1/images/generations', { port: server.studio.images, key: keys.sound, body: { prompt: 'x' } });
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.json).toEqual({ detail: 'this API key does not have the images scope' });
    const avatar = await server.call('/avatar/api/schema', { key: 'mp_deadbeef_nope' });
    expect([avatar.status, avatar.json]).toEqual([401, { detail: 'A valid API key with the avatar scope is required' }]);
    expect((await server.call('/avatar/api/schema', { key: keys.images })).json).toEqual({ detail: 'this API key does not have the avatar scope' });
  });

  it("a studio page's job routes need that studio's scope and show that studio's jobs only", async () => {
    const image = (await server.call('/v1/images/generations', { key: all, body: { prompt: 'a kettle' } })).json.id as string;
    const sound = (await server.call('/v1/sounds', { key: all, body: { prompt: 'a click' } })).json.id as string;
    await finished(all, image);
    await finished(all, sound);

    // An images key on the sound studio: refused outright (it used to get 200 and an empty list).
    for (const path of ['/api/studio/v1/jobs', `/api/studio/v1/jobs/${sound}`, `/api/studio/v1/jobs/${sound}/events`, `/api/studio/v1/jobs/${sound}/result`]) {
      const response = await server.call(path, { port: server.studio.sound, key: keys.images });
      expect([response.status, response.json.error?.code], path).toEqual([403, 'scope_denied']);
    }
    // A key that holds every scope still sees only sounds there, and cannot reach an image by id.
    const listed = await server.call('/api/studio/v1/jobs', { port: server.studio.sound, key: all });
    expect(listed.json.jobs.map((job: { kind: string }) => job.kind)).toEqual(['sound']);
    expect((await server.call('/api/studio/v1/jobs?kind=image', { port: server.studio.sound, key: all })).json).toEqual({ total: 0, jobs: [], owner: 'me', can_see_all: false });
    for (const [method, path] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['GET', '/result'], ['GET', '/events'], ['POST', '/cancel'], ['GET', '/files/image.png'], ['GET', '/thumb']] as const) {
      const response = await server.call(`/api/studio/v1/jobs/${image}${path}`, { port: server.studio.sound, key: all, method, body: method === 'PATCH' ? { name: 'x' } : undefined });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    expect((await server.call(`/api/studio/v1/jobs/${sound}`, { port: server.studio.sound, key: all })).json).toMatchObject({ id: sound, kind: 'sound' });
    // The image studio lists images (and cutouts); the main API still lists everything the key may see.
    expect((await server.call('/api/studio/v1/jobs', { port: server.studio.images, key: all })).json.jobs.map((job: { id: string }) => job.id)).toEqual([image]);
    expect((await server.call('/v1/jobs', { key: all })).json.total).toBe(2);
    // (A key sees its own jobs: the images key made none.)
    expect((await server.call('/api/studio/v1/jobs', { port: server.studio.images, key: keys.images })).json).toEqual({ total: 0, jobs: [], owner: 'me', can_see_all: false });
  });

  it('the unified job object has favorite and a thumbnail for every kind that can have one', async () => {
    const create = async (path: string, body: Record<string, unknown>): Promise<Record<string, any>> => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const made = await server.call(path, { key: all, body });
      expect(made.status, made.text).toBe(202);
      expect(made.json).toMatchObject({ favorite: false, has_thumb: false });
      expect(made.json.thumb_url).toBeUndefined();
      return finished(all, made.json.id);
    };
    const image = await create('/v1/images/generations', { prompt: 'a lamp' });
    const sound = await create('/v1/sounds', { prompt: 'a bell' });
    const video = await create('/v1/videos', { prompt: 'a wave' });
    const asset = await create('/v1/assets', { image: png().toString('base64') });

    expect(image).toMatchObject({ favorite: false, has_thumb: true, thumb_url: `/v1/images/${image.id}/thumb` });
    expect(sound).toMatchObject({ favorite: false, has_thumb: true, thumb_url: `/v1/jobs/${sound.id}/thumb`, peaks_url: `/v1/jobs/${sound.id}/peaks` });
    expect(video).toMatchObject({ favorite: false, has_thumb: true, thumb_url: `/v1/jobs/${video.id}/thumb`, poster_url: `/v1/jobs/${video.id}/poster` });
    // A 3D asset has a thumbnail once a render of it was saved.
    expect(asset).toMatchObject({ state: 'succeeded', has_thumb: false });
    expect(asset.thumb_url).toBeUndefined();
    expect((await server.call(`/v1/jobs/${asset.id}/thumb`, { key: all })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${asset.id}/thumb`, { key: all, method: 'PUT', body: png(32, 32), headers: { 'content-type': 'image/png' } })).json).toEqual({ saved: true });
    expect((await server.call(`/v1/jobs/${asset.id}`, { key: all })).json).toMatchObject({ has_thumb: true, thumb_url: `/v1/jobs/${asset.id}/thumb` });

    // One address serves them all.
    const types: Record<string, string> = {};
    for (const job of [image, sound, video, asset]) {
      const thumb = await server.call(`/v1/jobs/${job.id}/thumb`, { key: all });
      expect(thumb.status, `${job.kind}: ${thumb.text.slice(0, 200)}`).toBe(200);
      types[job.kind] = String(thumb.headers['content-type']).split(';')[0] as string;
      if (job.kind === 'sound') expect(thumb.text).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 240 80"/);
    }
    expect(types).toEqual({ image: 'image/jpeg', sound: 'image/svg+xml', video: 'image/jpeg', '3d': 'image/jpeg' });
    // The scope of the job's kind still decides: a sound key gets no image thumbnail.
    expect((await server.call(`/v1/jobs/${image.id}/thumb`, { key: keys.sound })).status).toBe(404);

    // favorite: any kind, through PATCH /v1/jobs/{id}; the list can filter on it.
    for (const job of [sound, video, asset]) {
      const patched = await server.call(`/v1/jobs/${job.id}`, { key: all, method: 'PATCH', body: { favorite: true } });
      expect(patched.json, job.kind).toMatchObject({ id: job.id, favorite: true });
    }
    expect((await server.call(`/v1/jobs/${sound.id}`, { key: all, method: 'PATCH', body: { favorite: 'yes' } })).status).toBe(422);
    const starred = await server.call('/v1/jobs?favorites=1', { key: all });
    expect(starred.json.jobs.map((job: { id: string }) => job.id).sort()).toEqual([sound.id, video.id, asset.id].sort());
    expect((await server.call(`/v1/jobs/${video.id}`, { key: all, method: 'PATCH', body: { favorite: false } })).json.favorite).toBe(false);
    expect((await server.call('/v1/jobs?favorites=1&kind=video', { key: all })).json.total).toBe(0);
    // The legacy studios keep their own semantics: their rename route takes a name and nothing else, and their job
    // objects are unchanged (no `favorite`, no `has_thumb` on a sound).
    const renamed = await server.call(`/v1/jobs/${sound.id}`, { port: server.studio.sound, key: all, method: 'PATCH', body: { name: 'Bell', favorite: false } });
    expect(renamed.json).toMatchObject({ id: sound.id, name: 'Bell' });
    expect('favorite' in renamed.json || 'has_thumb' in renamed.json).toBe(false);
    expect((await server.call(`/v1/jobs/${sound.id}`, { key: all })).json).toMatchObject({ name: 'Bell', favorite: true });
  }, 120_000);

  it('to-3d: the unified route refuses with a sentence and a code, the legacy route in the image service\'s words', async () => {
    const both = server.createKey({ name: 'both', scopes: ['images', '3d'] }).key;
    const image = (await server.call('/v1/images/generations', { key: both, body: { prompt: 'opaque' } })).json.id as string;
    await finished(both, image);
    const unified = await server.call(`/v1/images/${image}/to-3d`, { key: both, body: { remove_background: false } });
    expect(unified.status).toBe(422);
    expect(unified.json.error.code).toBe('image_rejected');
    expect(unified.json.error.message).toMatch(/^This picture cannot be made into a 3D model: An image has no transparency and no solid black background\./);
    expect(unified.json.error.message).not.toMatch(/[{}"]|detail/);
    const legacy = await server.call(`/v1/images/${image}/to-3d`, { port: server.studio.images, key: both, body: { remove_background: false } });
    expect(legacy.status).toBe(502);
    expect(legacy.json.detail).toMatch(/^3D Studio refused the image: \{"detail":"Image 1: An image has no transparency and no solid black background\./);
  }, 60_000);

  it('speech: reading the request body does not cancel the job; a client that leaves does', async () => {
    // The voice stand-in takes 1.5 s here, long after the request body was read and the request stream closed.
    const spoken = await server.call('/v1/audio/speech', { key: keys.voice, body: { input: 'Hello there.' } });
    expect([spoken.status, spoken.headers['content-type']], spoken.text.slice(0, 200)).toEqual([200, 'audio/mpeg']);
    const first = String(spoken.headers['x-moonpie-job']);
    expect((await server.call(`/v1/jobs/${first}`, { key: keys.voice })).json.state).toBe('succeeded');

    const payload = JSON.stringify({ input: 'Nobody will hear this.' });
    await new Promise<void>((resolve) => {
      const req = request({ host: '127.0.0.1', port: server.port, path: '/v1/audio/speech', method: 'POST', headers: { authorization: `Bearer ${keys.voice}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } });
      req.on('error', () => resolve());
      req.end(payload);
      setTimeout(() => req.destroy(), 400);
    });
    const deadline = Date.now() + 10_000;
    let state = '';
    while (Date.now() < deadline) {
      const jobs = (await server.call('/v1/jobs?kind=voice&limit=5', { key: keys.voice })).json.jobs as { id: string; state: string }[];
      state = jobs.find((job) => job.id !== first)?.state ?? '';
      if (state === 'cancelled') break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(state).toBe('cancelled');
  }, 60_000);
});
