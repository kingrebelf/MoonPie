/**
 * Incoming webhooks (docs/WEBHOOKS.md): an outside system (a website's server, a form service, a CI job) POSTs to
 * `/hooks/in/<token>` and Moon-Pie starts an action its owner set up in advance: an agent run from a prompt template,
 * or a generation job. The request body is untrusted data: it fills `{{body.field}}` placeholders as quoted values
 * and never becomes instructions.
 */
import { z } from 'zod';
import { ScheduleProjectSchema } from './schedules.js';

/** Inbound path. The token is the only credential, so it must stay on the caller's server. */
export const WEBHOOK_INBOUND_PREFIX = '/hooks/in/';
export const WEBHOOK_ID_RE = /^whk_[a-z0-9]{6,40}$/;
export const WEBHOOK_DEFAULT_SIGNATURE_HEADER = 'X-MoonPie-Signature';
/** Optional header: a caller's id for one event. A second call with the same id is answered but starts nothing. */
export const WEBHOOK_IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const WEBHOOK_LIMITS = {
  /** A `moonpie-v1` signature older (or newer) than this is refused: a captured call cannot be replayed later. */
  signatureToleranceS: 300,
  /** Longest idempotency key accepted. */
  idempotencyKeyChars: 200,
  /** Entries in a webhook's IP allowlist. */
  maxIpAllow: 50,
  maxTemplateChars: 20_000,
  /** One filled placeholder, after which it is cut (with a note saying so). */
  maxValueChars: 2_000,
  /** Body kept in the delivery log. */
  logBodyChars: 2_000,
  /**
   * `sha256-body` signatures carry no time, so the server remembers each accepted one this long and refuses it again
   * (a replay). `moonpie-v1` signatures are remembered for their tolerance window.
   */
  bodySignatureMemoryS: 24 * 3600,
  /** Signatures remembered per webhook; beyond this the oldest are forgotten. */
  maxRememberedSignatures: 10_000,
  /** Refused calls written to a webhook's delivery log per minute (all callers), and per caller address. */
  refusalsLoggedPerMin: 20,
  refusalsLoggedPerMinPerIp: 5,
  /** Largest body the inbound route reads. */
  bodyBytes: 64 * 1024,
} as const;

/** Job kinds a webhook may start: the ones with a text prompt and no input file. */
export const WEBHOOK_JOB_KINDS = ['image', 'sound', 'music', 'video'] as const;
export type WebhookJobKind = (typeof WEBHOOK_JOB_KINDS)[number];

/** Never `bypass` (Don't ask): a stranger's request must not get a run that skips every approval. */
export const WEBHOOK_PERMISSION_MODES = ['plan', 'ask', 'auto'] as const;
export type WebhookPermissionMode = (typeof WEBHOOK_PERMISSION_MODES)[number];

/**
 * Tools a webhook-started agent run does not get unless the owner names them in the action's `tools`: commands,
 * the owner's global memory (it would outlive the run and reach every later session), messages to the owner's chats,
 * and scheduling. MCP tools (`mcp__*`) are off too unless at least one is named.
 */
export const WEBHOOK_TOOLS_OFF_BY_DEFAULT = ['bash', 'bash_output', 'kill_bash', 'memory', 'notify_me', 'schedule_task', 'run_recipe'] as const;

export const WebhookAgentActionSchema = z.object({
  type: z.literal('agent'),
  /**
   * What the agent should do. `{{body.user.email}}`, `{{body.items.0.name}}`, `{{body}}` (the whole body) and
   * `{{webhook.name}}` are filled from the request, each as a quoted, escaped value marked as untrusted data.
   */
  prompt_template: z.string().trim().min(1, 'write what the agent should do').max(WEBHOOK_LIMITS.maxTemplateChars),
  project: ScheduleProjectSchema,
  model: z.string().max(200).optional(),
  /** `ask` by default: a stranger's text should not get edits and commands without the owner's approval. */
  permission_mode: z.enum(WEBHOOK_PERMISSION_MODES).default('ask'),
  /**
   * Allow-list of tools. Omitted: every tool of a session except `WEBHOOK_TOOLS_OFF_BY_DEFAULT` and MCP tools. A fresh
   * project without its own `network` gets `none`.
   */
  tools: z.array(z.string().max(100)).max(200).optional(),
  system_prompt: z.string().max(20_000).optional(),
  max_turns: z.number().int().min(1).max(5000).optional(),
  token_budget: z.number().int().min(1).optional(),
  /** Queue class of the agent's model calls. */
  priority: z.enum(['batch', 'standard']).default('batch'),
  /** Wall-clock limit of one run, waiting for a free agent slot included. */
  timeout_s: z.number().int().min(30).max(86_400).default(1800),
});
export type WebhookAgentAction = z.infer<typeof WebhookAgentActionSchema>;

export const WebhookJobActionSchema = z.object({
  type: z.literal('job'),
  kind: z.enum(WEBHOOK_JOB_KINDS),
  /**
   * The create request of that kind, as `POST /v1/images/generations` (and the others) take it. Placeholders in its
   * string values are filled with the plain value (no quotes), cut to the placeholder limit.
   */
  params: z.record(z.string(), z.unknown()).refine((value) => JSON.stringify(value).length <= WEBHOOK_LIMITS.maxTemplateChars, 'the job settings are too long'),
});
export type WebhookJobAction = z.infer<typeof WebhookJobActionSchema>;

/** Run a recipe (docs/RECIPES.md) with blanks filled from the request. Its jobs run in the `batch` class. */
export const WebhookRecipeActionSchema = z.object({
  type: z.literal('recipe'),
  recipe_id: z.string().min(1).max(64),
  /** The blanks by name. Placeholders (`{{body.title}}`) are filled with the plain value, cut to the placeholder limit. */
  inputs: z.record(z.string(), z.string().max(WEBHOOK_LIMITS.maxValueChars)).default({}),
});
export type WebhookRecipeAction = z.infer<typeof WebhookRecipeActionSchema>;

export const WebhookActionSchema = z.discriminatedUnion('type', [WebhookAgentActionSchema, WebhookJobActionSchema, WebhookRecipeActionSchema]);
export type WebhookAction = z.infer<typeof WebhookActionSchema>;
export type WebhookActionInput = z.input<typeof WebhookActionSchema>;

/**
 * - `moonpie-v1` (default): the header is `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. Calls more than
 *   5 minutes from the server's clock are refused, so a captured call cannot be replayed later.
 * - `sha256-body`: the header is `sha256=<hex>` (or bare hex, or base64) of the raw body alone, as many third-party
 *   senders sign. It has no time in it: a captured call stays valid; use an idempotency key against repeats.
 */
export const WEBHOOK_SIGNATURE_SCHEMES = ['moonpie-v1', 'sha256-body'] as const;
export type WebhookSignatureScheme = (typeof WEBHOOK_SIGNATURE_SCHEMES)[number];

export const WebhookSignatureSchema = z.object({
  scheme: z.enum(WEBHOOK_SIGNATURE_SCHEMES).default('moonpie-v1'),
  /** Header that carries the signature. */
  header: z.string().trim().regex(/^[A-Za-z0-9-]{1,100}$/, 'a header name: letters, digits and dashes').default(WEBHOOK_DEFAULT_SIGNATURE_HEADER),
  /** 16 to 256 characters. Omit on create to have the server make one (shown once). Stored sealed. */
  secret: z.string().min(16).max(256).optional(),
});

export const WebhookCreateSchema = z.object({
  name: z.string().trim().min(1).max(80),
  description: z.string().max(500).default(''),
  /** Off by default: the URL answers 404 until it is turned on. */
  enabled: z.boolean().default(false),
  action: WebhookActionSchema,
  /**
   * On by default: absent means a `moonpie-v1` check with a secret the server makes (shown once). Only an explicit
   * `null` turns it off, and then the secret URL is the only credential.
   */
  signature: WebhookSignatureSchema.nullable().prefault({}),
  /** Addresses or CIDR ranges allowed to call (`203.0.113.7`, `198.51.100.0/24`, `2001:db8::/32`). Empty: any. */
  ip_allow: z.array(z.string().trim().min(1).max(64)).max(WEBHOOK_LIMITS.maxIpAllow).default([]),
  /** Deliveries accepted per minute; more get 429. */
  rate_per_min: z.number().int().min(1).max(600).default(10),
  /** Runs of this webhook going at once (agent runs, or deliveries whose jobs are still queued or running); more get 429. */
  max_active: z.number().int().min(1).max(20).default(2),
});
export type WebhookCreate = z.input<typeof WebhookCreateSchema>;

export const WebhookUpdateSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().max(500).optional(),
  enabled: z.boolean().optional(),
  action: WebhookActionSchema.optional(),
  /** Null removes the check. `secret` omitted keeps the stored one (or makes one, if there was none). */
  signature: WebhookSignatureSchema.nullable().optional(),
  ip_allow: z.array(z.string().trim().min(1).max(64)).max(WEBHOOK_LIMITS.maxIpAllow).optional(),
  rate_per_min: z.number().int().min(1).max(600).optional(),
  max_active: z.number().int().min(1).max(20).optional(),
});
export type WebhookUpdate = z.input<typeof WebhookUpdateSchema>;

export const WebhookTestSchema = z.object({
  /** The sample body, as the outside system would send it. */
  body: z.unknown().default({}),
  /** False (default): only fill the template and show the result. True: start the action for real. */
  run: z.boolean().default(false),
});
export type WebhookTestRequest = z.input<typeof WebhookTestSchema>;

/**
 * `refused`: answered 400, 401, 403, 415 or 429 and nothing started. `cancelled`: stopped by "Disable now".
 * `started`: a job was handed to the generators (follow it by its job id).
 */
export type WebhookDeliveryStatus = 'queued' | 'running' | 'started' | 'succeeded' | 'failed' | 'cancelled' | 'refused';

export interface WebhookDelivery {
  id: string;
  webhook_id: string;
  /** Epoch seconds. */
  received_at: number;
  finished_at: number | null;
  status: WebhookDeliveryStatus;
  /** What the caller was answered. */
  http_status: number;
  /** A test from the owner's page rather than a call to the URL. */
  test: boolean;
  session_id: string | null;
  project_id: string | null;
  job_ids: string[];
  /** The body, cut to `WEBHOOK_LIMITS.logBodyChars`. Empty for calls refused before they were authenticated. */
  body_excerpt: string;
  /** The caller's `Idempotency-Key`, if it sent one. */
  idempotency_key: string | null;
  error: string | null;
  client_ip: string | null;
}

export interface Webhook {
  id: string;
  owner: string;
  name: string;
  description: string;
  enabled: boolean;
  action: WebhookAction;
  /** The end of the token, so a person can tell URLs apart; the token itself is shown only once. */
  token_hint: string;
  signature: { header: string; scheme: WebhookSignatureScheme } | null;
  ip_allow: string[];
  rate_per_min: number;
  max_active: number;
  active: number;
  delivery_count: number;
  last_delivery: Pick<WebhookDelivery, 'received_at' | 'status' | 'http_status'> | null;
  created_at: number;
  updated_at: number;
}

/**
 * Create, update and rotate answers: the only times the token (and a server-made signing secret) are shown. `path`
 * and `token` are present on create and when the token was rotated.
 */
export interface WebhookWithSecrets {
  webhook: Webhook;
  /** `/hooks/in/<token>`: put it after the server's public address. */
  path?: string;
  token?: string;
  /** Present when the server made the signing secret just now. */
  signing_secret?: string;
}

export const WebhookRotateSchema = z.object({
  /** `token`: a new URL (the old one stops at once). `signing_secret`: a new signing secret. */
  which: z.enum(['token', 'signing_secret']).default('token'),
});
export type WebhookRotateRequest = z.input<typeof WebhookRotateSchema>;

/** "Disable now": the webhook is switched off and what it started is stopped. */
export interface WebhookDisableResult {
  webhook: Webhook;
  stopped: { runs: number; waiting: number; jobs: number };
}

export interface WebhookDeliveryList {
  deliveries: WebhookDelivery[];
  next_before: number | null;
}

export interface WebhookInfo {
  /** `webhooks.enabled`: off, every inbound URL answers 404 whatever its own switch says. */
  inbound_enabled: boolean;
  limits: { max_per_owner: number; max_concurrent_runs: number; body_bytes: number };
  owned: number;
  job_kinds: readonly WebhookJobKind[];
  permission_modes: readonly WebhookPermissionMode[];
  signature_schemes: readonly WebhookSignatureScheme[];
  signature_tolerance_s: number;
}

export interface WebhookTestResult {
  /** The filled prompt (agent) or job settings (job), exactly as the action would get them. */
  filled: string;
  /** Present when `run` was true. */
  delivery?: WebhookDelivery;
}

/** The inbound answer (202). */
export interface WebhookAccepted {
  accepted: true;
  /** True when an earlier call with the same `Idempotency-Key` was already accepted: nothing new started. */
  duplicate?: boolean;
  delivery_id: string;
  status: WebhookDeliveryStatus;
  session_id: string | null;
  job_ids: string[];
}

export const WebhooksConfigSchema = z
  .object({
    /**
     * The inbound URLs (`/hooks/in/*`). Off by default: every one answers 404 until the owner turns this on, because
     * it opens a route that needs no API key on every listener that serves the API (a public tunnel included).
     */
    enabled: z.boolean().default(false),
    /** Webhooks one key or user may own. 0 = unlimited. */
    max_per_owner: z.number().int().min(0).default(20),
    /** Webhook-started agent runs at once on the whole server; more wait their turn. */
    max_concurrent_runs: z.number().int().min(1).max(32).default(2),
    /** Deliveries waiting for a free run slot; more get 429. */
    max_waiting: z.number().int().min(0).max(1000).default(50),
    /** Log entries kept per webhook. */
    log_per_webhook: z.number().int().min(10).max(10_000).default(200),
  })
  .prefault({});
export type WebhooksConfig = z.infer<typeof WebhooksConfigSchema>;
