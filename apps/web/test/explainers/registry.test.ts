import { describe, expect, it } from 'vitest';
import { explainerFor, type AppExplainer } from '../../src/explainers/registry';

const e = (slug: string, routes: string[]): AppExplainer => ({ slug, title: slug, tagline: '', routes, video: `/explainers/app-${slug}.mp4` });

describe('app explainers', () => {
  it('picks the explainer of the page by the longest matching route', () => {
    const list = [e('studio', ['/studio']), e('studio-video', ['/studio/video']), e('agents', ['/agents']), e('fleets', ['/agents/fleets'])];
    expect(explainerFor('/studio/video', list)?.slug).toBe('studio-video');
    expect(explainerFor('/studio/images', list)?.slug).toBe('studio');
    expect(explainerFor('/agents/fleets', list)?.slug).toBe('fleets');
    expect(explainerFor('/agents/p_123/sessions/s_1', list)?.slug).toBe('agents');
    expect(explainerFor('/studios', list)).toBeUndefined();
    expect(explainerFor('/monitor', list)).toBeUndefined();
    const hub = [{ ...e('workflows', ['/workflows']), exact: true }];
    expect(explainerFor('/workflows', hub)?.slug).toBe('workflows');
    expect(explainerFor('/workflows/showrunner', hub)).toBeUndefined();
  });
});
