import { FrontierConfigSchema } from '@moonpie/shared';
import { agentToolHooks } from '../agents/extra-tools.js';
import type { AppContext, ServerExtension } from '../context.js';
import { API_PROFILES } from '../http/registry.js';
import { frontierRoutes } from './routes.js';
import { FrontierService } from './service.js';
import { frontierTools } from './tools.js';

export interface FrontierExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: FrontierService | null;
}

/**
 * The frontier CLIs (docs/FRONTIER-CLIS.md): Claude Code, Codex and Antigravity, each signed in per Moon-Pie account
 * with the person's own subscription, offered as models (`claude-code`, `codex`, `antigravity`) in chat, agents, Live
 * and meetings; their approvals in Moon-Pie; terminals into the real CLIs; ChatGPT Image and Nano Banana in Image Studio.
 */
export function frontierExtension(): FrontierExtension {
  let closeSockets: (() => void) | null = null;
  const extension: FrontierExtension = {
    name: 'frontier',
    configSchema: { section: 'frontier', schema: FrontierConfigSchema },
    service: null,

    register(ctx: AppContext) {
      const service = new FrontierService(ctx);
      extension.service = service;
      ctx.llm.virtual = service;
      const http = frontierRoutes(ctx, () => extension.service);
      closeSockets = http.close;
      ctx.routes.addAll(http.routes);
      ctx.routes.addUpgrade({ prefix: '/api/frontier/', profiles: API_PROFILES, handler: http.upgrade });
      agentToolHooks(ctx).add('frontier', frontierTools(() => extension.service));
    },

    start() {
      extension.service?.start();
    },

    async stop(ctx: AppContext) {
      agentToolHooks(ctx).remove('frontier');
      if (ctx.llm.virtual === extension.service) ctx.llm.virtual = null;
      closeSockets?.();
      await extension.service?.stop();
    },
  };
  return extension;
}

export { FrontierService } from './service.js';
