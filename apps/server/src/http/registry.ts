import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Dialect, IncognitoTag, Profile, Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { ClientAddress } from './client-ip.js';
import type { ApiError } from './errors.js';

/** `studio:*` matches every studio profile. */
export type ProfileSelector = Profile | 'studio:*';

/**
 * Who may call a route.
 * - `public`: no credential.
 * - `session`: a logged-in user of any role (session-only routes such as `/api/auth/me`).
 * - `setup`: first-run routes; the one-time setup token from every peer (loopback too), and only until setup completes.
 * - `{ scope }`: an API key holding the scope (or `admin`), or a session whose role grants it.
 * - `{ anyScope }`: the same, for a route several scopes may use (one job surface for images, 3D, sound...): the
 *   credential must hold at least one of them. The handler narrows further by what it serves.
 * - `authenticated`: any valid API key or session, whatever its scopes (`/api/auth/whoami`).
 */
export type RouteAuth = 'public' | 'session' | 'setup' | 'authenticated' | { scope: Scope } | { anyScope: readonly Scope[] };

/** The scopes that satisfy a route's rule (any one of them is enough), or null when the rule is not about scopes. */
export function routeScopes(auth: RouteAuth): readonly Scope[] | null {
  if (typeof auth === 'string') return null;
  return 'scope' in auth ? [auth.scope] : auth.anyScope;
}

export interface RouteContext {
  req: FastifyRequest;
  reply: FastifyReply;
  /** Null only on `public` and `setup` routes. */
  principal: Principal | null;
  client: ClientAddress;
  requestId: string;
  profile: Profile;
  listener: string;
  /**
   * The request is incognito (`X-MoonPie-Incognito`, docs/INCOGNITO.md): nothing of its content and no client address
   * may be stored. Null or absent for an ordinary request (in-process callers build contexts without it).
   */
  incognito?: IncognitoTag | null;
}

export type RouteHandler = (rc: RouteContext) => unknown | Promise<unknown>;

export interface RouteDef {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Fastify path syntax (`/api/keys/:id`). */
  path: string;
  /** Profiles that expose the route. A route is absent (404) everywhere else. */
  profiles: readonly ProfileSelector[];
  auth: RouteAuth;
  /** Error shape. Default `moonpie`. */
  dialect?: Dialect;
  /**
   * A shape of its own for every error this route answers, the ones raised before the handler runs (authentication,
   * scope, rate limit, body size) included. For surfaces that must speak another API's error format (the `studio:*`
   * adapters answer `{"detail": "..."}`); with it such a route can declare its real `auth` rule instead of being
   * `public` and authenticating inside the handler. `status` defaults to the error's.
   */
  renderError?: (error: ApiError) => { status?: number; body: unknown; headers?: Record<string, string> };
  /**
   * `llm` uses `settings.limits.llm_body_bytes`; a number is a fixed limit; default `settings.limits.body_bytes`.
   * A body that is not JSON arrives as a Buffer (uploads).
   */
  bodyLimit?: 'llm' | number;
  /**
   * The handler gets the body exactly as sent, as a Buffer, whatever its content type (JSON included): for routes
   * that check a signature over the raw bytes (incoming webhooks).
   */
  rawBody?: boolean;
  /**
   * A body that is not JSON reaches the handler unread, as the request's `Readable` (still held to the route's body
   * limit as it arrives): for large uploads the handler writes to disk instead of holding them in memory.
   */
  streamBody?: boolean;
  /** Generation routes count against the global request rate. */
  generation?: boolean;
  /**
   * The answer is a long-lived stream (server-sent events). The HTTP front takes a slot from `ctx.streams` after
   * authentication (429 before the stream opens when the credential or the address holds too many) and gives it
   * back when the response closes, however it ends. WebSockets are not routes: their upgrade handler calls
   * `ctx.streams.acquire` itself.
   */
  stream?: boolean;
  /**
   * Take this method and path over, on the profiles named here, from a route registered earlier (which keeps its
   * other profiles). For the `studio:*` adapters, whose legacy `/health` differs from the server's own.
   */
  overrides?: boolean;
  /**
   * The route stays open to a session whose user must still change the password they were given (`me`, sign-out,
   * the password change and the recovery-email routes). Every other route answers 403 `password_change_required`
   * to such a session. API keys are not affected.
   */
  duringPasswordChange?: boolean;
  /**
   * The route stays open to a session whose user `settings.auth.require_totp` obliges to turn on two-factor sign-in
   * and who has not yet (`me`, sign-out, the password change, TOTP setup and enable). Every other route answers 403
   * `totp_setup_required` to such a session. API keys are not affected.
   */
  duringTotpSetup?: boolean;
  handler: RouteHandler;
}

export interface UpgradeDef {
  /** Path prefix, for example `/api/sessions/`. */
  prefix: string;
  profiles: readonly ProfileSelector[];
  /** Authenticate and take over the socket. The registry does no auth for upgrades. */
  handler: (req: IncomingMessage, socket: Duplex, head: Buffer, profile: Profile) => void;
}

export function profileMatches(selectors: readonly ProfileSelector[], profile: Profile): boolean {
  return selectors.some((selector) => selector === profile || (selector === 'studio:*' && profile.startsWith('studio:')));
}

/** Profiles that serve the web UI and take the session cookie as a credential: `full` and `public-ui`. */
export function sessionProfile(profile: Profile): boolean {
  return profile === 'full' || profile === 'public-ui';
}

/** Profile sets used by most routes. */
export const API_PROFILES: readonly ProfileSelector[] = ['full', 'public-api'];
export const ADMIN_PROFILES: readonly ProfileSelector[] = ['full'];
export const ALL_PROFILES: readonly ProfileSelector[] = ['full', 'public-api', 'studio:*'];

/**
 * SEC-F05: paths the `public-ui` profile never serves, whatever their rule: settings, users, backups and restore,
 * logs and the audit log, model files, the tunnel, mail and the Prometheus endpoint (first-run setup routes go by
 * their `setup` rule). Together with
 * every route that only `admin` or `downloads:publish` may call, these stay on `full` (loopback, or behind Access).
 */
export const PUBLIC_UI_DENIED_PREFIXES = [
  '/api/settings', '/api/auth/users', '/api/system/backup', '/api/system/restore', '/api/system/network',
  '/api/system/update-check', '/api/system/update', '/api/system/downloads/', '/api/backups', '/api/logs', '/api/audit', '/api/monitor/audit',
  '/api/models/downloads', '/api/models/uploads', '/api/tunnel', '/api/mail', '/metrics',
] as const;
const PUBLIC_UI_ADMIN_SCOPES: readonly Scope[] = ['admin', 'downloads:publish'];

function publicUiDeniedPath(path: string): boolean {
  // `/api/logs` covers `/api/logs` and `/api/logs/...`; a prefix ending in `/` covers only what is below it.
  return PUBLIC_UI_DENIED_PREFIXES.some((prefix) => (prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix || path.startsWith(`${prefix}/`)));
}

/**
 * Whether the `public-ui` profile serves a route: one that names `public-ui` itself, or a `full` route that is not
 * an admin route (every scope of its rule is `admin` or `downloads:publish`), not a setup route, and not under a
 * denied path.
 */
export function publicUiServes(def: Pick<RouteDef, 'profiles' | 'auth' | 'path'>): boolean {
  if (def.profiles.includes('public-ui')) return true;
  if (!profileMatches(def.profiles, 'full')) return false;
  if (def.auth === 'setup') return false;
  const scopes = routeScopes(def.auth);
  if (scopes && scopes.length > 0 && scopes.every((scope) => PUBLIC_UI_ADMIN_SCOPES.includes(scope))) return false;
  return !publicUiDeniedPath(def.path);
}

/**
 * Every HTTP route is declared here, with the profiles that expose it. Listeners build one router per profile from
 * this list, so a route that does not name a profile does not exist on it.
 */
export class RouteRegistry {
  private defs: RouteDef[] = [];
  private readonly upgradeDefs: UpgradeDef[] = [];
  private sealed = false;

  add(def: RouteDef): void {
    if (this.sealed) throw new Error(`route ${def.method} ${def.path} registered after the listeners were built`);
    if (def.profiles.length === 0) throw new Error(`route ${def.method} ${def.path} names no profile`);
    if (def.path.startsWith('/internal')) throw new Error('/internal/* must not exist on any listener');
    for (const [index, other] of this.defs.entries()) {
      if (other.method !== def.method || other.path !== def.path) continue;
      if (!overlaps(other.profiles, def.profiles)) continue;
      if (!def.overrides) throw new Error(`route ${def.method} ${def.path} is registered twice for the same profile`);
      // The earlier route keeps the profiles the new one does not name.
      this.defs[index] = { ...other, profiles: CONCRETE_PROFILES.filter((profile) => profileMatches(other.profiles, profile) && !profileMatches(def.profiles, profile)) };
    }
    this.defs = this.defs.filter((other) => other.profiles.length > 0);
    this.defs.push(def);
  }

  addAll(defs: readonly RouteDef[]): void {
    for (const def of defs) this.add(def);
  }

  addUpgrade(def: UpgradeDef): void {
    this.upgradeDefs.push(def);
  }

  forProfile(profile: Profile): RouteDef[] {
    if (profile === 'public-ui') return this.defs.filter((def) => publicUiServes(def));
    return this.defs.filter((def) => profileMatches(def.profiles, profile));
  }

  upgradeFor(profile: Profile, pathname: string): UpgradeDef | undefined {
    if (profile === 'public-ui') {
      return this.upgradeDefs.find((def) => pathname.startsWith(def.prefix) && (def.profiles.includes('public-ui') || profileMatches(def.profiles, 'full')) && !publicUiDeniedPath(def.prefix));
    }
    return this.upgradeDefs.find((def) => pathname.startsWith(def.prefix) && profileMatches(def.profiles, profile));
  }

  list(): readonly RouteDef[] {
    return this.defs;
  }

  seal(): void {
    this.sealed = true;
  }
}

const CONCRETE_PROFILES: Profile[] = ['full', 'public-ui', 'public-api', 'studio:images', 'studio:3d', 'studio:sound', 'studio:video'];

function overlaps(a: readonly ProfileSelector[], b: readonly ProfileSelector[]): boolean {
  return CONCRETE_PROFILES.some((profile) => profileMatches(a, profile) && profileMatches(b, profile));
}
