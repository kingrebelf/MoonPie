import {
  ApiKeyCreateSchema, ApiKeyUpdateSchema, ROUTES, UsageRangeSchema, priorityRank, type ApiKey, type Scope,
} from '@moonpie/shared';
import { cidrWithin } from '../util/cidr.js';
import { isAdmin, principalActor, principalScopes, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { nowS } from '../util/misc.js';
import { audit, param, parseBody, principalOf, query } from './helpers.js';

/** `/api/keys`: owners and `admin` keys manage every key; operators and `keys:manage` keys only those they created. */
export function keyRoutes(ctx: AppContext): RouteDef[] {
  const auth = { scope: 'keys:manage' } as const;

  const visible = (principal: Principal, key: ApiKey | null): ApiKey => {
    if (!key || (!isAdmin(principal) && key.created_by !== principalActor(principal))) {
      throw new ApiError(404, 'not_found', 'no such API key');
    }
    return key;
  };

  /** Nobody can hand out a scope they do not hold, and only full admins can create admin keys. */
  const checkGrant = (principal: Principal, scopes: readonly Scope[] | undefined): void => {
    if (!scopes || isAdmin(principal)) return;
    const own = principalScopes(principal);
    const denied = scopes.find((scope) => scope === 'admin' || !own.includes(scope));
    if (denied) throw new ApiError(403, 'scope_denied', `you cannot grant the ${denied} scope`);
  };

  /**
   * A key with `keys:manage` (not `admin`) hands out at most what it has itself: no higher queue class, no looser
   * rate, concurrency or quota, no model outside its allow-list, no address outside its own, no later expiry.
   * Otherwise a throttled or batch-only key could simply mint itself an unthrottled interactive one. Signed-in
   * operators have no key limits of their own and are not restricted here.
   */
  const checkLimits = (principal: Principal, wanted: Partial<ApiKey>, current: ApiKey | null): void => {
    if (principal.kind !== 'key' || isAdmin(principal)) return;
    const own = principal.key;
    const next = { ...current, ...Object.fromEntries(Object.entries(wanted).filter(([, value]) => value !== undefined)) } as Partial<ApiKey>;
    const refuse = (what: string): never => {
      throw new ApiError(403, 'forbidden', `a key cannot grant more than it has itself: ${what}`);
    };
    if (next.priority && priorityRank(next.priority) < priorityRank(own.priority)) refuse(`priority ${next.priority} is above this key's ${own.priority}`);
    for (const field of ['rpm', 'tpm', 'max_concurrent', 'monthly_token_quota', 'daily_job_quota'] as const) {
      const mine = own[field];
      const theirs = next[field] ?? 0;
      // 0 is unlimited.
      if (mine > 0 && (theirs === 0 || theirs > mine)) refuse(`${field} must be between 1 and ${mine}`);
    }
    if (own.models.length > 0) {
      const models = next.models ?? [];
      if (models.length === 0 || models.some((model) => !own.models.includes(model))) refuse(`models must be chosen from ${own.models.join(', ')}`);
    }
    if (own.ip_allow.length > 0) {
      const ranges = next.ip_allow ?? [];
      if (ranges.length === 0 || ranges.some((range) => !cidrWithin(range, own.ip_allow))) refuse('ip_allow must stay inside the addresses this key may be used from');
    }
    if (own.expires_at !== null && (next.expires_at === null || next.expires_at === undefined || next.expires_at > own.expires_at)) refuse('it cannot expire later than this key');
  };

  /**
   * Keys made by anyone but an owner or an `admin` key (operators, `keys:manage` keys) always expire and always have a
   * rate and a concurrency limit (`settings.auth.operator_key_*`). On create, a field that is left out gets the cap (a
   * signed-in operator's form also sends 0 or null for "none", which gets the cap too; a key asking for 0 explicitly is
   * refused, as it always was). On update only the fields being changed are checked, so an older key can be renamed.
   */
  const operatorDefaults = <T extends { expires_at?: number | null; rpm?: number; max_concurrent?: number }>(principal: Principal, body: T, raw: unknown): T => {
    if (isAdmin(principal)) return body;
    const auth = ctx.config.settings.auth;
    const sent = new Set(raw && typeof raw === 'object' ? Object.keys(raw) : []);
    const own = principal.kind === 'key' ? principal.key : null;
    const fill = (field: string, value: unknown): boolean => !sent.has(field) || (principal.kind === 'session' && (value === 0 || value === null));
    const latest = nowS() + auth.operator_key_max_days * 86_400;
    const capped = (mine: number | undefined, cap: number): number => (mine && mine > 0 ? Math.min(mine, cap) : cap);
    return {
      ...body,
      ...(fill('expires_at', body.expires_at) ? { expires_at: own?.expires_at != null ? Math.min(own.expires_at, latest) : latest } : {}),
      ...(fill('rpm', body.rpm) ? { rpm: capped(own?.rpm, auth.operator_key_max_rpm) } : {}),
      ...(fill('max_concurrent', body.max_concurrent) ? { max_concurrent: capped(own?.max_concurrent, auth.operator_key_max_concurrent) } : {}),
    };
  };

  const checkOperatorCaps = (principal: Principal, wanted: { expires_at?: number | null; rpm?: number; max_concurrent?: number }): void => {
    if (isAdmin(principal)) return;
    const auth = ctx.config.settings.auth;
    const refuse = (what: string): never => {
      throw new ApiError(403, 'forbidden', `keys made by operators and keys:manage keys are limited (Settings → Security): ${what}`);
    };
    if (wanted.expires_at !== undefined) {
      const latest = nowS() + auth.operator_key_max_days * 86_400;
      if (wanted.expires_at === null || wanted.expires_at > latest) refuse(`it must expire within ${auth.operator_key_max_days} days`);
    }
    if (wanted.rpm !== undefined && (wanted.rpm === 0 || wanted.rpm > auth.operator_key_max_rpm)) refuse(`rpm must be between 1 and ${auth.operator_key_max_rpm}`);
    if (wanted.max_concurrent !== undefined && (wanted.max_concurrent === 0 || wanted.max_concurrent > auth.operator_key_max_concurrent)) {
      refuse(`max_concurrent must be between 1 and ${auth.operator_key_max_concurrent}`);
    }
  };

  const target = (rc: RouteContext): ApiKey => visible(principalOf(rc), ctx.keys.get(param(rc, 'id')));

  return [
    {
      method: 'GET',
      path: ROUTES.keys,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const principal = principalOf(rc);
        return { keys: ctx.keys.list(isAdmin(principal) ? undefined : principalActor(principal)) };
      },
    },
    {
      method: 'POST',
      path: ROUTES.keys,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const principal = principalOf(rc);
        const body = operatorDefaults(principal, parseBody(ApiKeyCreateSchema, rc.req.body), rc.req.body);
        checkGrant(principal, body.scopes);
        checkOperatorCaps(principal, body);
        checkLimits(principal, body, null);
        const created = ctx.keys.create(body, principalActor(principal));
        audit(ctx, rc, 'key.create', created.api_key.id, { name: body.name, scopes: body.scopes, priority: body.priority });
        void rc.reply.code(201);
        return created;
      },
    },
    { method: 'GET', path: ROUTES.key, profiles: ADMIN_PROFILES, auth, handler: target },
    {
      method: 'PATCH',
      path: ROUTES.key,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const key = target(rc);
        const body = parseBody(ApiKeyUpdateSchema, rc.req.body);
        // A disabled key may have been switched off by an admin (a leak, a runaway script): only an admin turns it back on.
        if (body.enabled === true && !key.enabled && !isAdmin(principalOf(rc))) {
          throw new ApiError(403, 'forbidden', 'only an admin can turn a disabled API key back on');
        }
        checkGrant(principalOf(rc), body.scopes);
        checkOperatorCaps(principalOf(rc), body);
        checkLimits(principalOf(rc), body, key);
        const updated = ctx.keys.update(key.id, body);
        audit(ctx, rc, 'key.update', key.id, { fields: Object.keys(body), ...(Array.isArray((body as { scopes?: unknown }).scopes) ? { scopes: (body as { scopes: unknown[] }).scopes } : {}) });
        return updated;
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.key,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const key = target(rc);
        ctx.keys.delete(key.id);
        audit(ctx, rc, 'key.delete', key.id, { name: key.name });
      },
    },
    {
      method: 'POST',
      path: ROUTES.keyRotate,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const key = target(rc);
        const rotated = ctx.keys.rotate(key.id);
        audit(ctx, rc, 'key.rotate', key.id, { name: key.name, was_legacy: key.legacy });
        return rotated;
      },
    },
    {
      method: 'GET',
      path: ROUTES.keyUsage,
      profiles: ADMIN_PROFILES,
      auth,
      handler: (rc) => {
        const key = target(rc);
        const range = UsageRangeSchema.safeParse(query(rc, 'range') ?? '24h');
        if (!range.success) throw new ApiError(400, 'invalid_request', 'range: one of 1h, 24h, 7d, 30d');
        return ctx.usage.keyUsage(key.id, range.data);
      },
    },
  ];
}
