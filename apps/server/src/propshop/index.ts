import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { propShopRoutes } from './routes.js';
import { PropShop, type PropShopOptions } from './service.js';
import { PackStore } from './store.js';

export interface PropShopExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: PropShop | null;
}

/**
 * Prop Shop (docs/PROP-SHOP.md): packs of game-ready 3D props from one sentence. Its settings are
 * `generators.prop_shop`; its jobs are the generators' own, so register it after them.
 */
export function propShopExtension(options: { generators: GeneratorsExtension; test?: PropShopOptions['test'] }): PropShopExtension {
  const extension: PropShopExtension = {
    name: 'prop-shop',
    service: null,
    register(ctx: AppContext) {
      extension.service = new PropShop({ ctx, store: new PackStore(ctx.db), generators: options.generators, test: options.test });
      ctx.routes.addAll(propShopRoutes(ctx, () => extension.service, () => options.generators));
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

export { PropShop } from './service.js';
export { PackStore } from './store.js';
