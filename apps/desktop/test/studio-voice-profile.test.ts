/**
 * Voice profiles on the desktop: the channels' input checks, main's calls against a fake server (multipart for a
 * recording, PATCH/DELETE by sample id, train, the key never leaving main, incognito refusals), and the pure helpers
 * of voice-profile-model.ts.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { VOICE_GUIDE, type VoiceProfile, type VoiceSample } from '@moonpie/shared';
import { mediaApi, VoiceProfileCreateSchema, VoiceSampleAddSchema, VoiceSamplePatchSchema, VoiceTrainSchema } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService, sampleForm, voicePath } from '../src/main/studio';
import {
  guideProgress,
  guideSteps,
  hasRecordings,
  modelText,
  notePosition,
  profileLine,
  qualityText,
  qualityTone,
  rangeText,
  sampleLabel,
  sampleRequest,
  secondsText,
  sortSamples,
  takeLimit,
  trainBlockReason,
} from '../src/renderer/screens/studio/voice-profile-model';

const audio = { data: new Uint8Array([82, 73, 70, 70, 1, 2, 3]), mime: 'audio/wav', name: 'take.wav' };
const quality = { score: 0.9, snr_db: 40, noise_db: -60, clipping: 0, peak_db: -3, loudness_db: -20, seconds: 6, voiced_seconds: 5, denoised: false, trimmed_seconds: 0.3, issues: [] };
const SAMPLE: VoiceSample = { id: 's00000001', kind: 'speech', task: 'read', keep: true, seconds: 6.2, transcript: 'hello', language: 'en', expected_text: null, wer: 0, status: 'ready', quality, pitch: null, source: 'recording', created_at: 10, audio_url: '/x' };
const PROFILE: VoiceProfile = {
  id: 'v0123abcd',
  name: 'Me',
  samples: [SAMPLE],
  speech_seconds: 30,
  singing_seconds: 40,
  range: { lowest_midi: 59, highest_midi: 78, lowest_note: 'B3', highest_note: 'F#5', tessitura_low_midi: 60, tessitura_high_midi: 73, tessitura_low_note: 'C4', tessitura_high_note: 'C#5', center_midi: 66.5, voice_type: 'soprano', source: 'singing', estimated: false, singing_seconds: 40, speech_seconds: 30, histogram: [] },
  references: { speech: ['s00000001'], singing: [] },
  model: { state: 'none', job_id: null, trained_at: null, steps: null, audio_seconds: null, samples: null, stale: false, error: null, used_for: [] },
  readiness: { speech: 'good', singing: 'good', can_train: true, advice: [] },
  limits: { max_samples: 60, sample_max_seconds: 120, sample_min_seconds: 2, train_min_seconds: 60, reference_seconds: 20 },
};

describe('voice profile channels', () => {
  it('check their inputs', () => {
    expect(VoiceProfileCreateSchema.safeParse({ name: 'Me', consent: true }).success).toBe(true);
    expect(VoiceProfileCreateSchema.safeParse({ name: 'Me', consent: false }).success).toBe(false);
    expect(VoiceSampleAddSchema.safeParse({ id: 'v0123abcd', kind: 'singing', task: 'scale', audio }).success).toBe(true);
    expect(VoiceSampleAddSchema.safeParse({ id: 'b0123abcd', kind: 'speech', audio }).success).toBe(false); // a blend has no recordings
    expect(VoiceSampleAddSchema.safeParse({ id: 'v0123abcd', kind: 'humming', audio }).success).toBe(false);
    expect(VoiceSampleAddSchema.safeParse({ id: 'v0123abcd', kind: 'speech', task: 'legacy', audio }).success).toBe(false);
    expect(VoiceSampleAddSchema.safeParse({ id: 'v0123abcd', kind: 'speech', audio: { ...audio, name: '../x.wav' } }).success).toBe(false);
    expect(VoiceSamplePatchSchema.safeParse({ id: 'v0123abcd', sample: 's00000001', keep: false }).success).toBe(true);
    expect(VoiceSamplePatchSchema.safeParse({ id: 'v0123abcd', sample: 's00000001' }).success).toBe(false);
    expect(VoiceSamplePatchSchema.safeParse({ id: 'v0123abcd', sample: '../../etc', keep: true }).success).toBe(false);
    expect(VoiceTrainSchema.safeParse({ id: 'v0123abcd', steps: 'auto', use: 'singing' }).success).toBe(true);
    expect(VoiceTrainSchema.safeParse({ id: 'v0123abcd', steps: 10 }).success).toBe(false);
    expect(mediaApi['studio.voiceSampleAudio'].schema.safeParse({ id: 'v0123abcd', sample: 's0000000z' }).success).toBe(false);
    expect(mediaApi['studio.voiceProfile'].schema.safeParse({ id: 'v0123abcd' }).success).toBe(true);
  });

  it('build the multipart body and paths', async () => {
    const form = sampleForm(VoiceSampleAddSchema.parse({ id: 'v0123abcd', kind: 'speech', task: 'read', expected_text: 'The birch canoe.', source: 'recording', denoise: 'auto', audio }));
    expect([form.get('kind'), form.get('task'), form.get('expected_text'), form.get('source'), form.get('denoise')]).toEqual(['speech', 'read', 'The birch canoe.', 'recording', 'auto']);
    const file = form.get('file') as File;
    expect([file.name, file.size]).toEqual(['take.wav', 7]);
    expect(sampleForm(VoiceSampleAddSchema.parse({ id: 'v0123abcd', kind: 'singing', audio })).has('task')).toBe(false);
    expect(voicePath('v0123abcd', 'samples', 's00000001', 'audio')).toBe('/v1/audio/voices/v0123abcd/samples/s00000001/audio');
  });
});

interface Seen { method: string; url: string; body: string; auth: string | undefined; type: string | undefined }
let server: Server;
let base = '';
const seen: Seen[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('latin1');
    const url = req.url ?? '';
    seen.push({ method: req.method ?? '', url, body, auth: req.headers.authorization, type: req.headers['content-type'] });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url === '/v1/audio/voices/guide') return json(200, { steps: VOICE_GUIDE, limits: PROFILE.limits });
    if (url === '/v1/audio/voices/profiles' && req.method === 'POST') return json(201, { ...PROFILE, samples: [], name: JSON.parse(body).name });
    if (url === '/v1/audio/voices/v0123abcd/profile') return json(200, PROFILE);
    if (url === '/v1/audio/voices/v0123abcd/samples' && req.method === 'POST') return json(201, { ...SAMPLE, warnings: [] });
    if (url === '/v1/audio/voices/v0123abcd/samples/s00000001' && req.method === 'PATCH') return json(200, { ...SAMPLE, ...JSON.parse(body) });
    if (url === '/v1/audio/voices/v0123abcd/samples/s00000001' && req.method === 'DELETE') return json(200, { id: 's00000001', object: 'voice.sample', deleted: true });
    if (url === '/v1/audio/voices/v0123abcd/samples/s00000001/audio') return res.writeHead(200, { 'content-type': 'audio/wav' }).end(Buffer.from('RIFFdata'));
    if (url === '/v1/audio/voices/v0123abcd/train' && req.method === 'POST') return json(202, { job_id: 'voi_1', status: 'queued', voice: 'v0123abcd', model: { ...PROFILE.model, state: 'training' } });
    if (url === '/v1/audio/voices/v0123abcd/model' && req.method === 'DELETE') return json(200, { id: 'v0123abcd', object: 'voice.model', deleted: true });
    json(404, { error: { code: 'not_found', message: url } });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const a = server.address();
  base = `http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function studio(): StudioService {
  const ctx = { settings: { value: { activeServerId: 's1' } }, log: () => {}, emit: () => {} } as never;
  const servers = { auth: () => ({ url: base, apiKey: 'mp_test_secret' }) } as never;
  const media = new MediaService({ ctx, servers, envs: {} as never, sessions: () => [] });
  return new StudioService({ ctx, servers, media, window: () => null });
}

describe('StudioService voice profiles', () => {
  it('reads the guide and a profile, makes a profile, adds a recording as multipart', async () => {
    seen.length = 0;
    const s = studio();
    expect((await s.voiceGuide()).steps).toHaveLength(VOICE_GUIDE.length);
    expect((await s.voiceProfile('v0123abcd')).range?.voice_type).toBe('soprano');
    const made = await s.voiceProfileCreate(VoiceProfileCreateSchema.parse({ name: 'New', consent: true }));
    expect(made.name).toBe('New');
    const added = await s.voiceSampleAdd(VoiceSampleAddSchema.parse({ id: 'v0123abcd', kind: 'speech', task: 'read', expected_text: 'Hi.', audio }));
    expect(added).toMatchObject({ id: 's00000001', warnings: [] });
    const post = seen.find((x) => x.url === '/v1/audio/voices/v0123abcd/samples')!;
    expect(post.type).toMatch(/^multipart\/form-data; boundary=/);
    expect(post.body).toContain('name="kind"\r\n\r\nspeech');
    expect(post.body).toContain('name="expected_text"\r\n\r\nHi.');
    expect(seen.every((x) => x.auth === 'Bearer mp_test_secret')).toBe(true);
  });

  it('keeps, deletes and plays a recording; trains and forgets the model', async () => {
    seen.length = 0;
    const s = studio();
    expect((await s.voiceSampleUpdate(VoiceSamplePatchSchema.parse({ id: 'v0123abcd', sample: 's00000001', keep: false }))).keep).toBe(false);
    expect(JSON.parse(seen[0]!.body)).toEqual({ keep: false });
    expect(await s.voiceSampleRemove('v0123abcd', 's00000001')).toEqual({ id: 's00000001', deleted: true });
    const wav = await s.voiceSampleAudio('v0123abcd', 's00000001');
    expect([wav.mime, wav.data.byteLength]).toEqual(['audio/wav', 8]);
    const job = await s.voiceTrain(VoiceTrainSchema.parse({ id: 'v0123abcd', steps: 'auto' }));
    expect(job).toMatchObject({ job_id: 'voi_1', model: { state: 'training' } });
    expect(JSON.parse(seen.find((x) => x.url.endsWith('/train'))!.body)).toEqual({ steps: 'auto' });
    expect(await s.voiceModelRemove('v0123abcd')).toEqual({ id: 'v0123abcd', deleted: true });
  });

  it('refuses changes while the Studio is incognito, without calling the server; reading still works', async () => {
    const s = studio();
    await s.setIncognito(true);
    seen.length = 0;
    await expect(s.voiceProfileCreate(VoiceProfileCreateSchema.parse({ name: 'x', consent: true }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceSampleAdd(VoiceSampleAddSchema.parse({ id: 'v0123abcd', kind: 'speech', audio }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceSampleUpdate(VoiceSamplePatchSchema.parse({ id: 'v0123abcd', sample: 's00000001', keep: true }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceSampleRemove('v0123abcd', 's00000001')).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceTrain(VoiceTrainSchema.parse({ id: 'v0123abcd' }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceModelRemove('v0123abcd')).rejects.toMatchObject({ code: 'incognito_unavailable' });
    expect(seen.filter((x) => x.method !== 'GET')).toEqual([]);
    expect((await s.voiceProfile('v0123abcd')).id).toBe('v0123abcd');
    await s.setIncognito(false);
  });
});

describe('voice profile helpers', () => {
  it('label recordings and their checks', () => {
    expect(sampleLabel({ kind: 'singing', task: 'sustain', seconds: 5.24 })).toBe('Singing · held note · 5.2 s');
    expect(secondsText(75)).toBe('1 min 15 s');
    expect(qualityTone(SAMPLE)).toBe('ok');
    expect(qualityTone({ status: 'ready', quality: { ...quality, issues: [{ code: 'noisy', level: 'warn', message: '' }] } })).toBe('warn');
    expect(qualityTone({ status: 'ready', quality: { ...quality, issues: [{ code: 'clipping', level: 'bad', message: '' }] } })).toBe('bad');
    expect(qualityTone({ status: 'unchecked', quality: null })).toBe('unchecked');
    expect(qualityText(SAMPLE)).toBe('quality 90%');
    expect(hasRecordings({ type: 'clone', owner: 'you' })).toBe(true);
    expect(hasRecordings({ type: 'blend', owner: 'you' })).toBe(false);
    expect(sortSamples([{ ...SAMPLE, id: 'b', kind: 'singing', created_at: 1 }, { ...SAMPLE, id: 'a', created_at: 5 }]).map((x) => x.id)).toEqual(['a', 'b']);
  });

  it('put the range, the model and the list line in words', () => {
    expect(rangeText(PROFILE.range)).toBe('B3 to F#5, comfortable C4 to C#5 · soprano');
    expect(rangeText({ ...PROFILE.range!, estimated: true, source: 'speech' })).toMatch(/estimated from your speaking voice/);
    expect(rangeText(null)).toMatch(/Not measured/);
    expect(notePosition(36)).toBe(0);
    expect(notePosition(96)).toBe(1);
    expect(modelText({ state: 'ready', steps: 130, audio_seconds: 150, stale: true, error: null, samples: 13 })).toMatch(/13 recordings \(2 min 30 s\), 130 steps.*train again/);
    expect(modelText({ state: 'failed', steps: null, audio_seconds: null, stale: false, error: 'OOM', samples: null })).toBe('The last training failed: OOM.');
    expect(profileLine({ kept: 6, range: { lowest_note: 'B3', highest_note: 'F#5', tessitura_low_note: 'C4', tessitura_high_note: 'C#5', voice_type: 'soprano', estimated: false }, model: 'ready' })).toBe('profile · 6 recordings · B3–F#5 · voice model');
  });

  it('say why training is off', () => {
    expect(trainBlockReason(PROFILE, false)).toBeNull();
    expect(trainBlockReason(PROFILE, true)).toMatch(/incognito/);
    expect(trainBlockReason({ ...PROFILE, model: { ...PROFILE.model, state: 'training' } }, false)).toMatch(/already running/);
    expect(trainBlockReason({ ...PROFILE, speech_seconds: 10, singing_seconds: 5, readiness: { ...PROFILE.readiness, can_train: false } }, false)).toBe('Training needs 60 s of kept recordings (now 15 s).');
    expect(trainBlockReason({ ...PROFILE, readiness: { ...PROFILE.readiness, can_train: false } }, false)).toMatch(/cannot train/);
  });

  it('walk the guided session and build each take', () => {
    const speechOnly = guideSteps(VOICE_GUIDE, false);
    expect(speechOnly.every((s) => s.kind === 'speech')).toBe(true);
    expect(guideSteps(VOICE_GUIDE, true)).toHaveLength(VOICE_GUIDE.length);
    const p = guideProgress(speechOnly, new Set([speechOnly[0]!.id]));
    expect(p).toMatchObject({ done: 1, total: speechOnly.length });
    expect(p.requiredLeft).toBe(speechOnly.filter((s) => !s.optional).length - 1);
    const read = VOICE_GUIDE.find((s) => s.task === 'read')!;
    expect(sampleRequest('v0123abcd', audio, { step: read, source: 'recording' })).toEqual({ id: 'v0123abcd', kind: 'speech', task: 'read', source: 'recording', audio, expected_text: read.text });
    const scale = VOICE_GUIDE.find((s) => s.task === 'scale')!;
    expect(sampleRequest('v0123abcd', audio, { step: scale, source: 'recording' })).toMatchObject({ kind: 'singing', task: 'scale' });
    expect(sampleRequest('v0123abcd', audio, { kind: 'singing', source: 'upload' })).toMatchObject({ kind: 'singing', task: 'upload', source: 'upload' });
    for (const step of VOICE_GUIDE) expect(VoiceSampleAddSchema.safeParse(sampleRequest('v0123abcd', audio, { step, source: 'recording' })).success).toBe(true);
    expect(takeLimit({ seconds: 5 })).toBe(15);
    expect(takeLimit({ seconds: 30 })).toBe(75);
    expect(takeLimit(null)).toBe(75);
  });
});
