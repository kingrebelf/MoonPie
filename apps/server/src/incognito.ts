import { AsyncLocalStorage } from 'node:async_hooks';
import { INCOGNITO_END_PATH, INCOGNITO_INFO_PATH, isIncognitoSessionId, parseIncognitoHeader, type IncognitoInfo, type IncognitoTag, type Settings } from '@moonpie/shared';
import { principalActor, type Principal } from './auth/principal.js';
import { ApiError } from './http/errors.js';
import { ALL_PROFILES, type ProfileSelector, type RouteContext, type RouteDef } from './http/registry.js';
import { isRecord } from './util/misc.js';

/**
 * Incognito mode, server side (docs/INCOGNITO.md). The HTTP front reads `X-MoonPie-Incognito` into
 * `RouteContext.incognito`; the gateway records such requests without bodies or a client address; the job service
 * keeps incognito jobs in memory with their files in `outputs/incognito/`; the agents keep no transcript. Whatever
 * holds incognito state registers here, so that ending a session (or the owner's whole incognito state) reaches all
 * of it.
 */
export interface IncognitoHolder {
  /** Delete what `owner` holds for `session` (null: every incognito session of the owner). Returns how many items. */
  end(owner: string, session: string | null): number | Promise<number>;
  /** How many incognito items `owner` holds now. */
  count(owner: string): number;
}

export class IncognitoHub {
  private readonly holders = new Set<IncognitoHolder>();

  constructor(private readonly settings: () => Settings) {}

  get enabled(): boolean {
    return this.settings().incognito.enabled;
  }

  get mediaTtlS(): number {
    return this.settings().incognito.media_ttl_s;
  }

  register(holder: IncognitoHolder): () => void {
    this.holders.add(holder);
    return () => this.holders.delete(holder);
  }

  /** Read the header of a request: null for an ordinary request. Throws 400 for a bad value, 403 when switched off. */
  tagOf(value: string | string[] | undefined): IncognitoTag | null {
    const tag = parseIncognitoHeader(value);
    if (tag === null) return null;
    if ('error' in tag) throw new ApiError(400, 'invalid_request', tag.error);
    if (!this.enabled) throw new ApiError(403, 'incognito_disabled', 'incognito is turned off on this server (settings.incognito.enabled); nothing was done');
    return tag;
  }

  async end(owner: string, session: string | null): Promise<number> {
    let removed = 0;
    for (const holder of this.holders) removed += await holder.end(owner, session);
    return removed;
  }

  info(owner: string): IncognitoInfo {
    let jobs = 0;
    for (const holder of this.holders) jobs += holder.count(owner);
    return { enabled: this.enabled, media_ttl_s: this.mediaTtlS, jobs };
  }
}

/** Owner string of incognito state: `key:<id>` or `user:<id>`. */
export const incognitoOwner = (principal: Principal): string => principalActor(principal);

/** `GET /v1/incognito` and `POST /v1/incognito/end`, on every API surface (and below `/api/studio` for the studio page). */
export function incognitoRoutes(hub: IncognitoHub): RouteDef[] {
  const end = async (rc: RouteContext): Promise<Record<string, unknown>> => {
    const principal = rc.principal as Principal;
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    // The session to end: the header's, or the body's (`navigator.sendBeacon`-like callers cannot always set headers),
    // or with `{ "all": true }` every incognito session of the caller.
    let session: string | null = rc.incognito?.session ?? null;
    const named: unknown = body.session;
    if (isIncognitoSessionId(named)) session = named;
    const all = body.all === true;
    if (!session && !all) throw new ApiError(400, 'invalid_request', 'name the incognito session (X-MoonPie-Incognito: inc_..., or {"session": "inc_..."}), or send {"all": true}');
    const removed = await hub.end(incognitoOwner(principal), all ? null : session);
    return { ended: true, session: all ? null : session, removed };
  };
  const info = (rc: RouteContext): IncognitoInfo => hub.info(incognitoOwner(rc.principal as Principal));
  const routes: RouteDef[] = [];
  const profiles = ALL_PROFILES.filter((profile) => profile !== 'studio:*');
  routes.push({ method: 'GET', path: INCOGNITO_INFO_PATH, profiles, auth: 'authenticated', handler: info });
  routes.push({ method: 'POST', path: INCOGNITO_END_PATH, profiles, auth: 'authenticated', handler: end });
  // The single-studio page of a `studio:<kind>` listener: like every route there, it needs that studio's scope.
  for (const studio of ['images', '3d', 'sound', 'video'] as const) {
    const only: ProfileSelector[] = [`studio:${studio}`];
    routes.push({ method: 'GET', path: `/api/studio${INCOGNITO_INFO_PATH}`, profiles: only, auth: { scope: studio }, handler: info });
    routes.push({ method: 'POST', path: `/api/studio${INCOGNITO_END_PATH}`, profiles: only, auth: { scope: studio }, handler: end });
  }
  return routes;
}

/**
 * Refuse a request that would store what an incognito caller asked not to keep (a batch keeps every prompt until it
 * is cleaned up; a schedule, a saved voice or a project lives on by design). 409, so the client can say why.
 */
export function refuseInIncognito(rc: Pick<RouteContext, 'incognito'>, what: string): void {
  if (rc.incognito) throw new ApiError(409, 'incognito_unavailable', `${what} cannot be made in incognito: it is stored by design. Leave incognito to do this.`);
}

/**
 * The incognito tag of the request being handled, for code far from the route (the avatar's turn, in-process speech,
 * a cutout started on the way to a 3D model). The HTTP front runs every incognito handler inside it, so whatever such
 * a request starts (LLM calls, generator jobs) is recorded and kept as incognito without each layer passing it on.
 */
const scope = new AsyncLocalStorage<IncognitoTag>();

export function runIncognito<T>(tag: IncognitoTag | null | undefined, task: () => T): T {
  return tag ? scope.run(tag, task) : task();
}

/** The incognito tag of the current request, or null. */
export function currentIncognito(): IncognitoTag | null {
  return scope.getStore() ?? null;
}
