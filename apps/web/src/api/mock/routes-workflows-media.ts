/**
 * Mock of Foley ("Add sound" on a video) and Lyric Video ("Make video" on a song): server `generators/foley.ts` and
 * `generators/lyric-video.ts`. Uses the mock job system of routes-jobs.ts (`jobsMock`), so what is made here shows in
 * the Studio and the Library like any job. Also seeds a few songs: the mock has no Music studio of its own.
 */
import {
  FOLEY_ENGINES, FOLEY_ENGINE_IDS, FOLEY_LIMITS, FoleyError, LYRIC_VIDEO_ACCENTS, LYRIC_VIDEO_FONTS, LYRIC_VIDEO_FONT_IDS, LYRIC_VIDEO_FPS, LYRIC_VIDEO_SHAPES, LYRIC_VIDEO_SHAPE_IDS,
  LYRIC_VIDEO_STYLES, LYRIC_VIDEO_STYLE_INFO, LyricVideoError, cleanFoleyCues, cleanLyricLines, foleyInfoOf, linesFromLrc, lyricSections, lyricVideoInfoOf, parseCueSheet, parseLrc,
  type FoleyInfo, type FoleyOptions, type FoleyProposal, type FoleyTakeCue, type LyricLine, type LyricTiming, type LyricVideoInfo, type LyricVideoOptions, type LyricVideoShape, type LyricVideoStyle,
} from '@moonpie/shared';
import { svgArt, synthWav } from './media';
import { binary, err, json } from './router';
import type { MockFlags } from './router';
import { jobsMock, type MockJob } from './routes-jobs';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const bad = (message: string, param?: string): Response => err(422, 'invalid_request', message, undefined, param);

/** What the mock "vision model" sees, by what the clip's prompt mentions. */
function proposalFor(prompt: string, duration: number): { saw: string; text: string } {
  const p = prompt.toLowerCase();
  const d = Math.round(duration * 10) / 10;
  if (/rain|alley|storm|door/.test(p)) {
    return {
      saw: 'A narrow alley at night in heavy rain. A wooden door on the left opens outward about a second in; warm light spills out. Someone steps onto wet gravel.',
      text: JSON.stringify({ cues: [
        { description: 'Steady rain on a tin roof, close', start: 0, length: d, kind: 'ambience', loudness: 'normal' },
        { description: 'Old wooden door creaks open', start: Math.min(1.2, d * 0.24), length: Math.min(1.1, d * 0.22), kind: 'hit', loudness: 'loud' },
        { description: 'Two slow footsteps on wet gravel', start: d * 0.6, length: d * 0.32, kind: 'hit', loudness: 'normal' },
        { description: 'Distant thunder roll', start: 0, length: d, kind: 'ambience', loudness: 'soft' },
        { description: 'Lonely muted trumpet, slow and smoky', kind: 'score' },
      ] }),
    };
  }
  if (/sea|ocean|wave|boat|harbour|harbor|lighthouse/.test(p)) {
    return {
      saw: 'Open water under a low sky. Waves roll towards the camera and break against rocks about halfway through; a gull crosses the frame near the end.',
      text: JSON.stringify({ cues: [
        { description: 'Open sea, steady wind and rolling swell', start: 0, length: d, kind: 'ambience', loudness: 'normal' },
        { description: 'A wave breaks on rocks, heavy splash', start: d * 0.45, length: d * 0.3, kind: 'hit', loudness: 'loud' },
        { description: 'A single gull cries, passing overhead', start: d * 0.75, length: d * 0.2, kind: 'hit', loudness: 'soft' },
        { description: 'Slow warm strings, wide and calm', kind: 'score' },
      ] }),
    };
  }
  return {
    saw: `The clip shows ${prompt ? prompt.replace(/\.$/, '').slice(0, 140).toLowerCase() : 'a quiet scene'}. The camera moves slowly; something shifts in the middle of the clip.`,
    text: JSON.stringify({ cues: [
      { description: 'Quiet room tone with a faint breeze', start: 0, length: d, kind: 'ambience', loudness: 'soft' },
      { description: 'Soft whoosh of movement passing the camera', start: d * 0.4, length: d * 0.25, kind: 'hit', loudness: 'normal' },
      { description: 'Gentle piano, a few slow notes', kind: 'score' },
    ] }),
  };
}

const DEMO_LRC = [
  '[00:01.50][Verse 1]', '[00:02.00]Flour on the window sill', '[00:04.60]The oven hums a lullaby', '[00:07.20]and the moon comes in for pie',
  '[00:10.00][Chorus]', '[00:10.40]Oh, moonlit bakery', '[00:12.80]keep a light on for me', '[00:15.20]Sugar stars across the ceiling',
  '[00:18.20][Verse 2]', '[00:18.60]Sleepy streets and cinnamon', '[00:21.00]Every loaf a little sun',
  '[00:23.60][Chorus]', '[00:24.00]Oh, moonlit bakery', '[00:26.00]keep a light on for me',
].join('\n');
const DEMO_LYRICS = '[Verse 1]\nFlour on the window sill\nThe oven hums a lullaby\nand the moon comes in for pie\n\n[Chorus]\nOh, moonlit bakery\nkeep a light on for me\nSugar stars across the ceiling\n\n[Verse 2]\nSleepy streets and cinnamon\nEvery loaf a little sun\n\n[Chorus]\nOh, moonlit bakery\nkeep a light on for me\nSugar stars across the ceiling';

export function registerWorkflowsMedia(flags: MockFlags): void {
  const jobs = jobsMock;
  if (!jobs) return;
  const { recs, make, view, created, find, finished, on } = jobs;
  /** Proposals kept per silent clip, and timed lines kept per song (as the server keeps them in the job's meta). */
  const proposals = new Map<string, FoleyProposal>();
  const heard = new Map<string, { lines: LyricLine[]; timing: LyricTiming }>();
  const cueWavs = new Map<string, Uint8Array>();

  if (!flags.empty) {
    make({ kind: 'music', model: 'music-ace', params: { engine: 'ace', prompt: 'dreamy lo-fi lullaby, soft female vocal, warm piano', lyrics: DEMO_LYRICS, instrumental: false, seconds: 30, seed: 4101, license: 'MIT', commercial_use: true }, name: 'Moonlit Bakery', seed: 4101, seconds: 30, ago: 5400 });
    make({ kind: 'music', model: 'music-ace', params: { engine: 'ace', prompt: 'late night synthwave, slow, wide pads', lyrics: '', instrumental: true, seconds: 24, seed: 4102, license: 'MIT', commercial_use: true }, name: 'Night Shift', seed: 4102, seconds: 24, ago: 20000 });
    make({ kind: 'music', model: 'music-levo', params: { engine: 'levo', prompt: 'folk ballad, acoustic guitar, male vocal', lyrics: DEMO_LYRICS, instrumental: false, seconds: 30, seed: 4103, license: 'Tencent SongGeneration licence (non-commercial)', commercial_use: false }, name: 'Harbour Lights', seed: 4103, seconds: 30, ago: 90000 });
    // A clip that asks for sound, so the Foley page has its worked example at the top.
    make({ kind: 'video', params: { prompt: 'A rainy alley at night, a wooden door opens and warm light spills out', negative_prompt: '', mode: 'text', width: 832, height: 480, aspect: '16:9', resolution: '480p', num_frames: 81, fps: 16, seconds: 5, quality: 'quality', steps: 8, guidance: 1, conditioning_scale: 1, seed: 4104, inputs: [] }, name: 'Rainy alley, door opens', seed: 4104, width: 832, height: 480, seconds: 5, ago: 600 });
  }

  // ---- Foley ----------------------------------------------------------------------------------------------

  const clipOf = (rec: MockJob): { take: FoleyInfo | null; base: MockJob } => {
    const take = foleyInfoOf(rec.params);
    const source = take ? recs.get(take.source_job_id) : undefined;
    return { take, base: source ?? rec };
  };
  const takesOf = (sourceId: string): FoleyOptions['takes'] =>
    [...recs.values()].filter((r) => r.kind === 'video' && foleyInfoOf(r.params)?.source_job_id === sourceId).sort((a, b) => b.created - a.created)
      .map((r) => ({ job_id: r.id, name: r.name, state: view(r).state, created_at: r.created }));

  on('GET', '/v1/jobs/:id/foley', (ctx, scope) => {
    const rec = find(ctx, scope, ['video'], 'Unknown video id');
    const { take, base } = clipOf(rec);
    const done = view(rec).state === 'succeeded';
    const options: FoleyOptions = {
      job_id: rec.id, source_job_id: base.id, duration: base.seconds, available: done, reason: done ? null : 'This clip is not finished yet.',
      engines: FOLEY_ENGINE_IDS.map((id) => ({ ...FOLEY_ENGINES[id], installed: true })),
      vision: { available: true, model: 'qwen3.6-27b' }, has_audio: false, take, proposal: proposals.get(base.id) ?? null, takes: takesOf(base.id),
      limits: { cues: 8, description: FOLEY_LIMITS.description, gain_db: FOLEY_LIMITS.gain_db, master_db: FOLEY_LIMITS.master_db },
      cue_urls: take && done ? Object.fromEntries(take.cues.filter((cue) => cue.sound !== 'waiting').map((cue) => [cue.id, `/v1/jobs/${rec.id}/foley/cue/${cue.id}`])) : {},
    };
    return json(options);
  });

  on('POST', '/v1/jobs/:id/foley/cues', async (ctx, scope) => {
    const rec = finished(find(ctx, scope, ['video'], 'Unknown video id'), 'This clip is not finished yet');
    const { base } = clipOf(rec);
    const kept = proposals.get(base.id);
    if (kept && ctx.body['refresh'] !== true) return json({ ...kept, cached: true });
    await sleep(flags.empty ? 0 : 1400);
    const told = proposalFor(String(base.params['prompt'] ?? ''), base.seconds);
    const sheet = parseCueSheet(told.text, base.seconds, { maxCues: 6 });
    const proposal: FoleyProposal = { job_id: base.id, duration: base.seconds, saw: told.saw, cues: sheet?.cues ?? [], basis: 'vision', frames: 8, model: 'qwen3.6-27b', seconds: 1.9, cached: false };
    proposals.set(base.id, proposal);
    return json(proposal);
  });

  on('POST', '/v1/jobs/:id/foley', (ctx, scope) => {
    if (jobs.incognito()) return err(409, 'incognito_unavailable', 'A clip with sound cannot be made in incognito: it is stored by design. Leave incognito to do this.');
    const rec = finished(find(ctx, scope, ['video'], 'Unknown video id'), 'This clip is not finished yet');
    const { take, base } = clipOf(rec);
    let cues: ReturnType<typeof cleanFoleyCues>;
    try {
      cues = cleanFoleyCues(ctx.body['cues'], base.seconds, { maxCues: 8 });
    } catch (e) {
      if (e instanceof FoleyError) return bad(e.message, e.param);
      throw e;
    }
    const master = typeof ctx.body['master_db'] === 'number' ? ctx.body['master_db'] : (take?.master_db ?? 0);
    const takeCues: FoleyTakeCue[] = cues.map((cue) => {
      const old = take?.cues.find((c) => c.id === cue.id);
      const keeps = !!old && old.sound !== 'waiting' && !cue.redo && old.description === cue.description && old.engine === cue.engine && Math.abs(old.end - old.start - (cue.end - cue.start)) < 0.06;
      return { id: cue.id, start: cue.start, end: cue.end, description: cue.description, engine: cue.engine, gain_db: cue.gain_db, enabled: cue.enabled, sound: !cue.enabled ? (old?.sound ?? 'waiting') : keeps ? 'reused' : 'made', seed: cue.seed };
    });
    const toMake = takeCues.filter((cue) => cue.enabled && cue.sound === 'made').length;
    const count = takesOf(base.id).length;
    const baseName = String(base.name ?? base.params['prompt'] ?? 'Clip').replace(/ \(sound(?: \d+)?\)$/, '').slice(0, 68);
    const name = typeof ctx.body['name'] === 'string' && ctx.body['name'].trim() ? ctx.body['name'].trim().slice(0, 80) : `${baseName} (sound${count ? ` ${count + 1}` : ''})`;
    const info: FoleyInfo = { source_job_id: base.id, from_take: take ? rec.id : null, cues: takeCues, master_db: master, original_db: null, saw: typeof ctx.body['saw'] === 'string' ? ctx.body['saw'] : (take?.saw ?? null) };
    const made = make({ kind: 'video', op: 'foley', params: { ...base.params, mode: 'foley', seconds: base.seconds, foley: info }, parent_id: base.id, name, seed: base.seed + count + 1, width: base.width, height: base.height, seconds: base.seconds, instant: true });
    // A few seconds per sound to make, then the mix; nothing to make is a new mix only.
    made.loadAt = made.runAt = made.created;
    made.endAt = made.runAt + (flags.empty ? 0.2 : 2 + toMake * 3);
    return created([made]);
  });

  /** A cue's sound, for the level preview (the server serves it as the job's file `cue-<id>.wav`). */
  on('GET', '/v1/jobs/:id/foley/cue/:cue', (ctx, scope) => {
    const rec = finished(find(ctx, scope, ['video'], 'Unknown video id'));
    const cue = foleyInfoOf(rec.params)?.cues.find((c) => c.id === ctx.params['cue']);
    if (!cue) return err(404, 'not_found', 'Unknown cue');
    const key = `${rec.seed}:${cue.id}:${cue.description}`;
    let bytes = cueWavs.get(key);
    if (!bytes) {
      bytes = synthWav(rec.seed + cue.description.length * 7, Math.max(0.5, cue.end - cue.start), 'sfx').bytes;
      cueWavs.set(key, bytes);
    }
    return binary(bytes, 'audio/wav');
  });

  // ---- Lyric Video ----------------------------------------------------------------------------------------

  const linesOf = (rec: MockJob): { lines: LyricLine[]; timing: LyricTiming } => {
    if (rec.params['instrumental'] === true) return { lines: [], timing: 'none' };
    // ACE-Step songs come with timed lyrics; the others are listened to first.
    if (rec.params['engine'] === 'ace') return { lines: linesFromLrc(parseLrc(DEMO_LRC), rec.seconds), timing: 'lrc' };
    return heard.get(rec.id) ?? { lines: [], timing: 'none' };
  };
  const optionsOf = (rec: MockJob): LyricVideoOptions => {
    const { lines, timing } = linesOf(rec);
    const instrumental = rec.params['instrumental'] === true;
    const canTranscribe = !lines.length && !instrumental;
    const done = view(rec).state === 'succeeded';
    return {
      job_id: rec.id, title: rec.name ?? 'Song', duration: rec.seconds, available: done, reason: done ? null : 'This song is not finished yet.',
      styles: LYRIC_VIDEO_STYLES.map((style) => {
        const reason = style === 'karaoke' && !lines.length ? (instrumental ? 'This song is an instrumental: there are no words to light up.' : 'This song has no timed lyrics yet: listen to it first.') : null;
        return { id: style, label: LYRIC_VIDEO_STYLE_INFO[style].label, hint: LYRIC_VIDEO_STYLE_INFO[style].hint, available: reason === null, reason };
      }),
      shapes: LYRIC_VIDEO_SHAPE_IDS.map((shape) => ({ id: shape, label: LYRIC_VIDEO_SHAPES[shape].label, width: LYRIC_VIDEO_SHAPES[shape].width, height: LYRIC_VIDEO_SHAPES[shape].height })),
      fonts: LYRIC_VIDEO_FONT_IDS.map((font) => ({ id: font, label: LYRIC_VIDEO_FONTS[font].label })),
      accents: LYRIC_VIDEO_ACCENTS, lines, timing, can_transcribe: canTranscribe, instrumental, cover_url: `/v1/music/${rec.id}/cover?version=mock`, audio_url: `/v1/jobs/${rec.id}/audio`,
      license_note: rec.params['commercial_use'] === false ? 'This song was made with a model whose licence allows personal, research and education use only (not commercial use). The same holds for a video made from it: keep that in mind before you post it.' : null,
      sections: lyricSections(lines, rec.seconds, 8), max_scenes: 8,
      videos: [...recs.values()].filter((r) => r.kind === 'video' && lyricVideoInfoOf(r.params)?.source_job_id === rec.id).sort((a, b) => b.created - a.created).map((r) => {
        const info = lyricVideoInfoOf(r.params) as LyricVideoInfo;
        return { job_id: r.id, name: r.name, state: view(r).state, style: info.style, shape: info.shape, created_at: r.created };
      }),
    };
  };

  on('GET', '/v1/music/:id/lyric-video', (ctx, scope) => json(optionsOf(find(ctx, scope, ['music'], 'Unknown song id'))));
  // The song's cover, for the preview (a drawn stand-in: the mock has no cover art of its own).
  on('GET', '/v1/music/:id/cover', (ctx, scope) => {
    const rec = find(ctx, scope, ['music'], 'Unknown song id');
    return new Response(svgArt(String(rec.name ?? rec.params['prompt'] ?? 'song'), rec.seed, 768, 768), { headers: { 'Content-Type': 'image/svg+xml' } });
  });
  on('POST', '/v1/music/:id/lyric-video/lines', async (ctx, scope) => {
    const rec = finished(find(ctx, scope, ['music'], 'Unknown song id'), 'This song is not finished yet');
    if (rec.params['instrumental'] === true) return bad('An instrumental has no words to listen for');
    if (!linesOf(rec).lines.length) {
      await sleep(flags.empty ? 0 : 1800);
      heard.set(rec.id, { lines: linesFromLrc(parseLrc(DEMO_LRC), rec.seconds), timing: 'aligned' });
    }
    return json(optionsOf(rec));
  });
  on('POST', '/v1/music/:id/lyric-video', (ctx, scope) => {
    if (jobs.incognito()) return err(409, 'incognito_unavailable', 'A lyric video cannot be made in incognito: it is stored by design. Leave incognito to do this.');
    const rec = finished(find(ctx, scope, ['music'], 'Unknown song id'), 'This song is not finished yet');
    const body = ctx.body;
    const pick = <T extends string>(field: string, choices: readonly T[], fallback: T): T | Response => {
      const value = body[field];
      if (value === undefined || value === null || value === '') return fallback;
      return typeof value === 'string' && (choices as readonly string[]).includes(value) ? (value as T) : bad(`${field} must be one of: ${choices.join(', ')}`, field);
    };
    const style = pick<LyricVideoStyle>('style', LYRIC_VIDEO_STYLES, 'karaoke');
    if (style instanceof Response) return style;
    const shape = pick<LyricVideoShape>('shape', LYRIC_VIDEO_SHAPE_IDS, 'tall');
    if (shape instanceof Response) return shape;
    const font = pick('font', LYRIC_VIDEO_FONT_IDS, 'fraunces');
    if (font instanceof Response) return font;
    const accent = pick('accent', Object.keys(LYRIC_VIDEO_ACCENTS) as (keyof typeof LYRIC_VIDEO_ACCENTS)[], 'gold');
    if (accent instanceof Response) return accent;
    let { lines, timing } = linesOf(rec);
    if (body['lines'] !== undefined && body['lines'] !== null) {
      try {
        lines = cleanLyricLines(body['lines'], rec.seconds);
        timing = 'edited';
      } catch (e) {
        if (e instanceof LyricVideoError) return bad(e.message, e.param);
        throw e;
      }
    }
    const instrumental = rec.params['instrumental'] === true;
    if (!lines.length && !instrumental) ({ lines, timing } = { lines: linesFromLrc(parseLrc(DEMO_LRC), rec.seconds), timing: 'aligned' });
    if (style === 'karaoke' && !lines.length) return bad('An instrumental has no words to light up: pick the visualiser');
    const { width, height, aspect } = LYRIC_VIDEO_SHAPES[shape];
    const title = typeof body['title'] === 'string' && body['title'].trim() ? body['title'].trim().slice(0, 80) : (rec.name ?? 'Song');
    const sections = lyricSections(lines, rec.seconds, 8);
    const given = new Map((Array.isArray(body['scenes']) ? (body['scenes'] as { key?: unknown; prompt?: unknown }[]) : []).filter((s) => typeof s.key === 'string' && typeof s.prompt === 'string').map((s) => [s.key as string, s.prompt as string]));
    const scenes = style === 'music_video' ? [...new Map(sections.map((s) => [s.key, s])).values()].map((s) => ({ key: s.key, label: s.label, prompt: given.get(s.key) ?? `A calm night scene for "${s.label}", soft light, rich colour` })) : [];
    const info: LyricVideoInfo = { source_job_id: rec.id, style, shape, font, accent, title, timing, lines: lines.length, ...(scenes.length ? { scenes } : {}) };
    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim().slice(0, 80) : `${String(rec.name ?? 'Song').slice(0, 58)} (${LYRIC_VIDEO_STYLE_INFO[style].suffix})`;
    const made = make({
      kind: 'video', op: 'lyric_video', parent_id: rec.id, name, seed: rec.seed + recs.size, width, height, seconds: rec.seconds, instant: true,
      params: { prompt: title, mode: 'lyric_video', width, height, aspect, resolution: null, fps: LYRIC_VIDEO_FPS, num_frames: Math.round(rec.seconds * LYRIC_VIDEO_FPS), seconds: rec.seconds, lyric_video: info, license: rec.params['license'] ?? null, commercial_use: rec.params['commercial_use'] !== false },
    });
    made.loadAt = made.runAt = made.created;
    made.endAt = made.runAt + (flags.empty ? 0.2 : style === 'music_video' ? 12 + scenes.length * 6 : 9);
    return created([made]);
  });
}
