import { isIP } from 'node:net';
import type { JobCallbackStatus, JobCallbackView } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { isPublicAddress } from '../util/cidr.js';
import { isRecord } from '../util/misc.js';
import { privateTargetAllowed } from '../util/ssrf.js';

/**
 * Job webhooks, the parts without side effects: what a create request may say (`callback_url`, `callback_secret`),
 * what is stored on the job (`meta.callback`, the secret sealed) and what the job object shows (`callback`).
 * The delivery itself is in callbacks.ts.
 */

export const CALLBACK_URL_MAX = 2048;
export const CALLBACK_SECRET_MIN = 16;
export const CALLBACK_SECRET_MAX = 256;

/** What `meta.callback` holds. `secret` is sealed with the server's master key (`ctx.secrets.seal`). */
export interface StoredCallback {
  url: string;
  secret: string | null;
  status: JobCallbackStatus;
  attempts: number;
  max_attempts: number;
  /** Delivery round: 0 at submission, one more for every `redeliver`. Part of the delivery id. */
  round: number;
  last_attempt_at: number | null;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: number | null;
  delivered_at: number | null;
}

/** What a create request asked for, validated (the secret still in clear text). */
export interface CallbackInput {
  url: string;
  secret: string | null;
}

const STATUSES: readonly JobCallbackStatus[] = ['pending', 'delivering', 'retrying', 'delivered', 'failed'];

/** The stored callback of a job, or null when it was submitted without one (or the field is damaged). */
export function storedCallback(meta: Record<string, unknown>): StoredCallback | null {
  const value = meta.callback;
  if (!isRecord(value) || typeof value.url !== 'string' || !STATUSES.includes(value.status as JobCallbackStatus)) return null;
  const num = (field: unknown): number | null => (typeof field === 'number' && Number.isFinite(field) ? field : null);
  return {
    url: value.url,
    secret: typeof value.secret === 'string' ? value.secret : null,
    status: value.status as JobCallbackStatus,
    attempts: num(value.attempts) ?? 0,
    max_attempts: num(value.max_attempts) ?? 5,
    round: num(value.round) ?? 0,
    last_attempt_at: num(value.last_attempt_at),
    last_status: num(value.last_status),
    last_error: typeof value.last_error === 'string' ? value.last_error : null,
    next_attempt_at: num(value.next_attempt_at),
    delivered_at: num(value.delivered_at),
  };
}

/** The URL as it is shown back: scheme, host and path; a query string (often a token) becomes `?…`. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}${url.pathname}${url.search ? '?…' : ''}`;
  } catch {
    return '(invalid URL)';
  }
}

/** `callback` on the job object; never the secret. */
export function callbackView(meta: Record<string, unknown>): JobCallbackView | null {
  const stored = storedCallback(meta);
  if (!stored) return null;
  return {
    url: redactUrl(stored.url),
    has_secret: stored.secret !== null,
    status: stored.status,
    attempts: stored.attempts,
    max_attempts: stored.max_attempts,
    last_attempt_at: stored.last_attempt_at,
    last_status: stored.last_status,
    last_error: stored.last_error,
    next_attempt_at: stored.next_attempt_at,
    delivered_at: stored.delivered_at,
  };
}

const invalid = (field: string, message: string): ApiError => new ApiError(422, 'invalid_request', message, { param: field });

/**
 * Check a `callback_url` before any job is made. Only what can be known without DNS is checked here (scheme,
 * credentials, an address written into the URL, `localhost`); every delivery resolves the name again and refuses a
 * private answer (DNS rebinding), unless `allowPrivate`.
 */
export function checkCallbackUrl(raw: unknown, allowPrivate: boolean): string {
  if (typeof raw !== 'string' || !raw.trim()) throw invalid('callback_url', 'callback_url must be an http or https URL');
  const text = raw.trim();
  if (text.length > CALLBACK_URL_MAX) throw invalid('callback_url', `callback_url must be at most ${CALLBACK_URL_MAX} characters`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw invalid('callback_url', 'callback_url is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('callback_url', 'callback_url must start with http:// or https://');
  if (url.username || url.password) throw invalid('callback_url', 'callback_url must not contain a user name or password; use callback_secret to sign deliveries instead');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw invalid('callback_url', 'callback_url has no host');
  if (isIP(host)) {
    if (!isPublicAddress(host) && !(allowPrivate && privateTargetAllowed(host))) {
      throw invalid('callback_url', allowPrivate
        ? 'callback_url points at a link-local, multicast or unspecified address, which is never allowed'
        : 'callback_url points at a private or loopback address; an admin can allow those under Settings → Generators → Job webhooks');
    }
  } else if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw invalid('callback_url', 'callback_url points at this machine; an admin can allow private addresses under Settings → Generators → Job webhooks');
  }
  return url.toString();
}

/**
 * Take `callback_url` and `callback_secret` out of a create request body (so the generator never sees them and they
 * are not echoed in `params`), validated. Null when the request asks for no callback. Throws 422.
 */
export function takeCallback(body: unknown, allowPrivate: boolean): CallbackInput | null {
  if (!isRecord(body)) return null;
  const rawUrl = body.callback_url;
  const rawSecret = body.callback_secret;
  delete body.callback_url;
  delete body.callback_secret;
  const noUrl = rawUrl === undefined || rawUrl === null || rawUrl === '';
  const noSecret = rawSecret === undefined || rawSecret === null || rawSecret === '';
  if (noUrl) {
    if (!noSecret) throw invalid('callback_secret', 'callback_secret needs a callback_url');
    return null;
  }
  const url = checkCallbackUrl(rawUrl, allowPrivate);
  if (noSecret) return { url, secret: null };
  if (typeof rawSecret !== 'string' || rawSecret.length < CALLBACK_SECRET_MIN || rawSecret.length > CALLBACK_SECRET_MAX) {
    throw invalid('callback_secret', `callback_secret must be a string of ${CALLBACK_SECRET_MIN} to ${CALLBACK_SECRET_MAX} characters`);
  }
  return { url, secret: rawSecret };
}

/** Seconds before retry number `attempt` (1 = the first retry): `base * 4^(attempt-1)`, at most 6 hours, ±10%. */
export function retryDelayS(attempt: number, baseS: number, random: () => number = Math.random): number {
  const plain = Math.min(baseS * 4 ** Math.max(0, attempt - 1), 6 * 3600);
  return Math.max(1, plain * (0.9 + 0.2 * random()));
}

/** Would another attempt help after this answer? 408, 425, 429 and 5xx: yes; other answers: no. */
export function retryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}
