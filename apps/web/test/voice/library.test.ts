import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { applyPreset, buildSpeechRequest, defaultControls, seedsFor } from '@moonpie/ui/studio';
import { getTakes, keep, resetTakes, runBatch } from '../../src/pages/studio/voice/store';

// The Voice studio's calls through the real client and the mock server (the shapes of packages/shared/src/voice.ts).
beforeAll(() => {
  installMock();
});
afterAll(() => {
  stopWorld();
});

describe('voice library through the client', () => {
  it('lists built-ins, the library, presets and the controls', async () => {
    const list = await api.studio.voices.list();
    expect(list.data.some((v) => v.id === 'af_heart' && v.type === 'builtin')).toBe(true);
    expect(list.data.some((v) => v.alias_of)).toBe(true);
    expect(list.presets.map((p) => p.id)).toContain('whisper');
    expect(list.params.map((p) => p.id)).toContain('cfg_weight');
    expect(list.limits.min_seconds).toBe(5);
    expect(list.engines?.map((e) => e.id)).toEqual(['kokoro', 'chatterbox', 'chatterbox_mtl', 'cosyvoice', 'indextts']);
    expect(list.engines?.find((e) => e.id === 'indextts')).toMatchObject({ available: false, commercial_use: 'no' });
    expect(list.engines?.find((e) => e.id === 'cosyvoice')?.available).toBe(true);
  });

  it('refuses an engine that is not installed, naming it', async () => {
    await expect(api.studio.speech({ input: 'Hi.', voice: 'v00000001', engine: 'indextts' })).rejects.toMatchObject({ status: 503 });
    const cosy = await api.studio.speech({ input: 'Hi [breath].', voice: 'v00000001', engine: 'cosyvoice', instruct: '请非常开心地说一句话。' });
    expect(cosy.audio.size).toBeGreaterThan(44);
  });

  it('clones (consent required), blends, renames and deletes', async () => {
    await expect(api.studio.voices.cloneFrom({ name: 'Me', consent: false, from_job: { job_id: 'tts_x' } })).rejects.toMatchObject({ status: 422 });
    const made = await api.studio.voices.cloneFrom({ name: 'Me', consent: true, from_job: { job_id: 'tts_x', start: 1, end: 9 }, tags: ['warm'] });
    expect(made).toMatchObject({ type: 'clone', engine: 'chatterbox', name: 'Me', tags: ['warm'], source: 'job', warnings: [] });
    const upload = await api.studio.voices.clone({ name: 'Upload', consent: true, file: new Blob([new Uint8Array(10)]), filename: 'a.wav' });
    expect(upload.type).toBe('clone');
    const blend = await api.studio.voices.blend({ name: 'Mix', mix: [{ voice: 'af_heart', weight: 3 }, { voice: 'am_michael', weight: 1 }] });
    expect(blend).toMatchObject({ type: 'blend', engine: 'kokoro', language: 'a', mix: [{ voice: 'af_heart', weight: 0.75 }, { voice: 'am_michael', weight: 0.25 }] });
    await expect(api.studio.voices.blend({ name: 'Solo', mix: [{ voice: 'af_heart', weight: 1 }] })).rejects.toMatchObject({ status: 422 });
    expect((await api.studio.voices.update(made.id, { name: 'Me, warmer' })).name).toBe('Me, warmer');
    const sample = await api.jobs.blob(api.studio.voices.urls.sample(made.id));
    expect(sample.size).toBeGreaterThan(44);
    expect((await api.studio.voices.remove(made.id)).deleted).toBe(true);
    await expect(api.studio.voices.get(made.id)).rejects.toMatchObject({ status: 404 });
  });

  it('speaks and says which seed it used', async () => {
    const answer = await api.studio.speech(buildSpeechRequest('Hello there.', { kind: 'builtin', id: 'af_heart', label: 'Heart' }, defaultControls(), 1234));
    expect(answer.seed).toBe(1234);
    expect(answer.jobId).toBeTruthy();
    expect(answer.audio.size).toBeGreaterThan(44);
  });
});

describe('takes', () => {
  it('runs several takes side by side with distinct seeds, and keeps one', async () => {
    resetTakes();
    const voice = { kind: 'clone' as const, id: 'v00000001', label: 'Narrator' };
    const controls = applyPreset(defaultControls(), 'excited');
    const requests = seedsFor(3, 50).map((seed) => buildSpeechRequest('One line, three ways.', voice, controls, seed));
    const batch = await runBatch('One line, three ways.', voice, 'chatterbox', controls, requests);
    expect(batch.takes.map((t) => t.status)).toEqual(['done', 'done', 'done']);
    const seeds = batch.takes.map((t) => t.seed);
    expect(new Set(seeds).size).toBe(3);
    expect(batch.takes[0]?.request.exaggeration).toBe(1);
    expect(await keep(batch.takes[1]!)).toBe(true);
    expect(getTakes().batches[0]?.takes[1]?.kept).toBe(true);
  });

  it('puts the mark back when the server does not take the star', async () => {
    resetTakes();
    const voice = { kind: 'clone' as const, id: 'v00000001', label: 'Narrator' };
    const batch = await runBatch('Keep me.', voice, 'chatterbox', defaultControls(), [buildSpeechRequest('Keep me.', voice, defaultControls(), 7)]);
    const spy = vi.spyOn(api.jobs, 'update').mockRejectedValueOnce(new Error('offline'));
    expect(await keep(batch.takes[0]!)).toBe(false);
    expect(getTakes().batches[0]?.takes[0]?.kept).toBe(false);
    spy.mockRestore();
  });
});
