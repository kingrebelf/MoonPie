/** Maps OpenAI chat-completions SSE messages to the typed events `api.chat.stream` yields. Pure, so it is easy to test. */
import { ApiError, parseApiError } from './http';
import { queuePositionFromComment } from './sse';
import type { SseMessage } from './sse';
import type { ChatCompletionChunk, ChatStreamEvent, FinishReason } from './types';

export interface ChatStreamState {
  finish_reason: FinishReason;
  done: boolean;
  startedAt: number | null;
  tools: Map<number, { id: string; name: string; arguments: string }>;
}

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function newChatStreamState(): ChatStreamState {
  return { finish_reason: null, done: false, startedAt: null, tools: new Map() };
}

/** Events for one SSE message. Throws `ApiError` when the stream carries an error object. */
export function mapChatSse(msg: SseMessage, state: ChatStreamState, now: () => number = Date.now): ChatStreamEvent[] {
  if (msg.comment !== null) {
    const position = queuePositionFromComment(msg.comment);
    return position === null ? [] : [{ type: 'queue', position }];
  }
  if (state.done) return [];
  const data = msg.data.trim();
  if (data === '') return [];
  if (data === '[DONE]') {
    state.done = true;
    return [{ type: 'done', finish_reason: state.finish_reason }];
  }
  let chunk: Partial<ChatCompletionChunk> & { error?: unknown };
  try {
    chunk = JSON.parse(data) as typeof chunk;
  } catch {
    return [];
  }
  if (chunk.error !== undefined || msg.event === 'error') throw parseApiError(200, chunk, null, 'openai');

  const out: ChatStreamEvent[] = [];
  for (const choice of chunk.choices ?? []) {
    const delta = choice.delta ?? {};
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
      out.push({ type: 'reasoning', delta: delta.reasoning_content });
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      if (state.startedAt === null) state.startedAt = now();
      out.push({ type: 'content', delta: delta.content });
    }
    for (const tc of delta.tool_calls ?? []) {
      const index = tc.index ?? 0;
      let acc = state.tools.get(index);
      if (!acc) {
        acc = { id: '', name: '', arguments: '' };
        state.tools.set(index, acc);
      }
      if (tc.id) acc.id = tc.id;
      if (tc.function?.name) acc.name += tc.function.name;
      const piece = tc.function?.arguments ?? '';
      acc.arguments += piece;
      out.push({ type: 'tool_call', index, id: acc.id, name: acc.name, arguments: acc.arguments, delta: piece });
    }
    if (choice.finish_reason) state.finish_reason = choice.finish_reason;
  }
  const u = chunk.usage;
  const t = chunk.timings;
  if (u || t) {
    // llama-server reports the model's own rate; fall back to wall-clock time since the first answer token.
    let rate: number | null = finite(t?.predicted_per_second);
    const completion = u?.completion_tokens ?? finite(t?.predicted_n) ?? 0;
    if (rate === null && state.startedAt !== null) {
      const s = (now() - state.startedAt) / 1000;
      if (s > 0.05 && completion > 0) rate = completion / s;
    }
    const cached = u?.prompt_tokens_details?.cached_tokens ?? finite(t?.cache_n) ?? 0;
    const prompt = u?.prompt_tokens ?? (finite(t?.prompt_n) ?? 0) + cached;
    out.push({
      type: 'usage',
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: u?.total_tokens ?? prompt + completion,
      cached_tokens: cached,
      tokens_per_s: rate,
      prompt_tokens_per_s: finite(t?.prompt_per_second),
    });
  }
  return out;
}

/** Events to emit when the stream ends without `[DONE]`. */
export function finishChatStream(state: ChatStreamState): ChatStreamEvent[] {
  if (state.done) return [];
  state.done = true;
  return [{ type: 'done', finish_reason: state.finish_reason }];
}

export { ApiError };
