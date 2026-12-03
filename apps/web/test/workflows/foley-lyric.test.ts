/**
 * Foley and Lyric Video in the web app: the dialogs' pure models (cue rows, what is kept, what is sent; what the
 * lyric preview shows at a moment), which cards offer the actions, and the mock server's routes end to end.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  foleyInfoOf, lyricLayout, lyricVideoInfoOf,
  type FoleyInfo, type FoleyOptions, type FoleyProposal, type JobCreated, type JobView, type LyricLine, type LyricSection, type LyricVideoOptions,
} from './shared';
import { addRow, cueTime, dbLabel, engineFor, keepsSound, keptRows, moveCue, nextCueId, rowsFromCues, setCueTimes, sheetProblem, stretchCue, summarise, timelineTicks, toRequest as foleyRequest, type CueRow } from '../../src/pages/workflows/foley/model';
import { defaultSettings, frameAt, previewBox, renderEstimate, sceneRows, setLineStart, setLineText, toRequest as lyricRequest, waveWindow } from '../../src/pages/workflows/lyric-video/model';
import { askFoley, askLyricVideo, canFoley, canLyricVideo, closeAsked, isSounded, resetWorkflowHost, setWorkflowHost, workflowAsk } from '../../src/pages/workflows/media-host';
import { WORKFLOWS, workflowBySlug } from '../../src/pages/workflows/registry';
import { harness } from '../contract/harness';


const row = (over: Partial<CueRow> = {}): CueRow => ({ id: 'c1', start: 1, end: 2, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -6, enabled: true, redo: false, ...over });

describe('Foley cue sheet model', () => {
  it('moves and stretches a cue inside the clip', () => {
    expect(moveCue(row(), 0.5, 5)).toMatchObject({ start: 1.5, end: 2.5 });
    expect(moveCue(row(), 99, 5)).toMatchObject({ start: 4, end: 5 });
    expect(moveCue(row(), -99, 5)).toMatchObject({ start: 0, end: 1 });
    expect(stretchCue(row(), 1.25, 5)).toMatchObject({ start: 1, end: 3.25 });
    expect(stretchCue(row(), -99, 5)).toMatchObject({ end: 1.2 });
    expect(stretchCue(row(), 99, 5)).toMatchObject({ end: 5 });
    // A bed cannot be stretched past what its engine makes.
    expect(stretchCue(row({ start: 0, end: 20, engine: 'moss' }), 99, 60)).toMatchObject({ end: 30 });
    expect(setCueTimes(row(), 3, 2, 5)).toMatchObject({ start: 3, end: 3.2 });
    expect(setCueTimes(row(), Number.NaN, 9, 5)).toMatchObject({ start: 1, end: 5 });
    expect(engineFor(row({ start: 0, end: 50, engine: 'sa3' }), 60)).toBe('moss');
    expect(engineFor(row(), 5)).toBe('sa3');
  });

  it('adds rows with free ids', () => {
    const rows = addRow([row(), row({ id: 'c3' })], 5);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ id: 'c4', start: 2, end: 3, description: '', engine: 'sa3', enabled: true });
    expect(nextCueId([{ id: 'c2' }])).toBe('c3');
    expect(addRow([], 0.6)[0]).toMatchObject({ start: 0, end: 0.6 });
  });

  it('knows which sounds a sounded clip keeps, as the server does', () => {
    const take: FoleyInfo = {
      source_job_id: 'vid_a', master_db: 0, original_db: null,
      cues: [
        { ...row({ id: 'c1' }), sound: 'made' },
        { ...row({ id: 'c2', description: 'Steady rain', engine: 'moss', start: 0, end: 5 }), sound: 'reused' },
        { ...row({ id: 'c3', description: 'Trumpet', engine: 'ace', enabled: false }), sound: 'waiting' },
      ],
    };
    const urls = { c1: '/a', c2: '/b' };
    const rows = rowsFromCues(take.cues);
    expect([...keptRows(rows, take, urls)]).toEqual([0, 1]);
    // Moved and turned down: kept. Redo, new words, another engine or length: made.
    expect(keepsSound({ ...rows[0]!, start: 3, end: 4, gain_db: -12 }, take.cues[0], true)).toBe(true);
    expect(keepsSound({ ...rows[0]!, redo: true }, take.cues[0], true)).toBe(false);
    expect(keepsSound({ ...rows[0]!, description: 'A gate squeaks' }, take.cues[0], true)).toBe(false);
    expect(keepsSound({ ...rows[0]!, end: 3 }, take.cues[0], true)).toBe(false);
    expect(keepsSound(rows[0]!, take.cues[0], false)).toBe(false);
    // A silent clip keeps nothing; ticking the score makes one sound.
    expect(keptRows(rows, null, urls).size).toBe(0);
    const ticked = rows.map((r) => ({ ...r, enabled: true }));
    expect(summarise(ticked, keptRows(ticked, take, urls))).toMatchObject({ sounds: 3, toMake: 1 });
    expect(summarise(rows, keptRows(rows, take, urls)).label).toBe('2 sounds · new mix only, a few seconds');
    expect(summarise(rows, new Set()).label).toMatch(/^2 sounds · about \d+ s$/);
    expect(summarise(ticked, keptRows(ticked, take, urls)).label).toMatch(/^3 sounds, 1 to make · about \d+ s$/);
    expect(summarise(rows.map((r) => ({ ...r, enabled: false })), new Set()).label).toBe('Nothing ticked');
  });

  it('reports the first problem in the server\'s words, with its row', () => {
    expect(sheetProblem([row()], 5, 8, () => true)).toBeNull();
    expect(sheetProblem([row(), row({ id: 'c2', description: '' })], 5, 8, () => true)).toEqual({ message: 'Describe the sound of each cue', row: 1 });
    expect(sheetProblem([row({ enabled: false })], 5, 8, () => true)).toEqual({ message: 'Tick at least one cue', row: null });
    expect(sheetProblem([row()], 5, 8, () => false)?.message).toMatch(/not installed/);
    expect(sheetProblem([row(), row({ id: 'c2' })], 5, 1, () => true)?.message).toBe('At most 1 cues');
  });

  it('sends the sheet as the server reads it', () => {
    const body = foleyRequest([row({ description: '  Old   door ', redo: true }), row({ id: 'c2', enabled: false })], { master_db: -3, original_db: undefined, saw: 'An alley.' });
    expect(body).toEqual({
      cues: [
        { id: 'c1', start: 1, end: 2, description: 'Old door', engine: 'sa3', gain_db: -6, enabled: true, redo: true },
        { id: 'c2', start: 1, end: 2, description: 'Old wooden door creaks open', engine: 'sa3', gain_db: -6, enabled: false },
      ],
      master_db: -3, saw: 'An alley.',
    });
    expect(foleyRequest([row()], { master_db: 0, original_db: null, saw: null })).toMatchObject({ original_db: null });
    expect(cueTime(1.25)).toBe('1.3');
    expect(dbLabel(3)).toBe('+3 dB');
    expect(dbLabel(-6)).toBe('-6 dB');
    expect(timelineTicks(5)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(timelineTicks(48)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45]);
    expect(timelineTicks(600).length).toBeLessThanOrEqual(11);
  });
});

const LINES: LyricLine[] = [
  { start: 4, end: 7.5, text: 'Flour on the window sill', section: 'Verse' },
  { start: 7.5, end: 11, text: 'The oven hums a lullaby', section: 'Verse' },
  { start: 16, end: 19, text: 'Oh, moonlit bakery', section: 'Chorus' },
];
const SECTIONS: LyricSection[] = [
  { label: 'Verse', start: 0, end: 15, text: 'Flour on the window sill\nThe oven hums a lullaby', key: 'verse-1' },
  { label: 'Chorus', start: 15, end: 30, text: 'Oh, moonlit bakery', key: 'chorus-2' },
  { label: 'Chorus', start: 30, end: 40, text: 'Oh, moonlit bakery', key: 'chorus-2' },
];

describe('Lyric Video preview model', () => {
  it('shows what the renderer shows at a moment', () => {
    // A long intro: the title large; the first line waits below three seconds ahead.
    expect(frameAt(LINES, 0.5, 'karaoke', SECTIONS)).toMatchObject({ intro: true, current: null, above: null, below: null, section: { label: 'Verse' } });
    expect(frameAt(LINES, 2, 'karaoke')).toMatchObject({ intro: true, below: 'Flour on the window sill' });
    // Sung: the words swept by syllables; the next line waits below.
    const first = frameAt(LINES, 5, 'karaoke');
    expect(first).toMatchObject({ intro: false, above: null, below: 'The oven hums a lullaby' });
    expect(first.current?.map((w) => w.text)).toEqual(['Flour', 'on', 'the', 'window', 'sill']);
    expect(first.current?.[0]?.sung).toBe(1);
    expect(first.current?.[4]?.sung).toBe(0);
    expect(first.current?.some((w) => w.sung > 0 && w.sung < 1)).toBe(true);
    // The line comes in a quarter second early, nothing sung yet.
    expect(frameAt(LINES, 3.9, 'karaoke').current?.every((w) => w.sung === 0)).toBe(true);
    // The second line: the first lingers above; the chorus is more than three seconds away, so nothing waits yet.
    expect(frameAt(LINES, 8, 'karaoke')).toMatchObject({ above: 'Flour on the window sill', below: null });
    // In the break: nothing sung; the chorus waits from three seconds before it.
    expect(frameAt(LINES, 12, 'karaoke')).toMatchObject({ current: null, above: null, below: null });
    expect(frameAt(LINES, 14, 'karaoke')).toMatchObject({ current: null, below: 'Oh, moonlit bakery' });
    // After a break the line before does not linger.
    expect(frameAt(LINES, 17, 'karaoke', SECTIONS)).toMatchObject({ above: null, below: null, section: { key: 'chorus-2' } });
    // A visualiser shows the sung line only; no intro, nothing dim.
    expect(frameAt(LINES, 8, 'visualiser')).toMatchObject({ intro: false, above: null, below: null });
    expect(frameAt(LINES, 8, 'visualiser').current).not.toBeNull();
    expect(frameAt([], 3, 'karaoke')).toMatchObject({ intro: true, current: null });
  });

  it('uses the renderer\'s frame size, layout and font size', () => {
    const box = previewBox({ style: 'karaoke', shape: 'tall', font: 'fraunces', showLyrics: true }, LINES, true);
    expect(box).toMatchObject({ width: 1080, height: 1920, size: 76 });
    expect(box.layout).toEqual(lyricLayout('karaoke', 'tall', true));
    expect(previewBox({ style: 'karaoke', shape: 'wide', font: 'mono', showLyrics: true }, [{ start: 0, end: 1, text: 'x'.repeat(70) }], false).size).toBeLessThan(68);
    // A visualiser without its sung line is not shrunk by the lyrics.
    expect(previewBox({ style: 'visualiser', shape: 'square', font: 'fraunces', showLyrics: false }, [{ start: 0, end: 1, text: 'x'.repeat(200) }], true).size).toBe(40);
  });

  it('draws the waveform strip from the song\'s peaks', () => {
    const peaks = Array.from({ length: 100 }, (_unused, i) => (i < 50 ? 0.25 : 1));
    const bars = waveWindow(peaks, 10, 5, 9, 2);
    expect(bars).toHaveLength(9);
    expect(bars[0]).toBeCloseTo(0.5, 2);
    expect(bars[8]).toBe(1);
    // Before the start and past the end there is silence.
    expect(waveWindow(peaks, 10, 0, 5, 2)[0]).toBe(0);
    expect(waveWindow([], 10, 5, 4)).toEqual([0, 0, 0, 0]);
  });

  it('edits lines without letting them cross', () => {
    const moved = setLineStart(LINES, 1, 6, 30);
    expect(moved[1]).toMatchObject({ start: 6 });
    expect(moved[0]).toMatchObject({ end: 6 });
    expect(setLineStart(LINES, 1, 1, 30)[1]?.start).toBe(4.1);
    expect(setLineStart(LINES, 1, 99, 30)[1]?.start).toBe(15.9);
    expect(setLineStart(LINES, 1, Number.NaN, 30)).toEqual(LINES);
    expect(setLineText(LINES, 0, 'Flour on the windowsill')[0]?.text).toBe('Flour on the windowsill');
  });

  it('lists each scene once and sends only what was chosen', () => {
    expect(sceneRows(SECTIONS, { 'chorus-2': 'The moon in a window.' })).toEqual([
      { key: 'verse-1', label: 'Verse', prompt: '', seconds: 15, text: 'Flour on the window sill\nThe oven hums a lullaby' },
      { key: 'chorus-2', label: 'Chorus', prompt: 'The moon in a window.', seconds: 25, text: 'Oh, moonlit bakery' },
    ]);
    const options = { title: 'Moonlit Bakery', styles: [{ id: 'karaoke', label: 'Karaoke', hint: '', available: false, reason: 'x' }, { id: 'visualiser', label: 'Visualiser', hint: '', available: true, reason: null }] } as Pick<LyricVideoOptions, 'title' | 'styles'>;
    // The first style that works is picked.
    const settings = defaultSettings(options);
    expect(settings).toMatchObject({ style: 'visualiser', shape: 'tall', font: 'fraunces', accent: 'gold', title: 'Moonlit Bakery', showTitle: true });
    expect(lyricRequest(settings, { editedLines: null, prompts: {}, sections: SECTIONS, songTitle: 'Moonlit Bakery' })).toEqual({ style: 'visualiser', shape: 'tall', font: 'fraunces', accent: 'gold', show_title: true, show_lyrics: true });
    const video = lyricRequest({ ...settings, style: 'music_video', title: ' Bakery at night ', shape: 'wide' }, { editedLines: [{ ...LINES[0]!, text: ' Flour ' }, { ...LINES[1]!, text: '  ' }], prompts: { 'chorus-2': ' The moon in a window. ', 'verse-1': 'no' }, sections: SECTIONS, songTitle: 'Moonlit Bakery' });
    expect(video).toEqual({
      style: 'music_video', shape: 'wide', font: 'fraunces', accent: 'gold', title: 'Bakery at night', show_title: true,
      lines: [{ start: 4, end: 7.5, text: 'Flour', section: 'Verse' }],
      scenes: [{ key: 'chorus-2', label: 'Chorus', prompt: 'The moon in a window.' }],
    });
    expect(renderEstimate(30, 'karaoke', 0)).toBe('under a minute on the CPU');
    expect(renderEstimate(120, 'karaoke', 0)).toBe('about a minute and a half on the CPU');
    expect(renderEstimate(300, 'visualiser', 0)).toBe('about 3 minutes on the CPU');
    expect(renderEstimate(180, 'music_video', 6)).toMatch(/^6 scenes to paint and animate: about 42 minutes/);
  });
});

describe('which cards offer the workflows', () => {
  afterEach(() => resetWorkflowHost());
  const video = { kind: 'video', state: 'succeeded', params: {} } as JobView;
  const song = { kind: 'music', state: 'succeeded', params: { engine: 'ace' } } as unknown as JobView;

  it('offers nothing until the host says the workflows exist here', () => {
    expect(canFoley(video)).toBe(false);
    expect(canLyricVideo(song)).toBe(false);
    setWorkflowHost({ enabled: false, has: () => true });
    expect(canFoley(video)).toBe(false);
  });

  it('asks for the scopes each workflow needs and for a finished library job', () => {
    setWorkflowHost({ enabled: true, has: () => true });
    expect(canFoley(video)).toBe(true);
    expect(canFoley({ ...video, state: 'running' })).toBe(false);
    expect(canFoley({ ...video, incognito: true } as JobView)).toBe(false);
    expect(canFoley(song)).toBe(false);
    expect(canLyricVideo(song)).toBe(true);
    expect(canLyricVideo({ ...song, params: { engine: 'stems' } })).toBe(false);
    expect(canLyricVideo(video)).toBe(false);
    expect(isSounded(video)).toBe(false);
    expect(isSounded({ params: { foley: { source_job_id: 'vid_a', cues: [] } } } as unknown as JobView)).toBe(true);
    // Foley makes sounds: the video scope alone is not enough. A lyric video needs only the sound scope.
    setWorkflowHost({ enabled: true, has: (scope) => scope === 'video' });
    expect(canFoley(video)).toBe(false);
    expect(canLyricVideo(song)).toBe(false);
    setWorkflowHost({ enabled: true, has: (scope) => scope === 'sound' });
    expect(canFoley(video)).toBe(false);
    expect(canLyricVideo(song)).toBe(true);
  });

  it('opens and closes the dialogs through the store', () => {
    let calls = 0;
    const off = workflowAsk.subscribe(() => { calls += 1; });
    askFoley({ id: 'vid_a', name: 'Alley' });
    expect(workflowAsk.foley()).toEqual({ id: 'vid_a', name: 'Alley' });
    expect(workflowAsk.lyric()).toBeNull();
    askLyricVideo({ id: 'mus_a', name: 'Bakery' });
    closeAsked('foley');
    expect(workflowAsk.foley()).toBeNull();
    expect(workflowAsk.lyric()).toEqual({ id: 'mus_a', name: 'Bakery' });
    expect(calls).toBe(3);
    off();
  });

  it('registers both workflows in the hub, under Make, with their explainers', () => {
    expect(workflowBySlug('foley')).toMatchObject({ title: 'Foley', group: 'Make', scope: 'video', explainer: '/explainers/foley.mp4', poster: '/explainers/foley.jpg' });
    expect(workflowBySlug('lyric-video')).toMatchObject({ title: 'Lyric Video', group: 'Make', scope: 'sound', explainer: '/explainers/lyric-video.mp4', poster: '/explainers/lyric-video.jpg' });
    expect(WORKFLOWS.filter((w) => w.slug === 'foley' || w.slug === 'lyric-video')).toHaveLength(2);
  });
});

describe('the mock server\'s Foley and Lyric Video routes', () => {
  const wait = async (h: ReturnType<typeof harness>, id: string): Promise<JobView> => {
    let job = await h.json<JobView>(`/v1/jobs/${id}`);
    for (let i = 0; i < 400 && ['queued', 'loading', 'running'].includes(job.state); i++) {
      h.world.tick(0.5);
      job = await h.json<JobView>(`/v1/jobs/${id}`);
    }
    return job;
  };

  it('proposes, makes a sounded clip next to the original, and redoes one cue', async () => {
    const h = harness();
    const list = await h.json<{ jobs: JobView[] }>('/v1/jobs?kind=video&limit=60');
    const clip = list.jobs.find((job) => job.name === 'Rainy alley, door opens')!;
    expect(clip).toBeTruthy();
    const before = await h.json<FoleyOptions>(`/v1/jobs/${clip.id}/foley`);
    expect(before).toMatchObject({ job_id: clip.id, source_job_id: clip.id, available: true, duration: 5, take: null, proposal: null, takes: [], vision: { available: true } });
    expect(before.engines.map((e) => e.id)).toEqual(['moss', 'sa3', 'ace']);

    const proposal = await h.json<FoleyProposal>(`/v1/jobs/${clip.id}/foley/cues`, { body: {} });
    expect(proposal).toMatchObject({ basis: 'vision', frames: 8, cached: false, saw: expect.stringMatching(/^A narrow alley/) });
    expect(proposal.cues.map((c) => [c.engine, c.enabled])).toEqual([['moss', true], ['sa3', true], ['sa3', true], ['moss', true], ['ace', false]]);
    expect((await h.json<FoleyProposal>(`/v1/jobs/${clip.id}/foley/cues`, { body: {} })).cached).toBe(true);

    const made = await h.json<JobCreated>(`/v1/jobs/${clip.id}/foley`, { body: { cues: proposal.cues, saw: proposal.saw }, status: 202 });
    expect(made).toMatchObject({ kind: 'video', parent_id: clip.id, name: 'Rainy alley, door opens (sound)' });
    const take = await wait(h, made.id);
    expect(take.state).toBe('succeeded');
    const info = foleyInfoOf(take.params)!;
    expect(info).toMatchObject({ source_job_id: clip.id, from_take: null, saw: proposal.saw });
    expect(info.cues.map((c) => c.sound)).toEqual(['made', 'made', 'made', 'made', 'waiting']);
    // The original is untouched and lists its sounded version.
    expect(foleyInfoOf((await h.json<JobView>(`/v1/jobs/${clip.id}`)).params)).toBeNull();
    expect((await h.json<FoleyOptions>(`/v1/jobs/${clip.id}/foley`)).takes).toMatchObject([{ job_id: take.id, state: 'succeeded' }]);

    const options = await h.json<FoleyOptions>(`/v1/jobs/${take.id}/foley`);
    expect(options).toMatchObject({ job_id: take.id, source_job_id: clip.id, take: { source_job_id: clip.id } });
    expect(Object.keys(options.cue_urls)).toEqual(['c1', 'c2', 'c3', 'c4']);
    expect((await h.call('GET', options.cue_urls['c2']!)).headers.get('content-type')).toBe('audio/wav');

    const redo = await h.json<JobCreated>(`/v1/jobs/${take.id}/foley`, { body: { cues: info.cues.map((c) => (c.id === 'c2' ? { ...c, redo: true } : c)), master_db: -3 }, status: 202 });
    expect(redo).toMatchObject({ parent_id: clip.id, name: 'Rainy alley, door opens (sound 2)' });
    const second = foleyInfoOf((await wait(h, redo.id)).params)!;
    expect(second).toMatchObject({ from_take: take.id, master_db: -3 });
    expect(second.cues.map((c) => c.sound)).toEqual(['reused', 'made', 'reused', 'reused', 'waiting']);

    expect((await h.call('POST', `/v1/jobs/${clip.id}/foley`, { cues: [] })).status).toBe(422);
    expect((await h.call('POST', `/v1/jobs/${clip.id}/foley`, { cues: proposal.cues }, { 'x-moonpie-incognito': '1' })).status).toBe(409);
    expect((await h.call('GET', '/v1/jobs/vid_nope/foley')).status).toBe(404);
  });

  it('gives a song its timed lines and renders a video next to it', async () => {
    const h = harness();
    const songs = (await h.json<{ jobs: JobView[] }>('/v1/jobs?kind=music')).jobs;
    expect(songs.map((s) => s.name).sort()).toEqual(['Harbour Lights', 'Moonlit Bakery', 'Night Shift']);
    const bakery = songs.find((s) => s.name === 'Moonlit Bakery')!;
    expect(bakery).toMatchObject({ kind: 'music', state: 'succeeded', audio_url: `/v1/jobs/${bakery.id}/audio` });
    expect((await h.call('GET', bakery.audio_url as string)).status).toBe(200);

    const options = await h.json<LyricVideoOptions>(`/v1/music/${bakery.id}/lyric-video`);
    expect(options).toMatchObject({ job_id: bakery.id, title: 'Moonlit Bakery', duration: 30, available: true, timing: 'lrc', can_transcribe: false, license_note: null, videos: [] });
    expect(options.lines.length).toBeGreaterThan(8);
    expect(options.lines.every((line, i) => line.end > line.start && (i === 0 || line.start >= options.lines[i - 1]!.start))).toBe(true);
    expect(options.styles.map((s) => [s.id, s.available])).toEqual([['karaoke', true], ['visualiser', true], ['music_video', true]]);
    expect(new Set(options.sections.map((s) => s.key)).size).toBeLessThan(options.sections.length + 1);
    expect((await h.call('GET', options.cover_url as string)).headers.get('content-type')).toBe('image/svg+xml');

    const made = await h.json<JobCreated>(`/v1/music/${bakery.id}/lyric-video`, { body: { style: 'karaoke', shape: 'square', accent: 'mint' }, status: 202 });
    expect(made).toMatchObject({ kind: 'video', parent_id: bakery.id, name: 'Moonlit Bakery (karaoke video)' });
    const video = await wait(h, made.id);
    expect(video.state).toBe('succeeded');
    expect(video.params).toMatchObject({ mode: 'lyric_video', width: 1080, height: 1080, commercial_use: true });
    expect(lyricVideoInfoOf(video.params)).toMatchObject({ source_job_id: bakery.id, style: 'karaoke', shape: 'square', accent: 'mint', timing: 'lrc' });
    expect((await h.json<LyricVideoOptions>(`/v1/music/${bakery.id}/lyric-video`)).videos).toMatchObject([{ job_id: video.id, style: 'karaoke', shape: 'square' }]);

    // A LeVo song is listened to first, and says it is for personal use.
    const levo = songs.find((s) => s.name === 'Harbour Lights')!;
    const cold = await h.json<LyricVideoOptions>(`/v1/music/${levo.id}/lyric-video`);
    expect(cold).toMatchObject({ timing: 'none', can_transcribe: true, lines: [] });
    expect(cold.license_note).toMatch(/personal, research and education use only/);
    expect(cold.styles[0]).toMatchObject({ id: 'karaoke', available: false });
    expect(await h.json<LyricVideoOptions>(`/v1/music/${levo.id}/lyric-video/lines`, { body: {} })).toMatchObject({ timing: 'aligned', can_transcribe: false });
    const personal = await h.json<JobCreated>(`/v1/music/${levo.id}/lyric-video`, { body: { style: 'music_video', shape: 'wide' }, status: 202 });
    expect(personal.params).toMatchObject({ commercial_use: false, width: 1920, height: 1080 });
    expect(lyricVideoInfoOf(personal.params)?.scenes?.length).toBeGreaterThan(1);

    // An instrumental has no karaoke.
    const tune = songs.find((s) => s.name === 'Night Shift')!;
    expect((await h.call('POST', `/v1/music/${tune.id}/lyric-video`, { style: 'karaoke' })).status).toBe(422);
    expect((await h.call('POST', `/v1/music/${tune.id}/lyric-video`, { style: 'visualiser' })).status).toBe(202);
    expect((await h.call('POST', `/v1/music/${bakery.id}/lyric-video`, { shape: 'round' })).status).toBe(422);
    expect((await h.call('POST', `/v1/music/${bakery.id}/lyric-video`, { lines: [{ start: 3, end: 1, text: 'x' }] })).status).toBe(422);
  });
});
