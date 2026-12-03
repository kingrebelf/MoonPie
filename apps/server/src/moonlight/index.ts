import { MoonlightConfigSchema } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { moonlightHooks } from './hooks.js';
import { moonlightRoutes } from './routes.js';
import { MoonlightService } from './service.js';
import { MoonlightStore } from './store.js';

export interface MoonlightExtensionOptions {
  /** The job system the night's work runs on. */
  generators: GeneratorsExtension;
  /** Test hooks. Never derived from request data. */
  test?: { now?: () => number; tickMs?: number };
}

export interface MoonlightExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: MoonlightService | null;
}

/**
 * Moonlight Shift (docs/MOONLIGHT.md): a wish list that the idle GPUs work through at night, in the `batch` class,
 * and a breakfast tray of the results. Register it after the generators and the recipes (a wish can be a recipe).
 */
export function moonlightExtension(options: MoonlightExtensionOptions): MoonlightExtension {
  const extension: MoonlightExtension = {
    name: 'moonlight',
    configSchema: { section: 'moonlight', schema: MoonlightConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const service = new MoonlightService({ ctx, store: new MoonlightStore(ctx.db), generators: () => options.generators, now: options.test?.now, tickMs: options.test?.tickMs });
      extension.service = service;
      moonlightHooks(ctx).attach(service);
      ctx.routes.addAll(moonlightRoutes(ctx, () => extension.service));
    },

    start() {
      extension.service?.start();
    },

    async stop(ctx: AppContext) {
      moonlightHooks(ctx).attach(null);
      await extension.service?.stop();
    },
  };
  return extension;
}

export { MoonlightService } from './service.js';
export { moonlightHooks } from './hooks.js';
