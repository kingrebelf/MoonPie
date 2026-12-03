/** LLM routes (`/v1/*`): models, chat, completions, the Anthropic and Responses dialects, decisions, batches, web tools. */
import type { ActiveModel, Batch, BatchCreate, BatchResult, DecisionsRequest, DecisionsResponse, DecisionsStatus, Health } from '@moonpie/shared';
import { ApiError, readMeta, request, requestRaw } from '../http';
import type { RequestOptions } from '../http';
import { parseSSE } from '../sse';
import { finishChatStream, mapChatSse, newChatStreamState } from '../chat-stream';
import type * as T from '../openai';
import { ROUTES, get, path, post, shared, sig } from './core';
import type { CallOptions } from './core';

function llmOpts(o: T.ChatRequestOptions | undefined, dialect: 'openai' | 'anthropic'): RequestOptions {
  const r: RequestOptions = { dialect };
  if (o?.signal) r.signal = o.signal;
  if (o?.priority) r.priority = o.priority;
  if (o?.incognito !== undefined) r.incognito = o.incognito;
  return r;
}

export const models = {
  /** Models this credential may use. Needs the `llm` scope (a viewer gets 403). */
  list: async (o?: CallOptions): Promise<T.LlmModelInfo[]> => (await request<T.LlmModelList>('GET', ROUTES.models, { ...sig(o), dialect: 'openai' })).data,
  get: (id: string, o?: CallOptions) => request<T.LlmModelInfo>('GET', path(ROUTES.model, { id }), { ...sig(o), dialect: 'openai' }),
  active: (o?: CallOptions) => get<ActiveModel>(ROUTES.activeModel, o),
  health: (o?: CallOptions) => get<Health>(ROUTES.health, o),
};

export const chat = {
  /**
   * Streamed chat completion. While the request waits for a slot the server sends `: queue N` comments, surfaced as
   * `{type:'queue'}` events; the position at admission is the `X-MoonPie-Queue-Position` header. Aborting the signal
   * cancels the request on the server and frees its slot.
   */
  async *stream(req: T.ChatRequest, o?: T.ChatRequestOptions): AsyncGenerator<T.ChatStreamEvent, void, void> {
    const body: T.ChatRequest = { ...req, stream: true, stream_options: { include_usage: true, ...req.stream_options } };
    const res = await requestRaw('POST', ROUTES.chatCompletions, { ...llmOpts(o, 'openai'), body, headers: { Accept: 'text/event-stream' } });
    if (!res.body) throw new ApiError({ status: res.status, code: 'bad_response', message: 'The server sent no stream.' });
    // Position at admission: 0 means a slot was bound at once.
    const admitted = readMeta(res.headers).queuePosition;
    if (admitted !== null) yield { type: 'queue', position: admitted };
    const state = newChatStreamState();
    for await (const msg of parseSSE(res.body, o?.signal)) {
      for (const ev of mapChatSse(msg, state)) yield ev;
      if (state.done) return;
    }
    for (const ev of finishChatStream(state)) yield ev;
  },
  complete: (req: T.ChatRequest, o?: T.ChatRequestOptions) =>
    request<T.ChatCompletion>('POST', ROUTES.chatCompletions, { ...llmOpts(o, 'openai'), body: { ...req, stream: false } }),
  completions: (req: T.CompletionRequest, o?: T.ChatRequestOptions) => request<T.Completion>('POST', ROUTES.completions, { ...llmOpts(o, 'openai'), body: req }),
  embeddings: (req: T.EmbeddingsRequest, o?: T.ChatRequestOptions) => request<T.Embeddings>('POST', ROUTES.embeddings, { ...llmOpts(o, 'openai'), body: req }),
  responses: (req: T.ResponsesRequest, o?: T.ChatRequestOptions) => request<T.ResponsesResult>('POST', ROUTES.responses, { ...llmOpts(o, 'openai'), body: req }),
  messages: (req: T.AnthropicMessagesRequest, o?: T.ChatRequestOptions) => request<T.AnthropicMessage>('POST', ROUTES.messages, { ...llmOpts(o, 'anthropic'), body: req }),
  countTokens: (req: Omit<T.AnthropicMessagesRequest, 'max_tokens'>, o?: T.ChatRequestOptions) =>
    request<T.TokenCount>('POST', ROUTES.messagesCountTokens, { ...llmOpts(o, 'anthropic'), body: req }),
  decide: (req: T.DecideRequest, o?: CallOptions) => post<T.DecideResult>(ROUTES.decide, req, o),
  systemone: (req: T.DecideRequest, o?: CallOptions) => post<T.DecideResult>(ROUTES.systemone, req, o),
  /** OpenJev (`POST /v1/decisions`, scope `decisions`): the answer and OpenJev's own time from `x-moonpie-decisions-ms`. */
  decisions: async (req: DecisionsRequest, o?: CallOptions): Promise<{ body: DecisionsResponse; serverMs: number | null }> => {
    const res = await requestRaw('POST', ROUTES.decisions, { ...sig(o), dialect: 'openai', body: req });
    return { body: (await res.json()) as DecisionsResponse, serverMs: Number(res.headers.get('x-moonpie-decisions-ms')) || null };
  },
  /** OpenJev's health, models and limits (`GET /v1/decisions/status`); `fresh` asks OpenJev again instead of the cached answer. */
  decisionsStatus: (o?: CallOptions & { fresh?: boolean }) =>
    request<DecisionsStatus & { url: string; enabled: boolean; queue: { active: number; waiting: number } }>('GET', ROUTES.decisionsStatus, { ...sig(o), dialect: 'openai', ...(o?.fresh ? { query: { fresh: 1 } } : {}) }),
  batches: {
    list: async (): Promise<Batch[]> => (await shared.batches.list()).data,
    create: (body: BatchCreate): Promise<Batch> => shared.batches.create(body),
    get: (id: string): Promise<Batch> => shared.batches.get(id),
    results: async (id: string): Promise<BatchResult[]> => (await shared.batches.results(id)).data,
    cancel: (id: string): Promise<Batch> => shared.batches.cancel(id),
  },
  webSearch: (req: T.WebSearchRequest, o?: CallOptions) => post<T.WebSearchResult>(ROUTES.webSearch, req, o),
  webFetch: (req: T.WebFetchRequest, o?: CallOptions) => post<T.WebFetchResult>(ROUTES.webFetch, req, o),
};
