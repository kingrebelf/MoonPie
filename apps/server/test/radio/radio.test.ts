import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RADIO_PRESETS, cleanSpoken, composeBrief, fitScore, genreTokens, hostLine, hostMessages, rankCandidates, spokenTime, styleTokens, tasteOf,
  type RadioCandidate, type RadioInfo, type RadioQueue, type RadioStation,
} from '@moonpie/shared';
import { startWorkflowServer, waitFor, type WorkflowServer } from './helpers.js';

/** Pie Radio: the programme logic (pure), then stations, the queue, the host and the composer on a real server with fake workers. */

const candidate = (id: string, text: string, extra: Partial<RadioCandidate> = {}): RadioCandidate => ({ job_id: id, text, favorite: false, vote: null, station_made: false, last_played_ago_s: null, plays: 0, created_at: 0, ...extra });
const fixed = (value: number) => () => value;

describe('programme logic (pure)', () => {
  it('reads a style as words, without numbers and filler', () => {
    expect(styleTokens('Lo-fi hip hop, warm keys, 70-85 bpm, no vocals')).toEqual(['lofi', 'hip', 'hop', 'warm', 'keys']);
    expect(styleTokens('hip-hop')).toEqual(['hiphop', 'hip', 'hop']);
    expect(genreTokens('lo-fi hip hop, warm keys')).toEqual(['lofi', 'hip', 'hop']);
    expect(fitScore(styleTokens('lo-fi, piano, rain'), 'Flour Dust, lofi beat with soft piano')).toBe(2 / 3);
    expect(fitScore(styleTokens('lo-fi, piano'), 'thrash metal')).toBe(0);
    expect(fitScore([], 'anything')).toBe(0);
  });

  it('plays what fits, never what was thumbed down, and widens to the whole Library when nothing fits', () => {
    const songs = [candidate('a', 'lo-fi piano'), candidate('b', 'thrash metal'), candidate('c', 'lo-fi beat', { vote: 'down' }), candidate('d', 'warm lo-fi keys', { vote: 'up' })];
    const lofi = rankCandidates('lo-fi, warm keys', songs, fixed(0));
    expect(lofi.widened).toBe(false);
    expect(lofi.matches).toBe(2);
    expect(lofi.ranked.map((c) => c.job_id)).toEqual(['d', 'a']);
    const polka = rankCandidates('polka accordion', songs, fixed(0));
    expect(polka.widened).toBe(true);
    expect(polka.ranked.map((c) => c.job_id).sort()).toEqual(['a', 'b', 'd']);
    expect(rankCandidates('anything', [], fixed(0))).toMatchObject({ ranked: [], widened: false, matches: 0 });
    // One shared word is not a fit: a jazz trio with a piano stays off the lo-fi station, a lofi beat stays on it.
    const loose = [candidate('lofi', 'lofi beat, tape hiss'), candidate('best', 'lo-fi hip hop, warm electric piano, vinyl crackle'), candidate('jazz', 'jazz trio, upright bass, piano'), candidate('rain', 'ambient piano, soft rain')];
    expect(rankCandidates('lo-fi hip hop, warm electric piano, soft drums, vinyl crackle', loose, fixed(0)).ranked.map((c) => c.job_id)).toEqual(['best', 'lofi']);
  });

  it('pushes a song that just played to the back, and puts an unheard new song near the front', () => {
    const songs = [candidate('just', 'lo-fi piano', { last_played_ago_s: 60, plays: 1 }), candidate('old', 'lo-fi piano', { last_played_ago_s: 30 * 3600, plays: 1 }), candidate('never', 'lo-fi piano'), candidate('fresh', 'whatever', { station_made: true })];
    expect(rankCandidates('lo-fi piano', songs, fixed(0)).ranked.map((c) => c.job_id)).toEqual(['fresh', 'never', 'old', 'just']);
  });

  it('remembers what a station likes, beyond its own style', () => {
    expect(tasteOf(['lo-fi, vinyl crackle, rhodes', 'lo-fi, vinyl crackle, soft sax'], 'lo-fi')).toBe('vinyl crackle, rhodes, soft sax');
    expect(tasteOf([], 'lo-fi')).toBe('');
  });

  it('writes a brief for a new song: style, taste, a fresh title, the request first', () => {
    const station = { style: 'lo-fi, warm keys', vocals: 'instrumental' as const, taste: 'vinyl crackle' };
    const first = composeBrief(station, [], fixed(0));
    expect(first).toMatchObject({ title: 'Flour Dust', instrumental: true });
    expect(first.prompt).toContain('lo-fi, warm keys, vinyl crackle');
    let n = 0;
    const second = composeBrief(station, ['flour dust'], () => [0, 0, 0.5, 0.5, 0][n++ % 5] as number);
    expect(second.title).not.toBe('Flour Dust');
    const wish = composeBrief({ ...station, vocals: 'songs' }, [], fixed(0), '  something for   rain ');
    expect(wish.prompt.startsWith('something for rain, lo-fi')).toBe(true);
    expect(wish.instrumental).toBe(false);
  });

  it('says the time like a host, and builds a line only from the facts', () => {
    expect(spokenTime(9, 10)).toBe('ten past nine');
    expect(spokenTime(9, 58)).toBe("ten o'clock");
    expect(spokenTime(15, 30)).toBe('half past three');
    expect(spokenTime(23, 44)).toBe('quarter to twelve');
    expect(spokenTime(0, 2)).toBe("twelve o'clock");
    const facts = { station: 'Lo-fi bakery', host: 'Captain Biscuit', previous: 'Flour Dust', upcoming: 'Closing Time', upcoming_new: true, time: 'ten past nine', news: 'By the way, your video Harbour has finished' };
    const line = hostLine(facts, fixed(0));
    for (const word of ['Flour Dust', 'ten past nine', 'Harbour', 'Closing Time', 'Captain Biscuit']) expect(line).toContain(word);
    expect(hostLine({ ...facts, previous: null, time: null, news: null, upcoming: null }, fixed(0))).toBe('This is Lo-fi bakery. I am Captain Biscuit. Stay close.');
    const [system, user] = hostMessages({ ...facts, time: null });
    expect(system?.content).toMatch(/Use only the facts given/);
    expect(user?.content).toContain('Do not mention the time');
    expect(user?.content).toContain('brand-new song');
  });

  it('cleans what a model answered into one spoken line', () => {
    expect(cleanSpoken('<think>plan</think> "That was **Flour Dust**.\n\nStay close."')).toBe('That was Flour Dust. Stay close.');
    expect(cleanSpoken(`${'One sentence here. '.repeat(40)}`, 100).length).toBeLessThanOrEqual(100);
  });
});

describe('stations, queue, host and composer', () => {
  let server: WorkflowServer;
  let key: string;
  let llmKey: string;
  let other: string;
  let clock = 0;
  const api = (path: string, options: { method?: string; body?: unknown; key?: string } = {}) => server.call(path, { key, ...options });
  const queueOf = async (id: string, listening = true, as = key): Promise<RadioQueue> => (await api(`/api/radio/stations/${id}/queue${listening ? '?listening=1' : ''}`, { key: as })).json as RadioQueue;

  async function makeSong(name: string, prompt: string, as = key): Promise<string> {
    const res = await api('/v1/music', { key: as, body: { prompt, instrumental: true, seconds: 20, variations: 1, name, cover: false } });
    expect(res.status, res.text).toBe(202);
    const id = (res.json.jobs?.[0]?.id ?? res.json.id) as string;
    await waitFor(async () => ['succeeded', 'failed'].includes((await api(`/v1/jobs/${id}`, { key: as })).json.state), 20_000, `song ${name}`);
    return id;
  }

  async function makeStation(body: Record<string, unknown>, as = key): Promise<RadioStation> {
    const res = await api('/api/radio/stations', { key: as, body });
    expect(res.status, res.text).toBe(201);
    return res.json as RadioStation;
  }

  const composedFor = (stationId: string) => server.generators.jobs!.list({ principal: { kind: 'key', key: server.app.ctx.keys.list().find((k) => k.name === 'admin')! }, kinds: ['music'], limit: 200, offset: 0 }).jobs.filter((job) => (job.params.meta.radio as { station?: string } | undefined)?.station === stationId);

  beforeAll(async () => {
    server = await startWorkflowServer({
      radio: { songs_per_hour: 3, songs_per_day: 5 },
      radioTest: { now: () => Date.now() / 1000 + clock, llm: async (_principal, messages) => (messages[0]?.content.includes('songwriter') ? '{"title": "Model Song", "style": "soft", "lyrics": "[Verse]\\nA line that is long enough to count as lyrics for a song\\n[Chorus]\\nAnother line"}' : 'The model wrote this line for the host, and it is long enough.') },
    });
    key = server.createKey({ name: 'listener' }).key;
    llmKey = server.createKey({ name: 'with-llm', scopes: ['sound', 'voice', 'llm'] }).key;
    other = server.createKey({ name: 'other' }).key;
    server.createKey({ name: 'admin', scopes: ['admin'] });
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('says what this server can do, and lists the presets', async () => {
    const info = (await api('/api/radio/info')).json as RadioInfo;
    expect(info).toMatchObject({ enabled: true, can_compose: true, can_speak: true, can_jingle: true, compose_why_not: null, max_stations: 12, limits: { songs_per_hour: 3, songs_per_day: 5, song_seconds: 150, keep_days: 7 } });
    expect(info.presets.map((p) => p.id)).toEqual(RADIO_PRESETS.map((p) => p.id));
    expect((await server.call('/api/radio/info')).status).toBe(401);
    expect((await api('/api/radio/info', { key: server.createKey({ name: 'no-sound', scopes: ['images'] }).key })).status).toBe(403);
  });

  it('saves a station for its owner only, checks the input and edits it', async () => {
    expect((await api('/api/radio/stations', { body: { name: '', style: 'x' } })).status).toBe(400);
    const station = await makeStation({ name: 'Edit me', style: 'jazz trio, piano', host: { name: 'Ada' } });
    expect(station).toMatchObject({ name: 'Edit me', vocals: 'instrumental', new_share: 0.5, jingle: true, taste: '', likes: 0, plays: 0, on_air: false, host: { enabled: true, name: 'Ada', voice: 'af_heart', every: 3, say_time: true, mention_activity: false } });
    expect(station.id).toMatch(/^rad_/);
    expect((await api(`/api/radio/stations/${station.id}`, { key: other })).status).toBe(404);
    expect(((await api('/api/radio/stations', { key: other })).json as { stations: unknown[] }).stations).toEqual([]);
    const patched = await api(`/api/radio/stations/${station.id}`, { method: 'PATCH', body: { new_share: 0, host: { every: 5, mention_activity: true } } });
    expect(patched.json).toMatchObject({ new_share: 0, host: { name: 'Ada', every: 5, mention_activity: true } });
    expect((await api(`/api/radio/stations/${station.id}`, { method: 'PATCH', body: { new_share: 3 } })).status).toBe(400);
    expect((await api(`/api/radio/stations/${station.id}`, { method: 'DELETE' })).json).toEqual({ deleted: true });
    expect((await api(`/api/radio/stations/${station.id}`)).status).toBe(404);
  });

  it('starts at once from Library songs that fit, plays them through its own audio route and does not repeat itself', async () => {
    const lofi1 = await makeSong('Flour Dust', 'lo-fi hip hop, warm electric piano');
    const lofi2 = await makeSong('Closing Time', 'lofi beat, vinyl crackle');
    const metal = await makeSong('Anvil', 'thrash metal, fast guitars');
    await makeSong('Not mine', 'lo-fi piano', other);
    const station = await makeStation({ name: 'Lo-fi bakery', style: 'lo-fi hip hop, warm keys', new_share: 0, host: { enabled: false } });
    const first = await queueOf(station.id);
    expect(first.station.on_air).toBe(true);
    expect(first.library_matches).toBe(2);
    expect(first.widened).toBe(false);
    expect(first.now).toMatchObject({ type: 'song', state: 'ready', origin: 'library', subtitle: 'from your Library' });
    const queued = [first.now!.job_id, ...first.next.map((item) => item.job_id)];
    expect(queued.sort()).toEqual([lofi1, lofi2].sort());
    expect(queued).not.toContain(metal);
    expect(first.compose_note).toMatch(/Library songs only/);
    expect(first.composing).toEqual([]);
    const audio = await api(first.now!.audio_url!);
    expect(audio.status).toBe(200);
    expect(String(audio.headers['content-type'])).toMatch(/^audio\//);
    expect(audio.raw.length).toBeGreaterThan(1000);
    expect((await api(first.now!.audio_url!, { key: other })).status).toBe(404);
    // A stale or unknown item id changes nothing; the right one records the play and moves on.
    const stale = (await api(`/api/radio/stations/${station.id}/next`, { body: { item_id: 'itm_nope' } })).json as RadioQueue;
    expect(stale.now!.id).toBe(first.now!.id);
    const second = (await api(`/api/radio/stations/${station.id}/next`, { body: { item_id: first.now!.id, reason: 'ended' } })).json as RadioQueue;
    expect(second.now!.job_id).not.toBe(first.now!.job_id);
    expect(second.station.plays).toBe(1);
    // With two songs, the one that just played comes back only after the other.
    const third = (await api(`/api/radio/stations/${station.id}/next`, { body: { item_id: second.now!.id, reason: 'skip' } })).json as RadioQueue;
    expect(third.now!.job_id).toBe(first.now!.job_id);
  });

  it('steers by thumbs: a thumbs down never plays again, a thumbs up is remembered and tagged in the Library', async () => {
    const station = await makeStation({ name: 'Thumbs', style: 'lo-fi', new_share: 0, host: { enabled: false } });
    const before = await queueOf(station.id);
    const playing = before.now!.job_id!;
    const upcoming = before.next[0]!.job_id!;
    const down = (await api(`/api/radio/stations/${station.id}/vote`, { body: { job_id: upcoming, vote: 'down' } })).json as RadioQueue;
    expect(down.next.map((item) => item.job_id)).not.toContain(upcoming);
    expect(down.station.dislikes).toBe(1);
    const up = (await api(`/api/radio/stations/${station.id}/vote`, { body: { job_id: playing, vote: 'up' } })).json as RadioQueue;
    expect(up.now).toMatchObject({ vote: 'up', subtitle: 'from your Library · liked' });
    expect(up.station).toMatchObject({ likes: 1, dislikes: 1 });
    expect(up.station.taste.length).toBeGreaterThan(0);
    expect(server.app.ctx.db.get('SELECT tag FROM media_tags WHERE job_id = ?', playing)).toEqual({ tag: 'radio-liked' });
    await api(`/api/radio/stations/${station.id}/vote`, { body: { job_id: playing, vote: null } });
    expect(server.app.ctx.db.get('SELECT tag FROM media_tags WHERE job_id = ?', playing)).toBeUndefined();
    expect((await api(`/api/radio/stations/${station.id}/vote`, { body: { job_id: playing, vote: 'sideways' } })).status).toBe(422);
    expect((await api(`/api/radio/stations/${station.id}/vote`, { body: { job_id: 'mus_doesnotexist1', vote: 'up' } })).status).toBe(404);
  });

  it('the host speaks between songs: a hidden batch-class speech job, worded from the facts', async () => {
    const station = await makeStation({ name: 'Talky', style: 'lo-fi', new_share: 0, jingle: false, host: { name: 'Captain Biscuit', every: 1 } });
    const first = await queueOf(station.id);
    const hostBreak = [...first.next].find((item) => item.type === 'break');
    expect(hostBreak, JSON.stringify(first.next)).toBeTruthy();
    const ready = await waitFor(async () => (await queueOf(station.id)).next.find((item) => item.type === 'break' && item.state === 'ready'), 20_000, 'the host break');
    expect(ready.title).toBe('Host break · Captain Biscuit');
    expect(ready.text).toContain('Captain Biscuit');
    expect(ready.text).toContain(first.now!.title);
    expect(ready.jingle_url).toBeNull();
    const record = server.generators.jobs!.get(ready.job_id!)!;
    expect(record).toMatchObject({ kind: 'voice', cls: 'batch', state: 'succeeded' });
    expect(record.params.meta).toMatchObject({ hidden: true, radio: { station: station.id, kind: 'break' } });
    const audio = await api(ready.audio_url!);
    expect(audio.status).toBe(200);
    expect(String(audio.headers['content-type'])).toBe('audio/mpeg');
    expect((await api(ready.audio_url!, { key: other })).status).toBe(404);
    // The break plays after the song before it, and is not counted as a play.
    const after = (await api(`/api/radio/stations/${station.id}/next`, { body: { item_id: first.now!.id } })).json as RadioQueue;
    expect(after.now).toMatchObject({ type: 'break', id: ready.id });
    expect(after.station.plays).toBe(1);
  });

  it('lets the language model word the host line when the listener may use it', async () => {
    await makeSong('Model Lofi', 'lo-fi piano', llmKey);
    await makeSong('Model Lofi Two', 'lo-fi keys', llmKey);
    const station = await makeStation({ name: 'Worded', style: 'lo-fi', new_share: 0, jingle: false, host: { every: 1 } }, llmKey);
    await queueOf(station.id, true, llmKey);
    const ready = await waitFor(async () => (await queueOf(station.id, true, llmKey)).next.find((item) => item.type === 'break' && item.state === 'ready'), 20_000, 'the host break');
    expect(ready.text).toBe('The model wrote this line for the host, and it is long enough.');
  });

  it('composes new songs in the background at batch class while on air, and plays them as new', async () => {
    const station = await makeStation({ name: 'Fresh', style: 'lo-fi hip hop', new_share: 1, host: { enabled: false } });
    // Not listening: nothing is composed.
    const idle = await queueOf(station.id, false);
    expect(idle.station.on_air).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(composedFor(station.id)).toEqual([]);
    const started = await waitFor(async () => {
      const q = await queueOf(station.id);
      return composedFor(station.id).length > 0 ? q : null;
    }, 10_000, 'a composed song');
    expect(started.compose_note).toBeNull();
    const [job] = composedFor(station.id);
    expect(job).toMatchObject({ kind: 'music', cls: 'batch', model: 'music-ace' });
    expect(job!.params.public).toMatchObject({ engine: 'ace', instrumental: true, seconds: 150, quality: 'fast' });
    expect(String(job!.params.public.prompt)).toContain('lo-fi hip hop');
    expect(job!.params.meta).toMatchObject({ radio: { station: station.id, station_name: 'Fresh' } });
    expect(String(job!.params.meta.name)).toMatch(/^\w+ \w+$/);
    const fresh = await waitFor(async () => {
      const q = await queueOf(station.id);
      return [q.now, ...q.next].find((item) => item?.origin === 'new') ?? null;
    }, 20_000, 'the new song in the queue');
    expect(fresh).toMatchObject({ type: 'song', state: 'ready', job_id: job!.id });
    expect(fresh.subtitle).toMatch(/^New song · composed .* · ACE-Step$/);
    // It keeps at most two unheard songs in stock, and only one job at a time.
    await waitFor(async () => (await queueOf(station.id), composedFor(station.id).length >= 2), 20_000, 'the second composed song');
    await waitFor(() => composedFor(station.id).every((j) => j.state === 'succeeded'), 20_000, 'both to finish');
    await queueOf(station.id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(composedFor(station.id)).toHaveLength(2);
  });

  it('takes a request, puts it first when it is done, and stops at the hourly limit', async () => {
    const station = await makeStation({ name: 'Requests', style: 'ambient piano', vocals: 'songs', new_share: 0, host: { enabled: false } });
    expect((await api(`/api/radio/stations/${station.id}/request`, { body: { text: 'x' } })).status).toBe(422);
    const asked = await api(`/api/radio/stations/${station.id}/request`, { body: { text: 'something for rain' } });
    expect(asked.status, asked.text).toBe(200);
    const composing = (asked.json as RadioQueue).composing[0];
    expect(composing).toMatchObject({ state: 'composing', origin: 'request', title: 'New song: "something for rain"' });
    const record = server.generators.jobs!.get(composing!.job_id!)!;
    expect(record.cls).toBe('batch');
    expect(String(record.params.public.prompt).startsWith('something for rain, ambient piano')).toBe(true);
    // No llm scope on this key: a sung station still gets an instrumental rather than nothing.
    expect(record.params.public.instrumental).toBe(true);
    const done = await waitFor(async () => {
      const q = await queueOf(station.id);
      return q.next[0]?.origin === 'request' || q.now?.origin === 'request' ? q : null;
    }, 20_000, 'the requested song');
    expect([done.now, done.next[0]].find((item) => item?.origin === 'request')?.subtitle).toMatch(/^Your request · composed/);
    // Two were composed for "Fresh" and one here: the limit of three an hour is reached.
    const refused = await api(`/api/radio/stations/${station.id}/request`, { body: { text: 'one more please' } });
    expect(refused.status).toBe(409);
    expect(refused.json.error.message).toMatch(/limit of 3 new songs an hour/);
    expect((await queueOf(station.id)).compose_note).toMatch(/limit of 3 new songs an hour/);
  });

  it('writes lyrics with the language model for a sung station when the listener may use it', async () => {
    const station = await makeStation({ name: 'Sung', style: 'indie folk', vocals: 'songs', new_share: 0, host: { enabled: false } }, llmKey);
    const asked = await api(`/api/radio/stations/${station.id}/request`, { key: llmKey, body: { text: 'a song about bread' } });
    expect(asked.status, asked.text).toBe(200);
    const record = server.generators.jobs!.get((asked.json as RadioQueue).composing[0]!.job_id!)!;
    expect(record.params.public).toMatchObject({ instrumental: false });
    expect(String(record.params.public.lyrics)).toContain('[Chorus]');
    expect(record.params.meta.name).toBe('Model Song');
  });

  it('deletes composed songs nobody kept after radio.keep_days, and keeps liked ones and Studio songs', async () => {
    const jobs = server.generators.jobs!;
    const fresh = (await api('/api/radio/stations')).json.stations.find((s: RadioStation) => s.name === 'Fresh') as RadioStation;
    const [kept, dropped] = composedFor(fresh.id);
    await api(`/api/radio/stations/${fresh.id}/vote`, { body: { job_id: kept!.id, vote: 'up' } });
    const studioSongs = jobs.list({ principal: { kind: 'key', key: server.app.ctx.keys.list().find((k) => k.name === 'listener')! }, kinds: ['music'], limit: 200, offset: 0 }).jobs.filter((job) => !job.params.meta.radio).length;
    expect(server.radio.service!.expire()).toBe(0);
    clock = 8 * 86_400;
    const removed = server.radio.service!.expire();
    expect(removed).toBeGreaterThanOrEqual(1);
    expect(jobs.get(dropped!.id)).toBeNull();
    expect(jobs.get(kept!.id)).not.toBeNull();
    expect(jobs.list({ principal: { kind: 'key', key: server.app.ctx.keys.list().find((k) => k.name === 'listener')! }, kinds: ['music'], limit: 200, offset: 0 }).jobs.filter((job) => !job.params.meta.radio).length).toBe(studioSongs);
    clock = 0;
  });

  it('limits how many stations one owner saves', async () => {
    const mine = ((await api('/api/radio/stations', { key: other })).json as { stations: unknown[] }).stations.length;
    for (let i = mine; i < 12; i += 1) await makeStation({ name: `S${i}`, style: 'any style' }, other);
    const over = await api('/api/radio/stations', { key: other, body: { name: 'One too many', style: 'any style' } });
    expect(over.status).toBe(409);
    expect(over.json.error.message).toMatch(/12 stations/);
  });
});

describe('a server without the music and voice models, and the off switch', () => {
  let server: WorkflowServer;
  let key: string;
  beforeAll(async () => {
    server = await startWorkflowServer({ without: ['music-ace', 'voice', 'avatar', 'sound-sa3'], workerPortBase: 9360 });
    key = server.createKey({ name: 'listener' }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('says why nothing is composed, and still keeps stations', async () => {
    const info = (await server.call('/api/radio/info', { key })).json as RadioInfo;
    expect(info).toMatchObject({ can_compose: false, can_speak: false, can_jingle: false });
    expect(info.compose_why_not).toMatch(/ACE-Step\) is not installed/);
    const station = (await server.call('/api/radio/stations', { key, body: { name: 'Quiet', style: 'lo-fi' } })).json as RadioStation;
    const queue = (await server.call(`/api/radio/stations/${station.id}/queue?listening=1`, { key })).json as RadioQueue;
    expect(queue).toMatchObject({ now: null, next: [], composing: [], library_matches: 0 });
    expect(queue.compose_note).toMatch(/not installed/);
    expect((await server.call(`/api/radio/stations/${station.id}/request`, { key, body: { text: 'something for rain' } })).status).toBe(409);
  });

  it('answers 404 everywhere but info while radio.enabled is off', async () => {
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    const off = await server.call('/api/settings', { key: admin, method: 'PATCH', body: { radio: { enabled: false } } });
    expect(off.status, off.text).toBe(200);
    expect((await server.call('/api/radio/stations', { key })).status).toBe(404);
    expect(((await server.call('/api/radio/info', { key })).json as RadioInfo).enabled).toBe(false);
    expect((await server.call('/api/settings', { key: admin, method: 'PATCH', body: { radio: { songs_per_hour: 999 } } })).status).toBe(400);
  });
});
