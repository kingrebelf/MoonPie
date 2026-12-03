/**
 * Mock recipes (`/v1/recipes*`, `/v1/recipe-runs*`), answering as `apps/server/src/recipes/routes.ts` does. Steps make
 * real mock jobs through the mock's own create routes, so the tiles show the same stand-in pictures, sounds and models
 * as the Studio. A run advances whenever it is read (the page polls), like the jobs it is made of.
 */
import { RECIPE_KIND_LABEL, RECIPE_ROUTES, RecipeSchema, fillRecipeSettings, llmFields, recipeResultRef, recipeStepDeps, resolveRecipeInputs } from '../types';
import type { JobView, Recipe, RecipeDoc, RecipeFromJob, RecipeLineageStep, RecipeRun, RecipeRunStep, RecipeStep, RecipeTrigger } from '../types';
import { err, json, notFound } from './router';
import type { Ctx, Router } from './router';
import { mockState } from './state';

const DESK_TOY: RecipeDoc = RecipeSchema.parse({
  name: 'Desk toy from one line',
  description: 'One line becomes a painted character, a cut-out, a 3D model and a spoken greeting, packed into one collection.',
  blanks: [{ name: 'input', label: 'The toy', example: 'a tin robot gardener with a tiny watering can' }],
  steps: [
    { id: 'write', kind: 'llm', title: 'Write', settings: { instruction: 'A small desk toy: {{input}}. Write a picture prompt and a one-line greeting.', fields: { prompt: 'The picture prompt, one sentence', greeting: 'A friendly greeting of at most 20 words' } } },
    { id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{steps.write.prompt}}', width: 1024, height: 1024, variations: 4, name: '{{input}}' }, pick: true },
    { id: 'cutout', kind: 'cutout', title: 'Cut out', settings: { image: '{{steps.paint.result}}' } },
    { id: 'model', kind: '3d', title: '3D', settings: { image: '{{steps.cutout.result}}', name: '{{input}}' } },
    { id: 'speak', kind: 'speech', title: 'Speak', settings: { input: '{{steps.write.greeting}}', voice: 'af_heart' } },
    { id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } },
  ],
});
const POSTER: RecipeDoc = RecipeSchema.parse({
  name: 'Poster and jingle',
  description: 'A poster picture and a short jingle for the same idea, made side by side.',
  blanks: [{ name: 'input', label: 'What it is for', example: 'the Saturday farmers market by the river' }],
  steps: [
    { id: 'poster', kind: 'image', title: 'Paint', settings: { prompt: 'poster art for {{input}}, no text', width: 832, height: 1216, variations: 2 }, pick: true },
    { id: 'jingle', kind: 'sound', title: 'Sound', settings: { prompt: 'a short bright jingle for {{input}}', seconds: 8 } },
    { id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } },
  ],
});

interface StoredRecipe { id: string; owner: string; shared: boolean; builtin: boolean; doc: RecipeDoc; created_at: number; updated_at: number }
interface StoredRun extends RecipeRun { llmDone: Record<string, number> }

/** The mock's recipes and runs. Exported for tests. */
export const recipesMock: { recipes: StoredRecipe[]; runs: StoredRun[]; seeded: boolean; seq: number } = { recipes: [], runs: [], seeded: false, seq: 0 };

const id = (prefix: string): string => `${prefix}_mock${(++recipesMock.seq).toString(36).padStart(12, '0')}`;
const nowS = (): number => Date.now() / 1000;
const me = (): string => `user:${mockState.user?.id ?? 'owner'}`;
const emptyStep = (step: RecipeStep): RecipeRunStep => ({ id: step.id, kind: step.kind, title: step.title || RECIPE_KIND_LABEL[step.kind], state: 'waiting', job_ids: [], result: null, fields: null, waiting_reason: null, error: null, started_at: null, finished_at: null });

export function registerRecipes(router: Router): void {
  const internal = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await router.handle(method, new URL(path, 'http://mock.local'), new Headers(), body === undefined ? null : JSON.stringify(body), null);
    return { status: res.status, data: (await res.json().catch(() => ({}))) as T };
  };
  const job = async (jobId: string): Promise<JobView | null> => {
    const answer = await internal<JobView>('GET', `/v1/jobs/${jobId}`);
    return answer.status === 200 ? answer.data : null;
  };

  const seed = async (): Promise<void> => {
    if (recipesMock.seeded) return;
    recipesMock.seeded = true;
    const t = nowS();
    recipesMock.recipes.push(
      { id: 'builtin_desk_toy', owner: 'system', shared: true, builtin: true, doc: DESK_TOY, created_at: 0, updated_at: 0 },
      { id: 'rcp_mockposter0001', owner: me(), shared: false, builtin: false, doc: POSTER, created_at: t - 5 * 86400, updated_at: t - 86400 },
    );
    // One finished run of the desk toy, from the seeded tin robot and its family.
    const all = (await internal<{ jobs: JobView[] }>('GET', '/v1/jobs?limit=200')).data.jobs ?? [];
    const done = all.filter((j) => j.state === 'succeeded');
    const robot = done.find((j) => j.kind === 'image' && /robot/i.test(String(j.name ?? j.params['prompt'] ?? '')));
    const cut = robot ? done.find((j) => j.kind === 'cutout' && j.parent_id === robot.id) : undefined;
    const model = done.find((j) => j.kind === '3d');
    const voice = done.find((j) => j.kind === 'voice');
    if (!robot || !cut || !model) return;
    const others = done.filter((j) => j.kind === 'image' && j.id !== robot.id).slice(0, 3).map((j) => j.id);
    const stepOf = (stepId: string, patch: Partial<RecipeRunStep>): RecipeRunStep => ({ ...emptyStep(DESK_TOY.steps.find((s) => s.id === stepId) as RecipeStep), state: 'done', started_at: t - 3700, finished_at: t - 3600, ...patch });
    recipesMock.runs.push({
      id: 'run_mockdesktoy0001', recipe_id: 'builtin_desk_toy', recipe_name: DESK_TOY.name, state: 'succeeded', trigger: 'web', inputs: { input: 'a tin robot gardener with a tiny watering can' }, priority: 'interactive',
      error: null, created_at: t - 3700, finished_at: t - 3500, recipe: DESK_TOY, llmDone: {},
      steps: [
        stepOf('write', { fields: { prompt: 'Friendly tin robot gardener, front view, soft studio light, plain background', greeting: 'Hello! Shall we water the ferns today?' } }),
        stepOf('paint', { job_ids: [robot.id, ...others], result: robot.id }),
        stepOf('cutout', { job_ids: [cut.id], result: cut.id }),
        stepOf('model', { job_ids: [model.id], result: model.id }),
        stepOf('speak', voice ? { job_ids: [voice.id], result: voice.id } : {}),
        stepOf('pack', {}),
      ],
    });
  };

  const view = (r: StoredRecipe): Recipe => {
    const runs = recipesMock.runs.filter((run) => run.recipe_id === r.id);
    return {
      id: r.id, owner: r.owner, owner_name: r.builtin ? 'Moon-Pie' : (mockState.user?.username ?? 'owner'), shared: r.shared, mine: r.owner === me(), runs: runs.length,
      last_run_at: runs.reduce<number | null>((max, run) => (max === null || run.created_at > max ? run.created_at : max), null), created_at: r.created_at, updated_at: r.updated_at, ...(r.builtin ? { builtin: true } : {}), recipe: r.doc,
    };
  };
  const find = (ctx: Ctx): StoredRecipe | Response => recipesMock.recipes.find((r) => r.id === ctx.params['id']) ?? notFound('Unknown recipe');
  const parse = (input: unknown): RecipeDoc | Response => {
    const raw = input && typeof input === 'object' && 'recipe' in input && !('steps' in input) ? (input as { recipe: unknown }).recipe : input;
    const parsed = RecipeSchema.safeParse(raw);
    if (!parsed.success) return err(422, 'invalid_request', `This recipe cannot be used: ${parsed.error.issues.slice(0, 3).map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ')}`, undefined, 'recipe');
    return parsed.data;
  };
  const runView = (run: StoredRun): RecipeRun => {
    const { llmDone: _llm, ...rest } = run;
    return rest;
  };

  /** What the mock's language model "writes" for a field. */
  const written = (field: string, what: string, input: string): string =>
    /greet|line|say|speak/i.test(field + what) ? `Hello! I am ${input.replace(/^an? /i, 'your ')}. Shall we get to work?`
    : /music|jingle|style/i.test(field + what) ? `Bright, warm, hand claps and ukulele, 110 bpm, for ${input}`
    : `${input.charAt(0).toUpperCase()}${input.slice(1)}, the whole subject, front three-quarter view, soft studio light, plain light background`;

  const start = async (run: StoredRun, doc: RecipeStep, step: RecipeRunStep): Promise<void> => {
    const scope = { inputs: run.inputs, steps: Object.fromEntries(run.steps.filter((s) => s.state === 'done').map((s) => [s.id, { fields: s.fields ?? {}, result: s.result }])) };
    const filled = fillRecipeSettings(doc.settings, scope, run.recipe.blanks);
    const source = (value: unknown): string | null => {
      const ref = recipeResultRef(value);
      return ref ? (run.steps.find((s) => s.id === ref)?.result ?? null) : null;
    };
    Object.assign(step, { state: 'running', started_at: nowS(), waiting_reason: null, error: null });
    const fail = (message: string): void => void Object.assign(step, { state: 'failed', error: message, finished_at: nowS() });
    const made = (answer: { status: number; data: { ids?: string[]; id?: string; job_id?: string; error?: { message?: string } } }): void => {
      if (answer.status >= 400) return fail(answer.data.error?.message ?? 'the step could not start');
      step.job_ids = answer.data.ids ?? [answer.data.job_id ?? answer.data.id ?? ''].filter(Boolean);
    };
    const name = typeof filled['name'] === 'string' ? filled['name'].slice(0, 80) : undefined;
    switch (doc.kind) {
      case 'llm':
        run.llmDone[step.id] = nowS() + 2.5;
        return;
      case 'assemble': {
        const ids = run.steps.flatMap((s) => (s.result ? [s.result] : []));
        const wanted = (typeof filled['collection'] === 'string' && filled['collection'].trim() ? filled['collection'] : run.recipe.name).slice(0, 54);
        let answer = await internal<{ id?: string }>('POST', '/v1/collections', { name: wanted, color: 'amber', icon: 'sparkles', ids });
        if (answer.status === 409) answer = await internal<{ id?: string }>('POST', '/v1/collections', { name: `${wanted} (${run.id.slice(-3)})`.slice(0, 60), color: 'amber', icon: 'sparkles', ids });
        Object.assign(step, { state: 'done', finished_at: nowS(), collection_id: answer.data.id ?? null });
        return;
      }
      case 'image':
        return made(await internal('POST', '/v1/images/generations', { ...filled, seed: null, name }));
      case 'cutout': {
        const from = source(filled['image']);
        return from ? made(await internal('POST', '/v1/images/cutout', { image_id: from })) : fail('Cut out needs the result of an earlier step');
      }
      case '3d': {
        const from = source(filled['image']);
        return from ? made(await internal('POST', `/v1/images/${from}/to-3d`, { remove_background: false, ...(name ? { name } : {}) })) : fail('3D needs the result of an earlier step');
      }
      case 'speech':
        return made(await internal('POST', '/v1/audio/narrations', { input: String(filled['input'] ?? ''), voice: filled['voice'] ?? 'af_heart', response_format: 'wav' }));
      case 'video':
        return made(await internal('POST', '/v1/videos', { prompt: String(filled['prompt'] ?? ''), name }));
      default:
        // Music has no stand-in of its own in the mock: a sound job plays its part.
        return made(await internal('POST', '/v1/sounds', { prompt: String(filled['prompt'] ?? 'music').slice(0, 600), seconds: Math.min(Number(filled['seconds']) || 8, 30), name }));
    }
  };

  /** Move a run on: settle steps whose jobs ended, start the ones whose inputs are ready. */
  const advance = async (run: StoredRun): Promise<void> => {
    if (run.state === 'cancelled' || run.state === 'succeeded') return;
    for (const step of run.steps) {
      if (step.state !== 'running') continue;
      const doc = run.recipe.steps.find((s) => s.id === step.id) as RecipeStep;
      if (doc.kind === 'llm') {
        if (nowS() >= (run.llmDone[step.id] ?? 0)) {
          const input = Object.values(run.inputs)[0] ?? run.recipe.name;
          Object.assign(step, { state: 'done', finished_at: nowS(), fields: Object.fromEntries(Object.entries(llmFields(doc)).map(([field, what]) => [field, written(field, what, input)])) });
        }
        continue;
      }
      if (step.job_ids.length === 0) continue;
      const jobs = await Promise.all(step.job_ids.map(job));
      if (jobs.some((j) => j && !['succeeded', 'failed', 'cancelled'].includes(j.state))) continue;
      const good = jobs.filter((j): j is JobView => j?.state === 'succeeded');
      if (good.length === 0) Object.assign(step, { state: 'failed', error: jobs.find((j) => j?.error)?.error?.message ?? 'its job did not finish', finished_at: nowS() });
      else if (doc.pick && good.length > 1 && run.trigger === 'web') Object.assign(step, { state: 'awaiting_pick', waiting_reason: 'choose the one to carry on with' });
      else Object.assign(step, { state: 'done', result: (good[0] as JobView).id, finished_at: nowS() });
    }
    const state = (stepId: string): string => run.steps.find((s) => s.id === stepId)?.state ?? 'done';
    let ready = false;
    for (const doc of run.recipe.steps) {
      const step = run.steps.find((s) => s.id === doc.id) as RecipeRunStep;
      if (step.state !== 'waiting') continue;
      const deps = doc.kind === 'assemble' ? run.recipe.steps.filter((s) => s.id !== doc.id && s.kind !== 'assemble').map((s) => s.id) : recipeStepDeps(doc);
      const pending = deps.filter((dep) => state(dep) !== 'done');
      if (pending.length) {
        const names = pending.map((dep) => run.steps.find((s) => s.id === dep)?.title ?? dep).join(' and ');
        step.waiting_reason = `waiting for ${names}${pending.every((dep) => state(dep) === 'running') && doc.kind !== 'assemble' ? ' · its model is warming up' : ''}`;
        continue;
      }
      ready = true;
      await start(run, doc, step);
    }
    const busy = ready || run.steps.some((s) => s.state === 'running');
    run.state = run.steps.every((s) => s.state === 'done') ? 'succeeded' : busy ? 'running' : run.steps.some((s) => s.state === 'awaiting_pick') ? 'awaiting_pick' : run.steps.some((s) => s.state === 'failed') ? 'failed' : 'running';
    run.error = run.state === 'failed' ? (run.steps.find((s) => s.state === 'failed')?.error ?? 'a step failed') : null;
    run.finished_at = run.state === 'succeeded' || run.state === 'failed' ? (run.finished_at ?? nowS()) : null;
  };

  const findRun = (ctx: Ctx): StoredRun | Response => recipesMock.runs.find((r) => r.id === ctx.params['id']) ?? notFound('Unknown recipe run');
  const dependents = (doc: RecipeDoc, stepId: string): Set<string> => {
    const out = new Set<string>();
    for (const step of doc.steps) if (recipeStepDeps(step).some((dep) => dep === stepId || out.has(dep)) || (step.kind === 'assemble' && step.id !== stepId)) out.add(step.id);
    return out;
  };
  const reset = (run: StoredRun, ids: Iterable<string>): void => {
    for (const stepId of ids) {
      const index = run.steps.findIndex((s) => s.id === stepId);
      const doc = run.recipe.steps.find((s) => s.id === stepId);
      if (index >= 0 && doc) run.steps[index] = emptyStep(doc);
    }
    Object.assign(run, { state: 'running', error: null, finished_at: null });
  };

  /** Start a run (also used by the mock Moonlight Shift). */
  const startRun = async (recipe: StoredRecipe, given: unknown, trigger: RecipeTrigger): Promise<StoredRun | Response> => {
    let inputs: Record<string, string>;
    try {
      inputs = resolveRecipeInputs(recipe.doc, given as Record<string, unknown> | string | undefined);
    } catch (e) {
      return err(422, 'invalid_request', `To run "${recipe.doc.name}", ${e instanceof Error ? e.message : 'fill in the blank'}`, undefined, 'inputs');
    }
    const run: StoredRun = { id: id('run'), recipe_id: recipe.id, recipe_name: recipe.doc.name, state: 'running', trigger, inputs, steps: recipe.doc.steps.map(emptyStep), priority: trigger === 'web' ? 'interactive' : 'batch', error: null, created_at: nowS(), finished_at: null, recipe: recipe.doc, llmDone: {} };
    recipesMock.runs.unshift(run);
    await advance(run);
    return run;
  };
  recipesMockApi.startRun = async (recipeId, inputs, trigger) => {
    await seed();
    const recipe = recipesMock.recipes.find((r) => r.id === recipeId);
    if (!recipe) return null;
    const run = await startRun(recipe, inputs, trigger);
    return run instanceof Response ? null : run;
  };
  recipesMockApi.advance = async (runId) => {
    const run = recipesMock.runs.find((r) => r.id === runId);
    if (run) await advance(run);
    return run ?? null;
  };

  router.get(RECIPE_ROUTES.list, async () => {
    await seed();
    return json({ recipes: [...recipesMock.recipes.filter((r) => !r.builtin), ...recipesMock.recipes.filter((r) => r.builtin)].map(view) });
  });
  const create = async (ctx: Ctx, body: unknown): Promise<Response> => {
    await seed();
    const doc = parse(body);
    if (doc instanceof Response) return doc;
    const stored: StoredRecipe = { id: id('rcp'), owner: me(), shared: false, builtin: false, doc, created_at: nowS(), updated_at: nowS() };
    recipesMock.recipes.push(stored);
    void ctx;
    return json(view(stored), 201);
  };
  router.post(RECIPE_ROUTES.list, (ctx) => create(ctx, ctx.body['recipe']));
  router.post(RECIPE_ROUTES.import, (ctx) => create(ctx, ctx.body));
  router.get(RECIPE_ROUTES.allRuns, async () => {
    await seed();
    for (const run of recipesMock.runs) await advance(run);
    return json({ runs: recipesMock.runs.map(runView) });
  });
  router.get(RECIPE_ROUTES.fromJob, async (ctx) => {
    const chain: JobView[] = [];
    for (let current = await job(ctx.params['job'] ?? ''); current && chain.length < 12; current = current.parent_id ? await job(current.parent_id) : null) chain.unshift(current);
    if (chain.length === 0) return notFound('Unknown job id');
    const steps: RecipeStep[] = [];
    const notes: string[] = [];
    let example = '';
    let previous: string | null = null;
    for (const j of chain) {
      const prompt = typeof j.params['prompt'] === 'string' ? j.params['prompt'] : typeof j.params['input'] === 'string' ? j.params['input'] : '';
      const first = !example && !!prompt && j.kind !== 'cutout';
      if (first) example = prompt;
      const text = first ? '{{input}}' : prompt;
      if (j.kind === 'image') steps.push({ id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: text, width: j.params['width'], height: j.params['height'] } });
      else if (j.kind === 'cutout' && previous) steps.push({ id: 'cutout', kind: 'cutout', title: 'Cut out', settings: { image: `{{steps.${previous}.result}}` } });
      else if (j.kind === '3d' && previous) steps.push({ id: 'model', kind: '3d', title: '3D', settings: { image: `{{steps.${previous}.result}}`, engine: j.params['engine'] } });
      else if (j.kind === 'sound') steps.push({ id: 'sound', kind: 'sound', title: 'Sound', settings: { prompt: text, seconds: j.params['seconds'] } });
      else if (j.kind === 'video') steps.push({ id: 'film', kind: 'video', title: 'Film', settings: { prompt: text } });
      else if (j.kind === 'voice') steps.push({ id: 'speak', kind: 'speech', title: 'Speak', settings: { input: text, voice: j.params['voice'] } });
      else {
        notes.push(`"${j.name ?? j.kind}" started from an uploaded picture, which a recipe cannot carry: the recipe paints one from the blank instead.`);
        steps.push({ id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{input}}' } }, { id: 'model', kind: '3d', title: '3D', settings: { image: '{{steps.paint.result}}' } });
      }
      previous = steps[steps.length - 1]?.id ?? previous;
    }
    if (steps.length > 1) steps.push({ id: 'pack', kind: 'assemble', title: 'Pack', settings: { collection: '{{input}}' } });
    const last = chain[chain.length - 1] as JobView;
    const lineage: RecipeLineageStep[] = chain.map((j, i) => ({ job_id: j.id, kind: j.kind, model: j.model, title: String(j.name ?? j.params['prompt'] ?? j.kind).slice(0, 60), prompt: typeof j.params['prompt'] === 'string' ? j.params['prompt'] : null, params: j.params, parent_id: i > 0 ? (chain[i - 1] as JobView).id : null, created_at: j.created_at }));
    const answer: RecipeFromJob = { chain: lineage, draft: { format: 'moonpie-recipe', version: 1, name: `${String(last.name ?? last.params['prompt'] ?? 'Result').slice(0, 60)} recipe`, description: '', blanks: [{ name: 'input', label: 'The blank', example: example.slice(0, 300) }], steps }, notes };
    return json(answer);
  });
  router.get(RECIPE_ROUTES.one, async (ctx) => {
    await seed();
    const r = find(ctx);
    return r instanceof Response ? r : json(view(r));
  });
  router.patch(RECIPE_ROUTES.one, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    if (r.builtin) return err(409, 'conflict', 'This is a built-in example: save a copy of it to change it');
    if (ctx.body['recipe'] !== undefined) {
      const doc = parse(ctx.body['recipe']);
      if (doc instanceof Response) return doc;
      r.doc = doc;
    }
    if (typeof ctx.body['shared'] === 'boolean') r.shared = ctx.body['shared'];
    r.updated_at = nowS();
    return json(view(r));
  });
  router.delete(RECIPE_ROUTES.one, (ctx) => {
    const r = find(ctx);
    if (r instanceof Response) return r;
    if (r.builtin) return err(409, 'conflict', 'This is a built-in example: save a copy of it to change it');
    recipesMock.recipes = recipesMock.recipes.filter((x) => x.id !== r.id);
    return json({ id: r.id, deleted: true });
  });
  router.get(RECIPE_ROUTES.export, (ctx) => {
    const r = find(ctx);
    return r instanceof Response ? r : json(r.doc, 200, { 'Content-Disposition': `attachment; filename="${r.doc.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.recipe.json"` });
  });
  router.get(RECIPE_ROUTES.runs, async (ctx) => {
    await seed();
    const runs = recipesMock.runs.filter((run) => run.recipe_id === ctx.params['id']);
    for (const run of runs) await advance(run);
    return json({ runs: runs.map(runView) });
  });
  router.post(RECIPE_ROUTES.runs, async (ctx) => {
    await seed();
    const r = find(ctx);
    if (r instanceof Response) return r;
    const run = await startRun(r, ctx.body['inputs'], 'web');
    return run instanceof Response ? run : json(runView(run), 202);
  });
  router.get(RECIPE_ROUTES.run, async (ctx) => {
    await seed();
    const run = findRun(ctx);
    if (run instanceof Response) return run;
    await advance(run);
    return json(runView(run));
  });
  router.post(RECIPE_ROUTES.runCancel, async (ctx) => {
    const run = findRun(ctx);
    if (run instanceof Response) return run;
    if (run.state === 'running' || run.state === 'awaiting_pick') {
      for (const step of run.steps) {
        if (step.state === 'done') continue;
        for (const jobId of step.job_ids) await internal('POST', `/v1/jobs/${jobId}/cancel`, {});
        if (step.state !== 'failed') Object.assign(step, { state: 'cancelled', waiting_reason: null, finished_at: nowS() });
      }
      Object.assign(run, { state: 'cancelled', finished_at: nowS() });
    }
    return json(runView(run));
  });
  router.post(RECIPE_ROUTES.runResume, async (ctx) => {
    const run = findRun(ctx);
    if (run instanceof Response) return run;
    if (run.state !== 'failed' && run.state !== 'cancelled') return err(409, 'conflict', 'Only a run that failed or was cancelled can be picked up again');
    reset(run, run.steps.filter((s) => s.state === 'failed' || s.state === 'cancelled').map((s) => s.id));
    await advance(run);
    return json(runView(run));
  });
  router.post(RECIPE_ROUTES.runPick, async (ctx) => {
    const run = findRun(ctx);
    if (run instanceof Response) return run;
    const step = run.steps.find((s) => s.id === ctx.params['step']);
    const jobId = String(ctx.body['job_id'] ?? '');
    if (!step) return notFound('Unknown step');
    if (!step.job_ids.includes(jobId)) return err(422, 'invalid_request', "That is not one of this step's results", undefined, 'job_id');
    if (step.state === 'done' && step.result === jobId) return json(runView(run));
    Object.assign(step, { state: 'done', result: jobId, waiting_reason: null, finished_at: step.finished_at ?? nowS() });
    reset(run, dependents(run.recipe, step.id));
    await advance(run);
    return json(runView(run));
  });
  router.post(RECIPE_ROUTES.runRedo, async (ctx) => {
    const run = findRun(ctx);
    if (run instanceof Response) return run;
    const stepId = ctx.params['step'] ?? '';
    if (!run.steps.some((s) => s.id === stepId)) return notFound('Unknown step');
    if (run.steps.some((s) => s.state === 'running')) return err(409, 'conflict', 'Wait for the steps that are running, or cancel the run first');
    reset(run, [stepId, ...dependents(run.recipe, stepId)]);
    await advance(run);
    return json(runView(run));
  });
}

/** What the mock Moonlight Shift needs of the mock recipes (set by `registerRecipes`). */
export const recipesMockApi: {
  startRun: (recipeId: string, inputs: unknown, trigger: RecipeTrigger) => Promise<RecipeRun | null>;
  advance: (runId: string) => Promise<RecipeRun | null>;
} = { startRun: async () => null, advance: async () => null };
