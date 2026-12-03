/**
 * Builds what the session page shows (messages, thinking blocks, tool cards, todos, context fill) from the two things
 * the server gives: the transcript (`GET /api/sessions/{id}/transcript`) and the event stream
 * (`GET /api/sessions/{id}/events`, an `AgentStreamEvent` envelope around raw harness events).
 *
 * Pure and idempotent:
 * - `seedTranscript` turns the transcript into items. Seeded items are the truth about what exists and in which order.
 * - `applyEvent` folds one stream event in. Events at or below the seed's `last_seq` ("history") may only enrich
 *   seeded items (a tool card gains its diff, duration and summary, which the transcript does not carry) or build the
 *   message that was still being written; they never add or reorder finished items. Later events apply normally.
 * - Every item is addressed by a server id (`messageId`, `toolCallId`), and each sequence number is applied once, so
 *   replaying after a reconnect cannot duplicate text. A replay from the log has no deltas; `message_done` carries
 *   the whole text and replaces whatever the deltas built.
 */
import type { AgentHarnessEvent, AgentRunSummary, AgentSession, AgentStreamEvent, AgentTranscript } from '../../../api';
import type { MediaProgressData, MediaResultMeta } from '@moonpie/shared';
import { describeAgentSchedule, type AgentScheduleTiming } from '@moonpie/shared';
import { stripRevertNote } from '@moonpie/shared';
import { mediaProgressOf, mediaResultOf } from './media';

export type TodoItem = AgentTranscript['todos'][number];

/** `pending`: announced by the model, not started. `awaiting`: waits for an approval or an answer. */
export type ToolStatus = 'pending' | 'awaiting' | 'running' | 'ok' | 'error' | 'denied' | 'aborted';
const FINAL: ReadonlySet<ToolStatus> = new Set<ToolStatus>(['ok', 'error', 'denied', 'aborted']);
export const isFinal = (status: ToolStatus): boolean => FINAL.has(status);

export interface UserItem {
  kind: 'user';
  id: string;
  text: string;
  images: number;
  /** Epoch milliseconds; null when the server did not say. */
  ts: number | null;
  /** Delivered to a run that was already going. */
  steered: boolean;
}

export interface AssistantItem {
  kind: 'assistant';
  id: string;
  thinking: string;
  text: string;
  /** False while deltas are still arriving. */
  done: boolean;
  interrupted: boolean;
  ts: number | null;
  /** Measured from the deltas of a live message; null for messages read back later. */
  thinkingMs: number | null;
  thinkingFrom: number | null;
}

export interface ToolDecision {
  decision: 'allow_once' | 'allow_always' | 'deny';
  scope: 'session' | 'persistent' | null;
  rule: string | null;
  feedback: string | null;
}

export interface ToolQuestion {
  requestId: string;
  question: string;
  options: string[];
  allowMultiple: boolean;
  answer: string | string[] | null;
  cancelled: boolean;
}

export interface ToolSubagent {
  id: string;
  description: string;
  status: 'running' | 'ok' | 'failed';
  /** What the sub-agent is doing right now, one line. */
  activity: string;
  toolCalls: number;
  report: string | null;
  durationMs: number | null;
}

export interface ToolItem {
  kind: 'tool';
  /** The `toolCallId`. */
  id: string;
  name: string;
  args: Record<string, unknown>;
  /** One line from the server; derived from the arguments for calls read back from the transcript. */
  summary: string;
  risk: string | null;
  status: ToolStatus;
  /** The harness outcome once finished: `ok`, `error`, `denied`, `invalid_args`, `unknown_tool`, `aborted`. */
  outcome: string | null;
  output: string | null;
  /** Output streamed while the tool runs (stdout and stderr interleaved). */
  live: string;
  durationMs: number | null;
  diff: string | null;
  exitCode: number | null;
  images: number;
  decision: ToolDecision | null;
  question: ToolQuestion | null;
  subagent: ToolSubagent | null;
  ts: number | null;
  /** What a media tool saved (`tool_call_finished.meta.media`). */
  media?: MediaResultMeta | null;
  /** The latest media progress of a running media tool (`tool_call_progress.data`). */
  mediaProgress?: MediaProgressData | null;
  /** File tools: the undo turn this change belongs to (`meta.checkpoint`, docs/AGENT-UNDO.md). */
  checkpoint?: string | null;
}

export interface NoticeItem {
  kind: 'notice';
  id: string;
  tone: 'info' | 'warn' | 'danger';
  title: string;
  text: string;
  ts: number | null;
  /** `hook`: a user hook ran (docs/HOOKS.md); shown with the hook icon. */
  icon?: 'hook';
}

export type Item = UserItem | AssistantItem | ToolItem | NoticeItem;

export interface Transcript {
  session: AgentSession | null;
  /** `seq` of the event that last set `session`. */
  sessionSeq: number;
  /** `last_seq` of the transcript the items were seeded from; 0 when built from events alone. */
  seedSeq: number;
  /** Highest sequence number applied. Pass it as `?after=` when reconnecting. */
  cursor: number;
  items: Item[];
  todos: TodoItem[];
  /** Tokens in the model's context after its last request, and the size of the window. */
  context: { tokens: number; window: number } | null;
  /** The harness status (`thinking`, `streaming`, `running_tools`, ...) with its detail line. */
  activity: { status: string; detail: string | null } | null;
  /** Place in the LLM queue while waiting for a slot, else null. */
  queue: number | null;
  retry: { attempt: number; delayMs: number; reason: string } | null;
  /** Summary of the run that ended last. */
  run: AgentRunSummary | null;
  /** Id of the assistant message being written right now. */
  streamingId: string | null;
}

export function emptyTranscript(): Transcript {
  return { session: null, sessionSeq: -1, seedSeq: 0, cursor: 0, items: [], todos: [], context: null, activity: null, queue: null, retry: null, run: null, streamingId: null };
}

// ---------------------------------------------------------------- small readers for untyped payloads

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function parseArgs(raw: unknown): Dict {
  if (isDict(raw)) return raw;
  if (typeof raw !== 'string' || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isDict(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

const firstLine = (s: string, max = 140): string => {
  const line = s.trim().split('\n')[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** One line for a tool call when the server gave none (calls read back from the transcript). */
export function summarizeTool(name: string, args: Dict): string {
  const path = str(args['path']) || str(args['file_path']);
  switch (name) {
    case 'bash': return `Run: ${firstLine(str(args['command']))}`;
    case 'write': return `Write ${path}`;
    case 'edit':
    case 'multi_edit': return `Edit ${path}`;
    case 'read': return `Read ${path}`;
    case 'ls': return `List ${path || '.'}`;
    case 'glob': return `Find files: ${str(args['pattern'])}`;
    case 'grep': return `Search: ${str(args['pattern'])}`;
    case 'todo_write': return 'Update the plan';
    case 'ask_user': return firstLine(str(args['question']) || 'Ask a question');
    case 'exit_plan': return firstLine(str(args['plan']).replace(/^\s*#+\s*/, '')) || 'Present the plan';
    case 'agent': return firstLine(str(args['description']) || str(args['prompt']) || 'Start a sub-agent');
    case 'web_search': return `Search the web: ${str(args['query'])}`;
    case 'web_fetch': return `Fetch ${str(args['url'])}`;
    case 'notify_me': return firstLine(str(args['title']) || str(args['text']) || 'Message you');
    case 'schedule_task': {
      const when = describeAgentSchedule(args as AgentScheduleTiming);
      return `Schedule ${str(args['name']) || 'a task'}${when ? `: ${when}` : ''}`;
    }
    default: {
      const first = Object.values(args).find((v) => typeof v === 'string' && v !== '');
      return typeof first === 'string' ? firstLine(first) : name;
    }
  }
}

function statusOfOutcome(outcome: string | null, ok: boolean): ToolStatus {
  if (outcome === 'denied') return 'denied';
  if (outcome === 'aborted') return 'aborted';
  if (outcome === 'ok' || (outcome === null && ok)) return 'ok';
  return ok ? 'ok' : 'error';
}

function newTool(id: string, name: string, args: Dict, ts: number | null): ToolItem {
  return {
    kind: 'tool', id, name, args, summary: summarizeTool(name, args), risk: null, status: 'pending', outcome: null, output: null, live: '', durationMs: null,
    diff: null, exitCode: null, images: 0, decision: null, question: null, subagent: null, ts,
  };
}

// ---------------------------------------------------------------- seeding from the transcript

function messageText(content: unknown): { text: string; images: number } {
  if (typeof content === 'string') return { text: content, images: 0 };
  if (!Array.isArray(content)) return { text: '', images: 0 };
  let text = '';
  let images = 0;
  for (const part of content) {
    if (!isDict(part)) continue;
    if (part['type'] === 'text') text += (text ? '\n' : '') + str(part['text']);
    else if (part['type'] === 'image_url') images++;
  }
  return { text, images };
}

/** Items from `GET /api/sessions/{id}/transcript`. */
export function seedTranscript(t: AgentTranscript): Transcript {
  const items: Item[] = [];
  const tools = new Map<string, ToolItem>();
  t.messages.forEach((m, index) => {
    const meta = isDict(m['meta']) ? m['meta'] : {};
    const id = str(meta['id']) || `seed-${index}`;
    const ts = num(meta['ts']);
    const role = m['role'];
    if (role === 'user') {
      const synthetic = strOrNull(meta['synthetic']);
      const { text, images } = messageText(m['content']);
      if (synthetic === 'summary') items.push({ kind: 'notice', id, tone: 'info', title: 'Earlier conversation summarised', text, ts });
      // A run after an undo starts with a note to the model (docs/AGENT-UNDO.md): show the user's own words.
      else if (synthetic === null || synthetic === 'steer') items.push({ kind: 'user', id, text: stripRevertNote(text), images, ts, steered: synthetic === 'steer' });
      // nudges, interrupt markers and tool image carriers are notes to the model, not part of the conversation
    } else if (role === 'assistant') {
      items.push({
        kind: 'assistant', id, thinking: str(m['reasoning_content']), text: str(m['content']), done: true, interrupted: meta['interrupted'] === true, ts,
        thinkingMs: null, thinkingFrom: null,
      });
      for (const call of Array.isArray(m['tool_calls']) ? m['tool_calls'] : []) {
        if (!isDict(call)) continue;
        const fn = isDict(call['function']) ? call['function'] : {};
        const callId = str(call['id']);
        if (!callId || tools.has(callId)) continue;
        const tool = newTool(callId, str(fn['name'], 'tool'), parseArgs(fn['arguments']), ts);
        tools.set(callId, tool);
        items.push(tool);
      }
    } else if (role === 'tool') {
      const callId = str(m['tool_call_id']);
      let tool = tools.get(callId);
      if (!tool) {
        tool = newTool(callId || id, str(m['name'], 'tool'), {}, ts);
        tools.set(tool.id, tool);
        items.push(tool);
      }
      const outcome = strOrNull(meta['outcome']);
      tool.outcome = outcome;
      tool.output = str(m['content']);
      tool.status = statusOfOutcome(outcome, meta['isError'] !== true);
      tool.images = Array.isArray(m['images']) ? m['images'].length : 0;
      const media = mediaResultOf(meta['media']);
      if (media) tool.media = media;
    }
  });
  return { ...emptyTranscript(), session: t.session, sessionSeq: t.session.last_seq, seedSeq: t.session.last_seq, items, todos: t.todos };
}

// ---------------------------------------------------------------- folding events

function indexOf(items: readonly Item[], kind: Item['kind'], id: string): number {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i] as Item;
    if (item.kind === kind && item.id === id) return i;
  }
  return -1;
}

function replaceAt(items: readonly Item[], index: number, item: Item): Item[] {
  const next = items.slice();
  next[index] = item;
  return next;
}

function patchTool(state: Transcript, id: string, patch: (tool: ToolItem) => ToolItem): Transcript {
  const index = indexOf(state.items, 'tool', id);
  if (index < 0) return state;
  return { ...state, items: replaceAt(state.items, index, patch(state.items[index] as ToolItem)) };
}

const LIVE_OUTPUT_MAX = 200_000;
const BUSY: ReadonlySet<string> = new Set(['queued', 'running', 'awaiting_permission', 'awaiting_input']);
export const isBusy = (state: string | undefined): boolean => state !== undefined && BUSY.has(state);

function applySubagentEvent(state: Transcript, ev: AgentHarnessEvent): Transcript {
  const index = state.items.findIndex((item) => item.kind === 'tool' && item.subagent?.id === ev.agentId);
  if (index < 0) return state;
  const tool = state.items[index] as ToolItem;
  const sub = tool.subagent as ToolSubagent;
  let next: ToolSubagent | null = null;
  if (ev.type === 'tool_call_started') next = { ...sub, activity: str(ev['summary']) || str(ev['name']), toolCalls: sub.toolCalls + 1 };
  else if (ev.type === 'status_changed' && ev['status'] === 'thinking') next = { ...sub, activity: 'Thinking' };
  else if (ev.type === 'permission_requested') next = { ...sub, activity: `Waiting for approval: ${str(ev['summary'])}` };
  if (!next) return state;
  return { ...state, items: replaceAt(state.items, index, { ...tool, subagent: next }) };
}

function applyAgentEvent(state: Transcript, seq: number, ev: AgentHarnessEvent): Transcript {
  if (typeof ev.parentAgentId === 'string' && ev.parentAgentId !== '') return applySubagentEvent(state, ev);
  /** At or below the seed: the transcript already holds the outcome of this event. */
  const history = seq <= state.seedSeq;
  const ts = num(ev.ts);

  switch (ev.type) {
    case 'user_message': {
      const raw = str(ev['messageId']);
      const id = raw && raw !== 'undefined' ? raw : `user-${seq}`;
      const steered = ev['steered'] === true;
      const index = indexOf(state.items, 'user', id);
      if (index >= 0) {
        const old = state.items[index] as UserItem;
        return old.steered === steered ? state : { ...state, items: replaceAt(state.items, index, { ...old, steered }) };
      }
      if (history) return state;
      return { ...state, items: [...state.items, { kind: 'user', id, text: str(ev['text']), images: num(ev['imageCount']) ?? 0, ts, steered }] };
    }

    case 'turn_started':
      return state.retry ? { ...state, retry: null } : state;

    case 'status_changed': {
      const status = str(ev['status']);
      const ended = status === 'done' || status === 'error' || status === 'aborted' || status === 'idle';
      return {
        ...state,
        activity: { status, detail: strOrNull(ev['detail']) },
        ...(ended ? { streamingId: null, queue: null, retry: null } : {}),
      };
    }

    case 'queue_position': {
      const position = num(ev['position']) ?? 0;
      return { ...state, queue: position > 0 ? position : null };
    }

    case 'thinking_delta':
    case 'text_delta': {
      const id = str(ev['messageId']);
      const chunk = str(ev['text']);
      if (!id || chunk === '') return state;
      const thinking = ev.type === 'thinking_delta';
      const index = indexOf(state.items, 'assistant', id);
      if (index < 0) {
        const item: AssistantItem = {
          kind: 'assistant', id, thinking: thinking ? chunk : '', text: thinking ? '' : chunk, done: false, interrupted: false, ts,
          thinkingMs: null, thinkingFrom: thinking ? ts : null,
        };
        return { ...state, items: [...state.items, item], streamingId: id, queue: null, retry: null };
      }
      const old = state.items[index] as AssistantItem;
      if (old.done) return state;
      const item: AssistantItem = thinking
        ? { ...old, thinking: old.thinking + chunk, thinkingFrom: old.thinkingFrom ?? ts }
        : { ...old, text: old.text + chunk, thinkingMs: old.thinkingMs ?? (old.thinkingFrom !== null && ts !== null ? Math.max(0, ts - old.thinkingFrom) : null) };
      return { ...state, items: replaceAt(state.items, index, item), streamingId: id };
    }

    case 'message_done': {
      const id = str(ev['messageId']);
      const message = isDict(ev['message']) ? ev['message'] : {};
      const index = indexOf(state.items, 'assistant', id);
      const old = index >= 0 ? (state.items[index] as AssistantItem) : null;
      const streamingId = state.streamingId === id ? null : state.streamingId;
      if (history) {
        // A draft built from old deltas whose message the transcript no longer has (compacted away): drop it.
        if (old && !old.done) return { ...state, items: state.items.filter((_, i) => i !== index), streamingId };
        return state;
      }
      const thinking = str(message['reasoning_content']);
      const item: AssistantItem = {
        kind: 'assistant', id, thinking, text: str(message['content']), done: true, interrupted: ev['interrupted'] === true, ts: ts ?? old?.ts ?? null,
        thinkingMs: old?.thinkingMs ?? (old?.thinkingFrom != null && ts !== null && thinking ? Math.max(0, ts - old.thinkingFrom) : null),
        thinkingFrom: old?.thinkingFrom ?? null,
      };
      let items = old ? replaceAt(state.items, index, item) : [...state.items, item];
      // The calls the model asked for become cards at once, so they show before the harness starts them.
      const at = old ? index : items.length - 1;
      const added: ToolItem[] = [];
      for (const call of Array.isArray(message['tool_calls']) ? message['tool_calls'] : []) {
        if (!isDict(call)) continue;
        const callId = str(call['id']);
        if (!callId || indexOf(items, 'tool', callId) >= 0 || added.some((tool) => tool.id === callId)) continue;
        const fn = isDict(call['function']) ? call['function'] : {};
        added.push(newTool(callId, str(fn['name'], 'tool'), parseArgs(fn['arguments']), ts));
      }
      if (added.length > 0) items = [...items.slice(0, at + 1), ...added, ...items.slice(at + 1)];
      return { ...state, items, streamingId };
    }

    case 'tool_call_started': {
      const id = str(ev['toolCallId']);
      const args = isDict(ev['args']) ? ev['args'] : {};
      const name = str(ev['name'], 'tool');
      const index = indexOf(state.items, 'tool', id);
      if (index < 0) {
        if (history || !id) return state;
        const tool: ToolItem = { ...newTool(id, name, args, ts), summary: str(ev['summary']) || summarizeTool(name, args), risk: strOrNull(ev['risk']), status: 'running' };
        return { ...state, items: [...state.items, tool] };
      }
      return patchTool(state, id, (tool) => ({
        ...tool, name, args, summary: str(ev['summary']) || tool.summary, risk: strOrNull(ev['risk']) ?? tool.risk,
        status: isFinal(tool.status) || tool.status === 'awaiting' ? tool.status : 'running', ts: tool.ts ?? ts,
      }));
    }

    case 'tool_call_progress': {
      const chunk = str(ev['chunk']);
      const progress = mediaProgressOf(ev['data']);
      if (chunk === '' && !progress) return state;
      return patchTool(state, str(ev['toolCallId']), (tool) => {
        if (isFinal(tool.status)) return tool;
        // A media tool's chunk is the same sentence as its data: keep the latest, not a log of them.
        if (progress) return { ...tool, mediaProgress: progress, live: chunk || progress.message };
        const live = tool.live + chunk;
        return { ...tool, live: live.length > LIVE_OUTPUT_MAX ? live.slice(-LIVE_OUTPUT_MAX) : live };
      });
    }

    case 'tool_call_finished': {
      const id = str(ev['toolCallId']);
      const meta = isDict(ev['meta']) ? ev['meta'] : {};
      const outcome = strOrNull(ev['outcome']);
      const finish = (tool: ToolItem): ToolItem => ({
        ...tool,
        status: statusOfOutcome(outcome, ev['ok'] === true),
        outcome,
        output: str(ev['output']),
        durationMs: num(ev['durationMs']),
        diff: strOrNull(meta['diff']) ?? tool.diff,
        exitCode: num(meta['exitCode']) ?? tool.exitCode,
        images: num(ev['imageCount']) ?? tool.images,
        media: mediaResultOf(meta['media']) ?? tool.media ?? null,
        mediaProgress: null,
        checkpoint: strOrNull(meta['checkpoint']) ?? tool.checkpoint ?? null,
      });
      if (indexOf(state.items, 'tool', id) >= 0) return patchTool(state, id, finish);
      if (history || !id) return state;
      return { ...state, items: [...state.items, finish(newTool(id, str(ev['name'], 'tool'), {}, ts))] };
    }

    case 'permission_requested':
      return patchTool(state, str(ev['toolCallId']), (tool) => (isFinal(tool.status) ? tool : { ...tool, status: 'awaiting', summary: str(ev['summary']) || tool.summary, risk: strOrNull(ev['risk']) ?? tool.risk }));

    case 'permission_resolved': {
      const raw = str(ev['decision']);
      const decision: ToolDecision = {
        decision: raw === 'deny' ? 'deny' : raw === 'allow_always' ? 'allow_always' : 'allow_once',
        scope: ev['scope'] === 'persistent' ? 'persistent' : ev['scope'] === 'session' ? 'session' : null,
        rule: strOrNull(ev['rule']),
        feedback: strOrNull(ev['feedback']),
      };
      return patchTool(state, str(ev['toolCallId']), (tool) => ({ ...tool, decision, status: isFinal(tool.status) ? tool.status : 'running' }));
    }

    case 'ask_user':
      return patchTool(state, str(ev['toolCallId']), (tool) => ({
        ...tool,
        status: isFinal(tool.status) ? tool.status : 'awaiting',
        question: {
          requestId: str(ev['requestId']), question: str(ev['question']), options: Array.isArray(ev['options']) ? ev['options'].filter((o): o is string => typeof o === 'string') : [],
          allowMultiple: ev['allowMultiple'] === true, answer: tool.question?.answer ?? null, cancelled: tool.question?.cancelled ?? false,
        },
      }));

    case 'ask_user_resolved': {
      const raw = ev['answer'];
      const answer = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.filter((o): o is string => typeof o === 'string') : null;
      return patchTool(state, str(ev['toolCallId']), (tool) => ({
        ...tool,
        status: isFinal(tool.status) ? tool.status : 'running',
        question: {
          requestId: str(ev['requestId']), question: tool.question?.question ?? str(tool.args['question']), options: tool.question?.options ?? [],
          allowMultiple: tool.question?.allowMultiple ?? false, answer, cancelled: ev['cancelled'] === true,
        },
      }));
    }

    case 'todo_updated': {
      if (history || !Array.isArray(ev['todos'])) return state;
      const todos: TodoItem[] = [];
      for (const todo of ev['todos']) {
        if (!isDict(todo)) continue;
        const status = todo['status'];
        todos.push({ id: str(todo['id'], String(todos.length)), content: str(todo['content']), status: status === 'completed' || status === 'in_progress' ? status : 'pending' });
      }
      return { ...state, todos };
    }

    case 'usage': {
      const tokens = num(ev['contextTokens']);
      const window = num(ev['contextWindow']);
      return tokens !== null && window !== null && window > 0 ? { ...state, context: { tokens, window } } : state;
    }

    case 'llm_retry':
      return history ? state : { ...state, retry: { attempt: num(ev['attempt']) ?? 1, delayMs: num(ev['delayMs']) ?? 0, reason: str(ev['reason']) } };

    case 'context_compacted': {
      if (history || indexOf(state.items, 'notice', ev.id) >= 0) return state;
      const before = num(ev['beforeTokens']);
      const after = num(ev['afterTokens']);
      const title = before !== null && after !== null ? `Context compacted: ${before.toLocaleString('en-US')} to ${after.toLocaleString('en-US')} tokens` : 'Context compacted';
      return { ...state, items: [...state.items, { kind: 'notice', id: ev.id, tone: 'info', title, text: str(ev['summary']), ts }] };
    }

    case 'subagent_started':
      return patchTool(state, str(ev['toolCallId']), (tool) => ({
        ...tool,
        subagent: tool.subagent ?? { id: str(ev['subagentId']), description: str(ev['description']), status: 'running', activity: 'Starting', toolCalls: 0, report: null, durationMs: null },
      }));

    case 'subagent_finished':
      return patchTool(state, str(ev['toolCallId']), (tool) => ({
        ...tool,
        subagent: {
          id: str(ev['subagentId']), description: tool.subagent?.description ?? '', status: ev['ok'] === true ? 'ok' : 'failed', activity: '',
          toolCalls: tool.subagent?.toolCalls ?? 0, report: str(ev['report']), durationMs: num(ev['durationMs']),
        },
      }));

    case 'hook_finished': {
      if (history || indexOf(state.items, 'notice', ev.id) >= 0) return state;
      const notice = hookNotice(ev, ts);
      return notice ? { ...state, items: [...state.items, notice] } : state;
    }

    case 'error': {
      if (history || indexOf(state.items, 'notice', ev.id) >= 0) return state;
      return { ...state, items: [...state.items, { kind: 'notice', id: ev.id, tone: 'danger', title: ev['fatal'] === true ? 'The run failed' : 'Something went wrong', text: str(ev['message']), ts }] };
    }

    default:
      // session_title, permission_mode_changed and mcp_status are reflected in the session row.
      return state;
  }
}

/** Fold one message of the event stream into the transcript. */
export function applyEvent(state: Transcript, ev: AgentStreamEvent): Transcript {
  if (ev.kind === 'session') {
    // The snapshot is always current. Replayed rows are older than it and must not move the state backwards.
    if (!ev.snapshot && ev.seq < state.sessionSeq) return ev.seq > state.cursor ? { ...state, cursor: ev.seq } : state;
    const busy = isBusy(ev.session.state);
    return {
      ...state,
      session: ev.session,
      sessionSeq: Math.max(state.sessionSeq, ev.seq),
      cursor: ev.snapshot ? state.cursor : Math.max(state.cursor, ev.seq),
      ...(busy ? {} : { streamingId: null, queue: null, retry: null }),
    };
  }
  if (ev.seq <= state.cursor) return state;
  const next = ev.kind === 'run' ? { ...state, run: ev.run } : applyAgentEvent(state, ev.seq, ev.event);
  return { ...next, cursor: ev.seq };
}

export function applyEvents(state: Transcript, events: readonly AgentStreamEvent[]): Transcript {
  let next = state;
  for (const ev of events) next = applyEvent(next, ev);
  return next;
}

// ---------------------------------------------------------------- derived views

export interface AgentBlock {
  kind: 'agent';
  id: string;
  parts: (AssistantItem | ToolItem)[];
}
export type Block = UserItem | NoticeItem | AgentBlock;

/**
 * Consecutive assistant messages and tool cards read as one turn of the agent. Pass the previous result as `prev`: a
 * turn whose parts are the same objects as before is returned as the same block object, so a memoised turn does not
 * draw again while another one streams.
 */
export function groupItems(items: readonly Item[], prev?: readonly Block[]): Block[] {
  const out: Block[] = [];
  let open: AgentBlock | null = null;
  for (const item of items) {
    if (item.kind === 'assistant' || item.kind === 'tool') {
      if (item.kind === 'assistant' && item.done && item.text === '' && item.thinking === '') continue;
      if (!open) {
        open = { kind: 'agent', id: `block-${item.id}`, parts: [] };
        out.push(open);
      }
      open.parts.push(item);
    } else {
      open = null;
      out.push(item);
    }
  }
  if (!prev?.length) return out;
  const before = new Map<string, AgentBlock>();
  for (const block of prev) if (block.kind === 'agent') before.set(block.id, block);
  return out.map((block) => {
    if (block.kind !== 'agent') return block;
    const old = before.get(block.id);
    return old && old.parts.length === block.parts.length && old.parts.every((part, i) => part === block.parts[i]) ? old : block;
  });
}

/** What a tool card should say given whether the session is still working: a call that never finished was stopped. */
export function shownStatus(tool: ToolItem, busy: boolean): ToolStatus {
  return !busy && !isFinal(tool.status) ? 'aborted' : tool.status;
}

export interface TouchedFile {
  path: string;
  read: number;
  edit: number;
  write: number;
}

/** Absolute sandbox paths (`/…/projects/prj_x/src/a.ts`) read better relative to the project. Works inside sentences too. */
const stripRoot = (text: string): string => text.replace(/(^|[\s"'`(])\/[^\s"'`]*?\/projects\/prj_[A-Za-z0-9]+(?:\/|(?=[\s"'`).,:]|$))/g, '$1').replace(/^\.\//, '');

/** A path or a sentence from the server with the project's own directory removed. */
export function projectPath(path: string): string {
  return stripRoot(path);
}

/** The project file a read / write / edit call names (cached per tool item: the scan runs on every streamed frame). */
const toolFiles = new WeakMap<ToolItem, { raw: unknown; path: string | null }>();
function fileOfTool(item: ToolItem): string | null {
  const raw = item.args['path'];
  const hit = toolFiles.get(item);
  if (hit && hit.raw === raw) return hit.path;
  const path = typeof raw !== 'string' || raw === '' || !['read', 'write', 'edit', 'multi_edit'].includes(item.name) ? null : stripRoot(raw);
  toolFiles.set(item, { raw, path });
  return path;
}

export function touchedFiles(items: readonly Item[]): { files: TouchedFile[]; tools: [string, number][] } {
  const files = new Map<string, TouchedFile>();
  const tools = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== 'tool') continue;
    tools.set(item.name, (tools.get(item.name) ?? 0) + 1);
    const path = fileOfTool(item);
    if (path === null) continue;
    const entry = files.get(path) ?? { path, read: 0, edit: 0, write: 0 };
    if (item.name === 'read') entry.read++;
    else if (item.name === 'write') entry.write++;
    else entry.edit++;
    files.set(path, entry);
  }
  return {
    files: [...files.values()].sort((a, b) => b.edit + b.write - (a.edit + a.write) || a.path.localeCompare(b.path)),
    tools: [...tools.entries()].sort((a, b) => b[1] - a[1]),
  };
}

const HOOK_WHEN: Record<string, string> = { pre_tool: 'before', post_tool: 'after', session_start: 'at session start', run_end: 'at the end' };

/**
 * A user hook ran (docs/HOOKS.md). Quiet successes around tool calls are left out (a formatter after every edit would
 * flood the transcript); blocks, failures, skips and the session-start and end-of-run hooks are shown.
 */
export function hookNotice(ev: { id: string; [key: string]: unknown }, ts: number | null): NoticeItem | null {
  const event = str(ev['hookEvent']);
  const name = str(ev['name']) || 'hook';
  const tool = str(ev['tool']) || 'a tool';
  const skipped = str(ev['skipped']);
  const exit = num(ev['exitCode']);
  const timedOut = ev['timedOut'] === true;
  const blocked = ev['blocked'] === true;
  const failed = !skipped && (timedOut || exit !== 0);
  const aroundTool = event === 'pre_tool' || event === 'post_tool';
  if (aroundTool && !failed && !blocked && !skipped) return null;
  const when = aroundTool ? `${HOOK_WHEN[event]} ${tool}` : (HOOK_WHEN[event] ?? '');
  const title = blocked
    ? `Hook "${name}" stopped ${tool}`
    : skipped
      ? `Hook "${name}" skipped`
      : timedOut
        ? `Hook "${name}" timed out ${when}`
        : failed
          ? `Hook "${name}" failed ${when}`
          : `Hook "${name}" ran ${when}`;
  const text = skipped || [str(ev['output']).trim(), exit !== null && exit !== 0 ? `exit code ${exit}` : ''].filter(Boolean).join('\n');
  return { kind: 'notice', id: ev.id, tone: blocked || failed ? 'warn' : 'info', title, text, ts, icon: 'hook' };
}
