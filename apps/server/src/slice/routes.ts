import { SLICE_ROUTES } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { sendFile } from '../generators/files.js';
import { ApiError, notFound } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { SliceService } from './service.js';

const params = (rc: RouteContext): Record<string, string> => (rc.req.params ?? {}) as Record<string, string>;

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/**
 * `/api/daily-slice/*` (any signed-in user or key, the `full` profile only): the caller's own briefing settings and
 * editions. What a briefing may contain follows the caller's scopes (facts.ts). While `daily_slice.enabled` is off
 * everything but `info` answers 404.
 */
export function sliceRoutes(ctx: AppContext, service: () => SliceService | null, enabled: () => boolean): RouteDef[] {
  const auth = 'authenticated' as const;
  const profiles = ADMIN_PROFILES;
  const svc = (): SliceService => {
    const current = service();
    if (!current || !enabled()) throw notFound('Daily Slice is turned off on this server');
    return current;
  };
  const edition = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');
  const audit = (rc: RouteContext, action: string, detail: Record<string, unknown> = {}): void => ctx.audit.record({ action, actor: rc.principal, ip: rc.client.ip, detail });

  return [
    {
      method: 'GET', path: SLICE_ROUTES.info, profiles, auth,
      handler: (rc) => {
        const current = service();
        if (!current) throw notFound('Daily Slice is not available on this server');
        return current.info(principalOf(rc));
      },
    },
    {
      method: 'PATCH', path: SLICE_ROUTES.settings, profiles, auth,
      handler: (rc) => {
        refuseInIncognito(rc, 'Briefing settings');
        const saved = svc().save(principalOf(rc), rc.req.body);
        audit(rc, 'daily_slice.settings', { enabled: saved.settings.enabled, format: saved.settings.format, fields: Object.keys((rc.req.body ?? {}) as object) });
        return saved;
      },
    },
    { method: 'GET', path: SLICE_ROUTES.preview, profiles, auth, handler: (rc) => svc().preview(principalOf(rc)) },
    {
      method: 'POST', path: SLICE_ROUTES.run, profiles, auth, generation: true,
      handler: (rc) => {
        refuseInIncognito(rc, 'A briefing');
        const made = svc().runNow(principalOf(rc), rc.req.body);
        audit(rc, 'daily_slice.run', { edition: made.id });
        void rc.reply.code(201);
        return made;
      },
    },
    { method: 'GET', path: SLICE_ROUTES.editions, profiles, auth, handler: (rc) => ({ editions: svc().list(principalOf(rc), Number((rc.req.query as Record<string, string> | undefined)?.limit) || 30) }) },
    { method: 'GET', path: SLICE_ROUTES.edition, profiles, auth, handler: (rc) => svc().toApi(edition(rc)) },
    {
      method: 'DELETE', path: SLICE_ROUTES.edition, profiles, auth,
      handler: (rc) => {
        svc().remove(edition(rc));
        return { deleted: true };
      },
    },
    { method: 'GET', path: SLICE_ROUTES.editionAudio, profiles, auth, handler: (rc) => sendFile(rc, svc().file(edition(rc), 'audio'), { mime: 'audio/mpeg', inline: true, filename: 'daily-slice.mp3', cacheControl: 'private, max-age=3600' }) },
    { method: 'GET', path: SLICE_ROUTES.editionVideo, profiles, auth, handler: (rc) => sendFile(rc, svc().file(edition(rc), 'video'), { mime: 'video/mp4', inline: true, filename: 'daily-slice.mp4', cacheControl: 'private, max-age=3600' }) },
  ];
}
