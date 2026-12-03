import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api } from '../../src/api/client';
import { ApiError } from '../../src/api/http';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { draftAxes } from '../../src/pages/studio/compare';

describe('compare mode: the form draft', () => {
  it('reads number lists and prompt lines into axes, with the grid size', () => {
    const plan = draftAxes('sound', { on: true, axes: [{ param: 'seed', text: '1, 2, 3' }, { param: 'guidance', text: '2 4.5' }] });
    expect(plan).toEqual({ axes: [{ param: 'seed', values: [1, 2, 3] }, { param: 'guidance', values: [2, 4.5] }], cols: 3, rows: 2 });
    const prompts = draftAxes('image', { on: true, axes: [{ param: 'prompt', text: 'a fox\n\n  a wolf  \n' }] });
    expect(prompts).toEqual({ axes: [{ param: 'prompt', values: ['a fox', 'a wolf'] }], cols: 2, rows: 1 });
  });

  it('says in plain words what is wrong', () => {
    expect(draftAxes('image', { on: true, axes: [{ param: 'seed', text: '' }] })).toEqual({ error: 'Add seed values for the columns.' });
    expect(draftAxes('image', { on: true, axes: [{ param: 'steps', text: '2, x' }] })).toMatchObject({ error: expect.stringMatching(/^Steps \(columns\): x is not a whole number/) });
    expect(draftAxes('image', { on: true, axes: [{ param: 'seed', text: '1-8' }, { param: 'steps', text: '1, 2, 3' }] })).toMatchObject({ error: expect.stringMatching(/at most 16 cells/) });
    expect(draftAxes('image', { on: true, axes: [{ param: 'guidance', text: '2' }] })).toMatchObject({ error: expect.stringMatching(/cannot compare guidance/) });
  });
});

describe('compare grids through the mock server', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('creates one job per cell, reads the grid, keeps one and deletes the rest', async () => {
    const made = await api.sweeps.create({ kind: 'image', request: { prompt: 'a teapot', width: 512, height: 512 }, axes: [{ param: 'seed', values: [1, 2] }, { param: 'steps', values: [2, 4] }] });
    expect(made.ids).toHaveLength(4);
    expect(made.cells.map((c) => c.label)).toEqual(['seed 1 · steps 2', 'seed 2 · steps 2', 'seed 1 · steps 4', 'seed 2 · steps 4']);
    expect(made.jobs.every((j) => j.name?.startsWith('Compare · '))).toBe(true);
    const view = await api.sweeps.get(made.id);
    expect(view.cells).toHaveLength(4);
    const listed = await api.sweeps.list({ kind: 'image' });
    expect(listed.sweeps[0]?.id).toBe(made.id);

    const keep = made.ids[0] as string;
    const tidy = await api.sweeps.keep(made.id, [keep]);
    expect(tidy.kept).toEqual([keep]);
    expect([...tidy.deleted, ...tidy.cancelled]).toHaveLength(3);
    expect((await api.sweeps.get(made.id)).cells.map((c) => c.job.id)).toEqual([keep]);
    await expect(api.jobs.get(made.ids[1] as string)).rejects.toBeInstanceOf(ApiError);

    await api.sweeps.remove(made.id);
    await expect(api.sweeps.get(made.id)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a grid that is too big', async () => {
    await expect(api.sweeps.create({ kind: 'sound', request: { prompt: 'rain' }, axes: [{ param: 'seed', values: [1, 2, 3, 4, 5] }, { param: 'steps', values: [10, 20, 30, 40] }] })).rejects.toMatchObject({ status: 422 });
  });
});
