/**
 * Foley, "Add sound" on a video (docs/FOLEY.md): the cue sheet rules, the vision prompt, the ffmpeg mix, and the
 * whole flow against the GPU-free fake workers (the sound engines write real WAV files; the clip gets a real MP4
 * written over the fake's stand-in bytes). The language model is replaced: what it is asked is checked instead.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  FOLEY_LOUDNESS_DB, cleanFoleyCues, defaultFoleyEngine, estimateFoleySeconds, foleyInfoOf, foleySoundSeconds, parseCueSheet, type FoleyTakeCue, type LlmModel,
} from '@moonpie/shared';
import { FoleyService, cueSheetMessages, foleyMixArgs, frameTimes, keepsSound } from '../../src/generators/foley.js';
import { InProcessMediaProvider, serverMediaTools } from '../../src/agents/media.js';
import type { Principal } from '../../src/auth/principal.js';
import { RenderGate, probeMedia } from '../../src/generators/ffmpeg-run.js';
import { fakeModel, machineModels, png, startGenServer, waitJob, type GenServer } from './helpers.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe('cue sheets (pure)', () => {
  it('picks the bed engine for a cue that covers most of the clip and the hit engine for a short one', () => {
    expect(defaultFoleyEngine(0, 5, 5)).toBe('moss');
    expect(defaultFoleyEngine(1.2, 2.2, 5)).toBe('sa3');
    // A long sound in a long clip is still a bed; past Stable Audio's 47 s only MOSS is left to ask.
    expect(defaultFoleyEngine(0, 20, 30)).toBe('moss');
    expect(defaultFoleyEngine(10, 14, 60)).toBe('sa3');
    expect(foleySoundSeconds({ start: 1.2, end: 1.6, engine: 'sa3' })).toBe(1);
    expect(foleySoundSeconds({ start: 0, end: 5, engine: 'ace' })).toBe(10);
    expect(foleySoundSeconds({ start: 0, end: 5, engine: 'moss' })).toBe(5);
  });

  it('checks a request and names the field that is wrong', () => {
    const cues = cleanFoleyCues([
      { start: 0, end: 9, description: '  Steady rain   on a tin roof ' },
      { id: 'door', start: 1.2, end: 2.4, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -3, redo: true, seed: 7 },
      { start: 3, end: 4.6, description: 'Two slow footsteps on wet gravel', enabled: false },
    ], 5);
    expect(cues).toEqual([
      { id: 'c1', start: 0, end: 5, description: 'Steady rain on a tin roof', engine: 'moss', gain_db: FOLEY_LOUDNESS_DB.normal, enabled: true, redo: false, seed: null },
      { id: 'door', start: 1.2, end: 2.4, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -3, enabled: true, redo: true, seed: 7 },
      { id: 'c3', start: 3, end: 4.6, description: 'Two slow footsteps on wet gravel', engine: 'sa3', gain_db: FOLEY_LOUDNESS_DB.normal, enabled: false, redo: false, seed: null },
    ]);
    const bad = (input: unknown, duration = 5, options = {}): { message: string; param?: string } => {
      try {
        cleanFoleyCues(input, duration, options);
      } catch (error) {
        return { message: (error as Error).message, param: (error as { param?: string }).param };
      }
      return { message: 'accepted' };
    };
    expect(bad('x')).toMatchObject({ param: 'cues' });
    expect(bad([])).toMatchObject({ message: 'Add at least one cue' });
    expect(bad([{ start: 0, end: 1, description: 'a' }])).toMatchObject({ param: 'cues[0].description' });
    expect(bad([{ start: 6, end: 7, description: 'rain' }])).toMatchObject({ param: 'cues[0].start', message: expect.stringMatching(/past the end of the clip \(5 s\)/) });
    expect(bad([{ start: 1, end: 1.05, description: 'rain' }])).toMatchObject({ param: 'cues[0].end' });
    expect(bad([{ start: 0, end: 2, description: 'rain', engine: 'suno' }])).toMatchObject({ param: 'cues[0].engine' });
    expect(bad([{ start: 0, end: 2, description: 'rain', gain_db: 40 }])).toMatchObject({ param: 'cues[0].gain_db' });
    expect(bad([{ start: 0, end: 40, description: 'rain', engine: 'moss' }], 60)).toMatchObject({ param: 'cues[0].end', message: expect.stringMatching(/MOSS-SoundEffect makes at most 30 s/) });
    expect(bad([{ start: 0, end: 2, description: 'rain', enabled: false }])).toMatchObject({ message: 'Tick at least one cue' });
    expect(bad([{ start: 0, end: 5, description: 'sad trumpet', engine: 'ace' }, { start: 0, end: 5, description: 'strings', engine: 'ace' }])).toMatchObject({ message: expect.stringMatching(/One score per clip/) });
    expect(bad([{ start: 0, end: 1, description: 'one' }, { start: 0, end: 1, description: 'two' }], 5, { maxCues: 1 })).toMatchObject({ message: 'At most 1 cues' });
    expect(bad([{ start: 0, end: 2, description: 'rain', engine: 'sa3' }], 5, { installed: () => false })).toMatchObject({ param: 'cues[0].engine', message: expect.stringMatching(/not installed/) });
    // Ids a client repeats or invents are replaced by free numbers, never by one another cue has.
    expect(cleanFoleyCues([{ id: 'c2', start: 0, end: 1, description: 'one' }, { id: 'c2', start: 0, end: 1, description: 'two' }, { id: 'Bad Id!', start: 0, end: 1, description: 'three' }], 5).map((cue) => cue.id)).toEqual(['c2', 'c3', 'c4']);
  });

  it('reads the model\'s cue sheet, forgiving what models get wrong', () => {
    const answer = [
      'Here is the cue sheet:',
      '```json',
      JSON.stringify({
        saw: 'A narrow alley at night in heavy rain. A wooden door on the left opens about a second in.',
        cues: [
          { description: 'Steady rain on a tin roof, close', start: 0, length: 5, kind: 'ambience', loudness: 'normal' },
          { description: 'Old wooden door creaks open', start: '1.2', length: 1.1, kind: 'hit', loudness: 'loud' },
          { description: 'Two slow footsteps on wet gravel', start: 3, end: 99, kind: 'hit', loudness: 'soft' },
          { description: 'x' },
          { description: 'Lonely muted trumpet', kind: 'score' },
          { description: 'Second score that is dropped', kind: 'music' },
        ],
      }),
      '```',
      'Let me know if {you} want changes.',
    ].join('\n');
    const sheet = parseCueSheet(answer, 5);
    expect(sheet?.saw).toMatch(/^A narrow alley at night/);
    expect(sheet?.cues).toEqual([
      { id: 'c1', start: 0, end: 5, description: 'Steady rain on a tin roof, close', engine: 'moss', gain_db: -6, enabled: true },
      { id: 'c2', start: 1.2, end: 2.3, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -2, enabled: true },
      { id: 'c3', start: 3, end: 5, description: 'Two slow footsteps on wet gravel', engine: 'sa3', gain_db: -12, enabled: true },
      // The score is proposed but never ticked for the user.
      { id: 'c4', start: 0, end: 5, description: 'Lonely muted trumpet', engine: 'ace', gain_db: -12, enabled: false },
    ]);
    expect(parseCueSheet(answer, 5, { score: false })?.cues.map((cue) => cue.engine)).toEqual(['moss', 'sa3', 'sa3']);
    expect(parseCueSheet(answer, 5, { maxCues: 2 })?.cues).toHaveLength(2);
    expect(parseCueSheet('I cannot see any frames.', 5)).toBeNull();
    expect(parseCueSheet('{"saw": "nothing", "cues": []}', 5)).toBeNull();
    // A bed in a clip longer than the engine can make is cut to what it can.
    expect(parseCueSheet('{"cues":[{"description":"wind","kind":"ambience"}]}', 45)?.cues[0]).toMatchObject({ engine: 'moss', start: 0, end: 30 });
  });

  it('estimates the wait from what has to be made', () => {
    const cues = [
      { start: 0, end: 5, engine: 'moss' as const, enabled: true },
      { start: 1.2, end: 2.3, engine: 'sa3' as const, enabled: true },
      { start: 3, end: 4.6, engine: 'sa3' as const, enabled: true },
      { start: 0, end: 5, engine: 'ace' as const, enabled: false },
    ];
    const all = estimateFoleySeconds(cues);
    expect(all).toBeGreaterThan(20);
    expect(all).toBeLessThan(60);
    // Reusing the bed leaves only the two short hits.
    expect(estimateFoleySeconds(cues, new Set([0]))).toBeLessThan(all);
    expect(estimateFoleySeconds(cues, new Set([0, 1, 2]))).toBe(4);
  });

  it('spreads the frames over the clip', () => {
    expect(frameTimes(5, 8)).toEqual([0.31, 0.94, 1.56, 2.19, 2.81, 3.44, 4.06, 4.69]);
    expect(frameTimes(4, 2)).toEqual([1, 3]);
  });

  it('asks the model with the frames in order, or with the prompt when it cannot see', () => {
    const seen = cueSheetMessages({ duration: 5, frames: [{ time: 0.31, url: 'data:image/jpeg;base64,AAA' }, { time: 0.94, url: 'data:image/jpeg;base64,BBB' }], prompt: 'a rainy alley', score: true, maxCues: 6 });
    expect(seen[0]?.content).toMatch(/You are shown 2 frames of a 5 second clip/);
    expect(seen[0]?.content).toMatch(/optionally, one "score" cue/);
    expect(seen[1]?.content).toEqual([
      { type: 'text', text: 'Clip length: 5 s. The prompt that made it: "a rainy alley"' },
      { type: 'text', text: 'Frame at 0.31 s:' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAA' } },
      { type: 'text', text: 'Frame at 0.94 s:' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,BBB' } },
    ]);
    const blind = cueSheetMessages({ duration: 5, frames: [], prompt: 'a rainy alley', score: false, maxCues: 4 });
    expect(blind[0]?.content).toMatch(/You cannot see the clip/);
    expect(blind[0]?.content).toMatch(/- No music\./);
    expect(blind[1]?.content).toBe('Clip length: 5 s. The prompt that made it: "a rainy alley"');
  });

  it('keeps a sound only when the cue asks for the same sound of the same length', () => {
    const old: FoleyTakeCue = { id: 'c1', start: 1, end: 2, description: 'door', engine: 'sa3', gain_db: -6, enabled: true, sound: 'made' };
    const cue = { ...old, redo: false };
    expect(keepsSound(cue, old)).toBe(true);
    // Moved and turned down: still the same sound.
    expect(keepsSound({ ...cue, start: 3, end: 4, gain_db: -12 }, old)).toBe(true);
    expect(keepsSound({ ...cue, redo: true }, old)).toBe(false);
    expect(keepsSound({ ...cue, description: 'gate' }, old)).toBe(false);
    expect(keepsSound({ ...cue, engine: 'moss' }, old)).toBe(false);
    expect(keepsSound({ ...cue, end: 3 }, old)).toBe(false);
    expect(keepsSound(cue, { ...old, sound: 'waiting' })).toBe(false);
    expect(keepsSound(cue, undefined)).toBe(false);
  });

  it('mixes every cue at its moment and level, copies the picture, and cuts to the clip', () => {
    const args = foleyMixArgs({
      video: 'in.mp4', duration: 5.06, master_db: -1, original_db: null, out: 'out.mp4', soundtrack: 'st.wav',
      cues: [{ file: 'a.wav', start: 0, end: 5, gain_db: -6 }, { file: 'b.wav', start: 1.2, end: 2.3, gain_db: -2 }],
    });
    const graph = args[args.indexOf('-filter_complex') + 1] as string;
    expect(graph).toContain('[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,atrim=0:5,afade=t=in:st=0:d=0.05,afade=t=out:st=4.7:d=0.3,volume=-6dB,adelay=0:all=1[c0]');
    expect(graph).toContain('atrim=0:1.1,afade=t=in:st=0:d=0.05,afade=t=out:st=0.8:d=0.3,volume=-2dB,adelay=1200:all=1[c1]');
    expect(graph).toMatch(/\[c0\]\[c1\]amix=inputs=2:normalize=0:dropout_transition=0,volume=-1dB,alimiter=[^,]+,apad,atrim=0:5\.06,asplit=2\[mx\]\[st\]$/);
    expect(graph).not.toContain('[0:a]');
    // The picture is never encoded again.
    expect(args.slice(args.indexOf('0:v:0') - 1, args.indexOf('0:v:0') + 3)).toEqual(['-map', '0:v:0', '-c:v', 'copy']);
    expect(args.slice(-1)).toEqual(['st.wav']);
    // A clip that came with sound keeps it under the cues, at its own level; one cue needs no amix.
    const kept = foleyMixArgs({ video: 'in.mp4', duration: 5, master_db: 0, original_db: -4, out: 'o.mp4', soundtrack: 's.wav', cues: [{ file: 'a.wav', start: 0, end: 5, gain_db: 0 }] });
    expect(kept[kept.indexOf('-filter_complex') + 1]).toMatch(/^\[0:a\]aformat=[^,]+,volume=-4dB\[orig\];.*\[orig\]\[c0\]amix=inputs=2/);
    const one = foleyMixArgs({ video: 'in.mp4', duration: 5, master_db: 0, original_db: null, out: 'o.mp4', soundtrack: 's.wav', cues: [{ file: 'a.wav', start: 0, end: 5, gain_db: 0 }] });
    expect(one[one.indexOf('-filter_complex') + 1]).toContain('[c0]anull,volume=0dB');
  });
});

describe('RenderGate', () => {
  it('runs at most the limit at a time, in order, and lets a cancelled waiter go', async () => {
    const gate = new RenderGate(() => 1);
    const order: string[] = [];
    let release: () => void = () => undefined;
    const first = gate.run(() => new Promise<string>((resolve) => { order.push('a starts'); release = () => resolve('a'); }));
    let waited = 0;
    const second = gate.run(async () => { order.push('b starts'); return 'b'; }, { onWait: (ahead) => { waited = ahead; } });
    let gone = false;
    const third = gate.run(async () => 'c', { cancelled: () => gone });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(['a starts']);
    expect(waited).toBe(1);
    expect(gate.waiting).toBe(2);
    gone = true;
    expect(await third).toBeNull();
    release();
    expect(await first).toBe('a');
    expect(await second).toBe('b');
    expect(order).toEqual(['a starts', 'b starts']);
    expect(gate.active).toBe(0);
  });
});

describe.skipIf(!hasFfmpeg)('foley end to end (fake workers)', () => {
  let server: GenServer;
  let key: string;
  let ownerId: string;
  let other: string;
  let noSound: string;
  let media: string;
  let silent: string;
  let ask: MockInstance<FoleyService['ask']>;
  let vision: MockInstance<FoleyService['visionModel']>;
  const SHEET = JSON.stringify({
    saw: 'A narrow alley at night in heavy rain. A wooden door opens about a second in.',
    cues: [
      { description: 'Steady rain on a tin roof, close', start: 0, length: 2, kind: 'ambience', loudness: 'normal' },
      { description: 'Old wooden door creaks open', start: 0.6, length: 0.8, kind: 'hit', loudness: 'loud' },
      { description: 'Lonely muted trumpet', kind: 'score' },
    ],
  });

  beforeAll(async () => {
    ask = vi.spyOn(FoleyService.prototype, 'ask');
    vision = vi.spyOn(FoleyService.prototype, 'visionModel');
    const sound = (model: string): Record<string, unknown> => fakeModel({ kind: model, home: [3], eligible: [3, 1, 2, 0], vram_mb: 3000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.15, args: ['--valid-media'] });
    server = await startGenServer({
      workerPortBase: 9760,
      models: machineModels({ sound: sound('sound'), 'sound-sa3': sound('sound'), 'music-ace': fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.15, args: ['--valid-media'] }) }),
    });
    const owner = server.createKey({ name: 'owner', daily_job_quota: 200 });
    key = owner.key;
    ownerId = owner.api_key.id;
    other = server.createKey({ name: 'other' }).key;
    noSound = server.createKey({ name: 'video only', scopes: ['video'] }).key;
    media = mkdtempSync(join(tmpdir(), 'moonpie-foley-test-'));
    silent = join(media, 'silent.mp4');
    const run = spawnSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=208x120:rate=16', '-frames:v', '33', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', silent]);
    expect(run.status, run.stderr?.toString()).toBe(0);
  }, 180_000);
  afterEach(() => {
    ask.mockReset();
    ask.mockImplementation(async () => { throw new Error('no answer set up'); });
    vision.mockReset();
    vision.mockImplementation(() => null);
  });
  afterAll(async () => {
    ask?.mockRestore();
    vision?.mockRestore();
    await server?.close();
    if (media) rmSync(media, { recursive: true, force: true });
  });

  const dirOf = (id: string): string => join(server.home, 'outputs', 'video', id);
  async function makeClip(): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const created = await server.call('/v1/videos', { key, body: { prompt: 'a rainy alley at night, a door opens', seconds: 2, quality: 'fast', image: png(832, 480, 'opaque').toString('base64'), name: 'Rainy alley' } });
    expect(created.status, created.text).toBe(202);
    const done = await waitJob(server, key, created.json.id, { timeoutMs: 40_000 });
    expect(done.state).toBe('succeeded');
    copyFileSync(silent, join(dirOf(done.id), 'video.mp4'));
    return done;
  }
  /** Sound jobs the server knows of (hidden ones included). */
  const soundJobs = (): number => (server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE kind IN ('sound','music')")?.n ?? 0);

  it('proposes a cue sheet from the frames, makes the sounds and puts the new clip next to the silent one', async () => {
    const clip = await makeClip();
    const before = await server.call(`/v1/jobs/${clip.id}/foley`, { key });
    expect(before.status, before.text).toBe(200);
    expect(before.json).toMatchObject({ job_id: clip.id, source_job_id: clip.id, available: true, duration: 2.06, has_audio: false, take: null, proposal: null, takes: [], vision: { available: false, model: null } });
    expect(before.json.engines.map((engine: { id: string; installed: boolean }) => [engine.id, engine.installed])).toEqual([['moss', true], ['sa3', true], ['ace', true]]);

    // A vision model is there: it is shown eight frames with their times.
    vision.mockImplementation(() => ({ id: 'qwen-27b' }) as LlmModel);
    ask.mockImplementation(async (_who, model) => ({ text: SHEET, model: model ?? 'default' }));
    const proposed = await server.call(`/v1/jobs/${clip.id}/foley/cues`, { key, body: {} });
    expect(proposed.status, proposed.text).toBe(200);
    expect(proposed.json).toMatchObject({ job_id: clip.id, duration: 2.06, basis: 'vision', frames: 8, model: 'qwen-27b', cached: false, saw: expect.stringMatching(/^A narrow alley/) });
    expect(proposed.json.cues).toEqual([
      { id: 'c1', start: 0, end: 2, description: 'Steady rain on a tin roof, close', engine: 'moss', gain_db: -6, enabled: true },
      { id: 'c2', start: 0.6, end: 1.4, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -2, enabled: true },
      { id: 'c3', start: 0, end: 2.06, description: 'Lonely muted trumpet', engine: 'ace', gain_db: -12, enabled: false },
    ]);
    const [, model, messages] = ask.mock.calls[0]!;
    expect(model).toBe('qwen-27b');
    const parts = messages[1]!.content as { type: string; text?: string; image_url?: { url: string } }[];
    expect(parts.filter((part) => part.type === 'image_url')).toHaveLength(8);
    expect(parts.find((part) => part.type === 'image_url')?.image_url?.url).toMatch(/^data:image\/jpeg;base64,\/9j\//);
    expect(parts[0]?.text).toMatch(/Clip length: 2\.06 s\. The prompt that made it: "a rainy alley at night, a door opens"/);
    // Asked again, the kept proposal comes back without the model; `refresh` looks again.
    const again = await server.call(`/v1/jobs/${clip.id}/foley/cues`, { key, body: {} });
    expect(again.json).toMatchObject({ cached: true, cues: proposed.json.cues });
    expect(ask).toHaveBeenCalledTimes(1);
    await server.call(`/v1/jobs/${clip.id}/foley/cues`, { key, body: { refresh: true } });
    expect(ask).toHaveBeenCalledTimes(2);

    // Make it: the rain and the door, not the unticked score.
    const made = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: proposed.json.cues, saw: proposed.json.saw } });
    expect(made.status, made.text).toBe(202);
    expect(made.json).toMatchObject({ kind: 'video', parent_id: clip.id, name: 'Rainy alley (sound)' });
    const take = await waitJob(server, key, made.json.id, { timeoutMs: 60_000 });
    expect(take.state, JSON.stringify(take.error)).toBe('succeeded');
    expect(take.params).toMatchObject({ mode: 'foley', prompt: 'a rainy alley at night, a door opens', seconds: 2.06 });
    const info = foleyInfoOf(take.params)!;
    expect(info).toMatchObject({ source_job_id: clip.id, from_take: null, master_db: 0, original_db: null, saw: proposed.json.saw });
    expect(info.cues.map((cue) => [cue.id, cue.sound, cue.enabled])).toEqual([['c1', 'made', true], ['c2', 'made', true], ['c3', 'waiting', false]]);
    expect(take.files.map((file: { name: string }) => file.name)).toEqual(['video.mp4', 'cue-c1.wav', 'cue-c2.wav', 'last.png', 'poster.jpg', 'soundtrack.wav']);
    expect(take.metadata).toMatchObject({ audio: true, sounds: 2, duration: 2.06 });
    // The new clip has the picture and a sound track of the clip's length; the original is as it was.
    const probe = await probeMedia(join(dirOf(take.id), 'video.mp4'));
    expect(probe).toMatchObject({ hasVideo: true, hasAudio: true, width: 208, height: 120 });
    expect(Math.abs((probe?.duration ?? 0) - 2.06)).toBeLessThan(0.15);
    expect(await probeMedia(join(dirOf(clip.id), 'video.mp4'))).toMatchObject({ hasAudio: false });
    expect((await waitJob(server, key, clip.id)).params).toEqual(clip.params);
    // It plays through the ordinary video route, and a cue's sound is one of its files.
    const video = await server.call(`/v1/jobs/${take.id}/video`, { key });
    expect(video.status).toBe(200);
    expect((await server.call(`/v1/jobs/${take.id}/files/cue-c2.wav`, { key })).status).toBe(200);
    // The sounds live with the clip: their own jobs are gone, and never showed in the library.
    expect(soundJobs()).toBe(0);
    const library = await server.call('/v1/jobs?kind=sound', { key });
    expect(library.json.jobs ?? library.json.data ?? []).toHaveLength(0);

    // The silent clip now lists its sounded version; the sounded one shows its cue sheet, ready to change.
    const source = await server.call(`/v1/jobs/${clip.id}/foley`, { key });
    expect(source.json.takes).toMatchObject([{ job_id: take.id, name: 'Rainy alley (sound)', state: 'succeeded' }]);
    expect(source.json.proposal).toMatchObject({ cached: true });
    const options = await server.call(`/v1/jobs/${take.id}/foley`, { key });
    expect(options.json).toMatchObject({ job_id: take.id, source_job_id: clip.id, has_audio: false, take: { source_job_id: clip.id } });
    expect(options.json.cue_urls).toEqual({ c1: `/v1/jobs/${take.id}/files/cue-c1.wav`, c2: `/v1/jobs/${take.id}/files/cue-c2.wav` });

    // Redo one cue: only the door is made again; the rain is kept; the result is one more clip beside the original.
    const sounds = vi.spyOn(server.generators.api!.gen, 'sounds');
    const cues = info.cues.map((cue) => ({ ...cue, ...(cue.id === 'c2' ? { redo: true } : {}) }));
    const redo = await server.call(`/v1/jobs/${take.id}/foley`, { key, body: { cues } });
    expect(redo.status, redo.text).toBe(202);
    expect(redo.json).toMatchObject({ parent_id: clip.id, name: 'Rainy alley (sound 2)' });
    const second = await waitJob(server, key, redo.json.id, { timeoutMs: 60_000 });
    expect(second.state, JSON.stringify(second.error)).toBe('succeeded');
    expect(foleyInfoOf(second.params)).toMatchObject({ source_job_id: clip.id, from_take: take.id });
    expect(foleyInfoOf(second.params)!.cues.map((cue) => [cue.id, cue.sound])).toEqual([['c1', 'reused'], ['c2', 'made'], ['c3', 'waiting']]);
    expect(sounds).toHaveBeenCalledTimes(1);
    expect(sounds.mock.calls[0]![1]).toMatchObject({ prompt: 'Old wooden door creaks open', engine: 'sa3', seconds: 1 });
    // The cue came back with the seed of the sound it is redoing: that seed is not used again, so the sound is new.
    expect(typeof info.cues.find((cue) => cue.id === 'c2')!.seed).toBe('number');
    expect(sounds.mock.calls[0]![1]).not.toHaveProperty('seed');

    // New levels and a moved cue: nothing is made, the mix is new.
    sounds.mockClear();
    const moved = foleyInfoOf(second.params)!.cues.map((cue) => (cue.id === 'c2' ? { ...cue, start: 1, end: 1.8, gain_db: -9 } : cue));
    const levels = await server.call(`/v1/jobs/${second.id}/foley`, { key, body: { cues: moved, master_db: -3, name: 'Rainy alley, quieter door' } });
    expect(levels.status, levels.text).toBe(202);
    const third = await waitJob(server, key, levels.json.id, { timeoutMs: 60_000 });
    expect(third).toMatchObject({ state: 'succeeded', name: 'Rainy alley, quieter door', parent_id: clip.id });
    expect(foleyInfoOf(third.params)).toMatchObject({ master_db: -3 });
    expect(foleyInfoOf(third.params)!.cues.map((cue) => [cue.id, cue.sound, cue.start, cue.gain_db])).toEqual([['c1', 'reused', 0, -6], ['c2', 'reused', 1, -9], ['c3', 'waiting', 0, -12]]);
    expect(sounds).not.toHaveBeenCalled();
    sounds.mockRestore();
    expect(soundJobs()).toBe(0);

    // Ticking the score asks ACE-Step for an instrumental of at least ten seconds, cut to the clip in the mix.
    const music = vi.spyOn(server.generators.api!.gen, 'music');
    const scored = await server.call(`/v1/jobs/${third.id}/foley`, { key, body: { cues: foleyInfoOf(third.params)!.cues.map((cue) => ({ ...cue, enabled: true })) } });
    expect(scored.status, scored.text).toBe(202);
    const fourth = await waitJob(server, key, scored.json.id, { timeoutMs: 60_000 });
    expect(fourth.state, JSON.stringify(fourth.error)).toBe('succeeded');
    expect(music.mock.calls[0]![1]).toMatchObject({ prompt: 'Lonely muted trumpet', instrumental: true, seconds: 10, stems: false });
    expect(fourth.metadata).toMatchObject({ sounds: 3 });
    expect(existsSync(join(dirOf(fourth.id), 'cue-c3.wav'))).toBe(true);
    music.mockRestore();

    // Deleting the silent original leaves the sounded clips; one of them can still be changed (its own picture is used).
    expect((await server.call(`/v1/jobs/${clip.id}`, { key, method: 'DELETE' })).status).toBeLessThan(300);
    const orphan = await server.call(`/v1/jobs/${fourth.id}/foley`, { key });
    expect(orphan.json).toMatchObject({ available: true, source_job_id: fourth.id, has_audio: false });
    const fromOrphan = await server.call(`/v1/jobs/${fourth.id}/foley`, { key, body: { cues: foleyInfoOf(fourth.params)!.cues.map((cue) => ({ ...cue, enabled: cue.id === 'c1' })) } });
    expect(fromOrphan.status, fromOrphan.text).toBe(202);
    const fifth = await waitJob(server, key, fromOrphan.json.id, { timeoutMs: 60_000 });
    expect(fifth).toMatchObject({ state: 'succeeded', parent_id: fourth.id });
    expect(fifth.metadata).toMatchObject({ sounds: 1 });
  }, 240_000);

  it('goes by the prompt when no model can see, and keeps the sound a clip came with', async () => {
    const clip = await makeClip();
    // Give the clip a sound track of its own.
    const withSound = join(media, 'with-sound.mp4');
    expect(spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', silent, '-f', 'lavfi', '-i', 'sine=f=330:d=2.06', '-c:v', 'copy', '-c:a', 'aac', '-shortest', withSound]).status).toBe(0);
    copyFileSync(withSound, join(dirOf(clip.id), 'video.mp4'));
    ask.mockImplementation(async (_who, model) => ({ text: SHEET, model: model ?? 'default-llm' }));
    const proposed = await server.call(`/v1/jobs/${clip.id}/foley/cues`, { key, body: {} });
    expect(proposed.status, proposed.text).toBe(200);
    expect(proposed.json).toMatchObject({ basis: 'prompt', frames: 0, model: 'default-llm' });
    expect(ask.mock.calls[0]![1]).toBeUndefined();
    expect(ask.mock.calls[0]![2][1]!.content).toBe('Clip length: 2.06 s. The prompt that made it: "a rainy alley at night, a door opens"');

    expect((await server.call(`/v1/jobs/${clip.id}/foley`, { key })).json).toMatchObject({ has_audio: true });
    const made = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: [{ start: 0.2, end: 1.2, description: 'A cat meows twice' }], original_db: -8 } });
    expect(made.status, made.text).toBe(202);
    const take = await waitJob(server, key, made.json.id, { timeoutMs: 60_000 });
    expect(take.state, JSON.stringify(take.error)).toBe('succeeded');
    expect(foleyInfoOf(take.params)).toMatchObject({ original_db: -8 });
    // `original_db: null` leaves the clip's own sound out.
    const without = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: [{ start: 0.2, end: 1.2, description: 'A cat meows twice' }], original_db: null } });
    expect(foleyInfoOf((await waitJob(server, key, without.json.id, { timeoutMs: 60_000 })).params)).toMatchObject({ original_db: null });
  }, 120_000);

  it('refuses what cannot be done', async () => {
    const clip = await makeClip();
    const cues = [{ start: 0, end: 2, description: 'Steady rain' }];
    const bad = async (body: Record<string, unknown>, who = key, id = clip.id): Promise<{ status: number; message: string; param?: string }> => {
      const r = await server.call(`/v1/jobs/${id}/foley`, { key: who, body });
      return { status: r.status, message: r.json?.error?.message ?? '', param: r.json?.error?.param };
    };
    expect(await bad({})).toMatchObject({ status: 422, param: 'cues' });
    expect(await bad({ cues: [{ start: 9, end: 10, description: 'rain' }] })).toMatchObject({ status: 422, param: 'cues[0].start' });
    expect(await bad({ cues, master_db: 40 })).toMatchObject({ status: 422, param: 'master_db' });
    expect(await bad({ cues, name: 'x'.repeat(81) })).toMatchObject({ status: 422, param: 'name' });
    // Somebody else's clip does not exist for them; a key without the sound scope is told why.
    expect((await bad({ cues }, other)).status).toBe(404);
    expect(await bad({ cues }, noSound)).toMatchObject({ status: 404 });
    // Not a video; incognito.
    expect((await server.call('/v1/jobs/vid_doesnotexist1234/foley', { key })).status).toBe(404);
    const incognito = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues }, headers: { 'x-moonpie-incognito': '1' } });
    expect(incognito.status).toBe(409);
    // The model answers nonsense: a clear error, nothing kept.
    ask.mockImplementation(async () => ({ text: 'I am not sure what you mean.', model: 'm' }));
    const proposed = await server.call(`/v1/jobs/${clip.id}/foley/cues`, { key, body: { refresh: true } });
    expect(proposed.status).toBe(502);
    expect(proposed.json.error.message).toMatch(/did not answer with a cue sheet/);
    // The owner's own key without the sound scope is told why.
    const mine = server.createKey({ name: 'mine, video only', scopes: ['video'] });
    server.app.ctx.db.run('UPDATE jobs SET key_id = ? WHERE id = ?', mine.api_key.id, clip.id);
    expect(await bad({ cues }, mine.key)).toMatchObject({ status: 403, message: expect.stringMatching(/needs the sound scope as well/) });
    expect((await server.call(`/v1/jobs/${clip.id}/foley`, { key: mine.key })).json).toMatchObject({ available: false, reason: expect.stringMatching(/sound scope/) });
  }, 120_000);

  it('fails the new clip, naming the cue, when a sound cannot be made; the original stays', async () => {
    const clip = await makeClip();
    const gen = server.generators.api!.gen;
    const real = gen.sounds.bind(gen);
    // The door's sound job fails in the worker; the rain's is fine. A cancel while they are made stops them all.
    const sounds = vi.spyOn(gen, 'sounds').mockImplementation((caller, body) => real(caller, { ...body, ...(body.engine === 'sa3' ? { _dev: { fail: 'error', fail_at_step: 0 } } : {}) }));
    try {
      const made = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: [{ start: 0, end: 2, description: 'Steady rain', engine: 'moss' }, { start: 0.5, end: 1.5, description: 'A door slams', engine: 'sa3' }] } });
      expect(made.status, made.text).toBe(202);
      const take = await waitJob(server, key, made.json.id, { timeoutMs: 60_000 });
      expect(take.state).toBe('failed');
      expect(take.error.message).toMatch(/^The sound for "A door slams" could not be made: /);
      expect(existsSync(join(dirOf(take.id), 'video.mp4'))).toBe(false);
      sounds.mockImplementation((caller, body) => real(caller, { ...body, _dev: { duration_s: 20, steps: 200 } }));
      const slow = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: [{ start: 0, end: 2, description: 'Steady rain', engine: 'moss' }] } });
      await waitJob(server, key, slow.json.id, { until: (job) => job.state === 'running' && /making 1 sound/.test(job.message) });
      expect((await server.call(`/v1/jobs/${slow.json.id}/cancel`, { key, method: 'POST' })).status).toBeLessThan(300);
      expect((await waitJob(server, key, slow.json.id, { timeoutMs: 30_000 })).state).toBe('cancelled');
      // Its sound job was cancelled with it.
      const deadline = Date.now() + 15_000;
      while (server.generators.jobs!.activeJobs().some((entry) => entry.record.kind === 'sound')) {
        if (Date.now() > deadline) throw new Error('the sound job of a cancelled clip is still running');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    } finally {
      sounds.mockRestore();
    }
    expect((await waitJob(server, key, clip.id)).state).toBe('succeeded');
    expect(await probeMedia(join(dirOf(clip.id), 'video.mp4'))).toMatchObject({ hasAudio: false });
  }, 120_000);

  it('makes a sound again when its file is gone instead of failing the mix', async () => {
    const clip = await makeClip();
    const made = await server.call(`/v1/jobs/${clip.id}/foley`, { key, body: { cues: [{ start: 0, end: 2, description: 'Steady rain' }, { start: 0.5, end: 1.5, description: 'A door slams', engine: 'sa3' }] } });
    const take = await waitJob(server, key, made.json.id, { timeoutMs: 60_000 });
    expect(take.state, JSON.stringify(take.error)).toBe('succeeded');
    rmSync(join(dirOf(take.id), 'cue-c1.wav'));
    const again = await server.call(`/v1/jobs/${take.id}/foley`, { key, body: { cues: foleyInfoOf(take.params)!.cues } });
    expect(again.status, again.text).toBe(202);
    const second = await waitJob(server, key, again.json.id, { timeoutMs: 60_000 });
    expect(second.state, JSON.stringify(second.error)).toBe('succeeded');
    expect(foleyInfoOf(second.params)!.cues.map((cue) => cue.sound)).toEqual(['made', 'reused']);
  }, 120_000);

  it('agents add sound with the add_sound_to_video tool: proposed cues, or their own', async () => {
    const clip = await makeClip();
    const principal = (): Principal => ({ kind: 'key', key: server.app.ctx.keys.get(ownerId)! });
    expect(serverMediaTools(server.generators, principal).map((tool) => tool.name)).toContain('add_sound_to_video');
    const provider = new InProcessMediaProvider(server.generators, principal);
    // No cues: the server looks at the clip and its ticked cues are made.
    ask.mockImplementation(async (_who, model) => ({ text: SHEET, model: model ?? 'default-llm' }));
    const [proposed] = await provider.addSound({ video: clip.id });
    const first = await waitJob(server, key, proposed!.id, { timeoutMs: 60_000 });
    expect(first.state, JSON.stringify(first.error)).toBe('succeeded');
    expect(first).toMatchObject({ kind: 'video', parent_id: clip.id });
    expect(foleyInfoOf(first.params)!.cues.filter((cue) => cue.enabled).map((cue) => cue.description)).toEqual(['Steady rain on a tin roof, close', 'Old wooden door creaks open']);
    expect(foleyInfoOf(first.params)!.saw).toMatch(/^A narrow alley/);
    // Its own cues: the model is not asked.
    ask.mockClear();
    const [own] = await provider.addSound({ video: clip.id, cues: [{ description: 'A cat meows twice', start: 0.2, end: 1.2, engine: 'sa3' }], name: 'Alley with cat' });
    const second = await waitJob(server, key, own!.id, { timeoutMs: 60_000 });
    expect(second).toMatchObject({ state: 'succeeded', name: 'Alley with cat' });
    expect(ask).not.toHaveBeenCalled();
    // The same checks as the routes: somebody else's clip does not exist, and both scopes are needed.
    const stranger = server.createKey({ name: 'stranger', scopes: ['video', 'sound', 'agents'] });
    await expect(new InProcessMediaProvider(server.generators, () => ({ kind: 'key', key: server.app.ctx.keys.get(stranger.api_key.id)! })).addSound({ video: clip.id, cues: [{ description: 'rain', start: 0, end: 1 }] })).rejects.toMatchObject({ status: 404 });
    const silent = server.createKey({ name: 'no sound', scopes: ['video', 'agents'] });
    const quiet = (): Principal => ({ kind: 'key', key: server.app.ctx.keys.get(silent.api_key.id)! });
    await expect(new InProcessMediaProvider(server.generators, quiet).addSound({ video: clip.id })).rejects.toMatchObject({ status: 403 });
    expect(serverMediaTools(server.generators, quiet).map((tool) => tool.name)).not.toContain('add_sound_to_video');
  }, 120_000);
});