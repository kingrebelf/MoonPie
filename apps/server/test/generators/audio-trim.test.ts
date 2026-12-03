import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clipName, clipRecord, clipSpec, parseClipRequest } from '../../src/generators/audio-clip.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * The Studio's trim and fade editor saves through `POST /v1/jobs/{id}/clip` with fades and a gain: for sounds and for
 * songs, as a new library item of the same kind, and only on the caller's own jobs.
 */

describe('clip request (pure)', () => {
  it('a legacy cut: same spec and clip object as before, no gain', () => {
    const request = parseClipRequest({ start: 0.5, end: 2 });
    expect(clipSpec(request, '/o/a.wav')).toEqual({ source: { path: '/o/a.wav' }, mode: 'keep', start: 0.5, end: 2, fade_in: 0, fade_out: 0.01 });
    expect(clipRecord(request)).toEqual({ mode: 'keep', start: 0.5, end: 2 });
    expect(clipName(request, null, 'rain on a roof')).toBe('rain on a roof (cut)');
    expect(clipName(parseClipRequest({ mode: 'remove', start: 0, end: 1 }), 'Storm', 'x')).toBe('Storm (chopped)');
  });

  it('an edit: fades and gain go to the worker and are remembered', () => {
    const request = parseClipRequest({ start: 1, end: 3, fade_in: 0.2, fade_out: 0.4, gain_db: -3.5, name: 'Hit' });
    expect(clipSpec(request, '/o/a.wav')).toMatchObject({ fade_in: 0.2, fade_out: 0.4, gain_db: -3.5 });
    expect(clipRecord(request)).toEqual({ mode: 'keep', start: 1, end: 3, fade_in: 0.2, fade_out: 0.4, gain_db: -3.5 });
    expect(clipName(request, 'Storm', '')).toBe('Hit');
  });

  it('refuses what the worker cannot do, naming the field', () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ start: 0, end: 1, gain_db: 31 }, /gain_db/], [{ start: 0, end: 1, gain_db: Number.NaN }, /gain_db/], [{ start: 0, end: 1, gain_db: '3' }, /gain_db/],
      [{ start: 0, end: 1, fade_in: -1 }, /fade_in/], [{ start: 0, end: 1, fade_out: Number.POSITIVE_INFINITY }, /fade_out/],
      [{ start: -1, end: 1 }, /start and end/], [{ start: 0, end: Number.NaN }, /start and end/], [{ start: 0, end: 1, mode: 'x' }, /mode/],
    ];
    for (const [input, message] of bad) expect(() => parseClipRequest(input), JSON.stringify(input)).toThrow(message);
  });

  const manifest = join(REPO, 'workers', 'sound', 'manifest.json');
  it.skipIf(!existsSync(manifest))('the spec is valid against the sound worker\'s clip schema', () => {
    const schema = (JSON.parse(readFileSync(manifest, 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> }).ops.clip!.job_schema;
    expect(validate(schema, clipSpec(parseClipRequest({ start: 0, end: 1, gain_db: 12, fade_in: 1 }), '/o/a.wav'))).toMatchObject({ gain_db: 12 });
    expect(validate(schema, clipSpec(parseClipRequest({ start: 0, end: 1 }), '/o/a.wav'))).toMatchObject({ gain_db: 0 });
  });
});

describe('POST /v1/jobs/{id}/clip (trim and fade editor)', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let song: string;
  let sound: string;
  beforeAll(async () => {
    const wav = (kind: string, eligible: number[]) => fakeModel({ kind, eligible, vram_mb: 8000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.1, args: ['--valid-media'] });
    server = await startGenServer({ models: machineModels({ 'music-ace': wav('music', [1, 2]), sound: wav('sound', [3, 1]) }) });
    key = server.createKey({ name: 'mine', scopes: ['sound'] }).key;
    other = server.createKey({ name: 'theirs', scopes: ['sound'] }).key;
    const made = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'lo-fi beat', instrumental: true, variations: 1, name: 'Beat' } });
    expect(made.status, made.text).toBe(202);
    song = (made.json as { jobs: { id: string }[] }).jobs[0]!.id;
    const sfx = await server.call('/v1/sounds', { key, method: 'POST', body: { prompt: 'door creak', seconds: 3 } });
    expect(sfx.status, sfx.text).toBe(202);
    sound = (sfx.json as { jobs: { id: string }[] }).jobs[0]!.id;
    expect((await waitJob(server, key, song)).state).toBe('succeeded');
    expect((await waitJob(server, key, sound)).state).toBe('succeeded');
  }, 60_000);
  afterAll(async () => server?.close());

  it('a song: keeps the selection with fades and a gain, as a new song made from it', async () => {
    const r = await server.call(`/v1/jobs/${song}/clip`, { key, method: 'POST', body: { start: 0.2, end: 1.4, fade_in: 0.3, fade_out: 0.5, gain_db: -6, name: 'Intro' } });
    expect(r.status, r.text).toBe(201);
    const clip = r.json as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(clip).toMatchObject({ kind: 'music', name: 'Intro', parent_id: song, state: 'succeeded' });
    const stored = server.generators.jobs!.get(clip.id);
    expect(stored?.model).toBe('sound-post');
    expect(stored?.params.meta.clip).toEqual({ mode: 'keep', start: 0.2, end: 1.4, fade_in: 0.3, fade_out: 0.5, gain_db: -6 });
    // It shows up in the library like any song.
    const list = await server.call('/v1/jobs?kind=music&limit=50', { key });
    expect((list.json as { jobs: { id: string }[] }).jobs.map((job) => job.id)).toContain(clip.id);
  });

  it('a sound: removes the selection; without fades or gain the clip object is the legacy one', async () => {
    const r = await server.call(`/v1/jobs/${sound}/clip`, { key, method: 'POST', body: { mode: 'remove', start: 0.5, end: 1 } });
    expect(r.status, r.text).toBe(201);
    expect(r.json).toMatchObject({ kind: 'sound', parent_id: sound, name: 'door creak (chopped)' });
    expect(server.generators.jobs!.get((r.json as { id: string }).id)?.params.meta.clip).toEqual({ mode: 'remove', start: 0.5, end: 1 });
  });

  it('refuses a gain out of range and another key\'s song', async () => {
    for (const gain_db of [31, -31, 'loud']) {
      const r = await server.call(`/v1/jobs/${song}/clip`, { key, method: 'POST', body: { start: 0, end: 1, gain_db } });
      expect(r.status, String(gain_db)).toBe(422);
      expect(r.text).toContain('gain_db must be a number from -30 to 30');
    }
    expect((await server.call(`/v1/jobs/${song}/clip`, { key: other, method: 'POST', body: { start: 0, end: 1 } })).status).toBe(404);
  });
});
