import { RadioConfigSchema, type RadioConfig } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { radioRoutes } from './routes.js';
import { RadioService, type RadioServiceOptions } from './service.js';
import { RadioStore } from './store.js';

export interface RadioExtensionOptions {
  /** Songs, host lines and jingles go through its job system (in process, as the listener). */
  generators?: GeneratorsExtension | null;
  /** Test hooks. Never derived from request data. */
  test?: RadioServiceOptions['test'];
}

export interface RadioExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: RadioService | null;
}

let warned: unknown = null;

/** The validated `config.radio` section; an invalid edit keeps the defaults. */
export function radioConfig(ctx: Pick<AppContext, 'config' | 'log'>): RadioConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).radio;
  const parsed = RadioConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.radio is invalid; using the defaults');
  }
  return RadioConfigSchema.parse({});
}

/**
 * Pie Radio (docs/PIE-RADIO.md): saved stations that play the owner's Library songs that fit, a host who speaks
 * between songs, and new songs composed in the background at `batch` priority while a station is on air.
 */
export function radioExtension(options: RadioExtensionOptions = {}): RadioExtension {
  const extension: RadioExtension = {
    name: 'radio',
    configSchema: { section: 'radio', schema: RadioConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const config = (): RadioConfig => radioConfig(ctx);
      extension.service = new RadioService({ ctx, store: new RadioStore(ctx.db), config, generators: () => options.generators ?? null, test: options.test });
      ctx.routes.addAll(radioRoutes(ctx, () => extension.service, () => config().enabled));
    },

    start() {
      extension.service?.start();
    },

    async stop() {
      await extension.service?.stop();
    },
  };
  return extension;
}

export { RadioService } from './service.js';
export { RadioStore } from './store.js';
