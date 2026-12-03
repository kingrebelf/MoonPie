import { describe, expect, it } from 'vitest';
import { MUSIC_EDIT_LABELS, MUSIC_EDIT_MODES, ROUTES, clockOf, maxExtendSeconds, regionFromFractions } from '@moonpie/shared';
import { editRequestOf, foldPeaks, lyricsOf, songFacts } from '../../src/pages/studio/music-edit-model';
import type { Job } from '../../src/pages/studio/util';

const job = (params: Record<string, unknown>, metadata: Record<string, unknown> = {}, name: string | null = null): Job =>
  ({ id: 'mus_e', kind: 'music', params, metadata, name } as unknown as Job);

describe('song editor helpers', () => {
  it('picks a repaint region from two drag points, in either order, at least 1 s, inside the song', () => {
    expect(regionFromFractions(0.25, 0.5, 120)).toEqual({ start: 30, end: 60 });
    expect(regionFromFractions(0.5, 0.25, 120)).toEqual({ start: 30, end: 60 });
    expect(regionFromFractions(0.5, 0.5, 120)).toEqual({ start: 60, end: 61 });
    expect(regionFromFractions(1, 1, 120)).toEqual({ start: 119, end: 120 });
    expect(regionFromFractions(-1, 2, 90)).toEqual({ start: 0, end: 90 });
  });

  it('caps an extension at the 10 minute limit and 240 s', () => {
    expect(maxExtendSeconds(100)).toBe(240);
    expect(maxExtendSeconds(500)).toBe(100);
    expect(maxExtendSeconds(600)).toBe(0);
    expect(maxExtendSeconds(null)).toBe(240);
  });

  it('writes times as m:ss and has a label and hint for every mode', () => {
    expect([clockOf(0), clockOf(7.4), clockOf(205)]).toEqual(['0:00', '0:07', '3:25']);
    for (const m of MUSIC_EDIT_MODES) expect(MUSIC_EDIT_LABELS[m].label && MUSIC_EDIT_LABELS[m].hint && MUSIC_EDIT_LABELS[m].strength).toBeTruthy();
    expect(ROUTES.musicEdit).toBe('/v1/music/edit');
  });

  it('folds peaks into bars scaled to the loudest, flat when there are none', () => {
    const bars = foldPeaks([0, 0.5, -1, 0.25], 2);
    expect(bars).toEqual([0.5, 1]);
    expect(foldPeaks(undefined, 3)).toEqual([0.12, 0.12, 0.12]);
    expect(foldPeaks([0.01, 0.02], 4)).toHaveLength(4);
  });

  it('reads the lyrics as sung, the facts line, and rebuilds an edit request to run it again', () => {
    expect(lyricsOf(job({ lyrics: 'asked' }, { lyrics: 'sung' }))).toBe('sung');
    expect(lyricsOf(job({ lyrics: 'asked' }, { lyrics: '[Instrumental]' }))).toBe('asked');
    expect(songFacts(job({}, { bpm: 120, key: 'A minor' }))).toBe('120 BPM · A minor');
    expect(editRequestOf(job({ prompt: 'pop' }))).toBeNull();
    const repaint = editRequestOf(job({ edit: 'repaint', source_job_id: 'mus_src', prompt: 'pop', start: 3, end: 9, extend_seconds: 30, seed: 4, bpm: null, quality: 'fast' }, {}, 'Mine (repainted)'));
    expect(repaint).toEqual({ job_id: 'mus_src', mode: 'repaint', prompt: 'pop', start: 3, end: 9, seed: 4, quality: 'fast', name: 'Mine (repainted)' });
    const extend = editRequestOf(job({ edit: 'extend', source_job_id: 'mus_src', start: 3, extend_seconds: 45, extend_side: 'start' }));
    expect(extend).toEqual({ job_id: 'mus_src', mode: 'extend', extend_seconds: 45, extend_side: 'start' });
  });
});
