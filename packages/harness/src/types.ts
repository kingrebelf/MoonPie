/**
 * Core message and usage types. Messages follow the OpenAI chat-completions
 * shape with a few harness-only fields (prefixed in `meta`) that are stripped
 * before a request is sent.
 */

export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
}

export type ContentPart = TextPart | ImagePart;

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface SystemMessage {
  role: 'system';
  content: string;
}

export interface UserMessage {
  role: 'user';
  content: string | ContentPart[];
  /** Harness metadata; never sent to the model. */
  meta?: MessageMeta;
}

export interface AssistantMessage {
  role: 'assistant';
  content: string | null;
  reasoning_content?: string;
  tool_calls?: ToolCall[];
  meta?: MessageMeta;
}

export interface ToolMessage {
  role: 'tool';
  tool_call_id: string;
  /** Tool name, kept for transcript readability. */
  name?: string;
  content: string;
  /** Images produced by the tool (e.g. `read` on a PNG, `computer` screenshots). */
  images?: ImageData[];
  meta?: MessageMeta;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;
export type TranscriptMessage = UserMessage | AssistantMessage | ToolMessage;

export interface MessageMeta {
  /** Stable id of this message. */
  id?: string;
  ts?: number;
  /** Message was cut short by an abort. */
  interrupted?: boolean;
  /** Message was injected by the harness (nudges, summaries, steering). */
  synthetic?: 'nudge' | 'summary' | 'steer' | 'interrupt' | 'tool_images';
  isError?: boolean;
  /** Tool result was shortened after the fact by context management. */
  truncated?: boolean;
  [key: string]: unknown;
}

export interface ImageData {
  mimeType: string;
  /** Base64 payload without the data: prefix. */
  data: string;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  /** Number of LLM requests that contributed. */
  requests: number;
}

export function emptyUsage(): Usage {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    requests: a.requests + b.requests,
  };
}

export type Risk = 'read' | 'write' | 'exec' | 'network' | 'computer';

/** `plan`: read-only, ends with a plan for the user to approve (docs/PLAN-MODE.md). */
export type PermissionMode = 'plan' | 'ask' | 'auto' | 'bypass';

export interface TodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export type AgentStatus =
  | 'idle'
  | 'thinking'
  | 'streaming'
  | 'running_tools'
  | 'waiting_permission'
  | 'waiting_user'
  | 'compacting'
  | 'done'
  | 'error'
  | 'aborted';

export function messageText(content: string | ContentPart[] | null | undefined): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  return content
    .map((p) => (p.type === 'text' ? p.text : '[image]'))
    .join('');
}
