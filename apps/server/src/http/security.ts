import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Profile, Settings } from '@moonpie/shared';

/**
 * The web UI's policy. Every source beyond 'self' is there for something the app does:
 * - style-src 'unsafe-inline': React `style` attributes (charts, layout), and the two inline <style> rules of index.html.
 * - img-src data:, blob: inline SVG in the stylesheets and `data:image/*` previews; result files, which need a
 *   credential and are therefore fetched by the app and shown through object URLs.
 * - media-src blob: the same object URLs in <audio> and <video>.
 * - font-src data: one small font the stylesheet embeds.
 * - connect-src blob: `fetch` of the app's own object URLs: the 3D viewer (three.js reads a GLB, and the textures
 *   embedded in it, through blob: URLs) and the waveform (the audio bytes for Web Audio). A blob: URL can only name
 *   data this page already holds, so it opens no way out. No data: here: nothing fetches one.
 * No WebAssembly is used (the viewer loads no DRACO, KTX2 or meshopt decoder); the one worker (memory import) is a
 * same-origin module, so worker-src is 'self'
 * and script-src carries neither 'wasm-unsafe-eval' nor blob:.
 */
const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' blob:",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** API responses are data, never documents: nothing may load or frame them. */
const API_CSP = "default-src 'none'; frame-ancestors 'none'";

export function isApiPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || pathname.startsWith('/v1/') || pathname === '/health' || pathname === '/metrics';
}

/** Headers set on every response before routing, so they are present on errors and hijacked streams too. */
export function applySecurityHeaders(res: ServerResponse, pathname: string, profile: Profile, https: boolean): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  // No other site may embed our responses (images, downloads, JSON) through a no-cors request. CORS requests from an
  // allow-listed origin are not affected by this header.
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  // The avatar page uses the microphone and (optionally) the camera on this origin only.
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(), payment=()');
  res.setHeader('Content-Security-Policy', profile === 'public-api' || isApiPath(pathname) ? API_CSP : UI_CSP);
  // Downloads too, errors included: without it a CDN in front (Cloudflare adds `max-age=14400` to an answer that has no
  // Cache-Control, and caches `.exe` answers at the edge) keeps a 404 for hours after the file was published.
  if (isApiPath(pathname) || pathname.startsWith('/downloads/')) res.setHeader('Cache-Control', 'no-store');
  if (https) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}

const ALLOWED_HEADERS = 'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, x-moonpie-priority, x-moonpie-csrf, if-match';
const EXPOSED_HEADERS = 'x-moonpie-request-id, request-id, x-moonpie-queue-position, retry-after';

/**
 * CORS with an explicit allow-list (`settings.cors.origins`; empty = same origin only). Credentials are never
 * allowed cross-origin: a listed origin can call the API with a key, not with the owner's cookie.
 * Returns true when the request was a preflight and has been answered.
 */
export function applyCors(req: IncomingMessage, res: ServerResponse, settings: Settings): boolean {
  const origin = req.headers.origin;
  const preflight = req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined;
  if (!origin) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { Allow: 'GET, POST, PUT, PATCH, DELETE, OPTIONS' }).end();
      return true;
    }
    return false;
  }
  let sameOrigin = false;
  try {
    sameOrigin = new URL(origin).host === req.headers.host;
  } catch {
    sameOrigin = false;
  }
  const origins = settings.cors.origins;
  // `*` does not reach the sign-in and recovery routes: with it any web page a visitor opens could use the visitor's
  // browser to guess passwords and recovery codes and read the answers. An origin listed by name still does.
  const pathname = (req.url ?? '').split('?')[0] ?? '';
  const wildcard = origins.includes('*') && !pathname.startsWith('/api/auth/');
  const allowed = sameOrigin || wildcard || origins.includes(origin);
  if (allowed && !sameOrigin) {
    res.setHeader('Access-Control-Allow-Origin', wildcard ? '*' : origin);
    res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS);
    if (!wildcard) res.setHeader('Vary', 'Origin');
  }
  if (!preflight) return false;
  if (!allowed) {
    res.writeHead(403, { 'Content-Type': 'application/json' }).end(
      JSON.stringify({ error: { code: 'forbidden', message: 'this origin is not allowed to call the API' } }),
    );
    return true;
  }
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': ALLOWED_HEADERS,
    'Access-Control-Max-Age': '600',
  }).end();
  return true;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      // A malformed value is not a cookie we set; skip it.
    }
  }
  return cookies;
}

export function sessionCookie(name: string, value: string, maxAgeS: number, secure: boolean): string {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.max(0, Math.floor(maxAgeS))}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
