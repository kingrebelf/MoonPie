/**
 * Cast and Showrunner in the web app: the small sums of the pages, the Cast picker's hand-over to the studios, the
 * hub entries, and the mock server's `/v1/cast*` and `/v1/films*` (the pages run against it in `npm run dev:mock`).
 */
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CastCharacter, CastList, Film, FilmList, FilmShotView } from '@moonpie/shared';
import { routeNeed } from '../../src/api/mock';
import { characterSvg, sceneClipSvg, sceneSvg } from '../../src/api/mock/cast-art';
import { castFace, castSources, isDrawing, voiceLine, withCast } from '../../src/pages/workflows/cast/logic';
import { WORKFLOWS, workflowBySlug } from '../../src/pages/workflows/registry';
import { filmFacts, isBusy, moveShot, nudgeBody, progressLine, rollEstimate, shotBadge, shotsBody, tonight, trackBlocks } from '../../src/pages/workflows/showrunner/logic';
import { harness } from '../contract/harness';

const character = (over: Partial<CastCharacter> = {}): CastCharacter => ({
  id: 'cast_aaaaaaaaaaaa', object: 'cast.character', name: 'Biscuit', description: '', bio: '', traits: [], look: 'a tin robot', style: '', line: '',
  voice: { voice: 'bm_george', preset: 'serious', speed: 0.95, name: 'George', type: 'builtin', usable: true, reason: null },
  pictures: [
    { slot: 'portrait', job_id: 'img_p', state: 'ready', url: '/v1/cast/cast_aaaaaaaaaaaa/pictures/portrait?v=1', error: null },
    { slot: 'side', job_id: 'img_s', state: 'ready', url: '/v1/cast/cast_aaaaaaaaaaaa/pictures/side?v=1', error: null },
    { slot: 'back', job_id: null, state: 'drawing', url: null, error: null },
    { slot: 'full', job_id: 'img_f', state: 'ready', url: '/v1/cast/cast_aaaaaaaaaaaa/pictures/full?v=1', error: null },
  ],
  real_person: false, consent: null, shared: false, owner: 'you', created_at: 1, updated_at: 1, ...over,
});

describe('cast: what the picker hands to a studio', () => {
  it('offers the pictures as references, portrait first, by job id when they are the caller\'s own', () => {
    const sources = castSources(character());
    expect(sources.map((s) => s.key)).toEqual(['cast:cast_aaaaaaaaaaaa:portrait', 'cast:cast_aaaaaaaaaaaa:full', 'cast:cast_aaaaaaaaaaaa:side']);
    expect(sources[0]).toMatchObject({ jobId: 'img_p', name: 'Biscuit (portrait)', fullUrl: '/v1/cast/cast_aaaaaaaaaaaa/pictures/portrait?v=1' });
    expect(castSources(character(), 1)).toHaveLength(1);
    // A shared character's pictures carry no job id: they are fetched and sent as uploads.
    const shared = character({ owner: 'shared', pictures: character().pictures.map((p) => ({ ...p, job_id: null })) });
    expect(castSources(shared).every((s) => s.jobId === undefined && s.fullUrl)).toBe(true);
    expect(castFace(character())).toBe('/v1/cast/cast_aaaaaaaaaaaa/pictures/portrait?v=1');
    expect(castFace(character({ pictures: [] }))).toBeNull();
  });

  it('adds a character to the references a form has: no doubles, the newest kept when it overflows', () => {
    const upload = { key: 'u1', name: 'mine.png', dataUrl: 'data:image/png;base64,AAAA' };
    const once = withCast([upload], character(), 4);
    expect(once.map((s) => s.key)).toEqual(['u1', 'cast:cast_aaaaaaaaaaaa:portrait', 'cast:cast_aaaaaaaaaaaa:full', 'cast:cast_aaaaaaaaaaaa:side']);
    expect(withCast(once, character(), 4)).toHaveLength(4);
    // A library picture that is also the character's portrait is not listed twice.
    expect(withCast([{ key: 'img_p', name: 'the portrait', jobId: 'img_p' }], character(), 4).filter((s) => s.jobId === 'img_p')).toHaveLength(1);
    // The video form takes three references and casts two pictures of a character.
    expect(withCast([upload, { ...upload, key: 'u2' }], character(), 3, 2).map((s) => s.key)).toEqual(['u2', 'cast:cast_aaaaaaaaaaaa:portrait', 'cast:cast_aaaaaaaaaaaa:full']);
  });

  it('says the voice in one line and knows when a sheet is still being drawn', () => {
    expect(voiceLine(character())).toBe('George · serious · 0.95x');
    expect(voiceLine(character({ voice: null }))).toBe('No voice yet');
    expect(isDrawing(character())).toBe(true);
    expect(isDrawing(character({ pictures: [] }))).toBe(false);
  });
});

const shot = (over: Partial<FilmShotView> = {}): FilmShotView => ({
  id: 's1', index: 0, narration: 'The lamp was lit.', picture: 'a lighthouse', motion: 'push in', sound: '', cast: [], seconds: 5, hold: 0, offset: 0, take: 0,
  keyframe: { state: 'ready', job_id: 'img_1', progress: 1, url: '/k', error: null }, keyframe_stale: false,
  voice: { state: 'none', job_id: null, progress: 0, url: null, error: null, seconds: null }, takes: [], sfx: { state: 'none', job_id: null, progress: 0, url: null, error: null }, start: 0, length: 5, ...over,
});
const take = (state: 'waiting' | 'working' | 'ready' | 'failed', n = 1, progress = 0) => ({ n, state, job_id: null, progress, url: state === 'ready' ? '/t' : null, error: null, seconds: null, clips: 1, verdict: null });

describe('showrunner: the words on the page', () => {
  it('badges a shot as the storyboard mockup does: keyframe, filming 40%, filmed', () => {
    const film = { mode: 'film', status: 'filming' } as const;
    expect(shotBadge(film, shot())).toEqual({ label: 'keyframe', tone: 'neutral' });
    expect(shotBadge(film, shot({ takes: [take('working', 1, 0.4)] }))).toEqual({ label: 'filming 40%', tone: 'accent' });
    expect(shotBadge(film, shot({ takes: [take('waiting')] })).label).toBe('in the queue');
    expect(shotBadge(film, shot({ takes: [take('ready')] }))).toEqual({ label: 'filmed', tone: 'ok' });
    expect(shotBadge(film, shot({ takes: [take('ready'), take('ready', 2)] })).label).toBe('filmed · 2 takes');
    expect(shotBadge(film, shot({ takes: [take('failed')] })).label).toBe('pan (clip failed)');
    expect(shotBadge(film, shot({ keyframe_stale: true })).label).toBe('picture is out of date');
    expect(shotBadge(film, shot({ keyframe: { state: 'none', job_id: null, progress: 0, url: null, error: null } })).label).toBe('no picture yet');
  });

  it('sums a film up in a line and says how far it is', () => {
    const film = { seconds: 59.6, shots: Array.from({ length: 12 }, () => shot()), resolution: '480p', mode: 'film', aspect: '16:9' } as const;
    expect(filmFacts(film)).toBe('60 s · 12 shots · 480p · 16:9');
    expect(filmFacts({ ...film, mode: 'animatic', shots: [shot()] })).toBe('60 s · 1 shot · 480p · 16:9 · animatic');
    const progress = { shots: 12, filmed: 5, pictures: 12, spoken: 12, clips_total: 12, clips_done: 5, eta_s: 38 * 60 };
    expect(progressLine({ mode: 'film', status: 'filming', progress })).toBe('5 of 12 filmed · about 38 min left');
    expect(progressLine({ mode: 'film', status: 'filming', progress: { ...progress, eta_s: 7200, spoken: 3 } })).toBe('5 of 12 filmed · 3 lines spoken · about 2.0 h left');
    expect(progressLine({ mode: 'animatic', status: 'done', progress: { ...progress, eta_s: null } })).toBe('12 of 12 pictures');
    expect(rollEstimate(60, 'film')).toContain('About 1.6 hours of GPU time for 12 moving shots');
    expect(rollEstimate(30, 'film')).toContain('About 48 minutes');
    expect(rollEstimate(60, 'animatic')).toContain('no video model');
  });

  it('builds the storyboard and the nudge bodies, and moves shots', () => {
    const shots = [shot(), shot({ id: 's2', index: 1 }), shot({ id: 's3', index: 2 })];
    expect(shotsBody(shots)[1]).toEqual({ id: 's2', narration: 'The lamp was lit.', picture: 'a lighthouse', motion: 'push in', sound: '', cast: [], seconds: 5, hold: 0, offset: 0, take: 0 });
    // A nudge sends ids only, plus the one shot's numbers: the server sees no storyboard change.
    expect(nudgeBody(shots, 's2', { hold: 1.5 })).toEqual([{ id: 's1' }, { id: 's2', hold: 1.5 }, { id: 's3' }]);
    expect(moveShot(shots, 0, 1).map((s) => s.id)).toEqual(['s2', 's1', 's3']);
    expect(moveShot(shots, 2, -1).map((s) => s.id)).toEqual(['s1', 's3', 's2']);
    expect(moveShot(shots, 0, -1).map((s) => s.id)).toEqual(['s1', 's2', 's3']);
  });

  it('places blocks on the timeline tracks and finds "tonight"', () => {
    const blocks = trackBlocks({ seconds: 10, shots: [shot({ length: 4, voice: { ...shot().voice, state: 'ready', seconds: 3 } }), shot({ id: 's2', start: 3.6, length: 6.4, narration: '' })] });
    expect(blocks[0]).toMatchObject({ left: 0, width: 0.4, voiceLeft: 0.03, voiceWidth: 0.3 });
    expect(blocks[1]).toMatchObject({ left: 0.36, width: 0.64, voiceWidth: 0 });
    const evening = new Date(2026, 11, 2, 20, 15);
    expect(new Date(tonight(23, evening) * 1000).getHours()).toBe(23);
    expect(new Date(tonight(23, evening) * 1000).getDate()).toBe(2);
    // Past eleven already: tomorrow night. One o'clock means the coming night.
    expect(new Date(tonight(23, new Date(2026, 11, 2, 23, 30)) * 1000).getDate()).toBe(3);
    expect(new Date(tonight(1, evening) * 1000).getDate()).toBe(3);
    expect(isBusy({ status: 'filming', shots: [] })).toBe(true);
    expect(isBusy({ status: 'storyboard', shots: [shot()] })).toBe(false);
    expect(isBusy({ status: 'storyboard', shots: [shot({ keyframe: { state: 'working', job_id: null, progress: 0.5, url: null, error: null } })] })).toBe(true);
  });
});

describe('the workflows hub', () => {
  it('lists Cast and Showrunner under Make, with their scopes and explainer videos', () => {
    const cast = workflowBySlug('cast');
    const films = workflowBySlug('showrunner');
    expect(cast).toMatchObject({ title: 'Cast', group: 'Make', scope: 'images', explainer: '/explainers/cast.mp4', poster: '/explainers/cast.jpg' });
    expect(films).toMatchObject({ title: 'Showrunner', group: 'Make', scope: 'video', explainer: '/explainers/showrunner.mp4', poster: '/explainers/showrunner.jpg' });
    // Showrunner first: Cast is the supporting act on the hub.
    const make = WORKFLOWS.filter((w) => w.group === 'Make').map((w) => w.slug);
    expect(make.indexOf('showrunner')).toBeLessThan(make.indexOf('cast'));
    for (const entry of [cast, films]) {
      for (const file of [entry?.explainer, entry?.poster]) {
        const path = fileURLToPath(new URL(`../../public${file}`, import.meta.url));
        expect(existsSync(path), path).toBe(true);
        expect(statSync(path).size).toBeLessThan(6 * 1024 * 1024);
      }
    }
  });
});

describe('the mock\'s drawings', () => {
  it('draws the same character from four sides, the same way every time', () => {
    const look = 'a dented tin robot with a tall baker\'s hat';
    const views = (['portrait', 'side', 'back', 'full'] as const).map((slot) => characterSvg(look, slot));
    expect(new Set(views).size).toBe(4);
    for (const svg of views) expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*>.*<\/svg>$/s);
    expect(characterSvg(look, 'portrait')).toBe(views[0]);
    expect(characterSvg('an old woman in a green cardigan', 'portrait')).not.toBe(views[0]);
    // Full-body views are tall, the close ones square.
    expect(views[3]).toContain('viewBox="0 0 512 683"');
    expect(views[0]).toContain('viewBox="0 0 512 512"');
  });

  it('puts what a shot mentions into its scene', () => {
    const lighthouse = sceneSvg('a lighthouse on a rock at dusk above a calm sea', 1, 672, 384);
    expect(lighthouse).toContain('#c8453a');
    expect(sceneSvg('a calm meadow at noon', 1, 672, 384)).not.toContain('#c8453a');
    expect(sceneSvg('a lighthouse', 1, 672, 384)).not.toContain('NaN');
    expect(sceneClipSvg('a small boat in fog at night', 3, 832, 480, 5)).toContain('animateTransform');
  });
});

describe('cast and films against the mock server', () => {
  it('guards the routes like the server: images for cast, video for films', () => {
    expect(routeNeed('GET', '/v1/cast')).toBe('images');
    expect(routeNeed('POST', '/v1/cast/cast_x/audition')).toBe('images');
    expect(routeNeed('POST', '/v1/films/film_x/roll')).toBe('video');
  });

  it('drafts, creates and draws a character; a shared one cannot be changed', async () => {
    const h = harness();
    const list = await h.json<CastList>('/v1/cast');
    expect(list.data.map((c) => c.name)).toEqual(expect.arrayContaining(['Captain Biscuit', 'Pip', 'Aunt Mabel']));
    const shared = list.data.find((c) => c.owner === 'shared') as CastCharacter;
    await h.json(`/v1/cast/${shared.id}`, { method: 'PATCH', body: { name: 'Mine' }, status: 403 });

    const draft = await h.json<{ name: string; voice: { voice: string } }>('/v1/cast/draft', { body: { description: 'Marigold, a cheerful witch who runs a night ferry' } });
    expect(draft).toMatchObject({ name: 'Marigold', source: 'model', voice: { voice: 'af_heart' } });
    await h.json('/v1/cast/draft', { body: { description: 'x' }, status: 422 });
    await h.json('/v1/cast', { body: { name: 'Neighbour', real_person: true }, status: 422 });

    const made = await h.json<CastCharacter>('/v1/cast', { body: { name: 'Marigold', look: 'a cheerful witch in a yellow coat', voice: { voice: 'af_heart', preset: 'warm' }, draw: 'sheet' }, status: 201 });
    expect(made.pictures.every((p) => p.state === 'drawing' && p.url === null)).toBe(true);
    h.world.now += 6000;
    const drawn = await h.json<CastCharacter>(`/v1/cast/${made.id}`);
    expect(drawn.pictures.every((p) => p.state === 'ready' && p.url)).toBe(true);
    const picture = await h.call('GET', drawn.pictures[0]!.url as string);
    expect(picture.headers.get('Content-Type')).toBe('image/svg+xml');

    // A new look: the old picture stays up while the new one is drawn.
    const again = await h.json<{ character: CastCharacter }>(`/v1/cast/${made.id}/pictures`, { body: { slots: ['side'] }, status: 202 });
    expect(again.character.pictures[1]).toMatchObject({ state: 'drawing', url: `/v1/cast/${made.id}/pictures/side?v=1` });
    h.world.now += 3000;
    expect((await h.json<CastCharacter>(`/v1/cast/${made.id}`)).pictures[1]?.url).toBe(`/v1/cast/${made.id}/pictures/side?v=2`);

    const copy = await h.json<CastCharacter>(`/v1/cast/${shared.id}/duplicate`, { body: {}, status: 201 });
    expect(copy).toMatchObject({ name: 'Aunt Mabel copy', owner: 'you', shared: false });
    expect(await h.json(`/v1/cast/${made.id}`, { method: 'DELETE' })).toEqual({ id: made.id, deleted: true });
    await h.json(`/v1/cast/${made.id}`, { status: 404 });
  });

  it('takes a film from a premise to a finished cut, then a nudge, a retake and a night roll', async () => {
    const h = harness();
    const seeded = await h.json<FilmList>('/v1/films');
    expect(seeded.data.map((f) => f.status).sort()).toEqual(['done', 'storyboard']);
    await h.json('/v1/films', { body: { premise: 'short' }, status: 422 });
    await h.json('/v1/films', { body: { premise: 'A long enough premise.', length: 45 }, status: 422 });

    const created = await h.json<Film>('/v1/films', { body: { premise: 'A small tin robot keeps a lighthouse. One evening a lost boat knocks at the door.', length: 30, style: 'gouache storybook' }, status: 201 });
    expect(created).toMatchObject({ status: 'writing', shots: [] });
    h.world.now += 3000;
    const board = await h.json<Film>(`/v1/films/${created.id}`);
    expect(board).toMatchObject({ status: 'storyboard', storyboard_source: 'model', title: "The Lighthouse Keeper's Robot", score: 'slow piano, sea wind' });
    expect(board.shots).toHaveLength(6);
    expect(board.seconds).toBe(Math.round((6 * 5 - 5 * 0.4) * 100) / 100);
    h.world.now += 6000;
    expect((await h.json<Film>(`/v1/films/${created.id}`)).shots.every((s) => s.keyframe.state === 'ready')).toBe(true);

    const rolled = await h.json<Film>(`/v1/films/${created.id}/roll`, { body: {}, status: 202 });
    expect(rolled.status).toBe('filming');
    await h.json(`/v1/films/${created.id}/roll`, { body: {}, status: 409 });
    await h.json(`/v1/films/${created.id}`, { method: 'PATCH', body: { style: 'noir' }, status: 409 });
    h.world.now += 5000;
    const filming = await h.json<Film>(`/v1/films/${created.id}`);
    expect(filming.progress).toMatchObject({ shots: 6, filmed: 0, spoken: 6, clips_total: 6 });
    expect(filming.progress.eta_s).toBeGreaterThan(0);
    expect(filming.shots[0]?.takes[0]?.state).toBe('working');
    expect(filming.shots[5]?.takes[0]?.state).toBe('waiting');
    h.world.now += 22_000;
    expect((await h.json<Film>(`/v1/films/${created.id}`)).status).toBe('assembling');
    h.world.now += 4000;
    const done = await h.json<Film>(`/v1/films/${created.id}`);
    expect(done).toMatchObject({ status: 'done', cut_stale: false, progress: { filmed: 6, clips_done: 6, eta_s: null } });
    expect(done.cut?.seconds).toBe(done.seconds);
    expect((await h.call('GET', done.cut!.url)).headers.get('Content-Type')).toBe('image/svg+xml');
    expect(await (await h.call('GET', done.cut!.subtitles_url as string)).text()).toContain('Every night at dusk');

    // A nudge of the timeline leaves the cut stale until it is exported again.
    const nudged = await h.json<Film>(`/v1/films/${created.id}`, { method: 'PATCH', body: { shots: nudgeBody(done.shots, done.shots[1]!.id, { hold: 1.5 }), mix: { crossfade: 0 } } });
    expect(nudged).toMatchObject({ status: 'done', cut_stale: true });
    expect(nudged.shots[1]?.length).toBe(6.5);
    await h.json(`/v1/films/${created.id}/assemble`, { body: {}, status: 202 });
    h.world.now += 4000;
    expect(await h.json<Film>(`/v1/films/${created.id}`)).toMatchObject({ status: 'done', cut_stale: false, seconds: 31.5 });

    await h.json(`/v1/films/${created.id}/shots/${done.shots[0]!.id}/retake`, { body: {}, status: 202 });
    h.world.now += 14_000;
    const retaken = await h.json<Film>(`/v1/films/${created.id}`);
    expect(retaken.shots[0]?.takes.map((t) => [t.n, t.state])).toEqual([[1, 'ready'], [2, 'ready']]);
    expect(retaken.shots[0]?.take).toBe(1);
    expect(retaken.status).toBe('done');
    await h.json(`/v1/films/${created.id}`, { method: 'PATCH', body: { shots: nudgeBody(retaken.shots, retaken.shots[0]!.id, { take: 5 }) }, status: 422 });

    const later = Math.floor(h.world.now / 1000) + 3600;
    expect(await h.json<Film>(`/v1/films/${created.id}/roll`, { body: { start_at: later }, status: 202 })).toMatchObject({ status: 'scheduled', start_at: later });
    expect(await h.json<Film>(`/v1/films/${created.id}/cancel`, { body: {} })).toMatchObject({ status: 'cancelled', start_at: null });
    expect(await h.json(`/v1/films/${created.id}`, { method: 'DELETE' })).toEqual({ id: created.id, deleted: true });
  });

  it('makes a plain storyboard for any other premise, and an animatic without clips', async () => {
    const h = harness();
    const created = await h.json<Film>('/v1/films', { body: { premise: 'A kettle dreams of being a steam train. It whistles all night. In the morning it makes the tea.', length: 30, mode: 'animatic', pictures: false }, status: 201 });
    h.world.now += 3000;
    const board = await h.json<Film>(`/v1/films/${created.id}`);
    expect(board).toMatchObject({ status: 'storyboard', storyboard_source: 'plain', mode: 'animatic' });
    expect(board.shots.map((s) => s.narration)).toEqual(['A kettle dreams of being a steam train.', 'It whistles all night.', 'In the morning it makes the tea.']);
    await h.json(`/v1/films/${created.id}/assemble`, { body: {}, status: 409 });
    await h.json(`/v1/films/${created.id}/shots/${board.shots[0]!.id}/retake`, { body: {}, status: 409 });
    await h.json(`/v1/films/${created.id}/roll`, { body: {}, status: 202 });
    h.world.now += 12_000;
    const done = await h.json<Film>(`/v1/films/${created.id}`);
    expect(done.status).toBe('done');
    expect(done.shots.every((s) => s.takes.length === 0 && s.keyframe.state === 'ready')).toBe(true);
  });
});
