import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Generators, MUSIC_ENGINES } from '../../src/generators/kinds.js';
import { lyricsMessages, parseLyrics, singerPhrase, tidyLyrics, withSinger } from '../../src/generators/music.js';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import type { SubmitInput } from '../../src/generators/jobs.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * The music studio: `POST /v1/music` (two song engines with different licences), the song as a sound master
 * (audio, peaks, exports), the engine list and the lyrics writer's prompt and parse.
 */

describe('lyrics writer (pure)', () => {
  it('asks for JSON with section tags, and passes the idea, style, language, structure and draft', () => {
    const [system, user] = lyricsMessages({ idea: 'a night drive', style: 'synthwave', draft: '[Verse]\nNeon on the dash', language: 'Spanish', length: 'short' });
    expect(system?.content).toMatch(/JSON only/);
    expect(system?.content).toContain('[Chorus]');
    expect(system?.content).toMatch(/Never copy/);
    expect(user?.content).toContain('a night drive');
    expect(user?.content).toContain('synthwave');
    expect(user?.content).toContain('Spanish');
    expect(user?.content).toContain('[Verse] (4 lines)');
    expect(user?.content).toContain('Neon on the dash');
  });

  it('reads the JSON answer, even inside a code fence or after a thinking block', () => {
    const answer = parseLyrics('<think>hmm {not json}</think>Sure!\n```json\n{"title": "Night Drive", "style": "synthwave, dreamy", "lyrics": "[verse]\\nNeon lights\\n[chorus 1]\\nWe ride"}\n```');
    expect(answer).toEqual({ title: 'Night Drive', style: 'synthwave, dreamy', lyrics: '[Verse]\nNeon lights\n\n[Chorus]\nWe ride' });
  });

  it('takes plain text as the lyrics when there is no JSON', () => {
    expect(parseLyrics('(Chorus):\nla la\n\n\n\nla')).toEqual({ title: '', style: '', lyrics: '[Chorus]\nla la\n\nla' });
  });

  it('tidies tags: known sections normalised, unknown bracketed text left alone', () => {
    expect(tidyLyrics('[pre chorus]\nhey\n[guitar solo]\n[OUTRO]')).toBe('[Pre-Chorus]\nhey\n\n[guitar solo]\n\n[Outro]');
  });
});

describe('singer controls (pure)', () => {
  const auto = { range: 'auto', tones: [] as string[], delivery: 'auto', harmony: 'auto' };
  it('say nothing on auto, and become style words otherwise', () => {
    expect(singerPhrase(auto)).toBe('');
    expect(singerPhrase({ range: 'tenor', tones: ['raspy', 'warm'], delivery: 'belting', harmony: 'choir' })).toBe('tenor voice, raspy, warm, belting vocals, choir backing vocals');
    expect(singerPhrase({ ...auto, delivery: 'spoken word', harmony: 'solo' })).toBe('spoken word vocals, solo lead vocal, no backing vocals');
  });
  it('do not repeat words already in the style, but keep a chosen word that only appears inside another', () => {
    expect(singerPhrase({ ...auto, tones: ['raspy', 'deep'] }, 'Blues rock, raspy')).toBe('deep');
    expect(singerPhrase({ ...auto, range: 'bass', tones: ['deep'] }, 'deep house, bass voice')).toBe('deep');
  });
  it('append to the style text', () => {
    expect(withSinger('indie pop.', 'alto voice')).toBe('indie pop, alto voice');
    expect(withSinger('', 'alto voice')).toBe('alto voice');
    expect(withSinger('indie pop', '')).toBe('indie pop');
  });
});

describe('song engines', () => {
  it('say what their licence allows', () => {
    expect(MUSIC_ENGINES.ace).toMatchObject({ model: 'music-ace', commercial_use: true, max_seconds: 600, license: 'MIT' });
    expect(MUSIC_ENGINES.levo).toMatchObject({ model: 'music-levo', commercial_use: false, max_seconds: 270 });
    expect(MUSIC_ENGINES.levo.license_note).toMatch(/not for commercial/i);
  });

  // The real workers' schemas take exactly the spec the server builds.
  for (const id of ['music-ace', 'music-levo']) {
    const file = join(REPO, 'workers', id, 'manifest.json');
    it.skipIf(!existsSync(file))(`${id}: the spec the server sends is valid against the worker's generate schema`, () => {
      const manifest = JSON.parse(readFileSync(file, 'utf8')) as { kind: string; commercial_use: boolean; ops: Record<string, { job_schema: JsonSchema }> };
      expect(manifest.kind).toBe('music');
      expect(manifest.commercial_use).toBe(id === 'music-ace');
      const schema = manifest.ops.generate!.job_schema;
      const spec = { prompt: 'pop', lyrics: '[Verse]\nla', instrumental: false, negative_prompt: '', vocal: 'female', seconds: 60, seed: 5, bpm: 120, key: 'C major', time_signature: '4/4', quality: 'fast', style_strength: 0.5, weirdness: 0.5, stems: true, normalize: true, reference_audio: { path: '/tmp/ref.wav' } };
      expect(validate(schema, spec)).toMatchObject({ prompt: 'pop', seconds: 60 });
      expect(validate(schema, { ...spec, seconds: null, bpm: null, key: null, time_signature: null, reference_audio: null })).toMatchObject({ seconds: null });
    });
  }
});

describe('voice swap worker', () => {
  const file = join(REPO, 'workers', 'music-voice', 'manifest.json');
  it.skipIf(!existsSync(file))('takes exactly the convert spec the server sends', () => {
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { kind: string; ops: Record<string, { job_schema: JsonSchema }> };
    expect(manifest.kind).toBe('music');
    const schema = manifest.ops.convert!.job_schema;
    const spec = { song_path: '/o/music/mus_x/audio.wav', voice_path: '/o/avatar/voices/v0000aaaa.wav', vocals_path: null, instrumental_path: null, pitch: 'auto', similarity: 0.7, quality: 'high', seed: null, normalize: true };
    expect(validate(schema, spec)).toMatchObject({ pitch: 'auto' });
    expect(validate(schema, { ...spec, pitch: -12, vocals_path: '/v.wav', instrumental_path: '/i.wav', quality: 'fast' })).toMatchObject({ pitch: -12 });
  });
});

describe('POST /v1/music', () => {
  let server: GenServer;
  let key: string;
  let noSound: string;
  beforeAll(async () => {
    const song = (eligible: number[]) => fakeModel({ kind: 'music', eligible, vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    const swapper = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({ models: machineModels({ 'music-ace': song([1, 2]), 'music-levo': song([2, 1]), 'music-voice': swapper, sound: fakeModel({ kind: 'sound', home: [3], eligible: [3, 1, 2, 0], vram_mb: 15500, files: [{ name: 'audio.wav', bytes: 9600 }], args: ['--valid-media'] }) }) });
    const made = server.createKey({ name: 'music', scopes: ['sound'] });
    key = made.key;
    noSound = server.createKey({ name: 'pics', scopes: ['images'] }).key;
    // Library voices: one of this key's (a clone with a sample), one of someone else's, and a blend.
    const voices = join(server.app.ctx.paths.outputs, 'avatar', 'voices');
    mkdirSync(voices, { recursive: true });
    const owner = `key:${made.api_key.id}`;
    writeFileSync(join(voices, 'v0000aaaa.json'), JSON.stringify({ id: 'v0000aaaa', name: 'Mine', type: 'clone', owner }));
    writeFileSync(join(voices, 'v0000aaaa.wav'), Buffer.alloc(4000));
    writeFileSync(join(voices, 'v0000bbbb.json'), JSON.stringify({ id: 'v0000bbbb', name: 'Theirs', type: 'clone', owner: 'key:someoneelse' }));
    writeFileSync(join(voices, 'v0000bbbb.wav'), Buffer.alloc(4000));
  }, 60_000);
  afterAll(async () => server?.close());

  it('lists both engines with their licence', async () => {
    const r = await server.call('/v1/music/engines', { key });
    expect(r.status).toBe(200);
    const body = r.json as { engines: { id: string; commercial_use: boolean; license_note: string; state: string }[]; default: string };
    expect(body.default).toBe('ace');
    expect(body.engines.map((e) => [e.id, e.commercial_use])).toEqual([['ace', true], ['levo', false]]);
    expect((await server.call('/v1/music/engines', { key: noSound })).status).toBe(403);
  });

  it('makes two takes by default with consecutive seeds, kind music, and the licence in the parameters', async () => {
    const submit = vi.spyOn(server.generators.jobs!, 'submit');
    try {
      const r = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'upbeat indie pop, female vocal', lyrics: '[Verse]\r\nHello\r\n[Chorus]\r\nYeah', seed: 41, name: 'Hello' } });
      expect(r.status).toBe(202);
      const jobs = (r.json as { jobs: Record<string, any>[] }).jobs; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(jobs).toHaveLength(2);
      expect(jobs.map((j) => j.kind)).toEqual(['music', 'music']);
      expect(jobs.map((j) => j.id.slice(0, 4))).toEqual(['mus_', 'mus_']);
      expect(jobs.map((j) => j.params.seed)).toEqual([41, 42]);
      expect(jobs[0]!.params).toMatchObject({ engine: 'ace', commercial_use: true, license: 'MIT', vocal: 'auto', quality: 'high', lyrics: '[Verse]\nHello\n[Chorus]\nYeah', reference: null });
      expect(jobs[0]!.name).toBe('Hello');
      const sent = submit.mock.calls.map(([input]) => input as SubmitInput);
      expect(sent.map((s) => s.model)).toEqual(['music-ace', 'music-ace']);
      expect(sent[0]!.meta).toMatchObject({ commercial_use: true, logical_op: 'generate' });
      const done = await waitJob(server, key, jobs[0]!.id);
      expect(done.state).toBe('succeeded');
      expect(done.audio_url).toBe(`/v1/jobs/${jobs[0]!.id}/audio`);
      expect(done.has_thumb).toBe(true);
      const audio = await server.call(`/v1/jobs/${jobs[0]!.id}/audio`, { key });
      expect(audio.status).toBe(200);
      expect(audio.headers['content-type']).toMatch(/audio\/wav/);
      expect(String(audio.headers['content-disposition'])).toContain('Hello.wav');
      const stems = await server.call(`/v1/jobs/${jobs[0]!.id}/files/vocals.wav`, { key });
      expect(stems.status).toBe(200);
      await waitJob(server, key, jobs[1]!.id);
    } finally {
      submit.mockRestore();
    }
  }, 30_000);

  it('LeVo jobs are marked non-commercial; an instrumental drops the lyrics; a song can be the style reference', async () => {
    const first = await server.call('/v1/music', { key, method: 'POST', body: { engine: 'ace', prompt: 'lo-fi beat', instrumental: true, lyrics: 'ignored', variations: 1 } });
    expect(first.status).toBe(202);
    const ref = (first.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(ref.params).toMatchObject({ instrumental: true, lyrics: '' });
    // Not finished yet: the reference has to be a finished song.
    const early = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'chill', reference_job_id: ref.id, variations: 1 } });
    expect([202, 409]).toContain(early.status);
    await waitJob(server, key, ref.id);
    const submit = vi.spyOn(server.generators.jobs!, 'submit');
    try {
      const r = await server.call('/v1/music', { key, method: 'POST', body: { engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', reference_job_id: ref.id, seconds: 200, stems: true, variations: 1 } });
      expect(r.status).toBe(202);
      const job = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(job.params).toMatchObject({ engine: 'levo', commercial_use: false, reference: ref.id, seconds: 200, stems: true });
      expect(job.parent_id).toBe(ref.id);
      const sent = submit.mock.calls[0]![0] as SubmitInput;
      expect(sent.model).toBe('music-levo');
      expect(sent.meta).toMatchObject({ commercial_use: false });
    } finally {
      submit.mockRestore();
    }
  }, 30_000);

  it('sends the singer choices to the engine as style words and keeps them as separate parameters', async () => {
    // The dev stand-in worker swaps in its own spec, so look at what the server builds before that.
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const r = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'soul ballad', lyrics: '[Verse]\nla', voice_range: 'alto', voice_tone: ['husky', 'warm'], delivery: 'soft', harmony: 'harmonies', variations: 1 } });
      expect(r.status).toBe(202);
      const job = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(job.params).toMatchObject({ prompt: 'soul ballad', voice_range: 'alto', voice_tone: ['husky', 'warm'], delivery: 'soft', harmony: 'harmonies' });
      const built = spec.mock.calls[0]![2] as Record<string, unknown>;
      expect(built.prompt).toBe('soul ballad, alto voice, husky, warm, soft vocals, backing vocal harmonies');
      expect(built).not.toHaveProperty('voice_range');
      // ACE also gets them on their own, to put back after its planner rewrites the caption.
      expect(built.singer).toBe('alto voice, husky, warm, soft vocals, backing vocal harmonies');
      // An instrumental has no singer: the choices are ignored.
      const inst = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'lo-fi', instrumental: true, voice_range: 'bass', variations: 1 } });
      expect(inst.status).toBe(202);
      expect((spec.mock.calls[1]![2] as Record<string, unknown>).prompt).toBe('lo-fi');
    } finally {
      spec.mockRestore();
    }
  });

  it('sings a finished song again in a library voice, with the song\'s licence, and only in your own voices', async () => {
    const r = await server.call('/v1/music', { key, method: 'POST', body: { engine: 'levo', prompt: 'ballad', lyrics: '[Verse]\nla', variations: 1, name: 'Ballad' } });
    const song = (r.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
    const early = await server.call('/v1/music/voice', { key, method: 'POST', body: { job_id: song.id, voice: 'v0000aaaa' } });
    expect([202, 409]).toContain(early.status);
    await waitJob(server, key, song.id);
    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const swap = await server.call('/v1/music/voice', { key, method: 'POST', body: { job_id: song.id, voice: 'v0000aaaa', similarity: 0.5, pitch: -12, quality: 'fast' } });
      expect(swap.status).toBe(202);
      const job = (swap.json as { jobs: Record<string, any>[] }).jobs[0]!; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(job.params).toMatchObject({ engine: 'voice', source_job_id: song.id, singer_voice: 'v0000aaaa', singer_voice_name: 'Mine', similarity: 0.5, pitch: -12, quality: 'fast', commercial_use: false, prompt: 'ballad' });
      expect(job.parent_id).toBe(song.id);
      expect(job.name).toBe('Ballad (Mine)');
      const built = spec.mock.calls.find((c) => c[0] === 'music-voice')![2] as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      expect(String(built.song_path)).toMatch(/audio\.wav$/);
      expect(String(built.voice_path)).toMatch(/v0000aaaa\.wav$/);
      expect(built.vocals_path).toBeNull(); // the fake song has vocals.wav but no instrumental.wav: no stems
      expect((await waitJob(server, key, job.id)).state).toBe('succeeded');
    } finally {
      spec.mockRestore();
    }
    const bad = async (b: Record<string, unknown>, status = 422): Promise<string> => {
      const res = await server.call('/v1/music/voice', { key, method: 'POST', body: b });
      expect(res.status).toBe(status);
      return String((res.json as { error: { message: string } }).error.message);
    };
    expect(await bad({ job_id: song.id, voice: 'v0000bbbb' }, 404)).toMatch(/not in your voice library/);
    expect(await bad({ job_id: song.id, voice: 'af_heart' })).toMatch(/cloned voice/);
    expect(await bad({ job_id: song.id, voice: 'v0000aaaa', pitch: 13 })).toMatch(/pitch/);
    expect(await bad({ job_id: song.id, voice: 'v0000aaaa', quality: 'ultra' })).toMatch(/quality/);
    expect(await bad({ job_id: 'mus_nope', voice: 'v0000aaaa' }, 404)).toMatch(/Unknown song/);
  }, 30_000);

  it('singer_voice on a new song: when each take is done, the server sings it again in that voice', async () => {
    const r = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'pop', lyrics: '[Verse]\nla', singer_voice: 'v0000aaaa', voice_quality: 'fast', variations: 2, name: 'Pop' } });
    expect(r.status).toBe(202);
    const takes = (r.json as { jobs: Record<string, any>[] }).jobs; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(takes[0]!.params).toMatchObject({ singer_voice: 'v0000aaaa', singer_voice_name: 'Mine' });
    for (const take of takes) await waitJob(server, key, take.id);
    const children = async (id: string): Promise<Record<string, any>[]> => { // eslint-disable-line @typescript-eslint/no-explicit-any
      for (let i = 0; i < 50; i += 1) {
        const list = await server.call('/v1/jobs?kind=music&limit=200', { key });
        const jobs = ((list.json as { jobs?: Record<string, any>[]; data?: Record<string, any>[] }).jobs ?? (list.json as { data: Record<string, any>[] }).data ?? []).filter((j) => j.params?.engine === 'voice' && j.params?.source_job_id === id); // eslint-disable-line @typescript-eslint/no-explicit-any
        if (jobs.length) return jobs;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return [];
    };
    for (const take of takes) {
      const kids = await children(take.id);
      expect(kids).toHaveLength(1);
      expect(kids[0]!.params).toMatchObject({ singer_voice: 'v0000aaaa', quality: 'fast', source_job_id: take.id });
    }
    // Nothing left waiting for start-up to pick up, and chaining again does not start a second copy.
    expect(server.generators.jobs!.pendingFollowUps('music', 'voice_swap', 'voice_swap_job').map((j) => j.id)).not.toContain(takes[0]!.id);
    const before = (await children(takes[0]!.id)).length;
    server.generators.api!.chainVoiceSwap(server.generators.jobs!.get(takes[0]!.id)!);
    expect((await children(takes[0]!.id)).length).toBe(before);
    // An instrumental cannot be sung in a voice; someone else's voice is refused before anything is made.
    expect((await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'lo-fi', instrumental: true, singer_voice: 'v0000aaaa' } })).status).toBe(422);
    expect((await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'pop', singer_voice: 'v0000bbbb' } })).status).toBe(404);
  }, 30_000);

  it('refuses what the engines cannot do, naming the field', async () => {
    const bad = async (body: Record<string, unknown>): Promise<string> => {
      const r = await server.call('/v1/music', { key, method: 'POST', body });
      expect(r.status).toBe(422);
      return String((r.json as { error: { message: string } }).error.message);
    };
    expect(await bad({})).toMatch(/style of the song or write some lyrics/);
    expect(await bad({ engine: 'suno', prompt: 'pop' })).toMatch(/engine must be/);
    expect(await bad({ engine: 'levo', prompt: 'pop', lyrics: '[Verse]\nla', seconds: 300 })).toMatch(/Maximum length for LeVo 2 is 270/);
    expect(await bad({ engine: 'levo', prompt: 'pop' })).toMatch(/LeVo 2 needs lyrics/);
    expect(await bad({ prompt: 'pop', seconds: 5 })).toMatch(/seconds/);
    expect(await bad({ prompt: 'pop', key: 'H major' })).toMatch(/key must look like/);
    expect(await bad({ prompt: 'pop', time_signature: '5/4' })).toMatch(/time_signature/);
    expect(await bad({ prompt: 'pop', vocal: 'robot' })).toMatch(/vocal must be/);
    expect(await bad({ prompt: 'pop', weirdness: 2 })).toMatch(/weirdness/);
    expect(await bad({ prompt: 'pop', voice_range: 'countertenor' })).toMatch(/voice_range must be one of/);
    expect(await bad({ prompt: 'pop', voice_tone: ['raspy', 'warm', 'airy', 'deep'] })).toMatch(/up to 3/);
    expect(await bad({ prompt: 'pop', voice_tone: ['robotic'] })).toMatch(/voice_tone "robotic"/);
    expect(await bad({ prompt: 'pop', delivery: 'yodel' })).toMatch(/delivery must be one of/);
    expect(await bad({ prompt: 'x'.repeat(990), voice_range: 'tenor', lyrics: '[Verse]\nla' })).toMatch(/longer than 1000/);
    expect(await bad({ prompt: 'pop', variations: 5 })).toMatch(/variations/);
    expect(await bad({ prompt: 'pop', reference_audio: 'aGVsbG8gd29ybGQ=' })).toMatch(/reference_audio/);
    const missing = await server.call('/v1/music', { key, method: 'POST', body: { prompt: 'pop', reference_job_id: 'mus_nope' } });
    expect(missing.status).toBe(404);
    expect((await server.call('/v1/music', { key: noSound, method: 'POST', body: { prompt: 'pop' } })).status).toBe(403);
  });

  it('writing lyrics needs the llm scope as well', async () => {
    const r = await server.call('/v1/music/lyrics', { key, method: 'POST', body: { idea: 'rain' } });
    expect(r.status).toBe(403);
    expect(String((r.json as { error: { message: string } }).error.message)).toMatch(/llm scope/);
  });
});
