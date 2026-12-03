import { RADIO_ROUTES, type Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { sendFile } from '../generators/files.js';
import { ApiError, notFound } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { RadioService } from './service.js';

const params = (rc: RouteContext): Record<string, string> => (rc.req.params ?? {}) as Record<string, string>;

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/**
 * `/api/radio/*` (scope `sound`, the `full` profile only): the caller's stations, the play queue of each and its
 * audio. A station is its owner's; an admin may open any. While `radio.enabled` is off everything answers 404.
 */
export function radioRoutes(ctx: AppContext, service: () => RadioService | null, enabled: () => boolean): RouteDef[] {
  const auth = { scope: 'sound' as Scope };
  const profiles = ADMIN_PROFILES;
  const svc = (): RadioService => {
    const current = service();
    if (!current || !enabled()) throw notFound('Pie Radio is turned off on this server');
    return current;
  };
  const station = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void => ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const audio = { cacheControl: 'private, max-age=3600', inline: true } as const;

  return [
    {
      // Answers even while the radio is off, so the page can say so.
      method: 'GET', path: RADIO_ROUTES.info, profiles, auth,
      handler: async (rc) => {
        const current = service();
        if (!current) throw notFound('Pie Radio is not available on this server');
        return current.info(principalOf(rc));
      },
    },
    { method: 'GET', path: RADIO_ROUTES.stations, profiles, auth, handler: (rc) => ({ stations: svc().list(principalOf(rc)) }) },
    {
      method: 'POST', path: RADIO_ROUTES.stations, profiles, auth,
      handler: (rc) => {
        refuseInIncognito(rc, 'A radio station');
        const created = svc().create(principalOf(rc), rc.req.body);
        audit(rc, 'radio.station.create', created.id, { name: created.name });
        void rc.reply.code(201);
        return created;
      },
    },
    { method: 'GET', path: RADIO_ROUTES.station, profiles, auth, handler: (rc) => svc().view(principalOf(rc), station(rc)) },
    {
      method: 'PATCH', path: RADIO_ROUTES.station, profiles, auth,
      handler: (rc) => {
        const row = station(rc);
        const updated = svc().update(principalOf(rc), row, rc.req.body);
        audit(rc, 'radio.station.update', row.id, { fields: Object.keys((rc.req.body ?? {}) as object) });
        return updated;
      },
    },
    {
      method: 'DELETE', path: RADIO_ROUTES.station, profiles, auth,
      handler: (rc) => {
        const row = station(rc);
        svc().remove(row);
        audit(rc, 'radio.station.delete', row.id, { name: row.name });
        return { deleted: true };
      },
    },
    {
      method: 'GET', path: RADIO_ROUTES.queue, profiles, auth,
      handler: (rc) => {
        refuseInIncognito(rc, 'Radio listening history');
        const listening = ['1', 'true'].includes(String((rc.req.query as Record<string, unknown> | undefined)?.listening ?? ''));
        return svc().queue(principalOf(rc), station(rc), listening);
      },
    },
    { method: 'POST', path: RADIO_ROUTES.next, profiles, auth, handler: (rc) => svc().next(principalOf(rc), station(rc), rc.req.body) },
    { method: 'POST', path: RADIO_ROUTES.vote, profiles, auth, handler: (rc) => svc().vote(principalOf(rc), station(rc), rc.req.body) },
    {
      method: 'POST', path: RADIO_ROUTES.request, profiles, auth, generation: true,
      handler: (rc) => {
        refuseInIncognito(rc, 'A requested song');
        return svc().request(principalOf(rc), station(rc), rc.req.body);
      },
    },
    {
      method: 'GET', path: RADIO_ROUTES.songAudio, profiles, auth,
      handler: (rc) => {
        const file = svc().songFile(principalOf(rc), station(rc), params(rc).job ?? '');
        sendFile(rc, file.path, { mime: file.mime, ...audio });
      },
    },
    { method: 'GET', path: RADIO_ROUTES.breakAudio, profiles, auth, handler: (rc) => sendFile(rc, svc().breakFile(principalOf(rc), station(rc), params(rc).job ?? ''), { mime: 'audio/mpeg', ...audio }) },
    {
      method: 'GET', path: RADIO_ROUTES.jingleAudio, profiles, auth,
      handler: (rc) => {
        const file = svc().jingleFile(station(rc));
        if (!file) throw notFound('this station has no jingle yet');
        sendFile(rc, file, { mime: 'audio/wav', ...audio });
      },
    },
  ];
}
