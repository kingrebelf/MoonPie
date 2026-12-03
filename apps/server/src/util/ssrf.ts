import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { cidrContains, isPublicAddress, parseCidr, type Cidr } from './cidr.js';

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfError';
  }
}

export type Resolver = (hostname: string) => Promise<string[]>;

const systemResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true })).map((entry) => entry.address);

export interface GuardedFetchOptions {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  maxBytes: number;
  /** Longest silence (connect, headers, or between two chunks) before a hop is aborted. */
  timeoutMs: number;
  /**
   * Deadline for the whole fetch, every redirect hop included, so a server that trickles one byte just inside
   * `timeoutMs` cannot hold the request. Defaults to `min(timeoutMs x 3, 120 s)`.
   */
  totalTimeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  /** Test hook; defaults to the system resolver. */
  resolver?: Resolver;
  /** Test hook: treat these addresses as public. Never set from request data. */
  allowAddresses?: readonly string[];
  /**
   * Also allow private and loopback addresses (an admin setting, never request data). Link-local (cloud metadata),
   * unspecified and multicast addresses stay refused.
   */
  allowPrivate?: boolean;
}

/** Refused even when private targets are allowed: link-local (cloud metadata), unspecified and multicast. */
const NEVER = ['0.0.0.0/8', '169.254.0.0/16', '224.0.0.0/4', '240.0.0.0/4', '::/128', 'fe80::/10', 'ff00::/8'].map((range) => parseCidr(range) as Cidr);

/** May a fetch go to `address` when private targets are allowed? */
export function privateTargetAllowed(address: string): boolean {
  return !NEVER.some((range) => cidrContains(range, address));
}

export interface GuardedResponse {
  url: string;
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  truncated: boolean;
}

/**
 * Validate a URL for a server-side fetch and resolve it to one public address. The request is then pinned to that
 * address, so a second DNS answer cannot redirect it to an internal host (DNS rebinding).
 */
export async function resolvePublicTarget(
  rawUrl: string,
  resolver: Resolver = systemResolver,
  allowAddresses: readonly string[] = [],
  allowPrivate = false,
): Promise<{ url: URL; address: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfError('not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SsrfError('only http and https URLs are allowed');
  if (url.username || url.password) throw new SsrfError('URLs with credentials are not allowed');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(hostname) ? [hostname] : await resolver(hostname).catch(() => [] as string[]);
  if (addresses.length === 0) throw new SsrfError(`could not resolve ${hostname}`);
  const ok = (address: string): boolean => isPublicAddress(address) || allowAddresses.includes(address) || (allowPrivate && privateTargetAllowed(address));
  // Every answer must be public: a name that resolves to both a public and a private address is refused.
  if (!addresses.every(ok)) throw new SsrfError(`${hostname} resolves to a private, loopback or link-local address`);
  return { url, address: addresses[0] as string };
}

function fetchOnce(url: URL, address: string, options: GuardedFetchOptions): Promise<GuardedResponse & { location: string | null }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const request = (isHttps ? httpsRequest : httpRequest)(
      {
        host: address,
        servername: isHttps && !isIP(url.hostname) ? url.hostname : undefined,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: { host: url.host, 'user-agent': 'MoonPie-WebTools/1.0', accept: '*/*', ...options.headers },
        signal: options.signal,
        timeout: options.timeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const finish = (): void => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === 'string') headers[name] = value;
          }
          resolve({
            url: url.toString(),
            status: response.statusCode ?? 0,
            headers,
            body: Buffer.concat(chunks),
            truncated,
            location: typeof response.headers.location === 'string' ? response.headers.location : null,
          });
        };
        response.on('data', (chunk: Buffer) => {
          if (truncated) return;
          const room = options.maxBytes - size;
          if (chunk.length >= room) {
            chunks.push(chunk.subarray(0, room));
            truncated = true;
            finish();
            request.destroy();
            return;
          }
          size += chunk.length;
          chunks.push(chunk);
        });
        response.on('end', () => {
          if (!truncated) finish();
        });
        response.on('error', reject);
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

/** The default overall deadline of `guardedFetch`: three idle periods, at most two minutes. */
export const MAX_DEFAULT_TOTAL_MS = 120_000;

/**
 * Run `work` with a signal that fires at `totalMs` (or when the caller's own signal fires). When the deadline is
 * what stopped it, the error is a plain "timed out" like the idle timeout, not an AbortError.
 */
async function withDeadline<T>(totalMs: number | undefined, outer: AbortSignal | undefined, work: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
  if (totalMs === undefined || !Number.isFinite(totalMs) || totalMs <= 0) return work(outer);
  const deadline = AbortSignal.timeout(totalMs);
  const signal = outer ? AbortSignal.any([outer, deadline]) : deadline;
  try {
    return await work(signal);
  } catch (error) {
    if (deadline.aborted && !outer?.aborted) throw new Error(`timed out after ${Math.round(totalMs / 1000)} s in total`);
    throw error;
  }
}

/** Fetch a public URL. Every redirect hop is validated and pinned the same way as the first request. */
export async function guardedFetch(rawUrl: string, options: GuardedFetchOptions): Promise<GuardedResponse> {
  const totalMs = options.totalTimeoutMs ?? Math.min(options.timeoutMs * 3, MAX_DEFAULT_TOTAL_MS);
  return withDeadline(totalMs, options.signal, async (signal) => {
    let current = rawUrl;
    const maxRedirects = options.maxRedirects ?? 5;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const { url, address } = await resolvePublicTarget(current, options.resolver, options.allowAddresses, options.allowPrivate);
      signal?.throwIfAborted();
      const result = await fetchOnce(url, address, hop === 0 ? { ...options, signal } : { ...options, signal, method: 'GET', body: undefined });
      if (result.status >= 300 && result.status < 400 && result.location) {
        current = new URL(result.location, url).toString();
        continue;
      }
      return result;
    }
    throw new SsrfError('too many redirects');
  });
}

export interface GuardedStreamOptions {
  headers?: Record<string, string>;
  /**
   * Extra headers for one hop, decided from that hop's URL. This is the only place for a credential: it is asked
   * again for every redirect target, so a token for one host is not carried along to the host it redirects to.
   */
  headersFor?: (url: URL) => Record<string, string>;
  /** Longest silence (connect, headers, or between two chunks) before the transfer is aborted. */
  timeoutMs: number;
  /**
   * Optional deadline for the whole transfer: connecting, every redirect and reading the body. When it passes, the
   * body stream is destroyed with a "timed out" error. Unset (the default) means no overall limit, for large model
   * downloads.
   */
  totalTimeoutMs?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  /** Called for the first URL and for every redirect target before anything is resolved or sent; throw to refuse. */
  checkUrl?: (url: URL) => void;
  /** Test hook; defaults to the system resolver. */
  resolver?: Resolver;
  /** Test hook: treat these addresses as public. Never set from request data. */
  allowAddresses?: readonly string[];
}

export interface GuardedStream {
  /** The URL that answered (after redirects). */
  url: string;
  status: number;
  headers: Record<string, string>;
  /** The body, not yet consumed. Destroy it to drop the connection. */
  body: IncomingMessage;
}

function openStream(url: URL, address: string, options: GuardedStreamOptions): Promise<GuardedStream & { location: string | null }> {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const request = (isHttps ? httpsRequest : httpRequest)(
      {
        host: address,
        servername: isHttps && !isIP(url.hostname) ? url.hostname : undefined,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { host: url.host, 'user-agent': 'MoonPie/1.0', accept: '*/*', ...options.headers, ...options.headersFor?.(url) },
        signal: options.signal,
        timeout: options.timeoutMs,
      },
      (response) => {
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers)) if (typeof value === 'string') headers[name] = value;
        resolve({ url: url.toString(), status: response.statusCode ?? 0, headers, body: response, location: typeof response.headers.location === 'string' ? response.headers.location : null });
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', reject);
    request.end();
  });
}

/**
 * GET a public URL and hand back the response as a stream (for downloads too large to buffer). Like `guardedFetch`,
 * every hop is resolved, checked to be public and pinned to the checked address; `checkUrl` adds the caller's own
 * rule per hop (a host allow-list). `headers` are sent on every hop: a credential belongs in `headersFor`, never there.
 */
export async function guardedStream(rawUrl: string, options: GuardedStreamOptions): Promise<GuardedStream> {
  const totalMs = options.totalTimeoutMs;
  if (totalMs === undefined || !Number.isFinite(totalMs) || totalMs <= 0) return guardedStreamHops(rawUrl, options);
  const deadline = AbortSignal.timeout(totalMs);
  const timedOut = (): Error => new Error(`timed out after ${Math.round(totalMs / 1000)} s in total`);
  let stream: GuardedStream | undefined;
  // Registered before the combined signal exists, so it runs before the request's own abort handler and the reader
  // of the body sees "timed out" rather than a bare AbortError.
  const onDeadline = (): void => {
    if (stream && !options.signal?.aborted) stream.body.destroy(timedOut());
  };
  deadline.addEventListener('abort', onDeadline, { once: true });
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    stream = await guardedStreamHops(rawUrl, { ...options, signal });
  } catch (error) {
    deadline.removeEventListener('abort', onDeadline);
    if (deadline.aborted && !options.signal?.aborted) throw timedOut();
    throw error;
  }
  stream.body.once('close', () => deadline.removeEventListener('abort', onDeadline));
  return stream;
}

async function guardedStreamHops(rawUrl: string, options: GuardedStreamOptions): Promise<GuardedStream> {
  let current = rawUrl;
  const maxRedirects = options.maxRedirects ?? 5;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new SsrfError('not a valid URL');
    }
    options.checkUrl?.(parsed);
    const { url, address } = await resolvePublicTarget(current, options.resolver, options.allowAddresses);
    options.signal?.throwIfAborted();
    const result = await openStream(url, address, options);
    if (result.status >= 300 && result.status < 400 && result.location) {
      result.body.destroy();
      current = new URL(result.location, url).toString();
      continue;
    }
    return { url: result.url, status: result.status, headers: result.headers, body: result.body };
  }
  throw new SsrfError('too many redirects');
}

/**
 * A `fetch` for one origin, pinned to an address `resolvePublicTarget` checked: every request goes to that address
 * (TLS still verifies the host name), whatever DNS answers later, so a host name that first resolves to a public
 * address cannot be rebound to 127.0.0.1 or the LAN afterwards (DNS rebinding). Requests to any other origin, and
 * redirects, are refused. Streams the response body (an MCP server answers with server-sent events).
 */
export function pinnedFetch(origin: URL, address: string): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== origin.origin) throw new SsrfError(`refused a request to ${url.origin}: this connection may only reach ${origin.origin}`);
    const isHttps = url.protocol === 'https:';
    const headers: Record<string, string> = {};
    new Headers(init.headers ?? {}).forEach((value, name) => {
      headers[name] = value;
    });
    headers.host = url.host;
    let body: Buffer | null = null;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') body = Buffer.from(init.body);
      else if (init.body instanceof ArrayBuffer || ArrayBuffer.isView(init.body)) body = Buffer.from(init.body as ArrayBuffer);
      else body = Buffer.from(await new Response(init.body).arrayBuffer());
      headers['content-length'] = String(body.length);
    }
    return new Promise<Response>((resolve, reject) => {
      const request = (isHttps ? httpsRequest : httpRequest)(
        {
          host: address,
          servername: isHttps && !isIP(url.hostname) ? url.hostname : undefined,
          port: url.port || (isHttps ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: init.method ?? 'GET',
          headers,
          ...(init.signal ? { signal: init.signal } : {}),
        },
        (response: IncomingMessage) => {
          const status = response.statusCode ?? 502;
          if (status >= 300 && status < 400 && response.headers.location) {
            response.resume();
            reject(new SsrfError('redirects are not followed on a pinned connection'));
            return;
          }
          const out = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (Array.isArray(value)) for (const item of value) out.append(name, item);
            else if (value !== undefined) out.set(name, value);
          }
          const noBody = status === 204 || status === 304 || init.method === 'HEAD';
          resolve(new Response(noBody ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), { status, statusText: response.statusMessage ?? '', headers: out }));
        },
      );
      request.on('error', reject);
      request.end(body ?? undefined);
    });
  };
}
