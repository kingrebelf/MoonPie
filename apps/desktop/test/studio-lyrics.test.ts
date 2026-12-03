import { describe, expect, it } from 'vitest';
import { hasSyncedWords, parseLrc } from '@moonpie/ui/media';
import type { JobView } from '../src/shared/media';
import { LRC_NAME, lrcText, songHasLrc } from '../src/renderer/screens/studio/song-lyrics';

const song = (extra: Partial<JobView>): JobView => ({ id: 'mus_1', kind: 'music', state: 'succeeded', params: {}, files: [{ name: 'audio.wav', bytes: 10 }, { name: LRC_NAME, bytes: 30 }], ...extra } as unknown as JobView);

describe('synced lyrics in the desktop Studio', () => {
  it('only finished songs with a lyrics.lrc offer them', () => {
    expect(songHasLrc(song({}))).toBe(true);
    expect(songHasLrc(song({ state: 'running' } as Partial<JobView>))).toBe(false);
    expect(songHasLrc(song({ kind: 'sound' } as Partial<JobView>))).toBe(false);
    expect(songHasLrc(song({ files: [{ name: 'audio.wav', bytes: 10 }] } as Partial<JobView>))).toBe(false);
  });

  it('decodes the bytes main sends back (UTF-8, BOM tolerated) into timed lines', () => {
    const bytes = new TextEncoder().encode('﻿[00:01.00]Straße der Lichter\n[00:03.50]la la\n');
    const lrc = parseLrc(lrcText({ data: bytes }));
    expect(lrc.lines.map((l) => [l.time, l.text])).toEqual([[1, 'Straße der Lichter'], [3.5, 'la la']]);
    expect(hasSyncedWords(lrc)).toBe(true);
  });
});
