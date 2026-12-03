import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMOTION_PRESETS, parseSpeechMarkup } from '@moonpie/shared';
import { validate, type JsonSchema } from '../../src/generators/schema.js';
import { cleanMix, engineModel, speechSpec, type ResolvedVoice, type SpeechSpecOptions } from '../../src/generators/voices.js';
import { estimateSpeechParts } from '../../src/generators/kinds.js';
import type { SubmitInput } from '../../src/generators/jobs.js';
import { REPO, fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/**
 * The Voice studio: speech parameters (validated against the real voice worker's schema), the speech markup, and the
 * voice library under /v1/audio/voices (cloning, blends, ownership, limits, audit, the avatar's legacy routes).
 */

const manifest = JSON.parse(readFileSync(join(REPO, 'workers/voice/manifest.json'), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> };
const SPEECH_SCHEMA = manifest.ops.speech!.job_schema;
const builtin = (id: string): ResolvedVoice => ({ type: 'builtin', id, name: null });
const clone: ResolvedVoice = { type: 'clone', id: 'v0123abcd', name: 'Ann', samplePath: '/data/voices/v0123abcd.wav' };
const blend: ResolvedVoice = { type: 'blend', id: 'b0123abcd', name: 'Mix', mix: [{ voice: 'af_heart', weight: 0.7 }, { voice: 'bm_george', weight: 0.3 }], language: 'b' };
const build = (body: Record<string, unknown>, voice: ResolvedVoice | null = null, seed = 7, options: SpeechSpecOptions = {}) => speechSpec({ input: 'Hello there.', response_format: 'mp3', ...body }, voice, seed, options);
/** The spec as the worker would receive it: valid against its published schema, defaults filled in. */
const worker = (spec: Record<string, unknown>): Record<string, unknown> => validate(SPEECH_SCHEMA, spec) as Record<string, unknown>;

describe('speech parameters', () => {
  it('a plain OpenAI request is the old spec plus a seed, and valid for the worker', () => {
    const { spec, publicParams } = build({ voice: 'alloy', speed: 1.25, model: 'tts-1', instructions: 'calmly' }, builtin('alloy'));
    expect(spec).toEqual({ input: 'Hello there.', response_format: 'mp3', engine: 'kokoro', voice: 'alloy', speed: 1.25, seed: 7, model: 'tts-1', instructions: 'calmly' });
    expect(publicParams).toMatchObject({ input: 'Hello there.', voice: 'alloy', engine: 'kokoro', speed: 1.25, seed: 7 });
    expect(worker(spec)).toMatchObject({ exaggeration: 0.5, cfg: 0.5, sample_rate: 24000, segments: [] });
  });

  it('presets fill in what is not sent: every value on Chatterbox, only speed/pitch/tone/gain on Kokoro', () => {
    const excited = EMOTION_PRESETS.find((preset) => preset.id === 'excited')!.values;
    const cb = build({ engine: 'chatterbox', preset: 'excited', temperature: 0.5 }).spec;
    expect(cb).toMatchObject({ engine: 'chatterbox', exaggeration: excited.exaggeration, cfg: excited.cfg_weight, temperature: 0.5, speed: excited.speed, pitch: excited.pitch, tone: excited.tone, gain: excited.gain });
    const kk = build({ preset: 'excited' }, builtin('af_heart')).spec;
    expect(kk).toMatchObject({ engine: 'kokoro', speed: excited.speed, pitch: excited.pitch, tone: excited.tone, gain: excited.gain });
    expect(kk).not.toHaveProperty('exaggeration');
    expect(kk).not.toHaveProperty('cfg');
    worker(cb);
    worker(kk);
    for (const preset of EMOTION_PRESETS) worker(build({ engine: 'chatterbox', preset: preset.id }).spec);
  });

  it('a cloned voice picks Chatterbox and sends its sample; a blend picks Kokoro and sends its mix and language', () => {
    const c = build({ voice: 'v0123abcd', exaggeration: 0.9, cfg_weight: 0.3, top_p: 0.9, min_p: 0.1, repetition_penalty: 1.4 }, clone);
    expect(c.spec).toMatchObject({ engine: 'chatterbox', voice: 'af_heart', sample: { path: '/data/voices/v0123abcd.wav' }, exaggeration: 0.9, cfg: 0.3, top_p: 0.9, min_p: 0.1, repetition_penalty: 1.4 });
    expect(c.publicParams).toMatchObject({ voice: 'v0123abcd', voice_name: 'Ann', engine: 'chatterbox' });
    worker(c.spec);
    const b = build({ voice: 'b0123abcd' }, blend);
    expect(b.spec).toMatchObject({ engine: 'kokoro', voice: 'af_heart', mix: blend.mix, language: 'b' });
    worker(b.spec);
    // An ad hoc mix (no saved blend), with the OpenAI-style alias of a language.
    const m = build({ mix: [{ voice: 'af_heart', weight: 2 }, { voice: 'am_michael', weight: 2 }], language: 'en-gb' }, builtin('af_heart'));
    expect(m.spec).toMatchObject({ mix: [{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_michael', weight: 0.5 }], language: 'b' });
    worker(m.spec);
  });

  it('refuses what an engine cannot do, and values out of range, naming the field', () => {
    const cases: [Record<string, unknown>, ResolvedVoice | null, string][] = [
      [{ engine: 'kokoro' }, clone, 'engine'],
      [{ engine: 'chatterbox' }, blend, 'engine'],
      [{ engine: 'chatterbox', mix: [{ voice: 'af_heart', weight: 1 }] }, null, 'mix'],
      [{ engine: 'turbo' }, null, 'engine'],
      [{ preset: 'angry' }, null, 'preset'],
      [{ exaggeration: 2 }, null, 'exaggeration'],
      [{ cfg: -1 }, null, 'cfg'],
      [{ cfg_weight: 1.5 }, null, 'cfg_weight'],
      [{ temperature: 0 }, null, 'temperature'],
      [{ top_p: 0 }, null, 'top_p'],
      [{ gain: 3 }, null, 'gain'],
      [{ pitch: '2' }, null, 'pitch'],
      [{ loudness_lufs: -5 }, null, 'loudness_lufs'],
      [{ sample_rate: 11025 }, null, 'sample_rate'],
      [{ normalize: 'yes' }, null, 'normalize'],
      [{ pad_ms: 2000 }, null, 'pad_ms'],
      [{ language: 'de' }, null, 'language'],
      [{ mix: [{ voice: 'not a voice', weight: 1 }] }, null, 'mix'],
      [{ markup: 'no' }, null, 'markup'],
      [{ input: '[pause 1s]' }, null, 'input'],
    ];
    for (const [body, voice, param] of cases) {
      let thrown: unknown = null;
      try {
        build(body, voice);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(body)).toMatchObject({ status: 400, param });
    }
  });

  it('output controls pass through and stay valid for the worker', () => {
    const { spec } = build({ sample_rate: 48000, normalize: true, loudness_lufs: -14, trim_silence: true, pad_ms: 300 });
    expect(worker(spec)).toMatchObject({ sample_rate: 48000, normalize: true, loudness_lufs: -14, trim_silence: true, pad_ms: 300 });
  });

  it('turns the markup into segments: pauses, speed, emphasis on Kokoro English only', () => {
    const k = build({ input: 'Wait [pause 800ms] for *it*. [speed 0.8] Slowly now. [speed] Done.' }, builtin('af_heart'));
    expect(k.spec.input).toBe('Wait for it. Slowly now. Done.');
    expect(k.spec.segments).toEqual([
      { text: 'Wait', speed: 1, pause_ms: 800 },
      { text: 'for [it](2).', speed: 1, pause_ms: 0 },
      { text: 'Slowly now.', speed: 0.8, pause_ms: 0 },
      { text: 'Done.', speed: 1, pause_ms: 0 },
    ]);
    expect(k.publicParams.input).toBe('Wait [pause 800ms] for *it*. [speed 0.8] Slowly now. [speed] Done.');
    worker(k.spec);
    const c = build({ input: 'Say *this* [pause 1.5s] then [word](/wɜːd/).' }, clone);
    expect(c.spec.segments).toEqual([{ text: 'Say this', speed: 1, pause_ms: 1500 }, { text: 'then word.', speed: 1, pause_ms: 0 }]);
    // A Spanish voice: no stress marks.
    expect(build({ input: 'Hola *amigo*.' }, builtin('ef_dora')).spec.segments).toEqual([{ text: 'Hola amigo.', speed: 1, pause_ms: 0 }]);
    // Plain text has no segments; markup can be switched off.
    expect(build({ input: 'Plain words.' }).spec).not.toHaveProperty('segments');
    const off = build({ input: 'Keep [pause] as text.', markup: false });
    expect(off.spec).not.toHaveProperty('segments');
    expect(off.spec.input).toBe('Keep [pause] as text.');
  });

  it('cleans a blend mix: merged, normalised, 2 to 3 voices', () => {
    expect(cleanMix([{ voice: 'af_heart', weight: 1 }, { voice: 'af_heart', weight: 1 }, { voice: 'am_echo', weight: 2 }])).toEqual([{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_echo', weight: 0.5 }]);
    expect(() => cleanMix([{ voice: 'af_heart', weight: 1 }])).toThrow(/2 to 3/);
    expect(() => cleanMix(['af_heart', 'am_echo'])).toThrow();
    expect(() => cleanMix([{ voice: 'af_heart', weight: 1 }, { voice: 'am_echo', weight: 1 }, { voice: 'bf_emma', weight: 1 }, { voice: 'bm_lewis', weight: 1 }])).toThrow(/2 to 3/);
  });
});

describe('speech parameters: Chatterbox Multilingual, CosyVoice, IndexTTS-2', () => {
  const schemaOf = (worker: string): JsonSchema => (JSON.parse(readFileSync(join(REPO, `workers/${worker}/manifest.json`), 'utf8')) as { ops: Record<string, { job_schema: JsonSchema }> }).ops.speech!.job_schema;
  const cosy = (spec: Record<string, unknown>) => validate(schemaOf('voice-cosyvoice'), spec) as Record<string, unknown>;
  const index = (spec: Record<string, unknown>) => validate(schemaOf('voice-indextts'), spec) as Record<string, unknown>;
  const other: ResolvedVoice = { type: 'clone', id: 'v99999999', name: 'Angry me', samplePath: '/data/voices/v99999999.wav' };

  it('chatterbox_mtl: a language code, the Chatterbox dials, a clone; valid for the voice worker', () => {
    const { spec, publicParams } = build({ engine: 'chatterbox_mtl', language: 'de-DE', preset: 'dramatic' }, clone);
    expect(spec).toMatchObject({ engine: 'chatterbox_mtl', language_id: 'de', sample: { path: clone.samplePath }, exaggeration: 1.3, cfg: 0.3 });
    expect(publicParams).toMatchObject({ language: 'de', engine: 'chatterbox_mtl' });
    expect(worker(spec)).toMatchObject({ language_id: 'de', repetition_penalty: null });
    expect(worker(build({ engine: 'chatterbox_mtl', repetition_penalty: 2.2 }).spec).repetition_penalty).toBe(2.2);
    expect(() => build({ engine: 'chatterbox_mtl', language: 'xx' })).toThrow(expect.objectContaining({ param: 'language' }));
  });

  it('cosyvoice: an instruction (or the preset one), vocal tags kept, emphasis as <strong>; valid for its worker', () => {
    const made = build({ engine: 'cosyvoice', input: 'Well [laughter] that was *close*. [breath] Again?', instruct: 'Please speak very happily.' }, clone);
    expect(made.spec).toMatchObject({ engine: 'cosyvoice', instruct: 'Please speak very happily.', sample: { path: clone.samplePath }, voice: clone.id });
    expect(made.spec.segments).toEqual([{ text: 'Well [laughter] that was <strong>close</strong>. [breath] Again?', speed: 1, pause_ms: 0 }]);
    expect(made.spec.input).toBe('Well that was close. Again?');
    expect(made.warnings).toEqual([]);
    cosy(made.spec);
    const preset = build({ engine: 'cosyvoice', preset: 'excited' }, null).spec;
    expect(preset).toMatchObject({ instruct: '请非常开心地说一句话。', speed: 1.08, pitch: 1 });
    expect(preset).not.toHaveProperty('exaggeration');
    cosy(preset);
    expect(build({ engine: 'cosyvoice', preset: 'neutral' }).spec).not.toHaveProperty('instruct');
    // Other engines' controls are refused by name.
    expect(() => build({ engine: 'cosyvoice', emotion: { happy: 1 } })).toThrow(expect.objectContaining({ param: 'emotion' }));
    expect(() => build({ engine: 'chatterbox', instruct: 'x' })).toThrow(expect.objectContaining({ param: 'instruct' }));
    expect(() => build({ engine: 'cosyvoice', instruct: 'x'.repeat(301) })).toThrow(expect.objectContaining({ param: 'instruct' }));
    // Tags are only kept for CosyVoice.
    expect(build({ input: 'Hi [laughter] there.' }, builtin('af_heart')).warnings[0]).toMatch(/\[laughter\] is not a tag this engine knows/);
  });

  it('indextts: a clone is required; emotion vector, text or clip; its own sampling ranges; valid for its worker', () => {
    expect(() => build({ engine: 'indextts' }, builtin('af_heart'))).toThrow(expect.objectContaining({ param: 'voice' }));
    const made = build({ engine: 'indextts', emotion: { angry: 0.7, sad: 0, calm: 0.2 }, emotion_alpha: 0.8, repetition_penalty: 12, top_k: 20, num_beams: 2, temperature: 0.7, top_p: 0.9 }, clone);
    expect(made.spec).toMatchObject({ engine: 'indextts', emotion: { angry: 0.7, calm: 0.2 }, emotion_alpha: 0.8, repetition_penalty: 12, top_k: 20, num_beams: 2, sample: { path: clone.samplePath } });
    index(made.spec);
    const text = build({ engine: 'indextts', emotion_text: 'furious, about to shout', emotion_voice: other.id, emotion_random: true }, clone, 7, { emotionVoice: other });
    expect(text.spec).toMatchObject({ emotion_text: 'furious, about to shout', emotion_sample: { path: other.samplePath }, emotion_random: true });
    index(text.spec);
    expect(index(build({ engine: 'indextts', preset: 'excited' }, clone).spec)).toMatchObject({ emotion: { happy: 0.8, surprised: 0.3 }, repetition_penalty: null });
    for (const [body, param] of [[{ emotion: { joy: 1 } }, 'emotion'], [{ emotion: { happy: 2 } }, 'emotion'], [{ repetition_penalty: 25 }, 'repetition_penalty'], [{ top_k: 2.5 }, 'top_k'], [{ emotion_voice: 'v00000000' }, 'emotion_voice'], [{ exaggeration: 0.9, cfg_weight: 0.2 }, null]] as const) {
      if (param === null) {
        // Chatterbox dials are kept for the record only.
        expect(build({ engine: 'indextts', ...body }, clone).spec).not.toHaveProperty('exaggeration');
        continue;
      }
      expect(() => build({ engine: 'indextts', ...body }, clone), param).toThrow(expect.objectContaining({ param }));
    }
  });

  it('routes each engine to its pool model', () => {
    expect(engineModel('chatterbox_mtl', 'voice')).toBe('voice');
    expect(engineModel('cosyvoice', 'voice')).toBe('voice-cosyvoice');
    expect(engineModel('indextts', 'voice', { indextts: 'my-indextts' })).toBe('my-indextts');
  });
});

describe('speech markup parser', () => {
  it('pauses: default, units, clamping, leading pause, merged pauses', () => {
    expect(parseSpeechMarkup('[pause] Hi.').segments).toEqual([{ text: '', speed: 1, pause_ms: 500 }, { text: 'Hi.', speed: 1, pause_ms: 0 }]);
    expect(parseSpeechMarkup('A [pause 250] [break 1s] B').segments).toEqual([{ text: 'A', speed: 1, pause_ms: 1250 }, { text: 'B', speed: 1, pause_ms: 0 }]);
    const long = parseSpeechMarkup('A [pause 9s] B');
    expect(long.segments?.[0]?.pause_ms).toBe(5000);
    expect(long.warnings[0]).toMatch(/at most 5 s/);
  });

  it('speed: clamped, reset, and unknown tags are left out with a warning', () => {
    const parsed = parseSpeechMarkup('[speed 3x] Fast [speed 1] normal [laughs] end.');
    expect(parsed.segments).toEqual([{ text: 'Fast', speed: 2, pause_ms: 0 }, { text: 'normal end.', speed: 1, pause_ms: 0 }]);
    expect(parsed.plain).toBe('Fast normal end.');
    expect(parsed.warnings.join(' ')).toMatch(/speed is kept between 0.5 and 2.*\[laughs\] is not a tag/);
    expect(parseSpeechMarkup('No tags at all.')).toEqual({ plain: 'No tags at all.', segments: null, warnings: [] });
  });
});

// ---- the library, end to end ---------------------------------------------------------------------------------------

function tone(seconds: number, rate: number): Buffer {
  const out = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < out.length / 2; n += 1) out.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(n / 2000)) * n) / rate)), n * 2);
  return out;
}
function wav(pcm: Buffer, rate: number): Buffer {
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
  return Buffer.concat([header, pcm]);
}
function multipart(fields: Record<string, string>, file: { name: string; bytes: Buffer }): { body: Buffer; headers: Record<string, string> } {
  const boundary = '----voice-test';
  const parts = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n\r\n`), file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]));
  return { body: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
/** Speech with gaps: 2 s of tone, 2 s of silence, repeated; the clone pipeline removes the long silences. */
function gappy(rate: number, blocks: number): Buffer {
  return Buffer.concat(Array.from({ length: blocks }, () => [tone(2, rate), Buffer.alloc(rate * 2 * 2)]).flat());
}

describe('the voice library (/v1/audio/voices)', () => {
  let server: GenServer;
  let ann: string;
  let bob: string;
  let admin: string;
  const voicesDir = (): string => join(server.app.ctx.paths.outputs, 'avatar', 'voices');

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
        'voice-cosyvoice': fakeModel({ kind: 'voice', eligible: [1, 2], vram_mb: 6000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.1, args: ['--valid-media'], extra: { idle_ttl_s: 3 } }),
      }),
      generators: { voices: { max_per_owner: 4, creates_per_hour: 6 } },
    });
    ann = server.createKey({ name: 'ann', scopes: ['voice', 'avatar'] }).key;
    bob = server.createKey({ name: 'bob', scopes: ['voice'] }).key;
    admin = server.createKey({ name: 'root', scopes: ['admin', 'voice'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('clones from an upload: consent required, silences removed, too short refused, private to its owner, audited', async () => {
    const upload = (fields: Record<string, string>, pcm: Buffer, rate = 44100, key = ann) => server.call('/v1/audio/voices', { key, ...multipart(fields, { name: 'me.wav', bytes: wav(pcm, rate) }) });
    const noConsent = await upload({ name: 'Ann' }, tone(8, 44100));
    expect([noConsent.status, noConsent.json.error.param]).toEqual([422, 'consent']);
    // 3 blocks of 2 s speech + 2 s silence = 12 s in, about 6.5 s of speech kept.
    const made = await upload({ name: 'Ann', description: 'Me, reading', language: 'English', tags: 'me, Narration ,me', consent: 'true', source: 'recording' }, gappy(44100, 3));
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ id: expect.stringMatching(/^v[0-9a-f]{8}$/), type: 'clone', engine: 'chatterbox', name: 'Ann', description: 'Me, reading', language: 'English', tags: ['me', 'narration'], owner: 'you', source: 'recording', consent: { given: true, by: expect.stringMatching(/^key:/) } });
    expect(made.json.seconds).toBeGreaterThan(5.5);
    expect(made.json.seconds).toBeLessThan(8);
    expect(made.json.warnings[0]).toMatch(/10 to 20 s/);
    const sample = readFileSync(join(voicesDir(), `${made.json.id}.wav`));
    expect([sample.readUInt16LE(22), sample.readUInt32LE(24), sample.readUInt16LE(34)]).toEqual([1, 24000, 16]);
    // Too little speech once the silences are out.
    const short = await upload({ name: 'Short', consent: 'true' }, gappy(44100, 2).subarray(0, 44100 * 2 * 5));
    expect([short.status, short.json.error.param]).toEqual([422, 'audio']);
    expect(short.json.error.message).toMatch(/at least 5 s/);
    const junk = await server.call('/v1/audio/voices', { key: ann, body: { name: 'Junk', consent: true, audio: Buffer.from('not audio at all').toString('base64') } });
    expect([junk.status, junk.json.error.param]).toEqual([422, 'audio']);

    // JSON with a data URL works too.
    const json = await server.call('/v1/audio/voices', { key: ann, body: { name: 'Ann 2', consent: true, audio: `data:audio/wav;base64,${wav(tone(7, 22050), 22050).toString('base64')}` } });
    expect(json.status).toBe(201);
    expect(json.json.warnings).toHaveLength(1);

    // Privacy: Bob sees neither, cannot read, rename, play or delete them; the admin sees them as "other".
    const mine = await server.call('/v1/audio/voices', { key: ann });
    expect(mine.json.library.map((v: { id: string }) => v.id).sort()).toEqual([made.json.id, json.json.id].sort());
    expect(mine.json).toMatchObject({ limits: { max_voices: 4, creates_per_hour: 6, min_seconds: 5, max_seconds: 20 }, presets: expect.any(Array), params: expect.any(Array), languages: { a: 'English (US)' } });
    expect((await server.call('/v1/audio/voices', { key: bob })).json.library).toEqual([]);
    for (const [method, path] of [['GET', ''], ['PATCH', ''], ['DELETE', ''], ['GET', '/sample'], ['GET', '/preview']] as const) {
      const response = await server.call(`/v1/audio/voices/${made.json.id}${path}`, { key: bob, method, ...(method === 'PATCH' ? { body: { name: 'Mine now' } } : {}) });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
    expect((await server.call(`/v1/audio/voices/${made.json.id}`, { key: admin })).json.owner).toBe('other');
    // Speaking with somebody else's clone is a 404 too.
    expect((await server.call('/v1/audio/speech', { key: bob, body: { input: 'Hi.', voice: made.json.id } })).status).toBe(404);

    // Sample and preview of a clone are its WAV.
    const played = await server.call(`/v1/audio/voices/${made.json.id}/sample`, { key: ann });
    expect([played.status, played.headers['content-type']]).toEqual([200, 'audio/wav']);
    expect((await server.call(`/v1/audio/voices/${made.json.id}/preview`, { key: ann })).raw.equals(played.raw)).toBe(true);

    // Rename, describe, tag.
    const renamed = await server.call(`/v1/audio/voices/${made.json.id}`, { key: ann, method: 'PATCH', body: { name: 'Ann (studio)', tags: ['warm'] } });
    expect(renamed.json).toMatchObject({ name: 'Ann (studio)', tags: ['warm'], description: 'Me, reading' });
    expect((await server.call(`/v1/audio/voices/${made.json.id}`, { key: ann, method: 'PATCH', body: { name: '  ' } })).status).toBe(422);
    expect((await server.call(`/v1/audio/voices/${made.json.id}`, { key: ann, method: 'PATCH', body: { mix: [] } })).status).toBe(422);

    // Delete.
    expect((await server.call(`/v1/audio/voices/${json.json.id}`, { key: ann, method: 'DELETE' })).json).toEqual({ id: json.json.id, object: 'voice', deleted: true });
    expect(existsSync(join(voicesDir(), `${json.json.id}.wav`))).toBe(false);
    expect((await server.call(`/v1/audio/voices/${json.json.id}`, { key: ann, method: 'DELETE' })).status).toBe(404);
    const audit = server.app.ctx.audit.list({ limit: 50 }).entries.filter((entry: { action: string }) => entry.action.startsWith('voice.'));
    expect(audit.map((entry: { action: string; target: string | null }) => `${entry.action}:${entry.target}`)).toEqual(expect.arrayContaining([`voice.create:${made.json.id}`, `voice.create:${json.json.id}`, `voice.update:${made.json.id}`, `voice.delete:${json.json.id}`]));
  }, 60_000);

  it('speaks with a clone (Chatterbox chosen) and a blend (Kokoro), with the seed in a header', async () => {
    const list = (await server.call('/v1/audio/voices', { key: ann })).json;
    const cloned = list.library.find((v: { type: string }) => v.type === 'clone');
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello [pause 300ms] there.', voice: cloned.id, preset: 'dramatic', seed: 1234 } });
    expect(spoken.status).toBe(200);
    expect(spoken.headers['x-moonpie-seed']).toBe('1234');
    const job = await waitJob(server, ann, String(spoken.headers['x-moonpie-job']));
    expect(job.params).toMatchObject({ voice: cloned.id, voice_name: cloned.name, engine: 'chatterbox', preset: 'dramatic', seed: 1234, exaggeration: 1.3, cfg_weight: 0.3 });
    // A random seed when none is sent; different takes get different seeds.
    const a = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Take one.', voice: 'af_heart' } });
    const b = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Take one.', voice: 'af_heart' } });
    expect(a.headers['x-moonpie-seed']).toMatch(/^\d+$/);
    expect(a.headers['x-moonpie-seed']).not.toBe(b.headers['x-moonpie-seed']);

    const made = await server.call('/v1/audio/voices/blends', { key: ann, body: { name: 'Half and half', mix: [{ voice: 'af_heart', weight: 1 }, { voice: 'bm_george', weight: 1 }], language: 'en-gb', tags: ['blend'] } });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ id: expect.stringMatching(/^b[0-9a-f]{8}$/), type: 'blend', engine: 'kokoro', language: 'b', mix: [{ voice: 'af_heart', weight: 0.5 }, { voice: 'bm_george', weight: 0.5 }], preview_url: `/v1/audio/voices/${made.json.id}/preview` });
    expect((await server.call('/v1/audio/voices/blends', { key: ann, body: { name: 'One', mix: [{ voice: 'af_heart', weight: 1 }] } })).status).toBe(422);
    const blended = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Blended.', voice: made.json.id } });
    expect(blended.status).toBe(200);
    expect((await waitJob(server, ann, String(blended.headers['x-moonpie-job']))).params).toMatchObject({ engine: 'kokoro', voice: made.json.id, voice_name: 'Half and half' });
    expect((await server.call('/v1/audio/speech', { key: ann, body: { input: 'x', voice: made.json.id, engine: 'chatterbox' } })).status).toBe(400);
    // The preview of a blend and of a built-in voice: spoken once, then served from the cache.
    const preview = await server.call(`/v1/audio/voices/${made.json.id}/preview`, { key: ann });
    expect([preview.status, preview.headers['content-type']]).toEqual([200, 'audio/mpeg']);
    expect(existsSync(join(voicesDir(), 'previews'))).toBe(true);
    expect((await server.call('/v1/audio/voices/af_heart/preview', { key: ann })).status).toBe(200);
    expect((await server.call('/v1/audio/voices/xx_nobody/preview', { key: ann })).status).toBe(404);
    const reblend = await server.call(`/v1/audio/voices/${made.json.id}`, { key: ann, method: 'PATCH', body: { mix: [{ voice: 'af_heart', weight: 3 }, { voice: 'bm_george', weight: 1 }] } });
    expect(reblend.json.mix).toEqual([{ voice: 'af_heart', weight: 0.75 }, { voice: 'bm_george', weight: 0.25 }]);
  }, 60_000);

  it('routes CosyVoice to its own worker, says when IndexTTS-2 is not installed, and lists the engines', async () => {
    const list = (await server.call('/v1/audio/voices', { key: ann })).json;
    const engines = Object.fromEntries((list.engines as { id: string; available: boolean; model: string; commercial_use: string }[]).map((engine) => [engine.id, engine]));
    expect(engines.cosyvoice).toMatchObject({ available: true, model: 'voice-cosyvoice' });
    expect(engines.indextts).toMatchObject({ available: false, model: 'voice-indextts', commercial_use: 'no' });
    expect(engines.chatterbox_mtl).toMatchObject({ available: true, model: 'voice' });
    const cloned = (list.library as { id: string; type: string }[]).find((v) => v.type === 'clone')!;
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hello [breath] there.', voice: cloned.id, engine: 'cosyvoice', instruct: 'Please speak very happily.' } });
    expect(spoken.status).toBe(200);
    const job = await waitJob(server, ann, String(spoken.headers['x-moonpie-job']));
    expect(job.model).toBe('voice-cosyvoice');
    expect(job.params).toMatchObject({ engine: 'cosyvoice', instruct: 'Please speak very happily.' });
    const missing = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Hi.', voice: cloned.id, engine: 'indextts', emotion: { happy: 1 } } });
    expect([missing.status, missing.json.error.param]).toEqual([503, 'engine']);
    expect(missing.json.error.message).toMatch(/IndexTTS-2 is not installed/);
  }, 30_000);

  it('a clone from a finished speech job: the stretch is read and judged', async () => {
    const spoken = await server.call('/v1/audio/speech', { key: ann, body: { input: 'Some words to keep.', voice: 'af_heart' } });
    const id = String(spoken.headers['x-moonpie-job']);
    // The stand-in's speech is 3 s long: too short for a clone, and the answer says how much speech it found.
    const from = await server.call('/v1/audio/voices', { key: ann, body: { name: 'From a line', consent: true, from_job: { job_id: id, start: 0.5, end: 3 } } });
    expect([from.status, from.json.error?.param]).toEqual([422, 'audio']);
    expect(from.json.error.message).toMatch(/holds [0-9.]+ s of speech/);
    expect((await server.call('/v1/audio/voices', { key: bob, body: { name: 'Steal', consent: true, from_job: { job_id: id } } })).status).toBe(404);
    expect((await server.call('/v1/audio/voices', { key: ann, body: { name: 'Bad', consent: true, from_job: { job_id: id, start: 2, end: 1 } } })).status).toBe(422);
  }, 30_000);

  it('is the avatar voice store: legacy routes see clones (as {id, name}), not blends, and the reverse', async () => {
    const legacy = await server.call('/v1/avatars/voices', { key: ann, ...multipart({ name: 'Avatar made' }, { name: 'a.wav', bytes: wav(tone(5, 24000), 24000) }) });
    expect(legacy.status).toBe(200);
    expect(legacy.json).toEqual({ id: expect.stringMatching(/^v[0-9a-f]{8}$/), name: 'Avatar made' });
    const library = (await server.call('/v1/audio/voices', { key: ann })).json.library as { id: string; type: string; source?: string; consent?: unknown }[];
    expect(library.find((v) => v.id === legacy.json.id)).toMatchObject({ type: 'clone', source: 'upload', consent: null });
    const samples = (await server.call('/v1/avatars/voices', { key: ann })).json.samples as { id: string }[];
    expect(samples.every((row) => /^v/.test(row.id) && Object.keys(row).sort().join() === 'id,name')).toBe(true);
    expect(samples.map((row) => row.id)).toEqual(expect.arrayContaining(library.filter((v) => v.type === 'clone').map((v) => v.id)));
    expect((await server.call(`/v1/avatars/voices/${legacy.json.id}`, { key: ann, method: 'DELETE' })).json).toEqual({ ok: true });
    expect((await server.call(`/v1/audio/voices/${legacy.json.id}`, { key: ann })).status).toBe(404);
  }, 30_000);
  it('limits: voices per owner and new voices per hour', async () => {
    // Ann has a clone and a blend; the limit is 4.
    const blendOf = (name: string, key = ann) => server.call('/v1/audio/voices/blends', { key, body: { name, mix: [{ voice: 'af_heart', weight: 1 }, { voice: 'am_echo', weight: 1 }] } });
    expect((await blendOf('third')).status).toBe(201);
    expect((await blendOf('fourth')).status).toBe(201);
    const full = await blendOf('fifth');
    expect([full.status, full.json.error.code]).toEqual([409, 'conflict']);
    // Bob: 6 an hour (deleting does not give the hour back).
    for (let n = 0; n < 6; n += 1) {
      const made = await blendOf(`b${n}`, bob);
      expect(made.status).toBe(201);
      await server.call(`/v1/audio/voices/${made.json.id}`, { key: bob, method: 'DELETE' });
    }
    const limited = await blendOf('one too many', bob);
    expect([limited.status, limited.json.error.code]).toEqual([429, 'rate_limited']);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  }, 30_000);

});

describe('long Chatterbox speech shared across voice replicas', () => {
  it('estimates the parts the worker will cut: markup pieces, plain text in 400-character parts, pauses not counted', () => {
    expect(estimateSpeechParts({ input: 'Short.' })).toBe(1);
    expect(estimateSpeechParts({ input: 'x'.repeat(900), segments: [] })).toBe(3);
    expect(estimateSpeechParts({ input: 'a', segments: [{ text: 'One.' }, { text: '   ', pause_ms: 300 }, { text: 'Two.' }, { text: 'y'.repeat(401) }] })).toBe(4);
    expect(worker({ input: 'Hi.', split: true, help_dir: '/tmp/parts' })).toMatchObject({ split: true, help_dir: '/tmp/parts' });
    expect(worker({ input: 'Hi.' })).toMatchObject({ split: false, help_dir: null });
  });

  let server: GenServer;
  let key: string;
  const submitted: SubmitInput[] = [];

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        voice: fakeModel({ kind: 'voice', eligible: [1, 2, 3], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.3, args: ['--valid-media'], extra: { idle_ttl_s: 3, max_replicas: 3 } }),
      }),
    });
    key = server.createKey({ name: 'narrator', scopes: ['voice'] }).key;
    const jobs = server.generators.jobs!;
    const submit = jobs.submit.bind(jobs);
    jobs.submit = (input: SubmitInput) => {
      submitted.push(input);
      return submit(input);
    };
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  const helpersOf = (id: string): SubmitInput[] => submitted.filter((input) => input.meta?.helper_of === id);

  it('a long Chatterbox request gets up to two hidden helpers, which are cleaned up after it; short and Kokoro ones get none', async () => {
    const long = 'First line. [pause 200ms] Second line. [pause 200ms] Third line. [pause 200ms] Fourth line.';
    const spoken = await server.call('/v1/audio/speech', { key, body: { input: long, engine: 'chatterbox', seed: 5 } });
    expect(spoken.status).toBe(200);
    const id = String(spoken.headers['x-moonpie-job']);
    const helpers = helpersOf(id);
    expect(helpers).toHaveLength(2);
    for (const helper of helpers) expect(helper.meta).toMatchObject({ hidden: true, parent_id: id, logical_op: 'speech' });
    // The helpers' records go once they have stopped; the request's own job stays in the library.
    const jobs = server.generators.jobs!;
    const deadline = Date.now() + 15_000;
    while (helpers.some((helper) => jobs.get(helper.id) !== null) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(helpers.map((helper) => jobs.get(helper.id))).toEqual([null, null]);
    expect(jobs.get(id)?.state).toBe('succeeded');

    for (const body of [{ input: 'Just one line.', engine: 'chatterbox' }, { input: long, voice: 'af_heart' }]) {
      const other = await server.call('/v1/audio/speech', { key, body });
      expect(other.status).toBe(200);
      expect(helpersOf(String(other.headers['x-moonpie-job']))).toHaveLength(0);
    }
  }, 60_000);
});

describe('speech sharing with copies: several parts at once on one replica', () => {
  let server: GenServer;
  let key: string;
  const submitted: SubmitInput[] = [];

  beforeAll(async () => {
    server = await startGenServer({
      models: machineModels({
        // One replica with three job slots (pool.models.voice.copies: 3 gives the real worker that capacity).
        voice: fakeModel({ kind: 'voice', eligible: [1], vram_mb: 8000, files: [{ name: 'speech.mp3', bytes: 3000 }], duration_s: 0.3, args: ['--valid-media', '--capacity', '3'], extra: { idle_ttl_s: 3, max_replicas: 1, capacity: 3 } }),
      }),
    });
    key = server.createKey({ name: 'narrator', scopes: ['voice'] }).key;
    const jobs = server.generators.jobs!;
    const submit = jobs.submit.bind(jobs);
    jobs.submit = (input: SubmitInput) => {
      submitted.push(input);
      return submit(input);
    };
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('a long Chatterbox request gets helpers from the job slots of a single replica', async () => {
    const long = 'First line. [pause 200ms] Second line. [pause 200ms] Third line. [pause 200ms] Fourth line.';
    const spoken = await server.call('/v1/audio/speech', { key, body: { input: long, engine: 'chatterbox', seed: 5 } });
    expect(spoken.status).toBe(200);
    const id = String(spoken.headers['x-moonpie-job']);
    expect(submitted.filter((input) => input.meta?.helper_of === id)).toHaveLength(2);
  }, 60_000);
});
