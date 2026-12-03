import { describe, expect, it } from 'vitest';
import { shownParams } from '../../src/pages/studio/util';
import type { Job } from '../../src/pages/studio/util';

const song = (params: Record<string, unknown>): Job => ({ id: 'mus_x', kind: 'music', params } as unknown as Job);

describe('song details', () => {
  it('hide singer settings left on auto, the lyrics and the licence, and show the ones chosen', () => {
    const shown = Object.fromEntries(shownParams(song({ prompt: 'pop', lyrics: 'la', license: 'MIT', commercial_use: true, vocal: 'auto', voice_range: 'auto', voice_tone: [], delivery: 'auto', harmony: 'choir', seed: 4 })));
    expect(shown).toEqual({ harmony: 'choir', seed: 4 });
    const chosen = Object.fromEntries(shownParams(song({ vocal: 'female', voice_range: 'alto', voice_tone: ['husky'], delivery: 'soft' })));
    expect(chosen).toEqual({ vocal: 'female', voice_range: 'alto', voice_tone: ['husky'], delivery: 'soft' });
  });
});
