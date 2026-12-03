import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Scope } from '@moonpie/shared';
import { principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { profileMatches, routeScopes, type RouteContext, type RouteDef } from '../http/registry.js';
import { randomId } from '../util/crypto.js';

/**
 * Call a JSON route of another module in process, as a given credential, with the same scope rule the HTTP front
 * applies. This is how the channels module uses features that may or may not be installed (scheduled tasks,
 * capabilities) without importing them: when the route is not registered, `has` is false and the command says the
 * feature is not on this server. Only JSON answers are supported (no streams, no files).
 */
export class InProcessApi {
  constructor(private readonly ctx: AppContext) {}

  private find(method: RouteDef['method'], path: string): { def: RouteDef; params: Record<string, string> } | null {
    for (const def of this.ctx.routes.list()) {
      if (def.method !== method || !profileMatches(def.profiles, 'full')) continue;
      const params = match(def.path, path);
      if (params) return { def, params };
    }
    return null;
  }

  has(method: RouteDef['method'], path: string): boolean {
    return this.find(method, path) !== null;
  }

  async call<T>(principal: Principal, method: RouteDef['method'], path: string, options: { body?: unknown; query?: Record<string, string>; allowed?: (scope: Scope) => boolean } = {}): Promise<T> {
    const found = this.find(method, path);
    if (!found) throw new ApiError(404, 'not_found', 'this feature is not installed on this server');
    const scopes = routeScopes(found.def.auth);
    if (found.def.auth === 'public' || found.def.auth === 'setup') throw new ApiError(403, 'forbidden', 'not callable from a chat');
    if (scopes && !scopes.some((scope) => principalAllows(principal, scope) && (options.allowed?.(scope) ?? true))) {
      throw new ApiError(403, 'scope_denied', `this needs the ${scopes.join(' or ')} scope`);
    }
    let status = 200;
    const reply = {
      code(value: number) {
        status = value;
        return reply;
      },
      status(value: number) {
        status = value;
        return reply;
      },
      header() {
        return reply;
      },
      headers() {
        return reply;
      },
      hijack() {
        throw new ApiError(500, 'internal_error', 'this route streams its answer; it cannot be called from a chat');
      },
      raw: { once() {}, off() {}, on() {}, writableFinished: false },
    };
    const req = { body: options.body ?? {}, query: options.query ?? {}, params: found.params, headers: {}, raw: { once() {}, off() {}, on() {} } };
    const rc: RouteContext = {
      req: req as unknown as FastifyRequest,
      reply: reply as unknown as FastifyReply,
      principal,
      client: { ip: '127.0.0.1', peerLoopback: true, forwarded: false, https: false },
      requestId: `req_${randomId(20)}`,
      profile: 'full',
      listener: 'channels',
    };
    const result = (await found.def.handler(rc)) as T;
    if (status >= 400) throw new ApiError(status, 'upstream_error', 'the call failed');
    return result;
  }
}

/** Match a Fastify-style path (`/api/schedules/:id/run`) against a concrete one; the params, or null. */
function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/');
  const b = path.split('/');
  if (a.length !== b.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < a.length; index += 1) {
    const part = a[index] as string;
    const value = b[index] as string;
    if (part.startsWith(':')) {
      if (!value) return null;
      params[part.slice(1)] = decodeURIComponent(value);
    } else if (part !== value) {
      return null;
    }
  }
  return params;
}
