/** IPC handlers of the webhook channels (shared/webhooks-api.ts): every one goes to a server over HTTP. */
import type { WebhookChannel } from '../shared/webhooks-api.js';
import type { Handlers } from './ipc.js';
import type { ServerAuth } from './server-api.js';
import { serverWebhooks, type ServerWebhooks } from './server-webhooks.js';

export interface WebhookHandlerDeps {
  auth: (serverId: string) => ServerAuth;
  /** Override for tests. */
  server?: (auth: ServerAuth) => ServerWebhooks;
}

export function webhookHandlers(deps: WebhookHandlerDeps): Pick<Handlers, WebhookChannel> {
  const srv = (serverId: string) => (deps.server ?? serverWebhooks)(deps.auth(serverId));
  return {
    'webhooks.info': ({ serverId }) => srv(serverId).info(),
    'webhooks.list': ({ serverId }) => srv(serverId).list(),
    'webhooks.create': ({ serverId, webhook }) => srv(serverId).create(webhook),
    'webhooks.update': ({ serverId, id, patch }) => srv(serverId).update(id, patch),
    'webhooks.remove': ({ serverId, id }) => srv(serverId).remove(id),
    'webhooks.rotate': ({ serverId, id, request }) => srv(serverId).rotate(id, request),
    'webhooks.disable': ({ serverId, id }) => srv(serverId).disable(id),
    'webhooks.test': ({ serverId, id, request }) => srv(serverId).test(id, request),
    'webhooks.deliveries': ({ serverId, id, limit, before }) => srv(serverId).deliveries(id, { ...(limit !== undefined ? { limit } : {}), ...(before !== undefined ? { before } : {}) }),
  };
}
