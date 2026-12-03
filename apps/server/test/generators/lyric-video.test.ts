/**
 * Lyric Video, "Make video" on a song (docs/LYRIC-VIDEO.md): timed lines from LRC and from listening, the subtitle
 * script and filter graph, and the whole flow against the GPU-free fake workers with real ffmpeg renders (short
 * songs, so each render takes a few seconds). The language model that writes scene prompts is replaced.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  LYRIC_VIDEO_SHAPES, alignLyrics, cleanLyricLines, linesFromLrc, linesFromSegments, lyricLineAt, lyricSections, lyricVideoInfoOf, parseLrc, wordsOf, writtenLines,
  type LyricLine,
} from '@moonpie/shared';
import { probeMedia } from '../../src/generators/ffmpeg-run.js';
import { assColour, assText, assTime, backgroundArgs, buildAss, fitFontSize, lyricGraph, lyricLayout, nightGradient } from '../../src/generators/lyric-video-ass.js';
import { LYRIC_FONTS_DIR, LyricVideoService, fallbackScenePrompt, filmArgs, parseScenes, sceneLoopArgs, sceneMessages } from '../../src/generators/lyric-video.js';
import { fakeModel, machineModels, startGenServer, waitJob, type GenServer } from './helpers.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

const LRC = ['[ti:Moonlit Bakery]', '[00:00.50][Verse]', '[00:01.00]Flour on the window sill', '[00:02.20]The oven hums a lullaby', '[00:03.60][Chorus]', '[00:03.80]and the moon comes in for pie', ''].join('\n');
const LYRICS = '[Verse]\nFlour on the window sill\nThe oven hums a lullaby\n\n[Chorus]\nand the moon comes in for pie';

describe('timed lines (pure)', () => {
  it('reads an LRC file into lines with ends and sections', () => {
    const lines = linesFromLrc(parseLrc(LRC), 6);
    expect(lines).toEqual([
      { start: 1, end: 2.2, text: 'Flour on the window sill', section: 'Verse' },
      // The chorus heading ends the verse's last line.
      { start: 2.2, end: 3.6, text: 'The oven hums a lullaby', section: 'Verse' },
      { start: 3.8, end: 6, text: 'and the moon comes in for pie', section: 'Chorus' },
    ]);
    // The last line is lit for eight seconds at most.
    expect(linesFromLrc(parseLrc('[00:01.00]one\n[00:02.00]two'), 60)[1]).toMatchObject({ start: 2, end: 10 });
    expect(lyricLineAt(lines, 0.5)).toBe(-1);
    expect(lyricLineAt(lines, 2.5)).toBe(1);
    expect(lyricLineAt(lines, 3.7)).toBe(-1);
  });

  it('shares a line out to its words by syllables', () => {
    const words = wordsOf({ start: 2, end: 4, text: 'The oven hums a lullaby' });
    expect(words.map((word) => word.text)).toEqual(['The', 'oven', 'hums', 'a', 'lullaby']);
    expect(words[0]).toMatchObject({ start: 2 });
    expect(words[4]?.end).toBeCloseTo(4, 2);
    // "lullaby" (three syllables) takes three times as long as "The".
    expect((words[4]!.end - words[4]!.start) / (words[0]!.end - words[0]!.start)).toBeCloseTo(3, 1);
    expect(wordsOf({ start: 0, end: 1, text: '   ' })).toEqual([]);
  });

  it('reads written lyrics, dropping headings and stage directions', () => {
    expect(writtenLines(`${LYRICS}\n[guitar solo]\n(Outro)\nGood night`)).toEqual([
      { text: 'Flour on the window sill', section: 'Verse' },
      { text: 'The oven hums a lullaby', section: 'Verse' },
      { text: 'and the moon comes in for pie', section: 'Chorus' },
      { text: 'Good night', section: 'Outro' },
    ]);
  });

  it('times the written lyrics by what was heard, even when the listener misheard words', () => {
    const heard = [
      { start: 1.0, end: 2.1, text: 'flower on the window sill' },
      { start: 2.3, end: 3.5, text: 'The oven hums a lullaby,' },
      { start: 3.9, end: 5.6, text: 'and the moon comes in for pie.' },
    ];
    const lines = alignLyrics(LYRICS, heard, 6)!;
    expect(lines.map((line) => line.text)).toEqual(['Flour on the window sill', 'The oven hums a lullaby', 'and the moon comes in for pie']);
    expect(lines.map((line) => line.section)).toEqual(['Verse', 'Verse', 'Chorus']);
    // "Flour" was heard as "flower": the line starts where its first matched word ("on") was, less one word.
    expect(lines[0]!.start).toBeGreaterThanOrEqual(0.9);
    expect(lines[0]!.start).toBeLessThan(1.3);
    expect(lines[1]!.start).toBeCloseTo(2.3, 1);
    expect(lines[2]!.start).toBeCloseTo(3.9, 1);
    for (const [index, line] of lines.entries()) {
      expect(line.end).toBeGreaterThan(line.start);
      if (index > 0) expect(line.start).toBeGreaterThanOrEqual(lines[index - 1]!.end - 0.001);
    }
    // A line nobody heard is placed between its neighbours.
    const gap = alignLyrics('Flour on the window sill\nSomething nobody sang at all\nand the moon comes in for pie', [heard[0]!, heard[2]!], 6)!;
    expect(gap[1]!.start).toBeGreaterThan(gap[0]!.start);
    expect(gap[1]!.start).toBeLessThan(gap[2]!.start);
    // Too little in common: not trusted.
    expect(alignLyrics(LYRICS, [{ start: 0, end: 5, text: 'completely different words about trains' }], 6)).toBeNull();
    expect(alignLyrics('', heard, 6)).toBeNull();
    expect(linesFromSegments([{ start: 3, end: 4, text: ' b ' }, { start: 1, end: 2, text: 'a' }, { start: 5, end: 5, text: 'none' }], 6)).toEqual([
      { start: 1, end: 2, text: 'a', section: null }, { start: 3, end: 4, text: 'b', section: null },
    ]);
  });

  it('uses the listener\'s own word times, so an instrumental intro inside a segment does not pull the first line early', () => {
    // The listener's first segment starts at 0 and covers a 9-second intro; the singing starts at 9.1.
    const words = [['Flour', 9.1, 9.5], ['on', 9.5, 9.7], ['the', 9.7, 9.8], ['window', 9.8, 10.3], ['sill', 10.3, 10.8]] as const;
    const heard = [
      { start: 0, end: 10.8, text: 'Flour on the window sill', words: words.map(([text, start, end]) => ({ text, start, end })) },
      { start: 11.0, end: 12.5, text: 'The oven hums a lullaby,' },
      { start: 12.9, end: 14.6, text: 'and the moon comes in for pie.' },
    ];
    const lines = alignLyrics(LYRICS, heard, 15)!;
    expect(lines[0]!.start).toBeCloseTo(9.1, 1);
    // Without word times the same segment is shared out evenly and the first line starts near 0.
    expect(alignLyrics(LYRICS, heard.map(({ start, end, text }) => ({ start, end, text })), 15)![0]!.start).toBeLessThan(1);
  });

  it('cuts a song into sections for scenes, a returning chorus keeping its scene', () => {
    const line = (start: number, text: string, section: string): LyricLine => ({ start, end: start + 3, text, section });
    const lines = [
      line(8, 'verse one a', 'Verse 1'), line(12, 'verse one b', 'Verse 1'),
      line(20, 'chorus a', 'Chorus'), line(24, 'chorus b', 'Chorus'),
      line(40, 'verse two a', 'Verse 2'), line(44, 'verse two b', 'Verse 2'),
      line(60, 'chorus a', 'Chorus'), line(64, 'chorus b', 'Chorus'),
      line(80, 'bridge', 'Bridge'),
    ];
    const sections = lyricSections(lines, 100, 8);
    expect(sections.map((section) => [section.label, section.start, section.end, section.key])).toEqual([
      ['Verse 1', 0, 20, 'verse-1'], ['Chorus', 20, 40, 'chorus-2'], ['Verse 2', 40, 60, 'verse-3'], ['Chorus', 60, 80, 'chorus-2'], ['Bridge', 80, 100, 'bridge-5'],
    ]);
    // Never more scenes than allowed: the shortest borrow a neighbour's.
    expect(new Set(lyricSections(lines, 100, 2).map((section) => section.key)).size).toBe(2);
    expect(lyricSections(lines, 100, 2).map((section) => section.end - section.start).reduce((a, b) => a + b, 0)).toBe(100);
    // No headings: cut by time; no lines at all: one scene for the whole song.
    const plain = Array.from({ length: 12 }, (_unused, index) => ({ start: index * 10 + 2, end: index * 10 + 9, text: `line ${index}`, section: null }));
    const cut = lyricSections(plain, 120, 4);
    expect(cut.length).toBeGreaterThan(1);
    expect(new Set(cut.map((section) => section.key)).size).toBeLessThanOrEqual(4);
    expect(cut[0]!.start).toBe(0);
    expect(cut[cut.length - 1]!.end).toBe(120);
    expect(lyricSections([], 90, 8)).toEqual([{ label: 'Song', start: 0, end: 90, text: '', key: 'song' }]);
  });

  it('checks lines a client sends', () => {
    expect(cleanLyricLines([{ start: 1, end: 5, text: ' one ' }, { start: 3, end: 99, text: 'two', section: 'Chorus' }, { start: 4, end: 5, text: '  ' }], 6)).toEqual([
      // Two lines never show at once, and nothing runs past the end of the song.
      { start: 1, end: 3, text: 'one', section: null }, { start: 3, end: 6, text: 'two', section: 'Chorus' },
    ]);
    const bad = (input: unknown): string | undefined => {
      try {
        cleanLyricLines(input, 6);
      } catch (error) {
        return (error as { param?: string }).param;
      }
      return 'accepted';
    };
    expect(bad('x')).toBe('lines');
    expect(bad([{ start: -1, end: 2, text: 'a' }])).toBe('lines[0].start');
    expect(bad([{ start: 2, end: 2, text: 'a' }])).toBe('lines[0].end');
    expect(bad([{ start: 7, end: 8, text: 'a' }])).toBe('lines[0].start');
    expect(bad([{ start: 3, end: 4, text: 'a' }, { start: 1, end: 2, text: 'b' }])).toBe('lines[1].start');
    expect(bad([{ start: 1, end: 2, text: 'x'.repeat(201) }])).toBe('lines[0].text');
  });
});

describe('subtitle script and filter graph (pure)', () => {
  const lines = linesFromLrc(parseLrc(LRC), 6);

  it('formats colours, times and text for ASS', () => {
    expect(assColour('#FFCB58')).toBe('&H0058CBFF');
    expect(assColour('#FFFFFF', 0x70)).toBe('&H70FFFFFF');
    expect(assTime(0)).toBe('0:00:00.00');
    expect(assTime(3725.678)).toBe('1:02:05.68');
    expect(assText('a {\\b1}bold\\N move\nhere')).toBe('a (/b1)bold/N move here');
    expect(fitFontSize([{ text: 'short' }], 76, 900)).toBe(76);
    expect(fitFontSize([{ text: 'x'.repeat(80) }], 76, 900)).toBe(46);
    expect(fitFontSize([{ text: 'x'.repeat(400) }], 76, 900)).toBe(46);
  });

  it('lays out every style in every shape inside the frame', () => {
    for (const style of ['karaoke', 'visualiser', 'music_video'] as const) {
      for (const shape of ['tall', 'square', 'wide'] as const) {
        for (const cover of [true, false]) {
          const layout = lyricLayout(style, shape, cover);
          const { width, height } = LYRIC_VIDEO_SHAPES[shape];
          expect(layout).toMatchObject({ width, height });
          expect(layout.card === null).toBe(!cover || style === 'music_video');
          if (layout.card) {
            expect(layout.card.x - layout.card.size / 2).toBeGreaterThanOrEqual(0);
            expect(layout.card.x + layout.card.size / 2).toBeLessThanOrEqual(width);
            expect(layout.card.y - layout.card.size / 2).toBeGreaterThanOrEqual(0);
            expect(layout.card.y + layout.card.size / 2).toBeLessThanOrEqual(height);
          }
          expect(layout.lyrics.x - layout.lyrics.width / 2).toBeGreaterThanOrEqual(0);
          expect(layout.lyrics.x + layout.lyrics.width / 2).toBeLessThanOrEqual(width);
          expect(layout.wave !== null).toBe(style === 'visualiser');
          if (layout.wave) expect(layout.wave.x + layout.wave.width).toBeLessThanOrEqual(width);
        }
      }
    }
  });

  it('writes a karaoke script: each line waits below, is swept word by word, then lingers above', () => {
    const ass = buildAss({ style: 'karaoke', shape: 'tall', font: 'fraunces', accent: 'gold', title: 'Moonlit {Bakery}', showTitle: true, showLyrics: true, lines, duration: 6, cover: true });
    expect(ass).toContain('PlayResX: 1080\nPlayResY: 1920');
    expect(ass).toMatch(/Style: Sung,Fraunces,76,&H0058CBFF,&H00FFFFFF,/);
    // The sweep: a lead-in, then one \kf per word whose centiseconds add up to the line's length.
    const sung = ass.split('\n').filter((row) => row.includes(',Sung,'));
    expect(sung).toHaveLength(3);
    expect(sung[0]).toMatch(/^Dialogue: 2,0:00:00\.75,0:00:02\.20,Sung,,0,0,0,,\{\\an5\\pos\(540,1344\)\\fad\(180,220\)\}\{\\k25\}\{\\kf\d+\}Flour \{\\kf\d+\}on \{\\kf\d+\}the \{\\kf\d+\}window \{\\kf\d+\}sill$/);
    const total = [...sung[0]!.matchAll(/\\kf(\d+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
    expect(Math.abs(total - 120)).toBeLessThanOrEqual(3);
    // The second line follows at once: no lead-in, no fade in.
    expect(sung[1]).toMatch(/Dialogue: 2,0:00:02\.20,0:00:03\.60,Sung,,0,0,0,,\{\\an5\\pos\(540,1344\)\\fad\(0,220\)\}\{\\kf/);
    const dim = ass.split('\n').filter((row) => row.includes(',Dim,'));
    // Below while the line before is sung, above while the next is.
    expect(dim.some((row) => /0:00:01\.00,0:00:02\.20,Dim.*The oven hums a lullaby$/.test(row) && row.includes('\\pos(540,1480)'))).toBe(true);
    expect(dim.some((row) => /0:00:02\.20,0:00:03\.60,Dim.*Flour on the window sill$/.test(row) && row.includes('\\pos(540,1208)'))).toBe(true);
    // The title cannot open an override block; it is small at the top for the whole song.
    expect(ass).toMatch(/Dialogue: 0,0:00:00\.00,0:00:06\.00,Title,,0,0,0,,\{\\an5\\pos\(540,125\)\\fad\(600,600\)\}Moonlit \(Bakery\)/);
    expect(ass).not.toContain(',Intro,,');
    // A long intro shows the title large until the first line is near.
    const late = buildAss({ style: 'karaoke', shape: 'wide', font: 'figtree', accent: 'mint', title: 'Late', showTitle: true, showLyrics: true, lines: lines.map((line) => ({ ...line, start: line.start + 10, end: line.end + 10 })), duration: 16, cover: false });
    expect(late).toMatch(/Dialogue: 1,0:00:00\.00,0:00:09\.80,Intro,,0,0,0,,\{\\an5\\pos\(960,562\)/);
    expect(late).toMatch(/Style: Sung,Figtree Light,68,&H00C4E77F,&H00FFFFFF,[^,]+,[^,]+,-1,/);
    expect(buildAss({ style: 'karaoke', shape: 'tall', font: 'mono', accent: 'gold', title: 'x', showTitle: false, showLyrics: true, lines, duration: 6, cover: true })).not.toContain(',Title,,');
  });

  it('a visualiser shows the title, and the sung line only when asked', () => {
    const base = { style: 'visualiser' as const, shape: 'square' as const, font: 'fraunces' as const, accent: 'violet' as const, title: 'Moonlit Bakery', showTitle: true, lines, duration: 6, cover: true };
    const withWords = buildAss({ ...base, showLyrics: true });
    expect(withWords.split('\n').filter((row) => row.includes(',Sung,'))).toHaveLength(3);
    expect(withWords).not.toContain(',Dim,,');
    const without = buildAss({ ...base, showLyrics: false });
    expect(without).not.toContain(',Sung,,');
    expect(without).toMatch(/Title,,0,0,0,,\{\\an5\\pos\(540,645\)/);
  });

  it('builds the filter graph: push in, card, waveform, words', () => {
    const karaoke = lyricGraph({ style: 'karaoke', shape: 'tall', accent: 'gold', duration: 168, background: 0, film: false, card: 1, audio: 2, ass: '/tmp/a b/lyrics.ass', fontsDir: '/srv/fonts', cover: true });
    expect(karaoke).toBe([
      "[0:v]fps=30,scale=w='2*trunc(1080*(1+0.1*min(t/168.00,1))/2)':h='2*trunc(1920*(1+0.1*min(t/168.00,1))/2)':eval=frame:flags=bilinear,crop=1080:1920,setsar=1,format=yuv420p[bg]",
      '[bg][1:v]overlay=184:201:format=auto[carded]',
      '[carded]ass=/tmp/a b/lyrics.ass:fontsdir=/srv/fonts,format=yuv420p[out]',
    ].join(';'));
    const visualiser = lyricGraph({ style: 'visualiser', shape: 'wide', accent: 'mint', duration: 30, background: 0, film: false, card: null, audio: 1, ass: 'l.ass', fontsDir: 'f', cover: false });
    expect(visualiser).toContain('[1:a]aformat=channel_layouts=mono,showwaves=s=1536x324:mode=cline:rate=30:colors=0x7FE7C4:scale=sqrt:draw=full,format=rgba[wave]');
    expect(visualiser).toContain('[bg][wave]overlay=192:562:format=auto[waved]');
    expect(visualiser).not.toContain('[carded]');
    // A music video's background is a film: fitted, not zoomed.
    const film = lyricGraph({ style: 'music_video', shape: 'square', accent: 'gold', duration: 30, background: 0, film: true, card: null, audio: 1, ass: "it's.ass", fontsDir: 'C:/fonts', cover: false });
    expect(film).toMatch(/^\[0:v\]fps=30,scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080,setsar=1,format=yuv420p\[bg\];\[bg\]ass=/);
    // Characters that mean something to a filter graph are escaped in paths.
    expect(film).toContain("ass=it\\\\\\'s.ass:fontsdir=C\\\\:/fonts");
  });

  it('paints a background without a cover from a tiny picture on stdin', () => {
    const plain = backgroundArgs(null, 'wide', 'bg.png');
    expect(plain.input).toEqual(nightGradient());
    expect(plain.input).toHaveLength(8 * 8 * 3);
    expect(plain.args.join(' ')).toContain('-f rawvideo -pix_fmt rgb24 -s 8x8 -i pipe:0');
    expect(plain.args.join(' ')).toContain('scale=2150:1210');
    const cover = backgroundArgs('cover.png', 'tall', 'bg.png');
    expect(cover.input).toBeUndefined();
    expect(cover.args.join(' ')).toMatch(/-i cover\.png .*gblur=sigma=9,scale=1210:2150/);
  });

  it('asks for one scene per section and reads the answer', () => {
    const [system, user] = sceneMessages('Moonlit Bakery', 'dreamy lo-fi', [{ key: 'verse-1', label: 'Verse', text: 'Flour on the window sill' }, { key: 'chorus-2', label: 'Chorus', text: '' }]);
    expect(system?.content).toMatch(/one entry per key you are given/);
    expect(user?.content).toBe('Song: Moonlit Bakery\nMusical style: dreamy lo-fi\n\nkey: verse-1 (Verse)\nFlour on the window sill\nkey: chorus-2 (Chorus)\n(no words: instrumental)');
    const answer = 'Sure!\n{"scenes": [{"key": "verse-1", "prompt": "A small bakery at night,  flour drifting in moonlight."}, {"key": "nope", "prompt": "ignored scene"}, {"key": "chorus-2", "prompt": "x"}]}';
    expect([...parseScenes(answer, ['verse-1', 'chorus-2'])]).toEqual([['verse-1', 'A small bakery at night, flour drifting in moonlight.']]);
    expect(parseScenes('no json here', ['verse-1']).size).toBe(0);
    expect(fallbackScenePrompt('Moonlit Bakery', 'dreamy lo-fi', { label: 'Verse', text: 'Flour on the window sill\nThe oven hums' })).toBe('Cinematic illustration for the song "Moonlit Bakery", showing: Flour on the window sill, The oven hums, in the mood of dreamy lo-fi, soft light, rich colour, no text');
  });

  it('loops a scene forwards and backwards and plays each for its section', () => {
    const loop = sceneLoopArgs('clip.mp4', 'tall', 'loop.mp4', 4);
    expect(loop[loop.indexOf('-filter_complex') + 1]).toMatch(/^\[0:v\]fps=30,scale=1080:1920:force_original_aspect_ratio=increase:flags=bicubic,crop=1080:1920,setsar=1,split\[a\]\[b\];\[b\]reverse\[r\];\[a\]\[r\]concat=n=2:v=1:a=0,/);
    expect(loop[loop.indexOf('-threads') + 1]).toBe('4');
    const film = filmArgs([{ file: 'a.mp4', seconds: 20 }, { file: 'b.mp4', seconds: 12.5 }], 'film.mp4', 2);
    expect(film.filter((arg) => arg === '-stream_loop')).toHaveLength(2);
    expect(film[film.indexOf('-filter_complex') + 1]).toBe('[0:v]trim=duration=20,setpts=PTS-STARTPTS[s0];[1:v]trim=duration=12.5,setpts=PTS-STARTPTS[s1];[s0][s1]concat=n=2:v=1:a=0[out]');
  });

  it('ships the fonts the renderer asks for', () => {
    for (const file of ['fraunces-latin-wght-normal.woff2', 'figtree-latin-wght-normal.woff2', 'jetbrains-mono-latin-wght-normal.woff2']) expect(existsSync(join(LYRIC_FONTS_DIR, file)), file).toBe(true);
  });
});

function wav(seconds: number, lead: Buffer = Buffer.alloc(0), rate = 22050): Buffer {
  const pcm = Buffer.alloc(Math.floor(seconds * rate) * 2);
  for (let n = 0; n < pcm.length / 2; n += 1) pcm.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * (180 + 60 * Math.sin(n / 2000)) * n) / rate)), n * 2);
  lead.copy(pcm);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8, 'latin1'); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36, 'latin1'); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

describe.skipIf(!hasFfmpeg)('lyric video end to end (fake workers)', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let soundOnly: string;
  let ask: MockInstance<LyricVideoService['ask']>;

  beforeAll(async () => {
    ask = vi.spyOn(LyricVideoService.prototype, 'ask');
    const valid = (kind: string, files: { name: string; bytes?: number }[], extra: Record<string, unknown> = {}): Record<string, unknown> => fakeModel({ kind, eligible: [1, 2, 3, 0], vram_mb: 8000, files, duration_s: 0.15, args: ['--valid-media'], extra });
    server = await startGenServer({
      workerPortBase: 9780,
      models: machineModels({
        'music-ace': valid('music', [{ name: 'audio.wav', bytes: 9600 }]),
        'music-levo': valid('music', [{ name: 'audio.wav', bytes: 9600 }]),
        image: valid('image', [{ name: 'image.png', bytes: 4096 }]),
        video: valid('video', [{ name: 'video.mp4', bytes: 65536 }, { name: 'poster.jpg' }, { name: 'last.png' }], { idle_ttl_s: 2 }),
      }),
    });
    key = server.createKey({ name: 'owner', daily_job_quota: 500 }).key;
    other = server.createKey({ name: 'other' }).key;
    soundOnly = server.createKey({ name: 'sound only', scopes: ['sound'] }).key;
  }, 180_000);
  afterEach(() => {
    ask.mockReset();
    ask.mockImplementation(async () => { throw new Error('no answer set up'); });
  });
  afterAll(async () => {
    ask?.mockRestore();
    await server?.close();
  });

  const dirOf = (kind: string, id: string): string => join(server.home, 'outputs', kind, id);
  /** A finished song with six seconds of real audio; `lrc` writes ACE-Step's timed lyrics beside it. */
  async function makeSong(options: { who?: string; lrc?: boolean; cover?: boolean; instrumental?: boolean; engine?: string; name?: string } = {}): Promise<Record<string, any>> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const who = options.who ?? key;
    const created = await server.call('/v1/music', { key: who, body: { prompt: 'dreamy lo-fi lullaby', ...(options.instrumental ? { instrumental: true } : { lyrics: LYRICS }), variations: 1, cover: options.cover === true, name: options.name ?? 'Moonlit Bakery', ...(options.engine ? { engine: options.engine } : {}) } });
    expect(created.status, created.text).toBe(202);
    const done = await waitJob(server, who, created.json.id, { timeoutMs: 40_000 });
    expect(done.state, JSON.stringify(done.error)).toBe('succeeded');
    writeFileSync(join(dirOf('music', done.id), 'audio.wav'), wav(6));
    if (options.lrc) writeFileSync(join(dirOf('music', done.id), 'lyrics.lrc'), LRC);
    return done;
  }
  const hiddenJobs = (): number => (server.app.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE json_extract(params, '$.meta.lyric_scene') IS NOT NULL OR (kind = 'voice' AND json_extract(params, '$.meta.logical_op') = 'stt')")?.n ?? 0);

  it('renders a karaoke video from the song\'s timed lyrics, next to the song', async () => {
    const song = await makeSong({ lrc: true, cover: true });
    // Wait for the draft cover so the video has its card.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const cover = (await server.call(`/v1/music/${song.id}/cover/versions`, { key })).json;
      if (cover.current) break;
      if (Date.now() > deadline) throw new Error('no cover');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const options = await server.call(`/v1/music/${song.id}/lyric-video`, { key });
    expect(options.status, options.text).toBe(200);
    expect(options.json).toMatchObject({ job_id: song.id, title: 'Moonlit Bakery', duration: 6, available: true, timing: 'lrc', can_transcribe: false, instrumental: false, license_note: null, audio_url: `/v1/jobs/${song.id}/audio`, videos: [] });
    expect(options.json.cover_url).toMatch(new RegExp(`^/v1/music/${song.id}/cover\\?version=`));
    expect(options.json.lines).toHaveLength(3);
    expect(options.json.styles.map((style: { id: string; available: boolean }) => [style.id, style.available])).toEqual([['karaoke', true], ['visualiser', true], ['music_video', true]]);
    expect(options.json.shapes).toEqual([{ id: 'tall', label: '9:16 tall', width: 1080, height: 1920 }, { id: 'square', label: '1:1', width: 1080, height: 1080 }, { id: 'wide', label: '16:9', width: 1920, height: 1080 }]);
    expect(options.json.sections.map((section: { label: string }) => section.label)).toEqual(['Verse', 'Chorus']);

    const made = await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: { style: 'karaoke', shape: 'square' } });
    expect(made.status, made.text).toBe(202);
    expect(made.json).toMatchObject({ kind: 'video', parent_id: song.id, name: 'Moonlit Bakery (karaoke video)' });
    const video = await waitJob(server, key, made.json.id, { timeoutMs: 120_000 });
    expect(video.state, JSON.stringify(video.error)).toBe('succeeded');
    expect(video.params).toMatchObject({ mode: 'lyric_video', width: 1080, height: 1080, fps: 30, seconds: 6, commercial_use: true });
    expect(lyricVideoInfoOf(video.params)).toMatchObject({ source_job_id: song.id, style: 'karaoke', shape: 'square', font: 'fraunces', accent: 'gold', title: 'Moonlit Bakery', timing: 'lrc', lines: 3 });
    expect(video.files.map((file: { name: string }) => file.name)).toEqual(['video.mp4', 'poster.jpg', 'last.png']);
    expect(video.metadata).toMatchObject({ width: 1080, height: 1080, fps: 30, duration: 6, audio: true, lines: 3, timing: 'lrc' });
    const probe = await probeMedia(join(dirOf('video', video.id), 'video.mp4'));
    expect(probe).toMatchObject({ hasVideo: true, hasAudio: true, width: 1080, height: 1080, fps: 30 });
    expect(Math.abs((probe?.duration ?? 0) - 6)).toBeLessThan(0.2);
    // The work folder is gone; the video plays through the ordinary routes and is listed with the song.
    expect(existsSync(join(dirOf('video', video.id), 'work'))).toBe(false);
    expect((await server.call(`/v1/jobs/${video.id}/video`, { key })).status).toBe(200);
    expect((await server.call(`/v1/jobs/${video.id}/poster`, { key })).status).toBe(200);
    expect((await server.call(`/v1/music/${song.id}/lyric-video`, { key })).json.videos).toMatchObject([{ job_id: video.id, state: 'succeeded', style: 'karaoke', shape: 'square' }]);
    // The song is as it was.
    expect((await waitJob(server, key, song.id)).params).toEqual(song.params);
  }, 180_000);

  it('listens to a song without timed lyrics and lines the words up with the written lyrics', async () => {
    const song = await makeSong();
    const before = await server.call(`/v1/music/${song.id}/lyric-video`, { key });
    expect(before.json).toMatchObject({ timing: 'none', lines: [], can_transcribe: true, cover_url: null });
    expect(before.json.styles[0]).toMatchObject({ id: 'karaoke', available: false, reason: expect.stringMatching(/listen to it first/) });
    // What the (fake) listener hears is told in the vocals file.
    const told = { text: 'flower on the window sill the oven hums a lullaby and the moon comes in for pie', language: 'en', segments: [
      { start: 1.0, end: 2.1, text: 'flower on the window sill' }, { start: 2.3, end: 3.5, text: 'The oven hums a lullaby,' }, { start: 3.9, end: 5.6, text: 'and the moon comes in for pie.' },
    ] };
    writeFileSync(join(dirOf('music', song.id), 'vocals.wav'), wav(6, Buffer.from(`FAKE-STT:${JSON.stringify(told)}\0`)));
    const heard = await server.call(`/v1/music/${song.id}/lyric-video/lines`, { key, body: {} });
    expect(heard.status, heard.text).toBe(200);
    expect(heard.json).toMatchObject({ timing: 'aligned', can_transcribe: false });
    expect(heard.json.lines.map((line: LyricLine) => [line.text, line.section])).toEqual([['Flour on the window sill', 'Verse'], ['The oven hums a lullaby', 'Verse'], ['and the moon comes in for pie', 'Chorus']]);
    expect(heard.json.styles[0]).toMatchObject({ id: 'karaoke', available: true });
    expect(hiddenJobs()).toBe(0);
    // Kept with the song: asked again, nobody listens twice.
    const jobsBefore = server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage_events')?.n;
    expect((await server.call(`/v1/music/${song.id}/lyric-video/lines`, { key, body: {} })).json.timing).toBe('aligned');
    expect(server.app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage_events')?.n).toBe(jobsBefore);

    // A tall video with the user's own corrected lines, no cover (the night gradient), another font and colour.
    const lines = heard.json.lines.map((line: LyricLine, index: number) => (index === 0 ? { ...line, text: 'Flour on the windowsill' } : line));
    const made = await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: { shape: 'tall', font: 'figtree', accent: 'mint', title: 'Bakery at night', lines, name: 'Bakery (tall)' } });
    expect(made.status, made.text).toBe(202);
    const video = await waitJob(server, key, made.json.id, { timeoutMs: 120_000 });
    expect(video.state, JSON.stringify(video.error)).toBe('succeeded');
    expect(video).toMatchObject({ name: 'Bakery (tall)', parent_id: song.id });
    expect(lyricVideoInfoOf(video.params)).toMatchObject({ shape: 'tall', font: 'figtree', accent: 'mint', title: 'Bakery at night', timing: 'edited', lines: 3 });
    expect(await probeMedia(join(dirOf('video', video.id), 'video.mp4'))).toMatchObject({ hasAudio: true, width: 1080, height: 1920 });
  }, 180_000);

  it('a render of a song nobody listened to yet listens first; a song with no words falls back by style', async () => {
    const song = await makeSong({ name: 'Unheard' });
    const told = { text: 'la la', segments: [{ start: 1, end: 3, text: 'something else entirely' }] };
    writeFileSync(join(dirOf('music', song.id), 'vocals.wav'), wav(6, Buffer.from(`FAKE-STT:${JSON.stringify(told)}\0`)));
    const made = await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: { style: 'karaoke', shape: 'wide' } });
    expect(made.status, made.text).toBe(202);
    const video = await waitJob(server, key, made.json.id, { timeoutMs: 120_000 });
    expect(video.state, JSON.stringify(video.error)).toBe('succeeded');
    // The words did not match the written lyrics: shown as heard, and the song says so.
    expect(lyricVideoInfoOf(video.params)).toMatchObject({ timing: 'heard', lines: 1 });
    expect((await server.call(`/v1/music/${song.id}/lyric-video`, { key })).json).toMatchObject({ timing: 'heard', lines: [{ start: 1, end: 3, text: 'something else entirely' }] });
    expect(await probeMedia(join(dirOf('video', video.id), 'video.mp4'))).toMatchObject({ width: 1920, height: 1080 });

    // An instrumental: no karaoke, but a visualiser.
    const tune = await makeSong({ instrumental: true, name: 'Night Shift' });
    const options = (await server.call(`/v1/music/${tune.id}/lyric-video`, { key })).json;
    expect(options).toMatchObject({ instrumental: true, can_transcribe: false });
    expect(options.styles[0]).toMatchObject({ id: 'karaoke', available: false, reason: expect.stringMatching(/instrumental/) });
    const refused = await server.call(`/v1/music/${tune.id}/lyric-video`, { key, body: { style: 'karaoke' } });
    expect(refused.status).toBe(422);
    expect(refused.json.error.message).toMatch(/pick the visualiser/);
    expect((await server.call(`/v1/music/${tune.id}/lyric-video/lines`, { key, body: {} })).status).toBe(422);
    const wave = await server.call(`/v1/music/${tune.id}/lyric-video`, { key, body: { style: 'visualiser', shape: 'square', accent: 'rose' } });
    expect(wave.status, wave.text).toBe(202);
    const visual = await waitJob(server, key, wave.json.id, { timeoutMs: 120_000 });
    expect(visual.state, JSON.stringify(visual.error)).toBe('succeeded');
    expect(visual).toMatchObject({ name: 'Night Shift (visualiser)' });
    expect(visual.metadata).toMatchObject({ lines: 0, audio: true });
  }, 240_000);

  it('makes a music video: a scene per section painted, animated and looped under the words, in the batch class', async () => {
    const song = await makeSong({ lrc: true, name: 'Scenes' });
    ask.mockImplementation(async () => '{"scenes": [{"key": "verse-1", "prompt": "A small bakery at night, flour drifting in moonlight."}]}');
    const gen = server.generators.api!.gen;
    const images = vi.spyOn(gen, 'images');
    const videos = vi.spyOn(gen, 'videos');
    try {
      const made = await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: { style: 'music_video', shape: 'wide', scenes: [{ key: 'chorus-2', label: 'Chorus', prompt: 'The moon leaning in through a kitchen window.' }] } });
      expect(made.status, made.text).toBe(202);
      expect(made.json).toMatchObject({ name: 'Scenes (music video)', class: 'batch' });
      const video = await waitJob(server, key, made.json.id, { timeoutMs: 180_000 });
      expect(video.state, JSON.stringify(video.error)).toBe('succeeded');
      // The model was asked only for the scene the user did not write.
      expect(ask).toHaveBeenCalledTimes(1);
      expect(ask.mock.calls[0]![1][1]!.content).toMatch(/key: verse-1 \(Verse\)\nFlour on the window sill\nThe oven hums a lullaby$/);
      const info = lyricVideoInfoOf(video.params)!;
      expect(info.scenes).toMatchObject([
        { key: 'verse-1', label: 'Verse', prompt: 'A small bakery at night, flour drifting in moonlight.' },
        { key: 'chorus-2', label: 'Chorus', prompt: 'The moon leaning in through a kitchen window.' },
      ]);
      // One picture and one clip per scene, wide, at batch priority, hidden.
      expect(images).toHaveBeenCalledTimes(2);
      expect(images.mock.calls[0]![0]).toMatchObject({ cls: 'batch' });
      expect(images.mock.calls[0]![1]).toMatchObject({ prompt: 'A small bakery at night, flour drifting in moonlight.', width: 1280, height: 720 });
      expect(videos).toHaveBeenCalledTimes(2);
      expect(videos.mock.calls[1]![0]).toMatchObject({ cls: 'batch' });
      expect(videos.mock.calls[1]![1]).toMatchObject({ aspect: '16:9', seconds: 5, quality: 'fast', resolution: '480p', prompt: expect.stringMatching(/^The moon leaning in through a kitchen window\. Slow, gentle movement/) });
      expect(video.files.map((file: { name: string }) => file.name)).toEqual(['video.mp4', 'poster.jpg', 'last.png', 'scene-verse-1.mp4', 'scene-chorus-2.mp4']);
      const probe = await probeMedia(join(dirOf('video', video.id), 'video.mp4'));
      expect(probe).toMatchObject({ hasAudio: true, width: 1920, height: 1080 });
      expect(Math.abs((probe?.duration ?? 0) - 6)).toBeLessThan(0.2);
      // The scenes live with the video; their picture and clip jobs are gone and never showed in the library.
      expect(hiddenJobs()).toBe(0);
    } finally {
      images.mockRestore();
      videos.mockRestore();
    }
    // Without the language model every scene gets the plain prompt, and the video is still made.
    ask.mockImplementation(async () => { throw new Error('the model is busy'); });
    const plain = await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: { style: 'music_video', shape: 'square' } });
    const second = await waitJob(server, key, plain.json.id, { timeoutMs: 180_000 });
    expect(second.state, JSON.stringify(second.error)).toBe('succeeded');
    expect(lyricVideoInfoOf(second.params)!.scenes![0]!.prompt).toMatch(/^Cinematic illustration for the song "Scenes", showing: Flour on the window sill/);
  }, 420_000);

  it('refuses what cannot be done and says who may not post what', async () => {
    const song = await makeSong({ lrc: true });
    const bad = async (body: Record<string, unknown>, who = key, id = song.id): Promise<{ status: number; message: string; param?: string }> => {
      const r = await server.call(`/v1/music/${id}/lyric-video`, { key: who, body });
      return { status: r.status, message: r.json?.error?.message ?? '', param: r.json?.error?.param };
    };
    expect(await bad({ style: 'slideshow' })).toMatchObject({ status: 422, param: 'style' });
    expect(await bad({ shape: 'round' })).toMatchObject({ status: 422, param: 'shape' });
    expect(await bad({ font: 'comic' })).toMatchObject({ status: 422, param: 'font' });
    expect(await bad({ accent: 'beige' })).toMatchObject({ status: 422, param: 'accent' });
    expect(await bad({ show_title: 'yes' })).toMatchObject({ status: 422, param: 'show_title' });
    expect(await bad({ title: 'x'.repeat(81) })).toMatchObject({ status: 422, param: 'title' });
    expect(await bad({ lines: [{ start: 3, end: 2, text: 'a' }] })).toMatchObject({ status: 422, param: 'lines[0].end' });
    expect(await bad({ style: 'music_video', scenes: [{ key: 'a', prompt: 'x' }] })).toMatchObject({ status: 422, param: 'scenes[0]' });
    expect((await bad({}, other)).status).toBe(404);
    expect((await server.call(`/v1/music/${song.id}/lyric-video`, { key: other })).status).toBe(404);
    expect((await server.call('/v1/music/mus_doesnotexist1234/lyric-video', { key })).status).toBe(404);
    expect((await server.call(`/v1/music/${song.id}/lyric-video`, { key, body: {}, headers: { 'x-moonpie-incognito': '1' } })).status).toBe(409);
    // A key with only the sound scope makes karaoke videos of its own songs, not music videos.
    const own = await makeSong({ who: soundOnly, lrc: true, name: 'Mine' });
    const options = (await server.call(`/v1/music/${own.id}/lyric-video`, { key: soundOnly })).json;
    expect(options.styles[2]).toMatchObject({ id: 'music_video', available: false, reason: expect.stringMatching(/images and video scopes/) });
    expect(await bad({ style: 'music_video' }, soundOnly, own.id)).toMatchObject({ status: 403 });
    // A LeVo song may not be used commercially: the options say so and the video carries it.
    const levo = await makeSong({ engine: 'levo', lrc: true, name: 'Personal' });
    expect((await server.call(`/v1/music/${levo.id}/lyric-video`, { key })).json.license_note).toMatch(/personal, research and education use only/);
    const made = await server.call(`/v1/music/${levo.id}/lyric-video`, { key, body: { shape: 'square' } });
    expect(made.status, made.text).toBe(202);
    expect(made.json.params).toMatchObject({ commercial_use: false });
    // Cancelled while it renders: no video is left behind.
    expect((await server.call(`/v1/jobs/${made.json.id}/cancel`, { key, method: 'POST' })).status).toBeLessThan(300);
    const stopped = await waitJob(server, key, made.json.id, { timeoutMs: 60_000 });
    expect(['cancelled', 'succeeded']).toContain(stopped.state);
  }, 240_000);
});
