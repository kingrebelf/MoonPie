import type { IncomingMessage } from 'node:http';
import { HEADER_CSRF, HEADER_SETUP_TOKEN, SESSION_COOKIE, type Profile } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import type { ClientAddress } from '../http/client-ip.js';
import { ApiError } from '../http/errors.js';
import { routeScopes, sessionProfile, type RouteDef } from '../http/registry.js';
import { parseCookies } from '../http/security.js';
import { ipAllowed } from '../util/cidr.js';
import { constantTimeEqual } from '../util/crypto.js';
import { totpRequired } from './account.js';
import { principalAllows, type Principal } from './principal.js';

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** `Authorization: Bearer <key>` or `x-api-key: <key>`. */
export function presentedKey(req: IncomingMessage): string | null {
  const authorization = header(req, 'authorization');
  if (authorization) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
    if (match?.[1]) return match[1];
  }
  const apiKey = header(req, 'x-api-key')?.trim();
  return apiKey ? apiKey : null;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Authenticate and authorize one request against its route's `auth` rule. Throws the ApiError to send; every
 * rejection is audited (never with the credential itself) and counted against the address.
 */
export function authorize(ctx: AppContext, def: RouteDef, req: IncomingMessage, client: ClientAddress, profile: Profile): Principal | null {
  const route = `${def.method} ${def.path}`;
  const reject = (status: number, code: ApiError['code'], message: string, action: string, detail: Record<string, unknown>, actor: Principal | null = null): never => {
    ctx.audit.record({ action, actor, target: route, ip: client.ip, ok: false, detail });
    ctx.limits.noteAuthFailure(client.ip);
    throw new ApiError(status, code, message);
  };

  if (def.auth === 'public') return null;

  if (def.auth === 'setup') {
    // Once setup is complete these routes do not exist.
    if (ctx.setup.isComplete()) throw new ApiError(404, 'not_found', 'not found');
    // The token is required from every peer, loopback included: being a process on this machine is not being its
    // owner (another local user, a sandboxed agent, a web page reaching 127.0.0.1). Reading secrets/ (0700) is.
    const presented = header(req, HEADER_SETUP_TOKEN);
    if (ctx.setup.tokenMatches(presented)) return null;
    return reject(403, 'forbidden', 'setup needs the one-time setup token: send the contents of secrets/setup-token in the data directory as X-MoonPie-Setup-Token', 'auth.setup_rejected', { presented: presented ? 'wrong' : 'none' });
  }

  let principal: Principal;
  const key = presentedKey(req);
  if (key) {
    const lookup = ctx.keys.verify(key);
    if (!lookup.ok) {
      const messages = {
        unknown: 'missing or wrong API key',
        disabled: 'this API key is disabled',
        expired: 'this API key has expired',
        parent_revoked: 'this API key was made by a key that has since been disabled, expired or deleted',
        creator_removed: 'this API key was made by a user account that has since been deleted',
        creator_disabled: 'this API key belongs to a user account that is disabled',
      };
      return reject(401, 'unauthorized', messages[lookup.reason], 'auth.key_rejected', { reason: lookup.reason, key_id: lookup.keyId });
    }
    // Held to its account's priority, limits, models and scopes (the stricter of key and account wins).
    principal = { kind: 'key', key: ctx.keys.cap(lookup.key) };
    if (!ipAllowed(lookup.key.ip_allow, client.ip)) {
      return reject(403, 'ip_denied', 'this API key may not be used from your address', 'auth.ip_denied', { key_id: lookup.key.id }, principal);
    }
    ctx.keys.touch(lookup.key.id);
  } else {
    // Cookies are an owner-UI credential: they are ignored everywhere but the `full` and `public-ui` profiles.
    const sessionId = sessionProfile(profile) ? parseCookies(header(req, 'cookie'))[SESSION_COOKIE] : undefined;
    if (!sessionId) {
      return reject(401, 'unauthorized', 'missing or wrong API key', 'auth.missing_credential', {});
    }
    const session = ctx.sessions.find(sessionId);
    const user = session ? ctx.users.get(session.userId) : null;
    if (!session || !user || user.disabled) {
      return reject(401, 'unauthorized', 'your session has expired; sign in again', 'auth.session_rejected', {});
    }
    principal = { kind: 'session', user, sessionHash: session.hash, csrf: session.csrf, expiresAt: session.expiresAt };
    if (!SAFE_METHODS.has(req.method ?? 'GET')) {
      const presented = header(req, HEADER_CSRF);
      if (!presented || !constantTimeEqual(presented, session.csrf)) {
        return reject(403, 'csrf_failed', 'missing or wrong X-MoonPie-CSRF header', 'auth.csrf_failed', {}, principal);
      }
    }
    // A password someone else chose (CLI, an admin, a reset) is replaced before the account is used. Not an attack:
    // not audited, not counted against the address.
    if (user.must_change_password && !def.duringPasswordChange) {
      throw new ApiError(403, 'password_change_required', 'choose your own password first: this account still has the password it was given (POST /api/auth/password)');
    }
    // Same style for `settings.auth.require_totp`: the session may only enrol an authenticator (and sign out).
    if (!def.duringTotpSetup && totpRequired(ctx.config.settings.auth.require_totp, user)) {
      throw new ApiError(403, 'totp_setup_required', 'turn on two-factor sign-in first: this server requires it for your account (POST /api/auth/totp/setup, then /api/auth/totp/enable)');
    }
  }

  if (def.auth === 'session') {
    if (principal.kind !== 'session') {
      return reject(403, 'forbidden', 'this route needs a signed-in user, not an API key', 'auth.scope_denied', { needs: 'session' }, principal);
    }
    return principal;
  }
  if (def.auth === 'authenticated') return principal;
  const scopes = routeScopes(def.auth) ?? [];
  const allowed = scopes.some((scope) => principalAllows(principal, scope));
  if (!allowed) {
    const who = principal.kind === 'key' ? 'this API key' : 'your role';
    const needs = scopes.length === 1 ? `the ${scopes[0]} scope` : `any of the scopes ${scopes.join(', ')}`;
    return reject(403, 'scope_denied', `${who} does not have ${needs}`, 'auth.scope_denied', { needs: scopes.length === 1 ? scopes[0] : scopes }, principal);
  }
  return principal;
}
