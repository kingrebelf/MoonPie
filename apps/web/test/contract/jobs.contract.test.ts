/**
 * Contract of the generator surface: every mock route of the Studio answers with the shapes of `@moonpie/shared`
 * (`generators.ts`), at `/v1/...` and under `/api/studio` (the focused studio entry). With `MOONPIE_LIVE_URL` set,
 * the last block runs the same schemas against a real server.
 */
import { describe, expect, it } from 'vitest';
import type { JobCreated, JobList, JobView } from '@moonpie/shared';
import { conforms, harness } from './harness';
import type { Harness } from './harness';
import { LIVE_URL, liveEnabled, liveSession } from './live';
import {
  AvatarPowerSchema, AvatarPresetSchema, AvatarStateSchema, AvatarVoicesSchema, EngineListSchema, ErrorSchema, ImageLibrarySchema, JobCreatedSchema, JobDeletedSchema,
  JobListSchema, JobStreamEventSchema, JobViewSchema, SoundPeaksSchema, StudioInfoSchema,
} from './schemas/jobs';

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Advance the mock clock until the job is in a final state. */
async function finish(h: Harness, id: string, prefix = '', headers?: Record<string, string>): Promise<JobView> {
  for (let i = 0; i < 400; i++) {
    const res = await h.call('GET', `${prefix}/v1/jobs/${id}`, undefined, headers);
    const job = conforms(JobViewSchema, await res.json(), `job ${id}`);
    if (!['queued', 'loading', 'running'].includes(job.state)) return job;
    h.world.tick(1);
  }
  throw new Error(`job ${id} never finished`);
}

describe('generator contract (mock)', () => {
  it('lists the seeded jobs, pages them and filters by kind, state and text', async () => {
    const h = harness();
    const all = conforms(JobListSchema, await h.json('/v1/jobs?limit=200'), 'job list');
    expect(all.total).toBe(all.jobs.length);
    expect(new Set(all.jobs.map((j) => j.kind))).toEqual(new Set(['image', 'cutout', '3d', 'sound', 'music', 'video', 'voice', 'render']));
    expect([...all.jobs].sort((a, b) => b.created_at - a.created_at).map((j) => j.id)).toEqual(all.jobs.map((j) => j.id));
    const page = conforms(JobListSchema, await h.json('/v1/jobs?limit=2&offset=1'), 'job page');
    expect(page.total).toBe(all.total);
    expect(page.jobs.map((j) => j.id)).toEqual(all.jobs.slice(1, 3).map((j) => j.id));
    const pictures = conforms(JobListSchema, await h.json('/v1/jobs?kind=image,cutout'), 'pictures');
    expect(pictures.jobs.every((j) => j.kind === 'image' || j.kind === 'cutout')).toBe(true);
    const failed = conforms(JobListSchema, await h.json('/v1/jobs?state=failed'), 'failed jobs');
    expect(failed.jobs.length).toBeGreaterThan(0);
    expect(failed.jobs.every((j) => j.state === 'failed' && j.error !== null && j.result_url === undefined)).toBe(true);
    expect(conforms(JobListSchema, await h.json('/v1/jobs?q=lighthouse'), 'search').jobs.length).toBe(1);
    conforms(ErrorSchema, await h.json('/v1/jobs?state=nope', { status: 400 }), 'unknown state');
    // Favourites are a field of every job and a filter of the list.
    const starred = conforms(JobListSchema, await h.json('/v1/jobs?favorites=1'), 'favourites');
    expect(starred.jobs.length).toBeGreaterThan(0);
    expect(starred.jobs.every((j) => j.favorite)).toBe(true);
    expect(starred.total).toBe(all.jobs.filter((j) => j.favorite).length);
    conforms(ErrorSchema, await h.json('/v1/jobs/img_doesnotexist00', { status: 404 }), 'unknown job');
    // Finished jobs carry the result routes of their kind, and only those.
    for (const job of all.jobs.filter((j) => j.state === 'succeeded')) {
      expect(job.result_url).toBe(`/v1/jobs/${job.id}/result`);
      // One thumbnail address for every kind that has a picture now (`has_thumb`): images at their old address, the rest at /thumb.
      expect(job.thumb_url !== undefined).toBe(job.has_thumb);
      if (job.kind === 'image' || job.kind === 'cutout') expect(job.thumb_url).toBe(`/v1/images/${job.id}/thumb`);
      else if (job.has_thumb) expect(job.thumb_url).toBe(`/v1/jobs/${job.id}/thumb`);
      expect(job.has_thumb).toBe(job.kind === 'image' || job.kind === 'cutout' || job.kind === 'video' || (job.kind === 'sound' || job.kind === 'music') || (job.kind === '3d' && job.thumb_url !== undefined));
      expect(job.peaks_url !== undefined).toBe((job.kind === 'sound' || job.kind === 'music'));
      expect(job.glb_url !== undefined).toBe(job.kind === '3d');
      expect(job.audio_url !== undefined).toBe((job.kind === 'sound' || job.kind === 'music'));
      expect(job.video_url !== undefined && job.poster_url !== undefined && job.last_frame_url !== undefined).toBe(job.kind === 'video');
    }
  });

  it('creates jobs of every kind with 202, the first job plus ids and jobs', async () => {
    const h = harness({ empty: true });
    const image = conforms(JobCreatedSchema, await h.json('/v1/images/generations', { body: { prompt: 'a red kite', width: 768, height: 512, variations: 2, seed: 11, name: 'Kite' }, status: 202 }), 'image created');
    expect(image.ids).toHaveLength(2);
    expect(image.jobs.map((j) => j.params['seed'])).toEqual([11, 12]);
    expect(image.id).toBe(image.ids[0]);
    expect(image.name).toBe('Kite');
    expect(image.state).toBe('queued');
    const asset = conforms(JobCreatedSchema, await h.json('/v1/assets', { body: { image_base64: PNG, engine: 'trellis2', resolution: '512', params: { ss_steps: 20 } }, status: 202 }), '3d created');
    expect(asset.id.startsWith('a3d_')).toBe(true);
    expect(asset.params).toMatchObject({ engine: 'trellis2', seed: 42, resolution: '512', inputs: 1, params: { ss_steps: 20 } });
    const sound = conforms(JobCreatedSchema, await h.json('/v1/sounds', { body: { prompt: 'door slam', engine: 'sa3', seconds: 3 }, status: 202 }), 'sound created');
    expect(sound.model).toBe('sound-sa3');
    expect(sound.params).toMatchObject({ engine: 'sa3', steps: 8, cfg_scale: 1, normalize: true });
    const video = conforms(JobCreatedSchema, await h.json('/v1/videos', { body: { prompt: 'a slow river', seconds: 2, image: PNG, references: [{ image: PNG, role: 'scene' }] }, status: 202 }), 'video created');
    expect(video.params).toMatchObject({ mode: 'keyframes+references', num_frames: 33, fps: 16, quality: 'quality', steps: 8, width: 832, height: 480 });
    const cutout = conforms(JobCreatedSchema, await h.json('/v1/images/cutout', { body: { image: PNG }, status: 202 }), 'cutout created');
    expect(cutout.kind).toBe('cutout');
    // A cutout shares the image GPU: while the images run, the scheduler says what it waits for.
    h.world.tick(2);
    const waiting = conforms(JobViewSchema, await h.json(`/v1/jobs/${cutout.id}`), 'waiting cutout');
    expect(waiting.state).toBe('queued');
    expect(waiting.queue_position).toBeGreaterThanOrEqual(1);
    expect(waiting.waiting_reason).toMatch(/^waiting for GPU 0: image busy \(\d jobs?\)$/);
  });

  it('answers 422 with one sentence for a request the server would not take', async () => {
    const h = harness({ empty: true });
    const bad: [string, unknown, RegExp][] = [
      ['/v1/images/generations', {}, /prompt is required/],
      ['/v1/images/generations', { prompt: 'x', width: 1000 }, /multiples of 16/],
      ['/v1/images/generations', { prompt: 'x', steps: 50 }, /steps must be a whole number from 1 to 12/],
      ['/v1/images/generations', { prompt: 'x', variations: 5 }, /variations/],
      ['/v1/assets', {}, /Provide image_base64 or images_base64/],
      ['/v1/assets', { image_base64: PNG, engine: 'pixal3d', resolution: '512' }, /1024_cascade/],
      ['/v1/assets', { images_base64: [PNG, PNG], engine: 'pixal3d' }, /single image/],
      ['/v1/sounds', { prompt: 'x' }, /at least 2 characters/],
      ['/v1/sounds', { prompt: 'rain', seconds: 99 }, /seconds must be a number from 0.5 to 47/],
      ['/v1/sounds', { prompt: 'rain', seconds: 40 }, /Maximum length for MOSS-SoundEffect v2.0 is 30 seconds/],
      ['/v1/sounds', { prompt: 'rain', engine: 'other' }, /moss or sa3/],
      ['/v1/videos', { prompt: 'river', seconds: 9 }, /seconds must be a number from 1 to 5/],
      ['/v1/videos', { prompt: 'river', aspect: '2:1' }, /aspect must be/],
    ];
    for (const [path, body, message] of bad) {
      const answer = conforms(ErrorSchema, await h.json(path, { body, status: 422 }), `${path} ${JSON.stringify(body).slice(0, 40)}`);
      expect(answer.error.code).toBe('invalid_request');
      expect(answer.error.message).toMatch(message);
    }
  });

  it('runs a job through its states, streams it, and serves the result routes', async () => {
    const h = harness({ empty: true });
    const made = await h.json<JobCreated>('/v1/sounds', { body: { prompt: 'rain on a tin roof', seconds: 2, seed: 5 }, status: 202 });
    const seen = new Set<string>();
    let job = made as JobView;
    for (let i = 0; i < 200 && ['queued', 'loading', 'running'].includes(job.state); i++) {
      h.world.tick(0.5);
      job = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}`), 'running job');
      seen.add(job.state);
      if (job.state === 'running') {
        expect(job.gpu).toBe(2);
        expect(job.message).toMatch(/^step \d+\/40$/);
        conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/audio`, { status: 409 }), 'audio before it is ready');
        conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'DELETE', status: 409 }), 'delete while running');
      }
    }
    expect([...seen]).toEqual(['queued', 'running', 'succeeded']);
    expect(job.audio_url).toBe(`/v1/jobs/${made.id}/audio`);
    expect(job.files[0]?.name).toBe('audio.wav');

    const events = (await h.sse(`/v1/jobs/${made.id}/events`, 5)).filter((m) => m.comment === null);
    expect(events.map((m) => m.event)).toEqual(['state', 'progress', 'done']);
    const parsed = events.map((m) => conforms(JobStreamEventSchema, JSON.parse(m.data), `event ${m.event}`));
    expect(parsed[2]).toMatchObject({ type: 'done', job: { id: made.id, state: 'succeeded' } });

    const audio = await h.call('GET', `/v1/jobs/${made.id}/audio?format=mp3`);
    expect(audio.status).toBe(200);
    expect(audio.headers.get('Content-Type')).toContain('audio/');
    expect((await audio.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/audio?format=aiff`, { status: 422 }), 'unknown audio format');
    const peaks = conforms(SoundPeaksSchema, await h.json(`/v1/jobs/${made.id}/peaks?points=200`), 'peaks');
    expect(peaks.peaks.length).toBeGreaterThan(20);
    expect((await h.call('GET', `/v1/jobs/${made.id}/result`)).status).toBe(200);
    expect((await h.call('GET', `/v1/jobs/${made.id}/files/audio.wav`)).status).toBe(200);
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/files/nope.wav`, { status: 404 }), 'unknown output');
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/glb`, { status: 404 }), 'glb of a sound');

    const renamed = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'PATCH', body: { name: '  Tin roof  ', favorite: true } }), 'renamed');
    expect(renamed.name).toBe('Tin roof');
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'PATCH', body: { name: 'x'.repeat(81) }, status: 422 }), 'name too long');
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'PATCH', body: { favorite: 'yes' }, status: 422 }), 'favorite not a boolean');
    expect(conforms(JobDeletedSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'DELETE' }), 'deleted').deleted).toBe(made.id);
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}`, { status: 404 }), 'deleted job');
  });

  it('cancels an active job; a cancelled job has no result and can be deleted', async () => {
    const h = harness({ empty: true });
    const made = await h.json<JobCreated>('/v1/videos', { body: { prompt: 'a slow river' }, status: 202 });
    h.world.tick(2);
    const cancelled = conforms(JobViewSchema, await h.json(`/v1/jobs/${made.id}/cancel`, { method: 'POST', body: {} }), 'cancelled');
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.finished_at).not.toBeNull();
    expect(cancelled.video_url).toBeUndefined();
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/video`, { status: 404 }), 'video of a cancelled job');
    conforms(JobDeletedSchema, await h.json(`/v1/jobs/${made.id}`, { method: 'DELETE' }), 'deleted');
  });

  it('runs a job again with the same settings, a new seed or a new prompt', async () => {
    const h = harness({ empty: true });
    const made = await h.json<JobCreated>('/v1/images/generations', { body: { prompt: 'a lantern', seed: 11 }, status: 202 });
    await finish(h, made.id);
    const same = conforms(JobCreatedSchema, await h.json(`/v1/jobs/${made.id}/rerun`, { method: 'POST', body: {}, status: 202 }), 'rerun');
    expect(same.id).not.toBe(made.id);
    expect(same.params).toMatchObject({ prompt: 'a lantern', seed: 11 });
    const changed = conforms(JobCreatedSchema, await h.json(`/v1/jobs/${made.id}/rerun`, { method: 'POST', body: { seed: 5, prompt: 'a red lantern' }, status: 202 }), 'rerun with changes');
    expect(changed.params).toMatchObject({ prompt: 'a red lantern', seed: 5 });
    conforms(ErrorSchema, await h.json(`/v1/jobs/${made.id}/rerun`, { method: 'POST', body: { seed: 'soon' }, status: 422 }), 'bad seed');
    conforms(ErrorSchema, await h.json('/v1/jobs/img_doesnotexist00/rerun', { method: 'POST', body: {}, status: 404 }), 'unknown job');
    await finish(h, same.id);
  });

  it('serves the image library, favourites, files, and the 3D and video routes', async () => {
    const h = harness();
    const library = conforms(ImageLibrarySchema, await h.json('/v1/images?limit=200'), 'image library');
    expect(library.images.every((j) => j.kind === 'image' || j.kind === 'cutout')).toBe(true);
    const starred = conforms(ImageLibrarySchema, await h.json('/v1/images?favorites=1'), 'favourites');
    expect(starred.total).toBe(2);
    const picture = library.images.find((j) => j.state === 'succeeded' && j.kind === 'image' && !starred.images.some((s) => s.id === j.id)) as JobView;
    conforms(JobViewSchema, await h.json(`/v1/images/${picture.id}`, { method: 'PATCH', body: { favorite: true } }), 'starred image');
    expect(conforms(ImageLibrarySchema, await h.json('/v1/images?favorites=true'), 'favourites after').total).toBe(3);
    for (const path of [picture.thumb_url as string, picture.result_url as string, `/v1/images/${picture.id}/file?format=webp&width=512`]) {
      const res = await h.call('GET', path);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('Content-Type'), path).toContain('image/');
    }
    conforms(ErrorSchema, await h.json(`/v1/images/${picture.id}/file?format=gif`, { status: 422 }), 'unknown image format');
    const cut = conforms(JobCreatedSchema, await h.json('/v1/images/cutout', { body: { image_id: picture.id }, status: 202 }), 'cutout of a library image');
    expect(cut.parent_id).toBe(picture.id);
    conforms(ErrorSchema, await h.json('/v1/images/cutout', { body: { image_id: 'img_missing000000' }, status: 404 }), 'cutout of nothing');
    const to3d = await h.json<{ job_id: string; cutout_id: string | null; studio_url: string | null }>(`/v1/images/${picture.id}/to-3d`, { body: { resolution: '512', seed: 7 }, status: 202 });
    expect(to3d.cutout_id).toMatch(/^img_/);
    expect(conforms(JobViewSchema, await h.json(`/v1/jobs/${to3d.job_id}`), '3D job from a library image')).toMatchObject({ kind: '3d', params: { seed: 7, resolution: '512', inputs: 1 } });
    expect(await h.json(`/v1/images/${picture.id}`, { method: 'DELETE' })).toEqual({ deleted: picture.id, already_deleted: false });
    expect(await h.json(`/v1/images/${picture.id}`, { method: 'DELETE' })).toEqual({ deleted: picture.id, already_deleted: true });

    const engines = conforms(EngineListSchema, await h.json('/v1/engines'), 'engines');
    expect(engines.engines.map((e) => e.id)).toEqual(['trellis2', 'pixal3d']);
    const all = await h.json<JobList>('/v1/jobs?limit=200&state=succeeded');
    const model = all.jobs.find((j) => j.kind === '3d') as JobView;
    const glb = await h.call('GET', model.glb_url as string);
    expect(glb.headers.get('Content-Type')).toBe('model/gltf-binary');
    expect(new TextDecoder().decode((await glb.arrayBuffer()).slice(0, 4))).toBe('glTF');
    expect((await h.call('GET', model.geometry_url as string)).status).toBe(200);
    conforms(ErrorSchema, await h.json(`/v1/jobs/${model.id}/thumb`, { status: 404 }), 'no thumbnail yet');
    expect(await h.json(`/v1/jobs/${model.id}/thumb`, { method: 'PUT', body: {} })).toEqual({ saved: true });
    expect((await h.call('GET', `/v1/jobs/${model.id}/thumb`)).status).toBe(200);
    const clip = all.jobs.find((j) => j.kind === 'video') as JobView;
    for (const path of [clip.video_url, clip.poster_url, clip.last_frame_url]) expect((await h.call('GET', path as string)).status, path).toBe(200);
  });

  it('speaks: the answer is the audio itself and names the job it kept', async () => {
    const h = harness({ empty: true });
    const res = await h.call('POST', '/v1/audio/speech', { input: 'Hello from the mock.', voice: 'af_heart', response_format: 'wav' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('audio/');
    const id = res.headers.get('X-MoonPie-Job') ?? '';
    expect(id.startsWith('tts_')).toBe(true);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000);
    const job = conforms(JobViewSchema, await h.json(`/v1/jobs/${id}`), 'voice job');
    expect(job).toMatchObject({ kind: 'voice', state: 'succeeded', op: 'speech', params: { input: 'Hello from the mock.', voice: 'af_heart', response_format: 'wav' } });
    expect((await h.call('GET', job.result_url as string)).status).toBe(200);
    // The OpenAI dialect for its errors.
    const bad = await h.call('POST', '/v1/audio/speech', { input: '' });
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: { type: string } }).error.type).toBe('invalid_request_error');
  });

  it('transcribes: the OpenAI json answer with the text', async () => {
    const h = harness({ empty: true });
    const res = await h.call('POST', '/v1/audio/transcriptions', {});
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text: string }).text).toMatch(/\w/);
  });

  it('answers the avatar surface: state, schema, presets, voices, power, and a turn only while it is on', async () => {
    const h = harness();
    const state = conforms(AvatarStateSchema, await h.json('/v1/avatars/state'), 'avatar state');
    expect(state.power.state).toBe('off');
    const schema = await h.json<{ groups: { id: string }[]; defaults: Record<string, unknown> }>('/v1/avatars/schema');
    expect(schema.groups.map((g) => g.id)).toEqual(['look', 'voice', 'personality', 'rules', 'conversation', 'vision']);
    expect(schema.defaults['look']).toBe('maya');
    const presets = await h.json<{ presets: unknown[] }>('/v1/avatars/presets');
    expect(presets.presets.length).toBe(5);
    for (const preset of presets.presets) conforms(AvatarPresetSchema, preset, 'avatar preset');
    conforms(AvatarVoicesSchema, await h.json('/v1/avatars/voices'), 'avatar voices');
    // Errors on /v1/avatars have the Moon-Pie shape (the legacy `{"detail"}` body is only on /avatar/api).
    const off = conforms(ErrorSchema, await h.json('/v1/avatars/turn', { body: { session: 'abcd', say: 'hi' }, status: 409 }), 'turn while off');
    expect(off.error.message).toBe('The avatar is off. Turn it on first.');
    const starting = conforms(AvatarPowerSchema, await h.json('/v1/avatars/power', { body: { on: true } }), 'avatar power on');
    expect(starting.state).toBe('starting');
    conforms(AvatarStateSchema, await h.json('/v1/avatars/state'), 'avatar state while starting');
    conforms(AvatarPowerSchema, await h.json('/v1/avatars/power', { body: { on: false } }), 'avatar power off');
  });

  it('mounts the same routes under /api/studio for the focused entry, by API key and for that studio only', async () => {
    const h = harness();
    const info = conforms(StudioInfoSchema, await h.json('/api/studio/info'), 'studio info');
    expect(info.kind).toBe('images');
    conforms(ErrorSchema, await h.json('/api/studio/v1/jobs?limit=1', { status: 401 }), 'no key');
    const key = { Authorization: 'Bearer mp_demo_1234567890' };
    const denied = await h.call('GET', '/api/studio/v1/jobs?limit=1', undefined, { Authorization: 'Bearer mp_noscope_12345678' });
    expect(denied.status).toBe(403);
    expect(conforms(ErrorSchema, await denied.json(), 'key without the scope').error.code).toBe('scope_denied');
    expect((await h.call('GET', '/api/studio/v1/jobs?limit=1', undefined, { Authorization: 'Bearer mp_wrong_123456789' })).status).toBe(401);
    const list = conforms(JobListSchema, await (await h.call('GET', '/api/studio/v1/jobs?limit=200', undefined, key)).json(), 'studio job list');
    expect(list.jobs.length).toBeGreaterThan(0);
    expect(list.jobs.every((j) => j.kind === 'image' || j.kind === 'cutout')).toBe(true);
    const made = await h.call('POST', '/api/studio/v1/images/generations', { prompt: 'a paper boat' }, key);
    expect(made.status).toBe(202);
    const job = conforms(JobCreatedSchema, await made.json(), 'studio image created');
    const done = await finish(h, job.id, '/api/studio', key);
    expect(done.state).toBe('succeeded');
    expect((await h.call('GET', `/api/studio${done.thumb_url as string}`, undefined, key)).status).toBe(200);
    // A job of another studio does not exist here.
    const all = await h.json<JobList>('/v1/jobs?kind=sound&limit=1');
    expect((await h.call('GET', `/api/studio/v1/jobs/${(all.jobs[0] as JobView).id}`, undefined, key)).status).toBe(404);
  });
});

describe.skipIf(!liveEnabled)(`generator contract against ${LIVE_URL || 'a real server'}`, () => {
  it('answers lists, a created job, its stream and its result with the shared shapes', async () => {
    const live = await liveSession();
    const list = conforms(JobListSchema, await live.json('/v1/jobs?limit=50'), 'live job list');
    expect(list.total).toBeGreaterThanOrEqual(list.jobs.length);
    conforms(ImageLibrarySchema, await live.json('/v1/images?limit=20'), 'live image library');
    conforms(EngineListSchema, await live.json('/v1/engines'), 'live engines');
    conforms(AvatarStateSchema, await live.json('/v1/avatars/state'), 'live avatar state');
    conforms(AvatarVoicesSchema, await live.json('/v1/avatars/voices'), 'live avatar voices');
    conforms(ErrorSchema, await live.json('/v1/sounds', { body: { prompt: 'rain', seconds: 99 }, status: 422 }), 'live validation error');
    const made = conforms(JobCreatedSchema, await live.json('/v1/sounds', { body: { prompt: 'contract test: rain on a tin roof', seconds: 1 }, status: 202 }), 'live sound created');
    const stream = await live.call('GET', `/v1/jobs/${made.id}/events`);
    const text = await stream.text();
    const events = text.split('\n\n').filter((block) => block.includes('data: ')).map((block) => JSON.parse(block.slice(block.indexOf('data: ') + 6)) as unknown);
    const parsed = events.map((event) => conforms(JobStreamEventSchema, event, 'live job event'));
    expect(parsed.at(-1)?.type).toBe('done');
    const job = conforms(JobViewSchema, await live.json(`/v1/jobs/${made.id}`), 'live finished job');
    expect(job.state).toBe('succeeded');
    conforms(SoundPeaksSchema, await live.json(`/v1/jobs/${made.id}/peaks`), 'live peaks');
    expect((await live.call('GET', job.audio_url as string)).status).toBe(200);
    conforms(JobViewSchema, await live.json(`/v1/jobs/${made.id}`, { method: 'PATCH', body: { name: 'contract test' } }), 'live renamed');
    conforms(JobDeletedSchema, await live.json(`/v1/jobs/${made.id}`, { method: 'DELETE' }), 'live deleted');
  }, 120_000);
});
