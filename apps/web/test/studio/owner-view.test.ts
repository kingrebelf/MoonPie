import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { api } from '../../src/api/client';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { ownerChoices, ownerViewOf, resetOwnerViews, setOwnerView, syncOwnerViews } from '../../src/app/ownerView';
import { OwnerToggle } from '../../src/components/OwnerToggle';
import { queryFor, type LibraryFilters } from '../../src/pages/library/filters';

/** "Only mine" / "Everyone" on the pages that list generations (docs/API.md "Whose jobs a list shows"). */
class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.data.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, String(value));
  }
}

describe('"Only mine" / "Everyone": the remembered choice', () => {
  let storage: MemoryStorage;
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
    vi.unstubAllGlobals();
  });
  beforeEach(() => {
    storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    resetOwnerViews();
  });

  it('every page starts on "Only mine"', () => {
    for (const page of ['images', '3d', 'sound', 'music', 'video', 'avatar', 'voice', 'library', 'queue']) expect(ownerViewOf('user:u1', page)).toBe('me');
  });

  it('is kept per page and per account, in this browser', async () => {
    await setOwnerView('user:u1', 'library', 'all', false);
    expect(ownerViewOf('user:u1', 'library')).toBe('all');
    expect(ownerViewOf('user:u1', 'images')).toBe('me');
    // Another account on the same browser has its own choices.
    expect(ownerViewOf('user:u2', 'library')).toBe('me');
    expect(JSON.parse(storage.getItem('moonpie.ownerView.user:u1') ?? '{}')).toEqual({ library: 'all' });
    // A fresh visit reads it back.
    resetOwnerViews();
    expect(ownerViewOf('user:u1', 'library')).toBe('all');
    // Junk in storage is ignored.
    storage.setItem('moonpie.ownerView.user:u3', '{"library":"everyone","queue":"all"}');
    expect(ownerChoices('user:u3')).toEqual({ queue: 'all' });
  });

  it('follows the account to another browser through its preferences, keeping the other preferences', async () => {
    await api.auth.preferences.set({ theme: { mode: 'dark' } });
    await setOwnerView('user:u1', 'queue', 'all', true);
    await setOwnerView('user:u1', 'video', 'all', true);
    const saved = await api.auth.preferences.get();
    expect(saved).toMatchObject({ theme: { mode: 'dark' }, owner_view: { queue: 'all', video: 'all' } });
    // "Another browser": nothing local, the account's saved choices arrive on the first sync.
    vi.stubGlobal('localStorage', new MemoryStorage());
    resetOwnerViews();
    expect(ownerViewOf('user:u1', 'queue')).toBe('me');
    await syncOwnerViews('user:u1');
    expect(ownerViewOf('user:u1', 'queue')).toBe('all');
    expect(ownerViewOf('user:u1', 'images')).toBe('me');
  });
});

describe('"Only mine" / "Everyone": the toggle and the queries', () => {
  beforeAll(() => {
    installMock();
  });
  afterAll(() => {
    stopWorld();
  });

  it('is offered only to those who may see everyone', () => {
    const shown = renderToStaticMarkup(createElement(OwnerToggle, { value: 'me', canSeeAll: true, onChange: () => undefined }));
    expect(shown).toContain('Only mine');
    expect(shown).toContain('Everyone');
    expect(shown).toContain('aria-label="Whose generations"');
    expect(renderToStaticMarkup(createElement(OwnerToggle, { value: 'me', canSeeAll: false, onChange: () => undefined }))).toBe('');
  });

  it('the Library asks the server for the chosen owner', () => {
    const base: LibraryFilters = { kinds: [], q: '', date: 'any', state: 'any', sort: 'newest', favorites: false, collection: null, tag: null, owner: 'me' };
    expect(queryFor(base).owner).toBe('me');
    expect(queryFor({ ...base, owner: 'all' }).owner).toBe('all');
  });

  it('job, library and queue answers say which filter they used', async () => {
    const mine = await api.jobs.list({ limit: 5 });
    expect(mine).toMatchObject({ owner: 'me', can_see_all: true });
    expect((await api.jobs.list({ limit: 5, owner: 'all' })).owner).toBe('all');
    expect((await api.media.list({ owner: 'all', limit: 5 })).owner).toBe('all');
    expect((await api.media.summary({ owner: 'me' })).owner).toBe('me');
    await expect(api.jobs.list({ owner: 'nobody' as 'me' })).rejects.toThrow(/owner must be me or all/);
  });

  it('the job queue lists only the owner\'s jobs unless asked for everyone', async () => {
    const all = await api.adminQueue.snapshot(undefined, 'all');
    const mine = await api.adminQueue.snapshot(undefined, 'me');
    expect(all.owner).toBe('all');
    expect(mine.owner).toBe('me');
    expect(mine.jobs.every((job) => job.owner.account?.id === 'usr_owner')).toBe(true);
    expect(mine.jobs.length).toBeLessThanOrEqual(all.jobs.length);
    expect(mine.totals.queued + mine.totals.loading + mine.totals.running).toBe(mine.jobs.length);
    // Server-wide parts stay whole.
    expect(mine.accounts).toEqual(all.accounts);
  });
});
