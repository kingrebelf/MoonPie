import { describe, expect, it } from 'vitest';
import type { JobView } from '@moonpie/shared';
import { api } from '../src/shared/api';
import { CREATE_ROUTE } from '../src/main/studio';
import { editProblem, initialEdit, songEditBody, songSeconds } from '../src/renderer/screens/studio/music-edit-model';

const song = (patch: Partial<JobView> = {}): JobView =>
  ({ id: 'mus_1', kind: 'music', state: 'succeeded', name: 'Sunny', params: { prompt: 'indie pop', lyrics: '[Verse]\nasked', engine: 'ace', seconds: 60 }, metadata: { duration: 120, lyrics: '[Verse]\nsung' }, files: [], outputs: [], ...patch }) as unknown as JobView;

describe('song editing on the desktop', () => {
  it('goes through studio.create as kind music-edit to POST /v1/music/edit', () => {
    expect(CREATE_ROUTE['music-edit']).toBe('/v1/music/edit');
    expect(api['studio.create'].schema.safeParse({ kind: 'music-edit', body: { job_id: 'mus_1', mode: 'cover' } }).success).toBe(true);
    expect(api['studio.create'].schema.safeParse({ kind: 'music-remix', body: {} }).success).toBe(false);
  });

  it('starts from the song: its style, its lyrics as sung, the middle fifth picked to repaint', () => {
    const s = initialEdit(song());
    expect(songSeconds(song())).toBe(120);
    expect(s).toMatchObject({ mode: 'repaint', start: 48, end: 72, style: 'indie pop', lyrics: '[Verse]\nsung', instrumental: false, strength: 0.5, quality: 'high', variations: 1, extendSeconds: 30 });
    expect(initialEdit(song({ metadata: { duration: 590 } } as Partial<JobView>)).extendSeconds).toBe(10);
  });

  it('builds the request for each mode', () => {
    const s = initialEdit(song());
    expect(songEditBody(song(), s)).toEqual({ job_id: 'mus_1', mode: 'repaint', prompt: 'indie pop', instrumental: false, strength: 0.5, quality: 'high', variations: 1, lyrics: '[Verse]\nsung', start: 48, end: 72 });
    expect(songEditBody(song(), { ...s, mode: 'extend', side: 'start', extendSeconds: 45, seed: '7' })).toMatchObject({ mode: 'extend', extend_seconds: 45, extend_side: 'start', seed: 7 });
    const cover = songEditBody(song(), { ...s, mode: 'cover', instrumental: true, seed: 'x' });
    expect(cover).not.toHaveProperty('lyrics');
    expect(cover).not.toHaveProperty('start');
    expect(cover).not.toHaveProperty('seed');
  });

  it('says what is missing before sending', () => {
    const s = initialEdit(song());
    expect(editProblem(s, 120)).toBeNull();
    expect(editProblem({ ...s, start: 10, end: 10.5 }, 120)).toMatch(/at least 1 s/);
    expect(editProblem({ ...s, mode: 'extend' }, 598)).toMatch(/10 minute limit/);
    expect(editProblem({ ...s, mode: 'cover', style: '', instrumental: true }, 120)).toMatch(/new style/);
  });
});
