import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SyncedLyrics, activeLine, hasSyncedWords, lineProgress, parseLrc } from '../src/media';

const SONG = [
  '[ti:Streetlights]',
  '[ar:Moon-Pie]',
  '[00:00.00][Verse]',
  '[00:01.50]Streetlights hum a quiet tune',
  '[00:04.20]<00:04.20>Under <00:04.80>the <00:05.10>moon',
  '',
  '[00:08.00][01:10.5]Sing it loud',
  'a line without a time',
  '[00:12.123]',
].join('\n');

describe('parseLrc', () => {
  it('reads times, metadata, repeated lines, sections and enhanced word tags', () => {
    const lrc = parseLrc(SONG);
    expect(lrc.meta).toEqual({ ti: 'Streetlights', ar: 'Moon-Pie' });
    expect(lrc.lines.map((l) => [l.time, l.text, l.section])).toEqual([
      [0, 'Verse', true],
      [1.5, 'Streetlights hum a quiet tune', false],
      [4.2, 'Under the moon', false],
      [8, 'Sing it loud', false],
      [12.123, '', false],
      [70.5, 'Sing it loud', false],
    ]);
    expect(hasSyncedWords(lrc)).toBe(true);
    expect(hasSyncedWords(parseLrc('[00:01.00][Chorus]\n'))).toBe(false);
  });

  it('applies [offset] (milliseconds, positive = earlier), never below zero, and tolerates CRLF and a BOM', () => {
    const lrc = parseLrc('﻿[offset:+500]\r\n[00:00.20]a\r\n[00:02.00]b\r\n');
    expect(lrc.lines.map((l) => l.time)).toEqual([0, 1.5]);
  });
});

describe('timing', () => {
  const lines = parseLrc('[00:01.00]a\n[00:03.00]b\n[00:20.00]c\n').lines;
  it('finds the line being sung', () => {
    expect(activeLine(lines, 0.5)).toBe(-1);
    expect(activeLine(lines, 1)).toBe(0);
    expect(activeLine(lines, 2.99)).toBe(0);
    expect(activeLine(lines, 3)).toBe(1);
    expect(activeLine(lines, 99)).toBe(2);
    expect(activeLine([], 3)).toBe(-1);
  });
  it('sweeps a line until the next one starts, capped for long gaps and the last line', () => {
    expect(lineProgress(lines, 0, 2)).toBe(0.5);
    expect(lineProgress(lines, 1, 7)).toBe(0.5); // a 17 s gap counts as 8 s
    expect(lineProgress(lines, 2, 22, 24)).toBe(0.5); // the last line ends with the song
    expect(lineProgress(lines, 2, 60)).toBe(1);
  });
});

describe('SyncedLyrics', () => {
  it('renders every timed line as a seek button, with a heading and the section labels', () => {
    const out = renderToStaticMarkup(<SyncedLyrics lrc={SONG} audio={null} />);
    expect(out).toContain('data-testid="synced-lyrics"');
    expect(out).toContain('Sing along');
    expect(out).toContain('Streetlights hum a quiet tune');
    expect(out).toContain('Under the moon');
    expect(out).toContain('mp-lyrics__line is-section');
    expect(out.match(/<li class="mp-lyrics__line/g)?.length).toBe(6);
    expect(out).not.toContain('aria-current');
    // Without an audio element nothing can be seeked.
    expect(out).toContain('disabled=""');
  });
});
