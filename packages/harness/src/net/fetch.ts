import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { AbortError, reasonText } from '../util/async.js';
import { checkUrl, resolvePublic, SsrfError, type LookupFn, type SsrfPolicy } from './ssrf.js';

export interface WebFetchOptions extends SsrfPolicy {
  /** Max response body bytes read. Default 5 MB. */
  maxBytes?: number;
  /** Default 30 s for the whole request. */
  timeoutMs?: number;
  /** Default 5. */
  maxRedirects?: number;
  userAgent?: string;
  /** Custom resolver (tests). */
  lookup?: LookupFn;
}

export interface WebFetchResponse {
  /** Final URL after redirects. */
  url: string;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  body: Buffer;
  /** True when the body was cut at `maxBytes`. */
  truncated: boolean;
  redirects: string[];
}

/**
 * HTTP GET with an SSRF guard. Every hop (including redirects) is validated,
 * and the socket connects to the exact address that was validated.
 */
export async function guardedFetch(inputUrl: string, options: WebFetchOptions = {}, signal?: AbortSignal): Promise<WebFetchResponse> {
  const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 5;
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const redirects: string[] = [];
  let current = checkUrl(inputUrl, options);

  for (let hop = 0; ; hop++) {
    if (signal?.aborted) throw new AbortError(reasonText(signal));
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out fetching ${inputUrl}`);
    const addrs = await resolvePublic(current.hostname, options, options.lookup);
    const res = await requestOnce(current, addrs, { maxBytes, timeoutMs: remaining, userAgent: options.userAgent }, signal);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      if (hop >= maxRedirects) throw new Error(`Too many redirects fetching ${inputUrl}`);
      let next: URL;
      try {
        next = new URL(res.headers.location, current);
      } catch {
        throw new Error(`Invalid redirect target: ${res.headers.location}`);
      }
      current = checkUrl(next, options);
      redirects.push(current.href);
      continue;
    }
    return { ...res, url: current.href, redirects };
  }
}

function requestOnce(
  url: URL,
  addrs: { address: string; family: number }[],
  opts: { maxBytes: number; timeoutMs: number; userAgent?: string },
  signal?: AbortSignal,
): Promise<Omit<WebFetchResponse, 'url' | 'redirects'>> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const target = addrs[0]!;
    let settled = false;
    const done = (err: Error | null, value?: Omit<WebFetchResponse, 'url' | 'redirects'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        req.destroy();
        reject(err);
      } else resolve(value!);
    };
    const req = mod.request(
      url,
      {
        method: 'GET',
        // Pin the connection to the validated address; keep Host/SNI as the hostname.
        lookup: (_host, _options, cb) => {
          const callback = cb as (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void;
          if (typeof _options === 'object' && _options && (_options as { all?: boolean }).all) callback(null, [{ address: target.address, family: target.family }]);
          else callback(null, target.address, target.family);
        },
        headers: {
          'user-agent': opts.userAgent ?? 'MoonPie-Agent/0.1 (+web_fetch)',
          accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en;q=0.9,*;q=0.5',
        },
        agent: false,
      },
      (res) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && headers.location) {
          res.resume();
          return done(null, { status, headers, contentType: '', body: Buffer.alloc(0), truncated: false });
        }
        let stream: NodeJS.ReadableStream = res;
        const enc = (headers['content-encoding'] ?? '').toLowerCase();
        if (enc.includes('gzip')) stream = res.pipe(zlib.createGunzip());
        else if (enc.includes('deflate')) stream = res.pipe(zlib.createInflate());
        else if (enc.includes('br')) stream = res.pipe(zlib.createBrotliDecompress());
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const finish = () => done(null, { status, headers, contentType: headers['content-type'] ?? '', body: Buffer.concat(chunks), truncated });
        stream.on('data', (chunk: Buffer) => {
          if (truncated) return;
          if (size + chunk.length > opts.maxBytes) {
            chunks.push(chunk.subarray(0, opts.maxBytes - size));
            size = opts.maxBytes;
            truncated = true;
            req.destroy();
            finish();
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
        stream.on('end', finish);
        stream.on('error', (err) => (truncated || size > 0 ? finish() : done(err as Error)));
      },
    );
    const timer = setTimeout(() => done(new Error(`Timed out fetching ${url.href}`)), opts.timeoutMs);
    const onAbort = () => done(new AbortError(signal ? reasonText(signal) : 'Aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => done(err instanceof SsrfError ? err : new Error(`Request to ${url.host} failed: ${err.message}`)));
    req.end();
  });
}
