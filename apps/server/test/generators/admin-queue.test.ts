import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminQueueCancelWaitingSchema, AdminQueueCancelResultSchema, AdminQueueMoveResultSchema, AdminQueueSnapshotSchema, type AdminQueueSnapshot } from '@moonpie/shared';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

/** The first `snapshot` event of the admin queue stream, then hang up. */
function firstSnapshot(port: number, key: string): Promise<{ status: number; snapshot: AdminQueueSnapshot | null }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/admin/queue/events', headers: { authorization: `Bearer ${key}` } }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8');
        const end = text.indexOf('\n\n');
        if (end < 0) return;
        const block = text.slice(0, end);
        req.destroy();
        resolve({ status: res.statusCode ?? 0, snapshot: /^event: snapshot$/m.test(block) ? JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null') : null });
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, snapshot: null }));
    });
    req.on('error', (error) => (req.destroyed ? undefined : reject(error)));
    req.end();
  });
}

describe('admin job queue', () => {
  let server: GenServer;
  let alice: string;
  let bob: string;
  let admin: string;
  beforeAll(async () => {
    server = await startGenServer({ generators: { cancel_grace_s: 1 } });
    alice = server.createKey({ name: 'alice-laptop' }).key;
    bob = server.createKey({ name: 'bob-batch', priority: 'batch' }).key;
    admin = server.createKey({ name: 'owner', scopes: ['admin'] }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  it('lists every job across users, moves and cancels them, and audits each action', async () => {
    // The sound model has one slot: the first job runs, the others wait behind it.
    const running = await server.call('/v1/sounds', { key: alice, body: { prompt: 'long rumble of distant thunder', _dev: { duration_s: 20, steps: 200 } } });
    await waitJob(server, alice, running.json.id, { until: (job) => job.state === 'running' && job.progress > 0 });
    const second = await server.call('/v1/sounds', { key: alice, body: { prompt: 'rain on a tin roof', name: 'Rain' } });
    const third = await server.call('/v1/sounds', { key: bob, body: { prompt: 'a cat purring' } });
    expect(third.json.class).toBe('batch');

    // Not for anyone without the admin scope.
    expect((await server.call('/api/admin/queue', { key: alice })).status).toBe(403);
    expect((await server.call(`/api/admin/queue/${second.json.id}/top`, { key: bob, method: 'POST' })).status).toBe(403);
    // Not on the public listener at all.
    expect((await server.call('/api/admin/queue', { key: admin, port: server.publicPort })).status).toBe(404);

    const listed = AdminQueueSnapshotSchema.parse((await server.call('/api/admin/queue', { key: admin })).json);
    expect(listed.totals).toMatchObject({ running: 1 });
    expect(listed.jobs.map((job) => job.id)).toEqual([running.json.id, second.json.id, third.json.id]);
    expect(listed.jobs[0]).toMatchObject({ state: 'running', kind: 'sound', position: null, movable: false, owner: { kind: 'key', name: 'alice-laptop' }, label: 'long rumble of distant thunder', gpu: 3 });
    expect(listed.jobs[1]).toMatchObject({ state: 'queued', position: 1, movable: true, class: 'standard', label: 'Rain' });
    expect(listed.jobs[2]).toMatchObject({ position: 2, class: 'batch', owner: { kind: 'key', name: 'bob-batch' } });
    expect(listed.models).toEqual([expect.objectContaining({ model: running.json.model, waiting: 2, running: 1, capacity: 1 })]);

    // Move bob's batch job to the front.
    const top = await server.call(`/api/admin/queue/${third.json.id}/top`, { key: admin, method: 'POST' });
    expect(top.status).toBe(200);
    expect(AdminQueueMoveResultSchema.parse(top.json)).toEqual({ ok: true, id: third.json.id, class: 'interactive', position: 1 });
    expect((await server.call(`/v1/jobs/${third.json.id}`, { key: bob })).json).toMatchObject({ state: 'queued', queue_position: 1, class: 'interactive' });
    expect((await server.call(`/v1/jobs/${second.json.id}`, { key: alice })).json).toMatchObject({ queue_position: 2 });
    // The class is stored, so it survives a retry or a restart.
    expect(server.app.ctx.db.get<{ class: string }>('SELECT class FROM jobs WHERE id = ?', third.json.id)?.class).toBe('interactive');

    // Change a class; bad input is refused.
    const demoted = await server.call(`/api/admin/queue/${third.json.id}/priority`, { key: admin, method: 'POST', body: { class: 'batch' } });
    expect(demoted.json).toMatchObject({ class: 'batch', position: 2 });
    expect((await server.call(`/api/admin/queue/${third.json.id}/priority`, { key: admin, method: 'POST', body: { class: 'urgent' } })).status).toBe(400);
    expect((await server.call(`/api/admin/queue/${third.json.id}/priority`, { key: admin, method: 'POST', body: { class: 'standard', extra: 1 } })).status).toBe(400);
    // A running job cannot be moved, an unknown one is not found.
    expect((await server.call(`/api/admin/queue/${running.json.id}/top`, { key: admin, method: 'POST' })).status).toBe(409);
    expect((await server.call('/api/admin/queue/snd_doesnotexist0000/top', { key: admin, method: 'POST' })).status).toBe(404);
    expect((await server.call('/api/admin/queue/../../etc/top', { key: admin, method: 'POST' })).status).toBe(404);

    // The live feed starts with a snapshot.
    const live = await firstSnapshot(server.port, admin);
    expect(live.status).toBe(200);
    expect(AdminQueueSnapshotSchema.parse(live.snapshot).jobs.map((job) => job.id)).toEqual([running.json.id, second.json.id, third.json.id]);
    expect((await firstSnapshot(server.port, alice)).status).toBe(403);

    // Cancel one queued job, then the rest in one go (an unknown id and a duplicate are reported, not fatal).
    const one = await server.call(`/api/admin/queue/${second.json.id}/cancel`, { key: admin, method: 'POST' });
    expect(AdminQueueCancelResultSchema.parse(one.json).results).toEqual([{ id: second.json.id, ok: true, state: 'cancelled', error: null }]);
    expect((await server.call(`/api/admin/queue/${second.json.id}/cancel`, { key: admin, method: 'POST' })).status).toBe(409);
    const many = await server.call('/api/admin/queue/cancel', { key: admin, method: 'POST', body: { ids: [third.json.id, running.json.id, running.json.id, 'snd_doesnotexist0000'] } });
    expect(many.status).toBe(200);
    const results = AdminQueueCancelResultSchema.parse(many.json).results;
    expect(results).toHaveLength(3);
    expect(results.find((r) => r.id === third.json.id)).toMatchObject({ ok: true, state: 'cancelled' });
    expect(results.find((r) => r.id === running.json.id)).toMatchObject({ ok: true });
    expect(results.find((r) => r.id === 'snd_doesnotexist0000')).toMatchObject({ ok: false, error: 'Unknown job id' });
    expect((await server.call('/api/admin/queue/cancel', { key: admin, method: 'POST', body: { ids: [] } })).status).toBe(400);
    expect((await waitJob(server, alice, running.json.id)).state).toBe('cancelled');
    expect(AdminQueueSnapshotSchema.parse((await server.call('/api/admin/queue', { key: admin })).json).jobs).toEqual([]);

    const actions = server.app.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'queue.%' ORDER BY id").map((row) => row.action);
    expect(actions).toEqual(['queue.move_top', 'queue.priority', 'queue.cancel', 'queue.cancel_many']);
  });

  it('keeps incognito prompts out of the list', async () => {
    const running = await server.call('/v1/sounds', { key: alice, body: { prompt: 'busy', _dev: { duration_s: 20, steps: 200 } } });
    await waitJob(server, alice, running.json.id, { until: (job) => job.state === 'running' });
    const secret = await server.call('/v1/sounds', { key: alice, headers: { 'x-moonpie-incognito': '1' }, body: { prompt: 'a very private sound' } });
    expect(secret.status).toBe(202);
    const listed = AdminQueueSnapshotSchema.parse((await server.call('/api/admin/queue', { key: admin })).json);
    const row = listed.jobs.find((job) => job.id === secret.json.id);
    expect(row).toMatchObject({ incognito: true, label: null });
    expect(JSON.stringify(listed)).not.toContain('very private');
    await server.call('/api/admin/queue/cancel', { key: admin, method: 'POST', body: { ids: [secret.json.id, running.json.id] } });
    await waitJob(server, alice, running.json.id);
  });

  it('cancels everything waiting for a model or a key after an Undo window, and can be undone', async () => {
    const running = await server.call('/v1/sounds', { key: alice, body: { prompt: 'busy', _dev: { duration_s: 20, steps: 200 } } });
    await waitJob(server, alice, running.json.id, { until: (job) => job.state === 'running' });
    const a1 = await server.call('/v1/sounds', { key: alice, body: { prompt: 'one' } });
    const b1 = await server.call('/v1/sounds', { key: bob, body: { prompt: 'two' } });
    const b2 = await server.call('/v1/sounds', { key: bob, body: { prompt: 'three' } });
    const bobKeyId = server.app.ctx.db.get<{ key_id: string }>('SELECT key_id FROM jobs WHERE id = ?', b1.json.id)?.key_id as string;

    // Refused without a filter, for another role, and when nothing waits.
    expect((await server.call('/api/admin/queue/cancel-waiting', { key: admin, method: 'POST', body: {} })).status).toBe(400);
    expect((await server.call('/api/admin/queue/cancel-waiting', { key: alice, method: 'POST', body: { key: bobKeyId } })).status).toBe(403);
    expect((await server.call('/api/admin/queue/cancel-waiting', { key: admin, method: 'POST', body: { model: 'no-such-model' } })).status).toBe(404);

    // Undo inside the window: nothing is cancelled.
    const asked = AdminQueueCancelWaitingSchema.parse((await server.call('/api/admin/queue/cancel-waiting', { key: admin, method: 'POST', body: { key: bobKeyId, undo_s: 30 } })).json);
    expect(asked.ids.sort()).toEqual([b1.json.id, b2.json.id].sort());
    const marked = AdminQueueSnapshotSchema.parse((await server.call('/api/admin/queue', { key: admin })).json);
    expect(marked.jobs.find((job) => job.id === b1.json.id)?.cancel_at).toBe(asked.cancel_at);
    expect(marked.jobs.find((job) => job.id === a1.json.id)?.cancel_at).toBeNull();
    const undone = await server.call(`/api/admin/queue/cancel-waiting/${asked.batch}/undo`, { key: admin, method: 'POST' });
    expect(undone.json).toMatchObject({ undone: true });
    expect((await server.call(`/api/admin/queue/cancel-waiting/${asked.batch}/undo`, { key: admin, method: 'POST' })).status).toBe(404);
    expect((await server.call(`/v1/jobs/${b1.json.id}`, { key: bob })).json.state).toBe('queued');

    // Without an Undo window: every job still waiting for the model goes; the running one stays.
    const all = AdminQueueCancelWaitingSchema.parse((await server.call('/api/admin/queue/cancel-waiting', { key: admin, method: 'POST', body: { model: running.json.model, undo_s: 0 } })).json);
    expect(all.ids.sort()).toEqual([a1.json.id, b1.json.id, b2.json.id].sort());
    for (const [key, id] of [[alice, a1.json.id], [bob, b1.json.id], [bob, b2.json.id]] as const) expect((await waitJob(server, key, id)).state).toBe('cancelled');
    expect((await server.call(`/v1/jobs/${running.json.id}`, { key: alice })).json.state).toBe('running');

    const actions = server.app.ctx.db.all<{ action: string }>("SELECT action FROM audit_log WHERE action LIKE 'queue.cancel_waiting%' ORDER BY id").map((row) => row.action);
    expect(actions).toEqual(['queue.cancel_waiting', 'queue.cancel_waiting_undo', 'queue.cancel_waiting', 'queue.cancel_waiting_done']);
    await server.call('/api/admin/queue/cancel', { key: admin, method: 'POST', body: { ids: [running.json.id] } });
    await waitJob(server, alice, running.json.id);
  });
});
