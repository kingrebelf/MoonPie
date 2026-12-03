import { z } from 'zod';
import { ROUTES, type ModelDownload, type ModelDownloadList } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { principalActor } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteDef } from '../http/registry.js';
import { sseEvent } from '../util/sse.js';
import { audit, param, parseBody, query } from './helpers.js';
import type { ModelDownloads } from './model-download.js';

const FINAL = new Set(['done', 'failed', 'cancelled', 'interrupted']);

/** `/api/models/downloads*` and `/api/models/{id}/checksum`: admin only, `full` listeners only. */
export function modelDownloadRoutes(ctx: AppContext, downloads: ModelDownloads): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  const one = (id: string): ModelDownload => {
    const download = downloads.get(id);
    if (!download) throw new ApiError(404, 'not_found', `no download ${id}`);
    return download;
  };
  // Outcomes are audited as they happen, whoever (or whatever) is still connected.
  downloads.on('update', (download) => {
    if (!FINAL.has(download.state)) return;
    ctx.audit.record({
      action: `model.download_${download.state}`,
      actor: 'system',
      target: download.filename,
      ok: download.state === 'done',
      detail: { id: download.id, bytes: download.bytes, registered: download.registered, error: download.error },
    });
  });

  return [
    {
      method: 'POST',
      path: ROUTES.modelDownloads,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const download = downloads.start(rc.req.body as never, principalActor(rc.principal));
        audit(ctx, rc, 'model.download', download.filename, { id: download.id, host: new URL(download.url).hostname, sha256_given: download.expected_sha256 !== null });
        void rc.reply.code(202);
        return download;
      },
    },
    {
      // The list is kept across restarts. `hf_token_configured` says whether secrets/hf-token is in place, never what is in it.
      method: 'GET',
      path: ROUTES.modelDownloads,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (): ModelDownloadList => ({ downloads: downloads.list(), hf_token_configured: downloads.hfTokenConfigured() }),
    },
    {
      // Run an interrupted, failed or cancelled download again under its id; the partial file is continued.
      method: 'POST',
      path: ROUTES.modelDownloadResume,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const before = one(id);
        const download = downloads.resume(id) ?? before;
        audit(ctx, rc, 'model.download_resume', download.filename, { id, from_state: before.state, partial_bytes: before.partial_bytes });
        void rc.reply.code(202);
        return download;
      },
    },
    { method: 'GET', path: ROUTES.modelDownload, profiles: ADMIN_PROFILES, auth: admin, handler: (rc) => one(param(rc, 'id')) },
    {
      // Progress as server-sent events: `progress` (a ModelDownload) at most four times a second, then `done`.
      method: 'GET',
      path: ROUTES.modelDownloadEvents,
      profiles: ADMIN_PROFILES,
      auth: admin,
      stream: true,
      handler: (rc) => {
        const id = param(rc, 'id');
        const first = one(id);
        rc.reply.hijack();
        const res = rc.reply.raw;
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
        const beat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
        const close = (): void => {
          clearInterval(beat);
          downloads.off('update', onUpdate);
        };
        const send = (download: ModelDownload): void => {
          // A slow reader gets fewer frames, not a growing buffer.
          if (res.writableLength < 64 * 1024 || FINAL.has(download.state)) res.write(sseEvent(download, 'progress'));
          if (FINAL.has(download.state)) {
            res.write(sseEvent(download, 'done'));
            close();
            res.end();
          }
        };
        const onUpdate = (download: ModelDownload): void => {
          if (download.id === id) send(download);
        };
        downloads.on('update', onUpdate);
        res.on('close', close);
        send(first);
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.modelDownload,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const before = one(id);
        const keepPart = query(rc, 'keep_part') === '1';
        const after = downloads.cancel(id, keepPart) ?? before;
        audit(ctx, rc, FINAL.has(before.state) ? 'model.download_forget' : 'model.download_cancel', before.filename, { id, keep_part: keepPart });
        return after;
      },
    },
    {
      method: 'POST',
      path: ROUTES.modelChecksum,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        const body = parseBody(z.object({ sha256: z.string().regex(/^[0-9a-fA-F]{64}$/, '64 hex characters').optional() }), rc.req.body);
        const result = await downloads.checksum(id, body.sha256);
        audit(ctx, rc, 'model.checksum', id, { matches: result.matches });
        return result;
      },
    },
  ];
}
