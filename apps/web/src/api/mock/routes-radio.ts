/**
 * Mock Pie Radio (`/api/radio/*`, docs/PIE-RADIO.md): two saved stations over a small Library of songs, a queue that
 * moves when the player says so, a host break every few songs, and songs that "compose" for a few seconds. It runs
 * the same programme logic as the server (`@moonpie/shared` radio.ts), so the page behaves as it does for real.
 */
import { RADIO_PRESETS, RadioStationInputSchema, composeBrief, hostLine, rankCandidates, spokenTime, tasteOf } from '@moonpie/shared';
import type { RadioCandidate, RadioInfo, RadioItem, RadioQueue, RadioStation, RadioStationInput } from '@moonpie/shared';
import { synthWav } from './media';
import { makeRng } from './rng';
import { binary, err, json, notFound } from './router';
import type { Router } from './router';
import { worldSeconds } from './routes-auth';

interface Song { id: string; title: string; style: string; seconds: number; favorite: boolean; station: string | null; request: string; readyAt: number; createdAt: number }
interface Entry { id: string; type: 'song' | 'break'; song: Song | null; text: string | null; origin: RadioItem['origin'] }
interface Station { row: RadioStation; now: Entry | null; next: Entry[]; sinceBreak: number; votes: Map<string, 'up' | 'down'>; plays: Map<string, { plays: number; last: number }>; lastSeen: number; lastSong: string | null }

const SEED_SONGS: [string, string, number][] = [
  ['Flour Dust', 'lo-fi hip hop, warm electric piano, vinyl crackle', 18],
  ['Closing Time', 'lo-fi, mellow rhodes, soft drums, late night', 16],
  ['Sugar on the Counter', 'lofi beat, warm keys, tape hiss', 17],
  ['Night Shift', 'lo-fi hip hop, sleepy bass, rain', 15],
  ['Neon Avenue', 'synthwave, analog synths, driving bass, neon night', 18],
  ['Midnight Signal', 'synthwave, gated drums, retro lead', 16],
  ['Rainy Tram Ride', 'ambient piano, soft rain, mellow pads', 20],
  ['Brushed Morning', 'jazz trio, upright bass, brushed drums, piano', 17],
  ['Paper Lantern', 'indie folk, acoustic guitar, warm vocals', 19],
  ['Anvil', 'thrash metal, fast guitars', 14],
];

export function registerRadio(router: Router, world: unknown): void {
  const now = (): number => worldSeconds(world);
  const rng = makeRng(0x9ad10);
  const rand = (): number => rng.range(0, 1);
  let seq = 0;
  const id = (prefix: string): string => `${prefix}_${(0x51ce0000 + ++seq).toString(36)}mock${seq.toString(36).padStart(4, '0')}`;
  const songs: Song[] = SEED_SONGS.map(([title, style, seconds], index) => ({ id: `mus_radiomock${String(index).padStart(4, '0')}`, title, style, seconds, favorite: index === 1, station: null, request: '', readyAt: 0, createdAt: now() - (index + 2) * 86_400 }));
  const stations = new Map<string, Station>();
  const config = { songs_per_hour: 4, songs_per_day: 24, song_seconds: 150, keep_days: 7, max_stations: 12 };

  const make = (input: RadioStationInput): Station => {
    const at = now();
    const row: RadioStation = { ...input, id: id('rad'), taste: '', likes: 0, dislikes: 0, plays: 0, on_air: false, created_at: at, updated_at: at };
    const station: Station = { row, now: null, next: [], sinceBreak: 0, votes: new Map(), plays: new Map(), lastSeen: 0, lastSong: null };
    stations.set(row.id, station);
    return station;
  };
  for (const preset of RADIO_PRESETS.slice(0, 2)) make(RadioStationInputSchema.parse({ name: preset.name, style: preset.style, vocals: preset.vocals, color: preset.color, host: { every: 2 } }));

  const refresh = (s: Station): RadioStation => {
    const liked = [...s.votes].filter(([, v]) => v === 'up').map(([songId]) => songs.find((song) => song.id === songId)?.style ?? '');
    s.row = { ...s.row, taste: tasteOf(liked, s.row.style), likes: liked.length, dislikes: s.votes.size - liked.length, plays: [...s.plays.values()].reduce((sum, p) => sum + p.plays, 0), on_air: now() - s.lastSeen <= 120 };
    return s.row;
  };
  const composedSince = (since: number): number => songs.filter((song) => song.station && song.createdAt >= since).length;
  const composeBlock = (s: Station, request: boolean): string | null => {
    if (composedSince(now() - 3600) >= config.songs_per_hour) return `The limit of ${config.songs_per_hour} new songs an hour is reached; the station plays from your Library meanwhile.`;
    if (!request && s.row.new_share <= 0) return 'This station plays Library songs only (new music is set to none).';
    return null;
  };
  const compose = (s: Station, request: string): Song => {
    const brief = composeBrief({ style: s.row.style, vocals: s.row.vocals, taste: s.row.taste }, songs.map((song) => song.title), rand, request);
    const song: Song = { id: id('mus'), title: brief.title, style: brief.prompt, seconds: 16, favorite: false, station: s.row.id, request, readyAt: now() + 12, createdAt: now() };
    songs.push(song);
    return song;
  };

  const fill = (s: Station): { matches: number; widened: boolean } => {
    const at = now();
    const ready = songs.filter((song) => song.readyAt <= at);
    const candidates = ready.map((song): RadioCandidate => {
      const played = s.plays.get(song.id);
      return { job_id: song.id, text: `${song.title}, ${song.style}`, favorite: song.favorite, vote: s.votes.get(song.id) ?? null, station_made: song.station === s.row.id, last_played_ago_s: played ? at - played.last : null, plays: played?.plays ?? 0, created_at: song.createdAt };
    });
    const { ranked, widened, matches } = rankCandidates(s.row.style, candidates, rand);
    const queued = new Set([s.now?.song?.id, ...s.next.map((entry) => entry.song?.id)]);
    // A finished request goes first.
    for (const song of ready) if (song.request && song.station === s.row.id && !queued.has(song.id) && !s.plays.has(song.id)) {
      s.next.unshift({ id: id('itm'), type: 'song', song, text: null, origin: 'request' });
      queued.add(song.id);
    }
    while (s.next.filter((entry) => entry.type === 'song').length < 3) {
      const pick = ranked.find((c) => !queued.has(c.job_id));
      const song = pick ? songs.find((candidate) => candidate.id === pick.job_id) : null;
      if (!song) break;
      queued.add(song.id);
      if (s.row.host.enabled && s.sinceBreak >= s.row.host.every && s.next[s.next.length - 1]?.type !== 'break') {
        s.next.push({ id: id('itm'), type: 'break', song: null, text: null, origin: 'host' });
        s.sinceBreak = 0;
      }
      s.next.push({ id: id('itm'), type: 'song', song, text: null, origin: song.station === s.row.id ? 'new' : 'library' });
      s.sinceBreak += 1;
    }
    s.next.forEach((entry, index) => {
      if (entry.type !== 'break' || entry.text) return;
      const before = index === 0 ? s.now : s.next[index - 1];
      const after = s.next[index + 1];
      const clock = new Date(at * 1000);
      entry.text = hostLine({ station: s.row.name, host: s.row.host.name, previous: before?.song?.title ?? s.lastSong, upcoming: after?.song?.title ?? null, upcoming_new: after?.origin === 'new' || after?.origin === 'request', time: s.row.host.say_time ? spokenTime(clock.getHours(), clock.getMinutes()) : null, news: s.row.host.mention_activity ? 'By the way, your video Harbour at dawn has finished' : null }, rand);
    });
    if (!s.now && s.next.length) s.now = s.next.shift() as Entry;
    return { matches, widened };
  };

  const item = (s: Station, entry: Entry): RadioItem => {
    const song = entry.song;
    const vote = song ? (s.votes.get(song.id) ?? null) : null;
    const ago = song ? Math.max(0, now() - song.readyAt) : 0;
    return {
      id: entry.id, type: entry.type, state: 'ready', job_id: song?.id ?? `voi_${entry.id.slice(4)}`,
      title: song ? song.title : `Host break · ${s.row.host.name}`,
      subtitle: !song ? 'ready' : entry.origin === 'library' ? `from your Library${vote === 'up' ? ' · liked' : song.favorite ? ' · favourite' : ''}` : `${entry.origin === 'request' ? 'Your request' : 'New song'} · composed ${ago < 90 ? 'a moment ago' : `${Math.round(ago / 60)} minutes ago`} · ACE-Step`,
      style: song?.style ?? '', origin: entry.origin,
      audio_url: song ? `/api/radio/stations/${s.row.id}/songs/${song.id}/audio` : `/api/radio/stations/${s.row.id}/breaks/voi_${entry.id.slice(4)}/audio`,
      jingle_url: !song && s.row.jingle ? `/api/radio/stations/${s.row.id}/jingle` : null,
      cover_url: null, duration_s: song?.seconds ?? null, progress: 1, text: entry.text, vote,
    };
  };

  const queue = (s: Station, listening: boolean): RadioQueue => {
    if (listening) s.lastSeen = now();
    const { matches, widened } = fill(s);
    const at = now();
    const mine = songs.filter((song) => song.station === s.row.id);
    let note = composeBlock(s, false);
    if (!note && listening && !mine.some((song) => song.readyAt > at) && mine.filter((song) => !s.plays.has(song.id) && !song.request).length < 2) compose(s, '');
    note = composeBlock(s, false);
    const composing = songs.filter((song) => song.station === s.row.id && song.readyAt > at).map((song): RadioItem => {
      const progress = Math.max(0, Math.min(0.99, 1 - (song.readyAt - at) / 12));
      return { id: `job_${song.id}`, type: 'song', state: 'composing', job_id: song.id, title: song.request ? `New song: "${song.request}"` : song.title, subtitle: `composing ${Math.round(progress * 100)}%`, style: song.style, origin: song.request ? 'request' : 'new', audio_url: null, jingle_url: null, cover_url: null, duration_s: config.song_seconds, progress, text: null, vote: null };
    });
    return { station: refresh(s), now: s.now ? item(s, s.now) : null, next: s.next.map((entry) => item(s, entry)), composing, compose_note: note, library_matches: matches, widened };
  };

  const info = (): RadioInfo => ({
    enabled: true, presets: [...RADIO_PRESETS], max_stations: config.max_stations, can_compose: true, can_speak: true, can_jingle: true, compose_why_not: null,
    voices: [{ id: 'af_heart', name: 'Heart' }, { id: 'am_michael', name: 'Michael' }, { id: 'bf_emma', name: 'Emma' }, { id: 'bm_george', name: 'George' }],
    limits: { songs_per_hour: config.songs_per_hour, songs_per_day: config.songs_per_day, song_seconds: config.song_seconds, keep_days: config.keep_days },
  });
  const need = (stationId: string | undefined): Station | null => stations.get(stationId ?? '') ?? null;
  const invalid = (error: unknown): Response => {
    const issue = (error as { issues?: { path: (string | number)[]; message: string }[] }).issues?.[0];
    return err(400, 'invalid_request', issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid request');
  };

  router.get('/api/radio/info', () => json(info()));
  router.get('/api/radio/stations', () => json({ stations: [...stations.values()].map(refresh) }));
  router.post('/api/radio/stations', (ctx) => {
    if (stations.size >= config.max_stations) return err(409, 'conflict', `You already have ${config.max_stations} stations, the most this server allows: delete one first`);
    const parsed = RadioStationInputSchema.safeParse(ctx.body);
    if (!parsed.success) return invalid(parsed.error);
    return json(make(parsed.data).row, 201);
  });
  router.get('/api/radio/stations/:id', (ctx) => {
    const s = need(ctx.params['id']);
    return s ? json(refresh(s)) : notFound('no such station');
  });
  router.patch('/api/radio/stations/:id', (ctx) => {
    const s = need(ctx.params['id']);
    if (!s) return notFound('no such station');
    const { name, style, vocals, new_share, jingle, color, host } = s.row;
    const parsed = RadioStationInputSchema.safeParse({ name, style, vocals, new_share, jingle, color, ...ctx.body, host: { ...host, ...((ctx.body['host'] as object | undefined) ?? {}) } });
    if (!parsed.success) return invalid(parsed.error);
    if (parsed.data.style !== s.row.style) s.next = [];
    s.row = { ...s.row, ...parsed.data, updated_at: now() };
    return json(refresh(s));
  });
  router.delete('/api/radio/stations/:id', (ctx) => (stations.delete(ctx.params['id'] ?? '') ? json({ deleted: true }) : notFound('no such station')));
  router.get('/api/radio/stations/:id/queue', (ctx) => {
    const s = need(ctx.params['id']);
    return s ? json(queue(s, ['1', 'true'].includes(ctx.query.get('listening') ?? ''))) : notFound('no such station');
  });
  router.post('/api/radio/stations/:id/next', (ctx) => {
    const s = need(ctx.params['id']);
    if (!s) return notFound('no such station');
    if (s.now && ctx.body['item_id'] === s.now.id) {
      if (s.now.song) {
        const played = s.plays.get(s.now.song.id);
        s.plays.set(s.now.song.id, { plays: (played?.plays ?? 0) + 1, last: now() });
        s.lastSong = s.now.song.title;
      }
      s.now = s.next.shift() ?? null;
    }
    return json(queue(s, true));
  });
  router.post('/api/radio/stations/:id/vote', (ctx) => {
    const s = need(ctx.params['id']);
    if (!s) return notFound('no such station');
    const vote = ctx.body['vote'];
    const song = songs.find((candidate) => candidate.id === ctx.body['job_id']);
    if (vote !== 'up' && vote !== 'down' && vote !== null) return err(422, 'invalid_request', 'vote must be "up", "down" or null', undefined, 'vote');
    if (!song) return notFound('no such song');
    if (vote === null) s.votes.delete(song.id);
    else s.votes.set(song.id, vote);
    if (vote === 'down') s.next = s.next.filter((entry) => entry.song?.id !== song.id);
    return json(queue(s, false));
  });
  router.post('/api/radio/stations/:id/request', (ctx) => {
    const s = need(ctx.params['id']);
    if (!s) return notFound('no such station');
    const text = typeof ctx.body['text'] === 'string' ? ctx.body['text'].trim() : '';
    if (text.length < 2 || text.length > 200) return err(422, 'invalid_request', 'text must say what you would like to hear, in 2 to 200 characters', undefined, 'text');
    const block = composeBlock(s, true);
    if (block) return err(409, 'conflict', block);
    compose(s, text);
    return json(queue(s, true));
  });
  const wav = (seedText: string, seconds: number, kind: 'sfx' | 'speech'): Response => {
    let seed = 7;
    for (const char of seedText) seed = (seed * 31 + char.charCodeAt(0)) >>> 0;
    return binary(synthWav(seed, seconds, kind).bytes, 'audio/wav', { 'Cache-Control': 'private, max-age=3600' });
  };
  router.get('/api/radio/stations/:id/songs/:job/audio', (ctx) => {
    const song = songs.find((candidate) => candidate.id === ctx.params['job']);
    return need(ctx.params['id']) && song ? wav(song.id, song.seconds, 'sfx') : notFound('no such song');
  });
  router.get('/api/radio/stations/:id/breaks/:job/audio', (ctx) => (need(ctx.params['id']) ? wav(ctx.params['job'] ?? '', 5, 'speech') : notFound('no such host break')));
  router.get('/api/radio/stations/:id/jingle', (ctx) => (need(ctx.params['id']) ? wav(`jingle${ctx.params['id']}`, 2, 'sfx') : notFound('no such station')));
}
