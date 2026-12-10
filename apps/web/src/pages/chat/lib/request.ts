/** Sampling settings and the pure message → API request builder. The server is stateless: the whole conversation is sent each time. */
import type { ChatContentPart, ChatMessage, ChatRequest, ChatTool } from '../../../api';
import { fenceFor, type ChatAttachment, type ChatMsg, type ChatSummary } from './model';
import { MAX_TOOL_ROUNDS, TOOL_ROUNDS_LIMITS, WEB_TOOLS, expandAssistant } from './tools';

export const SAMPLING_KEY = 'moonpie.sampling.v1';

export interface Sampling {
  /**
   * Thinking on or off. Off sends `reasoning_effort: "none"`, which is what switches the thinking step off on this
   * stack; on sends nothing, so the model thinks as its template does by default. The effort levels in between and
   * the token budgets of llama-server made no measurable difference when tried, so they are not offered.
   */
  thinking: boolean;
  /** 0 = greedy: top-p, top-k and min-p are not sent. */
  temperature: number;
  topP: number;
  topK: number;
  /** 0 = off (not sent). */
  minP: number;
  /** 1 = off (not sent). */
  repeatPenalty: number;
  /** 0 = off (not sent). */
  presencePenalty: number;
  /** 0 = off (not sent). */
  frequencyPenalty: number;
  /** null = let the server decide (`settings.llm.default_max_tokens`, 96k unless changed). */
  maxTokens: number | null;
  /**
   * Automatic compaction: once the conversation fills this many tokens of the model's context, older messages are
   * summarised before the next answer and the model sees the summary instead of them. At most 3/4 of the model's
   * context, so a small model compacts sooner. 0 = never. Not a request field: the engine reads it.
   */
  compactAt: number;
  seed: number | null;
  systemPrompt: string;
  /** Open the thinking block while it streams. */
  showThinking: boolean;
  /**
   * How many times one answer may call tools (web or media) before the model has to answer with what it has. Not a
   * request field: the browser's tool loop reads it.
   */
  toolRounds: number;
  /**
   * Send the user's memories (the Memory page, docs/MEMORY-IMPORT-EXPORT.md) with every request of an ordinary chat.
   * Never in incognito. Not a request field: the engine reads it.
   */
  useMemory: boolean;
}

export const DEFAULT_SAMPLING: Sampling = {
  thinking: true,
  temperature: 0.6,
  topP: 0.95,
  topK: 20,
  minP: 0,
  repeatPenalty: 1,
  presencePenalty: 0,
  frequencyPenalty: 0,
  maxTokens: null,
  compactAt: 131_072,
  seed: null,
  systemPrompt: '',
  showThinking: true,
  toolRounds: MAX_TOOL_ROUNDS,
  useMemory: true,
};

export const SAMPLING_LIMITS = {
  temperature: { min: 0, max: 1.5, step: 0.05 },
  topP: { min: 0.05, max: 1, step: 0.05 },
  topK: { min: 1, max: 100, step: 1 },
  minP: { min: 0, max: 0.5, step: 0.01 },
  repeatPenalty: { min: 1, max: 1.5, step: 0.01 },
  presencePenalty: { min: 0, max: 2, step: 0.05 },
  frequencyPenalty: { min: 0, max: 2, step: 0.05 },
  maxTokens: { min: 1, max: 262_144 },
  compactAt: { min: 8192, max: 1_048_576 },
  seed: { min: 0, max: 2_147_483_647 },
  toolRounds: { ...TOOL_ROUNDS_LIMITS, step: 1 },
} as const;

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v));
const snap = (v: number, step: number): number => Math.round(Math.round(v / step) * step * 1000) / 1000;

function intOrNull(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  const r = Math.round(n);
  return r < min ? null : Math.min(max, r);
}

/** A stored or typed compaction point: 0 (off), or a whole number of tokens within the limits. */
function compactAtOf(v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isFinite(n)) return DEFAULT_SAMPLING.compactAt;
  if (n <= 0) return 0;
  return Math.round(clamp(n, SAMPLING_LIMITS.compactAt.min, SAMPLING_LIMITS.compactAt.max));
}

/** Anything (stored JSON, a half-filled form) → valid settings. Out-of-range numbers are clamped, junk falls back to defaults. */
export function normalizeSampling(raw: unknown): Sampling {
  const v = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SAMPLING;
  const L = SAMPLING_LIMITS;
  const slide = (key: 'temperature' | 'topP' | 'minP' | 'repeatPenalty' | 'presencePenalty' | 'frequencyPenalty'): number => {
    const x = v[key];
    return snap(clamp(typeof x === 'number' && Number.isFinite(x) ? x : d[key], L[key].min, L[key].max), L[key].step);
  };
  const t = v['thinking'];
  return {
    // Older versions stored an effort word; anything but "none" meant thinking was on.
    thinking: typeof t === 'boolean' ? t : typeof t === 'string' ? t !== 'none' : d.thinking,
    temperature: slide('temperature'),
    topP: slide('topP'),
    topK: Math.round(clamp(typeof v['topK'] === 'number' && Number.isFinite(v['topK']) ? v['topK'] : d.topK, L.topK.min, L.topK.max)),
    minP: slide('minP'),
    repeatPenalty: slide('repeatPenalty'),
    presencePenalty: slide('presencePenalty'),
    frequencyPenalty: slide('frequencyPenalty'),
    maxTokens: intOrNull(v['maxTokens'], L.maxTokens.min, L.maxTokens.max),
    compactAt: compactAtOf(v['compactAt']),
    seed: intOrNull(v['seed'], L.seed.min, L.seed.max),
    systemPrompt: typeof v['systemPrompt'] === 'string' ? v['systemPrompt'].slice(0, 32_000) : d.systemPrompt,
    showThinking: typeof v['showThinking'] === 'boolean' ? v['showThinking'] : d.showThinking,
    useMemory: typeof v['useMemory'] === 'boolean' ? v['useMemory'] : d.useMemory,
    toolRounds: Math.round(clamp(typeof v['toolRounds'] === 'number' && Number.isFinite(v['toolRounds']) ? v['toolRounds'] : d.toolRounds, L.toolRounds.min, L.toolRounds.max)),
  };
}

/** How many settings differ from the defaults (shown as a dot on the Sampling button). */
export function samplingChanges(s: Sampling): number {
  const d = DEFAULT_SAMPLING;
  return (Object.keys(d) as (keyof Sampling)[]).filter((k) => s[k] !== d[k]).length;
}

// ---------------------------------------------------------------- request builder

/** A text attachment as it is inlined into the prompt: `File: <name>` and a fenced block. */
export function inlineFile(a: ChatAttachment): string {
  if (a.kind !== 'text') return '';
  if (a.text === undefined) return `File: ${a.name}\n(The content of this file is no longer available.)`;
  const fence = fenceFor(a.text);
  return `File: ${a.name}\n${fence}\n${a.text.replace(/\n$/, '')}\n${fence}`;
}

/** The text of a user message with its files inlined after it. */
export function userText(m: ChatMsg): string {
  const files = (m.attachments ?? []).filter((a) => a.kind === 'text').map(inlineFile);
  return [m.content.trim(), ...files].filter((s) => s !== '').join('\n\n');
}

export interface BuildRequestInput {
  model: string;
  messages: readonly ChatMsg[];
  sampling: Sampling;
  /** The chosen model accepts images. When false, images are left out (the composer refuses to send them at all). */
  vision: boolean;
  /** Instructions of this conversation. When set (not blank) they replace `sampling.systemPrompt`. */
  systemPrompt?: string | undefined;
  /** Offer the web tools. Earlier answers that used tools are then replayed with their calls and results. */
  tools?: boolean;
  /** Rounds of the answer in progress (assistant tool calls and tool results), appended after the transcript. */
  pending?: readonly ChatMessage[];
  /** With `tools`: the model must answer now (`tool_choice: "none"`), used for the round after the limit. */
  noMoreTools?: boolean;
  /** More tools to offer (the media tools of `media-tools.ts`); like `tools`, they turn on the replay of past calls. */
  extraTools?: readonly ChatTool[];
  /** The memory block (`memoryPrompt` of lib/memory.ts), sent after the system prompt; '' or absent: none. */
  memory?: string;
}

/** The system prompt a request will carry: the conversation's own, else the default from the sampling settings. */
export function effectiveSystemPrompt(sampling: Pick<Sampling, 'systemPrompt'>, own: string | undefined): string {
  return own?.trim() || sampling.systemPrompt.trim();
}

/**
 * The body of `POST /v1/chat/completions` for a transcript.
 * - the system prompt (the conversation's own, else the default), when set, is the first message, followed by the
 *   memory block when there is one;
 * - with `tools`, the two web tools are offered and past tool exchanges are replayed; without, only the text is;
 * - a user message with images (and a vision model) becomes content parts: one `text` part, then `image_url` parts;
 * - assistant turns that failed or are empty are skipped, and so is the thinking text (the model must not see it again);
 * - thinking off is `reasoning_effort: "none"`; on sends no field;
 * - top-p, top-k and min-p go out only when temperature > 0; penalties, max tokens and seed only when set.
 */
export function buildChatRequest({ model, messages: all, sampling, vision, systemPrompt, tools: web = false, pending, noMoreTools, extraTools, memory }: BuildRequestInput): ChatRequest {
  const offered: ChatTool[] = extraTools?.length ? [...(web ? WEB_TOOLS : []), ...extraTools] : web ? WEB_TOOLS : [];
  const tools = offered.length > 0;
  const out: ChatMessage[] = [];
  // After a compaction the model sees the summary (in the system message) and the messages from that point on.
  const cut = summaryStart(all);
  const messages = cut ? all.slice(cut.index) : all;
  const system = [effectiveSystemPrompt(sampling, systemPrompt), memory?.trim() ?? '', cut ? summaryBlock(cut.summary.text) : ''].filter(Boolean).join('\n\n');
  if (system) out.push({ role: 'system', content: system });

  for (const m of messages) {
    if (m.role === 'assistant') {
      out.push(...expandAssistant(m, tools));
      continue;
    }
    const text = userText(m);
    const images = vision ? (m.attachments ?? []).filter((a) => a.kind === 'image' && a.dataUrl) : [];
    if (images.length === 0) {
      if (!text) continue;
      out.push({ role: 'user', content: text });
      continue;
    }
    const parts: ChatContentPart[] = [];
    if (text) parts.push({ type: 'text', text });
    for (const a of images) parts.push({ type: 'image_url', image_url: { url: a.dataUrl as string } });
    out.push({ role: 'user', content: parts });
  }

  if (pending?.length) out.push(...pending);

  const req: ChatRequest = { model, messages: out, stream: true, temperature: sampling.temperature };
  if (tools) {
    req.tools = offered;
    req.tool_choice = noMoreTools ? 'none' : 'auto';
  }
  if (!sampling.thinking) req.reasoning_effort = 'none';
  if (sampling.temperature > 0) {
    req.top_p = sampling.topP;
    req.top_k = sampling.topK;
    if (sampling.minP > 0) req.min_p = sampling.minP;
  }
  if (sampling.repeatPenalty !== 1) req.repeat_penalty = sampling.repeatPenalty;
  if (sampling.presencePenalty !== 0) req.presence_penalty = sampling.presencePenalty;
  if (sampling.frequencyPenalty !== 0) req.frequency_penalty = sampling.frequencyPenalty;
  if (sampling.maxTokens !== null) req.max_tokens = sampling.maxTokens;
  if (sampling.seed !== null) req.seed = sampling.seed;
  return req;
}

// ---------------------------------------------------------------- compaction

/** The latest compaction of a branch: the message that carries the summary (the model sees from there on), or null. */
export function summaryStart(messages: readonly ChatMsg[]): { index: number; summary: ChatSummary } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const summary = messages[i]?.summary;
    if (summary) return { index: i, summary };
  }
  return null;
}

/** How the summary reads in the system message. */
export function summaryBlock(text: string): string {
  return `# Earlier in this conversation\n\nThe older messages of this chat were summarised to make room in your context. Treat this summary as what was said before the messages that follow:\n\n${text.trim()}`;
}

/** The instruction of the summarising request. */
export const COMPACT_INSTRUCTION = [
  'Summarise the conversation above so that it can continue without the original messages, which will be removed.',
  'Keep: what the user wants and every requirement, decision and preference they stated; names, numbers, file names, URLs and other facts;',
  'code, data and text that later answers will need (quote them exactly where they are short; for long code, describe its structure and keep the key parts verbatim);',
  'what has been done, what is still open, and the latest state of anything that was changed several times.',
  'Leave out pleasantries and anything superseded. Write it as notes under short headings, in the language of the conversation. Reply with the summary only.',
].join(' ');

/** Most tokens a summary may take. */
export const COMPACT_SUMMARY_TOKENS = 16_384;

/** The context size at which a conversation compacts: the setting, at most 3/4 of the model's context. 0 = never. */
export function compactionPoint(compactAt: number, contextLimit: number | null | undefined): number {
  if (!(compactAt > 0)) return 0;
  return contextLimit && contextLimit > 0 ? Math.min(compactAt, Math.floor(contextLimit * 0.75)) : compactAt;
}

/**
 * The request that summarises everything before message `upTo` (the one about to be answered): the earlier summary,
 * if any, and the messages after it, as the model would see them, then the instruction. No tools, no thinking.
 */
export function buildCompactRequest(input: Pick<BuildRequestInput, 'model' | 'messages' | 'sampling' | 'vision' | 'systemPrompt' | 'memory'> & { upTo: number }): ChatRequest {
  // Tool exchanges are replayed as their text only: the request offers no tools.
  const req = buildChatRequest({
    model: input.model, messages: input.messages.slice(0, input.upTo), sampling: { ...input.sampling, thinking: false, maxTokens: null }, vision: input.vision,
    systemPrompt: input.systemPrompt, ...(input.memory !== undefined ? { memory: input.memory } : {}),
  });
  req.messages.push({ role: 'user', content: COMPACT_INSTRUCTION });
  req.temperature = 0.2;
  req.max_tokens = COMPACT_SUMMARY_TOKENS;
  return req;
}

// ---------------------------------------------------------------- estimates and files

/** Rough token count for a composer hint: about four characters per token, a little denser for code and CJK. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[぀-ヿ㐀-鿿가-힯]/g) ?? []).length;
  return Math.max(1, Math.ceil((text.length - cjk) / 3.8 + cjk));
}

/** Tokens an image costs a vision model, as a flat hint. */
export const IMAGE_TOKEN_HINT = 256;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'csv', 'tsv', 'log', 'xml', 'html', 'htm', 'css', 'scss',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php', 'lua', 'sh', 'bash', 'zsh',
  'fish', 'ps1', 'bat', 'sql', 'graphql', 'proto', 'tex', 'rst', 'diff', 'patch', 'vue', 'svelte', 'gd', 'glsl', 'r', 'pl', 'dockerfile', 'makefile', 'srt', 'vtt',
]);

export type FileKind = 'image' | 'text' | null;

/** What an attached file is, by MIME type and extension. `null` = not something the chat can read. */
export function classifyFile(name: string, mime: string): FileKind {
  if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/.test(mime)) return 'image';
  if (mime.startsWith('text/') || /^application\/(json|xml|x-yaml|yaml|toml|x-sh|javascript|typescript|sql|x-ndjson)/.test(mime)) return 'text';
  const base = name.toLowerCase().split('/').pop() ?? '';
  const ext = base.includes('.') ? (base.split('.').pop() ?? '') : base;
  if (TEXT_EXT.has(ext)) return 'text';
  return null;
}
