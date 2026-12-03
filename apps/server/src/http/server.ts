import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { requestContext } from '../util/request-context.js';
import { runIncognito } from '../incognito.js';
import type { Socket } from 'node:net';
import { Transform } from 'node:stream';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { inject } from 'light-my-request';
import { HEADER_INCOGNITO, HEADER_REQUEST_ID, MAX_BODY_BYTES, SESSION_COOKIE, parseIncognitoHeader, type Dialect, type ListenerConfig, type Profile } from '@moonpie/shared';
import { checkAccountRate } from '../auth/accounts.js';
import { authorize, presentedKey } from '../auth/guard.js';
import { principalActor } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { randomId } from '../util/crypto.js';
import { errorMessage } from '../util/misc.js';
import { clientAddress, type ClientAddress } from './client-ip.js';
import { API_V1_ALIAS, ApiError, HEADER_ANTHROPIC_REQUEST_ID, dialectForPath, errorBody, toApiError } from './errors.js';
import { HostGuard } from './host-check.js';
import { sessionProfile, type RouteContext, type RouteDef } from './registry.js';
import { applyCors, applySecurityHeaders, parseCookies } from './security.js';
import { serveStatic } from './static.js';

/** Hard ceiling Fastify enforces while reading a body; the live per-route limit is checked before that. */
const BODY_CEILING = MAX_BODY_BYTES;
/** Longest pause inside a request body before the request is dropped. */
const BODY_IDLE_MS = 60_000;

interface RequestTag {
  listener: string;
  profile: Profile;
  client: ClientAddress;
  requestId: string;
}

const TAG = Symbol('moonpie.request');
type TaggedRequest = IncomingMessage & { [TAG]?: RequestTag };

interface RouteState {
  def: RouteDef | null;
  rc: RouteContext | null;
  /** Bytes of body this request may send; enforced while the body is read. */
  bodyLimit: number;
}

/** Counts a request body as it arrives and fails the moment it passes the limit, so nothing beyond it is buffered. */
export class BodyLimiter extends Transform {
  receivedEncodedLength = 0;

  private idle: NodeJS.Timeout | null = null;

  constructor(
    private readonly limit: number,
    private readonly idleMs = BODY_IDLE_MS,
  ) {
    super();
    this.arm();
    this.once('close', () => this.idle && clearTimeout(this.idle));
  }

  /** A body that stops arriving is abandoned: a client cannot hold a request (and its buffer) open by trickling. */
  private arm(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.destroy(new ApiError(408, 'invalid_request', 'the request body stopped arriving')), this.idleMs);
    this.idle.unref();
  }

  override _flush(done: () => void): void {
    if (this.idle) clearTimeout(this.idle);
    done();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null, data?: Buffer) => void): void {
    this.arm();
    this.receivedEncodedLength += chunk.length;
    if (this.receivedEncodedLength > this.limit) done(new ApiError(413, 'payload_too_large', `request body is larger than the ${this.limit} byte limit of this route`));
    else done(null, chunk);
  }
}

declare module 'fastify' {
  interface FastifyRequest {
    moonpie: RouteState;
  }
}

/**
 * A `Host` header or a `hosts` key in the form they are compared in: lower case (host names are case-insensitive),
 * without the port and without a trailing dot. `[::1]:7700` keeps its brackets.
 */
export function normalizeHostName(value: string): string {
  let host = value.trim().toLowerCase();
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 0 ? host.slice(0, end + 1) : host;
  }
  host = host.replace(/:\d*$/, '');
  return host.replace(/\.+$/, '');
}

/** The `hosts` map with its keys normalized like the `Host` header is, so `API.Example.com` matches too. */
export function normalizeHostMap(hosts: Record<string, Profile>): Record<string, Profile> {
  return Object.fromEntries(Object.entries(hosts).map(([host, profile]) => [normalizeHostName(host), profile]));
}

function pathnameOf(url: string | undefined): string {
  const raw = url ?? '/';
  const q = raw.indexOf('?');
  return q < 0 ? raw : raw.slice(0, q);
}

/**
 * A URL for the log with its secret segment replaced: the token of an inbound webhook URL (`/hooks/in/<token>`) and
 * of a share link (`/s/<token>`, `/api/share/<token>...`, and the passcode ticket in `?k=`).
 */
export function redactInboundToken(url: string | undefined): string | undefined {
  return url?.replace(/^(\/hooks\/in\/|\/s\/|\/api\/share\/)[^/?#]*/i, '$1[redacted]').replace(/^(\/api\/share\/[^?#]*\?(?:[^#]*&)?k=)[^&#]*/i, '$1[redacted]');
}

function tagOf(req: FastifyRequest): RequestTag {
  const tag = (req.raw as TaggedRequest)[TAG];
  if (!tag) throw new Error('request reached a router without passing a listener');
  return tag;
}

/** A request made inside the server (`ctx.dispatch`), on behalf of a request that came in on a listener. */
export interface InternalRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path and query string. */
  url: string;
  /** The request it is made for: its listener, profile and client address are reused. */
  from: Pick<RouteContext, 'listener' | 'profile' | 'client'>;
  /** Headers to send (the caller's credential among them). */
  headers: Record<string, string>;
  /** A JSON body (sent as `application/json`). */
  body?: unknown;
}

export interface InternalResponse {
  status: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: Buffer;
}

/**
 * The HTTP front: one router per profile, built from the route registry, and one socket per configured listener.
 * A listener hands each request to the router of its profile (or of the profile its `Host` header maps to), so a
 * route that a profile does not expose cannot be reached through it at all.
 */
export class HttpServer {
  private readonly routers = new Map<Profile, { app: FastifyInstance; handle: (req: IncomingMessage, res: ServerResponse) => void }>();
  private readonly servers: { config: ListenerConfig; server: Server }[] = [];
  private readonly sockets = new Set<Socket>();
  private active = 0;
  private draining = false;
  /** `hosts` as it was at start: a change needs a restart, like the listeners it narrows. */
  private hosts: Record<string, Profile> = {};

  /** SEC-F01: the `Host` allow-list of `full` and `public-ui` listeners (`settings.network.host_check`). */
  private readonly hostGuard: HostGuard;

  constructor(private readonly ctx: AppContext) {
    ctx.dispatch = (request) => this.dispatch(request);
    this.hostGuard = new HostGuard(
      () => ctx.config.value,
      (host, mode) => ctx.log.warn({ host, mode }, mode === 'enforce' ? 'refused a request for a host name this server is not known by (421)' : 'a request named a host this server is not known by; host_check would refuse it'),
    );
  }

  /**
   * `ctx.dispatch`: the request goes to the router of `from.profile` tagged with the listener and client address of
   * the request it is made for, so authentication, scopes, rate limits and the per-address checks see the same caller.
   */
  async dispatch(request: InternalRequest): Promise<InternalResponse> {
    const router = this.routers.get(request.from.profile);
    if (!router) throw new ApiError(404, 'not_found', 'not found');
    const requestId = `req_${randomId(20)}`;
    const payload = request.body === undefined ? undefined : JSON.stringify(request.body);
    const headers: Record<string, string> = { ...request.headers };
    if (payload !== undefined) headers['content-type'] = 'application/json';
    const answer = await inject(
      (req, res) => {
        (req as TaggedRequest)[TAG] = { listener: request.from.listener, profile: request.from.profile, client: request.from.client, requestId };
        res.setHeader(HEADER_REQUEST_ID, requestId);
        requestContext.run({ requestId }, () => router.handle(req, res));
      },
      { method: request.method, url: request.url, headers, ...(payload !== undefined ? { payload } : {}), remoteAddress: request.from.client.ip },
    );
    return { status: answer.statusCode, headers: answer.headers, body: answer.rawPayload };
  }

  private bodyLimitFor(def: RouteDef): number {
    const limits = this.ctx.config.settings.limits;
    if (def.bodyLimit === 'llm') return limits.llm_body_bytes;
    return typeof def.bodyLimit === 'number' ? def.bodyLimit : limits.body_bytes;
  }

  /**
   * Who a valid API key, or (on `full`) a live session cookie, belongs to: `key:<id>`, `user:<id>`, or null. No scope,
   * CSRF or IP rule: only "is this a known caller".
   */
  private presentedCredential(req: IncomingMessage, profile: Profile): string | null {
    const key = presentedKey(req);
    if (key) {
      const lookup = this.ctx.keys.verify(key);
      return lookup.ok ? `key:${lookup.key.id}` : null;
    }
    if (!sessionProfile(profile)) return null;
    const cookie = req.headers.cookie;
    const sessionId = parseCookies(Array.isArray(cookie) ? cookie[0] : cookie)[SESSION_COOKIE];
    const session = sessionId ? this.ctx.sessions.find(sessionId) : null;
    return session ? `user:${session.userId}` : null;
  }

  private presentsCredential(req: IncomingMessage, profile: Profile): boolean {
    return this.presentedCredential(req, profile) !== null;
  }

  private async buildRouter(profile: Profile): Promise<void> {
    const ctx = this.ctx;
    let handle: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;
    const app = Fastify({
      logger: false,
      bodyLimit: BODY_CEILING,
      trustProxy: false,
      routerOptions: { ignoreTrailingSlash: true },
      // The listeners own the sockets; Fastify only routes.
      serverFactory: (handler) => {
        handle = handler;
        return createServer();
      },
    });
    app.decorateRequest('moonpie', null as unknown as RouteState);
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    // JSON is parsed by Fastify's own parser, except on routes that want the exact bytes (`rawBody`).
    const parseJson = app.getDefaultJsonParser('error', 'error');
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
      if (req.moonpie?.def?.rawBody) done(null, body);
      else parseJson(req, (body as Buffer).toString('utf8'), done);
    });

    app.addHook('onRequest', async (req, reply) => {
      const tag = tagOf(req);
      const def = (req.routeOptions.config as { def?: RouteDef }).def ?? null;
      // Until a route and a credential say otherwise, a body may be as large as the default limit and no larger.
      req.moonpie = { def, rc: null, bodyLimit: ctx.config.settings.limits.body_bytes };
      ctx.limits.checkIp(tag.client.ip);
      if (!def) return;
      let limit = this.bodyLimitFor(def);
      // A route registered `public` (login, and the routes that authenticate in their handler) would otherwise let
      // anyone make the server buffer its whole upload limit before a credential is looked at. Only a caller that
      // presents a valid key or session may send more than the default.
      if (def.auth === 'public' && limit > req.moonpie.bodyLimit && !this.presentsCredential(req.raw, tag.profile)) limit = req.moonpie.bodyLimit;
      // The credential first: a caller without one learns that, whatever it tried to send.
      const principal = authorize(ctx, def, req.raw, tag.client, tag.profile);
      const length = Number(req.headers['content-length'] ?? 0);
      if (length > limit) {
        if (def.auth === 'public' && limit < this.bodyLimitFor(def)) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
        throw new ApiError(413, 'payload_too_large', `request body is larger than the ${limit} byte limit of this route`);
      }
      req.moonpie.bodyLimit = limit;
      // Read (and refuse a bad or switched-off) incognito header before anything below records the request.
      const incognito = ctx.incognito.tagOf(req.headers[HEADER_INCOGNITO]);
      if (principal?.kind === 'key') {
        try {
          ctx.limits.checkKey(principal.key);
        } catch (error) {
          // A request refused by the key's own limit never reaches a handler, so it is recorded here: the key's
          // usage counts it as failed and it shows in the request log (status 429), which is how an owner sees
          // that a limit is biting.
          if (error instanceof ApiError && error.status === 429) {
            ctx.usage.recordRequest({
              id: tag.requestId, time: Date.now() / 1000, key_id: principal.key.id, user_id: null, model: null, route: def.path, kind: 'refused',
              class: null, status: 429, stream: false, queue_wait_ms: 0, ttft_ms: null, duration_ms: 0, prompt_tokens: 0, cached_tokens: 0,
              output_tokens: 0, tokens_per_s: null, finish_reason: null, error: error.code, replica: null, batch_id: null, client_ip: incognito ? null : tag.client.ip,
              incognito: incognito !== null,
            });
          }
          throw error;
        }
      }
      if (def.generation) {
        checkAccountRate(ctx, principal);
        ctx.limits.checkGlobal();
      }
      if (def.stream) {
        // Refused here, before the handler can open the stream. A route that authenticates in its handler has no
        // principal yet: the credential it was sent still names the subject (a wrong one counts by address only,
        // for the moment it takes the handler to refuse it). `close` comes however the response ends: the stream
        // finished, the client left, an error was answered instead, or the server is draining.
        const release = ctx.streams.acquire(principal ? principalActor(principal) : this.presentedCredential(req.raw, tag.profile), tag.client.ip);
        reply.raw.once('close', release);
      }
      req.moonpie.rc = { req, reply, principal, client: tag.client, requestId: tag.requestId, profile: tag.profile, listener: tag.listener, incognito };
    });

    // Chunked bodies carry no Content-Length (and a Content-Length can lie): the limit is enforced on the bytes as
    // they arrive, so a body is never buffered beyond it, whatever the route and whoever the caller.
    app.addHook('preParsing', async (req, _reply, payload) => {
      const limiter = new BodyLimiter(req.moonpie?.bodyLimit ?? ctx.config.settings.limits.body_bytes);
      payload.once('error', (error) => limiter.destroy(error));
      return payload.pipe(limiter);
    });

    app.setErrorHandler((error, req, reply) => {
      const def = req.moonpie?.def ?? null;
      const dialect: Dialect = def?.dialect ?? (def ? 'moonpie' : dialectForPath(pathnameOf(req.raw.url)));
      this.sendError(req, reply, dialect, error, def);
    });

    app.setNotFoundHandler((req, reply) => {
      const pathname = pathnameOf(req.raw.url);
      const webDir = ctx.config.value.web.dir;
      const isPage = (req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/') && !pathname.startsWith('/v1/');
      // `full` serves the whole web UI; a `studio:<kind>` listener serves the single-studio page of the same build at
      // `/` (the legacy hostnames keep showing a studio). Registered routes (`/docs`, `/health`, `/v1/*`) come first.
      const page = sessionProfile(profile) ? 'index.html' : profile.startsWith('studio:') ? 'studio.html' : null;
      if (page && webDir && isPage) {
        reply.hijack();
        if (serveStatic(reply.raw, webDir, pathname, req.method === 'HEAD', page)) return;
        reply.raw.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify(errorBody('moonpie', new ApiError(404, 'not_found', 'not found'))));
        return;
      }
      this.sendError(req, reply, dialectForPath(pathname), new ApiError(404, 'not_found', `no route ${req.method} ${pathname}`));
    });

    // A second line behind the limiter above.
    app.addHook('preHandler', (req, _reply, done) => {
      const body: unknown = req.body;
      done(Buffer.isBuffer(body) && body.length > req.moonpie.bodyLimit ? new ApiError(413, 'payload_too_large', 'request body is too large for this route') : undefined);
    });

    const register = (target: FastifyInstance, def: RouteDef): void => {
      // On a `full` listener every `/v1/*` route is also served at `/api/v1/*`. The web UI calls that alias, because
      // a tunnel may send `/v1/*` of the UI's hostname to a `public-api` listener, where the session cookie is not a
      // credential (a remotely-managed Cloudflare tunnel with an `^/v1` rule does exactly that).
      const urls = sessionProfile(profile) && def.path.startsWith('/v1/') ? [def.path, `${API_V1_ALIAS}${def.path}`] : [def.path];
      for (const url of urls) {
        target.route({
          method: def.method,
          url,
          config: { def },
          handler: async (req, reply) => {
            const rc = req.moonpie.rc;
            if (!rc) throw new Error(`route ${def.method} ${def.path} ran without a request context`);
            const result = await runIncognito(rc.incognito, () => def.handler(rc));
            if (reply.sent || reply.raw.headersSent) return reply;
            if (result === undefined) return reply.code(204).send();
            return reply.send(result);
          },
        });
      }
    };
    const defs = ctx.routes.forProfile(profile);
    for (const def of defs) if (!def.streamBody) register(app, def);
    const streamed = defs.filter((def) => def.streamBody);
    if (streamed.length) {
      // Their own context: a body that is not JSON is handed over unread (the preParsing limiter still bounds it).
      await app.register(async (child) => {
        child.removeContentTypeParser('*');
        child.addContentTypeParser('*', (_req, payload, done) => done(null, payload));
        for (const def of streamed) register(child, def);
      });
    }
    await app.ready();
    if (!handle) throw new Error('fastify did not provide a request handler');
    this.routers.set(profile, { app, handle });
  }

  private sendError(req: FastifyRequest, reply: FastifyReply, dialect: Dialect, error: unknown, def: RouteDef | null = null): void {
    const apiError = toApiError(error);
    if (apiError.status >= 500 && apiError.code === 'internal_error') {
      this.ctx.log.error({ err: error, route: redactInboundToken(req.moonpie?.rc?.incognito ? pathnameOf(req.raw.url) : req.raw.url), request_id: (req.raw as TaggedRequest)[TAG]?.requestId }, 'request failed');
    }
    if (reply.raw.headersSent) {
      reply.raw.end();
      return;
    }
    if (apiError.retryAfterS !== null) void reply.header('Retry-After', String(Math.ceil(apiError.retryAfterS)));
    if (def?.renderError) {
      const custom = def.renderError(apiError);
      for (const [name, value] of Object.entries(custom.headers ?? {})) void reply.header(name, value);
      void reply.code(custom.status ?? (apiError.status === 499 ? 400 : apiError.status)).type('application/json').send(custom.body);
      return;
    }
    void reply.code(apiError.status === 499 ? 400 : apiError.status).type('application/json').send(errorBody(dialect, apiError, (req.raw as TaggedRequest)[TAG]?.requestId));
  }

  private effectiveProfile(listener: ListenerConfig, req: IncomingMessage): Profile {
    if (listener.profile !== 'full') return listener.profile;
    return this.hosts[normalizeHostName(req.headers.host ?? '')] ?? 'full';
  }

  private onRequest(listener: ListenerConfig, req: IncomingMessage, res: ServerResponse): void {
    const ctx = this.ctx;
    const profile = this.effectiveProfile(listener, req);
    const client = clientAddress(req, ctx.proxyTrust);
    const requestId = `req_${randomId(20)}`;
    const pathname = pathnameOf(req.url);
    if (!this.hostGuard.check(listener.profile, req.headers.host)) {
      res.setHeader(HEADER_REQUEST_ID, requestId);
      res.setHeader('Connection', 'close');
      res.writeHead(421, { 'Content-Type': 'application/json' }).end(
        JSON.stringify(errorBody(dialectForPath(pathname), new ApiError(421, 'misdirected_request', 'this server does not answer to that host name (settings.network.host_check)'), requestId)),
      );
      return;
    }
    (req as TaggedRequest)[TAG] = { listener: listener.name, profile, client, requestId };
    res.setHeader(HEADER_REQUEST_ID, requestId);
    // The Anthropic SDKs read the request id from `request-id`: every answer on an Anthropic path carries it, errors
    // raised before a route is matched (auth, rate limit, 404) and streams included.
    if (dialectForPath(pathname) === 'anthropic') res.setHeader(HEADER_ANTHROPIC_REQUEST_ID, requestId);
    applySecurityHeaders(res, pathname, profile, client.https);
    if (this.draining) {
      res.setHeader('Connection', 'close');
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' }).end(
        JSON.stringify(errorBody(dialectForPath(pathname), new ApiError(503, 'model_unavailable', 'the server is restarting'), requestId)),
      );
      return;
    }
    if (applyCors(req, res, ctx.config.settings)) return;
    const router = this.routers.get(profile);
    if (!router) {
      res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify(errorBody('moonpie', new ApiError(404, 'not_found', 'not found'))));
      return;
    }
    this.active += 1;
    const started = Date.now();
    // An incognito request leaves no client address in the server log either (its path never holds a prompt).
    const incognito = parseIncognitoHeader(req.headers[HEADER_INCOGNITO]) !== null;
    res.once('close', () => {
      this.active -= 1;
      ctx.log.debug({ request_id: requestId, listener: listener.name, profile, method: req.method, path: redactInboundToken(pathname), status: res.statusCode, ms: Date.now() - started, ...(incognito ? { incognito: true } : { ip: client.ip }) }, 'request');
    });
    requestContext.run({ requestId }, () => router.handle(req, res));
  }

  /** Build the routers and bind every configured listener. Fails as a whole if any address cannot be bound. */
  async start(): Promise<void> {
    const ctx = this.ctx;
    const config = ctx.config.value;
    ctx.routes.seal();
    this.hosts = normalizeHostMap(config.hosts);
    // The map is consulted on `full` listeners only (a host name can narrow what a listener serves, never widen it).
    if (Object.keys(this.hosts).length > 0 && !config.listeners.some((listener) => listener.profile === 'full')) {
      ctx.log.warn({ hosts: Object.keys(this.hosts) }, 'the hosts map has entries but no listener has the full profile, so none of them can apply');
    }
    const profiles = new Set<Profile>([...config.listeners.map((listener) => listener.profile), ...Object.values(config.hosts)]);
    for (const profile of profiles) await this.buildRouter(profile);
    for (const listener of config.listeners) {
      const server = createServer((req, res) => this.onRequest(listener, req, res));
      // Generations and SSE streams run for minutes: no request timeout, and headers must still arrive promptly.
      server.requestTimeout = 0;
      server.headersTimeout = 30_000;
      server.keepAliveTimeout = 65_000;
      server.on('connection', (socket) => {
        this.sockets.add(socket);
        socket.once('close', () => this.sockets.delete(socket));
      });
      server.on('upgrade', (req, socket, head) => {
        const profile = this.effectiveProfile(listener, req);
        const upgrade = ctx.routes.upgradeFor(profile, pathnameOf(req.url));
        if (!this.hostGuard.check(listener.profile, req.headers.host)) {
          socket.end('HTTP/1.1 421 Misdirected Request\r\nConnection: close\r\n\r\n');
          return;
        }
        if (!upgrade || this.draining) {
          socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          return;
        }
        upgrade.handler(req, socket, head, profile);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', (error) => reject(new Error(`listener ${listener.name} could not bind ${listener.host}:${listener.port}: ${errorMessage(error)}`)));
        server.listen(listener.port, listener.host, () => resolve());
      });
      this.servers.push({ config: listener, server });
      ctx.listeners.push({ name: listener.name, host: listener.host, port: listener.port, profile: listener.profile });
      ctx.log.info({ listener: listener.name, host: listener.host, port: listener.port, profile: listener.profile }, 'listening');
    }
  }

  /** Stop accepting, let running requests finish for up to `drainMs`, then close what is left. */
  async stop(drainMs = 10_000): Promise<void> {
    this.draining = true;
    for (const { server } of this.servers) {
      server.close();
      server.closeIdleConnections();
    }
    const deadline = Date.now() + drainMs;
    while (this.active > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    for (const socket of this.sockets) socket.destroy();
    for (const { app } of this.routers.values()) await app.close();
    this.servers.length = 0;
    this.routers.clear();
  }
}
