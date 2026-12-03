import { ApiError } from '../http/errors.js';

/**
 * `POST /v1/jobs/{id}/clip` for a finished sound or song: the request checked in the legacy order and wording, and
 * turned into the `sound` worker's `clip` spec plus the `meta.clip` record of the new library item.
 *
 * The Studio's trim and fade editor sends the fades and a gain (`gain_db`); legacy callers send neither, and get
 * exactly the spec and clip object they always did.
 */
export interface ClipRequest {
  mode: 'keep' | 'remove';
  start: number;
  end: number;
  fade_in: number;
  fade_out: number;
  /** Volume change in dB, -30..30; 0 leaves it as it is. */
  gain_db: number;
  /** A name was given (else the server names the clip after its source). */
  name: string | null;
  /** The caller set a fade or a gain: remember them in `meta.clip`. */
  edited: boolean;
}

const invalid = (message: string): ApiError => new ApiError(422, 'invalid_request', message);

export function parseClipRequest(input: Record<string, unknown>): ClipRequest {
  const mode = input.mode === undefined || input.mode === null ? 'keep' : String(input.mode);
  if (mode !== 'keep' && mode !== 'remove') throw invalid('mode must be keep or remove');
  if (typeof input.start !== 'number' || !Number.isFinite(input.start) || input.start < 0 || typeof input.end !== 'number' || !Number.isFinite(input.end) || input.end <= 0) {
    throw invalid('start and end must be seconds (start >= 0, end > 0)');
  }
  if (input.name !== undefined && input.name !== null && (typeof input.name !== 'string' || input.name.length > 80)) throw invalid('name must be a string of at most 80 characters');
  const fades: Record<'fade_in' | 'fade_out', number | undefined> = { fade_in: undefined, fade_out: undefined };
  for (const fade of ['fade_in', 'fade_out'] as const) {
    const value = input[fade];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10) throw invalid(`${fade} must be a number from 0 to 10`);
    fades[fade] = value;
  }
  const gain = input.gain_db;
  if (gain !== undefined && gain !== null && (typeof gain !== 'number' || !Number.isFinite(gain) || gain < -30 || gain > 30)) throw invalid('gain_db must be a number from -30 to 30');
  const gainDb = typeof gain === 'number' ? gain : 0;
  return {
    mode,
    start: input.start,
    end: input.end,
    fade_in: fades.fade_in ?? 0.0,
    fade_out: fades.fade_out ?? 0.01,
    gain_db: gainDb,
    name: typeof input.name === 'string' && input.name ? input.name : null,
    edited: fades.fade_in !== undefined || fades.fade_out !== undefined || gainDb !== 0,
  };
}

/** The worker spec: `gain_db` only when it changes something, so a plain cut asks what it always did. */
export function clipSpec(request: ClipRequest, sourcePath: string): Record<string, unknown> {
  const { mode, start, end, fade_in, fade_out, gain_db } = request;
  return { source: { path: sourcePath }, mode, start, end, fade_in, fade_out, ...(gain_db !== 0 ? { gain_db } : {}) };
}

/** `meta.clip` of the new item: the legacy object, plus the edit settings when the caller gave any. */
export function clipRecord(request: ClipRequest): Record<string, unknown> {
  const { mode, start, end, fade_in, fade_out, gain_db } = request;
  return { mode, start, end, ...(request.edited ? { fade_in, fade_out, gain_db } : {}) };
}

/** Legacy label: the given name, else the first 60 characters of the name (or prompt) + " (cut)" / " (chopped)". */
export function clipName(request: ClipRequest, sourceName: unknown, sourcePrompt: unknown): string {
  if (request.name) return request.name;
  const base = ((typeof sourceName === 'string' && sourceName) || String(sourcePrompt ?? '')).slice(0, 60);
  return `${base} (${request.mode === 'keep' ? 'cut' : 'chopped'})`;
}
