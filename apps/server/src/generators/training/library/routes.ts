import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { DATASET_LIBRARY_ROUTES as R, DATASET_TEMPLATES, isHubName } from '@moonpie/shared';
import type { Principal } from '../../../auth/principal.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../../../http/registry.js';
import { ApiError } from '../../../http/errors.js';
import { refuseInIncognito } from '../../../incognito.js';
import type { DatasetLibraryService } from './index.js';

const MIB = 1024 * 1024;

const q = (rc: RouteContext, name: string): string | undefined => {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
};
const int = (value: string | undefined, fallback: number, min: number, max: number): number => {
  const parsed = Number(value);
  return value === undefined || value === '' || !Number.isFinite(parsed) ? fallback : Math.max(min, Math.min(max, Math.trunc(parsed)));
};
const p = (rc: RouteContext, name: string): string => String((rc.req.params as Record<string, string>)[name] ?? '');

/** Send a file from disk (with a download name for exports). */
function sendFile(rc: RouteContext, path: string, type: string, options: { attachment?: string; cache?: string } = {}): unknown {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new ApiError(404, 'not_found', 'The file is missing');
  }
  void rc.reply.header('Content-Type', type).header('Content-Length', String(size)).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox");
  if (options.cache) void rc.reply.header('Cache-Control', options.cache);
  if (options.attachment) void rc.reply.header('Content-Disposition', `attachment; filename="${options.attachment.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  return rc.reply.send(createReadStream(path));
}

/**
 * The Dataset Library's routes (`/v1/training/*`, scope `training`, docs/TRAINING.md#dataset-library), on the same
 * listeners as the rest of the studio. Writes are refused in incognito.
 */
export function libraryRoutes(service: DatasetLibraryService): RouteDef[] {
  const routes: RouteDef[] = [];
  const add = (method: RouteDef['method'], path: string, handler: (rc: RouteContext, who: Principal) => unknown, options: { bodyLimit?: number; write?: boolean } = {}): void => {
    routes.push({
      method,
      path,
      profiles: API_PROFILES,
      auth: { scope: 'training' },
      dialect: 'moonpie',
      ...(options.bodyLimit ? { bodyLimit: options.bodyLimit } : {}),
      handler: (rc) => {
        if (options.write) refuseInIncognito(rc, 'Training data');
        return handler(rc, rc.principal as Principal);
      },
    });
  };
  const who = (principal: Principal) => ({ principal });
  const body = (rc: RouteContext): unknown => rc.req.body ?? {};
  const { browser, downloads, library, images } = service;

  // ---- browser -----------------------------------------------------------------------------------------------
  add('GET', R.hubCurated, (_rc, principal) => browser.curated(principal));
  add('GET', R.hubSearch, (rc, principal) => browser.search(principal, { q: (q(rc, 'q') ?? '').slice(0, 200), sort: q(rc, 'sort') ?? 'downloads', ...(q(rc, 'task') ? { task: q(rc, 'task') as string } : {}), limit: int(q(rc, 'limit'), 30, 1, 100) }));
  add('GET', R.hubDataset, (rc, principal) => browser.detail(principal, `${p(rc, 'owner')}/${p(rc, 'name')}`));
  add('GET', R.hubPreview, (rc, principal) => browser.preview(principal, `${p(rc, 'owner')}/${p(rc, 'name')}`, (q(rc, 'config') ?? 'default').slice(0, 200), (q(rc, 'split') ?? 'train').slice(0, 100)));
  add('GET', R.hubAsset, async (rc, principal) => {
    const asset = await browser.hub.asset(q(rc, 'u') ?? '', browser.tokenFor(principal));
    void rc.reply.header('Content-Type', asset.type).header('Cache-Control', 'private, max-age=3600').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox");
    return rc.reply.send(asset.body);
  });
  add('GET', R.hubAvatar, async (rc) => {
    const name = p(rc, 'name');
    if (!isHubName(name)) throw new ApiError(400, 'invalid_request', 'name: a Hugging Face user or organisation name');
    const logos = service.logos();
    if (!logos) throw new ApiError(404, 'not_found', 'Logos are not available on this server');
    const logo = await logos.get(name);
    if (!logo) throw new ApiError(404, 'not_found', `${name} has no logo on Hugging Face`);
    void rc.reply.header('Content-Type', logo.type).header('Cache-Control', `private, max-age=${logo.stale ? 600 : 86_400}`).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox");
    return logo.data;
  });

  // ---- downloads ----------------------------------------------------------------------------------------------
  add('POST', R.download, async (rc, principal) => rc.reply.status(202).send(await downloads.start(who(principal), body(rc))), { write: true });
  add('GET', R.downloads, (_rc, principal) => downloads.list(principal));
  add('POST', R.datasetResume, (rc, principal) => downloads.resume(who(principal), p(rc, 'id')), { write: true });

  // ---- library ------------------------------------------------------------------------------------------------
  add('POST', R.datasetCreate, async (rc, principal) => rc.reply.status(201).send(await library.create(who(principal), body(rc))), { write: true, bodyLimit: 64 * MIB });
  add('GET', R.datasetTags, (_rc, principal) => library.tags(principal));
  add('GET', R.datasetTemplates, () => ({ templates: DATASET_TEMPLATES }));
  add('POST', R.datasetParse, (rc) => library.parse(body(rc)), { bodyLimit: 24 * MIB });
  add('PATCH', R.datasetRowsEdit, (rc, principal) => library.editRows(who(principal), p(rc, 'id'), body(rc)), { write: true, bodyLimit: 64 * MIB });
  add('POST', R.datasetFromChats, (rc, principal) => library.fromChats(who(principal), p(rc, 'id'), body(rc)), { write: true });
  add('GET', R.datasetVersions, (rc, principal) => library.versions(principal, p(rc, 'id')));
  add('POST', R.datasetVersions, (rc, principal) => rc.reply.status(201).send(library.takeSnapshot(who(principal), p(rc, 'id'), body(rc))), { write: true });
  add('POST', R.datasetVersionRestore, (rc, principal) => library.restore(who(principal), p(rc, 'id'), int(p(rc, 'version'), 0, 0, 1_000_000)), { write: true });
  add('DELETE', R.datasetVersion, (rc, principal) => library.dropVersion(principal, p(rc, 'id'), int(p(rc, 'version'), 0, 0, 1_000_000)), { write: true });
  add('POST', R.datasetSplit, (rc, principal) => library.split(who(principal), p(rc, 'id'), body(rc), (row, ratios, seed) => images.splitInPlace(row, ratios, seed)), { write: true });
  add('POST', R.datasetDedupe, (rc, principal) => library.dedupe(who(principal), p(rc, 'id'), body(rc), (row, distance, dryRun) => images.dedupe(row, distance, dryRun)), { write: true });
  add('POST', R.datasetFilter, (rc, principal) => library.filter(who(principal), p(rc, 'id'), body(rc), (row, flags, dryRun) => images.filterFlags(row, flags, dryRun)), { write: true });
  add('GET', R.datasetExports, (rc, principal) => library.exportList(principal, p(rc, 'id')));
  add('POST', R.datasetExports, async (rc, principal) => {
    const result = await library.startExport(who(principal), p(rc, 'id'), body(rc));
    return rc.reply.status(result.status).send(result.file);
  }, { write: true });
  add('GET', R.datasetExport, (rc, principal) => {
    const path = library.exportPath(principal, p(rc, 'id'), p(rc, 'file'));
    const type = path.endsWith('.zip') ? 'application/zip' : path.endsWith('.parquet') ? 'application/vnd.apache.parquet' : path.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'application/x-ndjson';
    return sendFile(rc, path, type, { attachment: basename(path) });
  });
  add('DELETE', R.datasetExport, (rc, principal) => library.removeExport(principal, p(rc, 'id'), p(rc, 'file')), { write: true });

  // ---- images -------------------------------------------------------------------------------------------------
  add('GET', R.datasetImages, (rc, principal) => images.list(principal, p(rc, 'id'), {
    offset: int(q(rc, 'offset'), 0, 0, 10_000_000), limit: int(q(rc, 'limit'), 60, 1, 500),
    ...(q(rc, 'q') ? { q: (q(rc, 'q') as string).slice(0, 200) } : {}), ...(q(rc, 'flag') ? { flag: q(rc, 'flag') as string } : {}), ...(q(rc, 'split') ? { split: q(rc, 'split') as string } : {}),
  }));
  add('POST', R.datasetImages, async (rc, principal) => {
    const max = service.settings().image_upload_max_mb * MIB;
    return rc.reply.status(201).send(await images.add(who(principal), p(rc, 'id'), rc.req.body, rc.req.headers['content-type'], max));
  }, { write: true, bodyLimit: Math.ceil(service.settings().image_upload_max_mb * MIB * 1.37) + MIB });
  add('PATCH', R.datasetImagesBulk, (rc, principal) => images.bulk(who(principal), p(rc, 'id'), body(rc)), { write: true, bodyLimit: 16 * MIB });
  add('PATCH', R.datasetImage, (rc, principal) => images.patch(principal, p(rc, 'id'), p(rc, 'image'), body(rc)), { write: true });
  add('DELETE', R.datasetImage, (rc, principal) => images.remove(principal, p(rc, 'id'), p(rc, 'image')), { write: true });
  add('GET', R.datasetImageFile, (rc, principal) => {
    const file = images.filePath(principal, p(rc, 'id'), p(rc, 'image'), p(rc, 'file'));
    return sendFile(rc, file.path, file.type, { cache: 'private, max-age=86400' });
  });
  add('PUT', R.datasetImageFile, (rc, principal) => images.putFile(principal, p(rc, 'id'), p(rc, 'image'), p(rc, 'file'), rc.req.body, rc.req.headers['content-type']), { write: true, bodyLimit: 96 * MIB });
  add('DELETE', R.datasetImageFile, (rc, principal) => images.removeFile(principal, p(rc, 'id'), p(rc, 'image'), p(rc, 'file')), { write: true });
  add('POST', R.datasetCaption, (rc, principal) => rc.reply.status(202).send(images.caption(who(principal), p(rc, 'id'), body(rc), service.settings().caption_model)), { write: true });
  add('POST', R.datasetCheck, async (rc, principal) => rc.reply.status(202).send(await images.check(who(principal), p(rc, 'id'), body(rc))), { write: true });
  add('POST', R.datasetBuckets, (rc, principal) => images.buckets(who(principal), p(rc, 'id'), body(rc)), { write: true });
  add('GET', R.captionModels, (_rc, principal) => images.captionModels(principal));

  return routes;
}
