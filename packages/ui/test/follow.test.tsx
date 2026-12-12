/** Auto-scroll while thinking and answers stream in: the remembered choice and the checkbox. */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

describe('follow', () => {
  beforeEach(() => {
    store.clear();
    vi.resetModules();
  });
  it('is on by default for thinking and answers', async () => {
    const { readFollow } = await import('../src/follow');
    expect(readFollow('thinking')).toBe(true);
    expect(readFollow('answer')).toBe(true);
  });
  it('remembers each kind on its own', async () => {
    const { readFollow, writeFollow } = await import('../src/follow');
    writeFollow('answer', false);
    expect(readFollow('answer')).toBe(false);
    expect(readFollow('thinking')).toBe(true);
    expect(store.get('moonpie.follow.answer')).toBe('0');
    vi.resetModules();
    const again = await import('../src/follow');
    expect(again.readFollow('answer')).toBe(false);
  });
  it('draws a labelled checkbox that shows the stored choice', async () => {
    store.set('moonpie.follow.thinking', '0');
    const { FollowToggle } = await import('../src/follow');
    const off = renderToStaticMarkup(<FollowToggle kind="thinking" />);
    expect(off).toContain('Auto-scroll');
    expect(off).toContain('aria-label="Auto-scroll thinking"');
    expect(off).not.toContain('checked');
    const on = renderToStaticMarkup(<FollowToggle kind="answer" />);
    expect(on).toContain('checked');
  });
});
