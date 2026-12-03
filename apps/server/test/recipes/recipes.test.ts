/**
 * Recipes end to end on a simulated machine: fake workers for every studio, a fake language model for the Write
 * steps. Saving, import and export, a whole run with a "pick one" pause, redoing and resuming, "How this was made",
 * and the triggers that are not the web page (an incoming webhook, a schedule's executor, the agent tool).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Recipe, RecipeDoc, RecipeFromJob, RecipeRun } from '@moonpie/shared';
import { agentToolHooks } from '../../src/agents/extra-tools.js';
import { principalFor } from '../../src/recipes/identity.js';
import { createExecutor } from '../../src/schedules/executor.js';
import { waitJob } from '../generators/helpers.js';
import { startWorkServer, until, type WorkServer } from './helpers.js';

const TWO_STEPS: RecipeDoc = {
  format: 'moonpie-recipe', version: 1, name: 'Sticker', description: 'A picture, cut out.',
  blanks: [{ name: 'input', label: 'The sticker', example: 'a smiling croissant' }],
  steps: [
    { id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{input}}, sticker style', width: 512, height: 512 } },
    { id: 'cutout', kind: 'cutout', title: 'Cut out', settings: { image: '{{steps.paint.result}}' } },
  ],
};

describe('recipes', () => {
  let server: WorkServer;
  let key: string;
  let other: string;
  let admin: string;
  const call = (path: string, body?: unknown, method?: string, as = key) => server.call(path, { key: as, ...(body !== undefined ? { body } : {}), ...(method ? { method } : {}) });
  const run = async (id: string): Promise<RecipeRun> => (await call(`/v1/recipe-runs/${id}`)).json as RecipeRun;
  const settled = (id: string, states: string[] = ['succeeded', 'failed', 'cancelled', 'awaiting_pick']): Promise<RecipeRun> =>
    until(async () => {
      const now = await run(id);
      return states.includes(now.state) ? now : null;
    }, `run ${id} to settle`, 60_000);

  beforeAll(async () => {
    server = await startWorkServer();
    key = server.createKey().key;
    other = server.createKey({ name: 'other' }).key;
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('lists the built-in examples, saves, shares, exports and imports', async () => {
    const list = (await call('/v1/recipes')).json.recipes as Recipe[];
    expect(list.map((r) => r.id)).toContain('builtin_desk_toy');
    expect(list.find((r) => r.id === 'builtin_desk_toy')).toMatchObject({ builtin: true, shared: true });

    const made = await call('/v1/recipes', { recipe: TWO_STEPS });
    expect(made.status).toBe(201);
    const id = (made.json as Recipe).id;
    expect(made.json).toMatchObject({ mine: true, shared: false, recipe: { name: 'Sticker', steps: [{ id: 'paint' }, { id: 'cutout' }] } });

    // Someone else does not see it until an admin shares it; only its owner and admins may change it.
    expect((await call(`/v1/recipes/${id}`, undefined, 'GET', other)).status).toBe(404);
    expect((await call(`/v1/recipes/${id}`, { shared: true }, 'PATCH')).status).toBe(403);
    expect((await call(`/v1/recipes/${id}`, { shared: true }, 'PATCH', admin)).json).toMatchObject({ shared: true });
    expect((await call(`/v1/recipes/${id}`, undefined, 'GET', other)).json).toMatchObject({ mine: false, shared: true });
    expect((await call(`/v1/recipes/${id}`, { recipe: { ...TWO_STEPS, name: 'Mine now' } }, 'PATCH', other)).status).toBe(403);
    expect((await call('/v1/recipes/builtin_desk_toy', { recipe: TWO_STEPS }, 'PATCH')).status).toBe(409);

    // The export is the bare document: importing it elsewhere (here: as another account) makes a private copy.
    const file = await call(`/v1/recipes/${id}/export`);
    expect(file.headers['content-disposition']).toContain('sticker.recipe.json');
    expect(file.json).toMatchObject({ format: 'moonpie-recipe', version: 1, name: 'Sticker' });
    const imported = await call('/v1/recipes/import', file.json, 'POST', other);
    expect(imported.status).toBe(201);
    expect(imported.json).toMatchObject({ mine: true, shared: false, recipe: { name: 'Sticker' } });
    expect((imported.json as Recipe).id).not.toBe(id);

    // What cannot run is refused in words.
    const bad = await call('/v1/recipes', { recipe: { name: 'Broken', steps: [{ id: 'cutout', kind: 'cutout', settings: { image: '{{steps.paint.result}}' } }] } });
    expect(bad.status).toBe(422);
    expect(bad.json.error.message).toMatch(/uses the step "paint", which does not come before it/);
    expect((await call('/v1/recipes/import', 'not json', 'POST')).status).toBe(400);

    expect((await call(`/v1/recipes/${id}`, undefined, 'DELETE', other)).status).toBe(403);
    expect((await call(`/v1/recipes/${id}`, undefined, 'DELETE')).json).toMatchObject({ deleted: true });
  });

  it('bakes the desk toy: writes, pauses for a pick, runs independent steps side by side, packs a collection', async () => {
    server.llm.state.scripted.push(JSON.stringify({ prompt: 'A friendly tin robot gardener, front view, soft studio light', greeting: 'Hello! Shall we water the ferns?' }));
    const started = await call('/v1/recipes/builtin_desk_toy/runs', { inputs: 'a tin robot gardener with a tiny watering can' });
    expect(started.status).toBe(202);
    const id = (started.json as RecipeRun).id;
    expect(started.json).toMatchObject({ state: 'running', trigger: 'api', inputs: { input: 'a tin robot gardener with a tiny watering can' } });

    // It stops at Paint with four variations to choose from; Speak did not wait for the pick (it only needs Write).
    const paused = await settled(id, ['awaiting_pick', 'failed']);
    expect(paused.state).toBe('awaiting_pick');
    const paint = paused.steps.find((s) => s.id === 'paint')!;
    expect(paint).toMatchObject({ state: 'awaiting_pick', result: null });
    expect(paint.job_ids).toHaveLength(4);
    expect(paused.steps.find((s) => s.id === 'write')).toMatchObject({ state: 'done', fields: { greeting: 'Hello! Shall we water the ferns?' } });
    expect(paused.steps.find((s) => s.id === 'speak')).toMatchObject({ state: 'done' });
    expect(paused.steps.find((s) => s.id === 'cutout')).toMatchObject({ state: 'waiting' });
    // The language model was asked for exactly the fields, with a JSON schema.
    const asked = server.llm.state.requests.at(-1)!.body as { response_format: { json_schema: { schema: { required: string[] } } }; messages: { content: string }[] };
    expect(asked.response_format.json_schema.schema.required).toEqual(['prompt', 'greeting']);
    expect(asked.messages[1]!.content).toContain('a tin robot gardener with a tiny watering can');
    // The picture job got the written prompt, and says which recipe made it.
    const picture = (await call(`/v1/jobs/${paint.job_ids[1]}`)).json;
    expect(picture.params.prompt).toBe('A friendly tin robot gardener, front view, soft studio light');
    expect(server.generators.jobs!.get(paint.job_ids[1]!)!.params.meta.recipe).toMatchObject({ run: id, step: 'paint' });

    expect((await call(`/v1/recipe-runs/${id}/steps/paint/pick`, { job_id: 'img_notmine00' })).status).toBe(422);
    const picked = await call(`/v1/recipe-runs/${id}/steps/paint/pick`, { job_id: paint.job_ids[1] });
    expect(picked.json).toMatchObject({ state: 'running' });
    const done = await settled(id, ['succeeded', 'failed']);
    expect(done.state, done.error ?? '').toBe('succeeded');
    const by = Object.fromEntries(done.steps.map((s) => [s.id, s]));
    expect(by.paint!.result).toBe(paint.job_ids[1]);
    expect(by.cutout!.result).toMatch(/^[a-z0-9]+_/);
    expect(by.model!.result).toMatch(/^[a-z0-9]+_/);
    // The family: the 3D model's parent is the cut-out, whose parent is the picked picture.
    const jobs = server.generators.jobs!;
    expect(jobs.get(by.model!.result!)!.params.meta.parent_id).toBe(by.cutout!.result);
    expect(jobs.get(by.cutout!.result!)!.params.meta.parent_id).toBe(by.paint!.result);
    // Pack: one library collection with every step's result.
    expect(by.pack!.collection_id).toMatch(/^col_/);
    const collections = (await call('/v1/collections')).json.collections as { id: string; name: string; count: number }[];
    expect(collections.find((c) => c.id === by.pack!.collection_id)).toMatchObject({ name: 'a tin robot gardener with a tiny watering can', count: 4 });

    // Swap the pick: only the steps that used the picture run again (Speak keeps its result).
    const speech = by.speak!.result;
    const swapped = await call(`/v1/recipe-runs/${id}/steps/paint/pick`, { job_id: paint.job_ids[3] });
    expect(swapped.json.steps.find((s: { id: string }) => s.id === 'cutout')).toMatchObject({ state: expect.stringMatching(/waiting|running/) });
    const again = await settled(id, ['succeeded', 'failed']);
    expect(again.state).toBe('succeeded');
    expect(again.steps.find((s) => s.id === 'paint')!.result).toBe(paint.job_ids[3]);
    expect(again.steps.find((s) => s.id === 'speak')!.result).toBe(speech);
    expect(again.steps.find((s) => s.id === 'cutout')!.result).not.toBe(by.cutout!.result);

    const runs = (await call('/v1/recipes/builtin_desk_toy/runs')).json.runs as RecipeRun[];
    expect(runs.map((r) => r.id)).toContain(id);
    expect((await call(`/v1/recipe-runs/${id}`, undefined, 'GET', other)).status).toBe(404);
  }, 120_000);

  it('refuses a run the credential could not make, a missing blank, and too many at once', async () => {
    const imagesOnly = server.createKey({ name: 'images only', scopes: ['images'] }).key;
    const denied = await call('/v1/recipes/builtin_desk_toy/runs', { inputs: 'a robot' }, 'POST', imagesOnly);
    expect(denied.status).toBe(403);
    expect(denied.json.error.message).toMatch(/needs the llm scope/);
    const blank = await call('/v1/recipes/builtin_desk_toy/runs', {});
    expect(blank.status).toBe(422);
    expect(blank.json.error.message).toMatch(/fill in "The toy"/);
  });

  it('a failed step is run again from that step, not from the top; a step can be redone', async () => {
    const made = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Resumable', steps: [...TWO_STEPS.steps, { id: 'sound', kind: 'sound', title: 'Sound', settings: { prompt: 'x' } }] } })).json as Recipe;
    // The sound prompt is one character: the sound studio refuses it (at least 2), so that step fails.
    const started = (await call(`/v1/recipes/${made.id}/runs`, { inputs: { input: 'a brass key' } })).json as RecipeRun;
    const failed = await settled(started.id, ['failed', 'succeeded']);
    expect(failed.state).toBe('failed');
    expect(failed.steps.find((s) => s.id === 'sound')).toMatchObject({ state: 'failed', error: expect.stringMatching(/prompt/) });
    const paintJob = failed.steps.find((s) => s.id === 'paint')!.result;
    expect(paintJob).toBeTruthy();
    expect(failed.steps.find((s) => s.id === 'cutout')).toMatchObject({ state: 'done' });

    // Fix the recipe? A run keeps its own copy, so the resume fails the same way; the finished steps are kept.
    const resumed = await call(`/v1/recipe-runs/${started.id}/resume`, {});
    expect(resumed.json).toMatchObject({ state: expect.stringMatching(/running|failed/) });
    const second = await settled(started.id, ['failed', 'succeeded']);
    expect(second.steps.find((s) => s.id === 'paint')!.result).toBe(paintJob);
    expect(second.steps.find((s) => s.id === 'paint')!.job_ids).toHaveLength(1);

    // Redo Paint: a new picture, and the cut-out after it.
    const redone = await call(`/v1/recipe-runs/${started.id}/steps/paint/redo`, {});
    expect(redone.status).toBe(200);
    const third = await settled(started.id, ['failed', 'succeeded']);
    expect(third.steps.find((s) => s.id === 'paint')!.result).not.toBe(paintJob);
    expect(third.steps.find((s) => s.id === 'cutout')!.state).toBe('done');
    expect((await call(`/v1/recipe-runs/${started.id}/cancel`, {})).json.state).toBe('failed');
  }, 90_000);

  it('waits politely when a queue is full and says why', async () => {
    const service = server.recipes.service!;
    const config = server.app.ctx.config;
    config.patch({ generators: { max_active: { image: 1 } } });
    try {
      const made = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Polite' } })).json as Recipe;
      // Someone's own picture job takes the only place in the image queue.
      const busy = (await call('/v1/images/generations', { prompt: 'a slow picture', seed: 1 })).json;
      const busyId = (busy.jobs?.[0]?.id ?? busy.id ?? busy.job_id) as string;
      const started = (await call(`/v1/recipes/${made.id}/runs`, { inputs: 'a pear' })).json as RecipeRun;
      const waiting = service.peekRun(started.id)!;
      const first = waiting.steps[0]!;
      if (first.state === 'waiting') expect(first.waiting_reason).toMatch(/queue is full.*trying again/i);
      await waitJob(server as never, key, busyId);
      const done = await settled(started.id, ['succeeded', 'failed']);
      expect(done.state, done.error ?? '').toBe('succeeded');
    } finally {
      config.patch({ generators: { max_active: { image: 0 } } });
    }
  }, 60_000);

  it('"How this was made": the chain behind a result, as a recipe with the prompt turned into the blank', async () => {
    const image = (await call('/v1/images/generations', { prompt: 'a paper lantern shaped like a moon', width: 768, height: 768, seed: 5, name: 'Lantern' })).json;
    const imageId = (image.jobs?.[0]?.id ?? image.id ?? image.job_id) as string;
    await waitJob(server as never, key, imageId);
    const cut = (await call(`/v1/images/${imageId}/cutout`, {})).json;
    const cutId = (cut.id ?? cut.job_id) as string;
    await waitJob(server as never, key, cutId);

    const how = (await call(`/v1/recipes/from-job/${cutId}`)).json as RecipeFromJob;
    expect(how.chain.map((step) => step.kind)).toEqual(['image', 'cutout']);
    expect(how.chain[0]).toMatchObject({ job_id: imageId, prompt: 'a paper lantern shaped like a moon', model: 'image' });
    expect(how.draft.blanks).toEqual([{ name: 'input', label: 'The blank', example: 'a paper lantern shaped like a moon' }]);
    expect(how.draft.steps.map((s) => [s.id, s.kind])).toEqual([['paint', 'image'], ['cutout', 'cutout'], ['pack', 'assemble']]);
    expect(how.draft.steps[0]!.settings).toMatchObject({ prompt: '{{input}}', width: 768, height: 768 });
    expect(how.draft.steps[1]!.settings).toEqual({ image: '{{steps.paint.result}}' });

    // Saved as it is, it runs again with a new blank.
    const saved = (await call('/v1/recipes', { recipe: how.draft })).json as Recipe;
    const started = (await call(`/v1/recipes/${saved.id}/runs`, { inputs: 'a paper lantern shaped like a fish' })).json as RecipeRun;
    const done = await settled(started.id, ['succeeded', 'failed']);
    expect(done.state, done.error ?? '').toBe('succeeded');
    const painted = (await call(`/v1/jobs/${done.steps[0]!.result}`)).json;
    expect(painted.params).toMatchObject({ prompt: 'a paper lantern shaped like a fish', width: 768 });
    expect((await call('/v1/recipes/from-job/img_doesnotexist1')).status).toBe(404);
  }, 90_000);

  it('runs from an incoming webhook with the blank filled from the request, in the batch class', async () => {
    const recipe = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Webhook sticker' } })).json as Recipe;
    const made = await call('/api/webhooks', { name: 'Sticker hook', enabled: true, signature: null, action: { type: 'recipe', recipe_id: recipe.id, inputs: { input: 'a sticker of {{body.title}}' } } });
    expect(made.status, made.text).toBe(201);
    const url = (made.json.url ?? made.json.inbound_url ?? `/hooks/in/${made.json.token}`) as string;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    const hit = await server.call(path, { body: { title: 'a tiny whale' } });
    expect(hit.status, hit.text).toBe(202);
    const runId = hit.json.job_ids[0] as string;
    expect(runId).toMatch(/^run_/);
    const done = await settled(runId, ['succeeded', 'failed']);
    expect(done).toMatchObject({ state: 'succeeded', trigger: 'webhook', priority: 'batch', inputs: { input: 'a sticker of a tiny whale' } });
    // An unknown recipe is refused when the webhook is saved.
    expect((await call('/api/webhooks', { name: 'Nope', action: { type: 'recipe', recipe_id: 'rcp_doesnotexist00', inputs: {} } })).status).toBe(404);
  }, 60_000);

  it('runs as a scheduled task (no agent session), and as the run_recipe agent tool', async () => {
    const recipe = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Nightly sticker' } })).json as Recipe;
    // A schedule whose task names a recipe is accepted without a project to run in.
    const schedule = await call('/api/schedules', { name: 'Sticker at nine', trigger: { type: 'daily', times: ['09:00'] }, task: { prompt: 'Bake the nightly sticker', project: { mode: 'fresh' }, recipe: { id: recipe.id, inputs: { input: 'a sleepy owl' } } } });
    expect(schedule.status, schedule.text).toBe(201);
    expect((await call('/api/schedules', { name: 'Bad', trigger: { type: 'daily', times: ['09:00'] }, task: { prompt: 'x', project: { mode: 'fresh' }, recipe: { id: 'rcp_doesnotexist00' } } })).status).toBe(404);
    // Its executor starts the recipe as the schedule's owner and waits for it.
    const store = (server.schedules.service as unknown as { options: { store: { getSchedule(id: string): unknown } } }).options.store;
    const execute = createExecutor({ agents: () => null, store: store as never, label: () => 'now', pruneProjects: async () => undefined, recipes: () => server.recipes.service, ctx: server.app.ctx });
    const row = store.getSchedule(schedule.json.id) as { id: string };
    const outcome = await execute({ run: { id: 'run_test', scheduled_for: Date.now() / 1000 }, schedule: row, signal: new AbortController().signal, update: () => undefined } as never);
    expect(outcome.status, outcome.error ?? '').toBe('succeeded');
    expect(outcome.final_text).toMatch(/Recipe "Nightly sticker".*succeeded/);
    const last = server.recipes.service!.listRuns(principalFor(server.app.ctx, row as never), { recipeId: recipe.id })[0]!;
    expect(last).toMatchObject({ trigger: 'schedule', priority: 'batch', inputs: { input: 'a sleepy owl' } });

    // The agent tools: listed for allow-lists, and run with the session's credential.
    expect(server.agents.services!.sessions.toolNames()).toEqual(expect.arrayContaining(['run_recipe', 'list_recipes']));
    const principal = principalFor(server.app.ctx, row as never);
    const tools = agentToolHooks(server.app.ctx).build({ principal: () => principal, unattended: false });
    const tool = tools.find((t) => t.name === 'run_recipe')!;
    const ctx = { signal: new AbortController().signal, progress: () => undefined } as never;
    const result = await tool.execute({ recipe: 'nightly-sticker', input: 'a paper boat' }, ctx);
    expect(result.isError, result.content).toBeFalsy();
    expect(result.content).toMatch(/Paint \(image\): done, job img_/);
    expect((await tool.execute({ recipe: 'no-such-thing', input: 'x' }, ctx)).content).toMatch(/No recipe called "no-such-thing"/);
    const listed = await tools.find((t) => t.name === 'list_recipes')!.execute({}, ctx);
    expect(listed.content).toContain('Nightly sticker');
  }, 90_000);

  it('warms the next step\'s model while the step before it works', async () => {
    const recipe = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Warm sticker', steps: [...TWO_STEPS.steps, { id: 'sting', kind: 'sound', title: 'Sound', settings: { prompt: 'a happy sting for {{input}}' } }, { id: 'film', kind: 'video', title: 'Film', settings: { prompt: '{{input}} turning slowly', image: '{{steps.cutout.result}}' } }] } })).json as Recipe;
    // Unload what earlier tests left warm, so the hint has something to do.
    for (const model of ['image', 'cutout', 'video', 'sound']) server.pool.scheduler.unloadModel(model, 'test');
    await until(() => server.pool.scheduler.snapshot().replicas.filter((r) => ['cutout', 'video'].includes(r.model)).length === 0, 'the models to unload');
    const reasons: string[] = [];
    const loadedEarly: string[] = [];
    const off = server.recipes.service!.onChange((run) => {
      for (const step of run.steps) {
        if (step.waiting_reason) reasons.push(`${step.id}: ${step.waiting_reason}`);
        // The model of a step that has not started is already there (loading or ready).
        if (step.state === 'waiting' && server.pool.scheduler.snapshot().replicas.some((r) => r.model === (step.id === 'film' ? 'video' : step.id))) loadedEarly.push(step.id);
      }
    });
    const started = (await call(`/v1/recipes/${recipe.id}/runs`, { inputs: 'a kite' })).json as RecipeRun;
    const done = await settled(started.id, ['succeeded', 'failed']);
    off();
    expect(done.state, done.error ?? '').toBe('succeeded');
    expect(reasons).toContain('cutout: waiting for Paint · its model is warming up');
    expect(reasons.some((r) => r.startsWith('film: waiting for Cut out'))).toBe(true);
    // Sound does not depend on Paint: it started at once, beside it.
    expect(done.steps.find((s) => s.id === 'sting')!.started_at! - done.steps.find((s) => s.id === 'paint')!.started_at!).toBeLessThan(0.5);
    expect(loadedEarly).toContain('cutout');
  }, 90_000);

  it('picks a run up after a restart', async () => {
    const recipe = (await call('/v1/recipes', { recipe: { ...TWO_STEPS, name: 'Restart sticker' } })).json as Recipe;
    const started = (await call(`/v1/recipes/${recipe.id}/runs`, { inputs: 'a lighthouse' })).json as RecipeRun;
    await server.stopApp();
    await server.restartApp();
    const done = await settled(started.id, ['succeeded', 'failed']);
    expect(done.state, done.error ?? '').toBe('succeeded');
    expect(done.steps.every((s) => s.state === 'done')).toBe(true);
  }, 90_000);
});
