import { SliceConfigSchema, type SliceConfig } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { sliceRoutes } from './routes.js';
import { SliceService, type SliceServiceOptions } from './service.js';
import { SliceStore } from './store.js';

export interface SliceExtensionOptions {
  /** The voice note and the video go through its job system (in process, as the briefing's owner, batch class). */
  generators?: GeneratorsExtension | null;
  /** Test hooks. Never derived from request data. */
  test?: SliceServiceOptions['test'];
}

export interface SliceExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: SliceService | null;
}

let warned: unknown = null;

/** The validated `config.daily_slice` section; an invalid edit keeps the defaults. */
export function sliceConfig(ctx: Pick<AppContext, 'config' | 'log'>): SliceConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).daily_slice;
  const parsed = SliceConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.daily_slice is invalid; using the defaults');
  }
  return SliceConfigSchema.parse({});
}

/**
 * Daily Slice (docs/DAILY-SLICE.md): at each user's chosen time, a short briefing about what happened on the server
 * while they were away, spoken by a host voice, sent to their linked chats and kept on its page.
 */
export function sliceExtension(options: SliceExtensionOptions = {}): SliceExtension {
  const extension: SliceExtension = {
    name: 'daily_slice',
    configSchema: { section: 'daily_slice', schema: SliceConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const config = (): SliceConfig => sliceConfig(ctx);
      extension.service = new SliceService({ ctx, store: new SliceStore(ctx.db), config, generators: () => options.generators ?? null, test: options.test });
      ctx.routes.addAll(sliceRoutes(ctx, () => extension.service, () => config().enabled));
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

export { SliceService } from './service.js';
export { SliceStore } from './store.js';
