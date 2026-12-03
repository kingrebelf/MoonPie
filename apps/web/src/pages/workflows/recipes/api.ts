/** Recipes (`/v1/recipes*`, `/v1/recipe-runs*`, docs/RECIPES.md): one function per route. */
import { RECIPE_ROUTES } from '@moonpie/shared';
import type { Recipe, RecipeDoc, RecipeFromJob, RecipeRun } from '@moonpie/shared';
import { del, get, patch, path, post } from '../../../api/endpoints/core';
import type { CallOptions } from '../../../api/endpoints/core';

export const recipesApi = {
  list: (o?: CallOptions) => get<{ recipes: Recipe[] }>(RECIPE_ROUTES.list, o),
  get: (id: string, o?: CallOptions) => get<Recipe>(path(RECIPE_ROUTES.one, { id }), o),
  create: (recipe: RecipeDoc) => post<Recipe>(RECIPE_ROUTES.list, { recipe }),
  /** A recipe file as it was exported. */
  importFile: (doc: unknown) => post<Recipe>(RECIPE_ROUTES.import, doc),
  update: (id: string, body: { recipe?: RecipeDoc; shared?: boolean }) => patch<Recipe>(path(RECIPE_ROUTES.one, { id }), body),
  remove: (id: string) => del<{ id: string; deleted: true }>(path(RECIPE_ROUTES.one, { id })),
  /** The recipe's JSON document: the whole file. */
  exportDoc: (id: string) => get<RecipeDoc>(path(RECIPE_ROUTES.export, { id })),
  /** "How this was made": the chain behind a finished result and its recipe draft. */
  fromJob: (job: string, o?: CallOptions) => get<RecipeFromJob>(path(RECIPE_ROUTES.fromJob, { job }), o),
  runs: (id: string, o?: CallOptions) => get<{ runs: RecipeRun[] }>(path(RECIPE_ROUTES.runs, { id }), o, { limit: 12 }),
  bake: (id: string, inputs: Record<string, string>) => post<RecipeRun>(path(RECIPE_ROUTES.runs, { id }), { inputs }),
  run: (id: string, o?: CallOptions) => get<RecipeRun>(path(RECIPE_ROUTES.run, { id }), o),
  cancel: (id: string) => post<RecipeRun>(path(RECIPE_ROUTES.runCancel, { id }), {}),
  resume: (id: string) => post<RecipeRun>(path(RECIPE_ROUTES.runResume, { id }), {}),
  pick: (id: string, step: string, jobId: string) => post<RecipeRun>(path(RECIPE_ROUTES.runPick, { id, step }), { job_id: jobId }),
  redo: (id: string, step: string) => post<RecipeRun>(path(RECIPE_ROUTES.runRedo, { id, step }), {}),
};

/** `desk-toy-from-one-line`: how a recipe is named in `/bake` and by an agent. */
export const recipeSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
