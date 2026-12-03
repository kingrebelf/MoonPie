import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { HandoverDiagram, SequenceTag, canExtend, partOf } from '../../src/pages/studio/videoExtend';
import type { Job } from '../../src/pages/studio/util';

const clip = (params: Record<string, unknown>, extra: Partial<Job> = {}): Job => ({ id: 'vid_x', kind: 'video', state: 'succeeded', op: 'generate', params, ...extra } as unknown as Job);

describe('video extend helpers', () => {
  it('knows which clips can be extended and which part of a run a clip is', () => {
    expect(canExtend(clip({}))).toBe(true);
    expect(canExtend(clip({}, { state: 'running' }))).toBe(false);
    expect(canExtend(clip({}, { kind: 'image' }))).toBe(false);
    expect(partOf(clip({}))).toBeNull();
    expect(partOf(clip({ extend: { of: 'vid_a', mode: 'smooth', overlap: 4, sequence_id: 'vid_a', index: 2 } }))).toBe(3);
  });

  it('draws the hand-over with as many frames lit as are carried over', () => {
    const lit = (html: string) => (html.match(/is-lit/g) ?? []).length;
    // Each frame carried over is lit at the end of this clip and at the start of the next.
    expect(lit(renderToStaticMarkup(createElement(HandoverDiagram, { mode: 'last_frame', overlap: 4 })))).toBe(2);
    const smooth = renderToStaticMarkup(createElement(HandoverDiagram, { mode: 'smooth', overlap: 4 }));
    expect(lit(smooth)).toBe(8);
    expect(smooth).toContain('aria-label="The last 4 frames of this clip become the first 4 frames of the next"');
  });

  it('tags continuations and joined videos on their cards', () => {
    expect(renderToStaticMarkup(createElement(SequenceTag, { job: clip({}) }))).toBe('');
    expect(renderToStaticMarkup(createElement(SequenceTag, { job: clip({ extend: { of: 'vid_a', mode: 'smooth', overlap: 3, sequence_id: 'vid_a', index: 1 } }) }))).toContain('Part 2');
    expect(renderToStaticMarkup(createElement(SequenceTag, { job: clip({ mode: 'joined', joined: { ids: ['a', 'b', 'c'], trimmed: [0, 1, 1] } }, { op: 'join' }) }))).toContain('3 clips joined');
  });
});

describe('video extend against the mock server', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
  });

  it('extends a clip, lists its sequence and joins the run', async () => {
    const list = await api.jobs.list({ kind: 'video' });
    const fox = list.jobs.find((j) => j.state === 'succeeded' && String(j.params['prompt']).startsWith('Side view of a fox'));
    expect(fox).toBeDefined();
    const seeded = list.jobs.find((j) => j.parent_id === fox!.id);
    expect(seeded?.params['extend']).toMatchObject({ of: fox!.id, mode: 'smooth', overlap: 4 });

    const made = await api.studio.videoExtend.extend(fox!.id, { mode: 'smooth', overlap: 3, prompt: 'The fox jumps a fence' });
    expect(made).toMatchObject({ kind: 'video', parent_id: fox!.id, params: { mode: 'extend', prompt: 'The fox jumps a fence', extend: { of: fox!.id, overlap: 3, index: 1, sequence_id: fox!.id } } });
    expect((made.params['inputs'] as { frame: number }[]).map((i) => i.frame)).toEqual([0, 1, 2]);
    await expect(api.studio.videoExtend.extend(fox!.id, { mode: 'smooth', overlap: 9 })).rejects.toMatchObject({ status: 422 });

    const seq = await api.studio.videoExtend.sequence(seeded!.id);
    expect(seq.chain).toEqual([fox!.id, seeded!.id]);

    const joined = await api.studio.videoExtend.join({ ids: seq.chain });
    expect(joined).toMatchObject({ kind: 'video', op: 'join', state: 'succeeded', params: { mode: 'joined', joined: { ids: seq.chain, trimmed: [0, 4] } } });
    await expect(api.studio.videoExtend.join({ ids: [fox!.id] })).rejects.toMatchObject({ status: 422 });
  });
});
