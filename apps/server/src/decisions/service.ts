import {
  DECISIONS_MAX_CHOICES, DECISIONS_MAX_SCORE_LEVELS, DECISIONS_STATE_TOKENS, DecisionsRequestSchema,
  type CapabilityEntry, type DecisionsLimits, type DecisionsStatus, type Settings,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { principalAllows } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { isRecord } from '../util/misc.js';

/** How long a status answer is reused (the capabilities route and the Studio ask often). */
const STATUS_TTL_MS = 10_000;
const PROBE_TIMEOUT_MS = 3_000;
/** The model name OpenJev's encoders accept for any of them (typesafe-sdk's default). */
export const DEFAULT_DECISIONS_MODEL = 'jev-latest';

type DecisionsSettings = Settings['decisions'];

/** One answer from OpenJev, passed back unchanged. */
export interface UpstreamAnswer {
  status: number;
  body: unknown;
  /** Raw bytes, for the typesafe-sdk mount that relays errors as they are. */
  raw: string;
  headers: Record<string, string>;
  ms: number;
  queuedMs: number;
}

/**
 * OpenJev, the local Jev-compatible decision encoder (`settings.decisions`). Moon-Pie checks the request, keeps a
 * small line in front of it (one encoder reads one request at a time; many at once only slow it down), forwards the
 * body unchanged and records the usage. Status is probed lazily and cached for a few seconds.
 */
export class DecisionsService {
  private active = 0;
  private readonly waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
  private cached: { at: number; status: DecisionsStatus } | null = null;
  private probing: Promise<DecisionsStatus> | null = null;
  /** The model name of the last answer (the router's `/v1/models` may list none). */
  private lastModel: string | null = null;

  constructor(private readonly ctx: AppContext) {}

  get settings(): DecisionsSettings {
    return this.ctx.config.settings.decisions;
  }

  private base(): string {
    return this.settings.url.replace(/\/+$/, '');
  }

  limits(): DecisionsLimits {
    const s = this.settings;
    return {
      max_questions: s.max_questions,
      max_choices: DECISIONS_MAX_CHOICES,
      max_score_levels: DECISIONS_MAX_SCORE_LEVELS,
      max_body_bytes: s.max_body_bytes,
      state_tokens: DECISIONS_STATE_TOKENS,
      timeout_s: s.timeout_s,
    };
  }

  requireEnabled(): void {
    if (!this.settings.enabled) throw new ApiError(503, 'model_unavailable', 'decisions are turned off on this server (settings.decisions.enabled)');
  }

  /**
   * The request, checked against the contract and this server's limits. Errors name the field (`questions.team.criteria`)
   * so a caller can fix it without reading OpenJev's logs. The body itself is forwarded as sent.
   */
  check(body: unknown, bytes: number): Record<string, unknown> {
    const limits = this.limits();
    if (bytes > limits.max_body_bytes) throw new ApiError(413, 'payload_too_large', `the request is ${bytes} bytes; the limit is ${limits.max_body_bytes} (settings.decisions.max_body_bytes)`);
    if (!isRecord(body)) throw new ApiError(400, 'invalid_request', 'send a JSON object with state and questions');
    const parsed = DecisionsRequestSchema.safeParse(body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.length ? issue.path.join('.') : 'body';
      throw new ApiError(400, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`, { param: where });
    }
    const questions = Object.entries(parsed.data.questions);
    if (questions.length === 0) throw new ApiError(400, 'invalid_request', 'questions: ask at least one question', { param: 'questions' });
    if (questions.length > limits.max_questions) {
      throw new ApiError(400, 'invalid_request', `questions: ${questions.length} questions; at most ${limits.max_questions} per request (settings.decisions.max_questions)`, { param: 'questions' });
    }
    for (const [name, q] of questions) {
      if (q.type === 'choice') {
        const n = Object.keys(q.criteria).length;
        if (n === 0) throw new ApiError(400, 'invalid_request', `questions.${name}.criteria: a choice needs at least one option`, { param: `questions.${name}.criteria` });
        if (n > limits.max_choices) throw new ApiError(400, 'invalid_request', `questions.${name}.criteria: ${n} options; at most ${limits.max_choices}`, { param: `questions.${name}.criteria` });
      } else if (q.type === 'score' && q.criteria.length > limits.max_score_levels) {
        throw new ApiError(400, 'invalid_request', `questions.${name}.criteria: ${q.criteria.length} levels; at most ${limits.max_score_levels}`, { param: `questions.${name}.criteria` });
      }
    }
    return body;
  }

  /** A turn at OpenJev; 503 `queue_full` when the line is full. The returned function gives the turn back. */
  private async acquire(signal: AbortSignal): Promise<() => void> {
    const s = this.settings;
    const release = (): void => {
      const next = this.waiting.shift();
      if (next) next.resolve();
      else this.active -= 1;
    };
    if (this.active < s.max_concurrent) {
      this.active += 1;
      return release;
    }
    if (this.waiting.length >= s.max_waiting) {
      throw new ApiError(503, 'queue_full', `OpenJev is busy: ${this.waiting.length} decisions are already waiting`, { retryAfterS: 1 });
    }
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = (): void => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
    return release;
  }

  /** Line length right now, for the status answer. */
  queue(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.waiting.length };
  }

  /** Forward one request. Network failures become 502/503/504 with a sentence a person can act on. */
  async run(body: Record<string, unknown>, clientSignal: AbortSignal): Promise<UpstreamAnswer> {
    const s = this.settings;
    const timeout = AbortSignal.timeout(s.timeout_s * 1000);
    const signal = AbortSignal.any([clientSignal, timeout]);
    const queuedAt = performance.now();
    let release: () => void;
    try {
      release = await this.acquire(signal);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw timeout.aborted ? new ApiError(504, 'queue_timeout', `waited ${s.timeout_s} s for a turn at OpenJev (settings.decisions.timeout_s)`) : new ApiError(499 as number, 'cancelled', 'the client went away');
    }
    const started = performance.now();
    try {
      const payload = JSON.stringify(typeof body.model === 'string' && body.model ? body : { ...body, model: DEFAULT_DECISIONS_MODEL });
      let res: Response;
      try {
        res = await fetch(`${this.base()}/v1/systemone`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: payload, signal });
      } catch (error) {
        if (timeout.aborted) throw new ApiError(504, 'upstream_error', `OpenJev did not answer within ${s.timeout_s} s (settings.decisions.timeout_s)`);
        if (clientSignal.aborted) throw new ApiError(499 as number, 'cancelled', 'the client went away');
        this.cached = null;
        throw new ApiError(503, 'model_unavailable', `OpenJev is not reachable at ${this.base()} (${causeOf(error)}). Is the service running? The address is settings.decisions.url.`, { retryAfterS: 5 });
      }
      const raw = await res.text();
      let parsed: unknown = null;
      try {
        parsed = raw ? JSON.parse(raw) : null;
      } catch {
        parsed = null;
      }
      const headers: Record<string, string> = {};
      for (const name of ['x-jev-source', 'x-jev-backend', 'x-jev-min-confidence', 'x-jev-cache', 'server-timing', 'retry-after']) {
        const value = res.headers.get(name);
        if (value) headers[name] = value;
      }
      if (res.ok && isRecord(parsed) && typeof parsed.model === 'string') this.lastModel = parsed.model;
      return { status: res.status, body: parsed, raw, headers, ms: performance.now() - started, queuedMs: started - queuedAt };
    } finally {
      release();
    }
  }

  /**
   * Check, forward and account one decision: one `requests` row (kind `decisions`, the input tokens OpenJev counted)
   * under the caller's key or user, as the LLM routes record theirs. ApiError for anything refused or failed here;
   * OpenJev's own refusals come back as its answer (status >= 400).
   */
  async execute(body: unknown, bytes: number, meta: { principal: Principal | null; requestId: string; route: string; clientIp: string | null; signal: AbortSignal; incognito?: boolean }): Promise<UpstreamAnswer> {
    this.requireEnabled();
    const checked = this.check(body, bytes);
    const started = Date.now();
    let answer: UpstreamAnswer | null = null;
    let failure: ApiError | null = null;
    try {
      answer = await this.run(checked, meta.signal);
      return answer;
    } catch (error) {
      failure = error instanceof ApiError ? error : new ApiError(502, 'upstream_error', `OpenJev failed: ${(error as Error).message}`);
      throw failure;
    } finally {
      this.record(meta, started, body, answer, failure);
    }
  }

  private record(meta: { principal: Principal | null; requestId: string; route: string; clientIp: string | null; incognito?: boolean }, started: number, body: unknown, answer: UpstreamAnswer | null, failure: ApiError | null): void {
    const usage = answer && isRecord(answer.body) && isRecord(answer.body.usage) ? answer.body.usage : {};
    const model = answer && isRecord(answer.body) && typeof answer.body.model === 'string' ? answer.body.model : null;
    const status = answer?.status ?? failure?.status ?? 500;
    const store = this.ctx.config.settings.logging.store_bodies;
    const { principal } = meta;
    try {
      this.ctx.usage.recordRequest({
        id: meta.requestId,
        time: started / 1000,
        key_id: principal?.kind === 'key' ? principal.key.id : null,
        user_id: principal?.kind === 'session' ? principal.user.id : null,
        model: model ? `openjev/${model}` : 'openjev',
        route: meta.route,
        kind: 'decisions',
        class: null,
        status,
        stream: false,
        queue_wait_ms: Math.round(answer?.queuedMs ?? 0),
        ttft_ms: null,
        duration_ms: Date.now() - started,
        prompt_tokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
        cached_tokens: 0,
        output_tokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
        tokens_per_s: null,
        finish_reason: null,
        error: status >= 400 ? (failure?.code ?? `upstream_${status}`) : null,
        replica: null,
        batch_id: null,
        client_ip: meta.clientIp,
        request_body: store ? JSON.stringify(body) : null,
        response_body: store ? (answer?.raw ?? null) : null,
        incognito: meta.incognito === true,
      });
    } catch (error) {
      this.ctx.log.warn({ err: error }, 'could not record a decisions request');
    }
  }

  /** OpenJev's health and models, cached for a few seconds. Never throws. */
  async status(fresh = false): Promise<DecisionsStatus> {
    const now = Date.now();
    if (!fresh && this.cached && now - this.cached.at < STATUS_TTL_MS) return { ...this.cached.status, age_s: Math.round((now - this.cached.at) / 1000) };
    this.probing ??= this.probe().finally(() => {
      this.probing = null;
    });
    return this.probing;
  }

  /** The last status without asking (for synchronous callers); null before the first probe. */
  peek(): DecisionsStatus | null {
    return this.cached?.status ?? null;
  }

  private async probe(): Promise<DecisionsStatus> {
    const limits = this.limits();
    const done = (status: DecisionsStatus['status'], models: DecisionsStatus['models'], detail: string | null): DecisionsStatus => {
      const out: DecisionsStatus = { object: 'decisions.status', status, models, age_s: 0, detail, limits };
      this.cached = { at: Date.now(), status: out };
      return out;
    };
    if (!this.settings.enabled) return done('down', [], 'turned off on this server (settings.decisions.enabled)');
    const base = this.base();
    const get = async (path: string): Promise<unknown> => {
      const res = await fetch(`${base}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<unknown>;
    };
    let health: unknown;
    try {
      health = await get('/health');
    } catch (error) {
      return done('down', [], `not reachable at ${base} (${causeOf(error)})`);
    }
    // The router says `degraded` / `down` when some or all of its encoders do not answer; an encoder says `ok`.
    const said = isRecord(health) && typeof health.status === 'string' ? health.status : 'ok';
    const status: DecisionsStatus['status'] = said === 'ok' ? 'ok' : said === 'degraded' ? 'degraded' : 'down';
    const models: DecisionsStatus['models'] = [];
    try {
      const listed = await get('/v1/models');
      const list = isRecord(listed) ? (Array.isArray(listed.models) ? listed.models : Array.isArray(listed.data) ? listed.data : []) : [];
      for (const m of list) {
        if (!isRecord(m)) continue;
        const name = typeof m.name === 'string' ? m.name : typeof m.id === 'string' ? m.id : null;
        if (name) models.push({ name, ...(typeof m.description === 'string' ? { description: m.description } : {}) });
      }
    } catch {
      // The model list is a nicety; health decides.
    }
    if (models.length === 0 && this.lastModel) models.push({ name: this.lastModel });
    const local = isRecord(health) && isRecord(health.local) ? health.local : null;
    const detail = status === 'ok' ? null : local ? `${String(local.up)} of ${String(local.total)} encoders answer` : `OpenJev says ${said}`;
    return done(status, models, detail);
  }

  /** The `/v1/capabilities` entry (kind `decisions`), from the cached status. */
  capability(principal: Principal, status: DecisionsStatus | null): CapabilityEntry | null {
    if (!this.settings.enabled) return null;
    const st = status ?? this.peek();
    const model = st?.models[0]?.name ?? this.lastModel ?? 'openjev';
    const up = st ? st.status !== 'down' : true;
    const limits = this.limits();
    return {
      kind: 'decisions',
      title: model === 'openjev' ? 'OpenJev decisions' : `OpenJev decisions (${model})`,
      scope: 'decisions',
      allowed: principalAllows(principal, 'decisions'),
      model,
      state: !st ? 'cold' : up ? 'ready' : 'failed',
      wait_s: 0,
      detail: !st ? 'not asked yet' : up ? `answers in ~0.1 s at POST /v1/decisions${st.detail ? ` (${st.detail})` : ''}` : `unavailable: ${st.detail ?? 'OpenJev does not answer'}`,
      gpus: 0,
      run_s: 0.1,
      job_schema: {
        type: 'object',
        required: ['state', 'questions'],
        properties: {
          state: { description: 'the text (or JSON) to judge; the encoder reads the first ~1024 tokens' },
          questions: {
            type: 'object',
            maxProperties: limits.max_questions,
            additionalProperties: {
              oneOf: [
                { type: 'object', required: ['type'], properties: { type: { const: 'noul' }, instructions: { type: 'string' }, criteria: { type: 'object', properties: { true: { type: 'string' }, false: { type: 'string' } } } } },
                { type: 'object', required: ['type', 'criteria'], properties: { type: { const: 'choice' }, instructions: { type: 'string' }, criteria: { type: 'object', maxProperties: limits.max_choices, additionalProperties: { type: ['string', 'null'] } } } },
                { type: 'object', required: ['type', 'criteria'], properties: { type: { const: 'score' }, instructions: { type: 'string' }, criteria: { type: 'array', minItems: 1, maxItems: limits.max_score_levels, items: { type: 'string' } } } },
              ],
            },
          },
        },
      },
      defaults: { model: DEFAULT_DECISIONS_MODEL },
      limits: { ...limits, route: '/v1/decisions', sdk_base_url: '/v1/decisions' },
    };
  }
}

function causeOf(error: unknown): string {
  const e = error as { cause?: { code?: string; message?: string }; message?: string; name?: string };
  if (e?.name === 'TimeoutError') return 'timed out';
  return e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(error);
}

const services = new WeakMap<AppContext, DecisionsService>();
/** The one service of a server (the routes and the capabilities share it). */
export function decisionsService(ctx: AppContext): DecisionsService {
  let service = services.get(ctx);
  if (!service) {
    service = new DecisionsService(ctx);
    services.set(ctx, service);
  }
  return service;
}
