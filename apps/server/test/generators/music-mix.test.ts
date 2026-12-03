import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MIX_PRESETS, MixError, audibleStems, cleanMusicMix, defaultMix, isNeutralMix, panGains } from '@moonpie/shared';
import { mixGraph, stemFilter } from '../../src/generators/music-mix.js';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

/** The stem mixer (docs/MUSIC-MIXER.md): settings, the ffmpeg graph, and the routes end to end with a real render. */

describe('mix settings and graph', () => {
  it('validates a mix against the song\'s stems, naming the field', () => {
    const mix = cleanMusicMix({ stems: { vocals: { gain_db: 3, pan: -0.25, eq: { mid_db: 3 } } }, master_db: -2 }, ['vocals', 'instrumental']);
    expect(mix.stems.vocals).toEqual({ gain_db: 3, mute: false, solo: false, pan: -0.25, eq: { low_db: 0, mid_db: 3, high_db: 0 } });
    expect(mix.stems.instrumental).toEqual(defaultMix(['instrumental']).stems.instrumental);
    expect(mix).toMatchObject({ master_db: -2, limiter: true });
    const bad = (input: unknown): string => {
      try {
        cleanMusicMix(input, ['vocals', 'instrumental']);
      } catch (error) {
        return (error as MixError).param;
      }
      return 'none';
    };
    expect(bad({ stems: { drums: {} } })).toBe('mix.stems.drums');
    expect(bad({ stems: { vocals: { gain_db: 40 } } })).toBe('mix.stems.vocals.gain_db');
    expect(bad({ stems: { vocals: { eq: { high_db: -13 } } } })).toBe('mix.stems.vocals.eq.high_db');
    expect(bad({ stems: { vocals: { mute: 'yes' } } })).toBe('mix.stems.vocals.mute');
    expect(bad({ master_db: 10 })).toBe('mix.master_db');
    expect(bad([])).toBe('mix');
  });

  it('balance, solo and mute work like a mixing desk', () => {
    expect([panGains(0), panGains(1), panGains(-0.5)]).toEqual([[1, 1], [0, 1], [1, 0.5]]);
    const mix = defaultMix(['vocals', 'instrumental', 'drums']);
    expect(audibleStems(mix)).toEqual(['vocals', 'instrumental', 'drums']);
    mix.stems.drums!.mute = true;
    expect(audibleStems(mix)).toEqual(['vocals', 'instrumental']);
    mix.stems.vocals!.solo = true;
    expect(audibleStems(mix)).toEqual(['vocals']);
    expect(isNeutralMix(defaultMix(['vocals']))).toBe(true);
    expect(MIX_PRESETS.map((p) => p.id)).toEqual(expect.arrayContaining(['presence', 'demud', 'air']));
  });

  it('builds the ffmpeg graph with the browser preview\'s bands and balance', () => {
    const mix = cleanMusicMix({ stems: { vocals: { gain_db: 2.5, pan: 0.5, eq: { low_db: -4, mid_db: 3, high_db: 1.5 } }, instrumental: { mute: true } }, master_db: -1 }, ['vocals', 'instrumental']);
    expect(stemFilter(0, mix.stems.vocals, 48000)).toBe('[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo,aresample=48000,volume=2.5dB,lowshelf=f=200:g=-4,equalizer=f=1500:t=q:w=0.9:g=3,highshelf=f=6000:g=1.5,pan=stereo|c0=0.5000*c0|c1=1.0000*c1');
    const { graph, outputs } = mixGraph(mix, ['vocals', 'instrumental'], 48000);
    expect(outputs).toEqual([{ label: 'mix', name: 'audio.wav' }, { label: 'o0', name: 'vocals.wav' }]);
    expect(graph).toContain('[m0]anull,volume=-1dB,alimiter=limit=0.891');
    const two = mixGraph(defaultMix(['vocals', 'instrumental']), ['vocals', 'instrumental'], 44100);
    expect(two.graph).toContain('[m0][m1]amix=inputs=2:normalize=0');
    expect(mixGraph({ ...defaultMix(['vocals']), limiter: false }, ['vocals'], 44100).graph).not.toContain('alimiter');
  });
});

describe('the song mixer (/v1/music/{id}/mix)', () => {
  let server: GenServer;
  let key: string;
  let other: string;

  beforeAll(async () => {
    const song = (files: string[]) => fakeModel({ kind: 'music', eligible: [1, 2], vram_mb: 20000, files: files.map((name) => ({ name, bytes: 9600 })), duration_s: 0.2, args: ['--valid-media'] });
    server = await startGenServer({ models: machineModels({ 'music-ace': song(['audio.wav']), 'music-levo': song(['audio.wav', 'vocals.wav', 'instrumental.wav']) }) });
    key = server.createKey({ name: 'music', scopes: ['sound'] }).key;
    other = server.createKey({ name: 'someone', scopes: ['sound'] }).key;
  }, 60_000);
  afterAll(async () => server?.close());

  const make = async (engine: string): Promise<string> => {
    const r = await server.call('/v1/music', { key, method: 'POST', body: { engine, prompt: 'folk', lyrics: '[Verse]\nla la', variations: 1, name: 'River', ...(engine === 'levo' ? { license_ack: true } : {}) } });
    expect(r.status).toBe(202);
    const id = r.json.jobs[0].id as string;
    expect((await waitJob(server, key, id)).state).toBe('succeeded');
    return id;
  };

  it('shows the stems and saved settings, saves, resets, and renders a new take', async () => {
    const id = await make('levo');
    const view = await server.call(`/v1/music/${id}/mix`, { key });
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ job_id: id, source_job_id: id, saved: false, needs: null, original_url: `/v1/jobs/${id}/files/audio.wav`, renders: [] });
    expect(view.json.stems.map((s: { name: string }) => s.name)).toEqual(['vocals', 'instrumental']);
    expect((await server.call(view.json.stems[0].url, { key })).status).toBe(200);
    // Bad settings name the field; somebody else's song is a 404.
    const bad = await server.call(`/v1/music/${id}/mix`, { key, method: 'PUT', body: { mix: { stems: { vocals: { gain_db: 99 } } } } });
    expect([bad.status, bad.json.error.param]).toEqual([422, 'mix.stems.vocals.gain_db']);
    expect((await server.call(`/v1/music/${id}/mix`, { key: other })).status).toBe(404);
    // Save, read back, reset.
    const mix = { stems: { vocals: { gain_db: 4, eq: { mid_db: 3, high_db: 1.5 } }, instrumental: { gain_db: -3, pan: 0.2 } }, master_db: -1 };
    const saved = await server.call(`/v1/music/${id}/mix`, { key, method: 'PUT', body: { mix } });
    expect(saved.json).toMatchObject({ saved: true, mix: { master_db: -1, stems: { vocals: { gain_db: 4 }, instrumental: { pan: 0.2 } } } });
    expect((await server.call(`/v1/music/${id}/mix`, { key, method: 'DELETE' })).json.saved).toBe(false);
    // Everything muted cannot be rendered.
    const muted = await server.call(`/v1/music/${id}/mix/render`, { key, method: 'POST', body: { mix: { stems: { vocals: { mute: true }, instrumental: { mute: true } } } } });
    expect([muted.status, muted.json.error.param]).toEqual([422, 'mix.stems']);
    // Render: a new take, derived from the song, rendered by the server.
    const r = await server.call(`/v1/music/${id}/mix/render`, { key, method: 'POST', body: { mix } });
    expect(r.status).toBe(202);
    const take = await waitJob(server, key, r.json.id);
    expect(take.state).toBe('succeeded');
    expect(take.params).toMatchObject({ engine: 'mix', source_job_id: id });
    expect(take.parent_id).toBe(id);
    expect(take.name).toBe('River (mix)');
    const wav = await server.call(`/v1/jobs/${take.id}/files/audio.wav`, { key });
    expect(wav.status).toBe(200);
    expect(wav.raw.subarray(0, 4).toString('latin1')).toBe('RIFF');
    expect(wav.raw.readUInt16LE(22)).toBe(2);   // stereo
    expect((await server.call(`/v1/jobs/${take.id}/files/vocals.wav`, { key })).status).toBe(200);
    // The settings stay with the song; the take lists under renders; mixing the take mixes the song's stems.
    const after = await server.call(`/v1/music/${id}/mix`, { key });
    expect(after.json).toMatchObject({ saved: true, renders: [{ job_id: take.id, state: 'succeeded' }] });
    const ofTake = await server.call(`/v1/music/${take.id}/mix`, { key });
    expect(ofTake.json).toMatchObject({ job_id: take.id, source_job_id: id, saved: true });
  }, 60_000);

  it('a song without stems says how to get them', async () => {
    const id = await make('ace');
    const view = await server.call(`/v1/music/${id}/mix`, { key });
    expect(view.json).toMatchObject({ stems: [], needs: expect.stringMatching(/split it into vocals and backing/) });
    expect((await server.call(`/v1/music/${id}/mix/render`, { key, method: 'POST', body: {} })).status).toBe(409);
  }, 60_000);
});
