import { HEADER_QUEUE_POSITION, HEADER_SWARM, HEADER_SWARM_SIZE, type PriorityClass } from '@moonpie/shared';
import { parseSwarmHeaders } from '../llm/swarm.js';
import type { Principal } from '../auth/principal.js';
import { checkAccountRate } from '../auth/accounts.js';
import type { AppContext } from '../context.js';
import { ApiError, errorBody, toApiError } from '../http/errors.js';
import { randomId } from '../util/crypto.js';

/**
 * How a server-side agent talks to the model: an in-process `fetch` for the harness' `LlmClient`.
 *
 * The two options were (a) loop back over HTTP to the server's own listener with a per-session credential, or
 * (b) call the gateway in process. This is (b):
 *  - there is no credential to mint, store, leak or revoke, and nothing an agent could find and reuse;
 *  - the request passes the same code as `POST /v1/chat/completions`: `LlmGateway.admit` (model allow-list,
 *    monthly quota, class), then `LlmGateway.runStream` / `runJson`, which are what the HTTP route runs: the queue
 *    at the key's class with weighted fairness, the key's `max_concurrent`, streaming pass-through, the request
 *    record and token accounting. The key's rpm / tpm limits and the global rate, which the HTTP layer applies
 *    before a handler runs, are applied here the same way;
 *  - it is a real stream (deltas, `: queue N` comments), not a buffered answer: `runStream` is the gateway's
 *    first-class entry for in-process callers and returns a web `ReadableStream` of the SSE bytes.
 *
 * The principal is looked up again for every request, so disabling, deleting or expiring a key stops its agents
 * at their next model call.
 */
export interface GatewayFetchOptions {
  ctx: AppContext;
  /** Throws an ApiError when the credential behind the session is gone. */
  principal: () => Principal;
  /** Lower the class (never raises it above the key's). Fleets use `batch`. */
  priority?: PriorityClass;
  route?: string;
  /** An incognito session's calls: recorded without bodies (docs/INCOGNITO.md). */
  incognito?: boolean;
  /** `embeddings`: `/v1/embeddings` calls (agent memory search, MEM-03); the model must have `embeddings` on. Default chat. */
  kind?: 'chat' | 'embeddings';
  /** A person drives these calls (a frontier CLI then treats them as interactive). Default false: an agent's calls. */
  attended?: boolean;
  /** Keeps one frontier CLI session per agent session (otherwise matched by the conversation's start). */
  conversation?: string;
}

function errorResponse(error: ApiError): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (error.retryAfterS !== null) headers['retry-after'] = String(Math.ceil(error.retryAfterS));
  // The harness retries a 429 with backoff. That is right for a rate limit, and pointless for a spent monthly
  // quota (the wait is until next month), so that one is reported as a refusal the run fails on at once.
  const status = error.code === 'quota_exceeded' ? 403 : error.status === 499 ? 400 : error.status;
  if (error.code === 'quota_exceeded') delete headers['retry-after'];
  return new Response(JSON.stringify(errorBody('openai', error)), { status, headers });
}

export function createGatewayFetch(options: GatewayFetchOptions): typeof fetch {
  const { ctx } = options;
  const kind = options.kind ?? 'chat';
  const route = options.route ?? (kind === 'embeddings' ? '/v1/embeddings' : '/v1/chat/completions');
  return async (_input, init) => {
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    } catch {
      return errorResponse(new ApiError(400, 'invalid_request', 'the request body is not JSON'));
    }
    let principal: Principal;
    try {
      principal = options.principal();
      if (principal.kind === 'key') ctx.limits.checkKey(principal.key);
      checkAccountRate(ctx, principal);
      ctx.limits.checkGlobal();
    } catch (error) {
      return errorResponse(toApiError(error));
    }

    const aborted = (): DOMException => new DOMException('The operation was aborted', 'AbortError');
    try {
      // Frontier CLIs (src/frontier/) are served outside the pool; an agent's call is unattended.
      if (ctx.llm.virtual?.owns(body.model)) return await ctx.llm.virtualResponse(principal, kind, body, signal, { attended: options.attended ?? false, conversation: options.conversation ?? null, incognito: options.incognito === true });
      const admission = ctx.llm.admit(principal, body.model, options.priority);
      // Swarm workers of a server-side swarm or orchestrator session carry the swarm headers like any client.
      const headers = new Headers(init?.headers);
      const swarm = parseSwarmHeaders(headers.get(HEADER_SWARM) ?? undefined, headers.get(HEADER_SWARM_SIZE) ?? undefined);
      if (swarm && !('error' in swarm)) admission.swarm = swarm;
      if (kind === 'embeddings') {
        if (!admission.model.embeddings) throw new ApiError(400, 'invalid_request', `embeddings are not enabled for the model ${admission.model.id}`);
      } else {
        admission.model = ctx.llm.checkContext(admission.model, body, (candidate) => ctx.models.allowedFor(ctx.accounts.models(principal), candidate));
      }
      const call = { admission, requestId: `req_${randomId(20)}`, route, kind, body, clientIp: null, signal, incognito: options.incognito === true };
      if (body.stream === true && kind === 'chat') {
        const stream = await ctx.llm.runStream(call);
        return new Response(stream.body, { status: 200, headers: stream.headers });
      }
      let position = 0;
      const result = await ctx.llm.runJson({ ...call, onAdmitted: (ticket) => (position = ticket.position) });
      return new Response(JSON.stringify(result.body ?? {}), {
        status: 200,
        headers: { 'content-type': 'application/json', [HEADER_QUEUE_POSITION.toLowerCase()]: String(position), 'x-moonpie-request-id': call.requestId },
      });
    } catch (error) {
      if (signal?.aborted) throw aborted();
      return errorResponse(toApiError(error));
    }
  };
}
