import { agentToolHooks } from '../agents/extra-tools.js';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { recipeHooks } from './hooks.js';
import { recipeRoutes } from './routes.js';
import { RecipeService } from './service.js';
import { RecipeStore } from './store.js';
import { recipeTools } from './tools.js';

export interface RecipesExtensionOptions {
  /** The job system the steps run on. */
  generators: GeneratorsExtension;
  /** Test hooks. Never derived from request data. */
  test?: { retryMs?: number };
}

export interface RecipesExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: RecipeService | null;
}

/**
 * Recipes (docs/RECIPES.md): saved chains of whole studio jobs with one or two blanks, run from the web, a schedule,
 * an incoming webhook, the `/bake` chat command or the `run_recipe` agent tool. Register it after the generators.
 * Other modules reach it through `recipeHooks(ctx)`, so none of them depends on it.
 */
export function recipesExtension(options: RecipesExtensionOptions): RecipesExtension {
  const extension: RecipesExtension = {
    name: 'recipes',
    service: null,

    register(ctx: AppContext) {
      const service = new RecipeService({ ctx, store: new RecipeStore(ctx.db), generators: () => options.generators, retryMs: options.test?.retryMs });
      extension.service = service;
      recipeHooks(ctx).attach(service);
      agentToolHooks(ctx).add('recipes', recipeTools(() => extension.service));
      ctx.routes.addAll(recipeRoutes(ctx, () => extension.service));
    },

    start() {
      extension.service?.start();
    },

    stop(ctx: AppContext) {
      agentToolHooks(ctx).remove('recipes');
      recipeHooks(ctx).attach(null);
      extension.service?.stop();
    },
  };
  return extension;
}

export { RecipeService } from './service.js';
export { recipeHooks } from './hooks.js';
