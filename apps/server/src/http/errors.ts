import { ZodError } from 'zod';
import type { Dialect, ErrorCode } from '@moonpie/shared';

/** An error with an HTTP status and a stable code. Rendered in the dialect of the route that threw it. */
export class ApiError extends Error {
  readonly retryAfterS: number | null;
  /** OpenAI `param`, when the error is about one request field. */
  readonly param: string | null;
  /** Extra top-level members of the error body (`loading` of a `model_loading` answer). Never secrets. */
  readonly extra: Record<string, unknown> | null;

  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    options: { retryAfterS?: number; param?: string; extra?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.retryAfterS = options.retryAfterS ?? null;
    this.param = options.param ?? null;
    this.extra = options.extra ?? null;
  }
}

export const badRequest = (message: string, param?: string): ApiError => new ApiError(400, 'invalid_request', message, { param });
export const notFound = (message = 'not found'): ApiError => new ApiError(404, 'not_found', message);

function openAiType(status: number, code: ErrorCode): string {
  if (code === 'quota_exceeded') return 'insufficient_quota';
  if (status === 400 || status === 413 || status === 409) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 429) return 'rate_limit_error';
  return 'server_error';
}

function anthropicType(status: number): string {
  if (status === 400 || status === 409) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  if (status === 503 || status === 529) return 'overloaded_error';
  return 'api_error';
}

/** The response header the Anthropic API names its request id in. Sent on every `/v1/messages*` response, beside `X-MoonPie-Request-Id`. */
export const HEADER_ANTHROPIC_REQUEST_ID = 'request-id';

/**
 * The error body in the dialect of the route. `requestId` is only used by the Anthropic shape, which carries it as
 * a top-level `request_id` (the SDKs read it from there); the OpenAI and Moon-Pie shapes are unchanged by it.
 */
export function errorBody(dialect: Dialect, error: ApiError, requestId?: string | null): Record<string, unknown> {
  const extra = error.extra ?? {};
  if (dialect === 'openai') {
    return { error: { message: error.message, type: openAiType(error.status, error.code), param: error.param, code: error.code }, ...extra };
  }
  if (dialect === 'anthropic') {
    return { type: 'error', error: { type: anthropicType(error.status), message: error.message }, ...(requestId ? { request_id: requestId } : {}), ...extra };
  }
  // `param` names the request field at fault, when one is known (a missing second factor at sign-in is `totp`).
  return { error: { code: error.code, message: error.message, ...(error.param ? { param: error.param } : {}) }, ...extra };
}

/** Dialect for paths that match no registered route (404s) and for errors raised before routing. */
/** On `full` listeners every `/v1/*` route is also served under this prefix (for the web UI behind a tunnel). */
export const API_V1_ALIAS = '/api';

export function dialectForPath(pathname: string): Dialect {
  if (pathname.startsWith(`${API_V1_ALIAS}/v1/`)) pathname = pathname.slice(API_V1_ALIAS.length);
  if (pathname.startsWith('/v1/messages')) return 'anthropic';
  if (pathname.startsWith('/v1/')) return 'openai';
  return 'moonpie';
}

/** Turn anything thrown into an ApiError without leaking internals. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const where = issue?.path.join('.') ?? '';
    return new ApiError(400, 'invalid_request', `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`, { param: where || undefined });
  }
  const candidate = error as { statusCode?: unknown; code?: unknown; message?: unknown } | null;
  const status = typeof candidate?.statusCode === 'number' ? candidate.statusCode : 500;
  if (status === 413) return new ApiError(413, 'payload_too_large', 'request body is too large');
  if (status === 415) return new ApiError(415, 'invalid_request', 'unsupported content type; send application/json');
  if (status >= 400 && status < 500) {
    const message = typeof candidate?.message === 'string' ? candidate.message : 'bad request';
    return new ApiError(status, status === 404 ? 'not_found' : 'invalid_request', message);
  }
  return new ApiError(500, 'internal_error', 'internal server error');
}
