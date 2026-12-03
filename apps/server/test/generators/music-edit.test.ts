import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Generators } from '../../src/generators/kinds.js';
import { musicEditRequest, songSeconds } from '../../src/generators/music-edit.js';
import type { JobRecord } from '../../src/generators/jobs.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/** Song editing: `POST /v1/music/edit` (repaint, cover, extend a finished song with ACE-Step's op `edit`). */

function songRecord(over: { public?: Record<string, unknown>; result?: Record<string, unknown>; meta?: Record<string, unknown> } = {}): JobRecord {
  return {
    id: 'mus_src', kind: 'music', model: 'music-ace', state: 'succeeded', cls: 'normal', keyId: 'k', userId: null, progress: 1, message: null,
    params: {
      op: 'generate', spec: {}, lease: true, attempts: 1, files: [],
      public: { prompt: 'indie pop', lyrics: '[Verse]\nla', vocal: 'female', engine: 'ace', commercial_use: true, ...over.public },
      meta: { name: 'Sunny', ...over.meta },
      result: { duration: 120, bpm: 110, key: 'D minor', time_signature: '4/4', lyrics: '[Verse]\nla la (as sung)', ...over.result },
    },
    outputs: ['audio.wav'], error: null, replica: null, gpu: null, createdAt: 0, startedAt: 0, finishedAt: 0,
  } as unknown as JobRecord;
}

describe('edit request (pure)', () => {
  it('takes the song\'s own style, lyrics as sung, tempo and key as the defaults', () => {
    const plan = musicEditRequest({ mode: 'repaint', start: 30, end: 45 }, songRecord());
    expect(plan.spec).toMatchObject({ mode: 'repaint', prompt: 'indie pop', lyrics: '[Verse]\nla la (as sung)', vocal: 'female', bpm: 110, key: 'D minor', time_signature: '4/4', start: 30, end: 45, strength: 0.5, quality: 'high', instrumental: false });
    expect(plan.public).toMatchObject({ edit: 'repaint', source_job_id: 'mus_src', source_seconds: 120, engine: 'ace' });
    expect(plan.name).toBe('Sunny (repainted)');
    expect(plan.variations).toBe(1);
    expect(plan.seed).toBeNull();
  });

  it('repaint: null end is the end of the song; an end past it is cut to it', () => {
    expect(musicEditRequest({ mode: 'repaint', start: 100 }, songRecord()).spec).toMatchObject({ start: 100, end: 120 });
    expect(musicEditRequest({ mode: 'repaint', start: 100, end: 300 }, songRecord()).spec).toMatchObject({ end: 120 });
    expect(() => musicEditRequest({ mode: 'repaint', start: 121, end: 130 }, songRecord())).toThrow(/past the end/);
    expect(() => musicEditRequest({ mode: 'repaint', start: 10, end: 10.5 }, songRecord())).toThrow(/at least 1 s/);
  });

  it('extend: 30 s at the end by default, never past 600 s', () => {
    expect(musicEditRequest({ mode: 'extend' }, songRecord()).spec).toMatchObject({ extend_seconds: 30, extend_side: 'end' });
    expect(musicEditRequest({ mode: 'extend', extend_seconds: 60, extend_side: 'start' }, songRecord()).spec).toMatchObject({ extend_seconds: 60, extend_side: 'start' });
    expect(() => musicEditRequest({ mode: 'extend', extend_seconds: 60 }, songRecord({ result: { duration: 580 } }))).toThrow(/most is 600 s \(add at most 20 s\)/);
    expect(() => musicEditRequest({ mode: 'extend', extend_side: 'middle' }, songRecord())).toThrow(/extend_side/);
    expect(musicEditRequest({ mode: 'extend' }, songRecord()).name).toBe('Sunny (extended)');
  });

  it('cover: new style and lyrics replace the song\'s own; a cover with nothing to say is refused', () => {
    const plan = musicEditRequest({ mode: 'cover', prompt: 'bossa nova, nylon guitar', lyrics: '[Verse]\nnew words', strength: 0.8, quality: 'fast', variations: 2, seed: 9, name: 'Bossa' }, songRecord());
    expect(plan.spec).toMatchObject({ mode: 'cover', prompt: 'bossa nova, nylon guitar', lyrics: '[Verse]\nnew words', strength: 0.8, quality: 'fast' });
    expect(plan.spec).not.toHaveProperty('start');
    expect([plan.variations, plan.seed, plan.name]).toEqual([2, 9, 'Bossa']);
    expect(() => musicEditRequest({ mode: 'cover', prompt: '' }, songRecord({ public: { instrumental: true, prompt: '' }, result: { lyrics: '' } }))).toThrow(/new style/);
  });

  it('an instrumental source stays instrumental unless asked; the caller may turn it into a song', () => {
    const inst = songRecord({ public: { instrumental: true, lyrics: '' }, result: { lyrics: '[Instrumental]' } });
    expect(musicEditRequest({ mode: 'extend' }, inst).spec).toMatchObject({ instrumental: true, lyrics: '' });
    expect(musicEditRequest({ mode: 'cover', instrumental: false, lyrics: '[Chorus]\nhey' }, inst).spec).toMatchObject({ instrumental: false, lyrics: '[Chorus]\nhey' });
  });

  it('refuses bad fields, naming them', () => {
    const bad = (body: Record<string, unknown>): string => {
      try {
        musicEditRequest(body, songRecord());
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error('accepted');
    };
    expect(bad({})).toMatch(/mode must be one of: repaint, cover, extend/);
    expect(bad({ mode: 'lego' })).toMatch(/mode must be/);
    expect(bad({ mode: 'repaint', start: -1 })).toMatch(/start/);
    expect(bad({ mode: 'repaint', strength: 2 })).toMatch(/strength/);
    expect(bad({ mode: 'cover', prompt: 'x', quality: 'ultra' })).toMatch(/quality/);
    expect(bad({ mode: 'cover', prompt: 'x', key: 'H major' })).toMatch(/key/);
    expect(bad({ mode: 'cover', prompt: 'x', time_signature: '5/4' })).toMatch(/time_signature/);
    expect(bad({ mode: 'cover', prompt: 'x', variations: 5 })).toMatch(/variations/);
    expect(bad({ mode: 'cover', prompt: 'x', bpm: 120.5 })).toMatch(/bpm/);
    expect(bad({ mode: 'extend', extend_seconds: 300 })).toMatch(/extend_seconds/);
    expect(bad({ mode: 'cover', prompt: 'x'.repeat(1001) })).toMatch(/prompt/);
  });

  it('reads the song length from its result, then its request', () => {
    expect(songSeconds(songRecord())).toBe(120);
    expect(songSeconds(songRecord({ result: { duration: undefined }, public: { seconds: 90 } }))).toBe(90);
    expect(songSeconds(songRecord({ result: { duration: undefined }, public: { seconds: null } }))).toBeNull();
  });

  const file = join(REPO, 'workers', 'music-ace', 'manifest.json');
  it.skipIf(!existsSync(file))('every spec the server builds is valid against the worker\'s edit schema', () => {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
    const schema = manifest.ops.edit!.job_schema;
    for (const body of [{ mode: 'repaint', start: 3, end: 9 }, { mode: 'cover', prompt: 'jazz' }, { mode: 'extend', extend_seconds: 45, extend_side: 'start' }]) {
      const plan = musicEditRequest(body, songRecord());
      expect(validate(schema, { ...plan.spec, seed: 1, source_audio: { path: '/o/music/mus_src/audio.wav' } })).toMatchObject({ mode: body.mode });
    }
  });
});

describe('POST /v1/music/edit', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let noSound: string;
  let song: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  beforeAll(async () => {
    const fake = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({ models: machineModels({ 'music-ace': fake, 'music-levo': fake }) });
    key = server.createKey({ name: 'music', scopes: ['sound'] }).key;
    other = server.createKey({ name: 'other', scopes: ['sound'] }).key;
    noSound = server.createKey({ name: 'pics', scopes: ['images'] }).key;
    const r = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'indie pop', lyrics: '[Verse]\nla', variations: 1, name: 'Sunny', seconds: 60 } });
    song = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
  }, 60_000);
  afterAll(async () => server?.close());

  it('waits for the song to finish, then makes the edit as a new song derived from it', async () => {
    const early = await server.call('/v1/music/edit', { key, method: 'POST', body: { job_id: song.id, mode: 'extend' } });
    expect([202, 409]).toContain(early.status);
    await waitJob(server, key, song.id);
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const r = await server.call('/v1/music/edit', { key, method: 'POST', body: { job_id: song.id, mode: 'repaint', start: 10, end: 20, variations: 2, seed: 5 } });
      expect(r.status).toBe(202);
      const jobs = (r.json as { jobs: Record<string, any>[] }).jobs; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(jobs).toHaveLength(2);
      expect(jobs.map((j) => j.params.seed)).toEqual([5, 6]);
      expect(jobs[0]!.kind).toBe('music');
      expect(jobs[0]!.parent_id).toBe(song.id);
      expect(jobs[0]!.name).toBe('Sunny (repainted)');
      expect(jobs[0]!.params).toMatchObject({ engine: 'ace', edit: 'repaint', source_job_id: song.id, start: 10, end: 20, commercial_use: true, license: 'MIT', prompt: 'indie pop' });
      // No paths in what the client sees; the worker gets the song's own file, read in place.
      expect(JSON.stringify(jobs[0]!.params)).not.toContain('audio.wav');
      const call = spec.mock.calls.find((c) => c[1] === 'edit')!;
      expect(call[0]).toBe('music-ace');
      const built = call[2] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(String(built.source_audio.path)).toMatch(new RegExp(`${song.id}.*audio\\.wav$`));
      expect(built).toMatchObject({ mode: 'repaint', start: 10, end: 20, seed: 5 });
      expect((await waitJob(server, key, jobs[0]!.id)).state).toBe('succeeded');
      await waitJob(server, key, jobs[1]!.id);
    } finally {
      spec.mockRestore();
    }
  }, 30_000);

  it('an edit of a personal-use-only song stays personal use only', async () => {
    const r = await server.call('/v1/music', { key, method: 'POST', body: { engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', variations: 1 } });
    const levo = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
    await waitJob(server, key, levo.id);
    const e = await server.call('/v1/music/edit', { key, method: 'POST', body: { job_id: levo.id, mode: 'cover', prompt: 'punk' } });
    expect(e.status).toBe(202);
    expect((e.json as { jobs: Record<string, any>[] }).jobs[0]!.params).toMatchObject({ commercial_use: false, edit: 'cover' }); // eslint-disable-line @typescript-eslint/no-explicit-any
  }, 30_000);

  it('only your own songs, with the sound scope, and good fields', async () => {
    await waitJob(server, key, song.id);
    const call = (body: Record<string, unknown>, who = key) => server.call('/v1/music/edit', { key: who, method: 'POST', body });
    expect((await call({ job_id: song.id, mode: 'extend' }, other)).status).toBe(404);
    expect((await call({ job_id: song.id, mode: 'extend' }, noSound)).status).toBe(403);
    expect((await call({ job_id: 'mus_nope', mode: 'extend' })).status).toBe(404);
    const missing = await call({ mode: 'extend' });
    expect(missing.status).toBe(422);
    expect(String((missing.json as { error: { message: string } }).error.message)).toMatch(/job_id/);
    const bad = await call({ job_id: song.id, mode: 'lego' });
    expect(bad.status).toBe(422);
    expect(String((bad.json as { error: { message: string } }).error.message)).toMatch(/mode must be/);
  }, 30_000);
});
