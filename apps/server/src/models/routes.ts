import { HUB_SORTS, RECOMMENDATION_USES, ROUTES, anyKnownMaker, isHubName, type RecommendationUse } from '@moonpie/shared';
import { principalActor } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { audit, param, query } from '../admin/helpers.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import type { ModelLibrary } from './library.js';

/** Upload chunks are read whole before the handler runs; this is the most a chunk request may carry (the setting's maximum). */
export const UPLOAD_CHUNK_CEILING = 268_435_456;

/**
 * The model library's routes (admin only, `full` listeners only): `/api/models/hardware`, `/fit`, `/library`,
 * `/hub/*`, `/local/*`, `/uploads*`, `/llm*`. One exception: `/makers/{name}/logo` is open to every signed-in user. The registry (`/api/models`, `/api/models/{id}`) and the downloads
 * (`/api/models/downloads*`) are elsewhere; these add to them.
 */
export function modelLibraryRoutes(ctx: AppContext, library: ModelLibrary): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const actor = (rc: RouteContext): string => principalActor(rc.principal);
  const sendLogo = async (rc: RouteContext, name: string): Promise<Buffer> => {
    const logo = await library.logos.get(name);
    if (!logo) throw new ApiError(404, 'not_found', `${name} has no logo on Hugging Face`);
    // Raster pictures only (checked by their bytes); nosniff and a closed CSP in case one is opened on its own.
    void rc.reply
      .header('Content-Type', logo.type)
      .header('Cache-Control', `private, max-age=${logo.stale ? 600 : 86_400}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox");
    return logo.data;
  };
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles: ADMIN_PROFILES, auth: admin, handler, ...extra });
  const int = (rc: RouteContext, name: string, fallback: number, min: number, max: number): number => {
    const raw = query(rc, name);
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < min || value > max) throw new ApiError(400, 'invalid_request', `${name}: a whole number from ${min} to ${max}`);
    return value;
  };

  return [
    route('GET', ROUTES.modelHardware, () => library.hardware()),
    route('POST', ROUTES.modelFit, (rc) => library.fit(rc.req.body)),
    route('GET', ROUTES.modelLibrary, () => library.library()),

    route('GET', ROUTES.modelHubSearch, async (rc) => {
      const sort = query(rc, 'sort') ?? 'downloads';
      if (!(HUB_SORTS as readonly string[]).includes(sort)) throw new ApiError(400, 'invalid_request', `sort: one of ${HUB_SORTS.join(', ')}`);
      const q = (query(rc, 'q') ?? '').slice(0, 200);
      const author = query(rc, 'author')?.trim() || null;
      if (author && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(author)) throw new ApiError(400, 'invalid_request', 'author: a Hugging Face user or organisation name');
      const filter = query(rc, 'filter');
      if (filter !== undefined && filter !== 'gguf') throw new ApiError(400, 'invalid_request', 'filter: only gguf is supported (llama-server runs GGUF files)');
      return library.search({ q, sort: sort as (typeof HUB_SORTS)[number], author, limit: int(rc, 'limit', 30, 1, 100) });
    }),
    route('GET', ROUTES.modelHubRecommended, async (rc) => {
      const use = query(rc, 'use');
      if (use && !(RECOMMENDATION_USES as readonly string[]).includes(use)) throw new ApiError(400, 'invalid_request', `use: one of ${RECOMMENDATION_USES.join(', ')}`);
      return library.recommended((use as RecommendationUse | undefined) ?? null);
    }),
    route('GET', ROUTES.modelHubAvatar, async (rc) => {
      const name = param(rc, 'name');
      if (!isHubName(name)) throw new ApiError(400, 'invalid_request', 'name: a Hugging Face user or organisation name');
      return sendLogo(rc, name);
    }),
    // Any signed-in user (the Studio's engine pickers): only the logos of known model makers, so a user who is not an
    // admin cannot make the server fetch an arbitrary account's picture.
    route('GET', ROUTES.modelMakerLogo, async (rc) => {
      const name = param(rc, 'name');
      const maker = isHubName(name) ? anyKnownMaker(name) : null;
      if (!maker) throw new ApiError(404, 'not_found', `${name} is not a known model maker`);
      return sendLogo(rc, maker);
    }, { auth: 'authenticated' }),
    route('GET', ROUTES.modelHubRepo, async (rc) => library.repoDetails(`${param(rc, 'owner')}/${param(rc, 'name')}`)),

    route('GET', ROUTES.modelLocalBrowse, (rc) => library.browse(query(rc, 'path') || undefined)),
    route('POST', ROUTES.modelLocalScan, (rc) => {
      const result = library.scan();
      audit(ctx, rc, 'model.local_scan', null, { roots: result.roots.length, groups: result.groups.length, truncated: result.truncated });
      return result;
    }),

    route('GET', ROUTES.modelUploads, () => ({ uploads: library.uploads.list(), max_bytes: ctx.config.settings.models.upload_max_bytes, chunk_bytes: library.uploads.chunkBytes() })),
    route('POST', ROUTES.modelUploads, (rc) => {
      const upload = library.uploads.create(rc.req.body as never, actor(rc));
      audit(ctx, rc, 'model.upload_start', upload.filename, { id: upload.id, size: upload.size });
      void rc.reply.code(201);
      return upload;
    }),
    route('GET', ROUTES.modelUpload, (rc) => {
      const upload = library.uploads.get(param(rc, 'id'));
      if (!upload) throw new ApiError(404, 'not_found', `no upload ${param(rc, 'id')}`);
      return upload;
    }),
    route('PUT', ROUTES.modelUpload, async (rc) => {
      const raw = query(rc, 'offset');
      const offset = Number(raw);
      if (raw === undefined || !Number.isInteger(offset) || offset < 0) throw new ApiError(400, 'invalid_request', 'offset: the byte offset of this chunk (?offset=)');
      const body = rc.req.body;
      const chunk = Buffer.isBuffer(body) ? body : body === undefined || body === null ? Buffer.alloc(0) : null;
      if (!chunk) throw new ApiError(400, 'invalid_request', 'send the chunk as the raw body with Content-Type: application/octet-stream');
      const upload = await library.uploads.put(param(rc, 'id'), offset, chunk);
      if (upload.state === 'complete' || upload.state === 'failed') audit(ctx, rc, `model.upload_${upload.state}`, upload.filename, { id: upload.id, size: upload.size, sha256: upload.sha256, error: upload.error });
      return upload;
    }, { bodyLimit: UPLOAD_CHUNK_CEILING }),
    route('DELETE', ROUTES.modelUpload, (rc) => {
      const upload = library.uploads.cancel(param(rc, 'id'));
      if (!upload) throw new ApiError(404, 'not_found', `no upload ${param(rc, 'id')}`);
      audit(ctx, rc, 'model.upload_cancel', upload.filename, { id: upload.id, received: upload.received });
      return upload;
    }),

    route('POST', ROUTES.modelLlm, async (rc) => {
      const result = await library.register(rc.req.body, rc.principal);
      if (result.applied !== 'dry_run') void rc.reply.code(201);
      return result;
    }),
    route('POST', ROUTES.modelLlmAdapters, async (rc) => {
      const result = await library.registerAdapter(rc.req.body, rc.principal);
      void rc.reply.code(201);
      return result;
    }),
    route('POST', ROUTES.modelLlmApplyAdapters, (rc) => {
      const result = library.applyAdapters(param(rc, 'id'), rc.principal);
      void rc.reply.code(202);
      return result;
    }),
    route('PATCH', ROUTES.modelLlmEntry, (rc) => library.patch(param(rc, 'id'), rc.req.body, rc.principal)),
    route('DELETE', ROUTES.modelLlmEntry, (rc) => library.remove(param(rc, 'id'), query(rc, 'delete_file') === '1' || query(rc, 'delete_file') === 'true', rc.principal)),
    route('POST', ROUTES.modelLlmDefault, (rc) => library.setDefault(param(rc, 'id'), rc.principal)),
    route('POST', ROUTES.modelLlmTemplate, async (rc) => library.fixTemplate(param(rc, 'id'), rc.req.body, rc.principal)),
    route('POST', ROUTES.modelLlmTest, (rc) => {
      const test = library.startTest(param(rc, 'id'), rc.principal);
      void rc.reply.code(202);
      return test;
    }),
    route('GET', ROUTES.modelLlmTest, (rc) => {
      const test = library.getTest(param(rc, 'id'));
      if (!test) throw new ApiError(404, 'not_found', `${param(rc, 'id')} has not been tested`);
      return test;
    }),
  ];
}
