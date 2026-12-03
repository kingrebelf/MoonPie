/** Shared plumbing of the endpoint modules: verbs over the app transport, SSE as JSON, and the shared typed client. */
import { ROUTES, createClient, path } from '@moonpie/shared';
import type { MoonPieClient } from '@moonpie/shared';
import { ApiError, request, requestRaw, transportFetch } from '../http';
import type { RequestOptions } from '../http';
import { parseSSE } from '../sse';

export { ROUTES, path };

export interface CallOptions {
  signal?: AbortSignal;
  /** Incognito session of the call (see `RequestOptions.incognito`): an id, null for "ordinary", or unset. */
  incognito?: string | null;
}

export type Query = RequestOptions['query'];

export const sig = (o?: CallOptions): RequestOptions => ({ ...(o?.signal ? { signal: o.signal } : {}), ...(o?.incognito !== undefined ? { incognito: o.incognito } : {}) });
export const get = <R>(route: string, o?: CallOptions, query?: Query): Promise<R> => request<R>('GET', route, query ? { ...sig(o), query } : sig(o));
export const post = <R>(route: string, body?: unknown, o?: CallOptions, extra?: RequestOptions): Promise<R> =>
  request<R>('POST', route, { ...sig(o), ...extra, ...(body === undefined ? {} : { body }) });
export const patch = <R>(route: string, body: unknown, o?: CallOptions): Promise<R> => request<R>('PATCH', route, { ...sig(o), body });
export const put = <R>(route: string, body: unknown, o?: CallOptions, extra?: RequestOptions): Promise<R> =>
  request<R>('PUT', route, { ...sig(o), ...extra, body });
export const del = <R>(route: string, o?: CallOptions, query?: Query): Promise<R> => request<R>('DELETE', route, query ? { ...sig(o), query } : sig(o));

/**
 * The typed client of `@moonpie/shared`, running on this app's transport: same routes and shapes as every other
 * Moon-Pie client, with the cookie, CSRF header, `ApiError` mapping and 401 handling of `http.ts`.
 */
export const shared: MoonPieClient = createClient({ baseUrl: '', fetch: transportFetch });

export interface SseJson<E> {
  /** SSE `event:` name (`message` when the server sent none). */
  event: string;
  /** SSE `id:` of this message, when it has one. */
  id: string | null;
  data: E;
}

/**
 * Open an SSE route and yield each message with its event name and parsed JSON data. Comments and payloads that
 * are not JSON are skipped. An `event: error` message ends the stream with an `ApiError`.
 */
export async function* sseStream<E>(route: string, o?: CallOptions, query?: Query, headers?: Record<string, string>): AsyncGenerator<SseJson<E>, void, void> {
  const res = await requestRaw('GET', route, { ...sig(o), ...(query ? { query } : {}), headers: { Accept: 'text/event-stream', ...headers } });
  if (!res.body) throw new ApiError({ status: res.status, code: 'bad_response', message: 'The server sent no stream.' });
  for await (const msg of parseSSE(res.body, o?.signal)) {
    if (msg.comment !== null || msg.data === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(msg.data);
    } catch {
      continue;
    }
    if (msg.event === 'error') {
      const e = parsed as { error?: { code?: string; message?: string } };
      throw new ApiError({ status: 200, code: e?.error?.code ?? 'stream_error', message: e?.error?.message ?? 'The stream failed.' });
    }
    yield { event: msg.event, id: msg.id, data: parsed as E };
  }
}

/** `sseStream` without the envelope, for streams whose payloads say what they are. */
export async function* jsonStream<E>(route: string, o?: CallOptions, query?: Query): AsyncGenerator<E, void, void> {
  for await (const msg of sseStream<E>(route, o, query)) yield msg.data;
}
