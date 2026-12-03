/**
 * Pie Radio and Daily Slice in the web app: the pure pieces of their pages, their place in the Workflows hub, and the
 * mock routes behind `npm run dev:mock` (driven through the router, as the contract tests do).
 */
import { describe, expect, it } from 'vitest';
import type { RadioInfo, RadioQueue, RadioStation, SliceEdition, SliceInfo, SliceLine } from '@moonpie/shared';
import { guard } from '../../src/api/mock';
import { clock, shareWords, sourcesOf, styleChips } from '../../src/pages/workflows/pie-radio/api';
import { daysWords, editionStatus, whenText } from '../../src/pages/workflows/daily-slice/api';
import { WORKFLOWS, workflowBySlug } from '../../src/pages/workflows/registry';
import { harness } from '../contract/harness';

describe('the Workflows hub', () => {
  it('lists Pie Radio under Explore and Daily Slice under Automate, each with its explainer', () => {
    expect(workflowBySlug('pie-radio')).toMatchObject({ title: 'Pie Radio', group: 'Explore', scope: 'sound', explainer: '/explainers/pie-radio.mp4', poster: '/explainers/pie-radio.jpg' });
    expect(workflowBySlug('daily-slice')).toMatchObject({ title: 'Daily Slice', group: 'Automate', scope: null, explainer: '/explainers/daily-slice.mp4', poster: '/explainers/daily-slice.jpg' });
    expect(WORKFLOWS.filter((w) => w.slug === 'pie-radio' || w.slug === 'daily-slice')).toHaveLength(2);
  });
});

describe('Pie Radio: page helpers', () => {
  it('plays the jingle before a host break, and one file for a song', () => {
    expect(sourcesOf({ type: 'song', audio_url: '/a', jingle_url: null })).toEqual(['/a']);
    expect(sourcesOf({ type: 'break', audio_url: '/b', jingle_url: '/j' })).toEqual(['/j', '/b']);
    expect(sourcesOf({ type: 'break', audio_url: '/b', jingle_url: null })).toEqual(['/b']);
    expect(sourcesOf({ type: 'song', audio_url: null, jingle_url: null })).toEqual([]);
    expect(sourcesOf(null)).toEqual([]);
  });

  it('formats times, the share of new music and style chips', () => {
    expect(clock(160)).toBe('2:40');
    expect(clock(5.9)).toBe('0:05');
    expect(clock(null)).toBe('');
    expect([0, 0.2, 0.5, 0.8, 1].map(shareWords)).toEqual(['Library only', 'mostly Library, some new', 'half new, half Library', 'mostly new music', 'new music first']);
    expect(styleChips('lo-fi, warm keys ,, 70-85 bpm; cosy', 3)).toEqual(['lo-fi', 'warm keys', '70-85 bpm']);
  });
});

describe('Daily Slice: page helpers', () => {
  it('names sets of days and formats a time in a zone', () => {
    expect(daysWords([1, 2, 3, 4, 5])).toBe('weekdays');
    expect(daysWords([6, 0])).toBe('weekends');
    expect(daysWords([0, 1, 2, 3, 4, 5, 6])).toBe('every day');
    expect(daysWords([0, 3, 1])).toBe('Mon, Wed, Sun');
    expect(daysWords([])).toBe('no day');
    expect(whenText(Date.UTC(2026, 11, 2, 7, 30) / 1000, 'UTC')).toBe('Wed 2 Dec, 07:30');
    expect(whenText(Date.UTC(2026, 11, 2, 7, 30) / 1000, 'America/Chicago')).toBe('Wed 2 Dec, 01:30');
  });

  it('says what happened to a briefing', () => {
    const base = { status: 'ready' as const, delivered_at: 1 as number | null, delivery: {} as Record<string, string>, video_state: 'none' as const, format: 'voice' as const };
    expect(editionStatus({ ...base, status: 'preparing' })).toEqual({ label: 'being made', tone: 'accent' });
    expect(editionStatus({ ...base, status: 'failed' })).toEqual({ label: 'failed', tone: 'danger' });
    expect(editionStatus({ ...base, delivered_at: null })).toEqual({ label: 'on this page only', tone: 'neutral' });
    expect(editionStatus({ ...base, delivery: { chat: 'sent', email: 'skipped: no mail' } })).toEqual({ label: 'sent', tone: 'ok' });
    expect(editionStatus({ ...base, delivery: { chat: 'skipped: no linked chat' } })).toEqual({ label: 'not sent', tone: 'warn' });
    expect(editionStatus({ ...base, delivery: { chat: 'failed: timeout' } })).toEqual({ label: 'not delivered', tone: 'danger' });
    expect(editionStatus({ ...base, format: 'video', video_state: 'rendering' })).toEqual({ label: 'video rendering', tone: 'accent' });
  });
});

describe('mock Pie Radio', () => {
  it('needs the sound scope', () => {
    harness({ role: 'viewer' });
    expect(guard('GET', '/api/radio/stations')?.status).toBe(403);
    harness();
    expect(guard('GET', '/api/radio/stations')).toBeNull();
  });

  it('plays what fits, moves on, takes votes and requests, and composes while on air', async () => {
    const h = harness();
    const info = await h.json<RadioInfo>('/api/radio/info');
    expect(info).toMatchObject({ enabled: true, can_compose: true, can_speak: true });
    expect(info.presets.length).toBeGreaterThan(3);
    const { stations } = await h.json<{ stations: RadioStation[] }>('/api/radio/stations');
    expect(stations.map((s) => s.name)).toEqual(['Lo-fi bakery', 'Synthwave drive']);
    const id = stations[0]!.id;
    const first = await h.json<RadioQueue>(`/api/radio/stations/${id}/queue?listening=1`);
    expect(first.station.on_air).toBe(true);
    expect(first.library_matches).toBe(4);
    expect(first.now).toMatchObject({ type: 'song', state: 'ready', origin: 'library' });
    const titles = [first.now, ...first.next].filter((item) => item?.type === 'song').map((item) => item!.title);
    expect(titles).not.toContain('Anvil');
    expect(titles).not.toContain('Neon Avenue');
    // The host comes after two songs here, with a line about the songs around it and the jingle first.
    const hostBreak = first.next.find((item) => item.type === 'break');
    expect(hostBreak?.title).toBe('Host break · Captain Biscuit');
    expect(hostBreak?.text).toContain('Captain Biscuit');
    expect(hostBreak?.jingle_url).toBe(`/api/radio/stations/${id}/jingle`);
    // Listening started a new song at once.
    expect(first.composing).toHaveLength(1);
    expect(first.composing[0]).toMatchObject({ state: 'composing', origin: 'new' });
    const audio = await h.call('GET', first.now!.audio_url!);
    expect(audio.headers.get('content-type')).toBe('audio/wav');
    expect((await audio.arrayBuffer()).byteLength).toBeGreaterThan(10_000);

    const stale = await h.json<RadioQueue>(`/api/radio/stations/${id}/next`, { body: { item_id: 'itm_nope' } });
    expect(stale.now!.id).toBe(first.now!.id);
    const second = await h.json<RadioQueue>(`/api/radio/stations/${id}/next`, { body: { item_id: first.now!.id, reason: 'ended' } });
    expect(second.now!.id).toBe(first.next[0]!.id);
    expect(second.station.plays).toBe(1);

    const upcoming = second.next.find((item) => item.type === 'song')!;
    const down = await h.json<RadioQueue>(`/api/radio/stations/${id}/vote`, { body: { job_id: upcoming.job_id, vote: 'down' } });
    expect(down.next.map((item) => item.job_id)).not.toContain(upcoming.job_id);
    const up = await h.json<RadioQueue>(`/api/radio/stations/${id}/vote`, { body: { job_id: second.now!.job_id, vote: 'up' } });
    expect(up.now).toMatchObject({ vote: 'up', subtitle: 'from your Library · liked' });
    expect(up.station).toMatchObject({ likes: 1, dislikes: 1 });
    expect((await h.call('POST', `/api/radio/stations/${id}/vote`, { job_id: 'x', vote: 'maybe' })).status).toBe(422);

    const asked = await h.json<RadioQueue>(`/api/radio/stations/${id}/request`, { body: { text: 'something for rain' } });
    expect(asked.composing.map((item) => item.title)).toContain('New song: "something for rain"');
    expect((await h.call('POST', `/api/radio/stations/${id}/request`, { text: 'x' })).status).toBe(422);
    // Twelve seconds later the request is done and goes first.
    h.world.now += 13_000;
    const later = await h.json<RadioQueue>(`/api/radio/stations/${id}/queue?listening=1`);
    expect(later.next[0]).toMatchObject({ origin: 'request', state: 'ready' });
    expect(later.next[0]!.subtitle).toMatch(/^Your request · composed/);
  });

  it('creates, edits and deletes stations, and refuses bad input', async () => {
    const h = harness();
    expect((await h.call('POST', '/api/radio/stations', { name: '', style: 'x' })).status).toBe(400);
    const made = await h.json<RadioStation>('/api/radio/stations', { body: { name: 'Kitchen jazz', style: 'jazz trio, piano', host: { name: 'Ada' } }, status: 201 });
    expect(made).toMatchObject({ name: 'Kitchen jazz', new_share: 0.5, host: { name: 'Ada', every: 3, enabled: true } });
    const edited = await h.json<RadioStation>(`/api/radio/stations/${made.id}`, { method: 'PATCH', body: { new_share: 0, host: { every: 5 } } });
    expect(edited).toMatchObject({ new_share: 0, host: { name: 'Ada', every: 5 } });
    const queue = await h.json<RadioQueue>(`/api/radio/stations/${made.id}/queue?listening=1`);
    expect(queue.compose_note).toMatch(/Library songs only/);
    expect(queue.composing).toEqual([]);
    expect(queue.now?.title).toBe('Brushed Morning');
    expect(await h.json(`/api/radio/stations/${made.id}`, { method: 'DELETE' })).toEqual({ deleted: true });
    expect((await h.call('GET', `/api/radio/stations/${made.id}/queue`)).status).toBe(404);
  });
});

describe('mock Daily Slice', () => {
  it('is open to every signed-in role', () => {
    harness({ role: 'viewer' });
    expect(guard('GET', '/api/daily-slice/info')).toBeNull();
    harness({ loggedOut: true });
    expect(guard('GET', '/api/daily-slice/info')?.status).toBe(401);
    harness();
  });

  it('keeps settings as a merge, previews the rundown and has a history', async () => {
    const h = harness();
    const info = await h.json<SliceInfo>('/api/daily-slice/info');
    expect(info).toMatchObject({ enabled: true, can_speak: true, linked_chats: 1, settings: { enabled: true, time: '07:30', days: [1, 2, 3, 4, 5], format: 'voice' } });
    // The harness clock is Monday 23 November 2026, 15:00 UTC: the next one is Tuesday 07:30.
    expect(info.next_at).toBe(Date.UTC(2026, 10, 24, 7, 30) / 1000);
    const saved = await h.json<{ settings: SliceInfo['settings']; next_at: number | null }>('/api/daily-slice/settings', { method: 'PATCH', body: { time: '18:00', sections: { health: false } } });
    expect(saved.settings).toMatchObject({ time: '18:00', host_name: 'Captain Biscuit', sections: { agents: true, health: false } });
    expect(saved.next_at).toBe(Date.UTC(2026, 10, 23, 18, 0) / 1000);
    expect((await h.call('PATCH', '/api/daily-slice/settings', { time: 'noon' })).status).toBe(400);
    expect((await h.call('PATCH', '/api/daily-slice/settings', { enabled: true, days: [] })).status).toBe(422);
    expect((await h.call('PATCH', '/api/daily-slice/settings', { format: 'video' })).status).toBe(422);
    expect((await h.json<{ next_at: number | null }>('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: false } })).next_at).toBeNull();
    const preview = await h.json<{ lines: SliceLine[]; headline: string; script: string }>('/api/daily-slice/preview');
    expect(preview.lines.map((line) => line.section)).toEqual(['agents', 'jobs', 'results', 'schedules']);
    expect(preview.headline).toMatch(/Backup check/);
    expect(preview.script).toContain('Captain Biscuit');
    const { editions } = await h.json<{ editions: SliceEdition[] }>('/api/daily-slice/editions');
    expect(editions).toHaveLength(3);
    expect(editions.every((edition) => edition.status === 'ready' && edition.delivery.chat === 'sent' && edition.audio_url)).toBe(true);
    expect(editions[0]!.created_at).toBeGreaterThan(editions[1]!.created_at);
  });

  it('makes one now: preparing, then ready with a recording; one at a time', async () => {
    const h = harness();
    const made = await h.json<SliceEdition>('/api/daily-slice/run', { body: { send: false }, status: 201 });
    expect(made).toMatchObject({ reason: 'manual', status: 'preparing', audio_url: null });
    expect((await h.call('POST', '/api/daily-slice/run', {})).status).toBe(409);
    expect((await h.call('GET', `/api/daily-slice/editions/${made.id}/audio`)).status).toBe(404);
    h.world.now += 5000;
    const ready = await h.json<SliceEdition>(`/api/daily-slice/editions/${made.id}`);
    expect(ready).toMatchObject({ status: 'ready', delivered_at: null, delivery: {}, audio_url: `/api/daily-slice/editions/${made.id}/audio` });
    expect((await h.call('GET', ready.audio_url!)).headers.get('content-type')).toBe('audio/wav');
    expect(await h.json(`/api/daily-slice/editions/${made.id}`, { method: 'DELETE' })).toEqual({ deleted: true });
    expect((await h.call('GET', `/api/daily-slice/editions/${made.id}`)).status).toBe(404);
  });
});
