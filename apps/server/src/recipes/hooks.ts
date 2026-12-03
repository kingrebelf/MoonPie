import type { AppContext } from '../context.js';
import type { RecipeService } from './service.js';

/**
 * How other modules reach the recipes (schedules, incoming webhooks, the chat commands, Moonlight), whether or not
 * the recipes module is installed: `recipeHooks(ctx).get()` is null without it, and the caller says so.
 */
export interface RecipeHooks {
  get(): RecipeService | null;
  attach(service: RecipeService | null): void;
}

const registry = new WeakMap<AppContext, RecipeHooks>();

export function recipeHooks(ctx: AppContext): RecipeHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    let service: RecipeService | null = null;
    hooks = {
      get: () => service,
      attach(next) {
        service = next;
      },
    };
    registry.set(ctx, hooks);
  }
  return hooks;
}
