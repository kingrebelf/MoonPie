import type { FastifyRequest } from 'fastify';
import { PROP_SHOP_ROUTES } from '@moonpie/shared';
import type { GeneratorsExtension } from '../generators/index.js';
import { ArchiveSlots } from '../agents/zip.js';
import { principalActor, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { sendFile } from '../generators/files.js';
import { ApiError, notFound } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import { refuseInIncognito } from '../incognito.js';
import type { PropShop } from './service.js';

const params = (rc: RouteContext): Record<string, string> => (rc.req.params ?? {}) as Record<string, string>;

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

/** One pack download at a time per caller. */
const zipSlots = new ArchiveSlots();

/**
 * `/api/prop-shop/*` (scope `3d`; the `full` profile, so the web UI's listeners): a person's own packs. Painting needs
 * the `images` scope too and the planner the `llm` scope; the handlers say so. Owners and admin keys reach every pack.
 */
export function propShopRoutes(ctx: AppContext, service: () => PropShop | null, generators: () => GeneratorsExtension): RouteDef[] {
  const auth = { scope: '3d' as const };
  const profiles: readonly ProfileSelector[] = ['full'];
  const svc = (): PropShop => {
    const current = service();
    if (!current) throw notFound('Prop Shop is not available on this server');
    return current;
  };
  const pack = (rc: RouteContext) => svc().require(principalOf(rc), params(rc).id ?? '');
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles, auth, handler, ...extra });

  /** The 512 px thumbnail of one of the pack's pictures, through the image routes' own handler, as the caller. */
  const thumb = async (rc: RouteContext, jobId: string): Promise<unknown> => {
    const api = generators().api;
    if (!api) throw notFound();
    const req = Object.create(rc.req, { params: { value: { id: jobId } }, query: { value: {} } }) as FastifyRequest;
    await api.imageThumb({ ...rc, req }, principalOf(rc));
    return rc.reply;
  };

  return [
    route('GET', PROP_SHOP_ROUTES.info, (rc) => svc().info(principalOf(rc))),
    route('GET', PROP_SHOP_ROUTES.packs, (rc) => svc().list(principalOf(rc), (rc.req.query as { all?: string } | undefined)?.all === '1')),
    route('POST', PROP_SHOP_ROUTES.packs, (rc) => {
      refuseInIncognito(rc, 'A prop pack');
      const created = svc().create(principalOf(rc), rc.req.body);
      audit(rc, 'prop_shop.create', created.id, { props: created.items.length });
      void rc.reply.code(202);
      return created;
    }, { generation: true }),
    route('GET', PROP_SHOP_ROUTES.pack, (rc) => svc().toApi(pack(rc))),
    route('PATCH', PROP_SHOP_ROUTES.pack, (rc) => svc().update(pack(rc), rc.req.body)),
    route('DELETE', PROP_SHOP_ROUTES.pack, async (rc) => {
      const row = pack(rc);
      await svc().remove(row);
      audit(rc, 'prop_shop.delete', row.id, { title: row.title });
      return { id: row.id, deleted: true };
    }),
    route('POST', PROP_SHOP_ROUTES.restyle, (rc) => svc().restyle(principalOf(rc), pack(rc), rc.req.body), { generation: true }),
    route('POST', PROP_SHOP_ROUTES.items, (rc) => svc().addItem(principalOf(rc), pack(rc), rc.req.body), { generation: true }),
    route('PATCH', PROP_SHOP_ROUTES.item, (rc) => svc().updateItem(pack(rc), params(rc).n ?? '', rc.req.body)),
    route('DELETE', PROP_SHOP_ROUTES.item, (rc) => svc().removeItem(pack(rc), params(rc).n ?? '')),
    route('POST', PROP_SHOP_ROUTES.reroll, (rc) => svc().reroll(principalOf(rc), pack(rc), params(rc).n ?? '', rc.req.body), { generation: true }),
    route('POST', PROP_SHOP_ROUTES.rebuild, (rc) => svc().rebuild(principalOf(rc), pack(rc), params(rc).n ?? ''), { generation: true }),
    route('GET', PROP_SHOP_ROUTES.model, (rc) => {
      const file = svc().modelFile(pack(rc), params(rc).n ?? '');
      sendFile(rc, file.path, { mime: 'model/gltf-binary', filename: file.name, cacheControl: 'private, max-age=60' });
      return rc.reply;
    }),
    route('GET', PROP_SHOP_ROUTES.picture, (rc) => thumb(rc, svc().pictureJob(pack(rc), params(rc).n ?? ''))),
    route('GET', PROP_SHOP_ROUTES.reference, (rc) => thumb(rc, svc().pictureJob(pack(rc), null))),
    route('POST', PROP_SHOP_ROUTES.build, (rc) => {
      const row = pack(rc);
      const started = svc().build(principalOf(rc), row, rc.req.body);
      audit(rc, 'prop_shop.build', row.id, { props: started.items.filter((item) => item.build.state === 'waiting').length, start: started.settings?.start, formats: started.settings?.formats });
      void rc.reply.code(202);
      return started;
    }, { generation: true }),
    route('POST', PROP_SHOP_ROUTES.cancel, async (rc) => {
      const row = pack(rc);
      const stopped = await svc().cancel(row);
      audit(rc, 'prop_shop.cancel', row.id);
      return stopped;
    }),
    route('GET', PROP_SHOP_ROUTES.download, (rc) => {
      const row = pack(rc);
      const release = zipSlots.take(principalActor(principalOf(rc)));
      if (!release) throw new ApiError(429, 'rate_limited', 'a download for this credential is still being made; wait for it to finish', { retryAfterS: 10 });
      let made: ReturnType<PropShop['zip']>;
      try {
        made = svc().zip(row);
      } catch (error) {
        release();
        throw error;
      }
      made.stream.once('close', release);
      void rc.reply.header('Content-Type', 'application/zip').header('Content-Disposition', `attachment; filename="${made.name}"`).header('Cache-Control', 'no-store');
      return rc.reply.send(made.stream);
    }),
  ];
}
