import { describe, expect, it, vi } from 'vitest';
import { canSplit, hasStemFiles, isStemsJob, retrySplit } from '../../src/pages/studio/stems';
import type { Job } from '../../src/pages/studio/util';

type Over = Omit<Partial<Job>, 'files' | 'params'> & { params?: Record<string, unknown>; files?: { name: string }[] };
const song = (over: Over = {}): Job =>
  ({ id: 'mus_x', kind: 'music', state: 'succeeded', params: {}, files: [{ name: 'audio.wav' }], ...over } as unknown as Job);

describe('split vocals / backing', () => {
  it('is offered for a finished song with vocals and no stems of its own', () => {
    expect(canSplit(song())).toBe(true);
    expect(canSplit(song({ state: 'running' } as Partial<Job>))).toBe(false);
    expect(canSplit(song({ params: { instrumental: true } }))).toBe(false);
    expect(canSplit(song({ kind: 'sound' } as Partial<Job>))).toBe(false);
    const withStems = song({ files: [{ name: 'audio.wav' }, { name: 'vocals.wav' }, { name: 'instrumental.wav' }] });
    expect(hasStemFiles(withStems)).toBe(true);
    expect(canSplit(withStems)).toBe(false);
    // Only a vocals file (no backing track) is not a pair.
    expect(hasStemFiles(song({ files: [{ name: 'audio.wav' }, { name: 'vocals.wav' }] }))).toBe(false);
  });

  it('knows a split job by its engine', () => {
    expect(isStemsJob(song({ params: { engine: 'stems' } }))).toBe(true);
    expect(isStemsJob(song({ params: { engine: 'ace' } }))).toBe(false);
  });

  it('runs a failed split again from its song, and asks for an upload again', () => {
    const adopt = vi.fn(async () => null);
    const tell = vi.fn();
    retrySplit(song({ params: { engine: 'stems', source: 'upload', source_job_id: null } }), adopt, tell);
    expect(adopt).not.toHaveBeenCalled();
    expect(tell).toHaveBeenCalledWith('Pick the recording again', expect.stringMatching(/Split a recording/));
    retrySplit(song({ params: { engine: 'stems', source: 'job', source_job_id: 'mus_src', quality: 'fast' } }), adopt, tell);
    expect(adopt).toHaveBeenCalledTimes(1);
  });
});
