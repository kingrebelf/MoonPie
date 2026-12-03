import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { shareRoutes } from './routes.js';
import { ShareService } from './service.js';
import { ShareStore } from './store.js';

export interface SharesExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: ShareService | null;
}

/**
 * Share Slices (docs/SHARE-SLICES.md): read-only links to a result or a collection for people without an account.
 * Off until `settings.shares.enabled`. The files are the generators' own; register it after them.
 */
export function sharesExtension(options: { generators: GeneratorsExtension; test?: { now?: () => number } }): SharesExtension {
  const extension: SharesExtension = {
    name: 'shares',
    service: null,
    register(ctx: AppContext) {
      extension.service = new ShareService({ ctx, store: new ShareStore(ctx.db), api: () => options.generators.api, now: options.test?.now });
      ctx.routes.addAll(shareRoutes(ctx, () => extension.service));
    },
    start() {
      extension.service?.start();
    },
    stop() {
      extension.service?.stop();
    },
  };
  return extension;
}

export { ShareService } from './service.js';
export { ShareStore } from './store.js';
