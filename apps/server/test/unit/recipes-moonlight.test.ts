/** The pure parts of Recipes and Moonlight Shift: the recipe format, placeholders, lineage drafts, the night window. */
import { describe, expect, it } from 'vitest';
import {
  RecipeSchema, aboutGpuTime, fillRecipeSettings, formatGpuTime, guessWish, moonlightNight, nextMoonlightStart, recipeIssues, recipePlaceholders, recipeResultRef, recipeStepDeps, resolveRecipeInputs,
  type RecipeDoc, type RecipeLineageStep,
} from '@moonpie/shared';
import { BUILTIN_RECIPES } from '../../src/recipes/builtin.js';
import { draftFromLineage } from '../../src/recipes/lineage.js';
import { parseRecipe } from '../../src/recipes/service.js';
import { TEXT_TO_3D, unitFor } from '../../src/moonlight/plan.js';

const toy = BUILTIN_RECIPES.find((entry) => entry.id === 'builtin_desk_toy')!.recipe;

describe('the recipe format', () => {
  it('the built-in examples and Moonlight\'s own recipe are valid', () => {
    for (const entry of BUILTIN_RECIPES) expect(recipeIssues(entry.recipe), entry.id).toEqual([]);
    expect(recipeIssues(TEXT_TO_3D)).toEqual([]);
    expect(RecipeSchema.safeParse(TEXT_TO_3D).success).toBe(true);
  });

  it('finds placeholders and what each step waits for', () => {
    expect(recipePlaceholders({ a: '{{input}} and {{ steps.write.prompt }}', b: ['{{steps.paint.result}}'], c: 3 })).toEqual(['input', 'steps.write.prompt', 'steps.paint.result']);
    const deps = Object.fromEntries(toy.steps.map((step) => [step.id, recipeStepDeps(step)]));
    expect(deps).toEqual({ write: [], paint: ['write'], cutout: ['paint'], model: ['cutout'], speak: ['write'], pack: [] });
    expect(recipeResultRef('{{steps.paint.result}}')).toBe('paint');
    expect(recipeResultRef(' {{ steps.paint.result }} ')).toBe('paint');
    expect(recipeResultRef('from {{steps.paint.result}}')).toBeNull();
    expect(recipeResultRef('{{steps.write.prompt}}')).toBeNull();
  });

  it('says in words what cannot run', () => {
    const doc = (steps: unknown[], blanks: unknown[] = [{ name: 'input', label: 'X' }]): RecipeDoc => ({ format: 'moonpie-recipe', version: 1, name: 'T', description: '', blanks, steps } as RecipeDoc);
    expect(recipeIssues(doc([{ id: 'a', kind: 'image', settings: { prompt: '{{input}}' } }], []))).toEqual(['step "a" uses {{input}} but the recipe has no blank']);
    expect(recipeIssues(doc([{ id: 'a', kind: 'image', settings: { prompt: '{{inputs.colour}}' } }]))[0]).toMatch(/uses the blank "colour", which the recipe does not have/);
    expect(recipeIssues(doc([{ id: 'c', kind: 'cutout', settings: {} }]))[0]).toMatch(/needs `image` set to the result of an earlier step/);
    expect(recipeIssues(doc([{ id: 'w', kind: 'llm', settings: { instruction: 'x', fields: { prompt: 'p' } } }, { id: 'c', kind: 'cutout', settings: { image: '{{steps.w.result}}' } }]))[0]).toMatch(/a Write step makes no file/);
    expect(recipeIssues(doc([{ id: 'w', kind: 'llm', settings: { instruction: 'x', fields: { prompt: 'p' } } }, { id: 'p', kind: 'image', settings: { prompt: '{{steps.w.title}}' } }]))[0]).toMatch(/writes no field "title"/);
    expect(recipeIssues(doc([{ id: 'w', kind: 'llm', settings: { fields: {} } }]))).toEqual(['the Write step "w" needs an instruction', 'the Write step "w" needs at least one field to write']);
    expect(recipeIssues(doc([{ id: 'a', kind: 'image', settings: { prompt: 'x' } }, { id: 'a', kind: 'image', settings: { prompt: 'y' } }]))).toContain('two steps have the id "a"');
    expect(recipeIssues(doc([{ id: 'a', kind: 'image', settings: { prompt: '{{body.title}}' } }]))[0]).toMatch(/means nothing/);
    expect(recipeIssues(doc([{ id: 's', kind: 'speech', settings: { input: 'hi' }, pick: true }]))[0]).toMatch(/nothing to pick from/);
    // The same through the server's parser: a 422 that names the trouble.
    expect(() => parseRecipe({ name: 'Bad', steps: [] })).toThrow(/at least one step/);
    expect(() => parseRecipe('{"name":')).toThrow(/not JSON/);
    expect(() => parseRecipe({ recipe: { name: 'Wrapped', steps: [{ id: 'a', kind: 'image', settings: { prompt: 'x' } }] } })).not.toThrow();
    expect(() => parseRecipe({ name: 'Big', steps: [{ id: 'a', kind: 'image', settings: { prompt: 'x'.repeat(70_000) } }] })).toThrow(/at most 64 KB/);
  });

  it('fills blanks and written fields, and leaves result references for the runner', () => {
    const scope = { inputs: { input: 'a tin robot' }, steps: { write: { fields: { prompt: 'A robot, front view' } }, paint: { result: 'img_1' } } };
    expect(fillRecipeSettings({ prompt: '{{steps.write.prompt}} of {{input}}', image: '{{steps.paint.result}}', n: 4, nested: { name: '{{inputs.input}} ({{steps.paint.result}})' }, missing: '[{{steps.none.x}}]' }, scope, toy.blanks)).toEqual({
      prompt: 'A robot, front view of a tin robot', image: '{{steps.paint.result}}', n: 4, nested: { name: 'a tin robot (img_1)' }, missing: '[]',
    });
    expect(resolveRecipeInputs(toy, '  a fox  ')).toEqual({ input: 'a fox' });
    expect(resolveRecipeInputs(toy, { input: 'a fox', extra: 'ignored' })).toEqual({ input: 'a fox' });
    expect(() => resolveRecipeInputs(toy, {})).toThrow('fill in "The toy"');
    expect(() => resolveRecipeInputs(toy, 'x'.repeat(2001))).toThrow(/longer than 2000/);
    expect(resolveRecipeInputs({ blanks: [{ name: 'input', label: 'X', example: '', default: 'a pear' }] }, undefined)).toEqual({ input: 'a pear' });
  });
});

describe('"How this was made" as a recipe draft', () => {
  const job = (kind: string, params: Record<string, unknown>, title = kind): RecipeLineageStep => ({ job_id: `${kind}_1`, kind, model: kind, title, prompt: typeof params.prompt === 'string' ? params.prompt : null, params, parent_id: null, created_at: 0 });

  it('turns the first prompt into the blank and feeds each step from the one before', () => {
    const made = draftFromLineage([job('image', { prompt: 'a brass owl', width: 768, height: 768, seed: 7, references: 0 }), job('cutout', { prompt: 'a brass owl' }), job('3d', { engine: 'trellis2', resolution: '1024_cascade', seed: 42, inputs: 1 })], 'Owl recipe');
    expect(made.notes).toEqual([]);
    expect(recipeIssues(made.draft)).toEqual([]);
    expect(made.draft.blanks).toEqual([{ name: 'input', label: 'The blank', example: 'a brass owl' }]);
    expect(made.draft.steps).toEqual([
      { id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{input}}', width: 768, height: 768 } },
      { id: 'cutout', kind: 'cutout', title: 'Cut out', settings: { image: '{{steps.paint.result}}' } },
      { id: 'model', kind: '3d', title: '3D', settings: { engine: 'trellis2', resolution: '1024_cascade', image: '{{steps.cutout.result}}' } },
      { id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } },
    ]);
  });

  it('paints a picture when the chain started from an upload, and leaves out what a recipe cannot run', () => {
    const made = draftFromLineage([job('3d', { engine: 'trellis2', inputs: 1 }, 'Chair'), job('avatar', {}, 'Talking head')], 'Chair recipe');
    expect(made.notes).toHaveLength(2);
    expect(made.notes[0]).toMatch(/uploaded picture/);
    expect(made.notes[1]).toMatch(/avatar job, which a recipe cannot run/);
    expect(made.draft.steps.map((step) => step.kind)).toEqual(['image', '3d', 'assemble']);
    expect(recipeIssues(made.draft)).toEqual([]);
    // One job with a prompt: one step and one blank, nothing to pack.
    const single = draftFromLineage([job('sound', { prompt: 'rain on a tin roof', seconds: 6, seed: 3 })], 'Rain');
    expect(single.draft.steps).toEqual([{ id: 'sound', kind: 'sound', title: 'Sound', settings: { prompt: '{{input}}', seconds: 6 } }]);
    // A voice job becomes a Speak step with its line as the blank.
    expect(draftFromLineage([job('voice', { input: 'Good morning', voice: 'af_heart' })], 'Line').draft.steps[0]).toMatchObject({ kind: 'speech', settings: { input: '{{input}}', voice: 'af_heart' } });
  });
});

describe('Moonlight Shift, the pure parts', () => {
  const cfg = { start: '01:00', end: '06:00', timezone: 'UTC', days: [0, 1, 2, 3, 4, 5, 6] };
  const utc = (day: number, hour: number, minute = 0): number => Date.UTC(2026, 11, day, hour, minute);

  it('knows when the night is', () => {
    expect(moonlightNight(cfg, utc(2, 0, 59))).toEqual({ open: false, night: '2026-12-02' });
    expect(moonlightNight(cfg, utc(2, 1, 0))).toEqual({ open: true, night: '2026-12-02' });
    expect(moonlightNight(cfg, utc(2, 5, 59)).open).toBe(true);
    expect(moonlightNight(cfg, utc(2, 6, 0)).open).toBe(false);
    // A window over midnight: the morning part belongs to the night before.
    const late = { ...cfg, start: '22:00', end: '05:00' };
    expect(moonlightNight(late, utc(2, 23, 0))).toEqual({ open: true, night: '2026-12-02' });
    expect(moonlightNight(late, utc(3, 4, 0))).toEqual({ open: true, night: '2026-12-02' });
    expect(moonlightNight(late, utc(3, 12, 0))).toEqual({ open: false, night: '2026-12-03' });
    // Only on some days (2 December 2026 is a Wednesday = 3).
    const weekend = { ...late, days: [5, 6] };
    expect(moonlightNight(weekend, utc(2, 23, 0)).open).toBe(false);
    expect(moonlightNight(weekend, utc(4, 23, 0)).open).toBe(true);
    expect(moonlightNight(weekend, utc(5, 3, 0)).open).toBe(true);
    expect(moonlightNight({ ...cfg, timezone: 'America/Chicago' }, utc(2, 8, 0))).toEqual({ open: true, night: '2026-12-02' });
    expect(nextMoonlightStart(cfg, utc(2, 15))).toBe(utc(3, 1));
    expect(nextMoonlightStart(cfg, utc(2, 3))).toBe(utc(3, 1));
    expect(nextMoonlightStart(weekend, utc(2, 15))).toBe(utc(4, 22));
    expect(nextMoonlightStart({ ...cfg, start: '03:00', end: '03:00' }, utc(2, 15))).toBeNull();
  });

  it('guesses what a wish in words asks for', () => {
    expect(guessWish('20 logo ideas for the bakery')).toEqual({ kind: 'image', count: 20, subject: 'logo ideas for the bakery', from_starred: false });
    expect(guessWish('Six lo-fi songs for the shop')).toMatchObject({ kind: 'music', count: 6, subject: 'lo-fi songs for the shop' });
    expect(guessWish('3D versions of my starred robots')).toMatchObject({ kind: '3d', from_starred: true, count: 1 });
    expect(guessWish('a dozen sound effects of doors')).toMatchObject({ kind: 'sound', count: 1 });
    expect(guessWish('three short videos of a paper boat')).toMatchObject({ kind: 'video', count: 3 });
    expect(guessWish('a cosy reading nook')).toMatchObject({ kind: 'image', count: 1, subject: 'cosy reading nook' });
    expect(guessWish('posters for the school play')).toMatchObject({ kind: 'image', count: 4 });
  });

  it('makes the request of each kind, and says times in words', () => {
    expect(unitFor('image', 'a wheat sheaf', '6 logos', 'logos 1')).toEqual({ t: 'job', kind: 'image', body: { prompt: 'a wheat sheaf', seed: null, name: 'logos 1' } });
    expect(unitFor('music', 'warm lo-fi', 'six lo-fi songs', 'songs 1')).toMatchObject({ kind: 'music', body: { instrumental: true } });
    expect(unitFor('music', 'folk ballad', 'a song about the sea', 'song 1')).toMatchObject({ body: { instrumental: false } });
    expect(unitFor('3d', 'a toy robot', '3d models of toy robots', 'x')).toMatchObject({ t: 'recipe', recipe_id: null, inputs: { input: 'a toy robot' } });
    expect([formatGpuTime(20), formatGpuTime(720), formatGpuTime(3600), formatGpuTime(9300)]).toEqual(['under a minute', '12 min', '1 h', '2 h 35 min']);
    expect([aboutGpuTime(20), aboutGpuTime(720)]).toEqual(['under a minute', 'about 12 min']);
  });
});
