/**
 * Showrunner (docs/SHOWRUNNER.md) against the GPU-free fake workers, which write small real files (PNG, WAV, MP4), so
 * the films here are really assembled with ffmpeg. The end-to-end tests are skipped where ffmpeg is not installed.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FILM_MIX_DEFAULT, newIncognitoSessionId, clipsNeeded, filmShotCount, filmSubtitles, filmTimeline, filmWordsPerShot, plainStoryboard, shotLength, countWords,
} from '@moonpie/shared';
import { finalArgs, filterPath, panFilter, segmentArgs, segmentKey, type AssembleInput } from '../../src/showrunner/assemble.js';
import { parseStoryboard, storyboardPrompt } from '../../src/showrunner/storyboard.js';
import { filmModels, startWorkflowServer, until, type WorkflowServer } from './helpers.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

describe('showrunner: the arithmetic', () => {
  it('plans one shot every five seconds and a line that fits it', () => {
    expect([30, 60, 120].map(filmShotCount)).toEqual([6, 12, 24]);
    expect(filmWordsPerShot(60)).toBe(11);
  });

  it('gives a shot the length of its line with a breath around it, and lets the user nudge it', () => {
    const shot = { narration: 'Every night at dusk the lamp was lit.', seconds: 5, hold: 0 };
    // A short line still gets the planned five seconds; a long one makes the shot longer.
    expect(shotLength(shot, 3)).toBe(5);
    expect(shotLength(shot, 6)).toBe(6.8);
    expect(shotLength({ ...shot, seconds: 2 }, null)).toBe(Math.round((8 * 0.36 + 0.8) * 100) / 100);
    expect(shotLength({ ...shot, hold: 1.5 }, 3)).toBe(6.5);
    // A nudge never cuts into the line itself.
    expect(shotLength({ ...shot, hold: -5 }, 3)).toBe(3.3);
    expect(shotLength({ narration: '', seconds: 4, hold: 0 }, null)).toBe(4);
    expect(shotLength({ narration: '', seconds: 4, hold: 40 }, null)).toBe(15);
    expect([3.8, 5, 5.1, 9.9, 14].map((s) => clipsNeeded(s, 2))).toEqual([1, 1, 2, 2, 2]);
    expect(clipsNeeded(14, 3)).toBe(3);
  });

  it('lays shots on a timeline that overlaps by the cross-fade', () => {
    const t = filmTimeline([4, 5, 3], [3, null, 2], 0.4);
    expect(t.shots.map((s) => s.start)).toEqual([0, 3.6, 8.2]);
    expect(t.total).toBe(11.2);
    expect(t.shots[0]).toMatchObject({ voice_start: 0.3, voice_end: 3.3 });
    expect(t.shots[2]).toMatchObject({ voice_start: 8.7, voice_end: 10.7 });
    // Never longer than half the shortest shot; none for a single shot.
    expect(filmTimeline([4, 1.6], [null, null], 1.5).crossfade).toBe(0.8);
    expect(filmTimeline([4], [null], 0.4)).toMatchObject({ crossfade: 0, total: 4 });
  });

  it('writes subtitles for the spoken lines', () => {
    expect(filmSubtitles([{ text: 'Hello there.', start: 0.3, end: 2.1 }, { text: '', start: 3, end: 4 }, { text: 'Bye.', start: 61.5, end: 62 }])).toBe(
      '1\n00:00:00,300 --> 00:00:02,350\nHello there.\n\n2\n00:01:01,500 --> 00:01:02,250\nBye.\n',
    );
  });

  it('builds a plain storyboard from the premise when no model writes one', () => {
    const shots = plainStoryboard('A robot keeps a lighthouse. One night a small boat knocks at the door, lost in the fog, and the robot turns the lamp to guide it home across the dark and restless sea. The town sleeps.', 30, (i) => `s${i}`);
    expect(shots.length).toBeGreaterThanOrEqual(3);
    expect(shots.length).toBeLessThanOrEqual(6);
    expect(shots[0]).toMatchObject({ id: 's0', narration: 'A robot keeps a lighthouse.', picture: 'A robot keeps a lighthouse.', motion: 'slow push in' });
    // The long sentence is cut where it has commas, so no line outgrows its shot by much.
    expect(Math.max(...shots.map((s) => countWords(s.narration)))).toBeLessThanOrEqual(filmWordsPerShot(30) + 3);
    expect(shots.map((s) => s.narration).join(' ')).toContain('The town sleeps.');
  });
});

describe('showrunner: the storyboard a model writes', () => {
  const ask = { premise: 'A robot keeps a lighthouse.', length: 30, style: 'gouache storybook', cast: [{ id: 'cast_aaaaaaaaaaaa', name: 'Pip', look: 'a small tin robot with one antenna' }] };

  it('asks for the shot count and word budget of the length, with the cast described', () => {
    const prompt = storyboardPrompt(ask);
    expect(prompt).toContain('exactly 6 shots');
    expect(prompt).toContain('at most 11 words per shot');
    expect(prompt).toContain('- Pip: a small tin robot with one antenna');
  });

  it('cleans the reply: limits, cast names to ids, empty shots dropped', () => {
    const draft = parseStoryboard({
      title: '  The Lighthouse Keeper\'s Robot ', score: 'slow piano, sea wind',
      shots: [
        { narration: 'Every night at dusk, the lamp was lit.', picture: 'a lighthouse on a rock at dusk', motion: 'slow push in', sound: 'waves', cast: [] },
        { narration: 'So did Pip.', picture: 'a small tin robot with one antenna polishing a lamp', motion: '', sound: '', cast: ['pip', 'Nobody'] },
        { narration: 'Pip opened the door.', picture: 'Pip at an open door, fog outside', motion: 'pan', sound: 'door creak' },
        { narration: '', picture: '' },
        'nonsense',
      ],
    }, ask);
    expect(draft).toMatchObject({ title: 'The Lighthouse Keeper\'s Robot', score: 'slow piano, sea wind' });
    expect(draft?.shots).toHaveLength(3);
    expect(draft?.shots[0]).toMatchObject({ cast: [], hold: 0, offset: 0, take: 0 });
    expect(draft?.shots[1]?.cast).toEqual(['cast_aaaaaaaaaaaa']);
    // Named in the picture but not listed: still cast.
    expect(draft?.shots[2]?.cast).toEqual(['cast_aaaaaaaaaaaa']);
    expect(parseStoryboard({ shots: [{ narration: 'only one', picture: 'x' }] }, ask)).toBeNull();
    expect(parseStoryboard({ title: 'no shots' }, ask)).toBeNull();
  });
});

describe('showrunner: ffmpeg arguments', () => {
  const input = (over: Partial<AssembleInput> = {}): AssembleInput => ({
    width: 832, height: 480,
    shots: [{ clips: ['/f/a1.mp4', '/f/a2.mp4'], trims: [0, 4], picture: '/f/a.png', offset: 0.5, length: 6.8 }, { clips: [], trims: [], picture: '/f/b.png', offset: 0, length: 3.8 }],
    timeline: filmTimeline([6.8, 3.8], [6, 3], 0.4), voices: ['/f/a.wav', '/f/b.wav'], sounds: [null, '/f/b-sound.wav'], music: '/f/music.wav', mix: { ...FILM_MIX_DEFAULT }, lines: ['One.', 'Two.'], threads: 4, ...over,
  });

  it('joins a shot\'s clips, drops the repeated frames, skips the nudged start and cuts to the length', () => {
    const args = segmentArgs(input().shots[0]!, 0, 832, 480, 'seg.mp4', 4);
    const graph = args[args.indexOf('-filter_complex') + 1] as string;
    expect(graph).toContain('[1:v]trim=start_frame=4,setpts=PTS-STARTPTS,fps=16');
    expect(graph).not.toContain('[0:v]trim=start_frame');
    expect(graph).toContain('[c0][c1]concat=n=2:v=1:a=0[j]');
    expect(graph).toContain('[j]trim=start=0.500,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=6.800,trim=duration=6.800');
    expect(args).toContain('-an');
    expect(args[args.indexOf('-threads') + 1]).toBe('4');
  });

  it('pans over the picture of a shot without clips, a different move for its neighbour', () => {
    const args = segmentArgs(input().shots[1]!, 1, 832, 480, 'seg.mp4', 4);
    expect(args[args.indexOf('-frames:v') + 1]).toBe('61');
    expect(args[args.indexOf('-filter_complex') + 1]).toContain('zoompan=');
    expect(panFilter(0, 61, 832, 480)).not.toBe(panFilter(1, 61, 832, 480));
    expect(panFilter(0, 61, 832, 480)).toBe(panFilter(4, 61, 832, 480));
    expect(segmentArgs({ clips: [], trims: [], picture: null, offset: 0, length: 2 }, 0, 832, 480, 'seg.mp4', 2).join(' ')).toContain('color=c=black:s=832x480');
  });

  it('names a segment after everything it is made of', () => {
    const shot = input().shots[1]!;
    const key = segmentKey(shot, 832, 480, 1);
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(segmentKey({ ...shot, length: 4 }, 832, 480, 1)).not.toBe(key);
    expect(segmentKey(shot, 1280, 720, 1)).not.toBe(key);
    expect(segmentKey(shot, 832, 480, 1)).toBe(key);
  });

  it('cross-fades the shots and lays voice, ducked score and sounds on the timeline', () => {
    const args = finalArgs(input(), ['s0.mp4', 's1.mp4'], 'out.mp4', null);
    const graph = args[args.indexOf('-filter_complex') + 1] as string;
    expect(graph).toContain('[0:v][1:v]xfade=transition=fade:duration=0.400:offset=6.400[x1]');
    expect(graph).toContain('adelay=300|300,volume=1.000[n0]');
    expect(graph).toContain('adelay=6900|6900,volume=1.000[n1]');
    expect(graph).toContain('[n0][n1]amix=inputs=2:normalize=0:dropout_transition=0,asplit=2[narr][key]');
    expect(graph).toContain('[mus][key]sidechaincompress=');
    expect(graph).toContain('adelay=6400|6400,volume=0.700[s1]');
    expect(graph).toContain('[narr][duck][s1][bed]amix=inputs=4');
    expect(args[args.indexOf('-t') + 1]).toBe('10.200');
    // The score loops if the film is longer than it.
    expect(args[args.indexOf('/f/music.wav') - 3]).toBe('-stream_loop');
  });

  it('cuts hard without a cross-fade, leaves the score alone without ducking, and burns subtitles when asked', () => {
    const hard = input({ timeline: filmTimeline([6.8, 3.8], [6, 3], 0), mix: { ...FILM_MIX_DEFAULT, duck: false, crossfade: 0, subtitles: true } });
    const args = finalArgs(hard, ['s0.mp4', 's1.mp4'], 'out.mp4', "/data/it's/cut.srt");
    const graph = args[args.indexOf('-filter_complex') + 1] as string;
    expect(graph).toContain('[0:v][1:v]concat=n=2:v=1:a=0[x]');
    expect(graph).not.toContain('sidechaincompress');
    expect(graph).toContain("subtitles=filename='/data/it\\'s/cut.srt'");
    expect(filterPath('C:\\films\\a,b[1].srt')).toBe('C\\:/films/a\\,b\\[1\\].srt');
    const silent = finalArgs(input({ voices: [null, null], sounds: [null, null], music: null }), ['s0.mp4', 's1.mp4'], 'out.mp4', null);
    expect(silent[silent.indexOf('-filter_complex') + 1]).toContain('[bed]amix=inputs=1');
  });
});

describe.skipIf(!hasFfmpeg)('showrunner end to end (fake workers, real ffmpeg)', () => {
  let server: WorkflowServer;
  let key: string;
  let other: string;
  let filmId: string;

  beforeAll(async () => {
    server = await startWorkflowServer({ workerPortBase: 10140, generators: { showrunner: { video_window: 3, max_films_per_owner: 6 } } });
    key = server.createKey({ name: 'director', scopes: ['images', 'voice', 'video', 'sound'], daily_job_quota: 0 }).key;
    other = server.createKey({ name: 'other', scopes: ['images', 'voice', 'video', 'sound'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.closeAll();
  });

  const film = async (id: string, who = key): Promise<Record<string, any>> => (await server.call(`/v1/films/${id}`, { key: who })).json; // eslint-disable-line @typescript-eslint/no-explicit-any
  const waitStatus = (id: string, status: string | string[], timeoutMs = 90_000): Promise<Record<string, any>> => // eslint-disable-line @typescript-eslint/no-explicit-any
    until(() => film(id), (f) => (Array.isArray(status) ? status : [status]).includes(f.status), timeoutMs, `film ${status}`);
  const seconds = (file: string): number => {
    const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    return Number(probe.stdout.toString().trim());
  };
  const streams = (file: string): string[] => spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', file]).stdout.toString().trim().split('\n');
  const PREMISE = 'A small tin robot keeps a lighthouse. One evening a lost boat knocks at the door. The robot turns the lamp and guides it home.';

  it('needs the video scope and a premise', async () => {
    const painter = server.createKey({ name: 'painter', scopes: ['images'] }).key;
    expect((await server.call('/v1/films', { key: painter })).status).toBe(403);
    expect((await server.call('/v1/films', { key, body: { premise: 'short' } })).status).toBe(422);
    expect((await server.call('/v1/films', { key, body: { premise: PREMISE, length: 45 } })).status).toBe(422);
    expect((await server.call('/v1/films', { key, body: { premise: PREMISE, cast: ['cast_doesnotexist'] } })).status).toBe(404);
    // Films are stored by design: nothing of one is started from an incognito tab.
    const incognito = await server.call('/v1/films', { key, headers: { 'x-moonpie-incognito': newIncognitoSessionId() }, body: { premise: PREMISE } });
    expect([incognito.status, incognito.json.error.code]).toEqual([409, 'incognito_unavailable']);
  });

  it('writes a storyboard (plain, for a key without the llm scope) and draws every shot\'s picture', async () => {
    const created = await server.call('/v1/films', { key, body: { premise: PREMISE, length: 30, style: 'gouache storybook', score: 'slow piano, sea wind', narrator: { voice: 'bm_george' } } });
    expect(created.status, created.text).toBe(201);
    filmId = created.json.id;
    expect(filmId).toMatch(/^film_[a-z0-9]{12}$/);
    expect(created.json).toMatchObject({ object: 'film', status: 'writing', length: 30, mode: 'film', aspect: '16:9', resolution: '480p', owner: 'you' });
    const board = await until(() => film(filmId), (f) => f.status === 'storyboard' && f.shots.length > 0 && f.shots.every((s: { keyframe: { state: string } }) => s.keyframe.state === 'ready'), 40_000, 'the storyboard with pictures');
    expect(board.storyboard_source).toBe('plain');
    expect(board.notes[0]).toContain('llm scope');
    expect(board.shots).toHaveLength(3);
    expect(board.shots[0]).toMatchObject({ index: 0, narration: 'A small tin robot keeps a lighthouse.', start: 0, take: 0, takes: [] });
    expect(board.narrator_name).toBe('bm_george');
    const picture = await server.call(board.shots[0].keyframe.url, { key });
    expect(picture.headers['content-type']).toBe('image/png');
    // The pictures are ordinary image jobs of the library, at the film's shape, named after the film.
    const job = (await server.call(`/v1/jobs/${board.shots[0].keyframe.job_id}`, { key })).json;
    expect(job).toMatchObject({ kind: 'image', state: 'succeeded' });
    expect(job.params).toMatchObject({ width: 1344, height: 768, prompt: 'A small tin robot keeps a lighthouse. gouache storybook.' });
    expect(job.name).toContain('· shot 1');

    expect((await server.call(`/v1/films/${filmId}`, { key: other })).status).toBe(404);
    expect((await server.call('/v1/films', { key: other })).json.data).toEqual([]);
    const listed = (await server.call('/v1/films', { key })).json;
    expect(listed.data[0]).toMatchObject({ id: filmId, status: 'storyboard', shots: 3 });
    expect(listed.data[0].poster_url).toContain('/picture');
  }, 60_000);

  it('lets the storyboard be edited: a changed picture prompt is stale until drawn again, shots can be added and removed', async () => {
    const before = await film(filmId);
    const shots = before.shots.map((s: Record<string, unknown>) => ({ id: s.id, narration: s.narration, picture: s.picture, motion: s.motion, sound: s.sound }));
    shots[1].picture = 'a wooden boat in thick fog below a lighthouse door';
    shots[1].sound = 'three knocks on a wooden door';
    shots[2].hold = 3.2; // long enough to need a second clip
    shots.push({ narration: 'And the town slept on.', picture: 'a sleeping harbour town under the moon', motion: 'slow pull back' });
    const patched = await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { title: 'The Lighthouse Robot', shots } });
    expect(patched.status, patched.text).toBe(200);
    expect(patched.json.title).toBe('The Lighthouse Robot');
    expect(patched.json.shots).toHaveLength(4);
    expect(patched.json.shots[1]).toMatchObject({ keyframe_stale: true, sound: 'three knocks on a wooden door' });
    expect(patched.json.shots[0].keyframe_stale).toBe(false);
    expect(patched.json.shots[0].keyframe.job_id).toBe(before.shots[0].keyframe.job_id);

    const redrawn = await server.call(`/v1/films/${filmId}/shots/${before.shots[1].id}/picture`, { key, body: {} });
    expect(redrawn.status, redrawn.text).toBe(202);
    const after = await until(() => film(filmId), (f) => f.shots.every((s: { keyframe: { state: string }; keyframe_stale: boolean }) => s.keyframe.state === 'ready' && !s.keyframe_stale), 30_000, 'the redrawn and the new picture');
    expect(after.shots[1].keyframe.job_id).not.toBe(before.shots[1].keyframe.job_id);
    expect(after.shots[1].keyframe.url).not.toBe(before.shots[1].keyframe.url);

    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { shots: [] } })).status).toBe(422);
    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { shots: [{ narration: '', picture: '' }] } })).status).toBe(422);
    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { mix: { music: 3 } } })).status).toBe(422);
    expect((await server.call(`/v1/films/${filmId}/shots/snope1234/picture`, { key, body: {} })).status).toBe(404);
  }, 60_000);

  it('rolls camera: lines, clips (a long shot as a clip and its continuation), score and sound, then one assembled film', async () => {
    const rolled = await server.call(`/v1/films/${filmId}/roll`, { key, body: {} });
    expect(rolled.status, rolled.text).toBe(202);
    expect(rolled.json.status).toBe('filming');
    expect((await server.call(`/v1/films/${filmId}/roll`, { key, body: {} })).status).toBe(409);
    // The storyboard is locked while the film is made; the timeline is not.
    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { style: 'noir' } })).status).toBe(409);
    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { mix: { music: 0.4 } } })).status).toBe(200);

    const done = await waitStatus(filmId, ['done', 'failed', 'cancelled']);
    expect(done.status, JSON.stringify({ message: done.message, notes: done.notes })).toBe('done');
    expect(done.progress).toMatchObject({ shots: 4, filmed: 4, pictures: 4, spoken: 4, clips_total: 5, clips_done: 5, eta_s: null });
    // Each shot lasts its planned five seconds (the fake voice speaks for three); the nudged one is longer.
    expect(done.shots.map((s: { length: number }) => s.length)).toEqual([5, 5, 8.2, 5]);
    expect(done.shots[2].takes[0]).toMatchObject({ n: 1, state: 'ready', clips: 2 });
    expect(done.shots[0].takes[0]).toMatchObject({ n: 1, state: 'ready', clips: 1 });
    expect(done.shots[1].sfx.state).toBe('ready');
    expect(done.shots[0].sfx.state).toBe('none');
    expect(done.music).toMatchObject({ state: 'ready' });
    expect(done.seconds).toBe(Math.round((5 * 3 + 8.2 - 3 * 0.4) * 100) / 100);

    // Everything ran in the batch class; the continuation started on the last frames of the first clip.
    const clip = (await server.call(`/v1/jobs/${done.shots[2].takes[0].job_id}`, { key })).json;
    expect(clip).toMatchObject({ kind: 'video', state: 'succeeded' });
    expect(clip.params.mode).toBe('keyframes');
    expect(server.generators.jobs?.get(clip.id)?.cls).toBe('batch');
    expect(server.generators.jobs?.get(done.shots[0].takes[0].job_id)?.params.public.mode).toBe('image');
    expect(server.generators.jobs?.get(done.music.job_id)?.params.public).toMatchObject({ instrumental: true, prompt: 'slow piano, sea wind' });

    // The cut is a video of the library, as long as the timeline, with picture and sound.
    expect(done.cut).toMatchObject({ seconds: done.seconds });
    expect(done.cut_stale).toBe(false);
    const cut = (await server.call(`/v1/jobs/${done.cut.job_id}`, { key })).json;
    expect(cut).toMatchObject({ kind: 'video', state: 'succeeded', name: 'The Lighthouse Robot' });
    expect(cut.params).toMatchObject({ mode: 'film', width: 832, height: 480, film: { id: filmId, shots: 4, animatic: false } });
    const file = join(server.home, 'outputs', 'video', done.cut.job_id, 'video.mp4');
    expect(Math.abs(seconds(file) - done.seconds)).toBeLessThan(0.25);
    expect(streams(file).sort()).toEqual(['audio', 'video']);
    expect((await server.call(done.cut.url, { key })).status).toBe(200);
    const srt = await server.call(done.cut.subtitles_url, { key });
    expect(srt.text).toContain('A small tin robot keeps a lighthouse.');
    expect(srt.text.split('\n\n').filter(Boolean)).toHaveLength(4);

    // The film keeps its own copies: the helper jobs (lines, sounds) are gone from the job table.
    const folder = readdirSync(join(server.home, 'outputs', 'films', filmId));
    expect(folder.filter((name) => name.endsWith('-voice.wav'))).toHaveLength(4);
    expect(folder).toContain('music.wav');
    expect(server.app.ctx.db.all("SELECT id FROM jobs WHERE kind = 'voice' AND json_extract(params, '$.meta.film') = ?", filmId)).toHaveLength(0);
    expect((await server.call(done.shots[0].voice.url, { key })).headers['content-type']).toBe('audio/wav');
    expect((await server.call(done.shots[0].takes[0].url, { key })).headers['content-type']).toBe('video/mp4');
    expect((await server.call(done.shots[0].takes[0].url, { key: other })).status).toBe(404);
  }, 150_000);

  it('nudges the timeline (a cut, the levels, hard cuts, subtitles) and exports again: only then a new cut replaces the old', async () => {
    const before = await film(filmId);
    const shots = before.shots.map((s: Record<string, unknown>) => ({ id: s.id }));
    shots[0].hold = 1;
    shots[2].offset = 0.5;
    const nudged = await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { shots, mix: { crossfade: 0, music: 0.3, duck: false, subtitles: true } } });
    expect(nudged.status, nudged.text).toBe(200);
    expect(nudged.json.cut_stale).toBe(true);
    expect(nudged.json.shots[0].length).toBe(6);
    expect(nudged.json.seconds).toBe(Math.round((6 + 5 + 8.2 + 5) * 100) / 100);
    // Nothing that was made is made again for a nudge.
    expect(nudged.json.shots[0].takes[0].job_id).toBe(before.shots[0].takes[0].job_id);

    const exported = await server.call(`/v1/films/${filmId}/assemble`, { key, body: {} });
    expect(exported.status, exported.text).toBe(202);
    const done = await waitStatus(filmId, ['done', 'failed']);
    expect(done.status, done.message).toBe('done');
    expect(done.cut.job_id).not.toBe(before.cut.job_id);
    expect(done.cut_stale).toBe(false);
    expect(Math.abs(seconds(join(server.home, 'outputs', 'video', done.cut.job_id, 'video.mp4')) - 24.2)).toBeLessThan(0.25);
    expect((await server.call(`/v1/jobs/${before.cut.job_id}`, { key })).status).toBe(404);
  }, 90_000);

  it('films a shot again and puts the new take on the timeline; the old take can be swapped back', async () => {
    const before = await film(filmId);
    const shot = before.shots[1];
    const again = await server.call(`/v1/films/${filmId}/shots/${shot.id}/retake`, { key, body: {} });
    expect(again.status, again.text).toBe(202);
    expect(again.json.status).toBe('filming');
    const done = await waitStatus(filmId, ['done', 'failed', 'cancelled']);
    expect(done.status, done.message).toBe('done');
    expect(done.shots[1].takes.map((t: { n: number; state: string }) => [t.n, t.state])).toEqual([[1, 'ready'], [2, 'ready']]);
    expect(done.shots[1].take).toBe(1);
    expect(done.cut.job_id).not.toBe(before.cut.job_id);

    const swapped = await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { shots: done.shots.map((s: { id: string }, i: number) => (i === 1 ? { id: s.id, take: 0 } : { id: s.id })) } });
    expect(swapped.json.shots[1].take).toBe(0);
    expect(swapped.json.cut_stale).toBe(true);
    expect((await server.call(`/v1/films/${filmId}`, { key, method: 'PATCH', body: { shots: done.shots.map((s: { id: string }, i: number) => (i === 1 ? { id: s.id, take: 7 } : { id: s.id })) } })).status).toBe(422);
  }, 120_000);

  it('a retake on an animatic switched to moving shots films that shot only; the others stay pans over their pictures', async () => {
    const made = await server.call('/v1/films', { key, body: { premise: PREMISE, length: 30, mode: 'animatic', title: 'Retake one' } });
    const id = made.json.id as string;
    await waitStatus(id, 'storyboard', 30_000);
    expect((await server.call(`/v1/films/${id}/roll`, { key, body: {} })).status).toBe(202);
    const animatic = await waitStatus(id, ['done', 'failed', 'cancelled']);
    expect(animatic.status, animatic.message).toBe('done');
    const switched = await server.call(`/v1/films/${id}`, { key, method: 'PATCH', body: { mode: 'film' } });
    expect(switched.status, switched.text).toBe(200);
    const again = await server.call(`/v1/films/${id}/shots/${animatic.shots[0].id}/retake`, { key, body: {} });
    expect(again.status, again.text).toBe(202);
    const done = await waitStatus(id, ['done', 'failed', 'cancelled']);
    expect(done.status, done.message).toBe('done');
    expect(done.shots.map((s: { takes: unknown[] }) => s.takes.length)).toEqual([1, ...animatic.shots.slice(1).map(() => 0)]);
    expect(done.shots[0].takes[0].state).toBe('ready');
  }, 120_000);

  it('makes an animatic without the video model: a pan over each picture, the same voice and score', async () => {
    const made = await server.call('/v1/films', { key, body: { premise: PREMISE, length: 30, mode: 'animatic', aspect: '9:16', title: 'Tall animatic' } });
    const id = made.json.id as string;
    await waitStatus(id, 'storyboard', 30_000);
    const rolled = await server.call(`/v1/films/${id}/roll`, { key, body: {} });
    expect(rolled.status, rolled.text).toBe(202);
    const done = await waitStatus(id, ['done', 'failed', 'cancelled']);
    expect(done.status, done.message).toBe('done');
    expect(done.shots.every((s: { takes: unknown[] }) => s.takes.length === 0)).toBe(true);
    expect(done.progress).toMatchObject({ clips_total: 0, filmed: 3 });
    // No score was asked for (the plain storyboard writes none): the film still has a sound track.
    expect(done.music.state).toBe('none');
    const cut = (await server.call(`/v1/jobs/${done.cut.job_id}`, { key })).json;
    expect(cut.params).toMatchObject({ width: 480, height: 832, film: { animatic: true } });
    expect(streams(join(server.home, 'outputs', 'video', done.cut.job_id, 'video.mp4')).sort()).toEqual(['audio', 'video']);
    expect(server.app.ctx.db.all("SELECT id FROM jobs WHERE kind = 'video' AND json_extract(params, '$.meta.film') = ? AND json_extract(params, '$.meta.film_part') = 'clip'", id)).toHaveLength(0);
  }, 120_000);

  it('rolls at the time asked ("tonight"), can be stopped and carried on, and is deleted with its folder', async () => {
    const made = await server.call('/v1/films', { key, body: { premise: PREMISE, length: 30, title: 'Night job', pictures: false } });
    const id = made.json.id as string;
    const board = await waitStatus(id, 'storyboard', 30_000);
    // `pictures: false`: nothing is drawn until the film rolls.
    expect(board.shots.every((s: { keyframe: { state: string } }) => s.keyframe.state === 'none')).toBe(true);
    const later = Math.floor(Date.now() / 1000) + 3600;
    const scheduled = await server.call(`/v1/films/${id}/roll`, { key, body: { start_at: later } });
    expect(scheduled.json).toMatchObject({ status: 'scheduled', start_at: later });
    const films = server.films().service;
    films?.tick();
    await films?.idle();
    expect((await film(id)).status).toBe('scheduled');
    films?.tick(later + 1);
    await until(() => film(id), (f) => f.status === 'filming', 10_000, 'the scheduled film to start');

    const stopped = await server.call(`/v1/films/${id}/cancel`, { key, body: {} });
    expect(stopped.json).toMatchObject({ status: 'cancelled' });
    expect(stopped.json.message).toContain('Roll camera');
    await films?.idle();
    const resumed = await server.call(`/v1/films/${id}/roll`, { key, body: {} });
    expect(resumed.status, resumed.text).toBe(202);
    const done = await waitStatus(id, ['done', 'failed', 'cancelled']);
    expect(done.status, done.message).toBe('done');

    const folder = join(server.home, 'outputs', 'films', id);
    expect(existsSync(folder)).toBe(true);
    expect((await server.call(`/v1/films/${id}`, { key, method: 'DELETE' })).json).toEqual({ id, deleted: true });
    expect(existsSync(folder)).toBe(false);
    expect((await server.call(`/v1/films/${id}`, { key })).status).toBe(404);
    // The finished film stays in the library.
    expect((await server.call(`/v1/jobs/${done.cut.job_id}`, { key })).status).toBe(200);
  }, 150_000);

  it('checks the dailies when asked: a clip the vision model turns down is filmed again, once, and the good take is used', async () => {
    const service = server.films().service as unknown as { config: () => Record<string, unknown> };
    const plain = service.config;
    service.config = () => ({ ...plain(), dailies_check: true });
    try {
      const writer = server.createKey({ name: 'checked', scopes: ['images', 'voice', 'video', 'sound', 'llm'] }).key;
      server.llm.state.scripted.push(
        JSON.stringify({ title: 'Two shots', score: '', shots: [{ narration: 'The lamp was lit.', picture: 'a lighthouse at dusk', motion: 'push in', sound: '', cast: [] }, { narration: 'The sea was calm.', picture: 'a calm sea under stars', motion: 'pan', sound: '', cast: [] }] }),
        JSON.stringify({ ok: false, reason: 'the lighthouse melts' }),
        ...Array.from({ length: 6 }, () => JSON.stringify({ ok: true, reason: 'fine' })),
      );
      const made = await server.call('/v1/films', { key: writer, body: { premise: 'A lighthouse by a calm sea.', length: 30 } });
      const id = made.json.id as string;
      const read = async (): Promise<Record<string, any>> => (await server.call(`/v1/films/${id}`, { key: writer })).json; // eslint-disable-line @typescript-eslint/no-explicit-any
      await until(read, (f) => f.status === 'storyboard', 30_000, 'the storyboard');
      expect((await server.call(`/v1/films/${id}/roll`, { key: writer, body: {} })).status).toBe(202);
      const done = await until(read, (f) => ['done', 'failed', 'cancelled'].includes(f.status), 90_000, 'the checked film');
      expect(done.status, done.message).toBe('done');
      const checked = done.shots.find((s: { takes: unknown[] }) => s.takes.length === 2);
      expect(checked, JSON.stringify(done.shots.map((s: { takes: unknown[] }) => s.takes))).toBeTruthy();
      expect(checked.takes[0].verdict).toEqual({ ok: false, reason: 'the lighthouse melts' });
      expect(checked.takes[1].verdict).toMatchObject({ ok: true });
      expect(checked.take).toBe(1);
      expect(done.notes.join('\n')).toContain('the dailies check saw a fault (the lighthouse melts)');
      // The check looked at frames of the clip.
      const look = server.llm.state.requests.find((r) => JSON.stringify(r.body).includes('The frames, in order')) as unknown as { body: { messages: { content: { type: string }[] }[] } };
      expect(look.body.messages[1]?.content.filter((part) => part.type === 'image_url').length).toBeGreaterThan(0);
    } finally {
      service.config = plain;
    }
  }, 150_000);

  it('carries on after a restart in the middle of filming', async () => {
    const made = await server.call('/v1/films', { key, body: { premise: PREMISE, length: 30, title: 'Survivor' } });
    const id = made.json.id as string;
    await waitStatus(id, 'storyboard', 30_000);
    expect((await server.call(`/v1/films/${id}/roll`, { key, body: {} })).status).toBe(202);
    await server.stopApp();
    await server.restartApp();
    const done = await waitStatus(id, ['done', 'failed', 'cancelled'], 120_000);
    expect(done.status, JSON.stringify({ message: done.message, notes: done.notes })).toBe('done');
    expect(done.progress.filmed).toBe(3);
  }, 180_000);
});

describe.skipIf(!hasFfmpeg)('showrunner with a writer, a cast and missing models', () => {
  let server: WorkflowServer;
  let key: string;

  beforeAll(async () => {
    // No video, sound or music model on this server; clips of a film are checked by the vision model.
    server = await startWorkflowServer({ workerPortBase: 10180, models: filmModels({}, ['video', 'sound', 'music-ace']), generators: { showrunner: { dailies_check: true } } });
    key = server.createKey({ name: 'writer', scopes: ['images', 'voice', 'video', 'sound', 'llm'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.closeAll();
  });
  const film = async (id: string): Promise<Record<string, any>> => (await server.call(`/v1/films/${id}`, { key })).json; // eslint-disable-line @typescript-eslint/no-explicit-any

  it('has the language model write the storyboard, casts a character in it and speaks with the character\'s voice', async () => {
    const pip = await server.call('/v1/cast', { key, body: { name: 'Pip', look: 'a small tin robot with one antenna', voice: { voice: 'am_puck', preset: 'warm' }, draw: 'portrait' } });
    expect(pip.status, pip.text).toBe(201);
    await until(async () => (await server.call(`/v1/cast/${pip.json.id}`, { key })).json, (c) => c.pictures[0].state === 'ready' && c.pictures[0].url, 20_000, 'the portrait');

    server.llm.state.scripted.push(JSON.stringify({
      title: 'The Lighthouse Keeper\'s Robot', score: 'slow piano, sea wind',
      shots: [
        { narration: 'Every night at dusk, the lamp was lit.', picture: 'a lighthouse on a rock at dusk, warm window', motion: 'slow push in', sound: 'waves on rocks', cast: [] },
        { narration: 'Pip kept it burning.', picture: 'a small tin robot with one antenna polishing a great lamp', motion: 'gentle drift upward', sound: '', cast: ['Pip'] },
      ],
    }));
    const made = await server.call('/v1/films', { key, body: { premise: 'A small tin robot named Pip keeps a lighthouse.', length: 30, cast: [pip.json.id], narrator: { character: pip.json.id } } });
    expect(made.status, made.text).toBe(201);
    const id = made.json.id as string;
    const board = await until(() => film(id), (f) => f.status === 'storyboard' && f.shots.every((s: { keyframe: { state: string } }) => s.keyframe.state === 'ready'), 40_000, 'the written storyboard');
    expect(board).toMatchObject({ storyboard_source: 'model', title: 'The Lighthouse Keeper\'s Robot', score: 'slow piano, sea wind', narrator_name: 'Pip', notes: [] });
    expect(board.cast).toEqual([{ id: pip.json.id, name: 'Pip', available: true, portrait_url: `/v1/cast/${pip.json.id}/pictures/portrait` }]);
    expect(board.shots.map((s: { cast: string[] }) => s.cast)).toEqual([[], [pip.json.id]]);
    const asked = (server.llm.state.requests.at(-1)?.body as { messages: { content: string }[] }).messages[1]?.content ?? '';
    expect(asked).toContain('- Pip: a small tin robot with one antenna');
    // The shot Pip is in was drawn with his portrait as a reference; the other one without.
    const jobs = server.generators.jobs;
    expect(jobs?.get(board.shots[1].keyframe.job_id)?.params.public.references).toBe(1);
    expect(jobs?.get(board.shots[0].keyframe.job_id)?.params.public.references).toBe(0);

    // No video model here: moving shots are refused with a pointer to the animatic, which works.
    const refused = await server.call(`/v1/films/${id}/roll`, { key, body: {} });
    expect(refused.status).toBe(503);
    expect(refused.json.error.message).toContain('animatic');
    const rolled = await server.call(`/v1/films/${id}/roll`, { key, body: { mode: 'animatic' } });
    expect(rolled.status, rolled.text).toBe(202);
    const done = await until(() => film(id), (f) => ['done', 'failed', 'cancelled'].includes(f.status), 90_000, 'the animatic');
    expect(done.status, done.message).toBe('done');
    // No sound or music model either: the film is made without them and says so.
    expect(done.notes.join('\n')).toContain('Shot 1 has no sound');
    expect(done.notes.join('\n')).toContain('The film has no score');
    expect(done.music.state).toBe('failed');
    const voiceFile = join(server.home, 'outputs', 'films', id, `${done.shots[0].id}-voice.wav`);
    expect(readFileSync(voiceFile).subarray(0, 4).toString('latin1')).toBe('RIFF');

    // A deleted character leaves the film standing: its name is gone, the default voice would speak.
    expect((await server.call(`/v1/cast/${pip.json.id}`, { key, method: 'DELETE' })).status).toBe(200);
    const orphan = await film(id);
    expect(orphan.cast[0]).toMatchObject({ available: false, portrait_url: null });
    expect(orphan.narrator_name).toBeNull();
  }, 150_000);

  it('writes the storyboard again on request and keeps a film per owner limit', async () => {
    const made = await server.call('/v1/films', { key, body: { premise: 'A kettle dreams of being a steam train.', length: 30, pictures: false } });
    const id = made.json.id as string;
    await until(() => film(id), (f) => f.status === 'storyboard', 30_000, 'the first storyboard');
    server.llm.state.scripted.push('not json at all');
    const again = await server.call(`/v1/films/${id}/storyboard`, { key, body: { premise: 'A kettle dreams of being a steam train. It whistles all night.', length: 60 } });
    expect(again.status, again.text).toBe(200);
    const board = await until(() => film(id), (f) => f.status === 'storyboard', 30_000, 'the second storyboard');
    expect(board).toMatchObject({ length: 60, storyboard_source: 'plain' });
    expect(board.notes[0]).toContain('did not answer with a storyboard');
    expect(board.shots.map((s: { narration: string }) => s.narration).join(' ')).toContain('It whistles all night.');
  }, 60_000);
});
