/**
 * "Extend this clip" and "join clips" (docs/VIDEO-EXTEND.md) against the GPU-free fake video worker. The fake writes
 * stand-in bytes, so each finished clip gets a real (tiny) MP4 and PNG written over them with ffmpeg before the
 * server is asked to read frames from it. Skipped where ffmpeg is not installed.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { joinArgs } from '../../src/generators/video-extend.js';
import { png, startGenServer, waitJob, type GenServer } from './helpers.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('joinArgs', () => {
  it('trims, scales to the first clip and concatenates video only', () => {
    const args = joinArgs(['a.mp4', 'b.mp4'], [0, 4], 832, 480, 'out.mp4');
    const graph = args[args.indexOf('-filter_complex') + 1] as string;
    expect(graph).toContain('[1:v]trim=start_frame=4,setpts=PTS-STARTPTS,fps=16,scale=832:480');
    expect(graph).not.toContain('[0:v]trim');
    expect(graph).toMatch(/\[v0\]\[v1\]concat=n=2:v=1:a=0\[out\]$/);
    expect(args).toContain('-an');
    expect(args.slice(-1)).toEqual(['out.mp4']);
    // Moderate CPU: a join never takes every core.
    expect(args[args.indexOf('-threads') + 1]).toBe('4');
  });
});

describe.skipIf(!hasFfmpeg)('video extend and join', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let media: string;
  let clipA: string;
  let clipB: string;

  beforeAll(async () => {
    server = await startGenServer({ workerPortBase: 9860 });
    key = server.createKey({ name: 'owner', daily_job_quota: 100 }).key;
    other = server.createKey({ name: 'other' }).key;
    media = mkdtempSync(join(tmpdir(), 'moonpie-extend-test-'));
    clipA = join(media, 'a.mp4');
    clipB = join(media, 'b.mp4');
    const make = (file: string, source: string, frames: number): void => {
      const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `${source}=size=208x120:rate=16`, '-frames:v', String(frames), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
      expect(run.status, run.stderr?.toString()).toBe(0);
    };
    make(clipA, 'testsrc', 33);
    make(clipB, 'testsrc2', 17);
  }, 60_000);
  afterAll(async () => {
    await server?.close();
    if (media) rmSync(media, { recursive: true, force: true });
  });

  /** Put a real clip and a real last frame where the fake worker wrote stand-in bytes. */
  const realize = (id: string, clip: string): void => {
    const dir = join(server.home, 'outputs', 'video', id);
    copyFileSync(clip, join(dir, 'video.mp4'));
    spawnSync('ffmpeg', ['-y', '-v', 'error', '-sseof', '-1', '-i', clip, '-update', '1', join(dir, 'last.png')]);
    spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', clip, '-frames:v', '1', join(dir, 'poster.jpg')]);
  };

  async function makeClip(clip = clipA): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const created = await server.call('/v1/videos', { key, body: { prompt: 'a red fox runs through snow', seconds: 2, quality: 'fast', image: b64(png(832, 480, 'opaque')) } });
    expect(created.status, created.text).toBe(202);
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 40_000 });
    expect(done.state).toBe('succeeded');
    realize(done.id, clip);
    return done;
  }

  it('continues a clip from its last frame, linked to it', async () => {
    const parent = await makeClip();
    const res = await server.call(`/v1/jobs/${parent.id}/extend`, { key, body: { prompt: 'the fox leaps over a log', seconds: 3 } });
    expect(res.status, res.text).toBe(202);
    expect(res.json).toMatchObject({
      kind: 'video',
      parent_id: parent.id,
      params: { mode: 'extend', aspect: '16:9', width: 832, height: 480, num_frames: 49, prompt: 'the fox leaps over a log', inputs: [{ kind: 'keyframe', frame: 0 }], extend: { of: parent.id, mode: 'last_frame', overlap: 1, sequence_id: parent.id, index: 1 } },
    });
    expect(res.json.name).toMatch(/· part 2$/);
    const done = await waitJob(server, key, res.json.id, { timeoutMs: 40_000 });
    expect(done.state).toBe('succeeded');
    // The keyframe the worker got is the parent's last frame.
    const input = readFileSync(join(server.home, 'outputs', 'video', res.json.id, 'inputs', 'keyframe-0.png'));
    expect(input.equals(readFileSync(join(server.home, 'outputs', 'video', parent.id, 'last.png')))).toBe(true);
  }, 90_000);

  it('keeps several trailing frames in smooth mode, and a continuation of a continuation stays in the sequence', async () => {
    const root = await makeClip();
    const res = await server.call(`/v1/jobs/${root.id}/extend`, { key, body: { mode: 'smooth', overlap: 3 } });
    expect(res.status, res.text).toBe(202);
    expect(res.json.params.prompt).toBe('a red fox runs through snow');
    expect(res.json.params.inputs.map((input: { frame: number }) => input.frame)).toEqual([0, 1, 2]);
    expect(res.json.params.extend).toMatchObject({ mode: 'smooth', overlap: 3, index: 1 });
    const second = await waitJob(server, key, res.json.id, { timeoutMs: 40_000 });
    realize(second.id, clipB);

    const third = await server.call(`/v1/jobs/${second.id}/extend`, { key, body: {} });
    expect(third.status, third.text).toBe(202);
    expect(third.json.params.extend).toMatchObject({ of: second.id, sequence_id: root.id, index: 2 });
    await waitJob(server, key, third.json.id, { timeoutMs: 40_000 });

    const seq = await server.call(`/v1/jobs/${second.id}/sequence`, { key });
    expect(seq.status, seq.text).toBe(200);
    expect(seq.json).toMatchObject({ object: 'video.sequence', sequence_id: root.id, chain: [root.id, second.id] });
    expect(seq.json.clips.map((clip: { id: string }) => clip.id)).toEqual([root.id, second.id, third.json.id]);
    expect(seq.json.clips[1].extend).toMatchObject({ of: root.id, overlap: 3 });
    // Someone else's key cannot see the run.
    expect((await server.call(`/v1/jobs/${second.id}/sequence`, { key: other })).status).toBe(404);

    // Join the run: the continuation's repeated frames are dropped.
    const joined = await server.call('/v1/videos/join', { key, body: { ids: [root.id, second.id] } });
    expect(joined.status, joined.text).toBe(201);
    expect(joined.json).toMatchObject({ kind: 'video', op: 'join', state: 'succeeded', params: { mode: 'joined', joined: { ids: [root.id, second.id], trimmed: [0, 3] } } });
    expect(joined.json.outputs).toEqual(['video.mp4', 'poster.jpg', 'last.png']);
    const file = join(server.home, 'outputs', 'video', joined.json.id, 'video.mp4');
    const probe = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=nb_read_frames,width,height', '-of', 'csv=p=0', file]);
    expect(probe.stdout.toString().trim()).toBe('832,480,47');
    const mp4 = await server.call(`/v1/jobs/${joined.json.id}/video`, { key });
    expect(mp4.status).toBe(200);
    expect(mp4.headers['content-type']).toBe('video/mp4');
    expect((await server.call(`/v1/jobs/${joined.json.id}/poster`, { key })).status).toBe(200);
    // Listed in the library like any clip, and deleted like one.
    const list = await server.call('/v1/jobs?kind=video', { key });
    expect(list.json.jobs.some((job: { id: string }) => job.id === joined.json.id)).toBe(true);
    expect((await server.call(`/v1/jobs/${joined.json.id}`, { key: other })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${joined.json.id}`, { key, method: 'DELETE' })).status).toBe(200);
    expect(existsSync(file)).toBe(false);

    // trim_overlap false keeps every frame.
    const whole = await server.call('/v1/videos/join', { key, body: { ids: [root.id, second.id], trim_overlap: false } });
    expect(whole.json.params.joined.trimmed).toEqual([0, 0]);
  }, 120_000);

  it('refuses what it cannot do', async () => {
    const clip = await makeClip();
    const bad = async (path: string, body: unknown, status: number, message: RegExp, as = key): Promise<void> => {
      const res = await server.call(path, { key: as, body });
      expect(res.status, res.text).toBe(status);
      expect(res.json.error.message).toMatch(message);
    };
    await bad(`/v1/jobs/${clip.id}/extend`, { mode: 'sideways' }, 422, /mode must be last_frame or smooth/);
    await bad(`/v1/jobs/${clip.id}/extend`, { mode: 'smooth', overlap: 9 }, 422, /overlap must be a whole number from 2 to 5/);
    await bad(`/v1/jobs/${clip.id}/extend`, { keyframes: [] }, 422, /keyframes cannot be sent here/);
    await bad(`/v1/jobs/${clip.id}/extend`, { seconds: 9 }, 422, /seconds must be a number from 1 to 5/);
    await bad(`/v1/jobs/${clip.id}/extend`, {}, 404, /Unknown video id/, other);
    await bad('/v1/jobs/vid_doesnotexist0000/extend', {}, 404, /Unknown video id/);
    await bad('/v1/videos/join', { ids: [clip.id] }, 422, /Join 2 to 12 clips/);
    await bad('/v1/videos/join', { ids: 'nope' }, 422, /ids must be a list/);
    await bad('/v1/videos/join', { ids: [clip.id, clip.id] }, 404, /Unknown video id/, other);
    const incognito = await server.call('/v1/videos/join', { key, headers: { 'x-moonpie-incognito': '1' }, body: { ids: [clip.id, clip.id] } });
    expect(incognito.status).toBe(409);
    // A key without the video scope.
    const images = server.createKey({ name: 'images-only', scopes: ['images'] }).key;
    expect((await server.call(`/v1/jobs/${clip.id}/extend`, { key: images, body: {} })).status).toBe(403);
    expect((await server.call('/v1/videos/join', { key: images, body: { ids: [clip.id, clip.id] } })).status).toBe(403);
  }, 90_000);

  it('a join counts against the daily quota, and one key runs one join at a time (SEC-35)', async () => {
    const a = await makeClip();
    const b = await makeClip(clipB);
    const keyId = server.app.ctx.keys.list().find((entry) => entry.name === 'owner')!.id;
    server.app.ctx.keys.update(keyId, { daily_job_quota: 1 });
    try {
      const refused = await server.call('/v1/videos/join', { key, body: { ids: [a.id, b.id] } });
      expect(refused.status).toBe(429);
      expect(refused.json.error.code).toBe('quota_exceeded');
    } finally {
      server.app.ctx.keys.update(keyId, { daily_job_quota: 100 });
    }
    const both = await Promise.all([1, 2].map(() => server.call('/v1/videos/join', { key, body: { ids: [a.id, b.id, a.id, b.id] } })));
    expect(both.map((res) => res.status).sort()).toEqual([201, 429]);
    expect(both.find((res) => res.status === 429)!.json.error.message).toMatch(/other join is still running/);
    // The slot is free again once the join is done.
    expect((await server.call('/v1/videos/join', { key, body: { ids: [a.id, b.id] } })).status).toBe(201);
  }, 90_000);

  it('is served to the focused Video studio page under /api/studio', async () => {
    const clip = await makeClip();
    const res = await server.call(`/api/studio/v1/jobs/${clip.id}/sequence`, { key, port: server.studio.video });
    expect(res.status, res.text).toBe(200);
    expect(res.json.chain).toEqual([clip.id]);
  }, 60_000);
});
