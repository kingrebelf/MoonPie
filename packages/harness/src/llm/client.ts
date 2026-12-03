import { createParser, type EventSourceMessage } from 'eventsource-parser';
import type { ChatMessage, ContentPart, ToolCall, Usage } from '../types.js';
import { emptyUsage } from '../types.js';
import { AbortError, Semaphore, errorMessage, isAbortError, reasonText, sleep } from '../util/async.js';
import { newId } from '../util/ids.js';
import { estimateTokens } from '../util/truncate.js';
import { StreamTagFilter } from './toolcall-text.js';

export interface LlmRetryConfig {
  /** Retries after the first attempt. Default 4. */
  maxRetries?: number;
  /** Default 500 ms. */
  baseDelayMs?: number;
  /** Default 30 s. Also caps Retry-After. */
  maxDelayMs?: number;
}

export interface LlmConfig {
  /** Base URL including `/v1`, e.g. `http://127.0.0.1:8080/v1`. */
  baseUrl: string;
  apiKey?: string;
  model: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  /** Extra fields merged into the request body (top_k, repeat_penalty, ...). */
  extraBody?: Record<string, unknown>;
  headers?: Record<string, string>;
  retry?: LlmRetryConfig;
  /** Abort the request if no bytes arrive for this long. Default 300 s. 0 disables. */
  idleTimeoutMs?: number;
  /** Limit on simultaneous requests through this client. Unlimited by default. */
  maxConcurrentRequests?: number;
  /** Whether image parts may be sent. Default true. */
  supportsImages?: boolean;
  /** Send `parallel_tool_calls: true`. Default true. */
  parallelToolCalls?: boolean;
  /** Injectable fetch (tests, proxies). */
  fetch?: typeof fetch;
}

export interface LlmToolSpec {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'queue_position'; position: number; source: 'server' | 'client' }
  | { type: 'retry'; attempt: number; delayMs: number; reason: string };

export interface LlmRequest {
  messages: ChatMessage[];
  tools?: LlmToolSpec[];
  toolChoice?: 'auto' | 'none' | 'required';
  signal?: AbortSignal;
  onEvent?: (event: LlmStreamEvent) => void;
  /** Per-request overrides. */
  maxTokens?: number;
  temperature?: number;
  extraBody?: Record<string, unknown>;
}

export interface LlmResponse {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  /** True when tool calls were recovered from text markup rather than the structured field. */
  toolCallsFromText: boolean;
  finishReason: string | null;
  usage: Usage;
  /** True when the server did not report usage and it was estimated. */
  usageEstimated: boolean;
}

export type LlmErrorCode = 'http' | 'network' | 'timeout' | 'context_overflow' | 'stream' | 'aborted' | 'bad_response';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly status?: number;
  readonly retryable: boolean;
  readonly body?: string;
  /** Partial output received before the failure, if any. */
  partial?: { content: string; reasoning: string };
  constructor(message: string, opts: { code: LlmErrorCode; status?: number; retryable?: boolean; body?: string }) {
    super(message);
    this.name = 'LlmError';
    this.code = opts.code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
    this.body = opts.body;
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

export class LlmClient {
  readonly config: LlmConfig;
  private readonly semaphore?: Semaphore;
  private readonly fetchImpl: typeof fetch;

  constructor(config: LlmConfig) {
    this.config = { ...config, baseUrl: config.baseUrl.replace(/\/+$/, '') };
    this.fetchImpl = config.fetch ?? globalThis.fetch.bind(globalThis);
    if (config.maxConcurrentRequests && config.maxConcurrentRequests > 0) {
      this.semaphore = new Semaphore(config.maxConcurrentRequests);
    }
  }

  get model(): string {
    return this.config.model;
  }

  /** Run a streaming chat completion and return the assembled response. */
  async stream(req: LlmRequest): Promise<LlmResponse> {
    const signal = req.signal;
    if (signal?.aborted) throw new LlmError(reasonText(signal), { code: 'aborted' });
    let release: (() => void) | undefined;
    if (this.semaphore) {
      try {
        release = await this.semaphore.acquire(signal, (position) => req.onEvent?.({ type: 'queue_position', position, source: 'client' }));
      } catch (err) {
        if (isAbortError(err)) throw new LlmError(errorMessage(err), { code: 'aborted' });
        throw err;
      }
    }
    try {
      return await this.streamWithRetry(req);
    } finally {
      release?.();
    }
  }

  /** Convenience: one-shot completion without tools; returns the text. */
  async complete(messages: ChatMessage[], opts: { signal?: AbortSignal; maxTokens?: number; temperature?: number } = {}): Promise<LlmResponse> {
    return this.stream({ messages, ...opts });
  }

  private async streamWithRetry(req: LlmRequest): Promise<LlmResponse> {
    const maxRetries = this.config.retry?.maxRetries ?? 4;
    const baseDelay = this.config.retry?.baseDelayMs ?? 500;
    const maxDelay = this.config.retry?.maxDelayMs ?? 30_000;
    let attempt = 0;
    for (;;) {
      const state = { emitted: false };
      try {
        return await this.attempt(req, state);
      } catch (err) {
        if (req.signal?.aborted || isAbortError(err)) {
          const e = new LlmError(req.signal ? reasonText(req.signal) : 'Aborted', { code: 'aborted' });
          if (err instanceof LlmError && err.partial) e.partial = err.partial;
          throw e;
        }
        const llmErr = err instanceof LlmError ? err : new LlmError(errorMessage(err), { code: 'network', retryable: true });
        // Never replay after output was shown: the caller already saw deltas.
        if (!llmErr.retryable || state.emitted || attempt >= maxRetries) throw llmErr;
        attempt++;
        const retryAfter = (llmErr as LlmError & { retryAfterMs?: number }).retryAfterMs;
        const backoff = Math.min(maxDelay, baseDelay * 2 ** (attempt - 1));
        const jittered = Math.round(backoff * (0.75 + Math.random() * 0.5));
        const delayMs = retryAfter !== undefined ? Math.min(maxDelay, retryAfter) : jittered;
        req.onEvent?.({ type: 'retry', attempt, delayMs, reason: llmErr.message });
        try {
          await sleep(delayMs, req.signal);
        } catch {
          throw new LlmError(req.signal ? reasonText(req.signal) : 'Aborted', { code: 'aborted' });
        }
      }
    }
  }

  private buildBody(req: LlmRequest): Record<string, unknown> {
    const c = this.config;
    const body: Record<string, unknown> = {
      model: c.model,
      messages: toWireMessages(req.messages, { supportsImages: c.supportsImages !== false }),
      stream: true,
      stream_options: { include_usage: true },
    };
    const temperature = req.temperature ?? c.temperature;
    if (temperature !== undefined) body.temperature = temperature;
    if (c.topP !== undefined) body.top_p = c.topP;
    const maxTokens = req.maxTokens ?? c.maxTokens;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools;
      body.tool_choice = req.toolChoice ?? 'auto';
      if (c.parallelToolCalls !== false) body.parallel_tool_calls = true;
    }
    Object.assign(body, c.extraBody ?? {}, req.extraBody ?? {});
    return body;
  }

  private async attempt(req: LlmRequest, state: { emitted: boolean }): Promise<LlmResponse> {
    const idleMs = this.config.idleTimeoutMs ?? 300_000;
    const controller = new AbortController();
    let idleTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const armIdle = () => {
      if (!idleMs) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, idleMs);
    };
    const onOuterAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onOuterAbort, { once: true });

    const content = { text: '', reasoning: '' };
    const filter = new StreamTagFilter();
    const calls = new Map<number, { id: string; name: string; args: string }>();
    let finishReason: string | null = null;
    let usage: Usage | null = null;
    let streamError: LlmError | null = null;
    let sawDone = false;

    const emit = (event: LlmStreamEvent) => {
      if (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'tool_call_delta') state.emitted = true;
      req.onEvent?.(event);
    };

    const handleData = (data: string) => {
      if (data === '[DONE]') {
        sawDone = true;
        return;
      }
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        return; // ignore keep-alive junk
      }
      if (chunk?.error) {
        const msg = typeof chunk.error === 'string' ? chunk.error : (chunk.error.message ?? JSON.stringify(chunk.error));
        streamError = new LlmError(`Server error in stream: ${msg}`, {
          code: isContextOverflow(msg) ? 'context_overflow' : 'stream',
          retryable: !isContextOverflow(msg),
        });
        return;
      }
      if (chunk?.usage) usage = parseUsage(chunk.usage, chunk.timings);
      const pos = chunk?.queue_position ?? chunk?.moonpie?.queue_position;
      if (typeof pos === 'number') emit({ type: 'queue_position', position: pos, source: 'server' });
      const choice = chunk?.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta ?? choice.message;
      if (!delta) return;
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (typeof reasoning === 'string' && reasoning) {
        content.reasoning += reasoning;
        emit({ type: 'thinking_delta', text: reasoning });
      }
      if (typeof delta.content === 'string' && delta.content) {
        const out = filter.push(delta.content);
        if (out.thinking) {
          content.reasoning += out.thinking;
          emit({ type: 'thinking_delta', text: out.thinking });
        }
        if (out.text) {
          content.text += out.text;
          emit({ type: 'text_delta', text: out.text });
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const index = typeof tc.index === 'number' ? tc.index : calls.size;
          let entry = calls.get(index);
          if (!entry) {
            entry = { id: '', name: '', args: '' };
            calls.set(index, entry);
          }
          if (typeof tc.id === 'string' && tc.id) entry.id = tc.id;
          const fn = tc.function ?? {};
          if (typeof fn.name === 'string' && fn.name) entry.name += entry.name === fn.name ? '' : fn.name;
          let argsDelta: string | undefined;
          if (typeof fn.arguments === 'string') argsDelta = fn.arguments;
          else if (fn.arguments && typeof fn.arguments === 'object') argsDelta = JSON.stringify(fn.arguments);
          if (argsDelta) entry.args += argsDelta;
          emit({ type: 'tool_call_delta', index, id: tc.id || undefined, name: fn.name || undefined, argumentsDelta: argsDelta });
        }
      }
    };

    const parser = createParser({
      onEvent: (ev: EventSourceMessage) => {
        if (ev.event === 'queue' || ev.event === 'moonpie.queue' || ev.event === 'queue_position') {
          const pos = parseQueuePosition(ev.data);
          if (pos !== null) emit({ type: 'queue_position', position: pos, source: 'server' });
          return;
        }
        if (ev.event === 'error') {
          streamError = new LlmError(`Server error in stream: ${ev.data}`, { code: 'stream', retryable: true });
          return;
        }
        handleData(ev.data);
      },
      onComment: (comment: string) => {
        const pos = parseQueuePosition(comment);
        if (pos !== null) emit({ type: 'queue_position', position: pos, source: 'server' });
      },
    });

    const withPartial = (err: LlmError): LlmError => {
      if (content.text || content.reasoning) err.partial = { content: content.text, reasoning: content.reasoning };
      return err;
    };

    try {
      armIdle();
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
        ...(this.config.headers ?? {}),
      };
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(this.buildBody(req)),
          signal: controller.signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw new AbortError(reasonText(req.signal));
        if (timedOut) throw new LlmError(`No response from the model server for ${idleMs} ms`, { code: 'timeout', retryable: true });
        throw new LlmError(`Network error calling ${this.config.baseUrl}: ${describeNetworkError(err)}`, { code: 'network', retryable: true });
      }

      const headerPos = res.headers.get('x-moonpie-queue-position');
      if (headerPos && /^\d+$/.test(headerPos.trim())) {
        req.onEvent?.({ type: 'queue_position', position: Number(headerPos.trim()), source: 'server' });
      }

      if (!res.ok) {
        let bodyText = '';
        try {
          bodyText = await res.text();
        } catch {
          // ignore
        }
        const detail = extractErrorMessage(bodyText) || res.statusText || 'request failed';
        const overflow = res.status === 400 && isContextOverflow(detail);
        const err = new LlmError(`Model server returned ${res.status}: ${detail}`, {
          code: overflow ? 'context_overflow' : 'http',
          status: res.status,
          retryable: RETRYABLE_STATUS.has(res.status),
          body: bodyText.slice(0, 2000),
        }) as LlmError & { retryAfterMs?: number };
        const ra = parseRetryAfter(res.headers.get('retry-after'));
        if (ra !== null) err.retryAfterMs = ra;
        throw err;
      }
      if (!res.body) throw new LlmError('Model server returned an empty body', { code: 'bad_response', retryable: true });

      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        // Server ignored `stream: true`; accept a plain completion object.
        const json = JSON.parse(await res.text());
        if (json?.error) throw new LlmError(`Server error: ${json.error.message ?? JSON.stringify(json.error)}`, { code: 'http', retryable: false });
        handleData(JSON.stringify(json));
        sawDone = true;
      } else {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            armIdle();
            parser.feed(decoder.decode(value, { stream: true }));
            if (streamError) break;
          }
        } catch (err) {
          if (req.signal?.aborted) throw new AbortError(reasonText(req.signal));
          if (timedOut) throw new LlmError(`Model server stopped sending data for ${idleMs} ms`, { code: 'timeout', retryable: true });
          throw new LlmError(`Connection lost while streaming: ${describeNetworkError(err)}`, { code: 'network', retryable: true });
        } finally {
          reader.cancel().catch(() => {});
        }
      }

      if (req.signal?.aborted) throw new AbortError(reasonText(req.signal));
      if (streamError) throw streamError;

      const flushed = filter.flush();
      if (flushed.thinking) content.reasoning += flushed.thinking;
      if (flushed.text) {
        content.text += flushed.text;
        emit({ type: 'text_delta', text: flushed.text });
      }

      const toolCalls: ToolCall[] = [...calls.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, c]) => c)
        .filter((c) => c.name)
        .map((c) => ({ id: c.id || newId('call'), type: 'function' as const, function: { name: c.name, arguments: c.args } }));

      let toolCallsFromText = false;
      if (toolCalls.length === 0 && flushed.calls.length > 0) {
        toolCallsFromText = true;
        content.text = content.text.trimEnd();
        for (const c of flushed.calls) {
          toolCalls.push({ id: newId('call'), type: 'function', function: { name: c.name, arguments: c.arguments } });
        }
      }

      if (!sawDone && finishReason === null && !content.text && !content.reasoning && toolCalls.length === 0) {
        throw new LlmError('Stream ended without any content', { code: 'bad_response', retryable: true });
      }
      if (toolCalls.length > 0 && (finishReason === null || finishReason === 'stop')) finishReason = 'tool_calls';

      const usageEstimated = usage === null;
      const finalUsage: Usage =
        usage ??
        (() => {
          const promptTokens = estimateTokens(JSON.stringify(req.messages));
          const completionTokens = estimateTokens(content.text + content.reasoning + toolCalls.map((t) => t.function.arguments).join(''));
          return { ...emptyUsage(), promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, requests: 1 };
        })();

      return {
        content: content.text.trim() === '' ? '' : content.text,
        reasoning: content.reasoning,
        toolCalls,
        toolCallsFromText,
        finishReason,
        usage: finalUsage,
        usageEstimated,
      };
    } catch (err) {
      if (err instanceof LlmError) throw withPartial(err);
      if (isAbortError(err)) {
        const e = new LlmError(errorMessage(err), { code: 'aborted' });
        // Include any text that was held back by the tag filter.
        const flushed = filter.flush();
        content.text += flushed.text;
        throw withPartial(e);
      }
      throw err;
    } finally {
      clearTimeout(idleTimer);
      req.signal?.removeEventListener('abort', onOuterAbort);
      controller.abort();
    }
  }
}

function parseUsage(u: any, timings?: any): Usage {
  const promptTokens = Number(u.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(u.completion_tokens ?? 0) || 0;
  const cachedTokens = Number(u.prompt_tokens_details?.cached_tokens ?? timings?.cache_n ?? 0) || 0;
  return {
    promptTokens,
    completionTokens,
    cachedTokens,
    totalTokens: Number(u.total_tokens ?? promptTokens + completionTokens) || promptTokens + completionTokens,
    requests: 1,
  };
}

export function parseQueuePosition(text: string): number | null {
  const t = text.trim();
  if (!t) return null;
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      const p = j.position ?? j.queue_position ?? j.queuePosition;
      return typeof p === 'number' && p >= 0 ? p : null;
    } catch {
      return null;
    }
  }
  const m = /queue[\s_-]*(?:position)?\s*[:=]?\s*(\d+)/i.exec(t);
  return m ? Number(m[1]) : null;
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return null;
}

function isContextOverflow(message: string): boolean {
  return /context (size|length|window)|exceed[s]?[ _](the )?(available )?context|exceed_context_size|too many tokens|maximum context|prompt is too long|n_ctx/i.test(message);
}

function extractErrorMessage(body: string): string {
  if (!body) return '';
  try {
    const j = JSON.parse(body);
    if (typeof j?.error === 'string') return j.error;
    if (j?.error?.message) return String(j.error.message);
    if (j?.message) return String(j.message);
  } catch {
    // not JSON
  }
  return body.slice(0, 500);
}

function describeNetworkError(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  const cause = e?.cause;
  if (cause?.code) return `${cause.code}${cause.message ? ` (${cause.message})` : ''}`;
  return e?.message ?? String(err);
}

/**
 * Convert harness messages to the wire format: strips harness metadata, turns
 * tool-produced images into a follow-up user message (tool messages must be
 * plain text for most OpenAI-compatible servers) and drops reasoning.
 */
export function toWireMessages(messages: ChatMessage[], opts: { supportsImages: boolean }): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let pendingImages: { name: string; url: string }[] = [];
  const flushImages = () => {
    if (pendingImages.length === 0) return;
    const parts: ContentPart[] = [{ type: 'text', text: `[Image output of the tool call${pendingImages.length > 1 ? 's' : ''} above: ${pendingImages.map((p) => p.name).join(', ')}]` }];
    for (const img of pendingImages) parts.push({ type: 'image_url', image_url: { url: img.url } });
    out.push({ role: 'user', content: parts });
    pendingImages = [];
  };
  for (const m of messages) {
    if (m.role !== 'tool') flushImages();
    switch (m.role) {
      case 'system':
        out.push({ role: 'system', content: m.content });
        break;
      case 'user': {
        if (typeof m.content === 'string') {
          out.push({ role: 'user', content: m.content });
        } else if (opts.supportsImages) {
          out.push({ role: 'user', content: m.content });
        } else {
          out.push({ role: 'user', content: m.content.map((p) => (p.type === 'text' ? p.text : '[image omitted: model has no vision support]')).join('\n') });
        }
        break;
      }
      case 'assistant': {
        const msg: Record<string, unknown> = { role: 'assistant', content: m.content ?? '' };
        if (m.tool_calls && m.tool_calls.length > 0) {
          msg.tool_calls = m.tool_calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.function.name, arguments: tc.function.arguments || '{}' } }));
        }
        out.push(msg);
        break;
      }
      case 'tool': {
        let text = m.content;
        if (m.images && m.images.length > 0) {
          if (opts.supportsImages) {
            for (const img of m.images) pendingImages.push({ name: m.name ?? 'tool', url: `data:${img.mimeType};base64,${img.data}` });
          } else {
            text += `\n[${m.images.length} image(s) omitted: model has no vision support]`;
          }
        }
        out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: text === '' ? '(no output)' : text });
        break;
      }
    }
  }
  flushImages();
  return out;
}
