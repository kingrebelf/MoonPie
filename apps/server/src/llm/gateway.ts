import { modelLoadingError, typicalLoadSeconds } from '../http/model-loading.js';
import { currentIncognito } from '../incognito.js';
import { createHash } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  HEADER_PRIORITY, HEADER_QUEUE_POSITION, HEADER_SWARM, HEADER_SWARM_SIZE, PriorityClassSchema, clampPriority,
  type LlmModel, type PriorityClass, type RequestRecord,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { accessOrDefault } from '../auth/accounts.js';
import { ApiError, HEADER_ANTHROPIC_REQUEST_ID, toApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import type { QueueTicket } from '../queue/manager.js';
import { errorMessage, isRecord, nowS } from '../util/misc.js';
import { SseSplitter } from '../util/sse.js';
import { ANTHROPIC_PING, KINDS, StreamInspector, modelRewriter, prepareBody, readJsonUsage, scrubCacheInfo, shapeAnthropicMessage, streamError, stripStrayThinkClose, upstreamError, type GenerationKind } from './dialects.js';
import { maxRequestCtx } from './command.js';
import { prepareMedia } from './media.js';
import { fitPictureBudget } from './picture-budget.js';
import type { GuardedFetchOptions } from '../util/ssrf.js';
import type { SlotLease } from './replicas.js';
import { SwarmTracker, parseSwarmHeaders, type SwarmTag } from './swarm.js';
import { emptyUsage, type GenerationUsage } from './usage-extract.js';

/** The outcome of the checks every generation passes before it may queue. */
export interface Admission {
  model: LlmModel;
  cls: PriorityClass;
  /** Fairness and concurrency subject. */
  subject: string;
  maxConcurrent: number;
  keyId: string | null;
  userId: string | null;
  /** The swarm this generation belongs to (`X-MoonPie-Swarm`), docs/SWARM.md. */
  swarm?: SwarmTag | null;
}

export interface JsonCall {
  admission: Admission;
  requestId: string;
  /** Public route, for the request record. */
  route: string;
  kind: GenerationKind;
  body: Record<string, unknown>;
  clientIp: string | null;
  batchId?: string | null;
  /** Incognito (docs/INCOGNITO.md): the record keeps no bodies and no client address. */
  incognito?: boolean;
  /** Aborting cancels the queued or running request and frees its slot. */
  signal?: AbortSignal;
  /** Called once at admission with the place in line (0 = running at once). */
  onAdmitted?: (ticket: QueueTicket) => void;
  /**
   * An HTTP caller behind a proxy with a timeout: while the model is still loading after
   * `settings.queue.loading_answer_s`, answer 503 `model_loading` instead of waiting on (http/model-loading.ts).
   */
  answerWhileLoading?: boolean;
}

export interface JsonResult {
  body: unknown;
  usage: GenerationUsage;
}

/** One streaming generation for an in-process caller (`LlmGateway.runStream`). */
export interface StreamCall {
  admission: Admission;
  requestId: string;
  /** Public route, for the request record. */
  route: string;
  kind: GenerationKind;
  /** The client body. `stream: true` is implied. */
  body: Record<string, unknown>;
  clientIp: string | null;
  batchId?: string | null;
  /** Incognito (docs/INCOGNITO.md): the record keeps no bodies and no client address. */
  incognito?: boolean;
  /** Aborting cancels the queued or running request and frees its slot, like a client that hung up. */
  signal?: AbortSignal;
}

/** What `runStream` resolves with once the stream is open (at once when the request has to wait in line). */
export interface GatewayStream {
  requestId: string;
  /** Place in line at admission (0 = a slot was bound at once): the `X-MoonPie-Queue-Position` of the HTTP route. */
  queuePosition: number;
  /** The response headers the HTTP route would send. */
  headers: Record<string, string>;
  /**
   * The SSE bytes, exactly as the HTTP route writes them (`: queue N` comments while waiting, then the model's
   * events; errors after the start arrive in-stream). Cancelling the stream cancels the generation.
   */
  body: ReadableStream<Uint8Array>;
  /** Settles when the generation is over and its request record is written. Never rejects. */
  finished: Promise<void>;
}

/**
 * Models served outside the GPU pool by another module (the frontier CLIs, src/frontier/): the gateway hands their
 * requests over before admission. The provider does its own access checks, queueing and accounting.
 */
export interface VirtualLlm {
  /** Whether this model name belongs to the provider. */
  owns(model: unknown): boolean;
  /** `/v1/models` entries for this caller. */
  models(principal: Principal): Record<string, unknown>[];
  /**
   * Answer one generation. With `sink` (a streaming request) write OpenAI chat-completion chunks as SSE and end it;
   * without, resolve with the JSON body. `attended`: a person is driving this request (the web UI, Live, a meeting),
   * not an agent or a schedule.
   */
  handle(request: VirtualLlmRequest): Promise<unknown>;
}

export interface VirtualLlmRequest {
  principal: Principal;
  kind: GenerationKind;
  body: Record<string, unknown>;
  signal: AbortSignal;
  sink: VirtualSink | null;
  attended: boolean;
  /** `X-MoonPie-Conversation` (or `metadata.conversation_id`): keeps one CLI session per conversation. */
  conversation: string | null;
  incognito: boolean;
}

export interface VirtualSink {
  open(): void;
  write(chunk: string): boolean;
  end(): void;
  readonly opened: boolean;
}

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

/** Where a streamed generation is written: an HTTP response, or an in-process reader. */
interface StreamSink {
  /** True once the stream has been opened (headers sent): from then on failures are reported in-stream. */
  readonly opened: boolean;
  setQueuePosition(position: number): void;
  open(): void;
  /** False when the reader is behind (backpressure); `onDrain` fires when it has caught up. */
  write(chunk: Buffer | string): boolean;
  end(): void;
  onDrain(listener: () => void): void;
  /** The reader went away (or the stream ended). */
  onClose(listener: () => void): void;
}

function httpSink(rc: RouteContext): StreamSink {
  const raw = rc.reply.raw;
  return {
    get opened() {
      return raw.headersSent;
    },
    setQueuePosition: (position) => void raw.setHeader(HEADER_QUEUE_POSITION, String(position)),
    open: () => {
      if (raw.headersSent) return;
      rc.reply.hijack();
      raw.writeHead(200, SSE_HEADERS);
      raw.flushHeaders();
    },
    write: (chunk) => raw.write(chunk),
    end: () => void raw.end(),
    onDrain: (listener) => void raw.once('drain', listener),
    onClose: (listener) => void raw.once('close', listener),
  };
}

/** The in-process sink: feeds a web `ReadableStream` with the same bytes an HTTP client would get. */
class MemorySink implements StreamSink {
  opened = false;
  queuePosition = 0;
  onOpen: (() => void) | null = null;
  readonly body: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private closed = false;
  private drain: (() => void)[] = [];
  private close: (() => void)[] = [];

  constructor(highWaterMark = 256 * 1024) {
    this.body = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: () => {
          const waiting = this.drain;
          this.drain = [];
          for (const listener of waiting) listener();
        },
        cancel: () => this.gone(),
      },
      { highWaterMark, size: (chunk) => chunk.byteLength },
    );
  }

  setQueuePosition(position: number): void {
    this.queuePosition = position;
  }

  open(): void {
    if (this.opened) return;
    this.opened = true;
    this.onOpen?.();
  }

  write(chunk: Buffer | string): boolean {
    if (this.closed) return true;
    this.controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : new Uint8Array(chunk));
    return (this.controller.desiredSize ?? 1) > 0;
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.controller.close();
  }

  onDrain(listener: () => void): void {
    this.drain.push(listener);
  }

  onClose(listener: () => void): void {
    this.close.push(listener);
  }

  /** The caller aborted: error the stream for its reader and tell the gateway the client is gone. */
  abort(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.controller.error(new DOMException('The operation was aborted', 'AbortError'));
    } catch {
      // already closed
    }
    this.fireClose();
  }

  private gone(): void {
    if (this.closed) return;
    this.closed = true;
    this.fireClose();
  }

  private fireClose(): void {
    const listeners = this.close;
    this.close = [];
    for (const listener of listeners) listener();
  }
}

interface Trace {
  requestId: string;
  admission: Admission;
  route: string;
  kind: GenerationKind;
  stream: boolean;
  clientIp: string | null;
  batchId: string | null;
  startedAt: number;
  grantedAt: number | null;
  replica: string | null;
  usage: GenerationUsage;
  ttftMs: number | null;
  requestBody: string | null;
  responseBody: string | null;
  incognito: boolean;
  /** Key of the swarm this generation counts towards (`SwarmTracker.begin`). */
  swarmKey: string | null;
}

function lowerCased(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function readAll(res: IncomingMessage, limit = 256 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        res.destroy(new Error('upstream response is too large'));
        return;
      }
      chunks.push(chunk);
    });
    res.on('end', () => resolve(Buffer.concat(chunks)));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('upstream closed the connection')));
  });
}

/**
 * The LLM gateway: admission (model, allow-list, quota, priority), the queue, the upstream call and accounting.
 * HTTP routes, batches and the Decisions API all go through it, so every generation is queued and recorded the same way.
 */
/**
 * How long a request answered 503 `model_loading` keeps its place in line waiting for the client to send it again
 * (`Retry-After` is at most 30 s). A client that never comes back stops holding a place, and stops the load it asked
 * for, after this.
 */
export const LOADING_PARK_MS = 120_000;

/** The place in line of a request answered `model_loading`, kept for the client's retry of the same request. */
interface ParkedTicket {
  ticket: QueueTicket;
  timer: NodeJS.Timeout;
  /** Taken over by the retry: its slot is the retry's, not to be handed back. */
  claimed: boolean;
}

/**
 * How long a model's replica may stay silent on a request: the model's own `upstream_idle_timeout_s` (set on an entry
 * that reads very long prompts, such as the 1M-context Qwen 4), else `settings.llm.upstream_idle_timeout_s`.
 */
export function upstreamIdleSeconds(model: LlmModel | undefined, fallback: number): number {
  return (model?.type === 'llama-server' ? model.upstream_idle_timeout_s : undefined) ?? fallback;
}

export class LlmGateway {
  /** Active swarms; the pool reads their demand and scales ahead of the queue. */
  readonly swarms: SwarmTracker;
  /** Parked places in line by caller, model and request body (`parkKey`). */
  private readonly parked = new Map<string, ParkedTicket>();
  /** How long a parked place waits for its retry; `LOADING_PARK_MS` (tests shorten it). */
  loadingParkMs = LOADING_PARK_MS;
  /** Models served by another module (the frontier CLIs); set in its `register`. */
  virtual: VirtualLlm | null = null;

  constructor(
    private readonly ctx: Omit<AppContext, 'llm'>,
    /** Test hook for the fetch of remote media URLs (a resolver, addresses to treat as public). Code only. */
    private readonly mediaFetchOverrides?: Partial<GuardedFetchOptions>,
  ) {
    this.swarms = new SwarmTracker(() => (ctx.config.value as { pool?: unknown }).pool);
  }

  /**
   * The body as it may go to `model`: for a managed model (llama-server or a LoRA on one), remote media URLs are
   * fetched here through the guarded fetch and sent inline, or refused (`settings.llm.remote_media`), because
   * llama-server would download them itself without an address check (SEC-01). External upstreams get it as sent.
   * On NInfer the oldest pictures are also left out when all of them together pass its picture budget (picture-budget.ts).
   */
  async prepareMedia(kind: GenerationKind, body: Record<string, unknown>, model: LlmModel, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (model.type !== 'llama-server' && model.type !== 'lora') return body;
    const inline = await prepareMedia(kind, body, { mode: this.ctx.config.settings.llm.remote_media, signal, fetchOverrides: this.mediaFetchOverrides });
    // NInfer refuses a whole request whose pictures pass its prompt-wide budget: leave the oldest ones out instead.
    if (LlmGateway.engineOf(model) !== 'ninfer') return inline;
    const fitted = fitPictureBudget(kind, inline);
    if (fitted.dropped > 0) this.ctx.log.info({ model: model.id, dropped: fitted.dropped }, 'llm: left out older pictures to fit the model\'s picture budget');
    return fitted.body;
  }

  /** Input tokens of a request body, estimated low (text characters / 4; inline images and base64 data left out). */
  static estimateInputTokens(body: Record<string, unknown>, cap = Number.POSITIVE_INFINITY): number {
    let chars = 0;
    const walk = (value: unknown, depth: number): void => {
      if (depth > 12 || chars > cap * 8) return;
      if (typeof value === 'string') {
        if (!value.startsWith('data:')) chars += value.length;
      } else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
      else if (isRecord(value)) for (const [key, item] of Object.entries(value)) if (key !== 'image_url' && key !== 'source') walk(item, depth + 1);
    };
    walk(body.messages ?? body.prompt ?? body.input, 0);
    if (body.system !== undefined) walk(body.system, 0);
    return Math.ceil(chars / 4);
  }

  /**
   * Make sure a request fits the context one request may use: a clearly-too-long request goes to the model's
   * `long_context_model` when it has one the caller may use, otherwise it is refused with `context_length_exceeded`
   * instead of being cut or failing late (llama-server's own refusal is mapped to the same code). Returns the model
   * to run on.
   */
  checkContext(model: LlmModel, body: Record<string, unknown>, allowed: (candidate: LlmModel) => boolean = () => true): LlmModel {
    if (model.type === 'lora') {
      // A LoRA entry takes what its base takes; it has no long-context model of its own.
      const base = this.serving(model).model;
      if (base.type === 'llama-server') {
        const limit = maxRequestCtx(base);
        const estimate = LlmGateway.estimateInputTokens(body, limit);
        if (estimate > limit) throw new ApiError(400, 'context_length_exceeded', `this request has about ${estimate} tokens of input; ${model.id} takes at most ${limit} tokens per request (exceeds the available context size). Shorten it.`, { param: 'messages' });
      }
      return model;
    }
    if (model.type !== 'llama-server') return model;
    const limit = maxRequestCtx(model);
    const estimate = LlmGateway.estimateInputTokens(body, limit);
    if (estimate <= limit) return model;
    const target = model.long_context_model ? this.ctx.models.get(model.long_context_model) : undefined;
    if (target && target.id !== model.id && target.type !== 'lora' && allowed(target)) {
      const targetLimit = target.type === 'llama-server' ? maxRequestCtx(target) : target.ctx_per_slot;
      if (estimate <= targetLimit) return target;
    }
    throw new ApiError(
      400,
      'context_length_exceeded',
      `this request has about ${estimate} tokens of input; ${model.id} takes at most ${limit} tokens per request (exceeds the available context size). Shorten it${model.long_context_model ? '' : ', or ask the owner for a long-context model (long_context_model)'}.`,
      { param: 'messages' },
    );
  }

  /**
   * Where a model's requests run: on its own replicas, or, for a LoRA library entry (docs/LORA.md), on its base model's
   * replicas with the entry's adapters (and their scales) switched on for the request.
   */
  serving(model: LlmModel): { model: LlmModel; adapters: { gguf: string; scale: number }[] | null } {
    if (model.type !== 'lora') return { model, adapters: null };
    const base = this.ctx.models.get(model.base);
    if (!base || base.type !== 'llama-server') {
      throw new ApiError(503, 'model_unavailable', `${model.id} is a LoRA adapter on ${model.base}, which is not an enabled managed model here`, { retryAfterS: 60 });
    }
    return { model: base, adapters: model.adapters };
  }

  /** A LoRA entry without its own thinking switch uses its base's. */
  /** The engine answering a model's requests (a LoRA entry runs on llama.cpp: NInfer has no adapters). */
  static engineOf(model: LlmModel): 'llama.cpp' | 'ninfer' {
    return model.type === 'llama-server' ? model.engine : 'llama.cpp';
  }

  private thinkingOf(model: LlmModel): LlmModel['thinking'] {
    if (model.thinking || model.type !== 'lora') return model.thinking;
    return this.ctx.models.get(model.base)?.thinking;
  }

  /**
   * The body sent upstream: the client's `lora` field is never passed on (it would switch on adapters of other library
   * entries). On a replica with adapters loaded, every request names all of them: the entry's own at its scale, the
   * rest at 0 (a plain base request gets 0 for all).
   */
  static withLora(body: Record<string, unknown>, loaded: readonly string[] | undefined, model: LlmModel, kind: GenerationKind): Record<string, unknown> {
    const extra = isRecord(body.extra_params) ? body.extra_params : null;
    if (!('lora' in body) && !(extra && 'lora' in extra) && !loaded?.length) return body;
    const out = { ...body };
    delete out.lora;
    if (extra) {
      const { lora: _dropped, ...rest } = extra;
      void _dropped;
      out.extra_params = rest;
    }
    if (!loaded?.length || kind === 'embeddings' || kind === 'count_tokens') return out;
    const wanted = new Map((model.type === 'lora' ? model.adapters : []).map((adapter) => [adapter.gguf, adapter.scale]));
    const lora = loaded.map((file, id) => ({ id, scale: wanted.get(file) ?? 0 }));
    // llama-server's /v1/messages keeps only known Anthropic fields plus `extra_params` (build e8906e6b0; older builds
    // drop both, and the request then runs on the base: the replica's adapters start at scale 0).
    if (kind === 'messages') out.extra_params = { ...(isRecord(out.extra_params) ? out.extra_params : {}), lora };
    else out.lora = lora;
    return out;
  }

  /** Resolve the model and class for a principal, enforcing the key's allow-list and monthly quota. */
  admit(principal: Principal, requestedModel: unknown, requestedPriority?: string): Admission {
    const { models, config, usage } = this.ctx;
    const name = typeof requestedModel === 'string' ? requestedModel : undefined;
    let model = models.resolve(name);
    if (!model && name && config.settings.llm.unknown_model === 'default') model = models.defaultModel();
    if (!model) {
      throw new ApiError(404, 'model_not_found', name ? `no model named "${name}"; see GET /v1/models` : 'no model is configured', { param: 'model' });
    }
    const account = this.ctx.accounts.ofPrincipal(principal);
    if (principal.kind === 'session' && !models.allowedFor(this.ctx.accounts.models(principal), model)) {
      this.ctx.audit.record({ action: 'auth.model_denied', actor: principal, target: model.id, ok: false });
      throw new ApiError(403, 'model_denied', `your account may not use the model ${model.id}`, { param: 'model' });
    }
    if (account) {
      const quota = accessOrDefault(account).limits.monthly_token_quota;
      if (quota > 0 && usage.accountMonthTokens(account.id) >= quota) {
        const now = new Date();
        const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
        throw new ApiError(429, 'quota_exceeded', `${principal.kind === 'key' ? "this key's account" : 'your account'} has used its monthly quota of ${quota} tokens`, {
          retryAfterS: Math.max(1, Math.ceil(nextMonth - nowS())),
        });
      }
    }
    let ceiling: PriorityClass = this.ctx.accounts.ceiling(principal);
    if (principal.kind === 'key') {
      const key = principal.key;
      if (!models.allowedFor(key.models, model)) {
        this.ctx.audit.record({ action: 'auth.model_denied', actor: principal, target: model.id, ok: false });
        throw new ApiError(403, 'model_denied', `this API key may not use the model ${model.id}`, { param: 'model' });
      }
      if (key.monthly_token_quota > 0 && usage.monthTokens(key.id) >= key.monthly_token_quota) {
        const now = new Date();
        const nextMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) / 1000;
        throw new ApiError(429, 'quota_exceeded', `this API key has used its monthly quota of ${key.monthly_token_quota} tokens`, {
          retryAfterS: Math.max(1, Math.ceil(nextMonth - nowS())),
        });
      }
      ceiling = key.priority;
    }
    let cls = ceiling;
    if (requestedPriority !== undefined) {
      const parsed = PriorityClassSchema.safeParse(requestedPriority.trim().toLowerCase());
      if (!parsed.success) throw new ApiError(400, 'invalid_request', `${HEADER_PRIORITY} must be interactive, standard or batch`);
      cls = clampPriority(parsed.data, ceiling);
    }
    return principal.kind === 'key'
      ? { model, cls, subject: `key:${principal.key.id}`, maxConcurrent: principal.key.max_concurrent, keyId: principal.key.id, userId: null }
      : { model, cls, subject: `user:${principal.user.id}`, maxConcurrent: 0, keyId: null, userId: principal.user.id };
  }

  private newTrace(call: Omit<JsonCall, 'body' | 'signal' | 'onAdmitted'>, stream: boolean, body: Record<string, unknown>): Trace {
    // In-process callers inside an incognito request (the avatar, agents' media tools) are incognito too.
    if (!call.incognito && currentIncognito()) call = { ...call, incognito: true };
    return {
      requestId: call.requestId,
      admission: call.admission,
      route: call.route,
      kind: call.kind,
      stream,
      clientIp: call.incognito ? null : call.clientIp,
      batchId: call.batchId ?? null,
      startedAt: Date.now(),
      grantedAt: null,
      replica: null,
      usage: emptyUsage(),
      ttftMs: null,
      // An incognito request is never captured, so its text is not even held for the record.
      requestBody: this.ctx.config.settings.logging.store_bodies && !call.incognito ? JSON.stringify(body) : null,
      responseBody: null,
      incognito: call.incognito === true,
      swarmKey: null,
    };
  }

  /** Write the request record. Called exactly once per generation, whatever its outcome. */
  private record(trace: Trace, status: number, error: string | null): void {
    const { usage } = trace;
    if (trace.swarmKey) {
      this.swarms.finish(trace.swarmKey, { promptTokens: usage.promptTokens, outputTokens: usage.outputTokens }, trace.grantedAt !== null);
      trace.swarmKey = null;
    }
    const end = Date.now();
    const granted = trace.grantedAt ?? end;
    const generationMs = end - granted - (trace.ttftMs ?? 0);
    const tokensPerS = usage.tokensPerS ?? (usage.outputTokens > 0 && generationMs > 0 ? usage.outputTokens / (generationMs / 1000) : null);
    const record: RequestRecord = {
      id: trace.requestId,
      time: trace.startedAt / 1000,
      key_id: trace.admission.keyId,
      user_id: trace.admission.userId,
      model: trace.admission.model.id,
      route: trace.route,
      kind: 'llm',
      class: trace.admission.cls,
      status,
      stream: trace.stream,
      queue_wait_ms: granted - trace.startedAt,
      ttft_ms: trace.ttftMs ?? usage.promptMs,
      duration_ms: end - trace.startedAt,
      prompt_tokens: usage.promptTokens,
      cached_tokens: usage.cachedTokens,
      output_tokens: usage.outputTokens,
      tokens_per_s: tokensPerS,
      finish_reason: error ? (usage.finishReason ?? null) : usage.finishReason,
      error,
      replica: trace.replica,
      batch_id: trace.batchId,
      client_ip: trace.clientIp,
      request_body: trace.requestBody,
      response_body: trace.responseBody,
      incognito: trace.incognito,
    };
    try {
      this.ctx.usage.recordRequest(record);
    } catch (failure) {
      this.ctx.log.error({ err: failure, request_id: trace.requestId }, 'could not record request');
    }
  }

  private enqueue(trace: Trace): QueueTicket {
    const { admission } = trace;
    const { model: target, adapters } = this.serving(admission.model);
    let constraint: { loras: string[] } | undefined;
    if (adapters) {
      const files = adapters.map((adapter) => adapter.gguf);
      // The base runs, but without this adapter (it was added after the base loaded): say so instead of waiting.
      const live = this.ctx.replicas.listReplicas().filter((replica) => replica.model === target.id && (replica.state === 'ready' || replica.state === 'starting'));
      if (live.length > 0 && !live.some((replica) => files.every((file) => (replica.loras ?? []).includes(file)))) {
        throw new ApiError(409, 'conflict', `${admission.model.id} was added after ${target.id} loaded: an admin applies it with "Restart to apply" on ${target.id} (Models, or POST /api/models/llm/${target.id}/apply-adapters); otherwise it loads with ${target.id} next time`, { retryAfterS: 60 });
      }
      constraint = { loras: files };
    }
    if (admission.swarm) {
      trace.swarmKey = this.swarms.begin(admission.swarm, { model: admission.model.id, subject: admission.subject, keyId: admission.keyId, userId: admission.userId });
    }
    return this.ctx.queue.acquire({
      requestId: trace.requestId,
      modelId: target.id,
      subject: admission.subject,
      cls: admission.cls,
      maxConcurrent: admission.maxConcurrent,
      route: trace.route,
      ...(constraint ? { constraint } : {}),
    });
  }

  /** POST a JSON body to the replica holding the lease. Resolves with the response once headers arrive. */
  private callUpstream(lease: SlotLease, path: string, body: unknown, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
    return new Promise((resolve, reject) => {
      const url = new URL(lease.baseUrl + path);
      const payload = Buffer.from(JSON.stringify(body));
      const headers: Record<string, string | number> = { 'content-type': 'application/json', 'content-length': payload.length, accept };
      if (lease.authorization) headers.authorization = lease.authorization;
      const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, { method: 'POST', headers, signal }, resolve);
      const idleMs = upstreamIdleSeconds(this.ctx.models.get(lease.model), this.ctx.config.settings.llm.upstream_idle_timeout_s) * 1000;
      request.setTimeout(idleMs, () => request.destroy(new Error(`the model sent nothing for ${idleMs / 1000} s`)));
      request.on('error', reject);
      request.end(payload);
    });
  }

  /** A fault reaching or reading the upstream, as the ApiError to report. */
  private upstreamFault(error: unknown, signal: AbortSignal): ApiError {
    if (error instanceof ApiError) return error;
    if (signal.aborted) return new ApiError(499, 'cancelled', 'the request was cancelled');
    return new ApiError(502, 'upstream_error', `the model did not answer: ${errorMessage(error)}`);
  }

  /**
   * Run one non-streaming generation through the queue and return the upstream JSON (model name rewritten).
   * Used by HTTP routes, batches and the Decisions API.
   */
  async runJson(call: JsonCall): Promise<JsonResult> {
    const spec = KINDS[call.kind];
    const trace = this.newTrace(call, false, call.body);
    const abort = new AbortController();
    let ticket: QueueTicket | null = null;
    let lease: SlotLease | null = null;
    const onAbort = (): void => {
      ticket?.cancel('the request was cancelled');
      abort.abort();
    };
    call.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (call.signal?.aborted) throw new ApiError(499, 'cancelled', 'the request was cancelled');
      // Before the queue: a slow media download must not hold a slot.
      const callBody = await this.prepareMedia(call.kind, call.body, call.admission.model, abort.signal);
      const parkKey = call.answerWhileLoading ? LlmGateway.parkKey(call) : null;
      ticket = (parkKey && this.claimParked(parkKey)) || this.enqueue(trace);
      call.onAdmitted?.(ticket);
      lease = await this.awaitSlot(ticket, call, parkKey);
      trace.grantedAt = Date.now();
      trace.replica = lease.replicaId;
      this.swarms.started(trace.swarmKey);
      const { body } = prepareBody(call.kind, { ...callBody, stream: false }, lease.upstreamModel, this.thinkingOf(call.admission.model), LlmGateway.engineOf(call.admission.model), this.ctx.config.settings.llm.default_max_tokens);
      const response = await this.callUpstream(lease, spec.upstreamPath, LlmGateway.withLora(body, lease.loras, call.admission.model, call.kind), 'application/json', abort.signal);
      const text = (await readAll(response)).toString('utf8');
      const status = response.statusCode ?? 502;
      if (status >= 400) throw upstreamError(status, text);
      const rewritten = modelRewriter(lease.upstreamModel, call.admission.model.id)(text);
      let json: unknown;
      try {
        json = JSON.parse(rewritten);
      } catch {
        throw new ApiError(502, 'upstream_error', 'the model returned a response that is not JSON');
      }
      readJsonUsage(call.kind, json, trace.usage);
      const reshaped = (call.kind === 'messages' && shapeAnthropicMessage(json)) || stripStrayThinkClose(call.kind, json);
      trace.responseBody = trace.requestBody === null ? null : reshaped ? JSON.stringify(json) : rewritten;
      // After usage was read and the stored copy taken: the caller does not learn what was in the prompt cache.
      scrubCacheInfo(json);
      lease.release();
      this.record(trace, 200, null);
      return { body: json, usage: trace.usage };
    } catch (error) {
      const fault = this.upstreamFault(error, abort.signal);
      lease?.release();
      this.record(trace, fault.status, fault.message);
      throw fault;
    } finally {
      call.signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * The slot of a queued JSON request. For an HTTP caller (`answerWhileLoading`) whose model has no ready replica
   * after `settings.queue.loading_answer_s`, answer 503 `model_loading`: the ticket stays in line (its demand keeps the
   * model loading; when it gets a slot the slot is handed back at once), so the client's retry finds the model in.
   */
  private async awaitSlot(ticket: QueueTicket, call: JsonCall, parkKey: string | null = null): Promise<SlotLease> {
    const limitMs = this.ctx.config.settings.queue.loading_answer_s * 1000;
    if (!call.answerWhileLoading || limitMs <= 0) return ticket.ready;
    const started = Date.now();
    let timer: NodeJS.Timeout | null = null;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), limitMs);
      timer.unref();
    });
    const outcome = await Promise.race([ticket.ready, deadline]);
    if (outcome !== 'deadline') {
      if (timer) clearTimeout(timer);
      return outcome;
    }
    const model = call.admission.model.id;
    if (this.ctx.replicas.endpoint(this.serving(call.admission.model).model.id) !== null) return ticket.ready; // loaded, only busy: wait in line as usual
    this.park(parkKey, ticket);
    throw modelLoadingError(model, (Date.now() - started) / 1000, typicalLoadSeconds(this.ctx.db, model));
  }

  /** Who sent what to which model: a retry of the same request has the same key. */
  private static parkKey(call: JsonCall): string {
    const body = createHash('sha256').update(JSON.stringify(call.body)).digest('hex');
    return `${call.admission.subject}\u0000${call.admission.model.id}\u0000${call.kind}\u0000${body}`;
  }

  /**
   * Keep the place in line of a request answered 503 `model_loading` for its retry. Its demand keeps the model loading.
   * The same request sent again takes the place over (`claimParked`) instead of joining the back of the line, so retries
   * never pile up; a slot bound before the retry comes is handed back at once; no retry within `LOADING_PARK_MS`
   * cancels it
   * (`loadingParkMs`). Without a key (not an HTTP caller) the slot is handed back when bound, as before.
   */
  private park(key: string | null, ticket: QueueTicket): void {
    if (!key) {
      ticket.ready.then((lease) => lease.release(), () => undefined);
      return;
    }
    this.parked.get(key)?.ticket.cancel('replaced by the same request');
    const entry: ParkedTicket = {
      ticket,
      claimed: false,
      timer: setTimeout(() => {
        if (this.parked.get(key) === entry) this.parked.delete(key);
        if (!entry.claimed) ticket.cancel('the client did not send the request again');
      }, this.loadingParkMs),
    };
    entry.timer.unref();
    this.parked.set(key, entry);
    ticket.ready.then(
      (lease) => {
        if (entry.claimed) return;
        lease.release();
        if (this.parked.get(key) === entry) this.parked.delete(key);
        clearTimeout(entry.timer);
      },
      () => {
        if (this.parked.get(key) === entry) this.parked.delete(key);
        clearTimeout(entry.timer);
      },
    );
  }

  /** The parked place of this same request, taken over by its retry; null when there is none. */
  private claimParked(key: string): QueueTicket | null {
    const entry = this.parked.get(key);
    if (!entry) return null;
    this.parked.delete(key);
    clearTimeout(entry.timer);
    entry.claimed = true;
    return entry.ticket;
  }

  /** Requests answered `model_loading` whose place in line is kept for their retry (tests, diagnostics). */
  parkedCount(): number {
    return this.parked.size;
  }

  /** HTTP entry for the proxied generation routes: streaming pass-through or a JSON answer. */
  async handleHttp(rc: RouteContext, kind: GenerationKind): Promise<unknown> {
    const spec = KINDS[kind];
    const body: unknown = rc.req.body;
    if (!isRecord(body)) throw new ApiError(400, 'invalid_request', 'send a JSON object');
    if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    if (this.virtual?.owns(body.model)) return this.handleVirtual(rc, kind, body, this.virtual);
    const priority = rc.req.headers[HEADER_PRIORITY];
    const admission = this.admit(rc.principal, body.model, Array.isArray(priority) ? priority[0] : priority);
    const swarm = parseSwarmHeaders(rc.req.headers[HEADER_SWARM], rc.req.headers[HEADER_SWARM_SIZE]);
    if (swarm && 'error' in swarm) throw new ApiError(400, 'invalid_request', swarm.error);
    if (swarm) admission.swarm = swarm;
    if (kind !== 'embeddings') {
      const principal = rc.principal;
      const target = this.checkContext(admission.model, body, (candidate) => this.ctx.models.allowedFor(this.ctx.accounts.models(principal), candidate));
      if (target.id !== admission.model.id) {
        rc.reply.raw.setHeader('x-moonpie-routed-model', target.id);
        admission.model = target;
      }
    }
    if (kind === 'embeddings' && !admission.model.embeddings) {
      throw new ApiError(400, 'invalid_request', `embeddings are not enabled for the model ${admission.model.id}`);
    }
    const raw = rc.reply.raw;
    const route = rc.req.routeOptions.url ?? spec.upstreamPath;
    const base = { admission, requestId: rc.requestId, route, kind, clientIp: rc.client.ip, incognito: !!rc.incognito };

    if (!(spec.streamable && body.stream === true)) {
      const abort = new AbortController();
      const onClose = (): void => {
        if (!raw.writableFinished) abort.abort();
      };
      raw.once('close', onClose);
      try {
        const result = await this.runJson({
          ...base,
          body,
          signal: abort.signal,
          answerWhileLoading: true,
          onAdmitted: (ticket) => raw.setHeader(HEADER_QUEUE_POSITION, String(ticket.position)),
        });
        return result.body;
      } finally {
        raw.off('close', onClose);
      }
    }
    await this.stream(httpSink(rc), kind, body, this.newTrace(base, true, body));
    return undefined;
  }

  /** A request for a virtual model over HTTP: streamed straight to the socket, or answered as JSON. */
  private async handleVirtual(rc: RouteContext, kind: GenerationKind, body: Record<string, unknown>, virtual: VirtualLlm): Promise<unknown> {
    const raw = rc.reply.raw;
    const abort = new AbortController();
    const onClose = (): void => {
      if (!raw.writableFinished) abort.abort();
    };
    raw.once('close', onClose);
    const header = (name: string): string | null => {
      const value = rc.req.headers[name];
      return (Array.isArray(value) ? value[0] : value) ?? null;
    };
    const metadata = isRecord(body.metadata) ? body.metadata : {};
    const conversation = header('x-moonpie-conversation') ?? (typeof metadata.conversation_id === 'string' ? metadata.conversation_id : null);
    // A request is "attended" unless the caller says nobody is driving it (agents, schedules and scripts send `false`).
    const attended = (header('x-moonpie-attended') ?? 'true').trim().toLowerCase() !== 'false';
    const sink = body.stream === true ? httpSink(rc) : null;
    try {
      const result = await virtual.handle({ principal: rc.principal!, kind, body, signal: abort.signal, sink, attended, conversation, incognito: !!rc.incognito });
      return sink ? undefined : result;
    } finally {
      raw.off('close', onClose);
    }
  }

  /**
   * A request for a virtual model from an in-process caller (`createGatewayFetch`): the same handling as HTTP, as a
   * fetch `Response`. In-process callers are agents, so the request is unattended unless `attended` says otherwise.
   */
  async virtualResponse(principal: Principal, kind: GenerationKind, body: Record<string, unknown>, signal: AbortSignal | undefined, options: { attended?: boolean; conversation?: string | null; incognito?: boolean } = {}): Promise<Response> {
    const virtual = this.virtual;
    if (!virtual) throw new ApiError(404, 'model_not_found', 'no such model');
    const abort = new AbortController();
    signal?.addEventListener('abort', () => abort.abort(), { once: true });
    const request = { principal, kind, body, signal: abort.signal, attended: options.attended ?? false, conversation: options.conversation ?? null, incognito: options.incognito ?? false };
    if (body.stream !== true) {
      const result = await virtual.handle({ ...request, sink: null });
      return new Response(JSON.stringify(result ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const memory = new MemorySink();
    memory.onClose(() => abort.abort());
    const sink: VirtualSink = {
      get opened() {
        return memory.opened;
      },
      open: () => memory.open(),
      write: (chunk) => memory.write(chunk),
      end: () => memory.end(),
    };
    void virtual.handle({ ...request, sink }).catch((error: unknown) => {
      const apiError = error instanceof ApiError ? error : new ApiError(500, 'internal_error', error instanceof Error ? error.message : String(error));
      if (!memory.opened) memory.open();
      memory.write(`data: ${JSON.stringify({ error: { message: apiError.message, type: apiError.code } })}\n\n`);
      memory.end();
    });
    return new Response(memory.body, { status: 200, headers: SSE_HEADERS });
  }

  /**
   * Run one streaming generation for an in-process caller (server-side agents). It is the code path of the HTTP
   * route (`stream` below) writing to a `ReadableStream` instead of a socket: the same queue entry, fairness,
   * `max_concurrent`, `: queue N` comments, usage inspection, request record and token accounting.
   *
   * Resolves when the stream opens: at once when the request waits in line (the body then starts with `: queue N`
   * comments), otherwise when the model starts answering. Rejects with the ApiError the HTTP route would have
   * answered with when the request fails before that (queue full, queue timeout, model unhealthy, upstream 4xx/5xx,
   * cancelled). Admission checks that the HTTP layer does before a handler (the key's rpm/tpm, the global rate)
   * are the caller's: `limits.checkKey`, `limits.checkGlobal`, then `admit`.
   */
  runStream(call: StreamCall): Promise<GatewayStream> {
    const spec = KINDS[call.kind];
    if (!spec.streamable) return Promise.reject(new ApiError(400, 'invalid_request', `${call.kind} cannot be streamed`));
    if (call.signal?.aborted) return Promise.reject(new ApiError(499, 'cancelled', 'the request was cancelled'));
    const body = { ...call.body, stream: true };
    const sink = new MemorySink();
    const onAbort = (): void => sink.abort();
    call.signal?.addEventListener('abort', onAbort, { once: true });
    return new Promise<GatewayStream>((resolve, reject) => {
      let finished: Promise<void> = Promise.resolve();
      sink.onOpen = () => {
        // `finished` is assigned below before any await in `stream` can open the sink... except a synchronous
        // open (a request that waits in line), hence the deferral.
        queueMicrotask(() =>
          resolve({
            requestId: call.requestId,
            queuePosition: sink.queuePosition,
            headers: {
              ...lowerCased(SSE_HEADERS), [HEADER_QUEUE_POSITION.toLowerCase()]: String(sink.queuePosition), 'x-moonpie-request-id': call.requestId,
              ...(spec.dialect === 'anthropic' ? { [HEADER_ANTHROPIC_REQUEST_ID]: call.requestId } : {}),
            },
            body: sink.body,
            finished,
          }),
        );
      };
      let run: Promise<void>;
      try {
        run = this.stream(sink, call.kind, body, this.newTrace(call, true, body));
      } catch (error) {
        run = Promise.reject(error);
      }
      finished = run.then(
        () => {
          call.signal?.removeEventListener('abort', onAbort);
          // Ended without ever opening: the caller went away while the request was queued or connecting.
          if (!sink.opened) reject(new ApiError(499, 'cancelled', 'the request was cancelled'));
        },
        (error: unknown) => {
          call.signal?.removeEventListener('abort', onAbort);
          reject(toApiError(error));
        },
      );
    });
  }

  private async stream(sink: StreamSink, kind: GenerationKind, rawBody: Record<string, unknown>, trace: Trace): Promise<void> {
    const spec = KINDS[kind];
    let clientBody: Record<string, unknown>;
    try {
      // Before the queue, as for JSON requests; the stream is not open yet, so a refusal is a normal error answer.
      clientBody = await this.prepareMedia(kind, rawBody, trace.admission.model);
    } catch (error) {
      const fault = toApiError(error);
      this.record(trace, fault.status, fault.message);
      throw fault;
    }
    const abort = new AbortController();
    const queueSettings = this.ctx.config.settings.queue;
    const ticket = this.enqueue(trace);
    let lease: SlotLease | null = null;
    let done = false;
    let heartbeat: NodeJS.Timeout | null = null;
    let pinger: NodeJS.Timeout | null = null;
    let inspector: StreamInspector | null = null;
    const captureLimit = trace.requestBody === null ? 0 : this.ctx.config.settings.logging.body_max_bytes;
    const captured: Buffer[] = [];
    let capturedBytes = 0;

    const finish = (status: number, error: string | null): void => {
      if (done) return;
      done = true;
      if (heartbeat) clearInterval(heartbeat);
      if (pinger) clearInterval(pinger);
      lease?.release();
      if (captureLimit > 0) trace.responseBody = Buffer.concat(captured).toString('utf8');
      // The upstream reports usage only at the end. A stream cut short (client left, upstream died) is charged
      // for what was produced, estimated at one token per output event, so cancelling is not free.
      if (inspector && trace.usage.outputTokens === 0) trace.usage.outputTokens = inspector.outputEvents;
      this.record(trace, status, error);
    };
    // A client that goes away cancels the queued or running generation and frees the slot.
    sink.onClose(() => {
      if (done) return;
      ticket.cancel('the client disconnected');
      abort.abort();
      finish(499, 'client disconnected');
    });

    const write = (chunk: Buffer | string): boolean => {
      if (captureLimit > 0 && capturedBytes < captureLimit) {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        captured.push(buffer.subarray(0, captureLimit - capturedBytes));
        capturedBytes += buffer.length;
      }
      return sink.write(chunk);
    };
    // Anthropic streams carry `ping` events, as the Anthropic API sends them: one after `message_start` and one
    // every `llm.messages_ping_s` for as long as the stream is open, the wait in line included. They keep proxies
    // and clients with a read timeout from giving up on a slow first token. Events are always written whole, so a
    // ping can only land between two of them.
    const pingMs = kind === 'messages' ? this.ctx.config.settings.llm.messages_ping_s * 1000 : 0;
    const ping = (): void => {
      if (!done && sink.opened) write(ANTHROPIC_PING);
    };
    const openStream = (): void => {
      if (sink.opened) return;
      sink.open();
      if (pingMs > 0) pinger = setInterval(ping, pingMs);
    };
    /** Report a failure the way the stream's state allows: a normal error response, or an in-stream error event. */
    const fail = (error: ApiError): void => {
      if (done) return;
      if (!sink.opened) {
        finish(error.status, error.message);
        throw error;
      }
      write(streamError(kind, error, trace.requestId));
      sink.end();
      finish(error.status, error.message);
    };

    sink.setQueuePosition(ticket.position);
    if (ticket.position > 0) {
      // Waiting: open the stream now and report the place in line as SSE comments, which every client ignores.
      openStream();
      let position = ticket.position;
      write(`: queue ${position}\n\n`);
      ticket.onPosition((next) => {
        position = next;
        if (!done && lease === null) write(`: queue ${next}\n\n`);
      });
      heartbeat = setInterval(() => {
        if (!done && lease === null) write(`: queue ${position}\n\n`);
      }, queueSettings.heartbeat_s * 1000);
    }

    try {
      lease = await ticket.ready;
    } catch (error) {
      if (done) return;
      fail(toApiError(error));
      return;
    }
    if (heartbeat) clearInterval(heartbeat);
    if (done) {
      // The client left in the same tick the slot was granted.
      lease.release();
      return;
    }
    trace.grantedAt = Date.now();
    trace.replica = lease.replicaId;
    this.swarms.started(trace.swarmKey);

    const prepared = prepareBody(kind, clientBody, lease.upstreamModel, this.thinkingOf(trace.admission.model), LlmGateway.engineOf(trace.admission.model), this.ctx.config.settings.llm.default_max_tokens);
    let upstream: IncomingMessage;
    try {
      upstream = await this.callUpstream(lease, spec.upstreamPath, LlmGateway.withLora(prepared.body, lease.loras, trace.admission.model, kind), 'text/event-stream', abort.signal);
    } catch (error) {
      if (done) return;
      fail(this.upstreamFault(error, abort.signal));
      return;
    }
    const status = upstream.statusCode ?? 502;
    if (status >= 400) {
      const text = await readAll(upstream).then((buffer) => buffer.toString('utf8'), () => '');
      if (done) return;
      fail(upstreamError(status, text));
      return;
    }

    openStream();
    const rewrite = modelRewriter(lease.upstreamModel, trace.admission.model.id);
    const active = new StreamInspector(kind, trace.usage, rewrite, prepared.stripUsageChunk);
    inspector = active;
    const splitter = new SseSplitter();
    const grantedAt = trace.grantedAt;
    let startPinged = pingMs === 0;
    const forward = (buffers: Buffer[]): void => {
      for (const buffer of buffers) {
        if (!write(buffer) && !upstream.isPaused()) {
          // Backpressure: stop reading the model until the client has taken what we already sent.
          upstream.pause();
          sink.onDrain(() => upstream.resume());
        }
      }
    };
    await new Promise<void>((resolve) => {
      upstream.on('data', (chunk: Buffer) => {
        if (done) return;
        for (const event of splitter.push(chunk)) {
          forward(active.process(event));
          if (!startPinged && active.messageStarted) {
            startPinged = true;
            ping();
          }
        }
        if (trace.ttftMs === null && active.firstOutputAt !== null) trace.ttftMs = active.firstOutputAt - grantedAt;
      });
      upstream.on('end', () => {
        if (!done) {
          const rest = splitter.flush();
          forward(rest ? active.process(rest) : []);
          forward(active.flush());
          sink.end();
          finish(200, null);
        }
        resolve();
      });
      const broken = (error?: Error): void => {
        if (!done) {
          write(streamError(kind, new ApiError(502, 'upstream_error', `the model stopped answering: ${error?.message ?? 'connection closed'}`), trace.requestId));
          sink.end();
          finish(502, error?.message ?? 'upstream connection closed');
        }
        resolve();
      };
      upstream.on('error', broken);
      upstream.on('aborted', () => broken());
    });
  }

  /**
   * Call a ready replica without taking a slot (tokenization does not occupy one). Returns null when no replica of
   * the model is up, so the caller can fall back to the queue (which makes the scheduler load it).
   */
  async direct(modelId: string, path: string, body: Record<string, unknown>, signal: AbortSignal): Promise<unknown | null> {
    // A LoRA entry counts tokens with its base (same tokenizer).
    const entry = this.ctx.models.get(modelId);
    const endpoint = this.ctx.replicas.endpoint(entry?.type === 'lora' ? entry.base : modelId);
    if (!endpoint) return null;
    const lease: SlotLease = { ...endpoint, replicaId: 'direct', model: modelId, release: () => undefined };
    let response: IncomingMessage;
    try {
      response = await this.callUpstream(lease, path, { ...body, model: endpoint.upstreamModel }, 'application/json', signal);
    } catch (error) {
      throw this.upstreamFault(error, signal);
    }
    const text = (await readAll(response)).toString('utf8');
    if ((response.statusCode ?? 502) >= 400) throw upstreamError(response.statusCode ?? 502, text);
    return JSON.parse(modelRewriter(endpoint.upstreamModel, modelId)(text)) as unknown;
  }
}
