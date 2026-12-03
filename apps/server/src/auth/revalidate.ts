import type { IncomingMessage } from 'node:http';
import { SESSION_COOKIE, type Scope } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { clientAddress } from '../http/client-ip.js';
import { parseCookies } from '../http/security.js';
import { ipAllowed } from '../util/cidr.js';
import { principalAllows, type Principal } from './principal.js';

/** How often open streams re-check their credential, unless a test says otherwise. */
export const REVALIDATE_MS = 15_000;

export interface CredentialWatch {
  /**
   * The credential behind a long-lived stream, as it stands now: null when the key was deleted, disabled or expired,
   * a key above it was revoked, the login session ended (signed out, expired, user disabled) or the credential lost
   * `scope`.
   */
  revalidate(principal: Principal, req: IncomingMessage, scope: Scope): Principal | null;
  /** Call `close` once the credential stops being valid (checked every `everyMs`). Returns the stop function. */
  watchCredential(principal: Principal, req: IncomingMessage, scope: Scope, close: () => void, onFresh?: (fresh: Principal) => void): () => void;
}

/** Re-checks for event streams and WebSockets, shared by every module that keeps one open (agents, schedules). */
export function credentialWatch(ctx: AppContext, everyMs = REVALIDATE_MS): CredentialWatch {
  const revalidate = (principal: Principal, req: IncomingMessage, scope: Scope): Principal | null => {
    let fresh: Principal;
    if (principal.kind === 'key') {
      const key = ctx.keys.get(principal.key.id);
      if (!key || !ctx.keys.usable(key)) return null;
      if (!ipAllowed(key.ip_allow, clientAddress(req, ctx.proxyTrust).ip)) return null;
      fresh = { kind: 'key', key: ctx.keys.cap(key) };
    } else {
      const cookie = parseCookies(typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined)[SESSION_COOKIE];
      const record = cookie ? ctx.sessions.find(cookie) : null;
      if (!record || record.hash !== principal.sessionHash) return null;
      const user = ctx.users.get(record.userId);
      if (!user || user.disabled) return null;
      fresh = { ...principal, user, expiresAt: record.expiresAt };
    }
    return principalAllows(fresh, scope) ? fresh : null;
  };
  const watchCredential = (principal: Principal, req: IncomingMessage, scope: Scope, close: () => void, onFresh?: (fresh: Principal) => void): (() => void) => {
    const timer = setInterval(() => {
      const fresh = revalidate(principal, req, scope);
      if (!fresh) close();
      else onFresh?.(fresh);
    }, everyMs);
    timer.unref();
    return () => clearInterval(timer);
  };
  return { revalidate, watchCredential };
}
