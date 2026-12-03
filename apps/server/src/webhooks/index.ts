import { WebhooksConfigSchema, type WebhooksConfig } from '@moonpie/shared';
import type { AgentsExtension } from '../agents/index.js';
import type { AppContext, ServerExtension } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import { webhookRoutes } from './routes.js';
import { WebhookService, type WebhookServiceOptions } from './service.js';
import { WebhookStore } from './store.js';

export interface WebhooksExtensionOptions {
  /** Agent actions run through its sessions; it also checks the owner's credential on every delivery. */
  agents: AgentsExtension;
  /** Job actions go through its job system. */
  generators?: GeneratorsExtension;
  /** Test hooks. Never derived from request data. */
  test?: { runAgent?: WebhookServiceOptions['runAgent'] };
}

export interface WebhooksExtension extends ServerExtension {
  /** Null until `register` ran. */
  service: WebhookService | null;
}

let warned: unknown = null;

/** The validated `config.webhooks` section; an invalid edit keeps the defaults (inbound off). */
export function webhooksConfig(ctx: Pick<AppContext, 'config' | 'log'>): WebhooksConfig {
  const raw: unknown = (ctx.config.value as Record<string, unknown>).webhooks;
  const parsed = WebhooksConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.webhooks is invalid; using the defaults');
  }
  return WebhooksConfigSchema.parse({});
}

/**
 * Incoming webhooks (docs/WEBHOOKS.md): secret URLs an outside system POSTs to, to start an agent run or a generation
 * job set up in advance. Definitions and the delivery log in SQLite (migration 10); runs through the agents module,
 * as the webhook's owner, like a scheduled run.
 */
export function webhooksExtension(options: WebhooksExtensionOptions): WebhooksExtension {
  const extension: WebhooksExtension = {
    name: 'webhooks',
    configSchema: { section: 'webhooks', schema: WebhooksConfigSchema },
    service: null,

    register(ctx: AppContext) {
      extension.service = new WebhookService({
        ctx,
        store: new WebhookStore(ctx.db),
        config: () => webhooksConfig(ctx),
        agents: () => options.agents.services,
        generators: () => options.generators ?? null,
        runAgent: options.test?.runAgent,
      });
      ctx.routes.addAll(webhookRoutes(ctx, () => extension.service));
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

export { WebhookService } from './service.js';
export { WebhookStore } from './store.js';
