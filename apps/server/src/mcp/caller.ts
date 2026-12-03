/**
 * How the MCP tools reach Moon-Pie: every call is an ordinary request of this listener's router (`ctx.dispatch`),
 * made with the credential and client address of the MCP request. So a tool can do exactly what the same key could do
 * with curl, and each call goes through the route's own scope, model allow-list, rate-limit and body checks.
 */
import type { Profile } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext, RouteDef } from '../http/registry.js';

/** Request headers passed on to the tools' calls: the credential and the caller's own choices. */
const FORWARDED_HEADERS = ['authorization', 'x-api-key', 'cookie', 'x-moonpie-csrf', 'x-moonpie-incognito', 'x-moonpie-priority', 'host', 'user-agent'] as const;

export interface Answer {
  status: number;
  /** `content-type` without parameters, lower case. */
  type: string;
  body: Buffer;
  headers: Record<string, string | string[] | number | undefined>;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export class Caller {
  readonly principal: Principal;
  readonly profile: Profile;
  /** `https://host` the client used, for links an agent can open with the same key. */
  readonly base: string;
  readonly routes: readonly RouteDef[];
  /** Aborted when the MCP client goes away. */
  readonly signal: AbortSignal;
  private readonly headers: Record<string, string>;

  constructor(
    private readonly ctx: AppContext,
    private readonly rc: RouteContext,
    signal: AbortSignal,
  ) {
    this.principal = rc.principal as Principal;
    this.profile = rc.profile;
    this.routes = ctx.routes.forProfile(rc.profile);
    this.signal = signal;
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_HEADERS) {
      const value = rc.req.headers[name];
      if (typeof value === 'string') headers[name] = value;
    }
    this.headers = headers;
    const host = headers.host ?? 'localhost';
    this.base = `${rc.client.https ? 'https' : 'http'}://${host}`;
  }

  /** Is there a route with this method and registry path (`/v1/jobs/:id`) on this listener? */
  has(method: Method, path: string): boolean {
    return this.routes.some((def) => def.method === method && def.path === path);
  }

  /** The route a concrete path (`/v1/jobs/img_1`) would reach on this listener, if any. */
  match(method: Method, url: string): RouteDef | undefined {
    const pathname = (url.split('?')[0] ?? url).replace(/\/+$/, '') || '/';
    let wildcard: RouteDef | undefined;
    for (const def of this.routes) {
      if (def.method !== method) continue;
      const pattern = routePattern(def.path);
      if (!pattern.test(pathname)) continue;
      // A literal segment beats a parameter (`/v1/jobs/bulk-delete` over `/v1/jobs/:id`), as in the router.
      if (!def.path.includes(':') && !def.path.includes('*')) return def;
      wildcard ??= def;
    }
    return wildcard;
  }

  async request(method: Method, url: string, body?: unknown): Promise<Answer> {
    if (!this.ctx.dispatch) throw new ApiError(503, 'model_unavailable', 'the server cannot make internal requests');
    if (this.signal.aborted) throw new ApiError(499, 'cancelled', 'the MCP client went away');
    const answer = await this.ctx.dispatch({ method, url, from: this.rc, headers: this.headers, ...(body !== undefined ? { body } : {}) });
    const raw = answer.headers['content-type'];
    const type = (Array.isArray(raw) ? (raw[0] ?? '') : String(raw ?? '')).split(';')[0]?.trim().toLowerCase() ?? '';
    return { status: answer.status, type, body: answer.body, headers: answer.headers };
  }

  /** A JSON answer, or an `ApiError` with the route's own message when it failed. */
  async json<T = unknown>(method: Method, url: string, body?: unknown): Promise<T> {
    const answer = await this.request(method, url, body);
    const parsed = parseJson(answer.body);
    if (answer.status >= 400) throw answerError(answer.status, parsed, answer.body);
    return parsed as T;
  }

  /** An absolute link for a path of this server. */
  link(path: string): string {
    return path.startsWith('http://') || path.startsWith('https://') ? path : `${this.base}${path.startsWith('/') ? '' : '/'}${path}`;
  }
}

const patterns = new Map<string, RegExp>();

/** `/v1/jobs/:id/files/*` → a regular expression for concrete paths. */
export function routePattern(path: string): RegExp {
  let pattern = patterns.get(path);
  if (!pattern) {
    const source = path
      .split('/')
      .map((segment) => {
        if (segment === '*') return '.+';
        if (segment.startsWith(':')) {
          const custom = /^:[A-Za-z0-9_]+\((.*)\)$/.exec(segment);
          return custom ? `(?:${custom[1]})` : '[^/]+';
        }
        return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('/');
    pattern = new RegExp(`^${source}$`);
    patterns.set(path, pattern);
  }
  return pattern;
}

export function parseJson(body: Buffer): unknown {
  if (body.length === 0) return undefined;
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

/** The message of an error answer in any of the dialects (Moon-Pie, OpenAI, Anthropic, legacy). */
export function errorText(status: number, parsed: unknown, body: Buffer): string {
  const value = parsed as { error?: { message?: unknown; code?: unknown; type?: unknown } | string; detail?: unknown; message?: unknown } | undefined;
  const inner = value && typeof value.error === 'object' ? value.error : undefined;
  const message = inner?.message ?? (typeof value?.error === 'string' ? value.error : undefined) ?? value?.detail ?? value?.message ?? body.toString('utf8').slice(0, 300);
  const code = inner?.code ?? inner?.type;
  return `${status}${typeof code === 'string' && code ? ` ${code}` : ''}: ${typeof message === 'string' ? message : JSON.stringify(message)}`;
}

export function answerError(status: number, parsed: unknown, body: Buffer): ApiError {
  return new ApiError(status >= 400 && status < 600 ? status : 502, 'upstream_error', errorText(status, parsed, body));
}
