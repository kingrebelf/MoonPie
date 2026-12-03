import { isRecord } from '../util/misc.js';

/** Token counts and speed of one generation, in Moon-Pie's terms. */
export interface GenerationUsage {
  /** Prompt tokens evaluated (not served from cache). */
  promptTokens: number;
  cachedTokens: number;
  outputTokens: number;
  tokensPerS: number | null;
  /** Prompt processing time reported by llama-server, when present. */
  promptMs: number | null;
  finishReason: string | null;
}

export function emptyUsage(): GenerationUsage {
  return { promptTokens: 0, cachedTokens: 0, outputTokens: 0, tokensPerS: null, promptMs: null, finishReason: null };
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * llama-server `timings` (`cache_n`, `prompt_n`, `predicted_n`, `predicted_per_second`, `prompt_ms`). They are more
 * exact than `usage` and are the only source of speed, so they win where both are present.
 */
export function applyTimings(usage: GenerationUsage, timings: unknown): void {
  if (!isRecord(timings)) return;
  const promptN = num(timings.prompt_n);
  const cacheN = num(timings.cache_n);
  const predictedN = num(timings.predicted_n);
  if (promptN !== null) usage.promptTokens = promptN;
  if (cacheN !== null) usage.cachedTokens = cacheN;
  if (predictedN !== null) usage.outputTokens = predictedN;
  usage.tokensPerS = num(timings.predicted_per_second) ?? usage.tokensPerS;
  usage.promptMs = num(timings.prompt_ms) ?? usage.promptMs;
}

/** OpenAI chat / completions `usage`: `prompt_tokens` includes the cached part. */
export function applyOpenAiUsage(usage: GenerationUsage, raw: unknown): void {
  if (!isRecord(raw)) return;
  const prompt = num(raw.prompt_tokens);
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {};
  const cached = num(details.cached_tokens) ?? 0;
  if (prompt !== null) {
    usage.cachedTokens = cached;
    usage.promptTokens = Math.max(0, prompt - cached);
  }
  usage.outputTokens = num(raw.completion_tokens) ?? usage.outputTokens;
}

/** Anthropic `usage`: `input_tokens` excludes `cache_read_input_tokens`. Stream events each carry a part of it. */
export function applyAnthropicUsage(usage: GenerationUsage, raw: unknown): void {
  if (!isRecord(raw)) return;
  usage.promptTokens = num(raw.input_tokens) ?? usage.promptTokens;
  usage.cachedTokens = num(raw.cache_read_input_tokens) ?? usage.cachedTokens;
  usage.outputTokens = num(raw.output_tokens) ?? usage.outputTokens;
}

/** OpenAI Responses `usage`: `input_tokens` includes the cached part. */
export function applyResponsesUsage(usage: GenerationUsage, raw: unknown): void {
  if (!isRecord(raw)) return;
  const input = num(raw.input_tokens);
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cached = num(details.cached_tokens) ?? 0;
  if (input !== null) {
    usage.cachedTokens = cached;
    usage.promptTokens = Math.max(0, input - cached);
  }
  usage.outputTokens = num(raw.output_tokens) ?? usage.outputTokens;
}
