/**
 * The chat's context meter, worked out in the browser (the chat is stateless on the server): the last answer's
 * measured context (`stats.contextTokens`) is the total; the split into system prompt, memory, tools, attachments
 * and messages is estimated from text length and scaled to it. What came after the last answer (a message being
 * answered, the draft in the composer) is added as an estimate. Before the first answer everything is estimated.
 */
import { scaleParts, type ContextPartInput, type ContextUsageInput } from '@moonpie/ui/context-meter';
import type { ChatTool } from '../../../api';
import type { ChatMsg } from './model';
import { IMAGE_TOKEN_HINT, estimateTokens, inlineFile } from './request';
import { expandAssistant } from './tools';

/** Per-message overhead of the chat template (role markers). */
const PER_MESSAGE = 4;

export interface ChatContextInput {
  messages: readonly ChatMsg[];
  /** The system prompt the next request carries ('' for none). */
  systemPrompt: string;
  /** The memory block the next request carries ('' for none). */
  memory: string;
  /** Tools the next request offers. */
  tools: readonly ChatTool[];
  /** Images go to the model (vision). */
  vision: boolean;
  /** Text in the composer. */
  draft?: string;
  /** The model's context: the most one request may use. */
  limit: number;
}

function messageParts(m: ChatMsg, vision: boolean, withTools: boolean): { messages: number; attachments: number } {
  if (m.role === 'assistant') {
    if (m.error && !m.content.trim()) return { messages: 0, attachments: 0 };
    let n = 0;
    for (const wire of expandAssistant(m, withTools)) {
      const text = typeof wire.content === 'string' ? wire.content : '';
      n += estimateTokens(text) + PER_MESSAGE;
      for (const call of wire.tool_calls ?? []) n += estimateTokens(call.function.name + call.function.arguments) + 6;
    }
    return { messages: n, attachments: 0 };
  }
  let attachments = 0;
  for (const a of m.attachments ?? []) {
    if (a.kind === 'text') attachments += estimateTokens(inlineFile(a));
    else if (a.kind === 'image' && vision && a.dataUrl) attachments += IMAGE_TOKEN_HINT;
  }
  return { messages: estimateTokens(m.content) + PER_MESSAGE, attachments };
}

/** Estimated parts of a request made of these messages. */
export function estimateChatParts(input: Omit<ChatContextInput, 'limit' | 'draft'>, messages: readonly ChatMsg[]): ContextPartInput[] {
  const withTools = input.tools.length > 0;
  let msg = 0;
  let att = 0;
  for (const m of messages) {
    const p = messageParts(m, input.vision, withTools);
    msg += p.messages;
    att += p.attachments;
  }
  return [
    { key: 'messages', tokens: msg },
    { key: 'attachments', tokens: att },
    { key: 'system_tools', tokens: withTools ? estimateTokens(JSON.stringify(input.tools)) : 0 },
    { key: 'system_prompt', tokens: input.systemPrompt.trim() ? estimateTokens(input.systemPrompt) + PER_MESSAGE : 0 },
    { key: 'memory', tokens: input.memory.trim() ? estimateTokens(input.memory) : 0 },
  ];
}

/** The last answer the server counted the context of: its index, and the count. */
export function lastMeasured(messages: readonly ChatMsg[]): { index: number; tokens: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant' || !m.stats) continue;
    if (m.stats.contextTokens !== undefined) return { index: i, tokens: m.stats.contextTokens };
    // Answers saved before `contextTokens` existed: without tool rounds the one request's prompt + output is it.
    if (m.stats.promptTokens !== undefined && !m.stats.estimated && !(m.rounds?.length)) return { index: i, tokens: m.stats.promptTokens + m.stats.tokens };
  }
  return null;
}

/** What the meter draws for a conversation (and its draft). */
export function chatContext(input: ChatContextInput): ContextUsageInput {
  const measured = lastMeasured(input.messages);
  const draftTokens = input.draft?.trim() ? estimateTokens(input.draft) + PER_MESSAGE : 0;
  if (!measured) {
    const parts = estimateChatParts(input, input.messages);
    if (draftTokens) parts.push({ key: 'since_update', tokens: draftTokens });
    return { used: parts.reduce((n, p) => n + p.tokens, 0), limit: input.limit, measured: false, parts };
  }
  const counted = scaleParts(estimateChatParts(input, input.messages.slice(0, measured.index + 1)), measured.tokens);
  const after = estimateChatParts({ ...input, systemPrompt: '', memory: '', tools: [] }, input.messages.slice(measured.index + 1));
  const since = after.reduce((n, p) => n + p.tokens, 0) + draftTokens;
  const parts: ContextPartInput[] = [...counted, ...(since > 0 ? [{ key: 'since_update' as const, tokens: since }] : [])];
  return { used: measured.tokens + since, limit: input.limit, measured: true, parts };
}
