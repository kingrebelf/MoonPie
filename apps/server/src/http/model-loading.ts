import type { Database } from '../db/database.js';
import { ApiError } from './errors.js';

/** Load time assumed for a model that has never been loaded here (seconds). */
const DEFAULT_LOAD_S = 120;

/**
 * Seconds a load of `model` usually takes on this server: the mean of its last five successful loads in the pool's
 * switch log, or a default when there is none (or no pool).
 */
export function typicalLoadSeconds(db: Database, model: string): number {
  try {
    const rows = db.all<{ duration_ms: number | null }>(
      "SELECT duration_ms FROM switches WHERE model = ? AND action = 'load' AND ok = 1 AND duration_ms IS NOT NULL ORDER BY id DESC LIMIT 5",
      model,
    );
    const values = rows.map((row) => row.duration_ms).filter((value): value is number => typeof value === 'number' && value > 0);
    if (values.length === 0) return DEFAULT_LOAD_S;
    return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length / 1000);
  } catch {
    return DEFAULT_LOAD_S;
  }
}

/**
 * The 503 a synchronous request gets while its model loads (`settings.queue.loading_answer_s`): "model loading, ~N s",
 * `Retry-After` (at most 30 s, so a client checks back often) and `loading: { model, eta_s }` in the body. Clients
 * (the web UI, the desktop app, `packages/shared/src/model-loading.ts`) send the same request again.
 */
export function modelLoadingError(model: string, waitedS: number, typicalS: number): ApiError {
  const etaS = Math.max(5, Math.round(typicalS - waitedS));
  return new ApiError(503, 'model_loading', `model loading, ~${etaS} s: ${model} is being loaded; send the request again`, {
    retryAfterS: Math.min(30, Math.max(2, Math.round(etaS / 2))),
    extra: { loading: { model, eta_s: etaS } },
  });
}
