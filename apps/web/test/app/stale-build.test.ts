import { describe, expect, it, vi } from 'vitest';
import { isStaleBuildError, reloadForNewBuild } from '../../src/app/stale-build';

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
}

describe('a tab left open across a server update', () => {
  it('recognises the chunk-load failures of every browser, and nothing else', () => {
    expect(isStaleBuildError(new TypeError('Failed to fetch dynamically imported module: https://ai.example.com/assets/ChatPage-1a2b3c.js'))).toBe(true);
    expect(isStaleBuildError(new TypeError('error loading dynamically imported module: https://x/assets/a.js'))).toBe(true);
    expect(isStaleBuildError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleBuildError(new Error('Unable to preload CSS for /assets/x.css'))).toBe(true);
    expect(isStaleBuildError(new Error("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isStaleBuildError(null)).toBe(false);
  });

  it('reloads once, then not again within a minute (no reload loop)', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(reloadForNewBuild(1_000_000, storage, reload)).toBe(true);
    expect(reloadForNewBuild(1_030_000, storage, reload)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadForNewBuild(1_070_000, storage, reload)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('does not reload by itself when it cannot remember doing so (the page offers a button instead)', () => {
    const reload = vi.fn();
    const broken = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    expect(reloadForNewBuild(5, broken, reload)).toBe(false);
    expect(reloadForNewBuild(5, null, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
