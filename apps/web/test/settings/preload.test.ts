/**
 * Settings → Memory (model preloading): the pure helpers (RAM bar maths, badge words, polling, the Apply body), the
 * views rendered to HTML from a status, and the requests the controls send, through the real client and the mock.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PreloadModelStatus, PreloadPlan, PreloadRam, PreloadStatus } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { mockState } from '../../src/api/mock/state';
import { stopWorld } from '../../src/api/mock/world';
import { settingsSectionsFor } from '../../src/app/nav';
import { applyPlan, changeMode } from '../../src/components/preload/actions';
import { applyBodyFromPlan, badgeFor, modeOptions, pollMs, preloadBadge, ramAfterPlan, ramMarkers, ramSegments } from '../../src/components/preload/logic';
import { MemoryView, PlanView } from '../../src/pages/settings/sections/MemorySection';
import { PreloadPanelBody } from '../../src/pages/monitor/PreloadPanel';

const RAM: PreloadRam = {
  total_mb: 1000, available_mb: 500, free_mb: 100, processes_mb: 300, kv_cache_mb: 50, pinned_mb: 150, model_cache_mb: 200, other_cache_mb: 120, other_used_mb: 80,
  floor_mb: 100, reserve_mb: 40, headroom_mb: 60, pinnable_mb: 10, tmpfs_free_mb: 400,
};

const model = (over: Partial<PreloadModelStatus>): PreloadModelStatus => ({
  id: 'm', label: 'M', kind: 'llm', setting: 'default', mode: 'off', pin_supported: true, rank: 1, size_bytes: 1e9, cached_bytes: 0, cached_pct: 0, pinned: false, pinned_bytes: 0,
  state: 'idle', progress: null, last_warmed_at: null, last_error: null, disk: { device: 'sda', mount: '/mnt/hdd', rotational: true }, est_load_s: { cold: 120, warm: 15 },
  loading: false, running: false, last_used_at: null, files: [], ...over,
});

describe('RAM bar maths', () => {
  it('stacks the seven parts left to right as shares of the total', () => {
    const segs = ramSegments(RAM);
    expect(segs.map((s) => s.id)).toEqual(['processes', 'kv', 'pinned', 'model_cache', 'other_cache', 'other_used', 'free']);
    expect(segs.map((s) => s.pct)).toEqual([30, 5, 15, 20, 12, 8, 10]);
    expect(segs.find((s) => s.id === 'free')?.empty).toBe(true);
    expect(segs.reduce((a, s) => a + s.pct, 0)).toBeCloseTo(100);
  });

  it('never passes 100% when a racy reading adds up to more than the total, and drops negative parts', () => {
    const segs = ramSegments({ ...RAM, free_mb: 600, other_used_mb: -5 });
    expect(segs.reduce((a, s) => a + s.pct, 0)).toBeCloseTo(100);
    expect(segs.find((s) => s.id === 'other_used')?.mb).toBe(0);
  });

  it('puts the kept-free markers from the right end: floor, then pool reserve, then process headroom', () => {
    expect(ramMarkers(RAM)).toEqual([
      { id: 'floor', label: 'Floor', mb: 100, at: 90 },
      { id: 'reserve', label: 'Pool reserve', mb: 40, at: 86 },
      { id: 'headroom', label: 'Process headroom', mb: 60, at: 80 },
    ]);
    expect(ramMarkers({ ...RAM, reserve_mb: 0 }).map((m) => m.id)).toEqual(['floor', 'headroom']);
  });

  it('draws the RAM after a plan with the planned pinned and warm amounts', () => {
    const plan: PreloadPlan = { entries: [], totals: { pinned_mb: 250, warm_mb: 300, pin_budget_mb: 400, warm_budget_mb: 150, total_mb: 1000, floor_mb: 100, headroom_mb: 60, used_mb: 550 } };
    const after = ramAfterPlan(RAM, plan);
    expect(after.pinned_mb).toBe(250);
    expect(after.model_cache_mb).toBe(300);
    // 1000 - (300 + 50 + 80) - 250 - 300 = 20 left: other cache gives way first.
    expect(after.other_cache_mb).toBe(20);
    expect(after.free_mb).toBe(0);
  });
});

describe('the model badge', () => {
  it('says Pinned, Warm n%, Warming n%, and nothing when off', () => {
    expect(preloadBadge(model({ pinned: true, mode: 'pin', cached_pct: 100 }))?.text).toBe('Pinned');
    expect(preloadBadge(model({ mode: 'warm', cached_pct: 87.4 }))).toMatchObject({ text: 'Warm 87%', tone: 'warn' });
    expect(preloadBadge(model({ mode: 'warm', cached_pct: 100 }))).toMatchObject({ text: 'Warm 100%', tone: 'ok' });
    expect(preloadBadge(model({ mode: 'warm', state: 'warming', progress: { done_bytes: 42, total_bytes: 100, file: null, mb_per_s: 400, eta_s: 3, started_at: 1 } }))?.text).toBe('Warming 42%');
    expect(preloadBadge(model({ mode: 'pin', state: 'pinning', progress: { done_bytes: 1, total_bytes: 10, file: null, mb_per_s: 400, eta_s: 3, started_at: 1 } }))?.text).toBe('Pinning 10%');
    expect(preloadBadge(model({ mode: 'off', cached_pct: 12 }))).toBeNull();
    expect(preloadBadge(model({ mode: 'warm', state: 'queued' }))?.text).toBe('Queued');
    expect(preloadBadge(undefined)).toBeNull();
  });

  it('is tolerant of a missing status or model', () => {
    expect(badgeFor(undefined, 'x')).toBeNull();
    expect(badgeFor({ models: [] } as unknown as PreloadStatus, 'x')).toBeNull();
    expect(badgeFor({ models: [model({ id: 'x', pinned: true })] } as unknown as PreloadStatus, 'x')?.text).toBe('Pinned');
  });

  it('polls fast only while something is queued, warming or pinning', () => {
    expect(pollMs(undefined)).toBe(10_000);
    expect(pollMs({ models: [model({ state: 'done' })] } as PreloadStatus)).toBe(10_000);
    expect(pollMs({ models: [model({ state: 'queued' })] } as PreloadStatus)).toBe(2000);
  });

  it('offers pin only to models that can load from a copy', () => {
    expect(modeOptions({ pin_supported: false }, 'off').find((o) => o.value === 'pin')?.disabled).toBe(true);
    expect(modeOptions({ pin_supported: true }, 'warm').find((o) => o.value === 'pin')?.disabled).toBeUndefined();
    expect(modeOptions({ pin_supported: true }, 'warm')[0]?.label).toBe('Default (keep warm)');
  });
});

describe('the memory views and their requests (mock server)', () => {
  const sent: { method: string; url: string; body: unknown }[] = [];
  beforeAll(() => {
    installMock();
    const inner = globalThis.fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      sent.push({ method: (init?.method ?? 'GET').toUpperCase(), url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return inner(input, init);
    };
  });
  afterAll(() => stopWorld());
  const noop = (): void => undefined;
  const view = (status: PreloadStatus, adminOnly: string | false): string =>
    renderToStaticMarkup(createElement(MemoryView, { status, adminOnly, busy: null, onMode: noop, onRun: noop, onCancel: noop, onPlan: noop, onCancelAll: noop }));

  it('renders the RAM bar and a row per model from a status', async () => {
    const status = await api.preload.status();
    expect(status.models.map((m) => m.id)).toContain('qwen3.8-27b');
    const html = view(status, false);
    expect(html).toContain('data-testid="ram-bar"');
    for (const seg of ['processes', 'pinned', 'model_cache', 'free']) expect(html).toContain(`data-seg="${seg}"`);
    expect(html).toContain('data-marker="floor"');
    for (const m of status.models) expect(html).toContain(`data-testid="memory-row-${m.id}"`);
    // The default LLM is pinned from the HDD; the video model is warming with progress and a Cancel button.
    expect(html).toMatch(/\/mnt\/hdd · sda · HDD/);
    expect(html).toContain('data-testid="memory-progress-video"');
    expect(html).toContain('data-testid="memory-cancel-video"');
    expect(html).toContain('data-testid="memory-run-sound"');
    // Pin is offered but disabled for a generator.
    expect(html).toMatch(/data-testid="memory-mode-image"[^>]*>.*?<option value="pin" disabled="">/);
    // The Monitor panel renders from the same status, with the recent load times.
    const panel = renderToStaticMarkup(createElement(PreloadPanelBody, { status }));
    expect(panel).toContain('data-testid="preload-load-times"');
    expect(panel).toContain('Pinned');
  });

  it('is read-only without admin: every control is disabled', async () => {
    const status = await api.preload.status();
    const html = view(status, 'Only the owner can change this.');
    const selects = html.match(/<select[^>]*>/g) ?? [];
    expect(selects.length).toBe(status.models.length);
    for (const s of selects) expect(s).toContain('disabled');
    const buttons = html.match(/<button[^>]*data-testid="memory-[^"]*"[^>]*>/g) ?? [];
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) expect(b).toContain('disabled');
    expect(routeNeed('GET', '/api/preload')).toBe('monitor:read');
    expect(routeNeed('PATCH', '/api/preload/models/x')).toBe('admin');
    expect(routeNeed('POST', '/api/preload/plan')).toBe('admin');
    expect(settingsSectionsFor('operator').some((s) => s.id === 'memory')).toBe(true);
    expect(settingsSectionsFor('viewer').some((s) => s.id === 'memory')).toBe(false);
    // An operator reads the status, and is refused a change.
    const owner = mockState.user;
    mockState.user = owner ? { ...owner, role: 'operator' } : owner;
    try {
      expect((await api.preload.status()).models.length).toBeGreaterThan(0);
      await expect(api.preload.setMode('sound', 'warm')).rejects.toMatchObject({ status: 403, code: 'scope_denied' });
    } finally {
      mockState.user = owner;
    }
  });

  it('a mode change sends PATCH /api/preload/models/{id} and queues the work', async () => {
    sent.length = 0;
    const before = await api.preload.status();
    const m = await changeMode('sound', 'warm', before);
    expect(sent.find((r) => r.method === 'PATCH')).toMatchObject({ url: '/api/preload/models/sound', body: { mode: 'warm' } });
    expect(m).toMatchObject({ id: 'sound', setting: 'warm', mode: 'warm' });
    expect(['queued', 'warming']).toContain(m.state);
    expect((await api.settings.get()).config).toMatchObject({ preload: { models: { sound: { mode: 'warm' } } } });
    await expect(api.preload.setMode('image', 'pin')).rejects.toMatchObject({ status: 400 });
  });

  it('"Preload everything that fits" shows the plan, and Apply sends every proposed mode', async () => {
    const status = await api.preload.status();
    const plan = await api.preload.plan();
    expect(plan.entries.length).toBe(status.models.length);
    expect(plan.entries.find((e) => e.id === 'qwen3.8-27b')?.proposed).toBe('pin');
    const html = renderToStaticMarkup(createElement(PlanView, { plan, status }));
    expect(html).toContain('data-testid="plan-ram-bar"');
    for (const e of plan.entries) expect(html).toContain(`data-testid="plan-row-${e.id}"`);
    sent.length = 0;
    const after = await applyPlan(plan);
    const req = sent.find((r) => r.method === 'POST' && r.url === '/api/preload/apply');
    expect(req?.body).toEqual(applyBodyFromPlan(plan));
    expect(req?.body).toMatchObject({ run: true, modes: Object.fromEntries(plan.entries.map((e) => [e.id, e.proposed])) });
    for (const e of plan.entries) expect(after.models.find((m) => m.id === e.id)?.mode).toBe(e.proposed);
  });

  it('keeps the preload tunables in the settings, validated', async () => {
    const after = await api.settings.patch({ preload: { floor: { min_free_mb: 30_000 } } } as never);
    expect(after.config).toMatchObject({ preload: { floor: { min_free_mb: 30_000 } } });
    await expect(api.settings.patch({ preload: { throttle: { max_streams: 99 } } } as never)).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect((await api.preload.status()).ram.floor_mb).toBeGreaterThanOrEqual(30_000);
  });
});
