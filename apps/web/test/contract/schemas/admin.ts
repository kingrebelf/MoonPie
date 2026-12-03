/** zod mirrors of the admin answers that `@moonpie/shared` describes as interfaces only (model downloads, restore). */
import { z } from 'zod';
import { MODEL_DOWNLOAD_STATES } from '@moonpie/shared';
import type { ModelChecksum, ModelDownload, ModelDownloadList, RestoreResponse } from '@moonpie/shared';
import { mirror } from '../harness';

const nn = z.number().nullable();
const sn = z.string().nullable();

export const ModelDownloadSchema = mirror<ModelDownload>()(
  z.strictObject({
    id: z.string(), state: z.enum(MODEL_DOWNLOAD_STATES), url: z.string(), filename: z.string(), path: z.string(), bytes: z.number(), total: nn, speed_bps: z.number(), eta_s: nn,
    resumed_from: z.number(), queue_position: nn, expected_sha256: sn, sha256: sn, registered: sn, error: sn, created_at: z.number(), started_at: nn, finished_at: nn, created_by: z.string(),
    resumable: z.boolean(), partial_bytes: z.number(),
  }),
);
export const ModelDownloadListSchema = mirror<ModelDownloadList>()(z.strictObject({ downloads: z.array(ModelDownloadSchema), hf_token_configured: z.boolean() }));
export const ModelChecksumSchema = mirror<ModelChecksum>()(z.strictObject({ id: z.string(), file: z.string(), size: z.number(), sha256: z.string().regex(/^[0-9a-f]{64}$/), matches: z.boolean().nullable() }));
export const RestoreResponseSchema = mirror<RestoreResponse>()(z.strictObject({ restored: z.array(z.string()), skipped: z.array(z.string()), restart_required: z.boolean() }));
/** `GET /api/system/restore` (the shape of `client.system.restorePending()` in the shared client). */
export const RestoreStatusSchema = z.strictObject({
  pending: z.strictObject({ staged_at: z.number(), restored: z.array(z.string()) }).nullable(),
  last_applied: z.strictObject({ applied_at: z.number(), applied: z.array(z.string()), skipped: z.array(z.string()) }).nullable(),
});
