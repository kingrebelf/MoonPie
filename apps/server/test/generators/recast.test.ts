import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AI_SOURCE_TYPE, planRecastPieces, recastEstimateS, recastFrames } from '@moonpie/shared';
import { Generators } from '../../src/generators/kinds.js';
import { animateSpec, frameArgs, muxArgs, parseSourceInfo, pieceSpec, prepSpec, provenanceArgs, voiceSpec, type RecastSpec } from '../../src/generators/recast.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { REPO, fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Recast: `POST /v1/videos/recast` and its preparer (generators/recast.ts). The models are the dev stand-ins (the
 * video one writes a small real MP4), ffmpeg is real: reading the source, the joining and the final file with its
 * AI-made marks are exercised for real. The specs the server sends are checked against the real workers' schemas.
 */

type AnyJob = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const b64 = (bytes: Buffer): string => bytes.toString('base64');

describe('recast: the plan', () => {
  it('piece lengths are always 4k+1 between 17 and 81', () => {
    expect([1, 16, 17, 18, 21, 80, 81].map(recastFrames)).toEqual([17, 17, 17, 21, 21, 81, 81]);
  });

  it('a short video is one piece, padded up to a length the model takes', () => {
    expect(planRecastPieces(48)).toEqual({ total: 48, padded: 49, pieces: [{ start: 0, frames: 49, carry: 0 }] });
    expect(planRecastPieces(5)).toEqual({ total: 5, padded: 17, pieces: [{ start: 0, frames: 17, carry: 0 }] });
    expect(planRecastPieces(81).pieces).toEqual([{ start: 0, frames: 81, carry: 0 }]);
  });

  it('a long video is cut into pieces that each start on the last frames of the one before', () => {
    const plan = planRecastPieces(480, 5); // 30 s
    expect(plan.pieces[0]).toEqual({ start: 0, frames: 81, carry: 0 });
    expect(plan.pieces[1]).toEqual({ start: 76, frames: 81, carry: 5 });
    expect(plan.pieces).toHaveLength(7);
    for (const total of [82, 83, 100, 157, 158, 233, 480, 481, 960, 1000]) {
      for (const overlap of [1, 3, 5, 9, 16]) {
        const p = planRecastPieces(total, overlap);
        let end = 0;
        p.pieces.forEach((piece, n) => {
          expect((piece.frames - 1) % 4, `${total}/${overlap}`).toBe(0);
          expect(piece.frames).toBeGreaterThanOrEqual(17);
          expect(piece.frames).toBeLessThanOrEqual(81);
          expect(piece.carry).toBe(n === 0 ? 0 : overlap);
          expect(piece.start).toBe(end - piece.carry); // it starts exactly on the frames it takes over
          end = piece.start + piece.frames;
        });
        // Joined (carried frames dropped) the pieces cover the source once, plus at most a few repeated end frames.
        const joined = p.pieces.reduce((sum, piece) => sum + piece.frames - piece.carry, 0);
        expect(joined).toBe(p.padded);
        expect(p.padded).toBeGreaterThanOrEqual(total);
        expect(p.padded - total).toBeLessThan(17);
      }
    }
  });

  it('estimates grow with length, quality and resolution, and shrink with more GPUs', () => {
    const base = recastEstimateS(10, { quality: 'fast', resolution: '480p', gpus: 2 });
    expect(recastEstimateS(30, { quality: 'fast', resolution: '480p', gpus: 2 })).toBeGreaterThan(base * 2);
    expect(recastEstimateS(10, { quality: 'quality', resolution: '480p', gpus: 2 })).toBeGreaterThan(base);
    expect(recastEstimateS(10, { quality: 'fast', resolution: '720p', gpus: 2 })).toBeGreaterThan(base * 3);
    expect(recastEstimateS(10, { quality: 'fast', resolution: '480p', gpus: 4 })).toBeLessThan(base);
    expect(recastEstimateS(10, { quality: 'fast', resolution: '480p', gpus: 2, voice: true })).toBeGreaterThan(base);
  });
});

describe('recast: ffmpeg arguments and worker specs', () => {
  it('reads length and streams from what ffmpeg prints', () => {
    const text = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':\n  Duration: 00:01:07.48, start: 0.000000, bitrate: 1205 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 25 fps\n  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo";
    expect(parseSourceInfo(text)).toEqual({ seconds: 67.48, has_audio: true, has_video: true });
    expect(parseSourceInfo('  Duration: 00:00:02.00, start: 0\n  Stream #0:0: Video: vp9, 640x360')).toEqual({ seconds: 2, has_audio: false, has_video: true });
    expect(parseSourceInfo('garbage')).toEqual({ seconds: 0, has_audio: false, has_video: false });
  });

  it('frames are 16 fps, cover-cropped to the model size, and never longer than allowed', () => {
    const args = frameArgs(['-f', 'mov'], '/in/source.mp4', 30, 832, 480, '/w/frames/%05d.png');
    expect(args.join(' ')).toContain('-f mov -i /in/source.mp4 -t 30.000');
    expect(args).toContain('fps=16,scale=832:480:force_original_aspect_ratio=increase,crop=832:480,setsar=1');
    expect(args.slice(-3)).toEqual(['-threads', '4', '/w/frames/%05d.png']);
  });

  it('the result says in the file that it is AI-made', () => {
    const tags = provenanceArgs('My clip', 'Wan 2.2 VACE-Fun A14B', true);
    expect(tags).toContain('+faststart+use_metadata_tags');
    expect(tags).toContain('ai_generated=true');
    expect(tags).toContain(`digital_source_type=${AI_SOURCE_TYPE}`);
    expect(tags.find((tag) => tag.startsWith('comment='))).toMatch(/AI-generated video .*replaced by AI and the voice was changed by AI/);
    expect(provenanceArgs('x', 'y', false).find((tag) => tag.startsWith('comment='))).not.toMatch(/voice/);
    const withSound = muxArgs('/w/silent.mp4', '/w/audio.wav', 100, '/o/video.mp4', tags);
    expect(withSound.join(' ')).toContain('-map 0:v:0 -map 1:a:0 -frames:v 100 -c:v copy -c:a aac -b:a 160k -t 6.2500');
    expect(muxArgs('/w/silent.mp4', null, 100, '/o/video.mp4', tags)).toContain('-an');
  });

  const spec: RecastSpec = {
    source: '/o/video/vid_x/inputs/source.mp4', references: ['/o/video/vid_x/inputs/reference-0.png', '/o/video/vid_x/inputs/reference-1.jpg'],
    prompt: '', negative_prompt: '', background: 'keep', resolution: '480p', width: 832, height: 480, quality: 'fast', seed: 7, mask_grow: 0.04,
    seconds: 10, has_audio: true, audio: 'keep', voice: { id: 'v0000aaaa', name: 'Mine', samplePath: '/o/avatar/voices/v0000aaaa.wav', similarity: 0.7, pitch: 'auto' },
    overlap: 5, engine: 'vace', queue_class: 'batch',
  };
  const manifest = (worker: string): { ops: Record<string, { job_schema: JsonSchema }> } => JSON.parse(readFileSync(join(REPO, 'workers', worker, 'manifest.json'), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };

  it('the real video worker takes exactly the piece spec the server sends', () => {
    const schema = manifest('video').ops.recast!.job_schema;
    const plan = planRecastPieces(160, 5);
    const first = pieceSpec(spec, plan.pieces[0]!, { frames: '/w/frames', pose: '/p/pose', mask: '/p/mask' }, [], false);
    expect(validate(schema, first)).toMatchObject({ start: 0, num_frames: 81, tail: 5, carry: [], background: 'keep', quality: 'fast', width: 832, height: 480, seed: 7 });
    expect((first.references as unknown[]).length).toBe(2);
    expect(String(first.prompt).length).toBeGreaterThan(10); // an empty prompt becomes the neutral sentence
    const carried = ['/w/tail-0/00.png', '/w/tail-0/01.png', '/w/tail-0/02.png', '/w/tail-0/03.png', '/w/tail-0/04.png'];
    const second = pieceSpec(spec, plan.pieces[1]!, { frames: '/w/frames', pose: '/p/pose', mask: '/p/mask' }, carried, true);
    expect(validate(schema, second)).toMatchObject({ start: 76, num_frames: plan.pieces[1]!.frames, tail: 0, carry: carried.map((path) => ({ path })) });
    expect(validate(schema, pieceSpec({ ...spec, background: 'new' }, plan.pieces[0]!, { frames: '/w/frames', pose: '/p/pose', mask: null }, [], true))).toMatchObject({ mask_dir: null, background: 'new' });
    expect(() => validate(schema, { ...first, num_frames: 200 })).toThrow();
    expect(() => validate(schema, { ...first, surprise: 1 })).toThrow();
  });

  it('the real cutout worker takes the movement spec, and the real voice worker the dialogue spec', () => {
    expect(validate(manifest('cutout').ops.video_prep!.job_schema, prepSpec(spec, '/w/frames', 157))).toMatchObject({ count: 157, start: 0, mask: true, pose: true, person: 'largest' });
    expect(validate(manifest('cutout').ops.video_prep!.job_schema, prepSpec({ background: 'new' }, '/w/frames', 17))).toMatchObject({ mask: false });
    const voice = validate(manifest('music-voice').ops.convert!.job_schema, voiceSpec(spec.voice!, '/w/audio.wav')) as Record<string, unknown>;
    // Dialogue, not a song: speech compared with speech, no key matching, levels left alone, timing untouched.
    expect(voice).toMatchObject({ song_path: '/w/audio.wav', voice_path: '/o/avatar/voices/v0000aaaa.wav', source_kind: 'speech', key_match: 'off', pitch: 'auto', normalize: false, vocals_path: null });
  });

  it('the prepared Wan Animate worker takes the one-job spec, with face clips instead of face points', () => {
    const made = animateSpec({ ...spec, engine: 'animate' }, { frames: '/w/frames', pose: '/p/pose', mask: '/p/mask', face: '/p/face' }, 160);
    expect(validate(manifest('video-animate').ops.recast!.job_schema, made)).toMatchObject({ count: 160, mode: 'replace', face_dir: '/p/face', segment_frames: 77, carry_frames: 5, steps: 12, reference: { path: spec.references[0] } });
    expect(animateSpec({ ...spec, engine: 'animate', background: 'new', quality: 'quality', overlap: 3 }, { frames: '/f', pose: '/p', mask: null, face: '/c' }, 20)).toMatchObject({ mode: 'animate', steps: 20, carry_frames: 1, mask_dir: null });
    expect(validate(manifest('cutout').ops.video_prep!.job_schema, prepSpec({ background: 'keep', engine: 'animate' }, '/w/frames', 160))).toMatchObject({ face: false, face_crops: true, mask: true });
    expect(prepSpec({ background: 'keep', engine: 'vace' }, '/w/frames', 160)).toMatchObject({ face: true, face_crops: false });
  });
});

describe.skipIf(!hasFfmpeg)('recast: the route and the pipeline', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let media: string;
  let clip: Buffer;
  let silentClip: Buffer;
  const person = png(256, 256, 'opaque');

  beforeAll(async () => {
    const video = fakeModel({ kind: 'video', eligible: [2, 1], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 65536 }, { name: 'poster.jpg' }, { name: 'last.png' }], duration_s: 0.3, args: ['--valid-media'], extra: { gpus_per_replica: 2, pairs: [[2, 1]], solo_after_s: 3, vram_mb_by_gpu: { '1': 24000 }, idle_ttl_s: 2, max_replicas: 1 } });
    const cutout = fakeModel({ kind: 'cutout', home: [2], eligible: [2, 1, 3, 0], vram_mb: 3000, files: [{ name: 'prep.json' }], duration_s: 0.1 });
    const swapper = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    const animate = fakeModel({ kind: 'video', eligible: [1, 2], vram_mb: 30000, files: [{ name: 'video.mp4', bytes: 65536 }, { name: 'poster.jpg' }, { name: 'last.png' }], duration_s: 0.3, args: ['--valid-media'], extra: { idle_ttl_s: 2 } });
    server = await startGenServer({ models: machineModels({ video, cutout, 'music-voice': swapper, 'video-animate': animate }), generators: { recast: { max_seconds: 8 } }, workerPortBase: 9890 });
    const made = server.createKey({ name: 'owner', daily_job_quota: 100 });
    key = made.key;
    other = server.createKey({ name: 'other', scopes: ['images'] }).key;
    const voices = join(server.app.ctx.paths.outputs, 'avatar', 'voices');
    mkdirSync(voices, { recursive: true });
    writeFileSync(join(voices, 'v0000aaaa.json'), JSON.stringify({ id: 'v0000aaaa', name: 'Mine', type: 'clone', owner: `key:${made.api_key.id}` }));
    writeFileSync(join(voices, 'v0000aaaa.wav'), Buffer.alloc(4000));
    writeFileSync(join(voices, 'v0000bbbb.json'), JSON.stringify({ id: 'v0000bbbb', name: 'Theirs', type: 'clone', owner: 'key:someoneelse' }));
    writeFileSync(join(voices, 'v0000bbbb.wav'), Buffer.alloc(4000));
    media = mkdtempSync(join(tmpdir(), 'moonpie-recast-test-'));
    const make = (file: string, seconds: number, sound: boolean): Buffer => {
      const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc=size=320x180:rate=25:duration=${seconds}`, ...(sound ? ['-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`] : []), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', ...(sound ? ['-c:a', 'aac', '-shortest'] : []), join(media, file)]);
      expect(run.status, run.stderr?.toString()).toBe(0);
      return readFileSync(join(media, file));
    };
    clip = make('talk.mp4', 6, true); // 96 frames at 16 fps: two pieces
    silentClip = make('silent.mp4', 2, false);
  }, 90_000);
  afterAll(async () => {
    await server?.close();
    if (media) rmSync(media, { recursive: true, force: true });
  });

  const post = (body: Record<string, unknown>, who = key) => server.call('/v1/videos/recast', { key: who, method: 'POST', body });
  const hidden = (): AnyJob[] => (server.app.ctx.db.all("SELECT id, params FROM jobs WHERE kind IN ('video','cutout','music')") as { id: string; params: string }[]).map((row) => ({ id: row.id, ...JSON.parse(row.params) })).filter((job) => job.meta?.hidden === true);

  it('says what the form needs to know', async () => {
    const info = await server.call('/v1/videos/recast', { key });
    expect(info.status).toBe(200);
    expect(info.json).toMatchObject({ enabled: true, available: true, missing: [], engine: 'vace', max_seconds: 8, overlap_frames: 5, voice_swap: true, consent_required: true, limits: { references: 4 } });
    expect((await server.call('/v1/videos/recast', { key: other })).status).toBe(403);
  });

  it('refuses a request without consent, pictures, a video, or with someone else\'s voice', async () => {
    const good = { video: b64(clip), references: [b64(person)], consent: true };
    const noConsent = await post({ ...good, consent: false });
    expect(noConsent.status).toBe(422);
    expect(noConsent.json.error.message).toMatch(/consent must be true/);
    expect((await post({ video: b64(clip), references: [b64(person)] })).status).toBe(422);
    const noPictures = await post({ video: b64(clip), consent: true });
    expect(noPictures.status).toBe(422);
    expect(noPictures.json.error.message).toMatch(/1 to 4 pictures/);
    expect((await post({ ...good, references: Array(5).fill(b64(person)) })).status).toBe(422);
    expect((await post({ references: [b64(person)], consent: true })).status).toBe(422);
    const notVideo = await post({ ...good, video: b64(person) });
    expect(notVideo.status).toBe(422);
    expect(notVideo.json.error.message).toMatch(/not a readable video/);
    expect((await post({ ...good, voice: 'v0000bbbb' })).status).toBe(404);
    expect((await post({ ...good, voice: 'af_heart' })).status).toBe(422);
    expect((await post({ ...good, background: 'blur' })).status).toBe(422);
    expect((await post({ ...good, voice: 'v0000aaaa', voice_pitch: 40 })).status).toBe(422);
    expect((await post(good, other)).status).toBe(403);
    // Nothing of the refused requests was kept.
    const dir = join(server.home, 'outputs', 'video');
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it('recasts a video in two pieces, keeps the sound, and marks the result as AI-made', async () => {
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => unknown }, 'spec');
    const created = await post({ video: b64(clip), references: [b64(person), b64(person)], prompt: 'a woman with red hair', consent: true, name: 'Red', seed: 11 });
    expect(created.status, created.text).toBe(202);
    const job = created.json as AnyJob;
    expect(job.id).toMatch(/^vid_/);
    expect(job.params).toMatchObject({ mode: 'recast', prompt: 'a woman with red hair', background: 'keep', resolution: '480p', aspect: '16:9', width: 832, height: 480, quality: 'fast', steps: 4, seed: 11, pieces: 2, references: 2, audio: 'original', voice: null, engine: 'vace', ai_generated: true, trimmed: false });
    expect(job.recast).toMatchObject({ pieces: 2, voice: null, engine: 'vace' });
    expect(JSON.stringify(job)).not.toContain(server.home); // no server path reaches the client
    const done = await waitJob(server, key, job.id, { timeoutMs: 120_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    const calls = spec.mock.calls.map((call) => ({ model: call[0] as string, op: call[1] as string, spec: call[2] as AnyJob }));
    spec.mockRestore();
    expect(done.recast).toMatchObject({ stage: 'done', piece: 2, pieces: 2 });
    expect(done.name).toBe('Red');
    expect(done.files.map((file: AnyJob) => file.name)).toEqual(['video.mp4', 'poster.jpg', 'last.png', 'provenance.json']);
    expect(done.metadata).toMatchObject({ mode: 'recast', width: 832, height: 480, fps: 16, pieces: 2, seed: 11, audio: 'original', voice_changed: false, ai_generated: true, background: 'keep' });
    expect(done.metadata.num_frames).toBeGreaterThanOrEqual(95);
    expect(done.metadata.num_frames).toBeLessThanOrEqual(97);

    // What the steps were asked to do: the movement of every (padded) frame, then two chained pieces.
    const prep = calls.find((call) => call.op === 'video_prep')!;
    expect(prep.model).toBe('cutout');
    const plan = planRecastPieces(done.metadata.num_frames, 5);
    expect(prep.spec).toMatchObject({ start: 0, count: plan.padded, mask: true, pose: true });
    const pieces = calls.filter((call) => call.op === 'recast');
    expect(pieces.map((call) => call.model)).toEqual(['video', 'video']);
    expect(pieces[0]!.spec).toMatchObject({ start: 0, num_frames: 81, carry: [], tail: 5, seed: 11, prompt: 'a woman with red hair', width: 832, height: 480 });
    expect(pieces[1]!.spec).toMatchObject({ start: 76, num_frames: plan.pieces[1]!.frames, tail: 0, seed: 11 });
    expect(pieces[1]!.spec.carry.length).toBeGreaterThan(0); // the first piece's last frames
    expect(pieces[1]!.spec.carry.length).toBeLessThanOrEqual(5);
    expect(pieces[0]!.spec.frames_dir).toBe(prep.spec.frames_dir);
    expect(pieces[0]!.spec.pose_dir).toMatch(/outputs\/[^/]+\/[^/]+\/pose$/);
    expect(pieces[0]!.spec.mask_dir).toMatch(/outputs\/[^/]+\/[^/]+\/mask$/);
    expect(calls.some((call) => call.model === 'music-voice')).toBe(false);

    // The file: a real MP4 with video and sound, saying inside that it is AI-made.
    const dir = join(server.home, 'outputs', 'video', job.id);
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', join(dir, 'video.mp4')]).stderr.toString();
    expect(probe).toMatch(/Video: h264/);
    expect(probe).toMatch(/Audio: aac/);
    expect(probe).toMatch(/832x480/);
    expect(probe).toMatch(/ai_generated\s*: true/);
    expect(probe).toMatch(/comment\s*: AI-generated video \(Moon-Pie Recast/);
    expect(probe).toContain(AI_SOURCE_TYPE);
    expect(probe).toMatch(/title\s*: Red/);
    const provenance = JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8')) as AnyJob;
    expect(provenance).toMatchObject({ ai_generated: true, digital_source_type: AI_SOURCE_TYPE, person_replaced: true, voice_changed: false, pieces: 2, consent: { given: true }, job: job.id });
    // The working files are gone, the uploads are kept, the helper jobs are removed.
    expect(existsSync(join(dir, 'work'))).toBe(false);
    expect(readdirSync(join(dir, 'inputs')).sort()).toEqual(['first.png', 'reference-0.png', 'reference-1.png', 'source.mp4']);
    expect(hidden()).toEqual([]);
    const listed = (await server.call('/v1/jobs?kind=video', { key })).json as { jobs: AnyJob[] };
    expect(listed.jobs.map((entry) => entry.id)).toEqual([job.id]);
    expect((await server.call(`/v1/jobs/${job.id}/video`, { key })).status).toBe(200);
    // The promise is on record.
    const audit = server.app.ctx.db.all("SELECT action, target FROM audit_log WHERE action = 'video.recast'") as { target: string }[];
    expect(audit.map((row) => row.target)).toContain(job.id);
    // A recast is not run again from its record (the upload form is the way).
    const again = await server.call(`/v1/jobs/${job.id}/rerun`, { key, method: 'POST', body: {} });
    expect(again.status).toBeGreaterThanOrEqual(400);
  }, 150_000);

  it('changes the voice: the dialogue goes through the voice model in a voice of your library', async () => {
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => unknown }, 'spec');
    const created = await post({ video: b64(clip), references: [b64(person)], voice: 'v0000aaaa', voice_similarity: 0.5, background: 'new', quality: 'quality', consent: true });
    expect(created.status, created.text).toBe(202);
    expect(created.json.params).toMatchObject({ audio: 'voice', voice: 'v0000aaaa', voice_name: 'Mine', background: 'new', steps: 8 });
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 120_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    const calls = spec.mock.calls.map((call) => ({ model: call[0] as string, op: call[1] as string, spec: call[2] as AnyJob }));
    spec.mockRestore();
    const voice = calls.find((call) => call.model === 'music-voice')!;
    expect(voice.op).toBe('convert');
    expect(voice.spec).toMatchObject({ source_kind: 'speech', key_match: 'off', similarity: 0.5, pitch: 'auto', normalize: false });
    expect(voice.spec.voice_path).toMatch(/avatar\/voices\/v0000aaaa\.wav$/);
    expect(voice.spec.song_path).toMatch(/work\/audio\.wav$/);
    // background new: no mask is asked for, and the pieces get none.
    expect(calls.find((call) => call.op === 'video_prep')!.spec).toMatchObject({ mask: false });
    expect(calls.find((call) => call.op === 'recast')!.spec).toMatchObject({ mask_dir: null, background: 'new', quality: 'quality' });
    expect(done.metadata).toMatchObject({ voice_changed: true, voice: 'v0000aaaa', audio: 'dialogue converted, background original' });
    const dir = join(server.home, 'outputs', 'video', created.json.id);
    expect(spawnSync('ffmpeg', ['-hide_banner', '-i', join(dir, 'video.mp4')]).stderr.toString()).toMatch(/the voice was changed by AI/);
    expect(JSON.parse(readFileSync(join(dir, 'provenance.json'), 'utf8'))).toMatchObject({ voice_changed: true, voice_model: 'Seed-VC', background: 'generated' });
    expect(hidden()).toEqual([]);
  }, 150_000);

  it('a silent, short clip is one piece without sound; a long one is cut at max_seconds', async () => {
    const created = await post({ video: `data:video/mp4;base64,${b64(silentClip)}`, references: [b64(person)], voice: 'v0000aaaa', consent: 'true' });
    expect(created.status, created.text).toBe(202);
    expect(created.json.params).toMatchObject({ pieces: 1, audio: 'none', seconds: 2 });
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 90_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    expect(done.metadata).toMatchObject({ pieces: 1, audio: 'none', voice_changed: false });
    const probe = spawnSync('ffmpeg', ['-hide_banner', '-i', join(server.home, 'outputs', 'video', created.json.id, 'video.mp4')]).stderr.toString();
    expect(probe).not.toMatch(/Audio:/);

    const long = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=180x320:rate=10:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', join(media, 'long.mp4')]);
    expect(long.status).toBe(0);
    const cut = await post({ video: b64(readFileSync(join(media, 'long.mp4'))), references: [b64(person)], consent: true });
    expect(cut.status, cut.text).toBe(202);
    // Portrait source: the 9:16 size; 12 s cut to the 8 s this server allows.
    expect(cut.json.params).toMatchObject({ aspect: '9:16', width: 480, height: 832, seconds: 8, source_seconds: 12, trimmed: true, num_frames: 128, pieces: 2 });
    const cancelled = await server.call(`/v1/jobs/${cut.json.id}/cancel`, { key, method: 'POST', body: {} });
    expect(cancelled.status).toBeLessThan(300);
    const end = await waitJob(server, key, cut.json.id, { timeoutMs: 60_000 });
    expect(end.state).toBe('cancelled');
  }, 200_000);

  it('engine animate: one job on the video-animate worker does the whole clip', async () => {
    server.app.ctx.config.patch({ generators: { recast: { engine: 'animate' } } });
    try {
      expect((await server.call('/v1/videos/recast', { key })).json).toMatchObject({ engine: 'animate', available: true });
      const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => unknown }, 'spec');
      const created = await post({ video: b64(clip), references: [b64(person)], consent: true });
      expect(created.status, created.text).toBe(202);
      expect(created.json.params).toMatchObject({ engine: 'animate' });
      const done = await waitJob(server, key, created.json.id, { timeoutMs: 120_000 });
      const calls = spec.mock.calls.map((call) => ({ model: call[0] as string, op: call[1] as string, spec: call[2] as AnyJob }));
      spec.mockRestore();
      expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
      const video = calls.filter((call) => call.op === 'recast');
      expect(video.map((call) => call.model)).toEqual(['video-animate']);
      expect(video[0]!.spec).toMatchObject({ mode: 'replace', count: done.metadata.num_frames, segment_frames: 77 });
      expect(video[0]!.spec.face_dir).toMatch(/\/face$/);
      expect(calls.find((call) => call.op === 'video_prep')!.spec).toMatchObject({ face: false, face_crops: true, count: done.metadata.num_frames });
      expect(done.metadata).toMatchObject({ engine: 'animate', model: 'Wan 2.2 Animate 14B', ai_generated: true });
      expect(done.files.map((file: AnyJob) => file.name)).toContain('provenance.json');
      expect(hidden()).toEqual([]);
    } finally {
      server.app.ctx.config.patch({ generators: { recast: { engine: 'vace' } } });
    }
  }, 150_000);

  it('multipart uploads work, and the switch turns the feature off', async () => {
    const boundary = '----recasttest';
    const part = (name: string, value: string | Buffer, filename?: string): Buffer => Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${filename ? `; filename="${filename}"` : ''}\r\n${filename ? 'Content-Type: application/octet-stream\r\n' : ''}\r\n`),
      Buffer.isBuffer(value) ? value : Buffer.from(value), Buffer.from('\r\n'),
    ]);
    const body = Buffer.concat([part('video', silentClip, 'clip.mp4'), part('references[]', person, 'a.png'), part('references[]', person, 'b.png'), part('consent', 'true'), part('audio', 'none'), part('name', 'Upload'), Buffer.from(`--${boundary}--\r\n`)]);
    const created = await server.call('/v1/videos/recast', { key, method: 'POST', body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(created.status, created.text).toBe(202);
    expect(created.json.params).toMatchObject({ references: 2, audio: 'none' });
    expect(created.json.name).toBe('Upload');
    await server.call(`/v1/jobs/${created.json.id}/cancel`, { key, method: 'POST', body: {} });
    await waitJob(server, key, created.json.id, { timeoutMs: 60_000 });

    server.app.ctx.config.patch({ generators: { recast: { enabled: false } } });
    const off = await post({ video: b64(silentClip), references: [b64(person)], consent: true });
    expect(off.status).toBe(403);
    expect((await server.call('/v1/videos/recast', { key })).json).toMatchObject({ enabled: false, available: false });
    server.app.ctx.config.patch({ generators: { recast: { enabled: true } } });
  }, 120_000);
});
