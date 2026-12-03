/** The mock server's router and response helpers. Handlers return real `Response` objects. */
import type { Role } from '../types';
import { HEADER_INCOGNITO, parseIncognitoHeader } from '../types';

export interface MockFlags {
  /** `?mockAuth=out`: start logged out. */
  loggedOut: boolean;
  /** `?mockSetup=1`: first-run setup not completed. */
  setup: boolean;
  /** `?mockSetup=token`: setup is not complete and the request does not look local, so the wizard needs the token. */
  setupToken?: boolean;
  /** `?mockRole=`: role of the logged-in user. */
  role: Role;
  /** `?mockOffline=1`: the monitor stream fails. */
  offline: boolean;
  /** `?mockEmpty=1`: lists come back empty. */
  empty: boolean;
  /** `?mockAccount=password|email`: the signed-in user still has that account step to do. */
  account?: 'password' | 'email';
}

export interface Ctx {
  method: string;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  headers: Headers;
  /** Parsed JSON body ({} when none). */
  body: Record<string, unknown>;
  signal: AbortSignal | null;
}

export type Handler = (ctx: Ctx) => Response | Promise<Response>;

interface Route {
  method: string;
  parts: string[];
  /** Last segment is `*name`: swallows the rest of the path. */
  wildcard: boolean;
  handler: Handler;
}

let requestSeq = 0;
function baseHeaders(extra?: Record<string, string>): Record<string, string> {
  requestSeq++;
  return { 'X-MoonPie-Request-Id': `req_mock${requestSeq.toString(36).padStart(6, '0')}`, ...extra };
}

export function json(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), { status, headers: baseHeaders({ 'Content-Type': 'application/json', ...headers }) });
}

export const ok = (): Response => json({ ok: true });

/** What the real server sends when a handler returns nothing. */
export const noContent = (): Response => new Response(null, { status: 204, headers: baseHeaders() });

export function text(body: string, contentType = 'text/plain; charset=utf-8', status = 200): Response {
  return new Response(body, { status, headers: baseHeaders({ 'Content-Type': contentType }) });
}

export function binary(body: Uint8Array | Blob, contentType: string, headers?: Record<string, string>): Response {
  return new Response(body as BodyInit, { status: 200, headers: baseHeaders({ 'Content-Type': contentType, ...headers }) });
}

/** Moon-Pie dialect error. `param` names the request field the error is about, when the real server does. */
export function err(status: number, code: string, message: string, headers?: Record<string, string>, param?: string): Response {
  return json({ error: param ? { code, message, param } : { code, message } }, status, headers);
}
/** OpenAI dialect error. */
export function errOpenAI(status: number, code: string, message: string, type = 'invalid_request_error'): Response {
  return json({ error: { message, type, code, param: null } }, status);
}
/** Anthropic dialect error. */
export function errAnthropic(status: number, type: string, message: string): Response {
  return json({ type: 'error', error: { type, message } }, status);
}

export const notFound = (what = 'Not found'): Response => err(404, 'not_found', what);

export interface SseSink {
  /** Send `data: <json>` (with an optional event name). */
  send(data: unknown, event?: string): void;
  /** Send a raw `data:` payload, e.g. `[DONE]`. */
  raw(data: string): void;
  comment(text: string): void;
  close(): void;
  readonly closed: boolean;
  /** Resolves after `ms`, or immediately once the stream is closed. */
  sleep(ms: number): Promise<void>;
}

/**
 * Build a `text/event-stream` response. `run` produces events; when the consumer aborts (signal or reader cancel)
 * `sink.closed` turns true, pending sleeps resolve and `onClose` callbacks run, so producers stop promptly.
 */
export function sse(ctx: Pick<Ctx, 'signal'>, run: (sink: SseSink, onClose: (fn: () => void) => void) => void | Promise<void>, headers?: Record<string, string>): Response {
  const encoder = new TextEncoder();
  let closed = false;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const closers: (() => void)[] = [];
  const wakers = new Set<() => void>();

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    for (const fn of closers.splice(0)) {
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
    for (const w of [...wakers]) w();
    try {
      controller?.close();
    } catch {
      /* already closed or cancelled */
    }
  };
  const write = (s: string): void => {
    if (closed || !controller) return;
    try {
      controller.enqueue(encoder.encode(s));
    } catch {
      shutdown();
    }
  };
  const sink: SseSink = {
    send: (data, event) => write(`${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`),
    raw: (data) => write(`data: ${data}\n\n`),
    comment: (t) => write(`: ${t}\n\n`),
    close: shutdown,
    get closed() {
      return closed;
    },
    sleep: (ms) =>
      new Promise<void>((resolve) => {
        if (closed) return resolve();
        const done = (): void => {
          clearTimeout(timer);
          wakers.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        wakers.add(done);
      }),
  };
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      if (ctx.signal) {
        if (ctx.signal.aborted) return shutdown();
        ctx.signal.addEventListener('abort', shutdown, { once: true });
      }
      Promise.resolve()
        .then(() => run(sink, (fn) => (closed ? fn() : closers.push(fn))))
        .catch(() => shutdown());
    },
    cancel() {
      shutdown();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: baseHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', ...headers }),
  });
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export class Router {
  private routes: Route[] = [];

  /** Pattern segments: literal, `:name`, or a trailing `*name` that matches the rest (possibly empty). */
  on(method: string, pattern: string, handler: Handler): this {
    const parts = pattern.split('/').filter(Boolean);
    const last = parts[parts.length - 1];
    this.routes.push({ method: method.toUpperCase(), parts, wildcard: last !== undefined && last.startsWith('*'), handler });
    return this;
  }
  get = (p: string, h: Handler): this => this.on('GET', p, h);
  post = (p: string, h: Handler): this => this.on('POST', p, h);
  patch = (p: string, h: Handler): this => this.on('PATCH', p, h);
  put = (p: string, h: Handler): this => this.on('PUT', p, h);
  delete = (p: string, h: Handler): this => this.on('DELETE', p, h);

  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    const segs = pathname.split('/').filter(Boolean).map((s) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    });
    let pathMatched = false;
    for (const r of this.routes) {
      const params: Record<string, string> = {};
      const n = r.wildcard ? r.parts.length - 1 : r.parts.length;
      if (r.wildcard ? segs.length < n : segs.length !== n) continue;
      let good = true;
      for (let i = 0; i < n; i++) {
        const p = r.parts[i] as string;
        const s = segs[i] as string;
        if (p.startsWith(':')) params[p.slice(1)] = s;
        else if (p !== s) {
          good = false;
          break;
        }
      }
      if (!good) continue;
      if (r.wildcard) params[(r.parts[n] as string).slice(1)] = segs.slice(n).join('/');
      pathMatched = true;
      if (r.method === method) return { handler: r.handler, params };
    }
    return pathMatched ? { handler: () => err(405, 'method_not_allowed', 'Method not allowed.'), params: {} } : null;
  }

  /** Answer a request. Unknown paths get a Moon-Pie 404. Handler exceptions become a 500. */
  async handle(method: string, url: URL, headers: Headers, bodyText: string | null, signal: AbortSignal | null): Promise<Response> {
    const m = this.match(method.toUpperCase(), url.pathname);
    if (!m) return err(404, 'not_found', `No mock route for ${method} ${url.pathname}.`);
    const refused = incognitoRefusal(method, url.pathname, headers);
    if (refused) return refused;
    let body: Record<string, unknown> = {};
    if (bodyText) {
      try {
        const parsed: unknown = JSON.parse(bodyText);
        if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
      } catch {
        return err(400, 'bad_json', 'The request body is not valid JSON.');
      }
    }
    try {
      return await m.handler({ method: method.toUpperCase(), path: url.pathname, params: m.params, query: url.searchParams, headers, body, signal });
    } catch (e) {
      return err(500, 'mock_error', e instanceof Error ? e.message : 'Mock handler failed.');
    }
  }
}

/** What the real server refuses in incognito (409 `incognito_unavailable`): things that are stored by design. */
const STORED_BY_DESIGN: [method: string, path: RegExp, what: string][] = [
  ['POST', /^(\/api\/studio)?\/v1\/audio\/voices$/, 'a saved voice'],
  ['POST', /^(\/api\/studio)?\/v1\/audio\/voices\/blends$/, 'a saved blend'],
  ['POST', /^\/v1\/avatars\/(presets|looks|voices|voices\/from-call)$/, 'an avatar character, look or voice'],
  ['POST', /^\/v1\/batches$/, 'a batch'],
  ['POST', /^\/api\/schedules$/, 'a schedule'],
];

/** The incognito tag of a mock request: null for an ordinary one (as `parseIncognitoHeader`). */
export function incognitoTag(headers: Headers): { session: string | null } | null | { error: string } {
  return parseIncognitoHeader(headers.get(HEADER_INCOGNITO));
}

/** 400 for a bad `X-MoonPie-Incognito`, 409 for what incognito cannot make, else null. */
export function incognitoRefusal(method: string, path: string, headers: Headers): Response | null {
  const tag = incognitoTag(headers);
  if (!tag) return null;
  if ('error' in tag) return err(400, 'invalid_request', tag.error);
  const hit = STORED_BY_DESIGN.find(([m, p]) => m === method.toUpperCase() && p.test(path));
  return hit ? err(409, 'incognito_unavailable', `${hit[2]} cannot be made in incognito: it is stored by design. Leave incognito to do this.`) : null;
}

/** Field readers for untyped request bodies. */
export const S = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
export const N = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);
export const B = (v: unknown, d = false): boolean => (typeof v === 'boolean' ? v : v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : d);
export const A = <T = unknown>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
