import { ROUTES, WEBHOOK_LIMITS, type Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import { API_PROFILES, ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { WebhookService } from './service.js';

function params(rc: RouteContext): Record<string, string> {
  return (rc.req.params ?? {}) as Record<string, string>;
}

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/**
 * `/api/webhooks*` (scope `agents`, the `full` profile only): the owner's list of incoming webhooks. Owners and admin
 * keys see every webhook; other credentials their own.
 *
 * `POST /hooks/in/:token` (no credential: the token is one): served wherever the API is (`full` and `public-api`), and
 * answers 404 to everything while `webhooks.enabled` is off.
 */
export function webhookRoutes(ctx: AppContext, service: () => WebhookService | null): RouteDef[] {
  const auth = { scope: 'agents' as Scope };
  const profiles = ADMIN_PROFILES;
  const svc = (): WebhookService => {
    const current = service();
    if (!current) throw notFound('incoming webhooks are not available on this server');
    return current;
  };
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const webhook = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');

  return [
    { method: 'GET', path: ROUTES.webhooksInfo, profiles, auth, handler: (rc) => svc().info(principalOf(rc)) },
    { method: 'GET', path: ROUTES.webhooks, profiles, auth, handler: (rc) => ({ webhooks: svc().list(principalOf(rc)) }) },
    {
      method: 'POST', path: ROUTES.webhooks, profiles, auth,
      handler: (rc) => {
        refuseInIncognito(rc, 'A webhook');
        const created = svc().create(principalOf(rc), rc.req.body);
        audit(rc, 'webhook.create', created.webhook.id, { name: created.webhook.name, action: created.webhook.action.type, enabled: created.webhook.enabled });
        void rc.reply.code(201);
        return created;
      },
    },
    { method: 'GET', path: ROUTES.webhook, profiles, auth, handler: (rc) => svc().toApi(webhook(rc)) },
    {
      method: 'PATCH', path: ROUTES.webhook, profiles, auth,
      handler: (rc) => {
        const row = webhook(rc);
        const updated = svc().update(principalOf(rc), row, rc.req.body);
        audit(rc, 'webhook.update', row.id, { fields: Object.keys((rc.req.body ?? {}) as object) });
        return updated;
      },
    },
    {
      method: 'DELETE', path: ROUTES.webhook, profiles, auth,
      handler: (rc) => {
        const row = webhook(rc);
        svc().remove(row);
        audit(rc, 'webhook.delete', row.id, { name: row.name });
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: ROUTES.webhookRotate, profiles, auth,
      handler: (rc) => {
        const row = webhook(rc);
        const rotated = svc().rotate(row, rc.req.body);
        audit(rc, 'webhook.rotate', row.id, { which: rotated.token ? 'token' : 'signing_secret' });
        return rotated;
      },
    },
    {
      method: 'POST', path: ROUTES.webhookDisable, profiles, auth,
      handler: async (rc) => {
        const row = webhook(rc);
        const result = await svc().disableNow(row);
        audit(rc, 'webhook.disable_now', row.id, { stopped: result.stopped });
        return result;
      },
    },
    {
      method: 'POST', path: ROUTES.webhookTest, profiles, auth, bodyLimit: WEBHOOK_LIMITS.bodyBytes + 1024,
      handler: async (rc) => {
        const row = webhook(rc);
        const result = await svc().test(principalOf(rc), row, rc.req.body);
        if (result.delivery) audit(rc, 'webhook.test', row.id, { delivery: result.delivery.id });
        return result;
      },
    },
    { method: 'GET', path: ROUTES.webhookDeliveries, profiles, auth, handler: (rc) => svc().deliveries(webhook(rc), (rc.req.query ?? {}) as { limit?: string; before?: string }) },
    {
      method: 'POST', path: ROUTES.webhookInbound, profiles: API_PROFILES, auth: 'public', rawBody: true, bodyLimit: WEBHOOK_LIMITS.bodyBytes,
      handler: async (rc) => {
        const current = service();
        const raw = Buffer.isBuffer(rc.req.body) ? rc.req.body : Buffer.from(typeof rc.req.body === 'string' ? rc.req.body : '');
        const answer = current
          ? await current.inbound({ token: params(rc).token ?? '', raw, contentType: rc.req.headers['content-type'], headers: rc.req.headers, ip: rc.client.ip })
          : { status: 404, body: { error: { code: 'not_found', message: 'not found' } } };
        if (answer.retryAfterS) void rc.reply.header('Retry-After', String(answer.retryAfterS));
        void rc.reply.header('Cache-Control', 'no-store');
        void rc.reply.code(answer.status);
        return answer.body;
      },
    },
  ];
}
