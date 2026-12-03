/** The mock admin job queue answers in the shapes of the real server (`packages/shared/src/admin-queue.ts`). */
import { describe, expect, it } from 'vitest';
import { AdminQueueCancelWaitingSchema, AdminQueueCancelWaitingUndoSchema, AdminQueueCancelResultSchema, AdminQueueMoveResultSchema, AdminQueueSnapshotSchema, MoonPieErrorSchema } from '@moonpie/shared';
import { guard } from '../../src/api/mock';
import { conforms, harness, mockState } from './harness';

describe('admin queue mock', () => {
  it('lists generator jobs, moves and cancels them', async () => {
    const h = harness();
    const a = h.world.submit({ model_id: 'moss-soundeffect', route: '/v1/sounds', class: 'standard', key_name: 'alice' });
    const b = h.world.submit({ model_id: 'moss-soundeffect', route: '/v1/sounds', class: 'batch', key_name: 'bob' });
    h.world.submit({ model_id: 'moss-soundeffect', route: '/v1/sounds', class: 'batch' });
    const snap = conforms(AdminQueueSnapshotSchema, await h.json('/api/admin/queue'), 'snapshot');
    expect(snap.jobs.map((j) => j.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(snap.jobs.every((j) => j.kind === 'sound')).toBe(true);

    const top = conforms(AdminQueueMoveResultSchema, await h.json(`/api/admin/queue/${b.id}/top`, { method: 'POST', body: {} }), 'top');
    expect(top).toMatchObject({ id: b.id, class: 'interactive', position: 1 });
    const pri = conforms(AdminQueueMoveResultSchema, await h.json(`/api/admin/queue/${b.id}/priority`, { body: { class: 'batch' } }), 'priority');
    expect(pri.class).toBe('batch');
    conforms(MoonPieErrorSchema, await h.json(`/api/admin/queue/${b.id}/priority`, { body: { class: 'urgent' }, status: 400 }), 'bad class');
    conforms(MoonPieErrorSchema, await h.json('/api/admin/queue/nope/top', { method: 'POST', body: {}, status: 404 }), 'unknown');

    const cancelled = conforms(AdminQueueCancelResultSchema, await h.json('/api/admin/queue/cancel', { body: { ids: [a.id, b.id, 'nope'] } }), 'cancel many');
    expect(cancelled.results.map((r) => r.ok)).toEqual([true, true, false]);
    conforms(MoonPieErrorSchema, await h.json('/api/admin/queue/cancel', { body: { ids: [] }, status: 400 }), 'empty');
    const after = conforms(AdminQueueSnapshotSchema, await h.json('/api/admin/queue'), 'after');
    expect(after.jobs.some((j) => j.id === a.id || j.id === b.id)).toBe(false);

    const live = await h.sse('/api/admin/queue/events', 1);
    expect(live[0]?.event).toBe('snapshot');
    conforms(AdminQueueSnapshotSchema, JSON.parse(live[0]?.data ?? 'null'), 'stream snapshot');
  });

  it('cancels everything waiting for a model after an Undo window, or not when undone (UI-F09)', async () => {
    const h = harness();
    // One runs, the others wait.
    const jobs = [0, 1, 2].map(() => h.world.submit({ model_id: 'moss-soundeffect', route: '/v1/sounds', class: 'standard', key_name: 'alice' }));
    conforms(MoonPieErrorSchema, await h.json('/api/admin/queue/cancel-waiting', { body: {}, status: 400 }), 'no filter');
    conforms(MoonPieErrorSchema, await h.json('/api/admin/queue/cancel-waiting', { body: { model: 'nope' }, status: 404 }), 'nothing waits');
    const asked = conforms(AdminQueueCancelWaitingSchema, await h.json('/api/admin/queue/cancel-waiting', { body: { model: 'moss-soundeffect', undo_s: 30 } }), 'cancel waiting');
    expect(asked.ids.length).toBeGreaterThan(0);
    const marked = conforms(AdminQueueSnapshotSchema, await h.json('/api/admin/queue?owner=all'), 'marked');
    expect(marked.jobs.filter((j) => j.cancel_at === asked.cancel_at).map((j) => j.id).sort()).toEqual([...asked.ids].sort());
    conforms(AdminQueueCancelWaitingUndoSchema, await h.json(`/api/admin/queue/cancel-waiting/${asked.batch}/undo`, { method: 'POST', body: {} }), 'undo');
    conforms(MoonPieErrorSchema, await h.json(`/api/admin/queue/cancel-waiting/${asked.batch}/undo`, { method: 'POST', body: {}, status: 404 }), 'undo twice');
    const after = conforms(AdminQueueSnapshotSchema, await h.json('/api/admin/queue?owner=all'), 'after');
    expect(after.jobs.filter((j) => jobs.some((x) => x.id === j.id))).toHaveLength(3);
  });

  it('is for owners and admins only', () => {
    harness({ role: 'operator' });
    expect(mockState.user?.role).toBe('operator');
    expect(guard('GET', '/api/admin/queue')?.status).toBe(403);
    expect(guard('POST', '/api/admin/queue/x/cancel')?.status).toBe(403);
    harness({ role: 'owner' });
    expect(guard('GET', '/api/admin/queue')).toBeNull();
  });
});
