/**
 * The Voice tab's library on the desktop: blending Kokoro voices, editing a saved voice and its details dialog
 * (the `studio.voiceBlend`, `studio.voiceUpdate` and `studio.voice` channels, main's calls against a fake server,
 * and the pure helpers of voice-library-model.ts).
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BuiltinVoice, VoiceLibraryEntry } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { VoiceBlendSchema, VoiceUpdateSchema } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService } from '../src/main/studio';
import {
  blendRequest,
  blendableVoices,
  canChange,
  consentFact,
  editDraftOf,
  mixRows,
  nextBlendVoice,
  normaliseMix,
  parseVoiceTags,
  sortLibrary,
  startingMix,
  updateRequest,
  validateBlend,
  validateEdit,
  voiceFacts,
} from '../src/renderer/screens/studio/voice-library-model';

const CLONE: VoiceLibraryEntry = {
  id: 'v0123abcd',
  type: 'clone',
  engine: 'chatterbox',
  name: 'Me',
  description: 'My own voice',
  language: 'English',
  tags: ['warm'],
  owner: 'you',
  created_at: 1_790_000_000,
  updated_at: 1_790_000_000,
  seconds: 12.4,
  source: 'recording',
  consent: { given: true, at: 1_790_000_000, by: 'max' },
  preview_url: '/v1/audio/voices/v0123abcd/preview',
};
const BLEND: VoiceLibraryEntry = {
  id: 'b0123abcd',
  type: 'blend',
  engine: 'kokoro',
  name: 'Mix',
  description: '',
  language: 'a',
  tags: [],
  owner: 'you',
  created_at: 1_790_000_000,
  updated_at: 1_790_100_000,
  mix: [
    { voice: 'af_heart', weight: 0.6 },
    { voice: 'am_michael', weight: 0.4 },
  ],
  preview_url: '/v1/audio/voices/b0123abcd/preview',
};
const BUILTINS: BuiltinVoice[] = [
  { object: 'voice', id: 'af_heart', name: 'Heart', language: 'English (US)', gender: 'female', type: 'builtin', engine: 'kokoro' },
  { object: 'voice', id: 'alloy', alias_of: 'af_heart' },
  { object: 'voice', id: 'af_bella', name: 'Bella', type: 'builtin', engine: 'kokoro' },
  { object: 'voice', id: 'am_michael', name: 'Michael', type: 'builtin', engine: 'kokoro' },
];

describe('voice library channels', () => {
  it('declares blend, update and details', () => {
    for (const ch of ['studio.voiceBlend', 'studio.voiceUpdate', 'studio.voice']) expect(isChannel(ch), ch).toBe(true);
    expect(api['studio.voice'].schema.safeParse({ id: 'b0123abcd' }).success).toBe(true);
    expect(api['studio.voice'].schema.safeParse({ id: '../etc' }).success).toBe(false);
    expect(api['studio.voice'].schema.safeParse({ id: 'af_heart' }).success).toBe(false);
  });

  it('checks a blend: 2 or 3 different Kokoro voices, a name, no unknown fields', () => {
    const ok = { name: 'Mix', mix: [{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_michael', weight: 0.5 }] };
    expect(VoiceBlendSchema.safeParse(ok).success).toBe(true);
    expect(VoiceBlendSchema.safeParse({ ...ok, language: 'b', tags: ['a', 'b'], description: 'x' }).success).toBe(true);
    expect(VoiceBlendSchema.safeParse({ ...ok, name: '  ' }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, mix: [ok.mix[0]] }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, mix: [ok.mix[0], ok.mix[0]] }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, mix: [...ok.mix, { voice: 'bf_emma', weight: 1 }, { voice: 'bm_george', weight: 1 }] }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, mix: [{ voice: 'v0123abcd', weight: 1 }, ok.mix[1]] }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, mix: [{ voice: 'af_heart', weight: 0 }, ok.mix[1]] }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, language: 'English' }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }).success).toBe(false);
    expect(VoiceBlendSchema.safeParse({ ...ok, owner: 'someone' }).success).toBe(false);
  });

  it('checks an edit: a library id, a mix only for a blend, a letter for a blend accent', () => {
    expect(VoiceUpdateSchema.safeParse({ id: 'v0123abcd', name: 'New' }).success).toBe(true);
    expect(VoiceUpdateSchema.safeParse({ id: 'v0123abcd', language: 'Welsh', tags: [] }).success).toBe(true);
    expect(VoiceUpdateSchema.safeParse({ id: 'v0123abcd', name: '' }).success).toBe(false);
    expect(VoiceUpdateSchema.safeParse({ id: 'af_heart', name: 'x' }).success).toBe(false);
    expect(VoiceUpdateSchema.safeParse({ id: 'v0123abcd', mix: BLEND.mix }).success).toBe(false);
    expect(VoiceUpdateSchema.safeParse({ id: 'b0123abcd', mix: BLEND.mix, language: 'b' }).success).toBe(true);
    expect(VoiceUpdateSchema.safeParse({ id: 'b0123abcd', language: 'British' }).success).toBe(false);
    expect(VoiceUpdateSchema.safeParse({ id: 'v0123abcd', owner: 'you' }).success).toBe(false);
  });
});

describe('voice library model', () => {
  it('normalises weights to shares that add up to 1', () => {
    expect(normaliseMix([{ voice: 'a', weight: 1 }, { voice: 'b', weight: 1 }, { voice: 'c', weight: 1 }])).toEqual([
      { voice: 'a', weight: 0.33 },
      { voice: 'b', weight: 0.33 },
      { voice: 'c', weight: 0.34 },
    ]);
    expect(normaliseMix([{ voice: 'a', weight: 0 }])).toEqual([]);
  });

  it('says what is wrong with a blend', () => {
    const two = [{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_michael', weight: 0.5 }];
    expect(validateBlend('Mix', two)).toBeNull();
    expect(validateBlend(' ', two)).toMatch(/name/);
    expect(validateBlend('Mix', [two[0]!])).toMatch(/two/);
    expect(validateBlend('Mix', [two[0]!, two[0]!])).toMatch(/different/);
    expect(validateBlend('Mix', [two[0]!, { voice: 'am_michael', weight: 0 }])).toMatch(/weight/);
  });

  it('starts a blend from two Kokoro voices and picks a free third', () => {
    const own = blendableVoices(BUILTINS);
    expect(own.map((v) => v.id)).toEqual(['af_heart', 'af_bella', 'am_michael']);
    expect(startingMix(own).map((p) => p.voice)).toEqual(['af_heart', 'am_michael']);
    expect(startingMix(own, BLEND)).toEqual(BLEND.mix);
    expect(nextBlendVoice(own, BLEND.mix!)).toBe('af_bella');
    expect(blendRequest({ name: ' Mix ', description: ' ', tags: 'warm, warm, calm', language: '', parts: [{ voice: 'af_heart', weight: 3 }, { voice: 'am_michael', weight: 1 }] })).toEqual({
      name: 'Mix',
      tags: ['warm', 'calm'],
      mix: [
        { voice: 'af_heart', weight: 0.75 },
        { voice: 'am_michael', weight: 0.25 },
      ],
      language: '',
    });
    expect(VoiceBlendSchema.safeParse(blendRequest({ name: 'Mix', description: '', tags: '', language: 'a', parts: startingMix(own) })).success).toBe(true);
  });

  it('sends only what changed when editing', () => {
    const d = editDraftOf(CLONE);
    expect(d).toEqual({ name: 'Me', description: 'My own voice', language: 'English', tags: 'warm' });
    expect(updateRequest(CLONE, d)).toBeNull();
    expect(updateRequest(CLONE, { ...d, name: ' Narrator ', tags: 'warm, story' })).toEqual({ id: 'v0123abcd', name: 'Narrator', tags: ['warm', 'story'] });
    expect(updateRequest(CLONE, { ...d, tags: 'WARM' })).toBeNull();
    expect(updateRequest(CLONE, { ...d, description: '' })).toEqual({ id: 'v0123abcd', description: '' });
    // A clone never sends a mix, even when parts are given.
    expect(updateRequest(CLONE, d, BLEND.mix)).toBeNull();
    const bd = editDraftOf(BLEND);
    expect(updateRequest(BLEND, bd, BLEND.mix)).toBeNull();
    // A three-voice blend as the server keeps it (3 decimals) is not sent back unchanged.
    const thirds = [{ voice: 'af_heart', weight: 0.333 }, { voice: 'am_michael', weight: 0.333 }, { voice: 'bf_emma', weight: 0.333 }];
    expect(updateRequest({ ...BLEND, mix: thirds }, bd, thirds)).toBeNull();
    const req = updateRequest(BLEND, bd, [{ voice: 'af_heart', weight: 1 }, { voice: 'am_michael', weight: 1 }]);
    expect(req).toEqual({ id: 'b0123abcd', mix: [{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_michael', weight: 0.5 }] });
    expect(VoiceUpdateSchema.safeParse(req).success).toBe(true);
    expect(validateEdit({ name: '', description: '' })).toMatch(/name/);
    expect(validateEdit({ name: 'x', description: 'y'.repeat(281) })).toMatch(/description/);
    expect(parseVoiceTags(Array.from({ length: 12 }, (_, i) => `t${i}`).join(','))).toHaveLength(8);
  });

  it('offers edit and delete only for own voices (or another user\'s, which only admins see)', () => {
    expect(canChange(CLONE)).toBe(true);
    expect(canChange({ owner: 'other' })).toBe(true);
    expect(canChange({ owner: 'shared' })).toBe(false);
    expect(sortLibrary([{ ...BLEND, owner: 'shared', name: 'A' }, { ...CLONE, name: 'Z' }, BLEND]).map((v) => v.name)).toEqual(['Mix', 'Z', 'A']);
  });

  it('lists the facts of a voice: engine, owner, consent, source', () => {
    const facts = voiceFacts(CLONE, {}, 'en-GB');
    const by = Object.fromEntries(facts.map((f) => [f.icon, f]));
    expect(by.type?.value).toBe('Cloned voice');
    expect(by.engine?.value).toMatch(/^Chatterbox/);
    expect(by.owner?.value).toBe('You');
    expect(by.consent).toMatchObject({ tone: 'ok' });
    expect(by.consent?.value).toMatch(/^Confirmed on .*2026.* by max$/);
    expect(by.source?.value).toMatch(/microphone/);
    expect(by.length?.value).toBe('12.4 s');
    expect(by.updated).toBeUndefined();
    expect(consentFact({ type: 'clone', consent: null })).toMatchObject({ tone: 'warn' });
    expect(consentFact({ type: 'blend' }).value).toMatch(/Not needed/);

    const b = Object.fromEntries(voiceFacts({ ...BLEND, owner: 'shared' }, { a: 'English (US)' }).map((f) => [f.icon, f]));
    expect(b.engine?.value).toMatch(/Kokoro/);
    expect(b.language?.value).toBe('English (US)');
    expect(b.owner?.value).toMatch(/Shared/);
    expect(b.updated).toBeDefined();
    expect(mixRows(BLEND.mix, BUILTINS)).toEqual([
      { voice: 'af_heart', label: 'Heart', percent: 60 },
      { voice: 'am_michael', label: 'Michael', percent: 40 },
    ]);
  });
});

/* ------------------------------------------------ against a fake server */

interface Seen {
  method: string;
  url: string;
  body: string;
  auth: string | undefined;
}
let server: Server;
let base = '';
const seen: Seen[] = [];

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = req.url ?? '';
    seen.push({ method: req.method ?? '', url, body, auth: req.headers.authorization });
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (url === '/v1/audio/voices/blends' && req.method === 'POST') return json(201, { ...BLEND, ...JSON.parse(body), id: 'b99999999' });
    if (url === '/v1/audio/voices/v0123abcd' && req.method === 'PATCH') return json(200, { ...CLONE, ...JSON.parse(body) });
    if (url === '/v1/audio/voices/v0123abcd' && req.method === 'GET') return json(200, CLONE);
    if (url === '/v1/audio/voices/vdeadbeef' && req.method === 'PATCH') return json(404, { error: { code: 'not_found', message: 'Unknown voice' } });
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

describe('StudioService voice library', () => {
  it('saves a blend as JSON with the key', async () => {
    seen.length = 0;
    const req = VoiceBlendSchema.parse({ name: 'Mix', tags: ['warm'], mix: BLEND.mix, language: 'a' });
    const made = await studio().voiceBlend(req);
    expect(made.id).toBe('b99999999');
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/audio/voices/blends', auth: 'Bearer mp_test_secret' });
    expect(JSON.parse(seen[0]!.body)).toEqual(req);
  });

  it('edits a voice with PATCH, the id in the path and not the body', async () => {
    seen.length = 0;
    const saved = await studio().voiceUpdate(VoiceUpdateSchema.parse({ id: 'v0123abcd', name: 'Narrator', tags: [] }));
    expect(saved.name).toBe('Narrator');
    expect(seen[0]).toMatchObject({ method: 'PATCH', url: '/v1/audio/voices/v0123abcd' });
    expect(JSON.parse(seen[0]!.body)).toEqual({ name: 'Narrator', tags: [] });
    // Somebody else's voice is, to a non-admin, a voice that does not exist: the server's answer comes through.
    await expect(studio().voiceUpdate(VoiceUpdateSchema.parse({ id: 'vdeadbeef', name: 'x' }))).rejects.toThrow(/Unknown voice/);
  });

  it('reads one voice for the details dialog', async () => {
    const v = await studio().voice('v0123abcd');
    expect(v).toMatchObject({ id: 'v0123abcd', engine: 'chatterbox', owner: 'you', consent: { given: true } });
  });

  it('refuses to blend or edit while the Studio is incognito, without calling the server', async () => {
    const s = studio();
    await s.setIncognito(true);
    seen.length = 0;
    await expect(s.voiceBlend(VoiceBlendSchema.parse({ name: 'Mix', mix: BLEND.mix }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.voiceUpdate(VoiceUpdateSchema.parse({ id: 'v0123abcd', name: 'x' }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    expect(seen).toEqual([]);
    // Reading a voice still works.
    expect((await s.voice('v0123abcd')).id).toBe('v0123abcd');
    await s.setIncognito(false);
  });
});
