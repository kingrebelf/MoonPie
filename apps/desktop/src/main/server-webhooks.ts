/**
 * The incoming webhooks of a Moon-Pie server (`/api/webhooks*`, scope `agents`). Same transport and error rules as
 * the schedules client (main/server-schedules.ts); a 404 on the collection means the server has no webhooks yet.
 */
import { MoonPieApiError, path, ROUTES, type MoonPieClient } from '@moonpie/shared';
import type { Webhook, WebhookCreate, WebhookDeliveryList, WebhookDisableResult, WebhookInfo, WebhookRotateRequest, WebhookTestRequest, WebhookTestResult, WebhookUpdate, WebhookWithSecrets } from '@moonpie/shared';
import { AppError } from './context.js';
import type { ServerAuth } from './server-api.js';
import { scheduleClient, scheduleError } from './server-schedules.js';

function webhookError(err: unknown): Error {
  if (err instanceof MoonPieApiError && err.status === 404 && err.code === 'http_404') return new AppError('not_supported', 'This server has no incoming webhooks (it may be older than this app).');
  if (err instanceof MoonPieApiError && err.status === 403) return new AppError('forbidden', err.message && err.message !== 'HTTP 403' ? err.message : 'This API key lacks the agents scope that webhooks need.');
  return scheduleError(err);
}

async function call<T>(client: MoonPieClient, route: string, init: { method?: string; body?: unknown; query?: Record<string, string | number | undefined> } = {}): Promise<T> {
  try {
    return await client.json<T>(route, init);
  } catch (err) {
    throw webhookError(err);
  }
}

/** The `/api/webhooks*` calls, one function each. `fetchImpl` is for tests. */
export function serverWebhooks(auth: ServerAuth, fetchImpl?: typeof fetch) {
  const c = scheduleClient(auth, fetchImpl);
  const one = (id: string) => path(ROUTES.webhook, { id });
  return {
    info: () => call<WebhookInfo>(c, ROUTES.webhooksInfo),
    list: () => call<{ webhooks: Webhook[] }>(c, ROUTES.webhooks),
    create: (body: WebhookCreate) => call<WebhookWithSecrets>(c, ROUTES.webhooks, { body }),
    update: (id: string, body: WebhookUpdate) => call<WebhookWithSecrets>(c, one(id), { method: 'PATCH', body }),
    remove: (id: string) => call<void>(c, one(id), { method: 'DELETE' }),
    rotate: (id: string, body: WebhookRotateRequest) => call<WebhookWithSecrets>(c, path(ROUTES.webhookRotate, { id }), { body }),
    disable: (id: string) => call<WebhookDisableResult>(c, path(ROUTES.webhookDisable, { id }), { method: 'POST' }),
    test: (id: string, body: WebhookTestRequest) => call<WebhookTestResult>(c, path(ROUTES.webhookTest, { id }), { body }),
    deliveries: (id: string, query: { limit?: number; before?: number } = {}) => call<WebhookDeliveryList>(c, path(ROUTES.webhookDeliveries, { id }), { query: { limit: query.limit, before: query.before } }),
  };
}

export type ServerWebhooks = ReturnType<typeof serverWebhooks>;
