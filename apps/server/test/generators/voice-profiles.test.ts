import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { VOICE_GUIDE, computeVoiceRange, keyShift, midiToNote, voiceTypeOf, type RangeInput } from '@moonpie/shared';
import { Generators, swapVoiceSpec } from '../../src/generators/kinds.js';
import { VOICE_PROFILE_DEFAULTS, keepByDefault, rankedSinging, rankedSpeech, readiness, singerHints, type StoredSample } from '../../src/generators/voice-profiles.js';
import { speechSpec, type ResolvedVoice } from '../../src/generators/voices.js';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * Voice profiles (docs/VOICE-PROFILES.md): the range and key maths, how references are ranked, readiness, the speech
 * spec of a profile voice, and the routes end to end with stand-in workers (check_sample, finetune, the voice swap).
 */

const sample = (over: Partial<StoredSample>): StoredSample => ({
  id: 's00000000', kind: 'speech', task: 'read', keep: true, seconds: 6, sample_rate: 24000, transcript: 'hello', language: 'en', expected_text: null, wer: null,
  status: 'ready', quality: { score: 0.9, snr_db: 40, noise_db: -60, clipping: 0, peak_db: -3, loudness_db: -20, seconds: 6, voiced_seconds: 5, denoised: false, trimmed_seconds: 0, issues: [] },
  pitch: null, source: 'recording', created_at: 1, ...over,
});

describe('singing range and key', () => {
  const sung = (histogram: [number, number][], seconds = 20): RangeInput => ({ kind: 'singing', keep: true, seconds, pitch: { median_hz: 300, histogram } });
  const spoken = (histogram: [number, number][]): RangeInput => ({ kind: 'speech', keep: true, seconds: 10, pitch: { median_hz: 200, histogram } });

  it('measures lowest, highest and comfortable notes from the sung samples, ignoring cracks and stray notes', () => {
    const scale: [number, number][] = [[53, 0.6], [55, 1], [57, 1], [59, 1], [60, 2], [62, 3], [64, 3], [65, 2], [67, 1], [69, 0.5], [72, 0.3], [84, 0.4], [70, 0.1]];
    const range = computeVoiceRange([sung(scale)])!;
    expect(range).toMatchObject({ lowest_midi: 53, highest_midi: 72, lowest_note: 'F3', highest_note: 'C5', source: 'singing', estimated: false });
    // 84 (C6) is 12 semitones above the rest: a pitch-tracker octave error, not part of the range.
    expect(range.tessitura_low_midi).toBeGreaterThanOrEqual(57);
    expect(range.tessitura_high_midi).toBeLessThanOrEqual(67);
    expect(range.voice_type).toBe('alto');
    // Dropped samples do not count.
    expect(computeVoiceRange([{ ...sung(scale), keep: false }])).toBeNull();
  });

  it('guesses the range from speech alone, and lets a lower speaking voice extend a sung range', () => {
    const guess = computeVoiceRange([spoken([[46, 1], [48, 3], [50, 2]])])!;
    expect(guess).toMatchObject({ source: 'speech', estimated: true, lowest_midi: 43, highest_midi: 65, tessitura_low_midi: 48, tessitura_high_midi: 57, voice_type: 'baritone' });
    const both = computeVoiceRange([sung([[50, 1], [52, 2], [55, 3], [57, 2], [60, 1]]), spoken([[47, 1], [48, 2], [50, 1]])])!;
    expect(both).toMatchObject({ source: 'combined', lowest_midi: 47, highest_midi: 60, estimated: false });
  });

  it('names notes and voice types', () => {
    expect([midiToNote(60), midiToNote(57), midiToNote(45.4), midiToNote(70)]).toEqual(['C4', 'A3', 'A2', 'A#4']);
    expect([voiceTypeOf(49), voiceTypeOf(53), voiceTypeOf(57), voiceTypeOf(63), voiceTypeOf(69)]).toEqual(['bass', 'baritone', 'tenor', 'alto', 'soprano']);
  });

  it('moves a song into the range like the music-voice worker does (same spot values as its Python tests)', () => {
    const alto = { lowest_midi: 53, highest_midi: 72, center_midi: 62 };
    expect(keyShift({ low: 48, high: 55 }, alto, true)).toBe(12);
    expect(keyShift({ low: 48, high: 55 }, alto)).toBe(10);
    expect(keyShift({ low: 58, high: 66 }, alto)).toBe(0);
    expect(keyShift({ low: 65, high: 79 }, alto)).toBe(-10);
  });
});

describe('references and readiness', () => {
  it('ranks speech by quality and length, singing songs first, and drops unkept samples', () => {
    const list = [
      sample({ id: 'sa', seconds: 3 }),
      sample({ id: 'sb', seconds: 9 }),
      sample({ id: 'sc', seconds: 9, quality: { ...sample({}).quality!, score: 0.4 } }),
      sample({ id: 'sd', keep: false, seconds: 12 }),
      sample({ id: 'se', kind: 'singing', task: 'scale', seconds: 15 }),
      sample({ id: 'sf', kind: 'singing', task: 'verse', seconds: 15 }),
      sample({ id: 'sg', kind: 'singing', task: 'sustain', seconds: 5 }),
    ];
    expect(rankedSpeech(list).map((s) => s.id)).toEqual(['sb', 'sa', 'sc']);
    expect(rankedSinging(list).map((s) => s.id)).toEqual(['sf', 'sg', 'se']); // verse, held note, scale
    expect(keepByDefault({ ...sample({}).quality!, issues: [{ code: 'noisy', level: 'warn', message: '' }] })).toBe(true);
    expect(keepByDefault({ ...sample({}).quality!, issues: [{ code: 'clipping', level: 'bad', message: '' }] })).toBe(false);
  });

  it('says what the profile is good for and what would help', () => {
    const empty = readiness({ samples: [] }, VOICE_PROFILE_DEFAULTS, true);
    expect(empty).toMatchObject({ speech: 'none', singing: 'none', can_train: false });
    const speechOnly = readiness({ samples: [sample({ seconds: 30 })] }, VOICE_PROFILE_DEFAULTS, true);
    expect(speechOnly).toMatchObject({ speech: 'good', singing: 'from_speech', can_train: false });
    expect(speechOnly.advice.join(' ')).toMatch(/Sing the scale/);
    const full = readiness({ samples: [sample({ seconds: 40 }), sample({ kind: 'singing', seconds: 40 })] }, VOICE_PROFILE_DEFAULTS, true);
    expect(full).toMatchObject({ speech: 'good', singing: 'good', can_train: true });
    expect(full.advice.join(' ')).toMatch(/Train a voice model/);
    expect(readiness({ samples: [sample({ seconds: 40 }), sample({ kind: 'singing', seconds: 40 })] }, VOICE_PROFILE_DEFAULTS, false).can_train).toBe(false);
  });

  it('asks the song engine for a voice like the singer\'s when the request leaves it open', () => {
    expect(singerHints({ prompt: 'pop' }, 'alto')).toMatchObject({ voice_range: 'alto', vocal: 'female' });
    expect(singerHints({ prompt: 'pop', vocal: 'male', voice_range: 'tenor' }, 'alto')).toMatchObject({ voice_range: 'tenor', vocal: 'male' });
    expect(singerHints({ prompt: 'pop' }, 'baritone')).toMatchObject({ voice_range: 'baritone', vocal: 'male' });
    expect(singerHints({ prompt: 'pop' }, null)).toEqual({ prompt: 'pop' });
  });

  it('sends a profile\'s references to the speech engines (not to IndexTTS-2), and auto picks its preferred engine', () => {
    const profile: ResolvedVoice = { type: 'clone', id: 'v0123abcd', name: 'Ann', samplePath: '/v/v0123abcd.wav', references: [{ path: '/v/a.wav', text: 'hi' }, { path: '/v/b.wav', text: null }], preferredEngine: 'cosyvoice' };
    const auto = speechSpec({ input: 'Hello.', response_format: 'mp3' }, profile, 1);
    expect(auto.spec).toMatchObject({ engine: 'cosyvoice', sample: { path: '/v/v0123abcd.wav' }, references: profile.references });
    expect(auto.publicParams.references).toBe(2);
    expect(speechSpec({ input: 'Hello.', engine: 'chatterbox' }, profile, 1).spec).toMatchObject({ engine: 'chatterbox', references: profile.references });
    expect(speechSpec({ input: 'Hello.', engine: 'indextts' }, profile, 1).spec).not.toHaveProperty('references');
    expect(speechSpec({ input: 'Hello.' }, { ...profile, preferredEngine: undefined }, 1).spec.engine).toBe('chatterbox');
  });

  it('builds the convert spec of a profile voice: sung reference, styles, model and range', () => {
    const voice = { id: 'v1', name: 'A', samplePath: '/v/v1.sung.wav', from: 'singing' as const, stylePaths: ['/a', '/b'], checkpointPath: '/m.pth', range: { lowest_midi: 53, highest_midi: 72, center_midi: 62 } };
    expect(swapVoiceSpec(voice, { similarity: 0.7, pitch: 'auto', quality: 'high', keyMatch: 'song' })).toEqual({
      voice_path: '/v/v1.sung.wav', reference_kind: 'singing', style_paths: ['/a', '/b'], checkpoint_path: '/m.pth',
      singer_range: { lowest_midi: 53, highest_midi: 72, center_midi: 62 }, key_match: 'song',
    });
    // A manual pitch wins over the range; an old single-clip voice is speech.
    expect(swapVoiceSpec({ ...voice, from: undefined }, { similarity: 0.7, pitch: 3, quality: 'high' })).not.toHaveProperty('singer_range');
    expect(swapVoiceSpec({ id: 'v2', name: 'B', samplePath: '/v/v2.wav' }, { similarity: 0.7, pitch: 'auto', quality: 'high' })).toEqual({ voice_path: '/v/v2.wav', reference_kind: 'speech' });
  });
});

// ---- the routes, end to end --------------------------------------------------------------------------------------

function tone(seconds: number, rate: number, freq = 220): Buffer {
  const out = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < out.length / 2; n += 1) out.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * freq * n) / rate)), n * 2);
  return out;
}
function wav(pcm: Buffer, rate: number, marker = ''): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8, 'latin1');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'latin1');
  header.writeUInt32LE(pcm.length, 40);
  // A marker for the stand-in worker goes in the first samples (it reads the first 4 KB).
  const body = Buffer.from(pcm);
  if (marker) body.write(marker, 0, 'latin1');
  return Buffer.concat([header, body]);
}
const readRate = (file: string): number => readFileSync(file).readUInt32LE(24);

describe('voice profiles (/v1/audio/voices/{id}/samples, /profile, /train)', () => {
  let server: GenServer;
  let ann: string;
  let bob: string;
  const voicesDir = (): string => join(server.app.ctx.paths.outputs, 'avatar', 'voices');

  beforeAll(async () => {
    const song = fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    const swapper = fakeModel({ kind: 'music', eligible: [3, 1], vram_mb: 6500, files: [{ name: 'audio.wav', bytes: 9600 }, { name: 'vocals.wav', bytes: 9600 }, { name: 'instrumental.wav', bytes: 9600 }], duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
        'voice-cosyvoice': fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 6000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
        'music-ace': song,
        'music-voice': swapper,
      }),
      generators: { voices: { max_per_owner: 6, creates_per_hour: 20, profiles: { train_min_seconds: 10, max_samples: 8 } } },
    });
    ann = server.createKey({ name: 'ann', scopes: ['voice', 'sound'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['voice'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const add = (key: string, id: string, body: Record<string, unknown>) => server.call(`/v1/audio/voices/${id}/samples`, { key, method: 'POST', body });

  it('guides the recording session', async () => {
    const guide = await server.call('/v1/audio/voices/guide', { key: ann });
    expect(guide.status).toBe(200);
    expect(guide.json.steps.map((s: { id: string }) => s.id)).toEqual(VOICE_GUIDE.map((s) => s.id));
    expect(guide.json.limits).toMatchObject({ max_samples: 8, train_min_seconds: 10 });
  });

  it('makes a profile, checks each recording, builds the references and range, and keeps it private', async () => {
    const refused = await server.call('/v1/audio/voices/profiles', { key: ann, method: 'POST', body: { name: 'Ann' } });
    expect([refused.status, refused.json.error.param]).toEqual([422, 'consent']);
    const made = await server.call('/v1/audio/voices/profiles', { key: ann, method: 'POST', body: { name: 'Ann', consent: true, language: 'English' } });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    expect(made.json).toMatchObject({ name: 'Ann', samples: [], speech_seconds: 0, singing_seconds: 0, range: null, model: { state: 'none' }, readiness: { speech: 'none', singing: 'none' } });
    // Listed, with no single reference yet; it cannot speak until it has speech.
    const listed = (await server.call('/v1/audio/voices', { key: ann })).json.library.find((v: { id: string }) => v.id === id);
    expect(listed).toMatchObject({ type: 'clone', profile: { samples: 0, sings: false, model: 'none' } });
    expect(listed).not.toHaveProperty('sample_url');
    expect((await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hi.', voice: id } })).status).toBe(409);

    const audio = (seconds: number, rate = 22050, marker = '') => `data:audio/wav;base64,${wav(tone(seconds, rate), rate, marker).toString('base64')}`;
    const s1 = await add(ann, id, { audio: audio(6), kind: 'speech', task: 'read', expected_text: VOICE_GUIDE[0]!.text, source: 'recording' });
    expect(s1.status).toBe(201);
    expect(s1.json).toMatchObject({ kind: 'speech', task: 'read', keep: true, status: 'ready', transcript: 'fake transcript', wer: 0, source: 'recording', quality: { score: 0.9 } });
    const s2 = await add(ann, id, { audio: audio(5), kind: 'speech' });
    const sung1 = await add(ann, id, { audio: audio(8, 44100), kind: 'singing', task: 'scale' });
    const sung2 = await add(ann, id, { audio: audio(6, 44100), kind: 'singing', task: 'verse' });
    expect([s2.status, sung1.status, sung2.status]).toEqual([201, 201, 201]);
    // A recording that fails the checks is stored but not kept, with the reason.
    const clipped = await add(ann, id, { audio: audio(4, 22050, 'FAKE-BAD'), kind: 'speech' });
    expect(clipped.status).toBe(201);
    expect(clipped.json.keep).toBe(false);
    expect(clipped.json.warnings.join(' ')).toMatch(/Not kept: The recording is distorted/);
    // Junk and bad fields.
    expect((await add(ann, id, { audio: Buffer.from('not audio').toString('base64') })).json.error.param).toBe('audio');
    expect((await add(ann, id, { audio: audio(3), kind: 'humming' })).json.error.param).toBe('kind');
    expect((await add(ann, id, { audio: audio(3), task: 'legacy' })).json.error.param).toBe('task');

    const profile = (await server.call(`/v1/audio/voices/${id}/profile`, { key: ann })).json;
    expect(profile.samples).toHaveLength(5);
    expect(profile.speech_seconds).toBeCloseTo(11, 0);
    expect(profile.singing_seconds).toBeCloseTo(14, 0);
    expect(profile.references.singing).toEqual([sung2.json.id, sung1.json.id]); // a verse before a scale
    expect(profile.references.speech).not.toContain(clipped.json.id);
    expect(profile.range).toMatchObject({ source: 'combined', estimated: false, lowest_note: expect.any(String), voice_type: expect.any(String) });
    expect(profile.readiness).toMatchObject({ speech: 'basic', singing: 'basic', can_train: true });
    // The single references: speech at 24 kHz, singing at 44.1 kHz.
    expect(readRate(join(voicesDir(), `${id}.wav`))).toBe(24000);
    expect(readRate(join(voicesDir(), `${id}.sung.wav`))).toBe(44100);
    const played = await server.call(`/v1/audio/voices/${id}/samples/${sung1.json.id}/audio`, { key: ann });
    expect([played.status, played.headers['content-type']]).toEqual([200, 'audio/wav']);

    // Keep the clipped one anyway, then drop it again; delete one.
    expect((await server.call(`/v1/audio/voices/${id}/samples/${clipped.json.id}`, { key: ann, method: 'PATCH', body: { keep: true } })).json.keep).toBe(true);
    expect((await server.call(`/v1/audio/voices/${id}/samples/${clipped.json.id}`, { key: ann, method: 'PATCH', body: { keep: 'yes' } })).status).toBe(422);
    expect((await server.call(`/v1/audio/voices/${id}/samples/${clipped.json.id}`, { key: ann, method: 'DELETE' })).json).toEqual({ id: clipped.json.id, object: 'voice.sample', deleted: true });
    // Re-labelled as singing: converted to 44.1 kHz.
    const relabel = await server.call(`/v1/audio/voices/${id}/samples/${s2.json.id}`, { key: ann, method: 'PATCH', body: { kind: 'singing', task: 'sustain' } });
    expect(relabel.json).toMatchObject({ kind: 'singing', task: 'sustain' });
    expect(readRate(join(voicesDir(), id, 'samples', `${s2.json.id}.wav`))).toBe(44100);
    await server.call(`/v1/audio/voices/${id}/samples/${s2.json.id}`, { key: ann, method: 'PATCH', body: { kind: 'speech' } });

    // Bob sees none of it.
    for (const [method, path] of [['GET', '/profile'], ['POST', '/samples'], ['GET', `/samples/${s1.json.id}/audio`], ['PATCH', `/samples/${s1.json.id}`], ['DELETE', `/samples/${s1.json.id}`], ['POST', '/train']] as const) {
      const response = await server.call(`/v1/audio/voices/${id}${path}`, { key: bob, method, ...(method === 'GET' || method === 'DELETE' ? {} : { body: { audio: audio(3), keep: true } }) });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    const audit = server.app.ctx.audit.list({ limit: 100 }).entries.filter((entry: { target: string | null }) => entry.target === id).map((entry: { action: string }) => entry.action);
    expect(audit).toEqual(expect.arrayContaining(['voice.create', 'voice.sample.add', 'voice.sample.update', 'voice.sample.delete']));

    // Speaking: CosyVoice is installed, so auto speaks the profile with it, with every kept speech recording.
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello there.', voice: id, seed: 3 } });
    expect(spoken.status).toBe(200);
    const job = await waitJob(server, ann, String(spoken.headers['x-moonpie-job']));
    expect(job.params).toMatchObject({ voice: id, engine: 'cosyvoice', references: 2 });
  }, 90_000);

  it('turns a single-clip voice into a profile on its first new recording, keeping its clip', async () => {
    const old = await server.call('/v1/audio/voices', { key: ann, method: 'POST', body: { name: 'Old', consent: true, audio: wav(tone(8, 22050), 22050).toString('base64') } });
    expect(old.status).toBe(201);
    const before = await server.call(`/v1/audio/voices/${old.json.id}/profile`, { key: ann });
    expect(before.json.samples).toMatchObject([{ id: 'legacy', task: 'legacy', status: 'unchecked' }]);
    const added = await add(ann, old.json.id, { audio: wav(tone(5, 22050), 22050).toString('base64'), kind: 'speech' });
    expect(added.status).toBe(201);
    const after = (await server.call(`/v1/audio/voices/${old.json.id}/profile`, { key: ann })).json;
    expect(after.samples.map((s: { task: string }) => s.task)).toEqual(['legacy', 'free']);
    expect(after.samples[0].id).toMatch(/^s[0-9a-f]{8}$/);
  }, 30_000);

  it('trains a voice model and sings with the sung reference, the styles, the model and the range', async () => {
    const id = (await server.call('/v1/audio/voices', { key: ann })).json.library.find((v: { name: string }) => v.name === 'Ann').id as string;
    expect((await server.call(`/v1/audio/voices/${id}/train`, { key: ann, method: 'POST', body: { steps: 10 } })).json.error.param).toBe('steps');
    expect((await server.call(`/v1/audio/voices/${id}/train`, { key: ann, method: 'POST', body: { use: 'loud' } })).json.error.param).toBe('use');
    const started = await server.call(`/v1/audio/voices/${id}/train`, { key: ann, method: 'POST', body: { steps: 100 } });
    expect(started.status).toBe(202);
    expect(started.json.model.state).toBe('training');
    const done = await waitJob(server, ann, started.json.job_id);
    expect(done.state).toBe('succeeded');
    let model: Record<string, unknown> = {};
    for (let i = 0; i < 50 && model.state !== 'ready'; i += 1) {
      model = (await server.call(`/v1/audio/voices/${id}/profile`, { key: ann })).json.model;
      if (model.state !== 'ready') await new Promise((ok) => setTimeout(ok, 50));
    }
    expect(model).toMatchObject({ state: 'ready', stale: false, samples: 4, used_for: ['singing'] });
    expect(existsSync(join(voicesDir(), id, 'model', 'voice_model.pth'))).toBe(true);

    const spec = vi.spyOn(Generators.prototype as unknown as { spec: (...args: unknown[]) => Record<string, unknown> }, 'spec');
    try {
      const r = await server.call('/v1/music', { key: ann, method: 'POST', body: { prompt: 'pop', lyrics: '[Verse]\nla', singer_voice: id, voice_key_match: 'song', variations: 1 } });
      expect(r.status).toBe(202);
      const take = r.json.jobs[0];
      // The song is written for a voice like Ann's.
      const songSpec = spec.mock.calls.find((c) => c[0] === 'music-ace')![2] as Record<string, unknown>;
      expect(String(songSpec.prompt)).toMatch(/voice/);
      await waitJob(server, ann, take.id);
      let built: Record<string, unknown> | undefined;
      for (let i = 0; i < 50 && !built; i += 1) {
        built = spec.mock.calls.find((c) => c[0] === 'music-voice')?.[2] as Record<string, unknown> | undefined;
        if (!built) await new Promise((ok) => setTimeout(ok, 50));
      }
      expect(String(built!.voice_path)).toMatch(new RegExp(`${id}\\.sung\\.wav$`));
      expect(built).toMatchObject({ reference_kind: 'singing', key_match: 'song', singer_range: { lowest_midi: expect.any(Number), highest_midi: expect.any(Number), center_midi: expect.any(Number) } });
      expect((built!.style_paths as string[]).length).toBe(2);
      expect(String(built!.checkpoint_path)).toMatch(/model\/voice_model\.pth$/);
    } finally {
      spec.mockRestore();
    }
    // Forget the model.
    expect((await server.call(`/v1/audio/voices/${id}/model`, { key: ann, method: 'DELETE' })).json.deleted).toBe(true);
    expect((await server.call(`/v1/audio/voices/${id}/profile`, { key: ann })).json.model.state).toBe('none');
    // Deleting the voice removes its recordings and references.
    await server.call(`/v1/audio/voices/${id}`, { key: ann, method: 'DELETE' });
    expect(existsSync(join(voicesDir(), id))).toBe(false);
    expect(existsSync(join(voicesDir(), `${id}.sung.wav`))).toBe(false);
  }, 90_000);
});
