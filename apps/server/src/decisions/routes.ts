import { ROUTES } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import { decisionsService, type DecisionsService, type UpstreamAnswer } from './service.js';

/** The route's own body cap; `settings.decisions.max_body_bytes` (at most this) is checked in the handler. */
const ROUTE_BODY_LIMIT = 16_777_216;

function disconnectSignal(rc: RouteContext): AbortSignal {
  const abort = new AbortController();
  rc.reply.raw.once('close', () => {
    if (!rc.reply.raw.writableFinished) abort.abort();
  });
  return abort.signal;
}

/** OpenJev's error text: `{"detail": "..."}`, `{"detail": {"message"}}` or FastAPI's list of field errors. */
export function upstreamMessage(body: unknown, status: number): string {
  const detail = isRecord(body) ? body.detail : undefined;
  if (typeof detail === 'string' && detail) return detail;
  if (isRecord(detail) && typeof detail.message === 'string') return detail.message;
  if (Array.isArray(detail)) {
    const parts = detail.filter(isRecord).map((d) => `${Array.isArray(d.loc) ? d.loc.filter((p) => p !== 'body').join('.') : 'body'}: ${String(d.msg ?? 'invalid')}`);
    if (parts.length) return parts.slice(0, 3).join('; ');
  }
  return `OpenJev answered HTTP ${status}`;
}

interface Ran {
  answer: UpstreamAnswer;
}

/** Check, forward and account one decision. Throws ApiError for anything Moon-Pie itself refuses. */
async function decide(service: DecisionsService, rc: RouteContext): Promise<Ran> {
  const body: unknown = rc.req.body;
  const bytes = Number(rc.req.headers['content-length'] ?? 0) || Buffer.byteLength(JSON.stringify(body ?? null));
  const answer = await service.execute(body, bytes, { principal: rc.principal, requestId: rc.requestId, route: rc.req.routeOptions.url ?? ROUTES.decisions, clientIp: rc.client.ip, signal: disconnectSignal(rc), incognito: !!rc.incognito });
  return { answer };
}

/** OpenJev's own headers and Moon-Pie's timing, on a success. */
function passHeaders(rc: RouteContext, answer: UpstreamAnswer): void {
  for (const [name, value] of Object.entries(answer.headers)) if (name !== 'retry-after') rc.reply.header(name, value);
  rc.reply.header('x-moonpie-decisions-ms', answer.ms.toFixed(1));
  if (answer.queuedMs >= 1) rc.reply.header('x-moonpie-queue-ms', answer.queuedMs.toFixed(0));
}

/** Jev's error body, for the typesafe-sdk mount: the SDK reads `detail`. */
const jevError: RouteDef['renderError'] = (error) => ({
  body: { detail: { error_type: error.status === 401 ? 'authentication_error' : error.status === 403 ? 'permission_error' : error.status === 429 || error.status === 503 ? 'overloaded_error' : error.status >= 500 ? 'api_error' : 'api_usage_error', message: error.message } },
});

/**
 * `POST /v1/decisions` (Moon-Pie's error shape, OpenAI dialect like `/v1/decide`), `GET /v1/decisions/status`, and
 * the typesafe-sdk mount under `/v1/decisions/v1/*` (Jev's error shape, OpenJev's answers relayed as they are), so
 * `TYPESAFE_BASE_URL=<base>/v1/decisions` works with a Moon-Pie key. Scope `decisions`.
 */
export function decisionsRoutes(ctx: AppContext): RouteDef[] {
  const service = decisionsService(ctx);
  return [
    {
      method: 'POST',
      path: ROUTES.decisions,
      profiles: API_PROFILES,
      auth: { scope: 'decisions' },
      dialect: 'openai',
      bodyLimit: ROUTE_BODY_LIMIT,
      generation: true,
      handler: async (rc) => {
        const { answer } = await decide(service, rc);
        if (answer.status >= 200 && answer.status < 300 && isRecord(answer.body)) {
          passHeaders(rc, answer);
          return answer.body;
        }
        const message = upstreamMessage(answer.body, answer.status);
        if (answer.status === 400 || answer.status === 422) throw new ApiError(400, 'invalid_request', `OpenJev refused the request: ${message}`);
        if (answer.status === 401 || answer.status === 403) throw new ApiError(502, 'upstream_error', `OpenJev refused Moon-Pie's call (HTTP ${answer.status}): ${message}. Its own API key is not supported here; run it without one on loopback.`);
        if (answer.status === 529 || answer.status === 503) throw new ApiError(503, 'model_unavailable', `OpenJev is overloaded or starting: ${message}`, { retryAfterS: Number(answer.headers['retry-after'] ?? 2) || 2 });
        throw new ApiError(502, 'upstream_error', `OpenJev failed (HTTP ${answer.status}): ${message}`);
      },
    },
    {
      method: 'GET',
      path: ROUTES.decisionsStatus,
      profiles: API_PROFILES,
      auth: { scope: 'decisions' },
      dialect: 'openai',
      handler: async (rc) => {
        const fresh = (rc.req.query as Record<string, unknown> | undefined)?.['fresh'];
        const status = await service.status(fresh === '1' || fresh === 'true');
        return { ...status, url: ctx.config.settings.decisions.url, enabled: ctx.config.settings.decisions.enabled, queue: service.queue() };
      },
    },
    {
      method: 'POST',
      path: ROUTES.decisionsSdkSystemone,
      profiles: API_PROFILES,
      auth: { scope: 'decisions' },
      renderError: jevError,
      bodyLimit: ROUTE_BODY_LIMIT,
      generation: true,
      handler: async (rc) => {
        const { answer } = await decide(service, rc);
        if (answer.status >= 200 && answer.status < 300) passHeaders(rc, answer);
        else if (answer.headers['retry-after']) rc.reply.header('retry-after', answer.headers['retry-after']);
        return rc.reply.code(answer.status).header('content-type', 'application/json').send(answer.raw || JSON.stringify({ detail: upstreamMessage(answer.body, answer.status) }));
      },
    },
    {
      method: 'GET',
      path: ROUTES.decisionsSdkModels,
      profiles: API_PROFILES,
      auth: { scope: 'decisions' },
      renderError: jevError,
      handler: async () => {
        const status = await service.status();
        return { models: status.models.map((m) => ({ name: m.name, description: m.description ?? '', release_date: '' })) };
      },
    },
  ];
}
