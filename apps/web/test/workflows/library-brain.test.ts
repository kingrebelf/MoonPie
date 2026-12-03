/**
 * Library Brain in the web app: the pure logic it shares with the server (reading a model's answer, words, likeness,
 * fingerprints), the page's small helpers, and the mock server's search over the mock Library.
 */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanAutoTag, collectionNameFor, cosine, coverage, dhashOf, duplicateGroups, hammingHex, likeness, meaningWords, parseBrainAnswer, queryWords, stemWord,
  type BrainItem, type BrainSearchResponse, type BrainStatus, type BrainSuggestions,
} from '@moonpie/shared';
import { progressPercent, progressText, resultLine, stateText, whyTone } from '../../src/pages/workflows/library-brain/logic';
import { harness } from '../contract/harness';

describe('library brain: reading what the model said', () => {
  it('takes JSON however it is wrapped', () => {
    const plain = parseBrainAnswer('{"description": "A blue robot.", "tags": ["Robot", "blue", "Watering Can"]}');
    expect(plain).toEqual({ description: 'A blue robot.', tags: ['robot', 'blue', 'watering can'] });
    const fenced = parseBrainAnswer('Sure!\n```json\n{"caption": "A lighthouse at dusk", "keywords": "lighthouse, sea; dusk"}\n```\nHope that helps.');
    expect(fenced).toEqual({ description: 'A lighthouse at dusk', tags: ['lighthouse', 'sea', 'dusk'] });
    expect(parseBrainAnswer('<think>is it a robot?</think>{"description":"A robot","tags":[]}').description).toBe('A robot');
  });

  it('reads plain text and cut-off answers too', () => {
    expect(parseBrainAnswer('Description: A fox in the snow.\nTags: fox, snow, winter')).toEqual({ description: 'A fox in the snow.', tags: ['fox', 'snow', 'winter'] });
    expect(parseBrainAnswer('A fox trots through fresh snow.')).toEqual({ description: 'A fox trots through fresh snow.', tags: [] });
    const cut = parseBrainAnswer('{"description": "A campfire at night with sparks", "tags": ["campfire", "night", "spa');
    expect(cut.description).toBe('A campfire at night with sparks');
    expect(cut.tags).toEqual(['campfire', 'night', 'spa']);
    expect(parseBrainAnswer('')).toEqual({ description: '', tags: [] });
    expect(parseBrainAnswer('{"nothing": true}')).toEqual({ description: '', tags: [] });
  });

  it('cleans tags: lower case, no duplicates by stem, nothing vague, at most twelve', () => {
    const { tags } = parseBrainAnswer(JSON.stringify({ description: 'x', tags: ['Robots', 'robot', 'IMAGE', 'picture', 'low_poly', 'a', 'this tag is far too long to be a tag at all', 'night!', 42, ...Array.from({ length: 20 }, (_, i) => `thing${i}x`)] }));
    expect(tags.slice(0, 3)).toEqual(['robots', 'low poly', 'night']);
    expect(tags).toHaveLength(12);
    expect(cleanAutoTag('  Watering   Can ')).toBe('watering can');
    expect(cleanAutoTag('one two three four')).toBeNull();
    expect(cleanAutoTag(7)).toBeNull();
  });
});

describe('library brain: words and likeness', () => {
  it('stems words so plurals and verb forms meet', () => {
    expect(stemWord('robots')).toBe(stemWord('robot'));
    expect(stemWord('watering')).toBe(stemWord('watered'));
    expect(stemWord('watering')).toBe(stemWord('water'));
    expect(stemWord('running')).toBe(stemWord('run'));
    expect(stemWord('cities')).toBe(stemWord('city'));
    expect(stemWord('glass')).toBe('glass');
  });

  it('keeps the words that carry meaning', () => {
    expect(queryWords('the blue robot with a watering can')).toEqual(['blue', 'robot', 'watering', 'can']);
    expect(queryWords('that one with the')).toEqual(['that', 'one', 'with', 'the']);
    expect(meaningWords('A small blue tin robot holds a copper watering can')).toEqual(['small', 'blue', 'tin', 'robot', 'hold', 'copper', 'water', 'can']);
    expect(coverage(['blue', 'robot', 'water', 'can'], 'Blue robots watering the garden')).toBe(0.75);
    expect(coverage([], 'anything')).toBe(0);
  });

  it('scores results that share tags, words or looks as alike', () => {
    const robot = { tags: ['robot', 'watering can', 'blue'], description: 'A blue tin robot with a watering can' };
    const other = { tags: ['robots', 'garden'], description: 'A robot gardener waters seedlings' };
    const sea = { tags: ['lighthouse', 'sea'], description: 'A lighthouse at dusk' };
    expect(likeness(robot, other)).toBeGreaterThan(0.2);
    expect(likeness(robot, sea)).toBe(0);
    expect(likeness({ ...sea, phash: 'ffff0000ffff0000' }, { tags: [], description: '', phash: 'ffff0000ffff0001' })).toBeGreaterThan(0.2);
    expect(cosine([1, 0], [1, 0])).toBe(1);
    expect(cosine([1, 0], [0, 1])).toBe(0);
    expect(cosine([1], [1, 2])).toBe(0);
  });

  it('fingerprints pictures and groups the ones that look the same', () => {
    const ramp = Uint8Array.from({ length: 72 }, (_, i) => 255 - (i % 9) * 20);
    const flat = new Uint8Array(72).fill(100);
    expect(dhashOf(ramp)).toBe('ffffffffffffffff');
    expect(dhashOf(flat)).toBe('0000000000000000');
    expect(dhashOf(new Uint8Array(10))).toBeNull();
    expect(hammingHex('ffffffffffffffff', '0000000000000000')).toBe(64);
    expect(hammingHex('ffffffffffffffff', 'fffffffffffffffe')).toBe(1);
    expect(hammingHex('abc', null)).toBe(65);
    const groups = duplicateGroups([
      { id: 'a', phash: 'ffffffffffffffff' }, { id: 'b', phash: 'fffffffffffffffe' }, { id: 'c', phash: '0000000000000000' }, { id: 'd', phash: null }, { id: 'e', phash: 'fffffffffffffffc' },
    ]);
    expect(groups).toEqual([['a', 'b', 'e']]);
  });

  it('names a suggested collection', () => {
    expect(collectionNameFor('robot')).toBe('Robots');
    expect(collectionNameFor('watering can')).toBe('Watering cans');
    expect(collectionNameFor('fox')).toBe('Foxes');
    expect(collectionNameFor('snow')).toBe('Snow');
    expect(collectionNameFor('night')).toBe('Night');
    expect(collectionNameFor('low-poly')).toBe('Low-poly');
    expect(collectionNameFor('side view')).toBe('Side view');
    expect(collectionNameFor('blue')).toBe('Blue');
  });
});

describe('library brain: page logic', () => {
  it('words the counter', () => {
    expect(progressText({ total: 1260, looked: 1204 })).toBe('1,204 of 1,260 looked at');
    expect(progressText({ total: 0, looked: 0 })).toBe('Nothing in your Library yet');
    expect(progressPercent({ total: 1260, looked: 1204 })).toBe(96);
    expect(progressPercent({ total: 0, looked: 0 })).toBe(0);
    expect(stateText({ state: 'indexing', enabled: true, mine: true })).toBe('indexing when idle');
    expect(stateText({ state: 'waiting', enabled: true, mine: true })).toBe('waiting for the model');
    expect(stateText({ state: 'off', enabled: true, mine: false })).toBe('looking is off for you');
    expect(stateText({ state: 'off', enabled: false, mine: true })).toBe('off on this server');
  });

  it('words the result line', () => {
    expect(resultLine({ total: 7, kinds: { image: 3, '3d': 1, video: 2, voice: 1 }, mode: 'words' })).toBe('7 results in 4 kinds');
    expect(resultLine({ total: 1, kinds: { image: 1 }, mode: 'meaning' })).toBe('1 result in 1 kind, by words and by meaning');
    expect(resultLine({ total: 0, kinds: {}, mode: 'words' })).toMatch(/Nothing matches/);
    expect(whyTone('your_tag')).toBe('gold');
    expect(whyTone('name')).toBe('neutral');
  });
});

describe('library brain: the mock server', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 2, 12), toFake: ['Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const later = (seconds: number): void => void vi.setSystemTime(Date.now() + seconds * 1000);

  it('looks at the Library a result at a time and finds the robot by what is in the picture', async () => {
    const h = harness();
    const first = await h.json<BrainStatus>('/v1/library/brain/status');
    expect(first).toMatchObject({ enabled: true, mine: true, state: 'indexing' });
    expect(first.looked).toBeLessThan(first.total);
    later(60);
    const done = await h.json<BrainStatus>('/v1/library/brain/status');
    expect(done).toMatchObject({ looked: done.total, state: 'idle' });
    expect(done.tags.find((t) => t.tag === 'robot')!.count).toBe(3);

    const found = await h.json<BrainSearchResponse>(`/v1/library/brain/search?q=${encodeURIComponent('blue robot with a watering can')}`);
    expect(found.total).toBe(3);
    expect(Object.keys(found.kinds).sort()).toEqual(['3d', 'cutout', 'image']);
    expect(found.results.every((r) => r.why.kind === 'seen')).toBe(true);
    expect(found.results.map((r) => r.why.text)).toContain('seen in its preview');
    // The prompt says nothing of a watering can: only the description does.
    expect(found.results.every((r) => !JSON.stringify(r.job.params).includes('watering'))).toBe(true);
    const night = await h.json<BrainSearchResponse>('/v1/library/brain/search?q=night');
    expect(night.results.length).toBeGreaterThanOrEqual(3);
    expect(night.results[0]!.why).toEqual({ kind: 'tag', text: 'tag: night' });
    expect((await h.json<BrainSearchResponse>('/v1/library/brain/search?q=night&kind=video')).results.every((r) => r.job.kind === 'video')).toBe(true);
    expect((await h.json<BrainSearchResponse>('/v1/library/brain/search?q=')).results).toEqual([]);
  });

  it('lets a person edit, keep and remove what it wrote, and switch it off', async () => {
    const h = harness();
    later(60);
    const found = await h.json<BrainSearchResponse>('/v1/library/brain/search?q=lighthouse');
    const id = found.results[0]!.job.id;
    const item = await h.json<BrainItem>(`/v1/library/brain/items/${id}`);
    expect(item).toMatchObject({ state: 'looked', description_by: 'model', source: 'picture' });
    expect(item.auto_tags).toContain('dusk');
    const kept = await h.json<BrainItem>(`/v1/library/brain/items/${id}/tags/dusk/keep`, { method: 'POST', body: {} });
    expect(kept.auto_tags).not.toContain('dusk');
    const library = await h.json<{ jobs: { id: string; tags: string[] }[] }>('/v1/library?tag=dusk');
    expect(library.jobs.map((job) => job.id)).toEqual([id]);
    const removed = await h.json<BrainItem>(`/v1/library/brain/items/${id}/tags/sea`, { method: 'DELETE' });
    expect(removed.auto_tags).not.toContain('sea');
    const edited = await h.json<BrainItem>(`/v1/library/brain/items/${id}/description`, { method: 'PUT', body: { description: 'The one for the calendar.' } });
    expect(edited).toMatchObject({ description: 'The one for the calendar.', description_by: 'you' });
    expect((await h.json<BrainSearchResponse>('/v1/library/brain/search?q=calendar')).results[0]!.job.id).toBe(id);
    expect((await h.json<{ results: unknown[] }>(`/v1/library/brain/items/${id}/similar`)).results).toBeDefined();
    await h.json('/v1/library/brain/items/nope', { status: 404 });

    const off = await h.json<BrainStatus>('/v1/library/brain/prefs', { method: 'PATCH', body: { mine: false } });
    expect(off).toMatchObject({ mine: false, state: 'off', looked: 0, tags: [] });
    await h.json(`/v1/library/brain/items/${id}/look`, { method: 'POST', body: {}, status: 409 });
    // The description a person wrote is still searched.
    expect((await h.json<BrainSearchResponse>('/v1/library/brain/search?q=calendar')).results[0]!.job.id).toBe(id);
    await h.json('/v1/library/brain/prefs', { method: 'PATCH', body: {}, status: 422 });
  });

  it('suggests collections and duplicates, and cuts a reel', async () => {
    const h = harness();
    later(60);
    const first = await h.json<BrainSuggestions>('/v1/library/brain/suggestions');
    const robots = first.collections.find((c) => c.tag === 'robot')!;
    expect(robots).toMatchObject({ name: 'Robots', count: 3 });
    expect(first.duplicates).toHaveLength(1);
    expect(first.duplicate_count).toBe(1);
    const made = await h.json<{ name: string; count: number }>('/v1/library/brain/suggestions/collection', { body: { tag: 'robot' }, status: 201 });
    expect(made).toMatchObject({ name: 'Robots', count: 3 });
    expect((await h.json<{ collections: { name: string }[] }>('/v1/collections')).collections.map((c) => c.name)).toContain('Robots');
    await h.json('/v1/library/brain/suggestions/dismiss', { body: { key: first.duplicates[0]!.key } });
    const second = await h.json<BrainSuggestions>('/v1/library/brain/suggestions');
    expect(second.collections.find((c) => c.tag === 'robot')).toBeUndefined();
    expect(second.duplicates).toEqual([]);
    expect(second.reel).toMatchObject({ state: 'none', available: 2 });
    await h.json('/v1/library/brain/reel/video', { status: 404 });
    expect(await h.json('/v1/library/brain/reel', { method: 'POST', body: {}, status: 202 })).toMatchObject({ state: 'making' });
    later(5);
    expect(await h.json('/v1/library/brain/reel')).toMatchObject({ state: 'ready', items: 2 });
    expect((await h.call('GET', '/v1/library/brain/reel/video')).status).toBe(200);
  });
});

describe('the Explore workflows are registered with their explainers', () => {
  it('has a card, a page and a video for each', async () => {
    const entries = await Promise.all([import('../../src/pages/workflows/taste-test/workflow'), import('../../src/pages/workflows/library-brain/workflow')]);
    for (const { default: entry } of entries) {
      expect(entry.group).toBe('Explore');
      expect(entry.slug).toMatch(/^[a-z0-9-]+$/);
      expect(entry.explainer).toBe(`/explainers/${entry.slug}.mp4`);
      expect(entry.poster).toBe(`/explainers/${entry.slug}.jpg`);
      const pub = resolve(import.meta.dirname, '../../public');
      expect(existsSync(`${pub}${entry.explainer}`), `${entry.explainer} is missing`).toBe(true);
      expect(existsSync(`${pub}${entry.poster}`), `${entry.poster} is missing`).toBe(true);
    }
  });
});
