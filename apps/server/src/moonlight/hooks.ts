import type { AppContext } from '../context.js';
import type { MoonlightService } from './service.js';

/** How other modules reach Moonlight Shift (the `/wish` chat command), whether or not the module is installed. */
export interface MoonlightHooks {
  get(): MoonlightService | null;
  attach(service: MoonlightService | null): void;
}

const registry = new WeakMap<AppContext, MoonlightHooks>();

export function moonlightHooks(ctx: AppContext): MoonlightHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    let service: MoonlightService | null = null;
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
