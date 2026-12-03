/**
 * Recipes and Moonlight Shift in the web UI: the editor's pure parts, the moon button's flag, the hub entries, and
 * the mock routes driven through the real client (what `npm run dev:mock` and the explainer screenshots show).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recipeIssues } from '@moonpie/shared';
import type { RecipeDoc } from '@moonpie/shared';
import { installMock, routeNeed } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { moonlightApi, tonight, wishLabel } from '../../src/pages/workflows/moonlight-shift/api';
import moonlightEntry from '../../src/pages/workflows/moonlight-shift/workflow';
import { recipeSlug, recipesApi } from '../../src/pages/workflows/recipes/api';
import { emptyRecipe, newStep, pictureBefore, renameStep, sourceOf, stepLine, withSetting } from '../../src/pages/workflows/recipes/model';
import recipesEntry from '../../src/pages/workflows/recipes/workflow';

describe('the recipe editor, pure parts', () => {
  it('starts from a recipe that can be saved once it has a name', () => {
    const doc = emptyRecipe();
    expect(recipeIssues(doc)).toEqual([]);
    expect(doc.steps.map((s) => s.kind)).toEqual(['image']);
  });

  it('wires a new step to what is already there', () => {
    let doc: RecipeDoc = emptyRecipe();
    for (const kind of ['cutout', '3d', 'speech', 'image', 'video', 'assemble'] as const) doc = { ...doc, steps: [...doc.steps, newStep(kind, doc.steps)] };
    expect(doc.steps.map((s) => s.id)).toEqual(['paint', 'cutout', 'model', 'speak', 'paint_2', 'film', 'pack']);
    expect(doc.steps[1]!.settings).toEqual({ image: '{{steps.paint.result}}' });
    // 3D takes the nearest picture before it: the cut-out.
    expect(sourceOf(doc.steps[2]!)).toBe('cutout');
    expect(sourceOf(doc.steps[5]!)).toBe('paint_2');
    expect(pictureBefore(doc.steps, 1)?.id).toBe('paint');
    expect(pictureBefore(doc.steps, 0)).toBeNull();
    expect(recipeIssues(doc)).toEqual([]);
    // A Write step added to an empty list, and a 3D step with no picture before it (the editor then says so).
    expect(newStep('llm', []).settings).toMatchObject({ fields: { prompt: expect.any(String) } });
    expect(recipeIssues({ ...emptyRecipe(), steps: [newStep('3d', [])] })[0]).toMatch(/needs `image` set to the result of an earlier step/);
  });

  it('renames a step everywhere and edits one setting', () => {
    let doc: RecipeDoc = emptyRecipe();
    doc = { ...doc, steps: [...doc.steps, newStep('cutout', doc.steps)] };
    const renamed = renameStep(doc, 'paint', 'poster');
    expect(renamed.steps.map((s) => s.id)).toEqual(['poster', 'cutout']);
    expect(renamed.steps[1]!.settings.image).toBe('{{steps.poster.result}}');
    expect(withSetting(doc.steps[0]!, 'width', 768).settings).toEqual({ prompt: '{{input}}', width: 768 });
    expect(withSetting(doc.steps[0]!, 'prompt', '').settings).toEqual({});
  });

  it('says what a run tile is doing', () => {
    const step = { id: 'model', kind: '3d' as const, title: '3D', state: 'waiting' as const, job_ids: [], result: null, fields: null, waiting_reason: 'waiting for Cut out · its model is warming up', error: null, started_at: null, finished_at: null };
    expect(stepLine(step)).toBe('waiting for Cut out · its model is warming up');
    expect(stepLine({ ...step, state: 'awaiting_pick' })).toBe('choose one');
    expect(stepLine({ ...step, state: 'failed', error: 'prompt must be at least 2 characters' })).toBe('prompt must be at least 2 characters');
    expect(recipeSlug('Desk toy from one line!')).toBe('desk-toy-from-one-line');
  });
});

describe('the moon button and the hub entries', () => {
  it('turns exactly the next submit into a wish', () => {
    expect(tonight.take()).toBe(false);
    tonight.arm();
    expect(tonight.take()).toBe(true);
    expect(tonight.take()).toBe(false);
    tonight.arm();
    tonight.disarm();
    expect(tonight.take()).toBe(false);
    expect(wishLabel('image', { prompt: '  a  lighthouse\nat dusk ', variations: 4 })).toBe('4 × Picture: a lighthouse at dusk');
    expect(wishLabel('3d', { image_base64: 'AAAA' })).toBe('3D model');
    expect(wishLabel('music', { name: 'Flour Dust', prompt: 'lo-fi' })).toBe('Song: Flour Dust');
  });

  it('are in the Automate group with their explainers', () => {
    expect(recipesEntry).toMatchObject({ slug: 'recipes', group: 'Automate', scope: 'images', explainer: '/explainers/recipes.mp4', poster: '/explainers/recipes.jpg' });
    expect(moonlightEntry).toMatchObject({ slug: 'moonlight-shift', group: 'Automate', scope: 'images', explainer: '/explainers/moonlight-shift.mp4', poster: '/explainers/moonlight-shift.jpg' });
  });
});

describe('the mock routes, through the real client', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('need a generator scope; the night-shift settings need admin', () => {
    expect(routeNeed('GET', '/v1/recipes')).toEqual(['images', '3d', 'sound', 'video', 'voice']);
    expect(routeNeed('POST', '/v1/recipe-runs/run_x/steps/paint/pick')).toEqual(['images', '3d', 'sound', 'video', 'voice']);
    expect(routeNeed('GET', '/v1/moonlight/tray')).toEqual(['images', '3d', 'sound', 'video', 'voice']);
    for (const path of ['/v1/moonlight/settings', '/v1/moonlight/run-now', '/v1/moonlight/stop']) expect(routeNeed('POST', path), path).toBe('admin');
  });

  it('recipes: list, save, export, import, bake, pick and "How this was made"', async () => {
    const { recipes } = await recipesApi.list();
    expect(recipes.map((r) => r.recipe.name)).toEqual(['Poster and jingle', 'Desk toy from one line']);
    const toy = recipes.find((r) => r.builtin)!;
    expect(toy.runs).toBe(1);

    const saved = await recipesApi.create({ ...emptyRecipe(), name: 'Sticker' });
    expect(saved).toMatchObject({ mine: true, shared: false, recipe: { name: 'Sticker' } });
    const file = await recipesApi.exportDoc(saved.id);
    expect(file).toMatchObject({ format: 'moonpie-recipe', name: 'Sticker' });
    const copy = await recipesApi.importFile({ ...file, name: 'Sticker (imported)' });
    expect(copy.id).not.toBe(saved.id);
    await expect(recipesApi.importFile({ name: 'Broken', steps: [] })).rejects.toThrow(/cannot be used/);
    await expect(recipesApi.update(toy.id, { recipe: file })).rejects.toThrow(/built-in example/);
    expect(await recipesApi.remove(copy.id)).toMatchObject({ deleted: true });

    // A new run starts with Write; the steps behind it say what they wait for.
    const run = await recipesApi.bake(toy.id, { input: 'a clockwork owl' });
    expect(run).toMatchObject({ state: 'running', trigger: 'web', inputs: { input: 'a clockwork owl' } });
    expect(run.steps.map((s) => s.state)).toEqual(['running', 'waiting', 'waiting', 'waiting', 'waiting', 'waiting']);
    expect(run.steps[1]!.waiting_reason).toBe('waiting for Write · its model is warming up');
    await expect(recipesApi.bake(toy.id, {})).rejects.toThrow(/fill in "The toy"/);
    expect((await recipesApi.cancel(run.id)).state).toBe('cancelled');

    // The seeded finished run: swapping the pick sends the steps after Paint round again, Speak keeps its result.
    const done = (await recipesApi.runs(toy.id)).runs.find((r) => r.state === 'succeeded')!;
    const paint = done.steps.find((s) => s.id === 'paint')!;
    expect(paint.job_ids.length).toBeGreaterThan(1);
    const other = paint.job_ids.find((id) => id !== paint.result)!;
    const swapped = await recipesApi.pick(done.id, 'paint', other);
    expect(swapped.state).toBe('running');
    expect(swapped.steps.find((s) => s.id === 'paint')).toMatchObject({ state: 'done', result: other });
    expect(swapped.steps.find((s) => s.id === 'cutout')!.state).toBe('running');
    expect(swapped.steps.find((s) => s.id === 'speak')!.state).toBe('done');

    // "How this was made" for the seeded cut-out: the picture before it, and a draft with its prompt as the blank.
    const how = await recipesApi.fromJob(done.steps.find((s) => s.id === 'cutout')!.job_ids[0] ?? '');
    expect(how.chain.length).toBeGreaterThanOrEqual(1);
    expect(recipeIssues(how.draft)).toEqual([]);
    expect(how.draft.blanks[0]!.example.length).toBeGreaterThan(3);
  });

  it('Moonlight Shift: the list with estimates, the tray, keep and toss, the settings', async () => {
    const status = await moonlightApi.status();
    expect(status).toMatchObject({ enabled: true, can_configure: true, shift: { state: 'idle' }, window: { start: '01:00', end: '06:00' } });
    expect(status.wishes.map((w) => w.text)).toEqual(['20 logo ideas for the bakery', 'Six lo-fi songs for the shop', '3D versions of my 5 starred robots']);
    expect(status.total.jobs).toBe(31);
    expect(await moonlightApi.estimate({ text: 'eight tiny pixel-art potions' })).toMatchObject({ jobs: 8, basis: 'default' });

    const wish = await moonlightApi.addWish({ text: wishLabel('image', { prompt: 'a lighthouse', variations: 2 }), request: { type: 'job', kind: 'image', body: { prompt: 'a lighthouse', variations: 2 } } });
    expect(wish).toMatchObject({ source: 'studio', request: { type: 'job', kind: 'image' }, estimate: { jobs: 2 } });
    expect((await moonlightApi.status()).wishes).toHaveLength(4);
    await moonlightApi.removeWish(wish.id);

    const { nights } = await moonlightApi.tray();
    const night = nights[0]!;
    expect(night.counts.total).toBe(night.items.length);
    expect(night.counts.top_picks).toBeGreaterThanOrEqual(2);
    const plain = night.items.filter((i) => !i.top_pick);
    expect(await moonlightApi.verdict([{ job_id: plain[0]!.job_id, verdict: 'keep' }, { job_id: plain[1]!.job_id, verdict: 'toss' }])).toEqual({ kept: 1, tossed: 1 });
    const finished = await moonlightApi.finish(night.night);
    expect(finished.kept).toBe(night.counts.top_picks + 1);
    const after = (await moonlightApi.tray()).nights[0]!;
    expect(after.items.every((i) => i.verdict === 'kept')).toBe(true);
    expect(after.expires_at).toBeNull();

    expect((await moonlightApi.setSurprise(true)).surprise_me).toBe(true);
    expect((await moonlightApi.saveSettings({ start: '23:30', max_gpu_hours: 6 })).start).toBe('23:30');
    expect((await moonlightApi.status()).window.start).toBe('23:30');
    await expect(moonlightApi.saveSettings({ start: '25:00' })).rejects.toThrow(/moonlight\.start/);
  });
});
