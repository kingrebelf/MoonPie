import { MOONLIGHT_ROUTES, MoonlightPrefsSchema, MoonlightSettingsPatchSchema, TrayFinishSchema, TrayVerdictSchema, WishCreateSchema, type Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import { ADMIN_PROFILES, API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { MoonlightService } from './service.js';

const SCOPES: readonly Scope[] = ['images', '3d', 'sound', 'video'];

/**
 * `/v1/moonlight*` (docs/MOONLIGHT.md): the caller's wish list and breakfast tray, wherever the API is served. The
 * settings, "Run now" and "Stop" are the owner's (scope `admin`, the `full` profile only).
 */
export function moonlightRoutes(ctx: AppContext, service: () => MoonlightService | null): RouteDef[] {
  const auth = { anyScope: SCOPES };
  const admin = { scope: 'admin' as Scope };
  const svc = (): MoonlightService => {
    const current = service();
    if (!current) throw notFound('Moonlight Shift is not available on this server');
    return current;
  };
  const who = (rc: RouteContext): Principal => {
    if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    return rc.principal;
  };
  const p = (rc: RouteContext, name: string): string => ((rc.req.params ?? {}) as Record<string, string>)[name] ?? '';
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles: API_PROFILES, auth, handler, ...extra });

  return [
    route('GET', MOONLIGHT_ROUTES.status, (rc) => svc().status(who(rc))),
    route('POST', MOONLIGHT_ROUTES.wishes, (rc) => {
      refuseInIncognito(rc, 'A wish');
      const body = (rc.req.body ?? {}) as { request?: { type?: string } };
      const wish = svc().addWish(who(rc), rc.req.body ?? {}, body.request?.type === 'job' ? 'studio' : rc.principal?.kind === 'key' ? 'api' : 'web');
      void rc.reply.code(201);
      return wish;
    }, { bodyLimit: 16 * 1024 * 1024 }),
    route('DELETE', MOONLIGHT_ROUTES.wish, async (rc) => {
      await svc().removeWish(who(rc), p(rc, 'id'));
      return { id: p(rc, 'id'), deleted: true };
    }),
    // What a wish would cost, before it is left.
    route('POST', MOONLIGHT_ROUTES.estimate, (rc) => {
      const parsed = WishCreateSchema.parse(rc.req.body ?? {});
      return svc().estimate(who(rc), parsed.text, parsed.request);
    }, { bodyLimit: 16 * 1024 * 1024 }),
    route('GET', MOONLIGHT_ROUTES.tray, (rc) => svc().tray(who(rc), Number(((rc.req.query ?? {}) as Record<string, string>).nights) || undefined)),
    route('POST', MOONLIGHT_ROUTES.trayVerdict, (rc) => svc().verdict(who(rc), TrayVerdictSchema.parse(rc.req.body ?? {}).items)),
    route('POST', MOONLIGHT_ROUTES.trayFinish, (rc) => svc().finish(who(rc), TrayFinishSchema.parse(rc.req.body ?? {}).night)),
    route('PUT', MOONLIGHT_ROUTES.prefs, (rc) => svc().setSurprise(who(rc), MoonlightPrefsSchema.parse(rc.req.body ?? {}).surprise_me)),
    // ---- the owner's ----
    { method: 'GET', path: MOONLIGHT_ROUTES.settings, profiles: ADMIN_PROFILES, auth: admin, handler: () => svc().cfg() },
    {
      method: 'PATCH', path: MOONLIGHT_ROUTES.settings, profiles: ADMIN_PROFILES, auth: admin,
      handler: (rc) => {
        // Only what was sent is changed (the schema would fill every other setting with its default).
        const body = (rc.req.body ?? {}) as Record<string, unknown>;
        const checked = MoonlightSettingsPatchSchema.parse(body) as Record<string, unknown>;
        const patch = Object.fromEntries(Object.keys(body).filter((name) => name in checked).map((name) => [name, checked[name]]));
        ctx.config.patch({ moonlight: patch });
        ctx.audit.record({ action: 'moonlight.settings', actor: rc.principal, target: 'moonlight', ip: rc.client.ip, detail: { fields: Object.keys(patch) } });
        return svc().cfg();
      },
    },
    {
      method: 'POST', path: MOONLIGHT_ROUTES.runNow, profiles: ADMIN_PROFILES, auth: admin,
      handler: (rc) => {
        ctx.audit.record({ action: 'moonlight.run_now', actor: rc.principal, target: 'moonlight', ip: rc.client.ip });
        return svc().runNow();
      },
    },
    {
      method: 'POST', path: MOONLIGHT_ROUTES.stop, profiles: ADMIN_PROFILES, auth: admin,
      handler: (rc) => {
        ctx.audit.record({ action: 'moonlight.stop', actor: rc.principal, target: 'moonlight', ip: rc.client.ip });
        svc().stopNow();
        return { ok: true };
      },
    },
  ];
}
