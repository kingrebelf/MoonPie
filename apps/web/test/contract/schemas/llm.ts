/**
 * Zod mirrors of the LLM wire shapes in `src/api/openai.ts`. Moon-Pie's own additions (`/v1/models`, decisions, web
 * tools) are strict and tied to their types with `mirror`, so a mock answer with an extra or missing field fails.
 * The OpenAI and Anthropic shapes are passed through from llama-server, which adds fields of its own
 * (`system_fingerprint`, `logprobs`, ...): those schemas name what the UI reads and let the rest through, so the
 * same schema checks the mock and a real server.
 */
import { z } from 'zod';
import type { DecideResult, LlmModelInfo, LlmModelList, TokenCount, WebFetchResult, WebSearchResult } from '../../../src/api/openai';
import { mirror } from '../harness';

export const LlmModelInfoSchema = mirror<LlmModelInfo>()(
  z.strictObject({
    id: z.string().min(1),
    object: z.literal('model'),
    created: z.number(),
    owned_by: z.string(),
    aliases: z.array(z.string()),
    label: z.string(),
    engine: z.enum(['llama.cpp', 'ninfer', 'external', 'frontier-cli']).optional(),
    frontier: z.strictObject({
      provider: z.string(),
      group: z.string().optional(),
      model: z.string().nullable().optional(),
      model_label: z.string().optional(),
      description: z.string().optional(),
      version: z.string().nullable().optional(),
      policy: z.string().nullable().optional(),
    }).optional(),
    context_length: z.number().int().positive(),
    max_context_length: z.number().int().positive().optional(),
    capabilities: z.strictObject({ chat: z.boolean(), embeddings: z.boolean(), vision: z.boolean() }),
  }),
);
export const LlmModelListSchema = mirror<LlmModelList>()(z.strictObject({ object: z.literal('list'), data: z.array(LlmModelInfoSchema) }));

/** `{"error": {"message", "type", "param", "code"}}`: the OpenAI error shape of the router. */
export const OpenAiErrorSchema = z.strictObject({ error: z.strictObject({ message: z.string().min(1), type: z.string().min(1), param: z.string().nullable(), code: z.string().min(1) }) });
/** `{"type": "error", "error": {"type", "message"}}`. */
export const AnthropicErrorSchema = z.strictObject({ type: z.literal('error'), error: z.strictObject({ type: z.string().min(1), message: z.string().min(1) }) });
/** `{"error": {"code", "message"}}`: the Moon-Pie shape (`/api/*`, generator and tool routes). */
export const MoonPieErrorSchema = z.strictObject({ error: z.strictObject({ code: z.string().min(1), message: z.string().min(1), param: z.string().optional() }) });

export const UsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
  prompt_tokens_details: z.object({ cached_tokens: z.number().int().nonnegative().optional() }).optional(),
});
export const TimingsSchema = z.object({
  cache_n: z.number().nonnegative(),
  prompt_n: z.number().nonnegative(),
  prompt_per_second: z.number().nonnegative(),
  predicted_n: z.number().nonnegative(),
  predicted_per_second: z.number().nonnegative(),
});
const finish = z.enum(['stop', 'length', 'tool_calls', 'content_filter', 'cancel']).nullable();

export const ChatCompletionSchema = z.object({
  id: z.string().min(1),
  object: z.literal('chat.completion'),
  created: z.number(),
  model: z.string().min(1),
  choices: z.array(z.object({ index: z.number(), finish_reason: finish, message: z.object({ role: z.literal('assistant'), content: z.string().nullable(), reasoning_content: z.string().optional() }) })).min(1),
  usage: UsageSchema,
  timings: TimingsSchema.optional(),
});

export const ChatChunkSchema = z.object({
  id: z.string().min(1),
  object: z.literal('chat.completion.chunk'),
  created: z.number(),
  model: z.string().min(1),
  choices: z.array(
    z.object({
      index: z.number(),
      finish_reason: finish,
      delta: z.object({
        role: z.literal('assistant').optional(),
        content: z.string().nullable().optional(),
        reasoning_content: z.string().nullable().optional(),
        tool_calls: z.array(z.object({ index: z.number(), id: z.string().optional(), type: z.literal('function').optional(), function: z.object({ name: z.string().optional(), arguments: z.string().optional() }).optional() })).optional(),
      }),
    }),
  ),
  usage: UsageSchema.nullable().optional(),
  timings: TimingsSchema.optional(),
});

export const CompletionSchema = z.object({
  id: z.string().min(1),
  object: z.literal('text_completion'),
  created: z.number(),
  model: z.string().min(1),
  choices: z.array(z.object({ index: z.number(), text: z.string(), finish_reason: finish })).min(1),
  usage: UsageSchema,
});

export const ResponsesResultSchema = z.object({
  id: z.string().min(1),
  object: z.literal('response'),
  created_at: z.number(),
  model: z.string().min(1),
  status: z.enum(['completed', 'incomplete', 'failed']),
  output: z.array(z.object({ id: z.string(), type: z.enum(['message', 'reasoning']), content: z.array(z.object({ type: z.enum(['output_text', 'reasoning_text']), text: z.string() })) })).min(1),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number(), total_tokens: z.number() }),
});

export const AnthropicMessageSchema = z.object({
  id: z.string().min(1),
  type: z.literal('message'),
  role: z.literal('assistant'),
  model: z.string().min(1),
  content: z.array(z.discriminatedUnion('type', [z.object({ type: z.literal('text'), text: z.string() }), z.object({ type: z.literal('thinking'), thinking: z.string() }), z.object({ type: z.literal('tool_use'), id: z.string(), name: z.string(), input: z.record(z.string(), z.unknown()) })])).min(1),
  stop_reason: z.enum(['end_turn', 'max_tokens', 'tool_use', 'stop_sequence']),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number(), cache_read_input_tokens: z.number().optional() }),
});

export const TokenCountSchema = mirror<TokenCount>()(z.strictObject({ input_tokens: z.number().int().nonnegative() }));

const probabilities = z.record(z.string(), z.number().min(0).max(1));
export const DecideResultSchema = mirror<DecideResult>()(
  z.strictObject({
    model: z.string().min(1),
    answers: z.record(
      z.string(),
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('choice'), choice: z.string(), probabilities, confidence: z.number().min(0).max(1) }),
        z.strictObject({ type: z.literal('score'), score: z.number().int().min(1), legend: z.array(z.string()), probabilities, confidence: z.number().min(0).max(1) }),
        z.strictObject({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
      ]),
    ),
    usage: z.strictObject({ input_tokens: z.number().int().nonnegative(), output_tokens: z.number().int().nonnegative() }),
  }),
);

export const WebSearchResultSchema = mirror<WebSearchResult>()(
  z.strictObject({ query: z.string(), provider: z.string().min(1), results: z.array(z.strictObject({ title: z.string(), url: z.string().url(), snippet: z.string() })) }),
);
export const WebFetchResultSchema = mirror<WebFetchResult>()(z.strictObject({ url: z.string(), status: z.number().int(), content_type: z.string(), truncated: z.boolean(), text: z.string() }));
