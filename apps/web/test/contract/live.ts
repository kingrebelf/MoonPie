/**
 * Optional second half of the contract tests: the same schemas, checked against a running server. Off unless
 * `MOONPIE_LIVE_URL` is set, for example:
 *
 *   MOONPIE_LIVE_URL=http://127.0.0.1:7720 MOONPIE_LIVE_USER=owner MOONPIE_LIVE_PASSWORD=... npx vitest run test/contract
 *
 * It signs in with the session routes (cookie plus CSRF header), so it sees what the web UI sees.
 */
import { HEADER_CSRF } from '@moonpie/shared';

export const LIVE_URL = process.env['MOONPIE_LIVE_URL']?.replace(/\/+$/, '') ?? '';
export const liveEnabled = LIVE_URL !== '';

export interface Live {
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  json<T = unknown>(path: string, init?: { method?: string; body?: unknown; status?: number }): Promise<T>;
}

/** Sign in and return a caller that sends the session cookie and, on writes, the CSRF header. */
export async function liveSession(username = process.env['MOONPIE_LIVE_USER'] ?? 'owner', password = process.env['MOONPIE_LIVE_PASSWORD'] ?? ''): Promise<Live> {
  const login = await fetch(`${LIVE_URL}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  if (!login.ok) throw new Error(`live sign-in as ${username} failed: ${login.status} ${await login.text()}`);
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const { csrf } = (await login.json()) as { csrf: string };
  const call: Live['call'] = (method, path, body, headers = {}) =>
    fetch(`${LIVE_URL}${path}`, {
      method,
      headers: { cookie, ...(method === 'GET' ? {} : { [HEADER_CSRF]: csrf }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return {
    call,
    async json<T>(path: string, init: { method?: string; body?: unknown; status?: number } = {}): Promise<T> {
      const res = await call(init.method ?? (init.body === undefined ? 'GET' : 'POST'), path, init.body);
      const text = await res.text();
      if (res.status !== (init.status ?? 200)) throw new Error(`${init.method ?? 'GET'} ${path}: expected ${init.status ?? 200}, got ${res.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : undefined) as T;
    },
  };
}
