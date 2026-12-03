import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECAST_CONSENT_TEXT, RECAST_LIMITS, planRecastPieces } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { post } from '../../src/api/endpoints/core';
import { RECAST_ROUTE, recastForm, recastProblem, recastVideoProblem } from '../../src/api/endpoints/recast';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { initialVideoMode, recastEstimateText } from '../../src/pages/studio/RecastForm';
import { WORKFLOWS, workflowBySlug } from '../../src/pages/workflows/registry';

describe('recast form logic', () => {
  it('opens in the Recast mode from the address', () => {
    expect(initialVideoMode('?mode=recast')).toBe('recast');
    expect(initialVideoMode('?job=vid_1&mode=recast')).toBe('recast');
    expect(initialVideoMode('?mode=create')).toBe('create');
    expect(initialVideoMode('')).toBe('create');
  });

  it('says what is missing before a recast can be sent', () => {
    expect(recastProblem({ video: null, references: 2, consent: true })).toMatch(/Add the video/);
    expect(recastProblem({ video: {}, references: 0, consent: true })).toMatch(/at least one picture/);
    expect(recastProblem({ video: {}, references: 0, avatar_profile: 'ap_1', consent: true })).toBeNull(); // the profile is a picture
    expect(recastProblem({ video: {}, references: 4, avatar_profile: 'ap_1', consent: true })).toMatch(/At most 4/);
    expect(recastProblem({ video: {}, references: 1, consent: false })).toMatch(/agreed/);
    expect(recastProblem({ video: {}, references: 1, consent: true })).toBeNull();
    expect(RECAST_CONSENT_TEXT).toMatch(/agreed/);
  });

  it('checks the picked file', () => {
    expect(recastVideoProblem({ name: 'clip.mp4', type: 'video/mp4', size: 5_000_000 })).toBeNull();
    expect(recastVideoProblem({ name: 'clip.mkv', type: '', size: 5_000_000 })).toBeNull();
    expect(recastVideoProblem({ name: 'song.mp3', type: 'audio/mpeg', size: 5_000_000 })).toMatch(/video file/);
    expect(recastVideoProblem({ name: 'clip.mp4', type: 'video/mp4', size: 0 })).toMatch(/empty/);
    expect(recastVideoProblem({ name: 'clip.mp4', type: 'video/mp4', size: (RECAST_LIMITS.upload_mb + 1) * 1024 * 1024 })).toMatch(/larger than 300 MB/);
  });

  it('builds the multipart body the server reads', () => {
    const picture = new Blob([new Uint8Array(100)], { type: 'image/png' });
    const form = recastForm({
      video: new Blob([new Uint8Array(1000)], { type: 'video/mp4' }), filename: 'walk.mp4', references: [picture, picture],
      prompt: '  a robot  ', background: 'keep', resolution: '480p', quality: 'fast', voice: 'v0000aaaa', voice_similarity: 0.6, mask_grow: 0.05, consent: true, name: 'Robot walk',
    });
    expect((form.get('video') as File).name).toBe('walk.mp4');
    expect(form.getAll('references[]')).toHaveLength(2);
    expect(form.get('prompt')).toBe('a robot');
    expect(form.get('voice')).toBe('v0000aaaa');
    expect(form.get('voice_similarity')).toBe('0.6');
    expect(form.get('consent')).toBe('true');
    expect(form.get('audio')).toBeNull(); // not sent when a voice is chosen or nothing was picked
    expect(form.get('seed')).toBeNull();
    expect(recastForm({ video: picture, references: [], consent: false, audio: 'none' }).get('consent')).toBe('false');
  });

  it('estimates in words, by parts', () => {
    const short = recastEstimateText(5, { quality: 'fast', resolution: '480p', voice: false });
    expect(short.detail).toMatch(/^1 part of/);
    const long = recastEstimateText(30, { quality: 'fast', resolution: '480p', voice: true });
    expect(long.detail).toMatch(new RegExp(`^${planRecastPieces(480).pieces.length} parts`));
    expect(long.text).toMatch(/about \d+ min on two GPUs/);
    expect(recastEstimateText(30, { quality: 'quality', resolution: '720p', voice: false }).text).toMatch(/h on two GPUs/);
  });
});

describe('recast in the Workflows hub', () => {
  it('has a card in Make that needs the video scope and shows its explainer', () => {
    const entry = workflowBySlug('recast');
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({ title: 'Recast', group: 'Make', scope: 'video', explainer: '/explainers/recast.mp4', poster: '/explainers/recast.jpg' });
    expect(WORKFLOWS.filter((w) => w.slug === 'recast')).toHaveLength(1);
    expect(entry!.tagline.length).toBeLessThan(120);
  });

  it('its page loads and points at the Video studio', async () => {
    const page = await workflowBySlug('recast')!.load();
    expect(typeof page.default).toBe('function');
    const { RECAST_STUDIO_PATH } = await import('../../src/pages/workflows/recast/RecastWorkflow');
    expect(RECAST_STUDIO_PATH).toBe('/studio/video?mode=recast');
    expect(initialVideoMode(RECAST_STUDIO_PATH.slice(RECAST_STUDIO_PATH.indexOf('?')))).toBe('recast');
  });
});

describe('recast against the mock server', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
  });

  it('tells the form what is possible', async () => {
    const info = await api.recast.info();
    expect(info).toMatchObject({ enabled: true, available: true, engine: 'vace', max_seconds: 30, voice_swap: true, consent_required: true });
    expect(info.limits.references).toBe(4);
  });

  it('starts a recast from an upload and lists it with the other videos', async () => {
    const made = await api.recast.create({ video: new Blob([new Uint8Array(2000)], { type: 'video/mp4' }), references: [new Blob([new Uint8Array(200)], { type: 'image/png' })], consent: true });
    expect(made.jobs).toHaveLength(1);
    expect(made.kind).toBe('video');
    expect(made.op).toBe('recast');
    expect(made.params).toMatchObject({ mode: 'recast', background: 'keep', quality: 'fast', steps: 4, audio: 'original', ai_generated: true });
    expect(made.params['pieces']).toBe(planRecastPieces(12 * 16).pieces.length);
    const list = await api.jobs.list({ kind: 'video' });
    expect(list.jobs.some((j) => j.id === made.id)).toBe(true);
  });

  it('refuses a JSON request without consent or pictures, like the server', async () => {
    const send = (body: Record<string, unknown>) => post(RECAST_ROUTE, body);
    const video = 'data:video/mp4;base64,AAAAIGZ0eXBpc29t';
    await expect(send({ video, references: ['aGVsbG8gd29ybGQ='] })).rejects.toMatchObject({ status: 422 });
    await expect(send({ video, consent: true })).rejects.toMatchObject({ status: 422 });
    await expect(send({ references: ['aGVsbG8gd29ybGQ='], consent: true })).rejects.toMatchObject({ status: 422 });
    const ok = (await send({ video, references: ['aGVsbG8gd29ybGQ='], consent: true, voice: 'v0000aaaa', background: 'new', quality: 'quality' })) as { params: Record<string, unknown> };
    expect(ok.params).toMatchObject({ audio: 'voice', voice: 'v0000aaaa', background: 'new', steps: 8 });
  });
});
