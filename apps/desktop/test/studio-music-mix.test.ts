/**
 * The song stem mixer on the desktop: the channels' input checks, main's calls against a fake server (GET, PUT,
 * DELETE, render; the key never leaving main; incognito refusals), and the preview values of music-mixer-model.ts.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defaultMix, type MusicMixView } from '@moonpie/shared';
import { mediaApi, MusicMixRenderSchema, MusicMixSaveSchema, MusicMixSchema } from '../src/shared/media';
import { MediaService } from '../src/main/media';
import { StudioService, musicMixPath } from '../src/main/studio';
import { applyMixPreset as applyPreset, formatDb, nodeValues, presetOf, sameMix, setStem } from '@moonpie/ui/studio';

const MIX = defaultMix(['vocals', 'instrumental']);
const VIEW = { job_id: 'mus_abcdefgh', source_job_id: 'mus_abcdefgh', stems: [], original_url: '/x', mix: MIX, saved: false, renders: [], presets: [], bands: {}, limits: {}, needs: null } as unknown as MusicMixView;

describe('stem mixer channels', () => {
  it('check their inputs against the server\'s ranges', () => {
    expect(MusicMixSchema.safeParse(MIX).success).toBe(true);
    expect(MusicMixSchema.safeParse({ ...MIX, master_db: 9 }).success).toBe(false);
    expect(MusicMixSchema.safeParse({ ...MIX, stems: { drums2: MIX.stems.vocals } }).success).toBe(false);
    expect(MusicMixSchema.safeParse(setStem(MIX, 'vocals', { gain_db: 40 })).success).toBe(false);
    expect(MusicMixSchema.safeParse(setStem(MIX, 'vocals', { eq: { high_db: -13 } })).success).toBe(false);
    expect(MusicMixSaveSchema.safeParse({ id: 'mus_abcdefgh', mix: MIX }).success).toBe(true);
    expect(MusicMixSaveSchema.safeParse({ id: '../../etc', mix: MIX }).success).toBe(false);
    expect(MusicMixRenderSchema.safeParse({ id: 'mus_abcdefgh' }).success).toBe(true);
    expect(MusicMixRenderSchema.safeParse({ id: 'mus_abcdefgh', name: '' }).success).toBe(false);
    expect(mediaApi['studio.musicMix'].schema.safeParse({ id: 'mus_abcdefgh' }).success).toBe(true);
    expect(musicMixPath('mus_a b')).toBe('/v1/music/mus_a%20b/mix');
    expect(musicMixPath('mus_x', 'render')).toBe('/v1/music/mus_x/mix/render');
  });
});

interface Seen { method: string; url: string; body: string; auth: string | undefined }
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
    if (url === '/v1/music/mus_abcdefgh/mix' && req.method === 'GET') return json(200, VIEW);
    if (url === '/v1/music/mus_abcdefgh/mix' && req.method === 'PUT') return json(200, { ...VIEW, mix: JSON.parse(body).mix, saved: true });
    if (url === '/v1/music/mus_abcdefgh/mix' && req.method === 'DELETE') return json(200, VIEW);
    if (url === '/v1/music/mus_abcdefgh/mix/render' && req.method === 'POST') return json(202, { id: 'mus_take0001', object: 'job', state: 'queued', jobs: [{ id: 'mus_take0001', kind: 'music', state: 'queued' }] });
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

describe('StudioService stem mixer', () => {
  it('reads, saves, resets and renders a mix', async () => {
    seen.length = 0;
    const s = studio();
    expect((await s.musicMix('mus_abcdefgh')).source_job_id).toBe('mus_abcdefgh');
    const louder = setStem(MIX, 'vocals', { gain_db: 3 });
    expect((await s.musicMixSave(MusicMixSaveSchema.parse({ id: 'mus_abcdefgh', mix: louder }))).saved).toBe(true);
    expect(JSON.parse(seen.find((x) => x.method === 'PUT')!.body)).toEqual({ mix: louder });
    expect((await s.musicMixReset('mus_abcdefgh')).saved).toBe(false);
    const made = await s.musicMixRender(MusicMixRenderSchema.parse({ id: 'mus_abcdefgh', mix: louder, name: 'River (mix)' }));
    expect(made.jobs?.[0]?.id).toBe('mus_take0001');
    expect(JSON.parse(seen.find((x) => x.url.endsWith('/render'))!.body)).toEqual({ mix: louder, name: 'River (mix)' });
    expect(seen.every((x) => x.auth === 'Bearer mp_test_secret')).toBe(true);
  });

  it('refuses changes while the Studio is incognito; reading still works', async () => {
    const s = studio();
    await s.setIncognito(true);
    seen.length = 0;
    await expect(s.musicMixSave(MusicMixSaveSchema.parse({ id: 'mus_abcdefgh', mix: MIX }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.musicMixReset('mus_abcdefgh')).rejects.toMatchObject({ code: 'incognito_unavailable' });
    await expect(s.musicMixRender(MusicMixRenderSchema.parse({ id: 'mus_abcdefgh' }))).rejects.toMatchObject({ code: 'incognito_unavailable' });
    expect(seen.filter((x) => x.method !== 'GET')).toEqual([]);
    expect((await s.musicMix('mus_abcdefgh')).job_id).toBe('mus_abcdefgh');
    await s.setIncognito(false);
  });
});

describe('stem mixer preview values', () => {
  it('match the server\'s chain: level, bands, balance, mute and solo; presets', () => {
    const mix = setStem(MIX, 'vocals', { gain_db: 6, pan: -0.5, eq: { low_db: -4 } });
    expect(nodeValues(mix, 'vocals')).toMatchObject({ low: -4, left: 1, right: 0.5 });
    expect(nodeValues(mix, 'vocals').gain).toBeCloseTo(1.995, 2);
    expect(nodeValues(setStem(mix, 'vocals', { solo: true }), 'instrumental').gain).toBe(0);
    expect(nodeValues(setStem(mix, 'instrumental', { mute: true }), 'instrumental').gain).toBe(0);
    const air = applyPreset(MIX, 'vocals', 'air');
    expect([presetOf(air.stems.vocals), presetOf(MIX.stems.vocals)]).toEqual(['air', 'flat']);
    expect([formatDb(0), formatDb(-3)]).toEqual(['0 dB', '−3 dB']);
    expect(sameMix(MIX, defaultMix(['vocals', 'instrumental']))).toBe(true);
  });
});
