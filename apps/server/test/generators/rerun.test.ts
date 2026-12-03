import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobRecord } from '../../src/generators/jobs.js';
import { missingInput, rerunOverrides, rerunRefusal, specPaths } from '../../src/generators/rerun.js';
import { pictureModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

const record = (patch: Partial<JobRecord> & { meta?: Record<string, unknown>; spec?: Record<string, unknown> }): JobRecord => ({
  id: 'img_abcdefgh12', kind: 'image', model: 'image', state: 'succeeded', cls: 'interactive', keyId: 'k', userId: null, progress: 1, message: null,
  params: { op: 'generate', spec: patch.spec ?? { prompt: 'x', seed: 1 }, public: {}, meta: patch.meta ?? {}, lease: true, attempts: 1, files: [], result: {} },
  outputs: [], error: null, replica: null, gpu: null, createdAt: 0, startedAt: null, finishedAt: null, ...patch,
} as JobRecord);

describe('rerun: the pure parts', () => {
  it('checks the overrides by kind', () => {
    expect(rerunOverrides({}, 'image')).toEqual({});
    expect(rerunOverrides({ seed: 7, prompt: '  a fox ', name: ' Fox ' }, 'image')).toEqual({ seed: 7, prompt: 'a fox', name: 'Fox' });
    const random = rerunOverrides({ seed: 'random' }, 'video').seed as number;
    expect(Number.isInteger(random) && random >= 0).toBe(true);
    expect(() => rerunOverrides({ seed: -1 }, 'image')).toThrow(/seed must be/);
    expect(() => rerunOverrides({ seed: 1.5 }, 'sound')).toThrow(/seed must be/);
    expect(() => rerunOverrides({ seed: 3 }, 'cutout')).toThrow(/no seed/);
    expect(() => rerunOverrides({ prompt: 'a chair' }, '3d')).toThrow(/3D job has no prompt/);
    expect(() => rerunOverrides({ prompt: ' ' }, 'image')).toThrow(/blank/);
    expect(() => rerunOverrides({ prompt: 'a' }, 'video')).toThrow(/at least 2/);
    expect(() => rerunOverrides({ prompt: 'x'.repeat(601) }, 'sound')).toThrow(/at most 600/);
    expect(() => rerunOverrides({ name: 'x'.repeat(81) }, 'image')).toThrow(/name must be/);
    expect(rerunOverrides({ name: null }, 'image')).toEqual({ name: null });
  });

  it('finds and rewrites every path reference of a spec', () => {
    const spec = { prompt: 'p', keyframes: [{ image: { path: '/o/video/a/inputs/keyframe-0.png' }, position: 0 }], references: [{ image: { path: '/o/video/a/inputs/reference-0-scene.png' }, role: 'scene' }], reference_audio: null };
    const refs = specPaths(spec);
    expect(refs.map((ref) => ref.get())).toEqual(['/o/video/a/inputs/keyframe-0.png', '/o/video/a/inputs/reference-0-scene.png']);
    refs[0]?.set('/o/video/b/inputs/keyframe-0.png');
    expect(spec.keyframes[0]?.image.path).toBe('/o/video/b/inputs/keyframe-0.png');
  });

  it('says when an input file is gone or outside the outputs', () => {
    const outputs = mkdtempSync(join(tmpdir(), 'mp-rerun-'));
    try {
      const job = join(outputs, 'images', 'img_abcdefgh12');
      mkdirSync(join(job, 'inputs'), { recursive: true });
      const upload = join(job, 'inputs', 'reference-0.png');
      writeFileSync(upload, 'x');
      const library = join(outputs, 'images', 'img_other12345', 'image.png');
      expect(missingInput([upload], outputs, job)).toBeNull();
      expect(missingInput([upload, library], outputs, job)).toMatch(/deleted from the library/);
      expect(missingInput([join(job, 'inputs', 'gone.png')], outputs, job)).toMatch(/files this job was made from are gone/);
      expect(missingInput(['/etc/passwd'], outputs, job)).toMatch(/outside/);
      expect(missingInput([join(outputs, '..', 'x.png')], outputs, job)).toMatch(/outside/);
    } finally {
      rmSync(outputs, { recursive: true, force: true });
    }
  });

  it('refuses what cannot be repeated from the record', () => {
    expect(rerunRefusal(record({}))).toBeNull();
    expect(rerunRefusal(record({ kind: 'voice' }))).toMatch(/form/);
    expect(rerunRefusal(record({ kind: 'avatar' }))).toMatch(/avatar panel/);
    expect(rerunRefusal(record({ meta: { hidden: true } }))).toMatch(/helper job/);
    expect(rerunRefusal(record({ meta: { imported: { source: 'ai3d' } } }))).toMatch(/old studio/);
    expect(rerunRefusal(record({ spec: {} }))).toMatch(/did not keep/);
  });
});

describe('POST /v1/jobs/{id}/rerun', () => {
  let server: GenServer;
  let owner: string;
  let other: string;
  let soundOnly: string;
  const picture = png(96, 96, 'opaque').toString('base64');
  const finished = (key: string, id: string): Promise<Record<string, any>> => waitJob(server, key, id, { timeoutMs: 40000 }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const files = (id: string): string[] => {
    const job = server.generators.jobs?.get(id);
    const dir = job ? join(server.generators.jobs!.dirOf(job), 'inputs') : '';
    return dir && existsSync(dir) ? readdirSync(dir).sort() : [];
  };

  beforeAll(async () => {
    server = await startGenServer({ workerPortBase: 9880, models: pictureModels() });
    owner = server.createKey({ name: 'owner' }).key;
    other = server.createKey({ name: 'other' }).key;
    soundOnly = server.createKey({ name: 'sound', scopes: ['sound'] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
  });

  it('runs an image again with its uploaded reference, a new seed and prompt, without uploading it again', async () => {
    const first = await server.call('/v1/images/generations', { key: owner, body: { prompt: 'a red kettle', seed: 5, reference_images_base64: [picture], name: 'Kettle' } });
    expect(first.status).toBe(202);
    const id = first.json.id as string;
    await finished(owner, id);
    expect(files(id)).toEqual(['reference-0.png']);

    const again = await server.call(`/v1/jobs/${id}/rerun`, { key: owner, body: { seed: 99, prompt: 'a blue kettle' } });
    expect(again.status).toBe(202);
    const copy = again.json.id as string;
    expect(copy).not.toBe(id);
    expect(again.json).toMatchObject({ kind: 'image', name: 'Kettle' });
    expect(again.json.params).toMatchObject({ seed: 99, prompt: 'a blue kettle', references: 1 });
    expect(files(copy)).toEqual(['reference-0.png']);
    const done = await finished(owner, copy);
    expect(done.state).toBe('succeeded');
    expect(server.generators.jobs?.get(copy)?.params.meta.rerun_of).toBe(id);

    // An exact repeat keeps the seed and prompt, but not the old job's webhook state or log excerpt (SEC-36).
    const jobs = server.generators.jobs!;
    jobs.patchMeta(jobs.get(id)!, { callback: { url: 'https://hook.example/x', status: 'delivered' }, log_excerpt: 'old log' });
    const same = await server.call(`/v1/jobs/${id}/rerun`, { key: owner, body: {} });
    expect(same.json.params).toMatchObject({ seed: 5, prompt: 'a red kettle' });
    const sameMeta = jobs.get(same.json.id as string)!.params.meta;
    expect([sameMeta.callback, sameMeta.log_excerpt]).toEqual([undefined, undefined]);
    await finished(owner, same.json.id as string);

    // The copy has its own inputs: deleting the first job does not break it.
    expect((await server.call(`/v1/jobs/${id}`, { key: owner, method: 'DELETE' })).status).toBeLessThan(300);
    expect(files(copy)).toEqual(['reference-0.png']);
    const third = await server.call(`/v1/jobs/${copy}/rerun`, { key: owner, body: {} });
    expect(third.status).toBe(202);
    await finished(owner, third.json.id as string);
  });

  it('runs a video again with its keyframe and serves the copied input', async () => {
    const first = await server.call('/v1/videos', { key: owner, body: { prompt: 'waves on a beach', image: picture, seconds: 2 } });
    expect(first.status).toBe(202);
    const id = first.json.id as string;
    await finished(owner, id);
    const again = await server.call(`/v1/jobs/${id}/rerun`, { key: owner, body: { seed: 'random' } });
    expect(again.status).toBe(202);
    const copy = again.json.id as string;
    expect(files(copy)).toEqual(files(id));
    expect(files(copy).length).toBe(1);
    const input = await server.call(`/v1/jobs/${copy}/inputs/keyframe-0.png`, { key: owner });
    expect(input.status).toBe(200);
    await finished(owner, copy);
  });

  it("refuses other people's jobs, kinds outside the key's scopes, and bad overrides", async () => {
    const id = (await server.call('/v1/images/generations', { key: owner, body: { prompt: 'a lamp' } })).json.id as string;
    await finished(owner, id);
    expect((await server.call(`/v1/jobs/${id}/rerun`, { key: other, body: {} })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${id}/rerun`, { key: soundOnly, body: {} })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${id}/rerun`, { body: {} })).status).toBe(401);
    expect((await server.call('/v1/jobs/img_doesnotexist1/rerun', { key: owner, body: {} })).status).toBe(404);
    const bad = await server.call(`/v1/jobs/${id}/rerun`, { key: owner, body: { seed: 'soon' } });
    expect([bad.status, bad.json.error.code]).toEqual([422, 'invalid_request']);
  });

  it('is on the image studio page surface too, scoped to that studio', async () => {
    const id = (await server.call('/v1/images/generations', { key: owner, body: { prompt: 'a cup' } })).json.id as string;
    await finished(owner, id);
    const viaStudio = await server.call(`/api/studio/v1/jobs/${id}/rerun`, { port: server.studio.images, key: owner, body: {} });
    expect(viaStudio.status).toBe(202);
    await finished(owner, viaStudio.json.id as string);
    expect((await server.call(`/api/studio/v1/jobs/${id}/rerun`, { port: server.studio.sound, key: owner, body: {} })).status).toBe(404);
  });
});
