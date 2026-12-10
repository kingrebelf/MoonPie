import type { Dialect } from '@moonpie/shared';
import { ApiError, errorBody } from '../http/errors.js';
import { parseSseEvent, sseEvent } from '../util/sse.js';
import { isRecord } from '../util/misc.js';
import { applyAnthropicUsage, applyOpenAiUsage, applyResponsesUsage, applyTimings, type GenerationUsage } from './usage-extract.js';

/** The generation endpoints the router proxies. */
export type GenerationKind = 'chat' | 'completions' | 'responses' | 'messages' | 'embeddings' | 'count_tokens';

export interface KindSpec {
  kind: GenerationKind;
  dialect: Dialect;
  /** Path on llama-server (and any OpenAI-compatible upstream). */
  upstreamPath: string;
  streamable: boolean;
}

export const KINDS: Record<GenerationKind, KindSpec> = {
  chat: { kind: 'chat', dialect: 'openai', upstreamPath: '/v1/chat/completions', streamable: true },
  completions: { kind: 'completions', dialect: 'openai', upstreamPath: '/v1/completions', streamable: true },
  responses: { kind: 'responses', dialect: 'openai', upstreamPath: '/v1/responses', streamable: true },
  messages: { kind: 'messages', dialect: 'anthropic', upstreamPath: '/v1/messages', streamable: true },
  embeddings: { kind: 'embeddings', dialect: 'openai', upstreamPath: '/v1/embeddings', streamable: false },
  count_tokens: { kind: 'count_tokens', dialect: 'anthropic', upstreamPath: '/v1/messages/count_tokens', streamable: false },
};

const THINKING_OFF = new Set(['none', 'off', 'minimal', 'disabled', 'false']);

export interface PreparedBody {
  body: Record<string, unknown>;
  /** We asked the upstream for a usage chunk the client did not request; it must be removed from the stream. */
  stripUsageChunk: boolean;
}

/**
 * Build the upstream request body: the upstream's model name, usage reporting on streams, and the request fields
 * llama-server does not understand translated into ones it does (verified against build b10507).
 */
/** A model's own thinking switch (`models.llm[].thinking`). */
export interface ThinkingSwitch {
  off: Record<string, unknown>;
  on?: Record<string, unknown> | undefined;
}

/**
 * Translate the generic thinking switch into the model's own template values. Clients say "thinking off" the way
 * Qwen's template understands (`enable_thinking: false`); a model with another switch (Inkling 2:
 * `reasoning_effort`) gets its own values instead, and `enable_thinking` is dropped so it cannot confuse it.
 */
export function applyThinkingSwitch(body: Record<string, unknown>, thinking: ThinkingSwitch | undefined): void {
  if (!thinking) return;
  const kwargs = isRecord(body.chat_template_kwargs) ? { ...body.chat_template_kwargs } : {};
  let want: boolean | null = typeof kwargs.enable_thinking === 'boolean' ? kwargs.enable_thinking : null;
  if (want === null && typeof body.reasoning_effort === 'string' && THINKING_OFF.has(body.reasoning_effort.toLowerCase())) want = false;
  if (want === null && isRecord(body.thinking) && body.thinking.type === 'disabled') want = false;
  if (want === null) return;
  delete kwargs.enable_thinking;
  if (want === false && typeof body.reasoning_effort === 'string') delete body.reasoning_effort;
  const values = want ? thinking.on : thinking.off;
  body.chat_template_kwargs = { ...kwargs, ...(values ?? {}) };
}

/** NInfer's sampler takes `top_k` up to 20 (0 = that limit) and answers 400 above it; llama.cpp clients often send 40. */
export const NINFER_MAX_TOP_K = 20;

/**
 * The reply length limit for a request that sets none of its own (`settings.llm.default_max_tokens`; 0 = leave it to
 * the engine). NInfer stops an answer at 8,192 tokens when the request names no limit, llama.cpp at the context; with
 * this every engine gets the same, larger limit. A limit the client sent is never changed.
 */
export function applyDefaultMaxTokens(kind: GenerationKind, body: Record<string, unknown>, limit: number): void {
  if (!(limit > 0)) return;
  const unset = (key: string): boolean => body[key] === undefined || body[key] === null;
  if (kind === 'chat' || kind === 'completions') {
    if (unset('max_tokens') && unset('max_completion_tokens') && unset('n_predict')) body.max_tokens = limit;
  } else if (kind === 'responses') {
    if (unset('max_output_tokens')) body.max_output_tokens = limit;
  } else if (kind === 'messages') {
    if (unset('max_tokens')) body.max_tokens = limit;
  }
}

export function prepareBody(kind: GenerationKind, clientBody: Record<string, unknown>, upstreamModel: string, thinking?: ThinkingSwitch, engine: 'llama.cpp' | 'ninfer' = 'llama.cpp', defaultMaxTokens = 0): PreparedBody {
  const body: Record<string, unknown> = { ...clientBody, model: upstreamModel };
  // llama-server's slot and prompt-cache controls are the server's, not a client's: a client that picks the slot (or
  // turns caching on and off) could tell from the answer whether another key's prompt shares a prefix with its own.
  delete body.id_slot;
  delete body.slot_id;
  delete body.cache_prompt;
  // Fields of the stack this replaces that have no meaning upstream.
  delete body.strata_mcp;
  delete body.strata_prefix;
  delete body.experimental_speed_projection;
  let stripUsageChunk = false;

  if (kind === 'chat' || kind === 'completions') {
    if (body.stream === true) {
      const options = isRecord(body.stream_options) ? body.stream_options : {};
      stripUsageChunk = options.include_usage !== true;
      body.stream_options = { ...options, include_usage: true };
    }
    // Legacy clients send `reasoning.effort`, or words llama-server does not know, to turn thinking off.
    const nested = isRecord(body.reasoning) ? body.reasoning.effort : undefined;
    const effort = body.reasoning_effort ?? nested;
    if (kind === 'chat' && (typeof effort === 'string' || typeof effort === 'boolean')) {
      body.reasoning_effort = THINKING_OFF.has(String(effort).toLowerCase()) ? 'none' : effort;
      delete body.reasoning;
    }
  }
  if (kind === 'messages') {
    // llama-server's /v1/messages ignores `thinking: {type: "disabled"}`; the chat template switch is what works.
    const thinking = isRecord(body.thinking) ? body.thinking : null;
    const kwargs = isRecord(body.chat_template_kwargs) ? body.chat_template_kwargs : {};
    if (thinking?.type === 'disabled' && kwargs.enable_thinking === undefined) {
      body.chat_template_kwargs = { ...kwargs, enable_thinking: false };
    }
  }
  if (kind === 'chat' || kind === 'messages' || kind === 'responses') applyThinkingSwitch(body, thinking);
  applyDefaultMaxTokens(kind, body, defaultMaxTokens);
  if (engine === 'ninfer' && typeof body.top_k === 'number') {
    // llama.cpp reads 0 or less as "no top-k"; NInfer's widest is 20, which top_p then narrows the same way.
    body.top_k = body.top_k <= 0 ? 0 : Math.min(Math.floor(body.top_k), NINFER_MAX_TOP_K);
  }
  return { body, stripUsageChunk };
}

/** Read usage, timings and the finish reason out of a complete (non-streaming) response. */
export function readJsonUsage(kind: GenerationKind, json: unknown, usage: GenerationUsage): void {
  if (!isRecord(json) || kind === 'count_tokens') return;
  if (kind === 'messages') {
    applyAnthropicUsage(usage, json.usage);
    usage.finishReason = typeof json.stop_reason === 'string' ? json.stop_reason : null;
  } else if (kind === 'responses') {
    applyResponsesUsage(usage, json.usage);
    usage.finishReason = typeof json.status === 'string' ? json.status : null;
  } else {
    applyOpenAiUsage(usage, json.usage);
    const first = Array.isArray(json.choices) ? (json.choices[0] as unknown) : null;
    if (isRecord(first) && typeof first.finish_reason === 'string') usage.finishReason = first.finish_reason;
  }
  applyTimings(usage, json.timings);
}

/** `msg_…`: llama-server names every response `chatcmpl-…`, whatever the route. */
function anthropicId(id: unknown, prefix: 'msg_' | 'toolu_'): unknown {
  if (typeof id !== 'string' || id === '' || id.startsWith(prefix)) return id;
  return `${prefix}${id.replace(/^(chatcmpl-|call_)/, '')}`;
}

/** A content block as the Anthropic API sends it: `toolu_…` ids, and a `signature` on thinking blocks. */
function shapeAnthropicBlock(block: unknown): boolean {
  if (!isRecord(block)) return false;
  if (block.type === 'tool_use') {
    const id = anthropicId(block.id, 'toolu_');
    if (id === block.id) return false;
    block.id = id;
    return true;
  }
  if (block.type === 'thinking' && block.signature === undefined) {
    block.signature = '';
    return true;
  }
  return false;
}

/**
 * Bring a `message` object from llama-server's `/v1/messages` (the whole non-streaming answer, or the one inside
 * `message_start`) to the documented Anthropic shape. Checked against build b10507, which differs in three places:
 * the id is `chatcmpl-…` (now `msg_…`), tool-use ids have no `toolu_` prefix, and `usage` has no
 * `cache_creation_input_tokens` (now 0: llama-server's prompt cache has no separate write price). Everything else
 * (`type`, `role`, `stop_reason` in `end_turn | max_tokens | stop_sequence | tool_use`, `stop_sequence`,
 * `input_tokens` excluding cache reads) already matches and is left alone. Returns whether anything changed.
 *
 * A client sends the `toolu_…` id back in its `tool_result`; llama-server only pairs ids inside one request, so the
 * prefix needs no reverse mapping.
 */
export function shapeAnthropicMessage(message: unknown): boolean {
  if (!isRecord(message) || message.type !== 'message') return false;
  let changed = false;
  const id = anthropicId(message.id, 'msg_');
  if (id !== message.id) {
    message.id = id;
    changed = true;
  }
  if (isRecord(message.usage)) {
    for (const field of ['cache_creation_input_tokens', 'cache_read_input_tokens']) {
      if (message.usage[field] === undefined) {
        message.usage[field] = 0;
        changed = true;
      }
    }
  }
  if (Array.isArray(message.content)) for (const block of message.content) changed = shapeAnthropicBlock(block) || changed;
  return changed;
}

const num0 = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** One `usage` object without its prompt-cache figures (folded into the plain prompt count). */
function scrubUsage(usage: unknown): boolean {
  if (!isRecord(usage)) return false;
  let changed = false;
  for (const name of ['prompt_tokens_details', 'input_tokens_details']) {
    const details = usage[name];
    if (isRecord(details) && details.cached_tokens !== undefined && details.cached_tokens !== 0) {
      details.cached_tokens = 0;
      changed = true;
    }
  }
  // Anthropic: `input_tokens` excludes cache reads and writes; the caller gets one plain count.
  const hidden = num0(usage.cache_read_input_tokens) + num0(usage.cache_creation_input_tokens);
  if (hidden > 0) {
    if (typeof usage.input_tokens === 'number') usage.input_tokens += hidden;
    usage.cache_read_input_tokens = 0;
    usage.cache_creation_input_tokens = 0;
    changed = true;
  }
  return changed;
}

/**
 * Remove what tells a caller how much of its prompt was already in llama-server's cache: `timings.cache_n` (folded
 * into `prompt_n`) and the cached-token counts of `usage`. The prompt cache is shared by every key on a replica, so
 * those figures would let one key probe for the prompt prefixes of another. Usage and metrics are read before this
 * (`readJsonUsage`, `StreamInspector.observe`), so the server's own records keep them. Returns whether anything
 * changed.
 */
export function scrubCacheInfo(json: unknown): boolean {
  if (!isRecord(json)) return false;
  let changed = false;
  const timings = json.timings;
  if (isRecord(timings) && timings.cache_n !== undefined) {
    if (typeof timings.prompt_n === 'number') timings.prompt_n += num0(timings.cache_n);
    delete timings.cache_n;
    changed = true;
  }
  changed = scrubUsage(json.usage) || changed;
  if (isRecord(json.message)) changed = scrubUsage(json.message.usage) || changed;
  if (isRecord(json.response)) changed = scrubUsage(json.response.usage) || changed;
  return changed;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replace the upstream's model name with the public id in serialized JSON, touching nothing else. A `"model":"x"`
 * pair cannot occur inside a JSON string (its quotes would be escaped), so a textual replace is exact.
 */
export function modelRewriter(upstreamModel: string, publicModel: string): (text: string) => string {
  if (upstreamModel === publicModel) return (text) => text;
  const pattern = new RegExp(`("model"\\s*:\\s*)${escapeRegExp(JSON.stringify(upstreamModel))}`, 'g');
  const replacement = JSON.stringify(publicModel);
  return (text) => text.replace(pattern, (_match, prefix: string) => `${prefix}${replacement}`);
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

/** Does this stream event carry generated output (the first one marks time to first token)? */
function carriesOutput(kind: GenerationKind, event: string | null, json: Record<string, unknown>): boolean {
  if (kind === 'messages') return event === 'content_block_delta' || json.type === 'content_block_delta';
  if (kind === 'responses') return typeof json.type === 'string' && json.type.endsWith('.delta');
  const first = Array.isArray(json.choices) ? (json.choices[0] as unknown) : null;
  if (!isRecord(first)) return false;
  if (hasText(first.text)) return true;
  const delta = isRecord(first.delta) ? first.delta : null;
  return Boolean(delta && (hasText(delta.content) || hasText(delta.reasoning_content) || Array.isArray(delta.tool_calls)));
}

const THINK_CLOSE = '</think>';

/**
 * With thinking off, some templates (DeepSeek V4) end the generation prompt in `</think>`, and llama-server's chat
 * parser hands that tag back at the start of `content`. Remove a leading `</think>` (and the blank space after it)
 * from a non-streamed chat reply that has no reasoning. Returns whether the reply changed.
 */
export function stripStrayThinkClose(kind: GenerationKind, json: unknown): boolean {
  if (kind !== 'chat' || !isRecord(json) || !Array.isArray(json.choices)) return false;
  let changed = false;
  for (const choice of json.choices as unknown[]) {
    const message = isRecord(choice) && isRecord(choice.message) ? choice.message : null;
    if (!message || typeof message.content !== 'string' || hasText(message.reasoning_content)) continue;
    const trimmed = message.content.trimStart();
    if (!trimmed.startsWith(THINK_CLOSE)) continue;
    message.content = trimmed.slice(THINK_CLOSE.length).trimStart();
    changed = true;
  }
  return changed;
}

/**
 * The streamed form of `stripStrayThinkClose`: holds back leading content while it could still be the start of
 * `</think>` (the tag may arrive split over tokens), drops the tag and the whitespace after it, and gives anything
 * else back unchanged. Off as soon as the reply shows reasoning or real content.
 */
class ThinkCloseStripper {
  private state: 'start' | 'after_tag' | 'done' = 'start';
  private pending = '';

  /** Edits the chunk in place; returns whether it changed. */
  apply(json: Record<string, unknown>): boolean {
    if (this.state === 'done' || !Array.isArray(json.choices)) return false;
    const first = json.choices[0] as unknown;
    if (!isRecord(first)) return false;
    const delta = isRecord(first.delta) ? first.delta : null;
    if (delta && hasText(delta.reasoning_content)) {
      // A reply with reasoning: its content is the model's own, whatever it starts with.
      const held = this.pending;
      this.pending = '';
      this.state = 'done';
      if (!held) return false;
      delta.content = held + (typeof delta.content === 'string' ? delta.content : '');
      return true;
    }
    const piece = delta && typeof delta.content === 'string' ? delta.content : null;
    if (piece === null) {
      // The stream ends (or a tool call starts) while text is held: give it back.
      if (first.finish_reason == null && !(delta && Array.isArray(delta.tool_calls))) return false;
      const held = this.pending;
      this.pending = '';
      this.state = 'done';
      if (!held) return false;
      first.delta = { ...(delta ?? {}), content: held };
      return true;
    }
    if (this.state === 'after_tag') {
      const rest = piece.trimStart();
      if (rest) this.state = 'done';
      if (rest === piece) return false;
      delta!.content = rest;
      return true;
    }
    const seen = (this.pending + piece).trimStart();
    if (seen.startsWith(THINK_CLOSE)) {
      const rest = seen.slice(THINK_CLOSE.length).trimStart();
      this.pending = '';
      this.state = rest ? 'done' : 'after_tag';
      delta!.content = rest;
      return true;
    }
    if (THINK_CLOSE.startsWith(seen)) {
      // Still could be the tag (or only whitespace so far): hold it.
      this.pending += piece;
      delta!.content = '';
      return true;
    }
    const held = this.pending;
    this.pending = '';
    this.state = 'done';
    if (!held) return false;
    delta!.content = held + piece;
    return true;
  }
}

/**
 * Per-stream state machine over SSE events. Events pass through byte for byte unless the model name must be
 * rewritten or an injected usage chunk must be removed.
 */
export class StreamInspector {
  /** Milliseconds from stream start to the first output-bearing event. */
  firstOutputAt: number | null = null;
  /** Output-bearing events seen so far: about one token each on llama-server. */
  outputEvents = 0;
  /** An Anthropic stream's `message_start` has been seen (the gateway sends the first `ping` right after it). */
  messageStarted = false;
  /** A final chunk held back so `timings` from the usage chunk we strip can be folded into it. */
  private held: Buffer | null = null;
  private readonly thinkClose = new ThinkCloseStripper();

  constructor(
    private readonly kind: GenerationKind,
    private readonly usage: GenerationUsage,
    private readonly rewrite: (text: string) => string,
    private readonly stripUsageChunk: boolean,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Returns the bytes to send for this event (possibly none, possibly a held event first). */
  process(raw: Buffer): Buffer[] {
    const { event, data } = parseSseEvent(raw);
    if (data === null || data === '[DONE]') return this.release(raw);
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return this.release(raw);
    }
    if (!isRecord(json)) return this.release(raw);

    if (carriesOutput(this.kind, event, json)) {
      this.outputEvents += 1;
      this.firstOutputAt ??= this.clock();
    }
    this.observe(event, json);

    const text = raw.toString('utf8');
    let out: Buffer;
    // Anthropic streams: the two events that carry ids are re-serialized; every other event passes untouched.
    const reshaped =
      this.kind === 'messages' &&
      ((json.type === 'message_start' && shapeAnthropicMessage(json.message)) || (json.type === 'content_block_start' && shapeAnthropicBlock(json.content_block)));
    const stripped = this.kind === 'chat' && this.thinkClose.apply(json);
    const scrubbed = scrubCacheInfo(json);
    if (reshaped || scrubbed || stripped) out = Buffer.from(this.rewrite(sseEvent(json, event ?? undefined)));
    else {
      const rewritten = this.rewrite(text);
      out = rewritten === text ? raw : Buffer.from(rewritten);
    }

    if (this.stripUsageChunk && (this.kind === 'chat' || this.kind === 'completions')) {
      const choices = Array.isArray(json.choices) ? json.choices : null;
      if (choices && choices.length === 0 && json.usage !== undefined) {
        // The usage chunk exists only because we asked for it. Drop it, keeping `timings` the way llama-server
        // reports them when usage is not requested: on the final chunk.
        const held = this.held;
        this.held = null;
        if (!held) return [];
        return [json.timings === undefined ? held : appendField(held, 'timings', json.timings)];
      }
      if (choices && choices.length > 0 && json.usage !== undefined) {
        // llama-server folds usage into the last chunk of /v1/completions streams; remove just that field.
        const { usage: _unrequested, ...rest } = json;
        return this.release(Buffer.from(this.rewrite(`data: ${JSON.stringify(rest)}\n\n`)));
      }
      const first = choices?.[0] as unknown;
      if (isRecord(first) && first.finish_reason != null && json.timings === undefined) {
        const before = this.release(null);
        this.held = out;
        return before;
      }
    }
    return this.release(out);
  }

  /** Bytes still held when the stream ends. */
  flush(): Buffer[] {
    return this.release(null);
  }

  private release(next: Buffer | null): Buffer[] {
    const out: Buffer[] = [];
    if (this.held) out.push(this.held);
    this.held = null;
    if (next) out.push(next);
    return out;
  }

  private observe(event: string | null, json: Record<string, unknown>): void {
    const usage = this.usage;
    if (this.kind === 'messages') {
      const type = typeof json.type === 'string' ? json.type : event;
      if (type === 'message_start') this.messageStarted = true;
      if (type === 'message_start' && isRecord(json.message)) applyAnthropicUsage(usage, json.message.usage);
      if (type === 'message_delta') {
        applyAnthropicUsage(usage, json.usage);
        if (isRecord(json.delta) && typeof json.delta.stop_reason === 'string') usage.finishReason = json.delta.stop_reason;
      }
      return;
    }
    if (this.kind === 'responses') {
      const type = typeof json.type === 'string' ? json.type : event;
      if ((type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') && isRecord(json.response)) {
        applyResponsesUsage(usage, json.response.usage);
        usage.finishReason = typeof json.response.status === 'string' ? json.response.status : usage.finishReason;
        applyTimings(usage, json.timings);
      }
      return;
    }
    if (json.usage !== undefined && json.usage !== null) applyOpenAiUsage(usage, json.usage);
    applyTimings(usage, json.timings);
    const first = Array.isArray(json.choices) ? (json.choices[0] as unknown) : null;
    if (isRecord(first) && typeof first.finish_reason === 'string') usage.finishReason = first.finish_reason;
  }
}

/** Add one top-level field to the JSON object of a `data:` event without re-serializing the rest. */
function appendField(event: Buffer, name: string, value: unknown): Buffer {
  const text = event.toString('utf8');
  const close = text.lastIndexOf('}');
  if (close < 0) return event;
  return Buffer.from(`${text.slice(0, close)},${JSON.stringify(name)}:${JSON.stringify(value)}${text.slice(close)}`);
}

/**
 * The keep-alive event of an Anthropic stream, byte for byte as the Anthropic API sends it. Its SDKs drop it before
 * any event handling, so it may appear anywhere between two events, also before `message_start`.
 */
export const ANTHROPIC_PING = 'event: ping\ndata: {"type": "ping"}\n\n';

/** How an error is reported inside a stream that has already started (status 200 is long gone). */
export function streamError(kind: GenerationKind, error: ApiError, requestId?: string | null): string {
  if (kind === 'messages') return sseEvent(errorBody('anthropic', error, requestId), 'error');
  if (kind === 'responses') {
    return sseEvent({ type: 'error', code: error.code, message: error.message, param: null, sequence_number: 0 }, 'error');
  }
  return `${sseEvent(errorBody('openai', error))}data: [DONE]\n\n`;
}

/** Turn an upstream error response into an ApiError in our terms. */
export function upstreamError(status: number, bodyText: string): ApiError {
  let message = bodyText.slice(0, 2000) || `upstream returned HTTP ${status}`;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed)) {
      const inner = isRecord(parsed.error) ? parsed.error : parsed;
      if (typeof inner.message === 'string') message = inner.message;
    }
  } catch {
    // Not JSON: keep the text.
  }
  if (status === 501) return new ApiError(501, 'not_implemented', message);
  if (status === 404) return new ApiError(404, 'not_found', message);
  if (status === 413) return new ApiError(413, 'payload_too_large', message);
  // llama-server: "the request exceeds the available context size". Say so in the OpenAI code clients look for.
  if (status >= 400 && status < 500 && /exceed[s]? (the )?(available )?context|context (size|length)/i.test(message)) {
    return new ApiError(400, 'context_length_exceeded', message);
  }
  // A unified KV cache that the busy slots together outgrew (measured: llama-server answers 500 "Context size has been
  // exceeded"). Not the client's fault and gone once other requests finish: a retryable 503.
  if (status >= 500 && /context size has been exceeded/i.test(message)) {
    return new ApiError(503, 'model_unavailable', `the model's shared context cache is full right now (${message}); retry shortly`, { retryAfterS: 5 });
  }
  if (status >= 400 && status < 500) return new ApiError(400, 'invalid_request', message);
  if (status === 503) return new ApiError(503, 'model_unavailable', message, { retryAfterS: 5 });
  return new ApiError(502, 'upstream_error', message);
}
