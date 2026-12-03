import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Generators } from '../../src/generators/kinds.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { STEMS_MODEL, stemsOptions, uploadTitle } from '../../src/generators/stems.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Vocals / backing track separation: `POST /v1/music/stems` (a finished song of yours, or an upload) and `stems: true`
 * on an ACE song (the server splits each take when it is done). The worker is the dev stand-in; the real worker's
 * `separate` schema is checked against the spec the server builds.
 */

type AnyJob = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** A tiny valid 16-bit mono WAV (RIFF/WAVE header, so the upload sniffing accepts it). */
function wav(samples = 800, rate = 8000): Buffer {
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) data.writeInt16LE(Math.round(8000 * Math.sin(i / 5)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

describe('stems (pure)', () => {
  it('reads quality, normalize and name with plain errors', () => {
    expect(stemsOptions({})).toEqual({ quality: 'high', normalize: false, name: null });
    expect(stemsOptions({ quality: 'fast', normalize: true, name: '  Mine ' })).toEqual({ quality: 'fast', normalize: true, name: 'Mine' });
    expect(() => stemsOptions({ quality: 'ultra' })).toThrow(/quality/);
    expect(() => stemsOptions({ normalize: 'yes' })).toThrow(/normalize/);
    expect(() => stemsOptions({ name: 'x'.repeat(81) })).toThrow(/name/);
  });

  it('names an upload after its file, without the path or extension', () => {
    expect(uploadTitle('C:\\music\\My Song.mp3')).toBe('My Song');
    expect(uploadTitle('/tmp/demo.final.wav')).toBe('demo.final');
    expect(uploadTitle(null)).toBe('Uploaded audio');
    expect(uploadTitle('.wav')).toBe('Uploaded audio');
  });

  const file = join(REPO, 'workers', 'music-voice', 'manifest.json');
  it.skipIf(!existsSync(file))('the real worker takes exactly the separate spec the server sends', () => {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { id: string; ops: Record<string, { job_schema: JsonSchema; outputs: { name: string }[] }> };
    expect(manifest.id).toBe(STEMS_MODEL);
    const op = manifest.ops.separate!;
    expect(validate(op.job_schema, { song_path: '/o/music/mus_x/audio.wav', quality: 'high', seed: null, normalize: false })).toMatchObject({ quality: 'high' });
    expect(() => validate(op.job_schema, { song_path: '/a.wav', voice_path: '/b.wav' })).toThrow();
    expect(op.outputs.map((o) => o.name)).toEqual(['audio.wav', 'vocals.wav', 'instrumental.wav']);
  });
});

describe('POST /v1/music/stems', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let noSound: string;
  const spy = () => vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
  const songs = async (k: string, body: Record<string, unknown>): Promise<AnyJob[]> => {
    const r = await server.call('/v1/music', { key: k, method: 'POST', body: { variations: 1, ...body } });
    expect(r.status).toBe(202);
    return (r.json as { jobs: AnyJob[] }).jobs;
  };
  const split = (k: string, body: Record<string, unknown>) => server.call('/v1/music/stems', { key: k, method: 'POST', body });
  const children = async (id: string, engine = 'stems'): Promise<AnyJob[]> => {
    for (let i = 0; i < 60; i += 1) {
      const list = await server.call('/v1/jobs?kind=music&limit=200', { key });
      const body = list.json as { jobs?: AnyJob[]; data?: AnyJob[] };
      const jobs = (body.jobs ?? body.data ?? []).filter((j) => j.params?.engine === engine && j.params?.source_job_id === id);
      if (jobs.length) return jobs;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    return [];
  };

  beforeAll(async () => {
    const song = (eligible: number[], files: { name: string; bytes: number }[]) => fakeModel({ kind: 'music', eligible, vram_mb: 20000, files, duration_s: 0.2, args: ['--valid-media'] });
    const splitter = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({
      models: machineModels({
        'music-ace': song([1, 2], [{ name: 'audio.wav', bytes: 9600 }]),
        'music-levo': song([2, 1], [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }]),
        'music-voice': splitter,
      }),
    });
    key = server.createKey({ name: 'music', scopes: ['sound'] }).key;
    other = server.createKey({ name: 'someone', scopes: ['sound'] }).key;
    noSound = server.createKey({ name: 'pics', scopes: ['images'] }).key;
  }, 60_000);
  afterAll(async () => server?.close());

  it('splits a finished song of yours into a new song with both stems, keeping its licence and name', async () => {
    const [song] = await songs(key, { engine: 'ace', prompt: 'indie pop', lyrics: '[Verse]\nla', name: 'Night Drive' });
    const early = await split(key, { job_id: song!.id });
    expect([202, 409]).toContain(early.status);
    await waitJob(server, key, song!.id);
    const spec = spy();
    try {
      const r = await split(key, { job_id: song!.id, quality: 'fast' });
      expect(r.status).toBe(202);
      const job = (r.json as { jobs: AnyJob[] }).jobs[0]!;
      expect(job.kind).toBe('music');
      expect(job.params).toMatchObject({ engine: 'stems', source: 'job', source_job_id: song!.id, quality: 'fast', normalize: false, commercial_use: true, prompt: 'indie pop', source_engine: 'ace' });
      expect(job.parent_id).toBe(song!.id);
      expect(job.name).toBe('Night Drive (vocals + backing)');
      const built = spec.mock.calls.find((c) => c[0] === STEMS_MODEL && c[1] === 'separate')![2] as AnyJob;
      expect(built).toEqual({ song_path: expect.stringMatching(/audio\.wav$/), quality: 'fast', seed: null, normalize: false });
      const done = await waitJob(server, key, job.id);
      expect(done.state).toBe('succeeded');
      for (const name of ['vocals.wav', 'instrumental.wav']) expect((await server.call(`/v1/jobs/${job.id}/files/${name}`, { key })).status).toBe(200);
      // The result already has stems: splitting it again is refused, nothing is queued.
      const again = await split(key, { job_id: job.id });
      expect(again.status).toBe(409);
      expect(String((again.json as { error: { message: string } }).error.message)).toMatch(/already has its vocals/);
    } finally {
      spec.mockRestore();
    }
  }, 30_000);

  it('splits an uploaded recording; it is not marked free for commercial use', async () => {
    const spec = spy();
    try {
      const audio = `data:audio/wav;base64,${wav().toString('base64')}`;
      const r = await split(key, { audio, filename: 'C:\\demos\\Garage take.wav' });
      expect(r.status).toBe(202);
      const job = (r.json as { jobs: AnyJob[] }).jobs[0]!;
      expect(job.params).toMatchObject({ engine: 'stems', source: 'upload', source_job_id: null, upload_name: 'Garage take', commercial_use: false, license: null });
      expect(job.parent_id).toBeNull();
      expect(job.name).toBe('Garage take (vocals + backing)');
      const built = spec.mock.calls.find((c) => c[0] === STEMS_MODEL)![2] as AnyJob;
      // Stored inside the new job's own directory.
      expect(String(built.song_path)).toContain(job.id);
      expect(String(built.song_path)).toMatch(/inputs[\\/]song\.wav$/);
      expect(existsSync(String(built.song_path))).toBe(true);
      expect((await waitJob(server, key, job.id)).state).toBe('succeeded');
    } finally {
      spec.mockRestore();
    }
  }, 30_000);

  it('refuses what it cannot split, and other people\'s songs', async () => {
    const bad = async (body: Record<string, unknown>, status = 422, k = key): Promise<string> => {
      const res = await split(k, body);
      expect(res.status).toBe(status);
      return String((res.json as { error?: { message: string } }).error?.message ?? '');
    };
    const [mine] = await songs(key, { engine: 'ace', prompt: 'pop', lyrics: '[Verse]\nla' });
    const [inst] = await songs(key, { engine: 'ace', prompt: 'lo-fi', instrumental: true });
    const [levo] = await songs(key, { engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', stems: true });
    for (const j of [mine, inst, levo]) await waitJob(server, key, j!.id);
    expect(await bad({})).toMatch(/either job_id .* or audio/);
    expect(await bad({ job_id: mine!.id, audio: 'aGVsbG8=' })).toMatch(/either job_id/);
    expect(await bad({ job_id: 42 })).toMatch(/job_id/);
    expect(await bad({ job_id: mine!.id, quality: 'ultra' })).toMatch(/quality/);
    expect(await bad({ job_id: inst!.id })).toMatch(/instrumental/);
    expect(await bad({ job_id: levo!.id }, 409)).toMatch(/already has/);
    expect(await bad({ job_id: 'mus_nope' }, 404)).toMatch(/Unknown song/);
    // Somebody else's song is not found (and does not reveal that it exists).
    expect(await bad({ job_id: mine!.id }, 404, other)).toMatch(/Unknown song/);
    expect(await bad({ audio: 'aGVsbG8gd29ybGQ=' })).toMatch(/audio is not a readable audio/);
    expect(await bad({ audio: 'not base64!' })).toMatch(/base64/);
    expect((await split(noSound, { job_id: mine!.id })).status).toBe(403);
  }, 30_000);

  it('stems: true on an ACE song: each take is split when it is done, once', async () => {
    const takes = await songs(key, { engine: 'ace', prompt: 'synthwave', lyrics: '[Verse]\nla', stems: true, quality: 'fast', variations: 2, name: 'Neon' });
    expect(takes[0]!.params).toMatchObject({ stems: true });
    for (const take of takes) await waitJob(server, key, take.id);
    for (const take of takes) {
      const kids = await children(take.id);
      expect(kids).toHaveLength(1);
      expect(kids[0]!.params).toMatchObject({ engine: 'stems', quality: 'fast', source_job_id: take.id });
      expect(kids[0]!.name).toBe('Neon (vocals + backing)');
    }
    expect(server.generators.jobs!.pendingFollowUps('music', 'stems_split', 'stems_job').map((j) => j.id)).not.toContain(takes[0]!.id);
    // An instrumental or a LeVo song (it makes its own stems) is not split by the server.
    const [inst] = await songs(key, { engine: 'ace', prompt: 'lo-fi', instrumental: true, stems: true });
    const [levo] = await songs(key, { engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', stems: true });
    for (const j of [inst, levo]) {
      await waitJob(server, key, j!.id);
      expect(server.generators.jobs!.get(j!.id)!.params.meta.stems_split).toBeUndefined();
    }
  }, 40_000);
});

describe('POST /v1/music/stems without the separator', () => {
  let server: GenServer;
  let key: string;
  beforeAll(async () => {
    server = await startGenServer({ models: machineModels({ 'music-ace': fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }], duration_s: 0.1, args: ['--valid-media'] }) }) });
    key = server.createKey({ name: 'music', scopes: ['sound'] }).key;
  }, 60_000);
  afterAll(async () => server?.close());

  it('answers 503 and an ACE song with stems: true is made without them', async () => {
    const r = await server.call('/v1/music', { key, method: 'POST', body: { engine: 'ace', prompt: 'pop', lyrics: '[Verse]\nla', stems: true, variations: 1 } });
    expect(r.status).toBe(202);
    const song = (r.json as { jobs: AnyJob[] }).jobs[0]!;
    await waitJob(server, key, song.id);
    expect(server.generators.jobs!.get(song.id)!.params.meta.stems_split).toBeUndefined();
    const res = await server.call('/v1/music/stems', { key, method: 'POST', body: { job_id: song.id } });
    expect(res.status).toBe(503);
    expect(String((res.json as { error: { message: string } }).error.message)).toMatch(/not installed/);
  }, 30_000);
});
