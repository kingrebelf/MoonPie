import { SHARE_ROUTES, type Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import { serveStatic } from '../http/static.js';
import { refuseInIncognito } from '../incognito.js';
import type { ShareService } from './service.js';

const params = (rc: RouteContext): Record<string, string> => (rc.req.params ?? {}) as Record<string, string>;
const query = (rc: RouteContext): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries((rc.req.query ?? {}) as Record<string, string | string[] | undefined>)) out[name] = Array.isArray(value) ? value[0] : value;
  return out;
};

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/** Scopes whose results can be shared: holding any one opens the management routes; each target is checked by kind. */
export const SHARE_SCOPES: readonly Scope[] = ['images', '3d', 'sound', 'video'];

/**
 * `/api/shares*` (any generator scope; the `full` profile, so the web UI's listeners): a person's own share links.
 * Owners and admin keys can list everyone's with `?all=1`.
 *
 * `/s/:token` and `/api/share/:token*` (no credential: the token is one) are served where the web UI is (`full` and
 * `public-ui`), never on `public-api` or the studio listeners, and answer 404 to everything while
 * `settings.shares.enabled` is off. They only read.
 */
export function shareRoutes(ctx: AppContext, service: () => ShareService | null): RouteDef[] {
  const auth = { anyScope: SHARE_SCOPES };
  const profiles: readonly ProfileSelector[] = ['full'];
  const open: readonly ProfileSelector[] = ['full', 'public-ui'];
  const svc = (): ShareService => {
    const current = service();
    if (!current) throw notFound('share links are not available on this server');
    return current;
  };
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const share = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');
  /** Answers to visitors are never stored by anything in between, and never indexed. */
  const closed = (rc: RouteContext): void => {
    void rc.reply.header('Cache-Control', 'no-store');
    void rc.reply.header('X-Robots-Tag', 'noindex, nofollow');
  };

  return [
    { method: 'GET', path: SHARE_ROUTES.info, profiles, auth, handler: (rc) => svc().info(principalOf(rc)) },
    { method: 'GET', path: SHARE_ROUTES.list, profiles, auth, handler: (rc) => svc().list(principalOf(rc), query(rc)) },
    {
      method: 'POST', path: SHARE_ROUTES.list, profiles, auth,
      handler: async (rc) => {
        refuseInIncognito(rc, 'A share link');
        const created = await svc().create(principalOf(rc), rc.req.body);
        audit(rc, 'share.create', created.share.id, {
          target_type: created.share.target_type, target: created.share.target_id, expires_at: created.share.expires_at,
          has_passcode: created.share.has_passcode, allow_download: created.share.allow_download,
        });
        void rc.reply.code(201);
        void rc.reply.header('Cache-Control', 'no-store');
        return created;
      },
    },
    { method: 'GET', path: SHARE_ROUTES.one, profiles, auth, handler: (rc) => svc().toApi(share(rc)) },
    {
      method: 'PATCH', path: SHARE_ROUTES.one, profiles, auth,
      handler: async (rc) => {
        const row = share(rc);
        const updated = await svc().update(row, rc.req.body);
        const fields = Object.keys((rc.req.body ?? {}) as object);
        audit(rc, 'share.update', row.id, { fields: fields.filter((name) => name !== 'passcode'), passcode_changed: fields.includes('passcode') });
        return updated;
      },
    },
    {
      method: 'DELETE', path: SHARE_ROUTES.one, profiles, auth,
      handler: (rc) => {
        const row = share(rc);
        svc().remove(row);
        audit(rc, 'share.delete', row.id, { target_type: row.target_type, target: row.target_id });
        return { id: row.id, deleted: true };
      },
    },
    {
      method: 'POST', path: SHARE_ROUTES.rotate, profiles, auth,
      handler: (rc) => {
        const row = share(rc);
        const rotated = svc().rotate(row);
        audit(rc, 'share.rotate', row.id);
        void rc.reply.header('Cache-Control', 'no-store');
        return rotated;
      },
    },
    {
      method: 'POST', path: SHARE_ROUTES.revoke, profiles, auth,
      handler: (rc) => {
        const row = share(rc);
        const revoked = svc().revoke(row);
        audit(rc, 'share.revoke', row.id, { views: row.view_count });
        return revoked;
      },
    },

    // ---- visitors: no credential ----
    {
      method: 'GET', path: SHARE_ROUTES.page, profiles: open, auth: 'public',
      handler: (rc) => {
        const current = service();
        const webDir = ctx.config.value.web.dir;
        if (!current || !current.settings().enabled || !webDir) throw notFound();
        // The same shell for every token: whether a link works is only ever said by the data route, under its limits.
        rc.reply.hijack();
        rc.reply.raw.setHeader('X-Robots-Tag', 'noindex, nofollow');
        if (serveStatic(rc.reply.raw, webDir, '/share.html', false, 'share.html')) return rc.reply;
        rc.reply.raw.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }));
        return rc.reply;
      },
    },
    {
      method: 'GET', path: SHARE_ROUTES.view, profiles: open, auth: 'public',
      handler: (rc) => {
        closed(rc);
        const current = service();
        if (!current) throw notFound();
        return current.open(params(rc).token ?? '', query(rc).k, rc.client.ip);
      },
    },
    {
      method: 'POST', path: SHARE_ROUTES.unlock, profiles: open, auth: 'public', bodyLimit: 4096,
      handler: (rc) => {
        closed(rc);
        const current = service();
        if (!current) throw notFound();
        return current.unlock(params(rc).token ?? '', rc.req.body, rc.client.ip);
      },
    },
    {
      method: 'GET', path: SHARE_ROUTES.file, profiles: open, auth: 'public',
      handler: async (rc) => {
        void rc.reply.header('X-Robots-Tag', 'noindex, nofollow');
        const current = service();
        if (!current) throw notFound();
        const p = params(rc);
        await current.file(rc, p.token ?? '', p.item ?? '', p.what ?? '', query(rc).k);
        return rc.reply;
      },
    },
  ];
}
