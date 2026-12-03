/**
 * Real transport. Same origin, session cookie, CSRF header on state-changing requests.
 * The mock server intercepts `fetch`, so this file runs unchanged in mock mode.
 */
import { HEADER_CSRF, HEADER_PRIORITY, HEADER_QUEUE_POSITION, HEADER_REQUEST_ID } from './types';
import type { PriorityClass } from './types';
import { HEADER_INCOGNITO, MODEL_LOADING_MAX_WAIT_MS, abortableSleep, modelLoadingOf } from '@moonpie/shared';
import { endLoadingWait, noteLoadingWait } from './loading';

export type { Dialect } from './types';
import type { Dialect } from './types';
export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined;

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  /** Error shape the route uses. Parsing is tolerant of all three; this only picks the fallback code. */
  dialect?: Dialect;
  headers?: Record<string, string>;
  priority?: PriorityClass;
  /** `text` returns the body as a string instead of parsing JSON. */
  as?: 'json' | 'text';
  /**
   * Incognito session of this request (`X-MoonPie-Incognito`): an `inc_...` id makes it incognito, null makes it an
   * ordinary request even while a page has incognito on, undefined follows `setActiveIncognito`.
   */
  incognito?: string | null;
}

export interface ApiErrorInit {
  status: number;
  code: string;
  message: string;
  retryAfter?: number;
  requestId?: string;
  /** Request field the error is about, when the server names one (for example `totp` at sign-in). */
  param?: string;
  /** Fields the server put beside `error` in the body (a passkey challenge at sign-in). */
  extra?: Record<string, unknown>;
}

/** The one error every API call rejects with. `status` 0 means the request never got an answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfter?: number;
  readonly requestId?: string;
  readonly param?: string;
  readonly extra?: Record<string, unknown>;

  constructor(init: ApiErrorInit) {
    super(init.message);
    this.name = 'ApiError';
    this.status = init.status;
    this.code = init.code;
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.param !== undefined) this.param = init.param;
    if (init.extra !== undefined) this.extra = init.extra;
  }

  get isAuth(): boolean {
    return this.status === 401;
  }
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

export function isAbortError(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError';
}

const STATUS_CODES: Record<number, string> = {
  400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large',
  422: 'invalid', 429: 'rate_limited', 500: 'server_error', 502: 'bad_gateway', 503: 'unavailable', 504: 'timeout',
};

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : typeof v === 'number' ? String(v) : undefined;
}

/** `Retry-After` is seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, n);
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : Math.max(0, Math.round((t - now) / 1000));
}

/**
 * How long to hold off before opening a stream again after this error: the server's `Retry-After` on a 429 (a stream
 * cap or a rate limit: 32 open streams per credential, 64 per address), else `fallbackMs`.
 */
export function retryDelayMs(e: unknown, fallbackMs: number): number {
  if (e instanceof ApiError && e.status === 429) return Math.max(fallbackMs, (e.retryAfter ?? 5) * 1000);
  return fallbackMs;
}

/**
 * Turn an error response of any of the three dialects into one `ApiError`:
 * OpenAI `{error:{message,type,code}}`, Anthropic `{type:'error',error:{type,message}}`, Moon-Pie `{error:{code,message}}`.
 */
export function parseApiError(
  status: number,
  body: unknown,
  headers?: { get(name: string): string | null } | null,
  _dialect?: Dialect,
): ApiError {
  let code: string | undefined;
  let message: string | undefined;
  let param: string | undefined;
  let parsed: unknown = body;
  let bodyRequestId: string | undefined;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = undefined;
      const text = body.trim();
      if (text && !text.startsWith('<')) message = text.slice(0, 500);
    }
  }
  if (typeof parsed === 'object' && parsed !== null) {
    const root = parsed as Record<string, unknown>;
    // The Anthropic dialect names the request in its error body too (`request_id`).
    bodyRequestId = str(root['request_id']);
    const err = root['error'];
    if (typeof err === 'object' && err !== null) {
      const e = err as Record<string, unknown>;
      message = str(e['message']);
      // Moon-Pie and OpenAI carry `code`; OpenAI may have it null and only `type`; Anthropic has only `type`.
      code = str(e['code']) ?? str(e['type']);
      param = str(e['param']);
    } else if (typeof err === 'string') {
      message = err;
      code = str(root['code']);
    } else {
      message = str(root['message']) ?? str(root['detail']);
      code = str(root['code']);
    }
  }
  const init: ApiErrorInit = {
    status,
    code: code ?? STATUS_CODES[status] ?? (status >= 500 ? 'server_error' : 'error'),
    message: message ?? (status === 0 ? 'The server could not be reached.' : `Request failed (${status}).`),
  };
  if (param !== undefined) init.param = param;
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const { error: _error, ...rest } = parsed as Record<string, unknown>;
    if (Object.keys(rest).length > 0) init.extra = rest;
  }
  const retryAfter = parseRetryAfter(headers?.get('Retry-After'));
  if (retryAfter !== undefined) init.retryAfter = retryAfter;
  // Moon-Pie's own header; the Anthropic dialect also answers `request-id` (what its SDKs read).
  const requestId = headers?.get(HEADER_REQUEST_ID) ?? headers?.get('request-id') ?? bodyRequestId;
  if (requestId) init.requestId = requestId;
  return new ApiError(init);
}

let csrfToken: string | null = null;
/** Learned from `/api/auth/me` or login; cleared at logout. */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}
export function getCsrfToken(): string | null {
  return csrfToken;
}

export interface ResponseMeta {
  requestId: string | null;
  queuePosition: number | null;
}

export function readMeta(headers: { get(name: string): string | null }): ResponseMeta {
  const pos = headers.get(HEADER_QUEUE_POSITION);
  const n = pos === null || pos === '' ? NaN : Number(pos);
  return { requestId: headers.get(HEADER_REQUEST_ID), queuePosition: Number.isFinite(n) ? n : null };
}

let lastMeta: ResponseMeta = { requestId: null, queuePosition: null };
/** Headers of the most recent response (for "report a problem" and debugging). */
export function getLastResponseMeta(): ResponseMeta {
  return lastMeta;
}

type UnauthorizedListener = (error: ApiError) => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();
/** Called on any 401 except the auth routes themselves, so the shell can show the login screen. */
export function onUnauthorized(fn: UnauthorizedListener): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

export function buildUrl(path: string, query?: Record<string, QueryValue>): string {
  if (!query) return path;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `${path}${path.includes('?') ? '&' : '?'}${parts.join('&')}` : path;
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface TransportConfig {
  /** Prepended to request paths that start with `/v1/` (the focused studio entry mounts them under `/api/studio`). */
  prefix?: string;
  /** Sent as `Authorization: Bearer`; with a key there is no session, so no cookie and no CSRF header. */
  apiKey?: string | null;
}
let transportPrefix = '';
let transportKey: string | null = null;
/** Point the one transport at another mount and/or authenticate with an API key instead of the session cookie. */
export function configureTransport(config: TransportConfig): void {
  if (config.prefix !== undefined) transportPrefix = config.prefix.replace(/\/+$/, '');
  if (config.apiKey !== undefined) transportKey = config.apiKey || null;
}

let activeIncognito: string | null = null;
/**
 * The incognito session of the page in view (a studio with its Incognito switch on), or null. While set, every
 * `/v1/*` request that does not say otherwise (`RequestOptions.incognito`) carries `X-MoonPie-Incognito` with it.
 * Requests to the app's own routes (`/api/*`: settings, monitor, auth) never do.
 */
export function setActiveIncognito(session: string | null): void {
  activeIncognito = session;
}
export function getActiveIncognito(): string | null {
  return activeIncognito;
}

/**
 * Where a request to `path` goes and the credentials it needs, for callers that must use `fetch` themselves (the
 * `keepalive` request that ends incognito sessions while the tab closes).
 */
export function transportTarget(path: string, method = 'POST'): { url: string; headers: Headers; credentials: RequestCredentials } {
  const headers = new Headers();
  if (transportKey) headers.set('Authorization', `Bearer ${transportKey}`);
  else if (!SAFE.has(method.toUpperCase()) && csrfToken) headers.set(HEADER_CSRF, csrfToken);
  return { url: transportPrefix && path.startsWith('/v1/') ? transportPrefix + path : path, headers, credentials: transportKey ? 'omit' : 'same-origin' };
}

/**
 * A URL `transport` may send the session's credentials to: a relative path, or an absolute URL of this page's own
 * origin. Anything else (another host, `//host/...`, another scheme) would hand the API key or the CSRF token to it.
 */
export function isSameOriginUrl(url: string): boolean {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^[\\/]{2}/.test(url)) return true;
  if (typeof location === 'undefined' || !location.origin || location.origin === 'null') return false;
  try {
    return new URL(url, location.href).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * The one place `fetch` is called. Adds the session cookie and the CSRF header, maps a failed connection and every
 * non-2xx answer to `ApiError`, records the response headers, and tells the shell about a 401.
 */
export async function transport(url: string, init: RequestInit = {}, dialect?: Dialect): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  // Incognito: an explicit header wins ("0" means "ordinary, whatever the page says" and is not sent); otherwise the
  // session of the page in view goes on every `/v1/*` request.
  const marked = headers.get(HEADER_INCOGNITO);
  if (marked !== null) {
    if (marked === '' || marked === '0') headers.delete(HEADER_INCOGNITO);
  } else if (activeIncognito && url.startsWith('/v1/')) headers.set(HEADER_INCOGNITO, activeIncognito);
  if (transportPrefix && url.startsWith('/v1/')) url = transportPrefix + url;
  // Before any credential is attached: only this origin gets the key, the cookie or the CSRF token.
  if (!isSameOriginUrl(url)) throw new ApiError({ status: 0, code: 'cross_origin', message: 'Refused to send a request to another site with your credentials.' });
  if (transportKey) {
    if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${transportKey}`);
  } else if (!SAFE.has(method) && csrfToken && !headers.has(HEADER_CSRF)) headers.set(HEADER_CSRF, csrfToken);
  const pathname = url.replace(/^[a-z]+:\/\/[^/]+/i, '').split('?')[0] ?? url;
  // A cold model on a synchronous route answers `503 model_loading` with `Retry-After` (a proxy would cut a request
  // held open for minutes): the same request is sent again when the server says, for up to 10 minutes, unless the
  // caller aborts or the user stops waiting (loading.ts). A body that is a stream cannot be sent twice.
  const replayable = !(typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream);
  const started = Date.now();
  let wait: { id: number; stop: AbortController } | null = null;
  try {
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(url, { ...init, method, headers, credentials: transportKey ? 'omit' : 'same-origin' });
      } catch (e) {
        if (isAbortError(e)) throw e;
        throw new ApiError({ status: 0, code: 'network', message: 'The server could not be reached.' });
      }
      lastMeta = readMeta(res.headers);
      if (res.ok) return res;
      let text = '';
      try {
        text = await res.text();
      } catch {
        /* body unreadable: fall back to the status */
      }
      const err = parseApiError(res.status, text, res.headers, dialect);
      if (res.status === 401 && !pathname.startsWith('/api/auth/') && !pathname.startsWith('/api/setup/')) for (const fn of unauthorizedListeners) fn(err);
      const loading = res.status === 503 && replayable ? modelLoadingOf(503, safeJson(text), err.retryAfter ?? null) : null;
      if (!loading || Date.now() - started + loading.retryAfterS * 1000 > MODEL_LOADING_MAX_WAIT_MS) throw err;
      const stop: AbortController = wait?.stop ?? new AbortController();
      const now = Date.now();
      const id = noteLoadingWait({
        ...(wait ? { id: wait.id } : {}),
        path: pathname, model: loading.model, etaS: loading.etaS, message: loading.message, startedAt: started, estimatedAt: now,
        nextTryAt: now + loading.retryAfterS * 1000, attempt, cancel: () => stop.abort(),
      });
      wait = { id, stop };
      try {
        await abortableSleep(loading.retryAfterS * 1000, init.signal ? eitherSignal(init.signal, stop.signal) : stop.signal);
      } catch (e) {
        // The caller gave up: as any abort. The user stopped waiting: the server's own answer.
        if (init.signal?.aborted) throw e;
        throw err;
      }
    }
  } finally {
    if (wait) endLoadingWait(wait.id);
  }
}

/** Aborted when either is (`AbortSignal.any` where the browser has it). */
function eitherSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const both = new AbortController();
  for (const s of [a, b]) {
    if (s.aborted) both.abort();
    else s.addEventListener('abort', () => both.abort(), { once: true });
  }
  return both.signal;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** `fetch`-shaped wrapper around `transport`, for the typed client of `@moonpie/shared`. */
export const transportFetch: typeof fetch = (input, init) =>
  transport(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, init ?? {});

/** Send a request and return the raw `Response` (used for streams). Rejects with `ApiError` unless 2xx. */
export async function requestRaw(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (typeof FormData !== 'undefined' && opts.body instanceof FormData) body = opts.body;
    else if (opts.body instanceof Uint8Array || opts.body instanceof ArrayBuffer || (typeof Blob !== 'undefined' && opts.body instanceof Blob)) {
      body = opts.body as BodyInit;
      if (!('Content-Type' in headers) && !('content-type' in headers)) headers['Content-Type'] = 'application/octet-stream';
    } else {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
  }
  if (opts.priority) headers[HEADER_PRIORITY] = opts.priority;
  if (opts.incognito !== undefined) headers[HEADER_INCOGNITO] = opts.incognito ?? '0';
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = body;
  if (opts.signal) init.signal = opts.signal;
  return transport(buildUrl(path, opts.query), init, opts.dialect);
}

/** Send a request and parse the JSON answer. 204 and empty bodies resolve to `undefined`. */
export async function request<T>(method: HttpMethod, path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await requestRaw(method, path, opts);
  if (opts.as === 'text') return (await res.text()) as T;
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    const init: ApiErrorInit = { status: res.status, code: 'bad_response', message: 'The server sent an answer that is not JSON.' };
    if (lastMeta.requestId) init.requestId = lastMeta.requestId;
    throw new ApiError(init);
  }
}

// The mock API (mock mode, tests) answers `fetch` only: uploads go through it there, with progress at the end only.
let uploadsViaFetch = typeof XMLHttpRequest === 'undefined';
/** Send uploads through `fetch` (no progress until done): for the mock API, which only answers `fetch`. */
export function setUploadsViaFetch(on = true): void {
  uploadsViaFetch = on;
}

async function uploadViaFetch<T>(method: HttpMethod, path: string, body: Blob | FormData | ArrayBuffer | Uint8Array, opts: UploadOptions): Promise<T> {
  const ro: RequestOptions = { body };
  if (opts.headers) ro.headers = opts.headers;
  if (opts.signal) ro.signal = opts.signal;
  if (opts.incognito !== undefined) ro.incognito = opts.incognito;
  const res = await requestRaw(method, path, ro);
  const size = body instanceof Blob ? body.size : body instanceof FormData ? 0 : body.byteLength;
  opts.onProgress?.({ loaded: size, total: size });
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

/** How far an upload is: bytes sent of the total (the total is 0 when the browser does not know it). */
export interface UploadProgress {
  loaded: number;
  total: number;
}

export interface UploadOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  incognito?: string | null;
  onProgress?: (p: UploadProgress) => void;
  /** Test hook: the XMLHttpRequest to use. */
  xhr?: () => XMLHttpRequest;
}

/**
 * Send a large body with upload progress (`fetch` has none, so this one request uses XMLHttpRequest). The same
 * credentials as `transport`: same origin only, the API key or the session cookie plus the CSRF header, the
 * incognito header, the `/v1/` prefix. Resolves to the parsed JSON answer; rejects with `ApiError`, or with an
 * `AbortError` when `signal` aborts.
 */
export function uploadWithProgress<T = unknown>(method: HttpMethod, path: string, body: Blob | FormData | ArrayBuffer | Uint8Array, opts: UploadOptions = {}): Promise<T> {
  if (uploadsViaFetch && !opts.xhr) return uploadViaFetch<T>(method, path, body, opts);
  let url = path;
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  const has = (name: string) => Object.keys(headers).some((k) => k.toLowerCase() === name.toLowerCase());
  if (opts.incognito !== undefined) {
    if (opts.incognito) headers[HEADER_INCOGNITO] = opts.incognito;
  } else if (activeIncognito && url.startsWith('/v1/')) headers[HEADER_INCOGNITO] = activeIncognito;
  if (transportPrefix && url.startsWith('/v1/')) url = transportPrefix + url;
  if (!isSameOriginUrl(url)) return Promise.reject(new ApiError({ status: 0, code: 'cross_origin', message: 'Refused to send a request to another site with your credentials.' }));
  if (transportKey) {
    if (!has('Authorization')) headers.Authorization = `Bearer ${transportKey}`;
  } else if (!SAFE.has(method) && csrfToken && !has(HEADER_CSRF)) headers[HEADER_CSRF] = csrfToken;
  if (!(typeof FormData !== 'undefined' && body instanceof FormData) && !has('Content-Type')) headers['Content-Type'] = (typeof Blob !== 'undefined' && body instanceof Blob && body.type) || 'application/octet-stream';
  const pathname = url.split('?')[0] ?? url;
  return new Promise<T>((resolve, reject) => {
    const abortError = () => Object.assign(new Error('The upload was cancelled.'), { name: 'AbortError' });
    if (opts.signal?.aborted) {
      reject(abortError());
      return;
    }
    const xhr = opts.xhr ? opts.xhr() : new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = !transportKey;
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    const onAbort = () => xhr.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const done = () => opts.signal?.removeEventListener('abort', onAbort);
    if (opts.onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => opts.onProgress?.({ loaded: e.loaded, total: e.lengthComputable ? e.total : 0 });
    }
    xhr.onabort = () => {
      done();
      reject(abortError());
    };
    xhr.onerror = () => {
      done();
      reject(new ApiError({ status: 0, code: 'network', message: 'The server could not be reached.' }));
    };
    xhr.onload = () => {
      done();
      const hdrs = { get: (name: string) => xhr.getResponseHeader(name) };
      lastMeta = readMeta(hdrs);
      const text = xhr.responseText ?? '';
      if (xhr.status >= 200 && xhr.status < 300) {
        if (!text) return resolve(undefined as T);
        try {
          resolve(JSON.parse(text) as T);
        } catch {
          reject(new ApiError({ status: xhr.status, code: 'bad_response', message: 'The server sent an answer that is not JSON.' }));
        }
        return;
      }
      const err = parseApiError(xhr.status, text, hdrs);
      if (xhr.status === 401 && !pathname.startsWith('/api/auth/') && !pathname.startsWith('/api/setup/')) for (const fn of unauthorizedListeners) fn(err);
      reject(err);
    };
    xhr.send(body as XMLHttpRequestBodyInit);
  });
}
