/**
 * Pool scenes: the mock routes through the real client (seeded scenes, create, preview, apply, delete, the queue),
 * who may call them, and the plan rows and editor body the Scenes card draws.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import type { PoolScene } from '@moonpie/shared';
import { scenesMock } from '../../src/api/mock/routes-pool-scenes';
import { stopWorld } from '../../src/api/mock/world';
import { STEP_LOOK, StepRow, bodyOf, draftOf } from '../../src/pages/settings/sections/PoolScenes';

describe('the pool scene mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('is owner only, like the server', () => {
    expect(routeNeed('GET', '/api/pool/scenes')).toBe('admin');
    expect(routeNeed('POST', '/api/pool/scenes/x/apply')).toBe('admin');
    expect(routeNeed('DELETE', '/api/pool/scenes/pending')).toBe('admin');
  });

  it('lists the seeded scenes with the next timetable change', async () => {
    const s = await api.poolScenes.status();
    expect(s.scenes.map((x) => x.id)).toEqual(['music-session', 'agent-day']);
    expect(s.upcoming.some((u) => u.scene === 'agent-day')).toBe(true);
    expect(s.zone).toBeTruthy();
  });

  it('creates, previews, applies and deletes a scene', async () => {
    const snap = await api.pool.snapshot();
    const model = (snap.models ?? []).find((m) => !m.external && !m.pinned);
    expect(model).toBeTruthy();
    const scene = await api.poolScenes.create({ name: 'Test scene', icon: 'zap', keep_loaded: [model!.id], release_others: false });
    expect(scene).toMatchObject({ id: 'test-scene', icon: 'zap', keep_loaded: [model!.id] });
    const plan = await api.poolScenes.preview(scene.id);
    expect(plan.steps).toContainEqual({ model: model!.id, action: 'pin' });
    const result = await api.poolScenes.apply(scene.id);
    expect(result.source).toBe('manual');
    expect((await api.pool.snapshot()).models?.find((m) => m.id === model!.id)?.pinned).toBe(true);
    expect((await api.poolScenes.status()).active?.scene).toBe('test-scene');
    await expect(api.poolScenes.create({ name: 'Bad', keep_loaded: ['no-such-model'] })).rejects.toThrow(/no model named/);
    await expect(api.poolScenes.create({ name: 'Bad', icon: 'rocket' as never })).rejects.toThrow();
    expect(await api.poolScenes.remove(scene.id)).toEqual({ ok: true, id: 'test-scene' });
    await expect(api.poolScenes.preview(scene.id)).rejects.toThrow();
  });

  it('forgets queued unloads on request', async () => {
    scenesMock.pending = [{ model: 'x', scene: 'music-session', since: 1 }];
    // The mock world's tick may already have dropped the entry (model `x` has no replica), so 0 or 1 is right.
    const res = await api.poolScenes.clearPending();
    expect(res.ok).toBe(true);
    expect([0, 1]).toContain(res.cleared);
    expect((await api.poolScenes.status()).pending).toEqual([]);
  });
});

describe('the Scenes card pieces', () => {
  it('draws each plan step with its own icon and words', () => {
    for (const action of Object.keys(STEP_LOOK) as (keyof typeof STEP_LOOK)[]) {
      const html = renderToStaticMarkup(createElement('ul', null, createElement(StepRow, { step: { model: 'music', action, reason: action === 'queue' ? '1 running job' : undefined } })));
      expect(html).toContain(`scene-step-${action}-music`);
      expect(html).toContain('<svg');
      expect(html).toContain(STEP_LOOK[action].word);
    }
    const prefer = renderToStaticMarkup(createElement(StepRow, { step: { model: 'llm', action: 'prefer', gpus: [2, 3], from_gpus: [] } }));
    expect(prefer).toContain('on demand → GPU 2 › 3');
  });

  it('turns the editor into the request body', () => {
    const body = bodyOf({ name: ' Night renders ', description: '', icon: 'moon', keep: ['video'], prefer: { video: [2, 3], image: [] }, releaseOthers: true, timed: true, start: '22:00', endOn: false, end: '06:00', days: [5, 1], timezone: null, hasTimetable: false });
    expect(body).toEqual({ name: 'Night renders', description: '', icon: 'moon', keep_loaded: ['video'], prefer_gpus: { video: [2, 3] }, release_others: true, timetable: { enabled: true, start: '22:00', end: null, days: [1, 5], timezone: null } });
    expect(bodyOf({ name: 'x', description: '', icon: 'layers', keep: [], prefer: {}, releaseOthers: false, timed: false, start: '09:00', endOn: true, end: '18:00', days: [], timezone: null, hasTimetable: false }).timetable).toBeNull();
  });

  it('keeps a paused timetable and its time zone through a rename (UI-29)', () => {
    const scene = {
      id: 'night', name: 'Night', description: '', icon: 'moon', keep_loaded: ['video'], prefer_gpus: {}, release_others: true,
      timetable: { enabled: false, start: '22:00', end: '06:00', days: [1, 2], timezone: 'Europe/Berlin' },
    } as unknown as PoolScene;
    const d = draftOf(scene);
    expect(d.timed).toBe(false);
    const body = bodyOf({ ...d, name: 'Night shift' });
    expect(body.name).toBe('Night shift');
    expect(body.timetable).toEqual({ enabled: false, start: '22:00', end: '06:00', days: [1, 2], timezone: 'Europe/Berlin' });
    // Switched back on: the same timetable, enabled, zone kept.
    expect(bodyOf({ ...d, timed: true }).timetable).toEqual({ enabled: true, start: '22:00', end: '06:00', days: [1, 2], timezone: 'Europe/Berlin' });
  });
});
