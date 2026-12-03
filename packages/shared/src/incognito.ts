/**
 * Incognito mode (docs/INCOGNITO.md): a request, a studio job or an agent session that leaves no prompts, answers,
 * media or transcripts behind once it ends.
 *
 * A client marks a request with the `X-MoonPie-Incognito` header:
 *
 *   X-MoonPie-Incognito: 1                 incognito, not tied to a session (media expires after the TTL)
 *   X-MoonPie-Incognito: inc_<random>      incognito, part of that incognito session (its media is deleted when the
 *                                          session ends: `POST /v1/incognito/end`, or after the TTL)
 *   X-MoonPie-Incognito: 0 (or absent)     an ordinary request
 *
 * The session id is chosen by the client (`newIncognitoSessionId`) and only groups the caller's own incognito media;
 * it is not a credential: the server serves and deletes incognito media only for the key or user that made it.
 */

export const HEADER_INCOGNITO = 'x-moonpie-incognito';

/** `POST` with the incognito header (or `{ "session": "inc_..." }`): delete that session's incognito media now. */
export const INCOGNITO_END_PATH = '/v1/incognito/end';
/** `GET`: whether incognito is available on this server and how long its media lives. */
export const INCOGNITO_INFO_PATH = '/v1/incognito';

const SESSION_ID = /^[A-Za-z0-9_-]{8,64}$/;

export interface IncognitoTag {
  /** The incognito session the request belongs to, or null for a one-off incognito request (`1`). */
  session: string | null;
}

/** What `GET /v1/incognito` answers. */
export interface IncognitoInfo {
  enabled: boolean;
  /** Seconds incognito media is kept at most (deleted earlier when its session ends). */
  media_ttl_s: number;
  /** Incognito jobs of the caller still held by the server (in memory, with files in the ephemeral area). */
  jobs: number;
}

/**
 * Read the header. Returns null for an ordinary request, the tag for an incognito one, and `{ error }` for a value
 * that is neither (the caller answers 400: a client that asked for incognito and got an ordinary request instead
 * would leave records it did not want).
 */
export function parseIncognitoHeader(value: string | string[] | undefined | null): IncognitoTag | null | { error: string } {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim();
  if (raw === undefined || raw === '' || raw === '0' || raw.toLowerCase() === 'false') return null;
  if (raw === '1' || raw.toLowerCase() === 'true') return { session: null };
  if (SESSION_ID.test(raw)) return { session: raw };
  return { error: `${HEADER_INCOGNITO} must be 1, 0 or an incognito session id (8 to 64 letters, digits, _ or -)` };
}

export function isIncognitoSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value);
}

/** A fresh incognito session id (`inc_` and 24 random characters). Works in browsers, Electron and Node. */
export function newIncognitoSessionId(): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let out = 'inc_';
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return out;
}

/** The note an incognito agent gives the model, so it does not try to remember anything. */
export const INCOGNITO_AGENT_NOTE =
  'This is an incognito session: nothing from it is kept after it closes. Saving memories is turned off (the memory tool can only list and read), the transcript is not stored, and no schedules may be created from it. Do not offer to remember things for later.';
