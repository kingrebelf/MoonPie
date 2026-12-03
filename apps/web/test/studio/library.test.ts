import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { NAV } from '../../src/app/nav';
import { dateRange, queryFor, type LibraryFilters } from '../../src/pages/library/filters';
import { failedOf, invert, olderThan, toggleRange } from '../../src/pages/library/selection';

const base: LibraryFilters = { kinds: [], q: '', date: 'any', state: 'any', sort: 'newest', favorites: false, collection: null, tag: null, owner: 'me' };

describe('selection rules (mass delete in every gallery and the Library)', () => {
  const order = ['a', 'b', 'c', 'd', 'e'];

  it('toggles one, and shift-click picks the whole run from the last one clicked', () => {
    expect([...toggleRange(order, new Set(), null, 'b', false)]).toEqual(['b']);
    expect([...toggleRange(order, new Set(['b']), 'b', 'b', false)]).toEqual([]);
    expect([...toggleRange(order, new Set(['b']), 'b', 'e', true)].sort()).toEqual(['b', 'c', 'd', 'e']);
    // Backwards works too, and unpicking a run unpicks all of it.
    expect([...toggleRange(order, new Set(), 'd', 'a', true)].sort()).toEqual(['a', 'b', 'c', 'd']);
    expect([...toggleRange(order, new Set(order), 'a', 'c', true)].sort()).toEqual(['d', 'e']);
    // An anchor that is no longer shown is a plain toggle.
    expect([...toggleRange(order, new Set(), 'zz', 'c', true)]).toEqual(['c']);
  });

  it('quick picks: failed, older than (favourites spared), invert', () => {
    const now = 1_700_000_000_000;
    const day = 86_400;
    const items = [
      { id: 'new', state: 'succeeded', created_at: now / 1000 - 60 },
      { id: 'old', state: 'succeeded', created_at: now / 1000 - 10 * day },
      { id: 'oldfav', state: 'succeeded', created_at: now / 1000 - 10 * day, favorite: true },
      { id: 'bad', state: 'failed', created_at: now / 1000 - 2 * day },
      { id: 'stop', state: 'cancelled', created_at: now / 1000 },
    ];
    expect(failedOf(items)).toEqual(['bad', 'stop']);
    expect(olderThan(items, 7, now)).toEqual(['old']);
    expect(olderThan(items, 7, now, true)).toEqual(['old', 'oldfav']);
    expect(olderThan(items, 1, now)).toEqual(['old', 'bad']);
    expect([...invert(order, new Set(['a', 'c']))]).toEqual(['b', 'd', 'e']);
  });
});

describe('Library filters', () => {
  it('turn into a /v1/library query', () => {
    expect(queryFor(base)).toEqual({ sort: 'newest', owner: 'me' });
    expect(queryFor({ ...base, kinds: ['image', 'music'], q: '  cat ', state: 'failed', favorites: true, tag: 'keep', collection: 'col_abcdefgh', owner: 'all', sort: 'size' })).toEqual({
      sort: 'size', kind: 'image,music', q: 'cat', state: 'failed', favorites: true, tag: 'keep', collection: 'col_abcdefgh', owner: 'all',
    });
  });

  it('date presets are windows in epoch seconds', () => {
    const now = Date.UTC(2026, 5, 15, 12, 0, 0);
    expect(dateRange('any', now)).toEqual({});
    expect(dateRange('week', now)).toEqual({ after: now / 1000 - 7 * 86_400 });
    expect(dateRange('older-year', now)).toEqual({ before: now / 1000 - 365 * 86_400 });
    const today = dateRange('today', now).after as number;
    expect(today).toBeLessThanOrEqual(now / 1000);
    expect(now / 1000 - today).toBeLessThan(86_400);
  });

  it('the Library is in the nav, next to the Studio, with an icon (and /gallery stays the design gallery)', () => {
    const item = NAV.find((n) => n.to === '/library');
    expect(item).toMatchObject({ label: 'Library', group: 'Create', scope: 'images' });
    expect(item?.icon).toBeTruthy();
    expect(NAV.find((n) => n.to === '/gallery')?.label).toBe('Design gallery');
  });
});

describe('media library through the mock server', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
  });

  it('lists, tags, collects, and mass deletes', async () => {
    const created = await Promise.all([api.studio.image({ prompt: 'a red barn' }), api.studio.image({ prompt: 'a blue lake' }), api.studio.sound({ prompt: 'a door creak' })]);
    const ids = created.map((c) => c.id);
    const page = await api.media.list({ kind: 'image,sound', limit: 200 });
    for (const id of ids) expect(page.jobs.some((j) => j.id === id)).toBe(true);

    const tagged = await api.media.bulkUpdate({ ids: ids.slice(0, 2), favorite: true, add_tags: ['barnyard'] });
    expect(tagged.updated).toEqual(ids.slice(0, 2));
    expect(tagged.jobs[0]).toMatchObject({ favorite: true, tags: ['barnyard'] });
    expect((await api.media.list({ tag: 'barnyard' })).jobs.map((j) => j.id).sort()).toEqual(ids.slice(0, 2).sort());
    expect((await api.media.summary()).tags).toEqual(expect.arrayContaining([{ tag: 'barnyard', count: 2 }]));

    const col = await api.media.collections.create({ name: 'Farm', color: 'green', icon: 'image', ids: [ids[0] as string] });
    expect(col).toMatchObject({ name: 'Farm', count: 1, added: [ids[0]] });
    await api.media.collections.add(col.id, [ids[2] as string]);
    expect((await api.media.list({ collection: col.id })).total).toBe(2);
    expect((await api.media.collections.take(col.id, [ids[2] as string])).removed).toBe(1);

    const zip = await api.media.bulkDownload(ids);
    expect(zip.name).toMatch(/\.zip$/);

    const gone = await api.media.bulkDelete([...ids, 'img_missing00'], { cancelActive: true });
    expect(gone.deleted.sort()).toEqual([...ids].sort());
    expect(gone.not_found).toEqual(['img_missing00']);
    expect((await api.media.collections.list()).collections.find((c) => c.id === col.id)?.count).toBe(0);
    await api.media.collections.remove(col.id);
    expect((await api.media.collections.list()).collections.some((c) => c.id === col.id)).toBe(false);
  });
});
