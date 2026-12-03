/**
 * Cold model starts on synchronous routes (`/v1/audio/speech` and friends). Loading a model can take minutes, longer
 * than a proxy will hold a request open (Cloudflare cuts it at 100 s with a 524). The server therefore answers such a
 * request with 503, `Retry-After: <s>` and the error code `model_loading` ("model loading, ~N s") while the model
 * loads, and clients send the same request again when told to. This module is that client half, shared by the web
 * UI and the desktop app: recognise the answer, and wait-and-retry with a cap and a way to cancel.
 *
 * Plain data and functions (no zod): the web bundle imports it.
 */

export const MODEL_LOADING_CODE = 'model_loading';
/** How long a client keeps retrying one request before it gives up (a cold 3D or video model can take minutes). */
export const MODEL_LOADING_MAX_WAIT_MS = 10 * 60_000;

export interface ModelLoadingInfo {
  /** The model being loaded, when the server names it. */
  model: string | null;
  /** The server's estimate of the seconds left, when it gives one. */
  etaS: number | null;
  /** Seconds to wait before the next try (`Retry-After`, clamped to 1..60). */
  retryAfterS: number;
  message: string;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * The loading details of an error answer, or null when it is not "model loading". `body` is the parsed JSON (any of
 * the three dialects: the code may sit in `error.code` or `error.type`); `retryAfterS` comes from the header.
 */
export function modelLoadingOf(status: number, body: unknown, retryAfterS: number | null | undefined): ModelLoadingInfo | null {
  if (status !== 503 || typeof body !== 'object' || body === null) return null;
  const root = body as Record<string, unknown>;
  const err = typeof root['error'] === 'object' && root['error'] !== null ? (root['error'] as Record<string, unknown>) : root;
  if (err['code'] !== MODEL_LOADING_CODE && err['type'] !== MODEL_LOADING_CODE) return null;
  const loading = (typeof root['loading'] === 'object' && root['loading'] !== null ? root['loading'] : typeof err['loading'] === 'object' && err['loading'] !== null ? err['loading'] : {}) as Record<string, unknown>;
  const message = typeof err['message'] === 'string' && err['message'] ? err['message'] : 'The model is loading.';
  const etaFromText = /~\s*(\d+)\s*s/.exec(message);
  const etaS = num(loading['eta_s']) ?? (etaFromText ? Number(etaFromText[1]) : null);
  const model = typeof loading['model'] === 'string' ? loading['model'] : null;
  const wait = num(retryAfterS ?? null) ?? Math.min(etaS ?? 5, 15);
  return { model, etaS, retryAfterS: Math.max(1, Math.min(60, wait)), message };
}

/** A wait that `signal` cuts short (rejects with an `AbortError`). */
export function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    const abortError = (): Error => Object.assign(new Error('The wait was cancelled.'), { name: 'AbortError' });
    if (signal?.aborted) return reject(abortError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface LoadingWaitOptions {
  signal?: AbortSignal | null;
  /** Give up after this long in all (default 10 minutes); the last "loading" answer is then returned as it is. */
  maxWaitMs?: number;
  /** Told before each wait: what is loading and when the next try is. */
  onLoading?: (info: ModelLoadingInfo & { attempt: number; waitedMs: number }) => void;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

/**
 * Run `attempt` until its result is not a "model loading" answer (as `loadingOf` reads it), waiting as the server
 * says in between. Returns the first other result, or the last loading one after `maxWaitMs`. A cancelled `signal`
 * rejects with an `AbortError`.
 */
export async function retryWhileLoading<T>(attempt: () => Promise<T>, loadingOf: (result: T) => ModelLoadingInfo | null | Promise<ModelLoadingInfo | null>, options: LoadingWaitOptions = {}): Promise<T> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? abortableSleep;
  const max = options.maxWaitMs ?? MODEL_LOADING_MAX_WAIT_MS;
  const started = now();
  for (let n = 1; ; n++) {
    const result = await attempt();
    const info = await loadingOf(result);
    if (!info) return result;
    const waitedMs = now() - started;
    const waitMs = info.retryAfterS * 1000;
    if (waitedMs + waitMs > max) return result;
    options.onLoading?.({ ...info, attempt: n, waitedMs });
    await sleep(waitMs, options.signal);
  }
}
