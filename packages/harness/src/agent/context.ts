import type { TodoItem, TranscriptMessage } from '../types.js';
import { messageText } from '../types.js';
import { clip, truncateMiddle } from '../util/truncate.js';

/** Rough per-image token cost; vision encoders use a few hundred to a couple of thousand tokens. */
export const IMAGE_TOKEN_ESTIMATE = 1200;
const CHARS_PER_TOKEN = 3.5;
const PER_MESSAGE_OVERHEAD = 6;

export function estimateMessageTokens(m: TranscriptMessage): number {
  let chars = 0;
  let images = 0;
  if (m.role === 'user') {
    if (typeof m.content === 'string') chars += m.content.length;
    else {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text.length;
        else images++;
      }
    }
  } else if (m.role === 'assistant') {
    chars += (m.content ?? '').length;
    for (const tc of m.tool_calls ?? []) chars += tc.function.name.length + tc.function.arguments.length + 20;
  } else {
    chars += m.content.length;
    images += m.images?.length ?? 0;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN) + images * IMAGE_TOKEN_ESTIMATE + PER_MESSAGE_OVERHEAD;
}

export function estimateTranscriptTokens(messages: readonly TranscriptMessage[]): number {
  let n = 0;
  for (const m of messages) n += estimateMessageTokens(m);
  return n;
}

/**
 * Shrink tool results (and drop their images) in messages before `keepFrom`.
 * Returns how many messages were changed. Mutates the messages in place.
 */
export function truncateOldToolResults(messages: TranscriptMessage[], keepFrom: number, maxChars: number): number {
  let changed = 0;
  for (let i = 0; i < Math.min(keepFrom, messages.length); i++) {
    const m = messages[i]!;
    if (m.role !== 'tool') continue;
    let touched = false;
    if (m.images && m.images.length > 0) {
      m.content += `\n[${m.images.length} image(s) removed to save context]`;
      delete m.images;
      touched = true;
    }
    if (m.content.length > maxChars) {
      m.content = truncateMiddle(m.content, maxChars, { hint: 'Old tool output shortened to save context; run the tool again if you need it.' }).text;
      touched = true;
    }
    if (touched) {
      m.meta = { ...(m.meta ?? {}), truncated: true };
      changed++;
    }
  }
  return changed;
}

/**
 * Pick where to cut for compaction: everything before the returned index is
 * summarised, the rest is kept verbatim. The kept part never starts with a
 * tool result (results must follow their assistant message). Returns 0 when
 * nothing can be summarised.
 */
export function chooseCompactionCut(messages: readonly TranscriptMessage[], keepTokenBudget: number, minKeepMessages = 2): number {
  if (messages.length <= minKeepMessages) return 0;
  let tokens = 0;
  let cut = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    tokens += estimateMessageTokens(messages[i]!);
    if (tokens > keepTokenBudget && messages.length - i > minKeepMessages) break;
    cut = i;
  }
  // Move forward to a safe boundary.
  while (cut < messages.length && messages[cut]!.role === 'tool') cut++;
  if (cut >= messages.length) {
    // Even the last group is over budget: keep from the last non-tool message.
    cut = messages.length - 1;
    while (cut > 0 && messages[cut]!.role === 'tool') cut--;
  }
  return cut <= 0 ? 0 : cut;
}

/** Render messages as plain text for the summariser. */
export function renderForSummary(messages: readonly TranscriptMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      parts.push(`USER: ${clip(messageText(m.content), 4000)}`);
    } else if (m.role === 'assistant') {
      const text = (m.content ?? '').trim();
      if (text) parts.push(`ASSISTANT: ${clip(text, 3000)}`);
      for (const tc of m.tool_calls ?? []) parts.push(`ASSISTANT called ${tc.function.name}(${clip(tc.function.arguments, 600)})`);
    } else {
      parts.push(`TOOL RESULT (${m.name ?? 'tool'})${m.meta?.isError ? ' [error]' : ''}: ${truncateMiddle(m.content, 1200).text}`);
    }
  }
  const text = parts.join('\n\n');
  return truncateMiddle(text, maxChars, { headRatio: 0.35 }).text;
}

export const SUMMARY_SYSTEM_PROMPT =
  'You compress the earlier part of a conversation between a user and a coding agent so the agent can continue the work with less context. Write a factual summary only; do not continue the task and do not call tools.';

export const SUMMARY_INSTRUCTIONS = `Summarise the conversation above for the agent that will continue it. Be specific and keep exact names. Use these headings:

1. Goal: what the user asked for, including constraints and preferences they stated.
2. Done so far: actions taken and their outcomes, in order.
3. Files: each file read, created or changed, with its path and current state.
4. Commands and results: important commands run and what they showed (errors verbatim).
5. Decisions and findings: facts learned that matter for the rest of the task.
6. Remaining work: what is still to do, and the immediate next step.

Do not include pleasantries. Do not invent anything that is not in the conversation.`;

/** The turn before compaction that may save memories (MEM-01, docs/MEMORY-RECALL.md). */
export const MEMORY_SAVE_SYSTEM_PROMPT =
  'Part of a conversation between a user and a coding agent is about to be compacted into a short summary; details not saved now are lost to later sessions. Your only job is to save durable facts with the memory tool. Do not continue the task.';

export const MEMORY_SAVE_INSTRUCTIONS = `Save any durable fact from the conversation above that is not already in memory (see "Saved memories"): the user's preferences and corrections, project conventions, decisions and their reasons, where things are. Not task progress, not anything that will be obvious from the files, not secrets.

Rules: at most {max} calls to the memory tool, action "write" (new) or "update" (change an existing one), scope "{scope}". If a fact changed, update the existing memory instead of adding another. Give a fact that holds only for a while a valid_until date. If there is nothing worth saving, reply with the single word: nothing.`;

/** Summary used when the model cannot produce one. */
export function mechanicalSummary(messages: readonly TranscriptMessage[], maxChars = 4000): string {
  const users = messages.filter((m) => m.role === 'user' && !m.meta?.synthetic).map((m) => `- ${clip(messageText(m.content).replace(/\s+/g, ' '), 400)}`);
  const calls: string[] = [];
  for (const m of messages) {
    if (m.role === 'assistant') for (const tc of m.tool_calls ?? []) calls.push(`- ${tc.function.name}(${clip(tc.function.arguments.replace(/\s+/g, ' '), 160)})`);
  }
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && (m.content ?? '').trim());
  // Carry an earlier summary forward so repeated compaction does not forget the start of the task.
  const earlier = messages.find((m) => m.role === 'user' && m.meta?.synthetic === 'summary');
  const text = [
    ...(earlier ? ['Earlier summary:', clip(messageText(earlier.content), Math.floor(maxChars / 2)), ''] : []),
    'User requests so far:',
    users.join('\n') || '- (none)',
    '',
    `Tool calls made (${calls.length}):`,
    calls.slice(-40).join('\n') || '- (none)',
    ...(lastAssistant ? ['', 'Last assistant message:', clip((lastAssistant as { content: string }).content, 1200)] : []),
  ].join('\n');
  return truncateMiddle(text, maxChars).text;
}

export function buildSummaryMessage(summary: string, todos: readonly TodoItem[]): string {
  let text = `[The earlier part of this conversation was compacted to save context. Summary of what happened before:]\n\n${summary.trim()}`;
  if (todos.length > 0) {
    text += `\n\n[Current task list]\n${todos.map((t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]'} ${t.content}`).join('\n')}`;
  }
  text += '\n\n[Continue from here. Recent messages follow.]';
  return text;
}

// ------------------------------------------------------------------ context report (the context meter)

/** The parts a context breakdown is split into (the order the meter draws them in). */
export type ContextPartKey = 'messages' | 'system_tools' | 'mcp_tools' | 'system_prompt' | 'skills' | 'instructions' | 'memory' | 'since_update';

export interface ContextPart {
  key: ContextPartKey;
  tokens: number;
}

export interface ContextPartsInput {
  /** The assembled system prompt (instructions, memory and skills sections included). */
  systemPrompt: string;
  /** Memory index text inside the system prompt. */
  memoryIndex: string;
  /** Project instruction files inside the system prompt. */
  instructions: readonly { content: string }[];
  /** The skills list inside the system prompt ('' when it has none). */
  skillsText: string;
  /** Tool definitions sent with every request, and whether each is an MCP tool. */
  tools: readonly { tokens: number; mcp: boolean }[];
  /** Estimated tokens of the transcript part being measured. */
  messageTokens: number;
}

/**
 * Estimated tokens of each part of a request, from text lengths (no tokenizer, no model call). The system prompt part
 * is what is left of the prompt after the memory, instructions and skills sections are taken out of it.
 */
export function estimateContextParts(input: ContextPartsInput): ContextPart[] {
  const memory = input.memoryIndex.trim() ? estimateText(input.memoryIndex) : 0;
  let instructions = 0;
  for (const file of input.instructions) instructions += estimateText(file.content);
  const skills = input.skillsText.trim() ? estimateText(input.skillsText) : 0;
  const prompt = Math.max(0, estimateText(input.systemPrompt) - memory - instructions - skills);
  let builtin = 0;
  let mcp = 0;
  for (const tool of input.tools) {
    if (tool.mcp) mcp += tool.tokens;
    else builtin += tool.tokens;
  }
  return [
    { key: 'messages', tokens: input.messageTokens },
    { key: 'system_tools', tokens: builtin },
    { key: 'mcp_tools', tokens: mcp },
    { key: 'system_prompt', tokens: prompt },
    { key: 'skills', tokens: skills },
    { key: 'instructions', tokens: instructions },
    { key: 'memory', tokens: memory },
  ];
}

/** Tokens of a tool definition as it is sent (its OpenAI JSON). */
export function estimateToolSpecTokens(spec: unknown): number {
  return Math.ceil(JSON.stringify(spec).length / CHARS_PER_TOKEN);
}

function estimateText(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Scale estimated parts so they add up to a measured total (the server's prompt + completion tokens of the last
 * request), keeping their proportions. Whole tokens, largest remainder first, so the sum is exact. With no estimate
 * at all the whole total goes to `messages`.
 */
export function scaleContextParts(parts: readonly ContextPart[], total: number): ContextPart[] {
  const target = Math.max(0, Math.round(total));
  const sum = parts.reduce((n, p) => n + Math.max(0, p.tokens), 0);
  if (sum <= 0) return parts.map((p) => ({ key: p.key, tokens: p.key === 'messages' ? target : 0 }));
  const raw = parts.map((p) => (Math.max(0, p.tokens) / sum) * target);
  const out = raw.map((v, i) => ({ key: parts[i]!.key, tokens: Math.floor(v) }));
  let left = target - out.reduce((n, p) => n + p.tokens, 0);
  const order = raw.map((v, i) => ({ i, frac: v - Math.floor(v) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    out[i]!.tokens += 1;
    left -= 1;
  }
  return out;
}

/** Where automatic compaction starts, in tokens: `null` when it is turned off. */
export function compactionPoint(window: number, config: { enabled?: boolean; threshold?: number } = {}): number | null {
  if (config.enabled === false) return null;
  return Math.floor(window * (config.threshold ?? 0.75));
}

/** What `Agent.contextReport()` returns: the context meter's numbers for one agent. */
export interface AgentContextReport {
  /** Tokens in context now: the last request's measured prompt + completion, plus estimates for what came after. */
  used: number;
  /** The context window the agent works with. */
  window: number;
  /** Compaction starts above this many tokens; null when automatic compaction is off. */
  compactAt: number | null;
  /** `used` comes from the server's count of the last request (true), or is an estimate (no request yet). */
  measured: boolean;
  /** Estimated parts scaled to the measured total (`since_update`: messages after the last request, estimated). */
  parts: ContextPart[];
  tools: { name: string; mcp: boolean; tokens: number }[];
  /** Project instruction files in the system prompt (MOONPIE.md, AGENTS.md, CLAUDE.md). */
  instructionFiles: { path: string; tokens: number; truncated: boolean }[];
  /** Tokens of the memory index in the system prompt; lines = memories listed. */
  memory: { tokens: number; lines: number };
  skills: string[];
}
