import { existsSync, readdirSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Database } from '../../src/db/database.js';
import { waitFor } from '../helpers.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

const b64 = (bytes: Buffer): string => bytes.toString('base64');

/** Collect a server-sent event stream until the server ends it. */
function sse(port: number, path: string, key: string): Promise<{ status: number; events: { event: string; data: any }[] }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { authorization: `Bearer ${key}` } }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
      res.on('end', () => {
        const events = text
          .split('\n\n')
          .filter((block) => block.includes('data:'))
          .map((block) => ({ event: /^event: (.+)$/m.exec(block)?.[1] ?? '', data: JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null') }));
        resolve({ status: res.statusCode ?? 0, events });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('generator jobs: lifecycle of every kind', () => {
  let server: GenServer;
  let key: string;
  beforeAll(async () => {
    server = await startGenServer({ generators: { cancel_grace_s: 1 } });
    key = server.createKey({ name: 'main' }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  it('image: queued -> loading -> running -> succeeded, with the result file, range requests and safe headers', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'a lighthouse at dusk', width: 768, height: 512, seed: 7, variations: 2, name: 'Lighthouse' } });
    expect(created.status).toBe(202);
    expect(created.headers.location).toBe(`/v1/jobs/${created.json.id}`);
    expect(created.json).toMatchObject({ kind: 'image', state: 'queued', class: 'standard', params: { prompt: 'a lighthouse at dusk', width: 768, height: 512, seed: 7 } });
    expect(created.json.ids).toHaveLength(2);
    expect(created.json.id).toMatch(/^img_[a-z0-9]{20}$/);
    // Variation n uses seed + n.
    expect(created.json.jobs[1].params.seed).toBe(8);

    const seen = new Set<string>();
    const job = await waitJob(server, key, created.json.id, {
      until: (current) => {
        seen.add(current.state);
        return ['succeeded', 'failed', 'cancelled'].includes(current.state);
      },
    });
    expect(job).toMatchObject({ state: 'succeeded', progress: 1, outputs: ['image.png'], gpu: 2, replica: 'image@gpu2', error: null, name: 'Lighthouse' });
    expect(job.result_url).toBe(`/v1/jobs/${job.id}/result`);
    expect([...seen]).toContain('loading');
    expect(job.finished_at).toBeGreaterThan(job.started_at);

    const file = await server.call(`/v1/jobs/${job.id}/result`, { key });
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('image/png');
    expect(file.headers['x-content-type-options']).toBe('nosniff');
    expect(file.headers['content-disposition']).toMatch(new RegExp(`^inline; filename="${job.id}\\.png"`));
    expect(file.headers['accept-ranges']).toBe('bytes');
    expect(file.raw.length).toBe(4096);
    const range = await server.call(`/v1/jobs/${job.id}/result`, { key, headers: { range: 'bytes=100-199' } });
    expect(range.status).toBe(206);
    expect(range.headers['content-range']).toBe('bytes 100-199/4096');
    expect(range.raw.equals(file.raw.subarray(100, 200))).toBe(true);
    const tail = await server.call(`/v1/jobs/${job.id}/result`, { key, headers: { range: 'bytes=-10' } });
    expect(tail.headers['content-range']).toBe('bytes 4086-4095/4096');
    expect((await server.call(`/v1/jobs/${job.id}/result`, { key, headers: { range: 'bytes=9000-' } })).status).toBe(416);
    expect((await server.call(`/v1/jobs/${job.id}/files/image.png`, { key })).raw.length).toBe(4096);
    expect((await server.call(`/v1/jobs/${job.id}/files/..%2Fconfig.json`, { key })).status).toBe(404);

    // The job, its files and its usage are on disk and in the database.
    expect(existsSync(join(server.home, 'outputs', 'images', job.id, 'image.png'))).toBe(true);
    await waitJob(server, key, created.json.ids[1]);
    const usage = server.app.ctx.db.all<{ kind: string; jobs: number; model: string; failed: number }>("SELECT kind, jobs, model, failed FROM usage_events WHERE kind = 'image'");
    expect(usage).toEqual([{ kind: 'image', jobs: 1, model: 'image', failed: 0 }, { kind: 'image', jobs: 1, model: 'image', failed: 0 }]);
  });

  it('cutout, 3D, sound (both engines), video and speech each run on their own model', async () => {
    const cutout = await server.call('/v1/images/cutout', { key, body: { image: b64(png()) } });
    const asset = await server.call('/v1/assets', { key, body: { image_base64: `data:image/png;base64,${b64(png(512, 512))}`, seed: 3, params: { ss_steps: 8 } } });
    const moss = await server.call('/v1/sounds', { key, body: { prompt: 'glass shattering', seconds: 2 } });
    const sa3 = await server.call('/v1/sounds', { key, body: { prompt: 'door creak', engine: 'sa3' } });
    const video = await server.call('/v1/videos', { key, body: { prompt: 'a fox running', seconds: 3, quality: 'fast', image: b64(png(480, 832)) } });
    for (const response of [cutout, asset, moss, sa3, video]) expect(response.status, response.text).toBe(202);
    expect(cutout.json).toMatchObject({ kind: 'cutout', model: 'cutout' });
    expect(cutout.json.id).toMatch(/^img_/);
    expect(asset.json).toMatchObject({ kind: '3d', model: '3d', params: { engine: 'trellis2', seed: 3, params: { ss_steps: 8 }, inputs: 1 } });
    expect(asset.json.id).toMatch(/^a3d_/);
    expect(moss.json).toMatchObject({ kind: 'sound', model: 'sound', params: { engine: 'moss', steps: 40, cfg_scale: 4 } });
    expect(sa3.json).toMatchObject({ kind: 'sound', model: 'sound-sa3', params: { engine: 'sa3', steps: 8, cfg_scale: 1 } });
    expect(sa3.json.id).toMatch(/^snd_/);
    // aspect auto follows the first keyframe (a portrait picture); 3 s = 49 frames; fast = 4 steps.
    expect(video.json).toMatchObject({ kind: 'video', params: { mode: 'image', aspect: '9:16', width: 480, height: 832, num_frames: 49, steps: 4, fps: 16 } });
    expect(video.json.id).toMatch(/^vid_/);

    const done = await Promise.all([cutout, asset, moss, sa3, video].map((response) => waitJob(server, key, response.json.id, { timeoutMs: 30000 })));
    expect(done.map((job) => job.state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(done[1]!.gpu).toBe(1);
    expect(done[2]!.gpu).toBe(3);
    expect(done[3]!.gpu).toBe(3);
    // Per-kind result routes and content types.
    const audio = await server.call(`/v1/jobs/${moss.json.id}/audio`, { key });
    expect(audio.headers['content-type']).toBe('audio/wav');
    expect(audio.headers['content-disposition']).toMatch(/^attachment; filename="sound-[a-z0-9]{8}\.wav"/);
    const mp4 = await server.call(`/v1/jobs/${video.json.id}/video`, { key, headers: { range: 'bytes=0-1023' } });
    expect(mp4.status).toBe(206);
    expect(mp4.headers['content-type']).toBe('video/mp4');
    expect(mp4.headers['content-disposition']).toMatch(/^inline/);
    expect((await server.call(`/v1/jobs/${video.json.id}/last-frame`, { key })).headers['content-type']).toBe('image/png');
    expect((await server.call(`/v1/jobs/${video.json.id}/poster`, { key })).headers['content-type']).toBe('image/jpeg');
    expect((await server.call(`/v1/jobs/${video.json.id}/inputs/keyframe-0.png`, { key })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${asset.json.id}/geometry`, { key })).headers['content-type']).toBe('application/x-npz');
    // A result route of another kind does not exist for the job.
    expect((await server.call(`/v1/jobs/${moss.json.id}/video`, { key })).status).toBe(404);
    // The uploads were stored once under the job, type found from their bytes.
    expect(readdirSync(join(server.home, 'outputs', 'video', video.json.id, 'inputs'))).toEqual(['keyframe-0.png']);

    const speech = await server.call('/v1/audio/speech', { key, body: { model: 'tts-1', input: 'Hello there.', voice: 'af_heart' } });
    expect(speech.status).toBe(200);
    expect(speech.headers['content-type']).toBe('audio/mpeg');
    expect(speech.raw.length).toBe(3000);
    expect(speech.headers['x-moonpie-job']).toMatch(/^tts_/);
    const bad = await server.call('/v1/audio/speech', { key, body: { input: 'x', response_format: 'midi' } });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatchObject({ type: 'invalid_request_error', param: 'response_format' });
  });

  it('streams progress as server-sent events and ends with the job', async () => {
    const created = await server.call('/v1/images/generations', { key, body: { prompt: 'events', _dev: { duration_s: 0.6, steps: 6 } } });
    const stream = await sse(server.port, `/v1/jobs/${created.json.id}/events`, key);
    expect(stream.status).toBe(200);
    const types = stream.events.map((entry) => entry.event);
    expect(types[0]).toBe('state');
    expect(types.at(-1)).toBe('done');
    const states = stream.events.filter((entry) => entry.event === 'state').map((entry) => entry.data.state);
    expect(states).toContain('running');
    expect(states.at(-1)).toBe('succeeded');
    const progress = stream.events.filter((entry) => entry.event === 'progress' && entry.data.progress > 0).map((entry) => entry.data.progress);
    expect(progress.length).toBeGreaterThanOrEqual(4);
    expect([...progress].sort((a, b) => a - b)).toEqual(progress);
    expect(stream.events.some((entry) => entry.event === 'progress' && entry.data.message === 'generating')).toBe(true);
    expect(stream.events.at(-1)!.data.job).toMatchObject({ id: created.json.id, state: 'succeeded', outputs: ['image.png'] });
    // A finished job answers at once with its final state.
    const again = await sse(server.port, `/v1/jobs/${created.json.id}/events`, key);
    expect(again.events.map((entry) => entry.event)).toEqual(['state', 'progress', 'done']);
  });

  it('cancels a queued job and a running job', async () => {
    // One slot: the first job runs, the second waits behind it.
    const running = await server.call('/v1/sounds', { key, body: { prompt: 'long rumble', _dev: { duration_s: 20, steps: 200 } } });
    const queued = await server.call('/v1/sounds', { key, body: { prompt: 'waits behind' } });
    await waitJob(server, key, running.json.id, { until: (job) => job.state === 'running' && job.progress > 0 });
    expect((await server.call(`/v1/jobs/${queued.json.id}`, { key })).json).toMatchObject({ state: 'queued', queue_position: 1 });

    const cancelQueued = await server.call(`/v1/jobs/${queued.json.id}/cancel`, { key, method: 'POST' });
    expect(cancelQueued.status).toBe(200);
    expect(cancelQueued.json).toMatchObject({ state: 'cancelled', error: null });

    const cancelRunning = await server.call(`/v1/jobs/${running.json.id}/cancel`, { key, method: 'POST' });
    expect(cancelRunning.json).toMatchObject({ state: 'cancelled' });
    expect(cancelRunning.json.finished_at - cancelRunning.json.started_at).toBeLessThan(5);
    // Cancelling again is refused; the slot is free for the next job; a cancel is not a failure in the usage table.
    expect((await server.call(`/v1/jobs/${running.json.id}/cancel`, { key, method: 'POST' })).status).toBe(409);
    const next = await server.call('/v1/sounds', { key, body: { prompt: 'after the cancel' } });
    expect((await waitJob(server, key, next.json.id)).state).toBe('succeeded');
    expect(server.app.ctx.db.all("SELECT * FROM usage_events WHERE request_id IN (?, ?)", running.json.id, queued.json.id)).toEqual([]);
  });

  it('takes the slot back from a worker that ignores a cancel', async () => {
    // One 60 s step that never looks at the cancel flag: a model call that cannot be interrupted.
    const hang = await server.call('/v1/images/generations', { key, body: { prompt: 'never ends', _dev: { ignore_cancel: true, duration_s: 60, steps: 1 } } });
    await waitJob(server, key, hang.json.id, { until: (job) => job.state === 'running' && job.message === 'preparing' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const cancelled = await server.call(`/v1/jobs/${hang.json.id}/cancel`, { key, method: 'POST' });
    // The worker does not answer the cancel; the grace period (1 s here) ends inside this call or just after it.
    expect(['running', 'cancelled']).toContain(cancelled.json.state);
    // After the grace period (1 s here) the job is cancelled for the client...
    expect((await waitJob(server, key, hang.json.id, { timeoutMs: 8000 })).state).toBe('cancelled');
    // ...and the worker, still busy with it, is recycled so the model can serve the next job.
    const after = await server.call('/v1/images/generations', { key, body: { prompt: 'works again' } });
    expect((await waitJob(server, key, after.json.id, { timeoutMs: 20000 })).state).toBe('succeeded');
    expect(server.pool.scheduler.switches().some((entry) => /did not stop/.test(entry.cause))).toBe(true);
  });

  it('a worker that crashes mid-job: the job is run again, then fails with a clear reason', async () => {
    const crash = await server.call('/v1/images/generations', { key, body: { prompt: 'boom', _dev: { fail: 'crash', fail_at_step: 1 } } });
    const job = await waitJob(server, key, crash.json.id, { timeoutMs: 30000 });
    expect(job).toMatchObject({ state: 'failed', attempts: 2, error: { code: 'worker_crashed' } });
    expect(job.error.message).toMatch(/The image worker stopped while running this job .* tried 2 times/);
    await waitFor(() => server.pool.scheduler.switches().filter((entry) => entry.cause === 'crashed' && entry.model === 'image' && !entry.ok).length >= 2, 5000, 'both crashes in the switch log');
    // The failure is counted once, as a failed job.
    expect(server.app.ctx.db.all<{ failed: number }>('SELECT failed FROM usage_events WHERE request_id = ?', job.id)).toEqual([{ failed: 1 }]);
    // The pool starts a fresh worker for the next job.
    const next = await server.call('/v1/images/generations', { key, body: { prompt: 'after the crash' } });
    expect((await waitJob(server, key, next.json.id, { timeoutMs: 30000 })).state).toBe('succeeded');
  });

  it('reports model errors as failed jobs with the worker\'s message', async () => {
    const oom = await server.call('/v1/images/generations', { key, body: { prompt: 'x', _dev: { fail: 'oom' } } });
    expect(await waitJob(server, key, oom.json.id)).toMatchObject({ state: 'failed', error: { code: 'out_of_memory' }, attempts: 1 });
    const failed = await server.call('/v1/images/generations', { key, body: { prompt: 'x', _dev: { fail: 'error' } } });
    expect(await waitJob(server, key, failed.json.id)).toMatchObject({ state: 'failed', error: { code: 'failed', message: 'Injected failure' } });
    // A worker that reports itself fatal exits; the job is retried on a fresh worker.
    const fatal = await server.call('/v1/images/generations', { key, body: { prompt: 'x', _dev: { fail: 'fatal' } } });
    expect(await waitJob(server, key, fatal.json.id, { timeoutMs: 30000 })).toMatchObject({ state: 'failed', error: { code: 'worker_crashed' }, attempts: 2 });
    expect((await server.call(`/v1/jobs/${oom.json.id}/result`, { key })).status).toBe(404);
  });

  it('validates requests against the legacy limits before anything is queued', async () => {
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['/v1/images/generations', {}, /prompt is required/],
      ['/v1/images/generations', { prompt: '   ' }, /prompt cannot be blank/],
      ['/v1/images/generations', { prompt: 'x', width: 1000 }, /multiples of 16/],
      ['/v1/images/generations', { prompt: 'x', width: 2048 }, /width must be a whole number from 256 to 1536/],
      ['/v1/images/generations', { prompt: 'x', steps: 13 }, /steps/],
      ['/v1/images/generations', { prompt: 'x', variations: 5 }, /variations/],
      ['/v1/images/generations', { prompt: 'x', reference_images_base64: ['%%%'] }, /A reference image is not valid base64/],
      ['/v1/images/generations', { prompt: 'x', reference_images_base64: [b64(Buffer.from('this is plainly not an image file'))] }, /A reference image could not be decoded/],
      ['/v1/images/generations', { prompt: 'x', reference_image_ids: ['img_doesnotexist0000000'] }, /Unknown reference image/],
      ['/v1/assets', {}, /Provide image_base64 or images_base64/],
      ['/v1/assets', { image_base64: b64(png(16, 16)) }, /Image 1: Image sides must be at least 32 pixels/],
      ['/v1/assets', { image_base64: b64(png()), params: { nope: 1 } }, /Unknown parameter nope/],
      ['/v1/assets', { image_base64: b64(png()), engine: 'pixal3d', resolution: '512' }, /Pixal3D currently supports only 1024 cascade/],
      ['/v1/assets', { images_base64: [b64(png()), b64(png())], engine: 'pixal3d' }, /Pixal3D does not support multi-view input/],
      ['/v1/sounds', { prompt: 'x' }, /prompt must be at least 2 characters/],
      ['/v1/sounds', { prompt: 'boom', engine: 'midi' }, /engine must be moss or sa3/],
      ['/v1/sounds', { prompt: 'boom', seconds: 31 }, /Maximum length for MOSS-SoundEffect v2.0 is 30 seconds/],
      ['/v1/sounds', { prompt: 'boom', engine: 'sa3', seconds: 48 }, /seconds must be a number from 0.5 to 47/],
      ['/v1/videos', { prompt: 'go', seconds: 9 }, /seconds/],
      ['/v1/videos', { prompt: 'go', image: b64(png(32, 32)) }, /Keyframe 1 is too small \(min 64 px\)/],
      ['/v1/videos', { prompt: 'go', keyframes: [{ image: b64(png()), position: 'sideways' }] }, /Keyframe position must be start, middle, end or a number 0-1/],
      ['/v1/videos', { prompt: 'go', references: [{ image: b64(png()), role: 'villain' }] }, /reference role/],
    ];
    const before = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n;
    for (const [path, body, message] of cases) {
      const response = await server.call(path, { key, body });
      expect([404, 422], `${path} ${JSON.stringify(body).slice(0, 60)}`).toContain(response.status);
      expect(response.json.error.message, path).toMatch(message);
    }
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM jobs')!.n).toBe(before);
    const big = await server.call('/v1/videos', { key, body: { prompt: 'go', image: b64(Buffer.concat([png(), Buffer.alloc(13 * 1024 * 1024)])) } });
    expect(big.status).toBe(413);
    expect(big.json.error.message).toBe('Keyframe 1 is larger than 12 MB');
  });

  it('takes uploads as multipart, with the type found from the bytes', async () => {
    const boundary = '----moonpie-test';
    const part = (name: string, value: string): Buffer => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    const filePart = (name: string, filename: string, bytes: Buffer): Buffer => Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`), bytes, Buffer.from('\r\n')]);
    const body = Buffer.concat([part('prompt', 'make it night'), part('steps', '6'), filePart('reference_images[]', 'evil.exe', png(256, 256)), filePart('reference_images[]', 'b.txt', png(128, 128)), Buffer.from(`--${boundary}--\r\n`)]);
    const created = await server.call('/v1/images/generations', { key, body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(created.status, created.text).toBe(202);
    expect(created.json.params).toMatchObject({ prompt: 'make it night', steps: 6, references: 2 });
    // Stored under the job with the sniffed extension, whatever the client called them.
    expect(readdirSync(join(server.home, 'outputs', 'images', created.json.id, 'inputs')).sort()).toEqual(['reference-0.png', 'reference-1.png']);
    await waitJob(server, key, created.json.id);
    // A finished image can be a reference of the next one by id.
    const edit = await server.call('/v1/images/generations', { key, body: { prompt: 'again', reference_image_ids: [created.json.id] } });
    expect(edit.json.params).toMatchObject({ references: 1, reference_ids: [created.json.id] });
    await waitJob(server, key, edit.json.id);
  });

  it('scopes job visibility to the key, enforces scopes per kind, and lets admins see everything', async () => {
    const mine = server.createKey({ name: 'mine', scopes: ['images'] });
    const other = server.createKey({ name: 'other', scopes: ['images', 'sound'] });
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] });
    const a = await server.call('/v1/images/generations', { key: mine.key, body: { prompt: 'mine' } });
    const b = await server.call('/v1/images/generations', { key: other.key, body: { prompt: 'theirs' } });
    await Promise.all([waitJob(server, mine.key, a.json.id), waitJob(server, other.key, b.json.id)]);

    const listMine = await server.call('/v1/jobs', { key: mine.key });
    expect(listMine.json.jobs.map((job: { id: string }) => job.id)).toEqual([a.json.id]);
    expect(listMine.json.total).toBe(1);
    // Another key's job does not exist for this key, on any route.
    for (const [path, method] of [[`/v1/jobs/${b.json.id}`, 'GET'], [`/v1/jobs/${b.json.id}/result`, 'GET'], [`/v1/jobs/${b.json.id}/events`, 'GET'], [`/v1/jobs/${b.json.id}/cancel`, 'POST'], [`/v1/jobs/${b.json.id}`, 'DELETE']] as const) {
      expect((await server.call(path, { key: mine.key, method })).status, path).toBe(404);
    }
    expect((await server.call(`/v1/jobs/${b.json.id}`, { key: other.key })).status).toBe(200);
    // Admins see all jobs, and can filter.
    const all = await server.call('/v1/jobs?limit=200', { key: admin.key });
    expect(all.json.jobs.map((job: { id: string }) => job.id)).toEqual(expect.arrayContaining([a.json.id, b.json.id]));
    const filtered = await server.call('/v1/jobs?kind=sound&state=succeeded&limit=200', { key: admin.key });
    expect(filtered.json.jobs.length).toBeGreaterThan(0);
    expect(filtered.json.jobs.every((job: { kind: string; state: string }) => job.kind === 'sound' && job.state === 'succeeded')).toBe(true);
    expect((await server.call('/v1/jobs?q=THEIRS', { key: admin.key })).json.jobs.map((job: { id: string }) => job.id)).toEqual([b.json.id]);

    // Scopes: a key without `sound` cannot create sounds; without any generator scope it cannot list jobs.
    const denied = await server.call('/v1/sounds', { key: mine.key, body: { prompt: 'boom' } });
    expect(denied.status).toBe(403);
    expect(denied.json.error.code).toBe('scope_denied');
    const llmOnly = server.createKey({ name: 'llm', scopes: ['llm'] });
    expect((await server.call('/v1/jobs', { key: llmOnly.key })).status).toBe(403);
    expect((await server.call('/v1/jobs')).status).toBe(401);
    expect((await server.call('/v1/images/generations', { key: 'mp_nope_nope', body: { prompt: 'x' } })).status).toBe(401);
    // The public-api listener serves the same job surface; admin routes do not exist there.
    expect((await server.call('/v1/jobs', { key: mine.key, port: server.publicPort })).json.total).toBe(1);
    expect((await server.call('/api/pool', { key: admin.key, port: server.publicPort })).status).toBe(404);
  });

  it('enforces the daily job quota of a key, counting jobs that are still queued', async () => {
    const limited = server.createKey({ name: 'limited', scopes: ['images'], daily_job_quota: 3 });
    const first = await server.call('/v1/images/generations', { key: limited.key, body: { prompt: 'one', variations: 2 } });
    expect(first.status).toBe(202);
    // Two are pending (not in the usage table yet): asking for two more would make four.
    const over = await server.call('/v1/images/generations', { key: limited.key, body: { prompt: 'two', variations: 2 } });
    expect(over.status).toBe(429);
    expect(over.json.error).toMatchObject({ code: 'quota_exceeded' });
    expect(over.json.error.message).toMatch(/daily quota of 3 jobs \(2 used\)/);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    const third = await server.call('/v1/images/generations', { key: limited.key, body: { prompt: 'three' } });
    expect(third.status).toBe(202);
    const finished = await Promise.all([...first.json.ids, third.json.id].map((id: string) => waitJob(server, limited.key, id)));
    expect(finished.map((job) => [job.state, job.error])).toEqual([['succeeded', null], ['succeeded', null], ['succeeded', null]]);
    expect(server.app.ctx.usage.dayJobs(limited.key ? limited.api_key.id : '')).toBe(3);
    expect((await server.call('/v1/images/generations', { key: limited.key, body: { prompt: 'four' } })).status).toBe(429);
    // Reading results does not count.
    expect((await server.call(`/v1/jobs/${third.json.id}/result`, { key: limited.key })).status).toBe(200);
  });

  it('renames, deletes (files too) and refuses to delete a job that is still running', async () => {
    const created = await server.call('/v1/sounds', { key, body: { prompt: 'short blip', _dev: { duration_s: 1.5 } } });
    await waitJob(server, key, created.json.id, { until: (job) => job.state === 'running' });
    expect((await server.call(`/v1/jobs/${created.json.id}`, { key, method: 'DELETE' })).status).toBe(409);
    const job = await waitJob(server, key, created.json.id);
    const renamed = await server.call(`/v1/jobs/${job.id}`, { key, method: 'PATCH', body: { name: '  Blip  ' } });
    expect(renamed.json.name).toBe('Blip');
    const dir = join(server.home, 'outputs', 'sound', job.id);
    expect(existsSync(dir)).toBe(true);
    const deleted = await server.call(`/v1/jobs/${job.id}`, { key, method: 'DELETE' });
    expect(deleted.json).toEqual({ deleted: job.id });
    expect(existsSync(dir)).toBe(false);
    expect((await server.call(`/v1/jobs/${job.id}`, { key })).status).toBe(404);
  });

  it('applies the retention policy: failed jobs and derived files expire, the library is kept', async () => {
    const jobs = server.generators.jobs!;
    const ok = await server.call('/v1/images/generations', { key, body: { prompt: 'keep me' } });
    const bad = await server.call('/v1/images/generations', { key, body: { prompt: 'x', _dev: { fail: 'error' } } });
    await Promise.all([waitJob(server, key, ok.json.id), waitJob(server, key, bad.json.id)]);
    const thumb = await server.call(`/v1/images/${ok.json.id}/thumb`, { key });
    expect(thumb.status).toBe(200);
    const derived = server.app.ctx.db.all<{ id: string }>("SELECT id FROM jobs WHERE json_extract(params, '$.meta.parent_id') = ?", ok.json.id);
    expect(derived).toHaveLength(1);
    // Derived jobs are not part of the library listing.
    expect((await server.call('/v1/jobs?limit=200', { key })).json.jobs.some((job: { id: string }) => job.id === derived[0]!.id)).toBe(false);
    const now = Date.now() / 1000;
    expect(jobs.sweep(now + 3600)).toBe(0);
    // After 25 hours the thumbnail job is gone; after 8 days the failed job; the finished image stays (0 = keep).
    expect(jobs.sweep(now + 25 * 3600)).toBeGreaterThanOrEqual(1);
    expect(jobs.get(derived[0]!.id)).toBeNull();
    expect(existsSync(join(server.home, 'outputs', 'images', derived[0]!.id))).toBe(false);
    jobs.sweep(now + 8 * 86400);
    expect(jobs.get(bad.json.id)).toBeNull();
    expect(jobs.get(ok.json.id)?.state).toBe('succeeded');
    expect(existsSync(join(server.home, 'outputs', 'images', ok.json.id, 'image.png'))).toBe(true);
    expect(jobs.orphanDirs()).toEqual([]);
  });
});

describe('generator jobs: restart recovery', () => {
  it('queues the jobs of the previous run again; a job that was running is run again once', async () => {
    const server = await startGenServer({ models: { image: machineModels().image, sound: fakeModel({ kind: 'sound', home: [3], vram_mb: 15500, files: [{ name: 'audio.wav' }] }) } });
    try {
      const { key } = server.createKey({});
      const running = await server.call('/v1/images/generations', { key, body: { prompt: 'in flight', _dev: { duration_s: 30, steps: 300 } } });
      const queued = await server.call('/v1/images/generations', { key, body: { prompt: 'waiting', variations: 2 } });
      const done = await server.call('/v1/sounds', { key, body: { prompt: 'finished before the restart' } });
      await waitJob(server, key, running.json.id, { until: (job) => job.state === 'running' && job.progress > 0 });
      await waitJob(server, key, done.json.id);
      const pid = server.pool.scheduler.snapshot().replicas.find((replica) => replica.model === 'image')!.pid!;

      await server.stopApp();
      // The worker is gone with the server.
      await waitFor(() => !existsSync(`/proc/${pid}`), 10000, 'the worker to exit');
      await server.restartApp();
      expect(server.app.ctx.db.get<{ state: string }>('SELECT state FROM jobs WHERE id = ?', done.json.id)!.state).toBe('succeeded');
      // The interrupted job runs again from the start (attempt 2), ahead of the jobs that were queued behind it.
      const again = await waitJob(server, key, running.json.id, { until: (job) => job.state === 'running' });
      expect(again).toMatchObject({ attempts: 2, state: 'running' });
      expect((await server.call(`/v1/jobs/${queued.json.ids[0]}`, { key })).json.state).toBe('queued');
      await server.call(`/v1/jobs/${running.json.id}/cancel`, { key, method: 'POST' });
      const finished = await Promise.all(queued.json.ids.map((id: string) => waitJob(server, key, id, { timeoutMs: 30000 })));
      expect(finished.map((job) => job.state)).toEqual(['succeeded', 'succeeded']);

      // A job that has used its attempts fails with a clear reason instead of looping forever.
      const loop = await server.call('/v1/images/generations', { key, body: { prompt: 'again', _dev: { duration_s: 30, steps: 300 } } });
      await waitJob(server, key, loop.json.id, { until: (job) => job.state === 'running' });
      await server.stopApp();
      const db = new Database(join(server.home, 'db', 'moonpie.sqlite'));
      expect(db.get<{ state: string }>('SELECT state FROM jobs WHERE id = ?', loop.json.id)!.state).toBe('running');
      db.run("UPDATE jobs SET params = json_set(params, '$.attempts', 2) WHERE id = ?", loop.json.id);
      db.close();
      await server.restartApp();
      const failed = (await server.call(`/v1/jobs/${loop.json.id}`, { key })).json;
      expect(failed).toMatchObject({ state: 'failed', error: { code: 'interrupted' } });
      expect(failed.error.message).toMatch(/server restarted while this job was running/);
    } finally {
      await server.close();
    }
  });
});
