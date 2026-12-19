/**
 * The OpenAI and Anthropic wire shapes the LLM routes speak. Moon-Pie's router passes these through to llama-server
 * (only `model` is rewritten), so they are the dialects' own shapes plus the few llama-server extras the UI reads
 * (`reasoning_content`, `timings`, sampler fields). They are not part of the Moon-Pie contract in `@moonpie/shared`.
 */
import type { PriorityClass } from '@moonpie/shared';

/** One entry of `GET /v1/models`: the OpenAI list shape plus what Moon-Pie adds (apps/server/src/llm/routes.ts). */
export interface LlmModelInfo {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  aliases: string[];
  /** Display name from `models.llm[].label`; may be empty. */
  label: string;
  /** What runs it: `llama.cpp`, `ninfer` or `external`. Older servers: absent. */
  engine?: 'llama.cpp' | 'ninfer' | 'external' | 'frontier-cli';
  /** A frontier CLI (docs/FRONTIER-CLIS.md): which one, and which of its own models this entry runs. */
  frontier?: {
    provider: string;
    /** The picker's heading: "Claude Code", "Codex", "Gemini (Antigravity)". */
    group?: string;
    /** The CLI's model name (`opus`, `gpt-6-luna`); null: whatever the CLI defaults to. */
    model?: string | null;
    model_label?: string;
    description?: string;
    version?: string | null;
    policy?: string | null;
  };
  /** Context tokens per slot. */
  context_length: number;
  /** The most one request may use (a unified KV cache lends it what idle slots are not using). Older servers: absent. */
  max_context_length?: number;
  capabilities: { chat: boolean; embeddings: boolean; vision: boolean };
}

export interface LlmModelList {
  object: 'list';
  data: LlmModelInfo[];
}

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  name?: string;
  reasoning_content?: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatTool {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  temperature?: number;
  top_p?: number;
  top_k?: number;
  /** llama-server sampler fields: the router passes them through untouched. */
  min_p?: number;
  repeat_penalty?: number;
  presence_penalty?: number;
  frequency_penalty?: number;
  max_tokens?: number;
  seed?: number;
  stop?: string | string[];
  /** `none` turns thinking off (the router also maps `off`, `minimal`, `disabled`, `false` to it). */
  reasoning_effort?: ReasoningEffort;
  tools?: ChatTool[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
}

export interface ChatRequestOptions {
  signal?: AbortSignal;
  /** Sent as `X-MoonPie-Priority`; cannot exceed the credential's class. */
  priority?: PriorityClass;
  /** Incognito session of the request (`RequestOptions.incognito`). */
  incognito?: string | null;
}

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'cancel' | null;

export interface ChatCompletion {
  id: string;
  object: 'chat.completion';
  created: number;
  model: string;
  choices: { index: number; message: ChatMessage; finish_reason: FinishReason }[];
  usage: Usage;
  /** llama-server adds its timings to complete answers too. */
  timings?: LlamaTimings;
}

/** One `data:` payload of a streamed chat completion. */
export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: {
    index: number;
    delta: {
      role?: ChatRole;
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: { index: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }[];
    };
    finish_reason: FinishReason;
  }[];
  usage?: Usage | null;
  timings?: LlamaTimings;
}

/** llama-server's `timings` object, sent with the last chunk of a stream (and on complete answers). */
export interface LlamaTimings {
  /** Prompt tokens served from the slot's cache. */
  cache_n?: number;
  /** Prompt tokens evaluated for this request. */
  prompt_n?: number;
  prompt_ms?: number;
  prompt_per_second?: number;
  /** Tokens generated (thinking included). */
  predicted_n?: number;
  predicted_ms?: number;
  predicted_per_second?: number;
}

/** What `api.chat.stream` yields. */
export type ChatStreamEvent =
  | { type: 'queue'; position: number }
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  /** `arguments` is everything received so far for this call; `delta` is the newest fragment. */
  | { type: 'tool_call'; index: number; id: string; name: string; arguments: string; delta: string }
  /**
   * `prompt_tokens` is the whole prompt (cached part included), `cached_tokens` the part served from the slot's cache.
   * `tokens_per_s` and `prompt_tokens_per_s` are the model's own rates (llama-server `timings`); null when the
   * upstream did not report them.
   */
  | { type: 'usage'; prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens: number; tokens_per_s: number | null; prompt_tokens_per_s: number | null }
  | { type: 'done'; finish_reason: FinishReason };

export interface CompletionRequest {
  model: string;
  prompt: string;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  seed?: number;
  stop?: string | string[];
}

export interface Completion {
  id: string;
  object: 'text_completion';
  created: number;
  model: string;
  choices: { index: number; text: string; finish_reason: FinishReason }[];
  usage: Usage;
}

export interface EmbeddingsRequest {
  model: string;
  input: string | string[];
}

export interface Embeddings {
  object: 'list';
  model: string;
  data: { object: 'embedding'; index: number; embedding: number[] }[];
  usage: { prompt_tokens: number; total_tokens: number };
}

/** OpenAI Responses API, reduced to what the UI uses. */
export interface ResponsesRequest {
  model: string;
  input: string | { role: ChatRole; content: string }[];
  instructions?: string;
  max_output_tokens?: number;
  temperature?: number;
  reasoning?: { effort?: ReasoningEffort };
}

export interface ResponsesOutputItem {
  id: string;
  type: 'message' | 'reasoning';
  role?: 'assistant';
  status: 'completed' | 'incomplete' | 'in_progress';
  content: { type: 'output_text' | 'reasoning_text'; text: string; annotations?: unknown[]; logprobs?: unknown[] }[];
}

/** The answer of `POST /v1/responses` as llama-server writes it (there is no top-level `output_text`: that is an SDK convenience). */
export interface ResponsesResult {
  id: string;
  object: 'response';
  created_at: number;
  completed_at?: number | null;
  model: string;
  status: 'completed' | 'incomplete' | 'failed';
  output: ResponsesOutputItem[];
  usage: { input_tokens: number; output_tokens: number; total_tokens: number; input_tokens_details?: { cached_tokens?: number } };
}

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

export interface AnthropicMessagesRequest {
  model: string;
  max_tokens: number;
  system?: string;
  messages: { role: 'user' | 'assistant'; content: string | AnthropicContentBlock[] }[];
  temperature?: number;
  thinking?: { type: 'enabled' | 'disabled'; budget_tokens?: number };
}

export interface AnthropicMessage {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence';
  stop_sequence?: string | null;
  /** `input_tokens` are the prompt tokens evaluated; the cached part is `cache_read_input_tokens`. */
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
}

export interface TokenCount {
  input_tokens: number;
}

/**
 * `POST /v1/decide` and `/v1/systemone` (the legacy Decisions API, `apps/server/src/llm/decide.ts`): typed questions
 * about a `state`, answered with probabilities in one constrained generation on the default model.
 */
export type DecideQuestion =
  /** Pick one: `criteria` maps each option to a description (or null). */
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  /** A level on a scale: `criteria` lists 2 to 10 levels, low to high. */
  | { type: 'score'; instructions: string; criteria: string[] }
  /** Yes or no: `criteria` may describe what `true` and `false` mean. */
  | { type: 'noul'; instructions: string; criteria?: { true?: string | null; false?: string | null } };

export interface DecideRequest {
  state: string | Record<string, unknown> | unknown[];
  questions: Record<string, DecideQuestion>;
  temperature?: number;
  top_p?: number;
  seed?: number;
}

export type DecideAnswer =
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: 'score'; score: number; legend: string[]; probabilities: Record<string, number>; confidence: number }
  /** `noul` is the probability that the answer is yes. */
  | { type: 'noul'; noul: number };

export interface DecideResult {
  model: string;
  answers: Record<string, DecideAnswer>;
  usage: { input_tokens: number; output_tokens: number };
}

/** `POST /v1/tools/web-search` (scope `agents`). `max_results` is 1 to 25, default 8. */
export interface WebSearchRequest {
  query: string;
  max_results?: number;
}

export interface WebSearchResult {
  query: string;
  /** Name of the search backend that answered. */
  provider: string;
  results: { title: string; url: string; snippet: string }[];
}

/** `POST /v1/tools/web-fetch` (scope `agents`). `format: "raw"` returns the body as received instead of readable text. */
export interface WebFetchRequest {
  url: string;
  max_bytes?: number;
  format?: 'text' | 'raw';
}

export interface WebFetchResult {
  url: string;
  status: number;
  content_type: string;
  truncated: boolean;
  text: string;
}
