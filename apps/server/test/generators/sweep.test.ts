import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SWEEP_MAX_PENDING_CELLS, newIncognitoSessionId, parseSweepNumbers, planSweep } from '@moonpie/shared';
import { startGenServer, waitJob, type GenServer } from './helpers.js';

describe('compare grids: planning', () => {
  it('makes one cell per value pair, columns first, with labels and the request field of each axis', () => {
    const plan = planSweep('sound', [{ param: 'seed', values: [1, 2, 3] }, { param: 'guidance', values: [2, 6] }]);
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.cells).toHaveLength(6);
    expect(plan.cells[0]).toMatchObject({ index: 0, x: 0, y: 0, overrides: { seed: 1, cfg_scale: 2 }, label: 'seed 1 · guidance 2' });
    expect(plan.cells[4]).toMatchObject({ index: 4, x: 1, y: 1, overrides: { seed: 2, cfg_scale: 6 } });
  });

  it('trims prompt variants and shortens their labels', () => {
    const plan = planSweep('image', [{ param: 'prompt', values: ['  a red fox  ', 'a very long prompt about a fox in the snow at dawn with mist'] }]);
    if ('error' in plan) throw new Error(plan.error);
    expect(plan.cells[0]?.overrides.prompt).toBe('a red fox');
    expect(plan.cells[1]?.label.endsWith('…')).toBe(true);
    expect(plan.cells[1]?.label.length).toBeLessThanOrEqual(40);
  });

  it('refuses grids that are too big, repeat an axis, or use values out of range', () => {
    const errorOf = (kind: 'image' | 'sound' | 'video', axes: unknown): string => {
      const plan = planSweep(kind, axes);
      return 'error' in plan ? plan.error : '';
    };
    expect(errorOf('image', [{ param: 'seed', values: [1, 2, 3, 4, 5] }, { param: 'steps', values: [1, 2, 3, 4] }])).toMatch(/at most 16 cells/);
    expect(errorOf('image', [{ param: 'seed', values: [1] }, { param: 'seed', values: [2] }])).toMatch(/different things/);
    expect(errorOf('image', [{ param: 'steps', values: [13] }])).toMatch(/from 1 to 12/);
    expect(errorOf('image', [{ param: 'guidance', values: [2] }])).toMatch(/cannot compare guidance/);
    expect(errorOf('video', [{ param: 'seed', values: [1.5] }])).toMatch(/whole numbers/);
    expect(errorOf('sound', [{ param: 'seed', values: [3, 3] }])).toMatch(/different/);
    expect(errorOf('sound', [])).toMatch(/1 to 2 axes/);
    expect(errorOf('sound', [{ param: 'prompt', values: ['x'] }])).toMatch(/at least 2 characters/);
  });

  it('reads number lists with ranges', () => {
    expect(parseSweepNumbers('1, 2 5-7')).toEqual({ values: [1, 2, 5, 6, 7] });
    expect(parseSweepNumbers('1.5 3', false)).toEqual({ values: [1.5, 3] });
    expect(parseSweepNumbers('0-20')).toMatchObject({ error: expect.stringMatching(/at most 16/) });
    expect(parseSweepNumbers('two')).toMatchObject({ error: expect.stringMatching(/not a whole number/) });
  });
});

describe('compare grids: /v1/sweeps', () => {
  let server: GenServer;
  let key: string;
  let other: string;
  let soundOnly: string;
  beforeAll(async () => {
    server = await startGenServer();
    key = server.createKey({ name: 'owner' }).key;
    other = server.createKey({ name: 'other' }).key;
    soundOnly = server.createKey({ name: 'sound only', scopes: ['sound'] }).key;
  });
  afterAll(async () => {
    await server.close();
  });

  const finish = async (ids: string[], who = key): Promise<void> => {
    for (const id of ids) await waitJob(server, who, id, { timeoutMs: 30000 });
  };

  it('queues one job per cell with a shared seed, a grid id and labels, and reads the grid back', async () => {
    const created = await server.call('/v1/sweeps', { key, body: { kind: 'image', request: { prompt: 'a lighthouse', width: 512, height: 512, variations: 4 }, axes: [{ param: 'steps', values: [2, 4] }, { param: 'prompt', values: ['a lighthouse at dawn', 'a lighthouse at night'] }] } });
    expect(created.status).toBe(202);
    expect(created.headers.location).toMatch(/^\/v1\/sweeps\/swp_/);
    const grid = created.json;
    expect(grid.ids).toHaveLength(4);
    expect(grid.planned).toBe(4);
    expect(grid.cells.map((cell: { x: number; y: number }) => [cell.x, cell.y])).toEqual([[0, 0], [1, 0], [0, 1], [1, 1]]);
    expect(grid.cells[3].label).toBe('steps 4 · a lighthouse at night');
    const jobs = grid.jobs as { params: { seed: number; steps: number; prompt: string }; name: string; class: string }[];
    // `variations` is ignored, the random seed is the same in every cell, and each cell has its own settings.
    expect(new Set(jobs.map((job) => job.params.seed)).size).toBe(1);
    expect(jobs.map((job) => job.params.steps)).toEqual([2, 4, 2, 4]);
    expect(jobs[2]?.params.prompt).toBe('a lighthouse at night');
    expect(jobs[0]?.name).toBe('Compare · steps 2 · a lighthouse at dawn');
    // Cells never run at the interactive class.
    expect(jobs.every((job) => job.class !== 'interactive')).toBe(true);

    await finish(grid.ids);
    const read = await server.call(`/v1/sweeps/${grid.id}`, { key });
    expect(read.status).toBe(200);
    expect(read.json).toMatchObject({ id: grid.id, kind: 'image', finished: 4, planned: 4 });
    expect(read.json.cells.every((cell: { job: { state: string } }) => cell.job.state === 'succeeded')).toBe(true);

    // The cells are ordinary library jobs too.
    const library = await server.call('/v1/jobs?kind=image&limit=200', { key });
    expect(library.json.jobs.map((job: { id: string }) => job.id)).toEqual(expect.arrayContaining(grid.ids));

    // Listed among the caller's grids, with a cover picture.
    const list = await server.call('/v1/sweeps?kind=image', { key });
    expect(list.json.sweeps[0]).toMatchObject({ id: grid.id, kind: 'image', cells: 4, finished: 4, prompt: 'a lighthouse at dawn' });
    expect(grid.ids).toContain(list.json.sweeps[0].cover);
  });

  it('keeps the chosen cells and deletes the others with their files', async () => {
    const created = await server.call('/v1/sweeps', { key, body: { kind: 'image', request: { prompt: 'a kettle', width: 512, height: 512 }, axes: [{ param: 'seed', values: [1, 2, 3] }] } });
    expect(created.status).toBe(202);
    const ids = created.json.ids as string[];
    expect(created.json.jobs.map((job: { params: { seed: number } }) => job.params.seed)).toEqual([1, 2, 3]);
    await finish(ids);
    const [keep, ...rest] = ids as [string, ...string[]];
    // Another caller cannot touch it, and cannot learn whether it exists.
    expect((await server.call(`/v1/sweeps/${created.json.id}`, { key: other })).status).toBe(404);
    expect((await server.call(`/v1/sweeps/${created.json.id}/keep`, { key: other, body: { keep: [] } })).status).toBe(404);
    // Only cells of this grid can be kept.
    expect((await server.call(`/v1/sweeps/${created.json.id}/keep`, { key, body: { keep: ['img_notacellofthisgrid'] } })).status).toBe(422);

    const tidy = await server.call(`/v1/sweeps/${created.json.id}/keep`, { key, body: { keep: [keep] } });
    expect(tidy.status).toBe(200);
    expect(tidy.json).toEqual({ kept: [keep], deleted: rest, cancelled: [] });
    for (const id of rest) {
      expect((await server.call(`/v1/jobs/${id}`, { key })).status).toBe(404);
      expect(existsSync(join(server.home, 'outputs', 'images', id))).toBe(false);
    }
    expect((await server.call(`/v1/jobs/${keep}`, { key })).status).toBe(200);
    expect((await server.call(`/v1/sweeps/${created.json.id}`, { key })).json.cells).toHaveLength(1);
  });

  it('deletes a whole grid, cancelling cells that are still waiting', async () => {
    const created = await server.call('/v1/sweeps', { key, body: { kind: 'sound', request: { prompt: 'a door creak', seconds: 1 }, axes: [{ param: 'guidance', values: [2, 4, 6, 8] }] } });
    expect(created.status).toBe(202);
    expect(created.json.jobs.map((job: { params: { cfg_scale: number } }) => job.params.cfg_scale)).toEqual([2, 4, 6, 8]);
    const removed = await server.call(`/v1/sweeps/${created.json.id}`, { key, method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect([...removed.json.deleted, ...removed.json.cancelled].sort()).toEqual([...created.json.ids].sort());
    expect(removed.json.kept).toEqual([]);
    for (const id of created.json.ids as string[]) {
      for (let tries = 0; tries < 200 && (await server.call(`/v1/jobs/${id}`, { key })).status !== 404; tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
      expect((await server.call(`/v1/jobs/${id}`, { key })).status).toBe(404);
    }
  });

  it('checks scopes, the kind, the axes and the queue limit before queuing anything', async () => {
    const before = (await server.call('/v1/jobs?kind=image&limit=200', { key })).json.total as number;
    // A sound-only key may make sound grids but not image grids.
    expect((await server.call('/v1/sweeps', { key: soundOnly, body: { kind: 'image', request: { prompt: 'x' }, axes: [{ param: 'seed', values: [1] }] } })).status).toBe(403);
    expect((await server.call('/v1/sweeps', { key, body: { kind: '3d', request: {}, axes: [{ param: 'seed', values: [1] }] } })).status).toBe(422);
    expect((await server.call('/v1/sweeps', { key, body: { kind: 'image', request: { prompt: 'x' }, axes: [{ param: 'steps', values: [99] }] } })).status).toBe(422);
    // A bad request of the kind itself is refused with the kind's own words.
    const blank = await server.call('/v1/sweeps', { key, body: { kind: 'image', request: { prompt: 'x', width: 500 }, axes: [{ param: 'seed', values: [1, 2] }] } });
    expect(blank.status).toBe(422);
    expect(blank.json.error.message).toMatch(/multiples of 16/);
    // 16 image cells are more than the image queue takes at once (generators.max_active.image = 12): nothing is queued.
    const big = await server.call('/v1/sweeps', { key, body: { kind: 'image', request: { prompt: 'x', width: 512, height: 512 }, axes: [{ param: 'seed', values: [1, 2, 3, 4] }, { param: 'steps', values: [1, 2, 3, 4] }] } });
    expect(big.status).toBe(429);
    expect((await server.call('/v1/jobs?kind=image&limit=200', { key })).json.total).toBe(before);
  });

  it('caps how many compare cells one caller may have waiting', async () => {
    const values = Array.from({ length: SWEEP_MAX_PENDING_CELLS }, (_, index) => index + 1);
    const first = await server.call('/v1/sweeps', { key: other, body: { kind: 'sound', request: { prompt: 'rain on a roof', seconds: 1 }, axes: [{ param: 'seed', values }] } });
    expect(first.status).toBe(202);
    const second = await server.call('/v1/sweeps', { key: other, body: { kind: 'sound', request: { prompt: 'rain on a roof', seconds: 1 }, axes: [{ param: 'seed', values: [99] }] } });
    expect(second.status).toBe(429);
    expect(second.json.error.message).toMatch(/compare cells waiting/);
    // Somebody else is not held back by it.
    const mine = await server.call('/v1/sweeps', { key, body: { kind: 'sound', request: { prompt: 'rain on a roof', seconds: 1 }, axes: [{ param: 'seed', values: [5] }] } });
    expect(mine.status).toBe(202);
    await finish(first.json.ids, other);
    await finish(mine.json.ids);
  }, 60000);

  it('keeps incognito grids out of the library list and shows them to their session', async () => {
    const session = newIncognitoSessionId();
    const headers = { 'x-moonpie-incognito': session };
    const created = await server.call('/v1/sweeps', { key, headers, body: { kind: 'image', request: { prompt: 'a secret map', width: 512, height: 512 }, axes: [{ param: 'seed', values: [1, 2] }] } });
    expect(created.status).toBe(202);
    await finish(created.json.ids);
    expect((await server.call('/v1/sweeps', { key })).json.sweeps.map((s: { id: string }) => s.id)).not.toContain(created.json.id);
    expect((await server.call('/v1/sweeps', { key, headers })).json.sweeps.map((s: { id: string }) => s.id)).toEqual([created.json.id]);
    expect((await server.call(`/v1/sweeps/${created.json.id}`, { key, headers })).json.cells).toHaveLength(2);
  });

  it('serves the single-studio page copy for its own kind only', async () => {
    const port = server.studio.images;
    const made = await server.call('/api/studio/v1/sweeps', { key, port, body: { kind: 'image', request: { prompt: 'a cup', width: 512, height: 512 }, axes: [{ param: 'seed', values: [1, 2] }] } });
    expect(made.status).toBe(202);
    expect((await server.call('/api/studio/v1/sweeps', { key, port, body: { kind: 'sound', request: { prompt: 'a cup' }, axes: [{ param: 'seed', values: [1] }] } })).status).toBe(422);
    await finish(made.json.ids);
    expect((await server.call(`/api/studio/v1/sweeps/${made.json.id}`, { key, port })).status).toBe(200);
  });
});
