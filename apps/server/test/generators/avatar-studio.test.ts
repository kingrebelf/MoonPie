/**
 * The Avatar studio (docs/AVATAR-STUDIO.md) against the GPU-free fake worker: profiles, clip uploads and their
 * checks, preparation, training and talking videos, ownership and incognito. Plus the request rules on their own and
 * the specs checked against the real worker manifests (the fake skips the schema).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkSegments, MAX_TRANSLATE_SEGMENTS, segmentsFromText } from '../../src/generators/avatar-translate.js';
import { AVATAR_RENDER_DEFAULTS } from '@moonpie/shared';
import { cleanSettings, liveVoiceSettings, readiness, renderSpec } from '../../src/generators/avatar-studio.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { fakeModel, machineModels, REPO, startGenServer, waitJob, type GenServer } from './helpers.js';

/** A tiny WAV (RIFF header + silence): enough for the server's type check. */
function wav(seconds = 0.5): Buffer {
  const rate = 16000;
  const data = Buffer.alloc(Math.round(rate * seconds) * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8);
  head.write('fmt ', 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Enough of an MP4 for the type check (`ftyp` box). */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(4096, 1)]);

describe('avatar studio: request rules', () => {
  it('checks settings and leaves out what was not sent', () => {
    expect(cleanSettings({ engine: 'talk', gesture: 0.7, eye_contact: false, unknown: 1 })).toEqual({ engine: 'talk', gesture: 0.7, eye_contact: false });
    expect(() => cleanSettings({ gesture: 2 })).toThrow(/gesture/);
    expect(() => cleanSettings({ resolution: 999 })).toThrow(/resolution/);
    expect(() => cleanSettings({ background_color: 'red' })).toThrow(/background_color/);
    expect(() => cleanSettings({ emotion: 'angry' })).toThrow(/emotion/);
  });

  it('puts a reviewed translation back on the original lines', () => {
    const lines = [{ start: 0, end: 1, text: 'Hi.' }, { start: 2, end: 4, text: 'Welcome.' }];
    expect(segmentsFromText('Hola.\nBienvenidos.', lines)).toEqual([{ start: 0, end: 1, text: 'Hola.' }, { start: 2, end: 4, text: 'Bienvenidos.' }]);
    expect(segmentsFromText('Hola, bienvenidos.', lines)).toEqual([{ start: 0, end: 4, text: 'Hola, bienvenidos.' }]);
    expect(segmentsFromText('Hola', [])).toEqual([{ start: 0, end: 0, text: 'Hola' }]);
  });

  it('bounds the timed lines of a video translation (SEC-11)', () => {
    const line = (start: number, end: number, text = 'Hola.') => ({ start, end, text });
    expect(checkSegments([line(0, 1), line(2, 2)], 10)).toEqual([line(0, 1), line(2, 2)]);
    expect(() => checkSegments(Array.from({ length: MAX_TRANSLATE_SEGMENTS + 1 }, () => line(0, 1)), 10)).toThrow(/at most 500/);
    expect(() => checkSegments([line(2, 1)], 10)).toThrow(/end not before start/);
    expect(() => checkSegments([line(0, 16)], 10)).toThrow(/within the video/);
    expect(() => checkSegments([line(-1, 1)], 10)).toThrow(/within the video/);
    expect(() => checkSegments([line(0, Number.POSITIVE_INFINITY)], 10)).toThrow(/within the video/);
    expect(() => checkSegments([line(0, 1, '')], 10)).toThrow(/1 to 4096/);
    expect(() => checkSegments([line(0, 1, 'x'.repeat(4097))], 10)).toThrow(/1 to 4096/);
    expect(() => checkSegments([{ start: '0', end: 1, text: 'a' }], 10)).toThrow(/segments must be/);
    expect(() => checkSegments([], 10)).toThrow(/segments must be/);
    // A video of unknown length still has a bound (an hour).
    expect(() => checkSegments([line(0, 300_000)], 0)).toThrow(/within the video/);
  });

  it('maps a profile voice onto the live avatar engines', () => {
    expect(liveVoiceSettings('v0123abcd')).toEqual({ engine: 'chatterbox', sample: 'v0123abcd' });
    expect(liveVoiceSettings('af_heart')).toEqual({ engine: 'kokoro', voice: 'af_heart' });
    expect(liveVoiceSettings('b0123abcd')).toEqual({});
    expect(liveVoiceSettings(null)).toEqual({});
  });

  it('counts usable footage per step', () => {
    const clip = (seconds: number, verdict: 'good' | 'ok' | 'bad', step: string | null = 'talk', still = false) => ({
      seconds, still, step: step as never, analysis: { state: 'done' as const, verdict, checks: [], job_id: 'x', error: null },
    });
    const r = readiness([clip(100, 'good'), clip(20, 'ok', 'gestures'), clip(500, 'bad'), clip(0, 'good', null, true)]);
    expect(r).toMatchObject({ usable_seconds: 120, instant_ready: true, train_ready: true, train_recommended: false });
    expect(r.missing_steps).toEqual(['gestures', 'turns', 'expressions', 'idle']);
  });

  it('builds specs the real worker accepts', () => {
    const video = JSON.parse(readFileSync(join(REPO, 'workers/avatar-video/manifest.json'), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
    const prep = JSON.parse(readFileSync(join(REPO, 'workers/avatar-prep/manifest.json'), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
    const render = { ...renderSpec({ ...AVATAR_RENDER_DEFAULTS, engine: 'talk', background: 'replace', background_color: '#112233', seed: 7 }), profile_dir: '/x/p', audio: { pending: true } };
    expect(validate(video.ops.render!.job_schema, render)).toMatchObject({ engine: 'talk', seed: 7, keep_work: false });
    expect(validate(video.ops.render!.job_schema, { ...render, lipsync_weights: { path: '/x/w.safetensors' }, portrait: { path: '/x/p.png' } })).toBeTruthy();
    expect(() => validate(video.ops.render!.job_schema, { ...render, gesture: 3 })).toThrow();
    expect(validate(video.ops.train!.job_schema, { profile_dir: '/x/p', lr: 1e-5, pixel_loss: true })).toMatchObject({ max_pieces: 400, steps: 800 });
    expect(validate(prep.ops.analyze!.job_schema, { file: { path: '/x/c.mp4' }, still: false, step: 'talk', framing: 'half_body' })).toBeTruthy();
    expect(validate(prep.ops.prepare_profile!.job_schema, { profile_dir: '/x/p', clips: [{ id: 'cabc123def0', path: '/x/c.mp4', step: null, still: false }], force: false })).toBeTruthy();
  });
});

describe('avatar studio: profiles, clips, training and videos', () => {
  let server: GenServer;
  let key: string;
  let ownerKey: unknown;
  let other: string;

  beforeAll(async () => {
    server = await startGenServer({
      workerPortBase: 9900,
      models: machineModels({
        'avatar-prep': fakeModel({ kind: 'avatar', vram_mb: 0, files: [{ name: 'report.json' }], duration_s: 0.1, extra: { gpus_per_replica: 0 } }),
        'avatar-video': fakeModel({ kind: 'avatar', eligible: [3, 2, 1], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 8192 }, { name: 'poster.jpg' }, { name: 'lipsync.safetensors' }], duration_s: 0.3 }),
      }),
    });
    const owner = server.createKey({ name: 'owner', daily_job_quota: 100 });
    key = owner.key;
    ownerKey = owner.api_key;
    other = server.createKey({ name: 'other' }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const profileFile = (id: string): string => join(server.home, 'outputs', 'avatar', 'profiles', id, 'profile.json');

  async function makeProfile(name = 'Me'): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const res = await server.call('/v1/avatars/profiles', { key, body: { name, consent: true, framing: 'half_body' } });
    expect(res.status, res.text).toBe(201);
    return res.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  async function upload(id: string, step = 'talk'): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const res = await server.call(`/v1/avatars/profiles/${id}/clips?step=${step}&name=take`, { key, body: MP4, headers: { 'content-type': 'video/mp4' } });
    expect(res.status, res.text).toBe(201);
    return res.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  it('needs consent and a name; a profile is its owner\'s', async () => {
    expect((await server.call('/v1/avatars/profiles', { key, body: { name: 'Me' } })).status).toBe(422);
    expect((await server.call('/v1/avatars/profiles', { key, body: { consent: true } })).status).toBe(422);
    const made = await makeProfile();
    expect(made).toMatchObject({ name: 'Me', owner: 'you', clips: [], prepare: { state: 'none' }, readiness: { instant_ready: false } });
    expect((await server.call(`/v1/avatars/profiles/${made.id}`, { key: other })).status).toBe(404);
    const list = await server.call('/v1/avatars/profiles', { key: other });
    expect(list.json.profiles).toEqual([]);
    const renamed = await server.call(`/v1/avatars/profiles/${made.id}`, { key, method: 'PATCH', body: { name: 'Me, office', settings: { engine: 'talk', gesture: 0.8 } } });
    expect(renamed.json).toMatchObject({ name: 'Me, office', settings: { engine: 'talk', gesture: 0.8 } });
    expect((await server.call(`/v1/avatars/profiles/${made.id}`, { key, method: 'PATCH', body: { settings: { fps: 7 } } })).status).toBe(422);
  });

  it('checks every upload on the CPU worker and refuses what is not footage', async () => {
    const profile = await makeProfile('Uploads');
    const bad = await server.call(`/v1/avatars/profiles/${profile.id}/clips`, { key, body: Buffer.from('not a video at all, really'), headers: { 'content-type': 'application/octet-stream' } });
    expect(bad.status).toBe(415);
    const clip = await upload(profile.id, 'gestures');
    expect(clip).toMatchObject({ step: 'gestures', still: false, mime: 'video/mp4', analysis: { state: 'queued' } });
    const job = await waitJob(server, key, clip.analysis.job_id);
    expect(job).toMatchObject({ state: 'succeeded', model: 'avatar-prep' });
    expect(server.generators.jobs!.get(job.id)!.params.meta).toMatchObject({ logical_op: 'analyze', hidden: true, clip_id: clip.id });
    const view = await server.call(`/v1/avatars/profiles/${profile.id}`, { key });
    expect(view.json.clips[0].analysis.state).toBe('done');
    const file = await server.call(`/v1/avatars/profiles/${profile.id}/clips/${clip.id}/file`, { key });
    expect(file.status).toBe(200);
    expect(file.raw.length).toBe(MP4.length);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/clips/${clip.id}`, { key, method: 'DELETE' })).status).toBe(200);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}`, { key })).json.clips).toEqual([]);
  });

  it('writes a raw clip upload to disk as it arrives; refuses pictures too large or of unknown size (SEC-35)', async () => {
    const profile = await makeProfile('Streamed');
    const clipsDir = join(server.home, 'outputs', 'avatar', 'profiles', profile.id, 'clips');
    // 24 MB in one body: on disk byte for byte, no partial file left over.
    const big = Buffer.concat([MP4, Buffer.alloc(24 * 1024 * 1024, 7)]);
    const res = await server.call(`/v1/avatars/profiles/${profile.id}/clips?step=talk`, { key, body: big, headers: { 'content-type': 'video/mp4' } });
    expect(res.status, res.text).toBe(201);
    expect(res.json).toMatchObject({ bytes: big.length, mime: 'video/mp4' });
    expect(readFileSync(join(clipsDir, `${res.json.id}.mp4`)).equals(big)).toBe(true);
    // Multipart still works (parsed whole).
    const boundary = 'xYzBoundary';
    const multipart = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\nFrom a form\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="me.mp4"\r\nContent-Type: video/mp4\r\n\r\n`),
      MP4,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const form = await server.call(`/v1/avatars/profiles/${profile.id}/clips`, { key, body: multipart, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(form.status, form.text).toBe(201);
    expect(form.json).toMatchObject({ name: 'From a form', bytes: MP4.length });
    // A PNG header that declares 20000 x 20000, and a TIFF whose size cannot be read.
    const huge = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('00004e2000004e20', 'hex'), Buffer.from('0806000000', 'hex'), Buffer.alloc(64)]);
    const refused = await server.call(`/v1/avatars/profiles/${profile.id}/clips`, { key, body: huge, headers: { 'content-type': 'image/png' } });
    expect(refused.status).toBe(422);
    expect(refused.json.error.message).toMatch(/larger than 8192 px/);
    const tiff = Buffer.concat([Buffer.from('II*\0', 'latin1'), Buffer.alloc(64)]);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/clips`, { key, body: tiff, headers: { 'content-type': 'image/tiff' } })).status).toBe(422);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/clips?step=nope`, { key, body: MP4, headers: { 'content-type': 'video/mp4' } })).status).toBe(422);
    expect(readdirSync(clipsDir).filter((name) => name.endsWith('.upload'))).toEqual([]);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}`, { key })).json.clips).toHaveLength(2);
    // The portrait of a video is held to the same limit.
    const portrait = await server.call('/v1/avatars/videos', { key, body: { portrait: huge.toString('base64'), audio: wav().toString('base64') } });
    expect(portrait.status).toBe(422);
  });

  it('makes a video from uploaded speech: prepares the footage first, then renders on the GPU worker', async () => {
    const profile = await makeProfile('Video');
    const clip = await upload(profile.id);
    await waitJob(server, key, clip.analysis.job_id);
    const res = await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, audio: wav().toString('base64'), gesture: 0.9, background: 'blur', resolution: 720 } });
    expect(res.status, res.text).toBe(202);
    expect(res.json).toMatchObject({ kind: 'avatar', model: 'avatar-video' });
    const done = await waitJob(server, key, res.json.id, { timeoutMs: 30_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.video_url).toBe(`/v1/avatars/videos/${done.id}/video`);
    expect(done.params).toMatchObject({ profile_id: profile.id, gesture: 0.9, background: 'blur', resolution: 720 });
    const record = server.generators.jobs!.get(done.id)!;
    expect(record.params.public).toMatchObject({ engine: 'lipsync', gesture: 0.9, profile_id: profile.id });
    expect(record.params.meta.audio_file as string).toMatch(/inputs\/speech\.wav$/);
    const prepared = await server.call(`/v1/avatars/profiles/${profile.id}`, { key });
    expect(prepared.json.prepare.state).toBe('done');
    const video = await server.call(`/v1/avatars/videos/${done.id}/video`, { key });
    expect(video.status).toBe(200);
    expect(video.headers['content-type']).toBe('video/mp4');
    const listed = await server.call('/v1/avatars/videos', { key });
    expect(listed.json.videos.map((v: { id: string }) => v.id)).toContain(done.id);
    expect((await server.call(`/v1/avatars/videos/${done.id}`, { key: other })).status).toBe(404);
  });

  it('chains a script through a narration job', async () => {
    const profile = await makeProfile('Script');
    const clip = await upload(profile.id);
    await waitJob(server, key, clip.analysis.job_id);
    const res = await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, script: 'Hello there. This is a test of the avatar studio.', voice: 'af_heart' } });
    expect(res.status, res.text).toBe(202);
    const record = server.generators.jobs!.get(res.json.id)!;
    const speech = record.params.meta.speech_job as string;
    expect(speech).toMatch(/^[a-z0-9]+_/);
    expect(server.generators.jobs!.get(speech)).toMatchObject({ kind: 'voice', params: { op: 'narration' } });
    expect(res.json.params).toMatchObject({ script: 'Hello there. This is a test of the avatar studio.', voice: 'af_heart' });
    // The render waits for its speech, then takes the narration's audio.
    const end = await waitJob(server, key, res.json.id, { timeoutMs: 30_000 });
    const narration = server.generators.jobs!.get(speech)!;
    if (narration.state === 'succeeded') expect(end.state, JSON.stringify(end.error)).toBe('succeeded');
    else expect(end.error?.message).toMatch(/speech/i);
  });

  it('refuses bad video requests', async () => {
    const profile = await makeProfile('Rules');
    expect((await server.call('/v1/avatars/videos', { key, body: { profile: profile.id } })).status).toBe(422);
    expect((await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, script: 'a', audio: wav().toString('base64') } })).status).toBe(422);
    expect((await server.call('/v1/avatars/videos', { key, body: { script: 'hello' } })).status).toBe(422);
    // No usable footage yet.
    expect((await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, audio: wav().toString('base64') } })).status).toBe(409);
    expect((await server.call('/v1/avatars/videos', { key, headers: { 'x-moonpie-incognito': '1' }, body: { profile: profile.id, script: 'hi' } })).status).toBe(409);
  });

  it('trains on enough footage, then instant videos use the trained weights', async () => {
    const profile = await makeProfile('Train');
    const clip = await upload(profile.id);
    await waitJob(server, key, clip.analysis.job_id);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/train`, { key, body: { steps: 600 } })).status).toBe(409);
    // As if the check had found three minutes of good footage.
    const stored = JSON.parse(readFileSync(profileFile(profile.id), 'utf8'));
    stored.clips[0].seconds = 180;
    stored.clips[0].analysis.verdict = 'good';
    writeFileSync(profileFile(profile.id), JSON.stringify(stored));
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/train`, { key, body: { steps: 10 } })).status).toBe(422);
    const res = await server.call(`/v1/avatars/profiles/${profile.id}/train`, { key, body: { steps: 600 } });
    expect(res.status, res.text).toBe(202);
    const run = await waitJob(server, key, res.json.id, { timeoutMs: 30_000 });
    expect(run.state, JSON.stringify(run.error)).toBe('succeeded');
    const view = (await server.call(`/v1/avatars/profiles/${profile.id}`, { key })).json;
    expect(view.active_training).toBe(run.id);
    expect(view.trainings[0]).toMatchObject({ job_id: run.id, state: 'succeeded', active: true, steps: 600 });
    const video = await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, audio: wav().toString('base64') } });
    expect(video.status, video.text).toBe(202);
    expect(server.generators.jobs!.get(video.json.id)!.params.meta.trained_with).toBe(run.id);
    expect(video.json.params.trained_with).toBe(run.id);
    // Switched off: the base model.
    await server.call(`/v1/avatars/profiles/${profile.id}`, { key, method: 'PATCH', body: { active_training: null } });
    const base = await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, audio: wav().toString('base64') } });
    expect(base.json.params.trained_with).toBeNull();
    await waitJob(server, key, video.json.id, { timeoutMs: 30_000 });
    await waitJob(server, key, base.json.id, { timeoutMs: 30_000 });
  }, 60_000);

  it.skipIf(spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0)('makes a live look from the prepared idle loop, once, with the profile voice', async () => {
    const profile = await makeProfile('Live');
    await server.call(`/v1/avatars/profiles/${profile.id}`, { key, method: 'PATCH', body: { voice: 'v0123abcd' } });
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/live-look`, { key, body: {} })).status).toBe(409);
    const prepared = join(server.home, 'outputs', 'avatar', 'profiles', profile.id, 'prepared');
    mkdirSync(prepared, { recursive: true });
    const made = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x284:rate=25', '-frames:v', '25', '-pix_fmt', 'yuv420p', join(prepared, 'idle.mp4')]);
    expect(made.status, made.stderr?.toString()).toBe(0);
    const res = await server.call(`/v1/avatars/profiles/${profile.id}/live-look`, { key, body: { source: 'idle' } });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ source: 'idle', settings: { engine: 'chatterbox', sample: 'v0123abcd' } });
    expect(res.json.settings.look).toBe(res.json.look);
    const again = await server.call(`/v1/avatars/profiles/${profile.id}/live-look`, { key, body: { source: 'idle' } });
    expect(again.json.look).toBe(res.json.look);
    const view = (await server.call(`/v1/avatars/profiles/${profile.id}`, { key })).json;
    expect(view.live_looks).toEqual({ idle: res.json.look });
    const state = await server.call('/v1/avatars/state', { key });
    expect(JSON.stringify(state.json)).toContain(res.json.look);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/live-look`, { key: other, body: {} })).status).toBe(404);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}/live-look`, { key, body: { source: 'video' } })).status).toBe(422);
  });

  it('translates a video: lines spoken in the voice, the same video lip-synced again, a new linked video', async () => {
    const profile = await makeProfile('Translate');
    await server.call(`/v1/avatars/profiles/${profile.id}`, { key, method: 'PATCH', body: { voice: 'af_heart' } });
    const clip = await upload(profile.id);
    await waitJob(server, key, clip.analysis.job_id);
    const made = await server.call('/v1/avatars/videos', { key, body: { profile: profile.id, audio: wav().toString('base64'), name: 'Welcome' } });
    const original = await waitJob(server, key, made.json.id, { timeoutMs: 30_000 });
    expect(original.state).toBe('succeeded');
    const jobs = server.generators.jobs!;
    // As if it had been transcribed already (the fake voice worker hears nothing).
    jobs.patchMeta(jobs.get(original.id)!, { transcript: { language: 'en', segments: [{ start: 0, end: 1.2, text: 'Hi there.' }, { start: 1.6, end: 3, text: 'Welcome to the course.' }] } });
    const translator = server.generators.api!.translator!;
    const spy = vi.spyOn(translator, 'translateSource').mockResolvedValue({ language: 'es', source_language: 'en', source_text: 'Hi there. Welcome to the course.', text: 'Hola. Bienvenidos al curso.', segments: [{ start: 0, end: 1.2, text: 'Hola.' }, { start: 1.6, end: 3, text: 'Bienvenidos al curso.' }], model: 'fake' });
    try {
      const options = await server.call(`/v1/avatars/videos/${original.id}/translate`, { key });
      expect(options.status, options.text).toBe(200);
      expect(options.json).toMatchObject({ kind: 'video', translatable: true, voice: 'af_heart', video_modes: ['relipsync', 'rerender'], source_language: 'en' });
      expect(options.json.targets.map((t: { language: string }) => t.language)).toContain('es');
      const preview = await server.call(`/v1/avatars/videos/${original.id}/translate/preview`, { key, body: { language: 'es' } });
      expect(preview.status, preview.text).toBe(200);
      expect(preview.json).toMatchObject({ kind: 'video', language: 'es', text: 'Hola.\nBienvenidos al curso.' });
      expect((await server.call(`/v1/avatars/videos/${original.id}/translate`, { key, body: { language: 'en' } })).status).toBe(422);
      expect((await server.call(`/v1/avatars/videos/${original.id}/translate`, { key: other, body: { language: 'es' } })).status).toBe(404);
      const res = await server.call(`/v1/avatars/videos/${original.id}/translate`, { key, body: { language: 'es' } });
      expect(res.status, res.text).toBe(202);
      const done = await waitJob(server, key, res.json.id, { timeoutMs: 40_000 });
      expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
      expect(done.name).toBe('Welcome (Spanish)');
      expect(done.parent_id).toBe(original.id);
      expect(done.params).toMatchObject({ translated_from: original.id, translation: { language: 'es', mode: 'relipsync' } });
      const record = jobs.get(done.id)!;
      expect(record.params.meta.translate).toMatchObject({ mode: 'relipsync', voice: 'af_heart', segments: [{ text: 'Hola.' }, { text: 'Bienvenidos al curso.' }] });
      // One speech job per line, derived from the translation.
      const parts = jobs.list({ principal: { kind: 'key', key: ownerKey } as never, kinds: ['voice'], includeHidden: true, parent: done.id, limit: 50, offset: 0 });
      expect(parts.total).toBe(2);
      // The original is untouched.
      expect(jobs.get(original.id)!.params.meta.name).toBe('Welcome');
      // The reviewed text is used as it is.
      const edited = await server.call(`/v1/avatars/videos/${original.id}/translate`, { key, body: { language: 'fr', text: 'Salut.\nBienvenue au cours.', mode: 'rerender' } });
      expect(edited.status, edited.text).toBe(202);
      expect(jobs.get(edited.json.id)!.params.meta.translate).toMatchObject({ mode: 'rerender', segments: [{ start: 0, end: 1.2, text: 'Salut.' }, { start: 1.6, end: 3, text: 'Bienvenue au cours.' }] });
      await waitJob(server, key, edited.json.id, { timeoutMs: 40_000 });
      expect(spy).toHaveBeenCalledTimes(2);

      // SEC-11: the lines are bounded, and at most two of their speech jobs are in flight at once.
      const translateWith = (segments: unknown) => server.call(`/v1/avatars/videos/${original.id}/translate`, { key, body: { language: 'de', segments } });
      expect((await translateWith(Array.from({ length: 501 }, () => ({ start: 0, end: 1, text: 'Hallo.' })))).status).toBe(422);
      expect((await translateWith([{ start: 2, end: 1, text: 'Hallo.' }])).status).toBe(422);
      expect((await translateWith([{ start: 0, end: 1e999, text: 'Hallo.' }])).status).toBe(422);
      expect((await translateWith([{ start: 0, end: 300_000, text: 'Hallo.' }])).status).toBe(422);
      expect((await translateWith([{ start: 0, end: 1, text: 'x'.repeat(5000) }])).status).toBe(422);
      const gen = server.generators.api!.gen;
      let most = 0;
      const realSpeech = gen.speech.bind(gen);
      const speech = vi.spyOn(gen, 'speech').mockImplementation((...args: Parameters<typeof gen.speech>) => {
        const meta = args[5]?.meta as { parent_id?: string } | undefined;
        most = Math.max(most, 1 + jobs.activeCount((r) => r.params.meta.translate_part === true && r.params.meta.parent_id === meta?.parent_id));
        return realSpeech(...args);
      });
      try {
        const six = await translateWith(Array.from({ length: 6 }, (_, i) => ({ start: i * 0.4, end: i * 0.4 + 0.3, text: `Zeile ${i + 1}.` })));
        expect(six.status, six.text).toBe(202);
        const finished = await waitJob(server, key, six.json.id, { timeoutMs: 60_000 });
        expect(finished.state, JSON.stringify(finished.error)).toBe('succeeded');
        expect(speech).toHaveBeenCalledTimes(6);
        expect(most).toBeLessThanOrEqual(2);
      } finally {
        speech.mockRestore();
      }
    } finally {
      spy.mockRestore();
    }
  }, 90_000);

  it('deletes a profile with its footage', async () => {
    const profile = await makeProfile('Gone');
    expect((await server.call(`/v1/avatars/profiles/${profile.id}`, { key: other, method: 'DELETE' })).status).toBe(404);
    expect((await server.call(`/v1/avatars/profiles/${profile.id}`, { key, method: 'DELETE' })).json).toEqual({ deleted: true });
    expect((await server.call(`/v1/avatars/profiles/${profile.id}`, { key })).status).toBe(404);
  });
});
