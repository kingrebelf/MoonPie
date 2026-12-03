import { z } from 'zod';

/** Which wire shape a route's errors use (ARCHITECTURE section 5). */
export type Dialect = 'openai' | 'anthropic' | 'moonpie';

/** Moon-Pie routes: `{ "error": { "code", "message" } }`. */
export const MoonPieErrorSchema = z.object({
  /** `param` names the request field at fault, when the server knows it (sign-in without a second factor: `totp`). */
  error: z.object({ code: z.string(), message: z.string(), param: z.string().optional() }),
});
export type MoonPieError = z.infer<typeof MoonPieErrorSchema>;

/** OpenAI routes. */
export const OpenAIErrorSchema = z.object({
  error: z.object({
    message: z.string(),
    type: z.string(),
    param: z.string().nullable(),
    code: z.string().nullable(),
  }),
});
export type OpenAIError = z.infer<typeof OpenAIErrorSchema>;

/** Anthropic routes (`/v1/messages*`). */
export const AnthropicErrorSchema = z.object({
  type: z.literal('error'),
  error: z.object({ type: z.string(), message: z.string() }),
});
export type AnthropicError = z.infer<typeof AnthropicErrorSchema>;

/** Stable `code` values used across dialects. */
export const ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'scope_denied',
  'model_denied',
  'ip_denied',
  'csrf_failed',
  'not_found',
  'model_not_found',
  'conflict',
  'payload_too_large',
  'rate_limited',
  'quota_exceeded',
  'locked_out',
  'queue_full',
  'queue_timeout',
  'model_unavailable',
  /** A synchronous request waited while its model loads; send it again after `Retry-After` (see model-loading.ts). */
  'model_loading',
  'upstream_error',
  'structured_output_failed',
  'image_rejected',
  'cancelled',
  'not_implemented',
  'setup_required',
  /** The request is longer than the context one request may use on that model. */
  'context_length_exceeded',
  'password_change_required',
  /** `settings.auth.require_totp` covers this signed-in user and two-factor sign-in is off: enrol first. */
  'totp_setup_required',
  /** The request asked for incognito (`X-MoonPie-Incognito`) and the server has it turned off. */
  'incognito_disabled',
  /** The request asked for something that is stored by design (a schedule, a batch, a saved voice) in incognito. */
  'incognito_unavailable',
  /** The `Host` header names a host this server is not known by (`settings.network.host_check` is `enforce`): 421. */
  'misdirected_request',
  /** `settings.auth.passkeys` asks this user for a passkey after the password (or allows one instead of it). */
  'passkey_required',
  'internal_error',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
