/**
 * Turns the harness event stream into the transcript the UI renders. Pure and immutable: `applyEvent` returns a
 * new transcript and never changes its input, so the same reducer serves live sessions, replay from the event log
 * after a restart, fleet agents and sub-agents (which nest their own transcript inside the tool call that spawned
 * them).
 */
import type { AgentStatus, HarnessEvent, PermissionMode, PermissionRequest, TodoItem, Usage } from './types.js';
import { mediaProgressOf, type MediaProgressData } from './media.js';
import { describeModelError } from './model-errors.js';

export type ToolState = 'pending' | 'running' | 'ok' | 'error' | 'denied' | 'invalid_args' | 'unknown_tool' | 'aborted' | 'interrupted';

export interface PermissionView {
  request: PermissionRequest;
  decision: 'allow_once' | 'allow_always' | 'deny' | null;
  scope?: string;
  rule?: string;
  feedback?: string;
}

export interface QuestionView {
  requestId: string;
  question: string;
  options: string[];
  allowMultiple: boolean;
  /** `plan`: a plan from `exit_plan` waiting for approval (plan mode). */
  kind?: 'plan';
  answer: string | string[] | null;
  cancelled: boolean;
  answered: boolean;
}

export interface SubagentView {
  id: string;
  description: string;
  prompt: string;
  depth: number;
  done: boolean;
  ok: boolean | null;
  status: string | null;
  report: string | null;
  usage: Usage | null;
  durationMs: number | null;
  transcript: Transcript;
  /** Named profile it runs with (docs/AGENT-PROFILES.md); absent for a general sub-agent. */
  profile?: string;
  /** Model of a profile that names its own. */
  model?: string;
}

export interface UserItem {
  kind: 'user';
  id: string;
  ts: number;
  text: string;
  imageCount: number;
  steered: boolean;
}

export interface AssistantItem {
  kind: 'assistant';
  id: string;
  ts: number;
  text: string;
  thinking: string;
  streaming: boolean;
  interrupted: boolean;
  finishReason: string | null;
  /** Milliseconds spent thinking before the first visible text or tool call; null when unknown (replay). */
  thinkingMs: number | null;
  thinkingStartedAt: number | null;
}

export interface ToolItem {
  kind: 'tool';
  id: string;
  ts: number;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  risk: string;
  state: ToolState;
  /** Final result text as the model saw it. */
  output: string;
  /** Live stdout / stderr / info while running (tail kept). */
  live: string;
  meta: Record<string, unknown> | null;
  /** Media tools: the latest `tool_call_progress.data` (stage, progress, queue place); `meta.media` holds the result. */
  mediaProgress?: MediaProgressData | null;
  durationMs: number | null;
  imageCount: number;
  permission: PermissionView | null;
  /** Auto mode's reviewer decided this call (`permission_reviewed`). */
  reviewed?: { decision: 'allow' | 'ask'; reason: string; model: string } | null;
  question: QuestionView | null;
  subagents: SubagentView[];
}

export interface NoticeItem {
  kind: 'notice';
  id: string;
  ts: number;
  /** `key`, `scope` and `rate`: a model call refused with 401, 403 or 429 (shared/model-errors.ts). */
  icon: 'compact' | 'error' | 'retry' | 'mode' | 'info' | 'hook' | 'key' | 'scope' | 'rate';
  tone: 'neutral' | 'warn' | 'danger' | 'info';
  title: string;
  detail: string;
  /** What to do about it, in plain words (shown under the notice). */
  hint?: string;
}

export type TranscriptItem = UserItem | AssistantItem | ToolItem | NoticeItem;

/** One model request of this agent, from its `usage` event (for the Usage charts). */
export interface RequestUsage {
  ts: number;
  /** Prompt tokens, cached part included. */
  prompt: number;
  cached: number;
  output: number;
}

/** Requests kept per transcript for the charts; older ones fall off the front. */
export const REQUEST_LOG_MAX = 400;

export interface Transcript {
  rootAgentId: string | null;
  items: TranscriptItem[];
  status: AgentStatus;
  statusDetail: string;
  todos: TodoItem[];
  usage: { last: Usage; total: Usage; totalWithSubagents: Usage } | null;
  /** This agent's own requests, oldest first (sub-agents keep theirs in their own transcript). */
  requestLog: RequestUsage[];
  contextTokens: number;
  contextWindow: number;
  /** Position in the model queue while waiting; null when not waiting. */
  queuePosition: number | null;
  queueSource: 'server' | 'client' | null;
  retry: { attempt: number; delayMs: number; reason: string } | null;
  pendingPermissions: PermissionRequest[];
  pendingQuestion: QuestionView | null;
  turn: number;
  title: string | null;
  mode: PermissionMode | null;
  compactions: number;
  lastSeq: number;
  /** Where each sub-agent hangs: sub-agent id -> the agent and tool call that spawned it. */
  subs: Record<string, { parentAgentId: string; toolCallId: string }>;
}

export function emptyTranscript(): Transcript {
  return {
    rootAgentId: null,
    items: [],
    status: 'idle',
    statusDetail: '',
    todos: [],
    usage: null,
    requestLog: [],
    contextTokens: 0,
    contextWindow: 0,
    queuePosition: null,
    queueSource: null,
    retry: null,
    pendingPermissions: [],
    pendingQuestion: null,
    turn: 0,
    title: null,
    mode: null,
    compactions: 0,
    lastSeq: 0,
    subs: {},
  };
}

const LIVE_CAP = 80_000;

function replaceItem<T extends TranscriptItem>(t: Transcript, index: number, item: T): Transcript {
  const items = t.items.slice();
  items[index] = item;
  return { ...t, items };
}

function findLast(t: Transcript, pred: (item: TranscriptItem) => boolean): number {
  for (let i = t.items.length - 1; i >= 0; i--) if (pred(t.items[i]!)) return i;
  return -1;
}

function toolIndex(t: Transcript, toolCallId: string): number {
  return findLast(t, (it) => it.kind === 'tool' && it.id === toolCallId);
}

function newTool(id: string, ts: number, patch: Partial<ToolItem>): ToolItem {
  return {
    kind: 'tool',
    id,
    ts,
    name: 'tool',
    args: {},
    summary: '',
    risk: 'read',
    state: 'pending',
    output: '',
    live: '',
    meta: null,
    durationMs: null,
    imageCount: 0,
    permission: null,
    question: null,
    subagents: [],
    ...patch,
  };
}

function upsertTool(t: Transcript, id: string, ts: number, fn: (tool: ToolItem) => ToolItem, create: Partial<ToolItem> = {}): Transcript {
  const i = toolIndex(t, id);
  if (i < 0) return { ...t, items: [...t.items, fn(newTool(id, ts, create))] };
  return replaceItem(t, i, fn(t.items[i] as ToolItem));
}

function assistantIndex(t: Transcript, messageId: string): number {
  return findLast(t, (it) => it.kind === 'assistant' && it.id === messageId);
}

function ensureAssistant(t: Transcript, messageId: string, ts: number): [Transcript, number] {
  const i = assistantIndex(t, messageId);
  if (i >= 0) return [t, i];
  const item: AssistantItem = { kind: 'assistant', id: messageId, ts, text: '', thinking: '', streaming: true, interrupted: false, finishReason: null, thinkingMs: null, thinkingStartedAt: null };
  return [{ ...t, items: [...t.items, item] }, t.items.length];
}

function notice(t: Transcript, e: HarnessEvent, n: Omit<NoticeItem, 'kind' | 'id' | 'ts'>): Transcript {
  return { ...t, items: [...t.items, { kind: 'notice', id: e.id, ts: e.ts, ...n }] };
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

const HOOK_WHEN: Record<string, string> = { pre_tool: 'before', post_tool: 'after', session_start: 'at session start', run_end: 'at the end' };

/**
 * A user hook ran (docs/HOOKS.md). Quiet successes around tool calls are not shown (a formatter after every edit
 * would flood the transcript); blocks, failures, skips and the start/end hooks are.
 */
function hookNotice(t: Transcript, e: Extract<HarnessEvent, { type: 'hook_finished' }>): Transcript {
  const failed = !e.skipped && (e.timedOut || e.exitCode !== 0);
  const aroundTool = e.hookEvent === 'pre_tool' || e.hookEvent === 'post_tool';
  if (aroundTool && !failed && !e.blocked && !e.skipped) return t;
  const when = aroundTool ? `${HOOK_WHEN[e.hookEvent]} ${e.tool ?? 'a tool'}` : HOOK_WHEN[e.hookEvent];
  const title = e.blocked
    ? `Hook "${e.name}" stopped ${e.tool ?? 'a tool'}`
    : e.skipped
      ? `Hook "${e.name}" skipped`
      : e.timedOut
        ? `Hook "${e.name}" timed out ${when}`
        : failed
          ? `Hook "${e.name}" failed ${when}`
          : `Hook "${e.name}" ran ${when}`;
  const output = e.output.trim().split('\n').slice(-3).join(' · ');
  const detail = e.skipped ?? [output, e.exitCode !== null && e.exitCode !== 0 ? `exit code ${e.exitCode}` : '', `${(e.durationMs / 1000).toFixed(1)} s`].filter(Boolean).join(' · ');
  return notice(t, e, { icon: 'hook', tone: e.blocked || failed ? 'warn' : e.skipped ? 'neutral' : 'info', title, detail: detail.length > 300 ? `${detail.slice(0, 299)}…` : detail });
}

/** Apply one event to the transcript it belongs to (the root or a sub-agent's). */
function reduce(t: Transcript, e: HarnessEvent): Transcript {
  switch (e.type) {
    case 'status_changed': {
      const waiting = e.status === 'thinking' || e.status === 'streaming';
      return { ...t, status: e.status, statusDetail: e.detail ?? '', ...(waiting ? {} : { queuePosition: null, queueSource: null }) };
    }
    case 'user_message':
      return { ...t, items: [...t.items, { kind: 'user', id: e.messageId, ts: e.ts, text: e.text, imageCount: e.imageCount, steered: e.steered }] };
    case 'turn_started':
      return { ...t, turn: e.turn };
    case 'thinking_delta': {
      const [t2, i] = ensureAssistant(t, e.messageId, e.ts);
      const a = t2.items[i] as AssistantItem;
      const next = replaceItem(t2, i, { ...a, thinking: a.thinking + e.text, thinkingStartedAt: a.thinkingStartedAt ?? e.ts });
      return next.queuePosition === null && next.retry === null ? next : { ...next, queuePosition: null, queueSource: null, retry: null };
    }
    case 'text_delta': {
      const [t2, i] = ensureAssistant(t, e.messageId, e.ts);
      const a = t2.items[i] as AssistantItem;
      const thinkingMs = a.thinkingMs ?? (a.thinkingStartedAt !== null ? e.ts - a.thinkingStartedAt : null);
      const next = replaceItem(t2, i, { ...a, text: a.text + e.text, thinkingMs });
      return next.queuePosition === null && next.retry === null ? next : { ...next, queuePosition: null, queueSource: null, retry: null };
    }
    case 'message_done': {
      const [t2, i] = ensureAssistant(t, e.messageId, e.ts);
      const a = t2.items[i] as AssistantItem;
      const content = typeof e.message.content === 'string' ? e.message.content : '';
      const thinking = a.thinking || e.message.reasoning_content || '';
      const text = a.text || content;
      const thinkingMs = a.thinkingMs ?? (a.thinkingStartedAt !== null ? e.ts - a.thinkingStartedAt : null);
      // A message with neither text nor thinking (pure tool calls) leaves nothing to show.
      if (!text.trim() && !thinking.trim()) return { ...t2, items: t2.items.filter((_, j) => j !== i), queuePosition: null, retry: null };
      return { ...replaceItem(t2, i, { ...a, text, thinking, streaming: false, interrupted: e.interrupted, finishReason: e.finishReason, thinkingMs }), queuePosition: null, retry: null };
    }
    case 'tool_call_started':
      return upsertTool(t, e.toolCallId, e.ts, (tool) => ({ ...tool, name: e.name, args: e.args, summary: e.summary, risk: e.risk, state: tool.state === 'pending' ? 'running' : tool.state }), { state: 'running' });
    case 'tool_call_progress': {
      const i = toolIndex(t, e.toolCallId);
      if (i < 0) return t;
      const tool = t.items[i] as ToolItem;
      let live = tool.live + e.chunk;
      if (live.length > LIVE_CAP) live = live.slice(live.length - LIVE_CAP);
      const progress = mediaProgressOf((e as { data?: unknown }).data);
      return replaceItem(t, i, progress ? { ...tool, live, mediaProgress: progress } : { ...tool, live });
    }
    case 'tool_call_finished':
      return upsertTool(
        t,
        e.toolCallId,
        e.ts,
        (tool) => ({
          ...tool,
          name: tool.name === 'tool' ? e.name : tool.name,
          state: e.outcome === 'ok' ? 'ok' : e.outcome,
          output: e.output,
          meta: e.meta ?? null,
          durationMs: e.durationMs,
          imageCount: e.imageCount,
          subagents: tool.subagents.map((s) => (s.done ? s : { ...s, done: true, ok: s.ok ?? e.ok })),
        }),
        { name: e.name },
      );
    case 'permission_requested': {
      const request: PermissionRequest = {
        requestId: e.requestId,
        toolCallId: e.toolCallId,
        tool: e.tool,
        risk: e.risk,
        summary: e.summary,
        reason: e.reason,
        dangerous: e.dangerous,
        suggestedRule: e.suggestedRule,
        args: e.args,
      };
      const next = upsertTool(t, e.toolCallId, e.ts, (tool) => ({ ...tool, permission: { request, decision: null } }), { name: e.tool, args: e.args, summary: e.summary, risk: e.risk });
      return { ...next, pendingPermissions: [...t.pendingPermissions.filter((p) => p.requestId !== e.requestId), request] };
    }
    case 'permission_reviewed':
      return upsertTool(t, e.toolCallId, e.ts, (tool) => ({ ...tool, reviewed: { decision: e.decision, reason: e.reason, model: e.model } }), { name: e.tool, summary: e.summary });
    case 'permission_resolved': {
      const next = upsertTool(t, e.toolCallId, e.ts, (tool) =>
        tool.permission
          ? { ...tool, state: e.decision === 'deny' && tool.state === 'pending' ? 'denied' : tool.state, permission: { ...tool.permission, decision: e.decision, scope: e.scope, rule: e.rule, feedback: e.feedback } }
          : tool,
      );
      return { ...next, pendingPermissions: t.pendingPermissions.filter((p) => p.requestId !== e.requestId) };
    }
    case 'ask_user': {
      const question: QuestionView = { requestId: e.requestId, question: e.question, options: e.options, allowMultiple: e.allowMultiple, ...(e.kind === 'plan' ? { kind: 'plan' as const } : {}), answer: null, cancelled: false, answered: false };
      const next = upsertTool(t, e.toolCallId, e.ts, (tool) => ({ ...tool, question, state: tool.state === 'pending' ? 'running' : tool.state }), { name: 'ask_user', summary: e.question });
      return { ...next, pendingQuestion: question };
    }
    case 'ask_user_resolved': {
      const next = upsertTool(t, e.toolCallId, e.ts, (tool) => (tool.question ? { ...tool, question: { ...tool.question, answer: e.answer, cancelled: e.cancelled, answered: true } } : tool));
      return { ...next, pendingQuestion: t.pendingQuestion?.requestId === e.requestId ? null : t.pendingQuestion };
    }
    case 'todo_updated':
      return { ...t, todos: e.todos };
    case 'usage': {
      const req: RequestUsage = { ts: e.ts, prompt: e.last.promptTokens, cached: e.last.cachedTokens, output: e.last.completionTokens };
      const log = t.requestLog.length >= REQUEST_LOG_MAX ? [...t.requestLog.slice(1 - REQUEST_LOG_MAX), req] : [...t.requestLog, req];
      return { ...t, usage: { last: e.last, total: e.total, totalWithSubagents: e.totalWithSubagents }, requestLog: log, contextTokens: e.contextTokens, contextWindow: e.contextWindow };
    }
    case 'queue_position':
      return { ...t, queuePosition: e.position > 0 ? e.position : null, queueSource: e.position > 0 ? e.source : null };
    case 'llm_retry':
      return { ...t, retry: { attempt: e.attempt, delayMs: e.delayMs, reason: e.reason } };
    case 'context_compacted':
      return {
        ...notice(t, e, {
          icon: 'compact',
          tone: 'info',
          title: e.removedMessages > 0 ? 'Conversation compacted' : 'Old tool results shortened',
          detail: `${fmtTokens(e.beforeTokens)} → ${fmtTokens(e.afterTokens)} tokens${e.removedMessages > 0 ? ` · ${e.removedMessages} earlier messages summarised` : ''}${e.reason === 'overflow' ? ' · the model ran out of context' : e.reason === 'manual' ? ' · requested' : ''}`,
        }),
        compactions: t.compactions + 1,
        contextTokens: e.afterTokens,
      };
    case 'permission_mode_changed':
      if (t.mode === null || t.mode === e.mode) return { ...t, mode: e.mode };
      return { ...notice(t, e, { icon: 'mode', tone: e.mode === 'bypass' ? 'warn' : 'neutral', title: `Permission mode: ${e.mode === 'bypass' ? "Don't ask" : e.mode === 'auto' ? 'Auto' : e.mode === 'plan' ? 'Plan first' : 'Ask'}`, detail: '' }), mode: e.mode };
    case 'session_title':
      return { ...t, title: e.title };
    case 'hook_finished':
      return hookNotice(t, e);
    case 'error': {
      const detail = `${e.message}${e.code ? ` (${e.code})` : ''}`;
      const refused = describeModelError(e.message, e.code);
      if (refused) return { ...notice(t, e, { icon: refused.kind === 'auth' ? 'key' : refused.kind, tone: e.fatal ? 'danger' : 'warn', title: `${refused.title} (${refused.status})`, detail, hint: refused.hint }), retry: null };
      return { ...notice(t, e, { icon: 'error', tone: e.fatal ? 'danger' : 'warn', title: e.fatal ? 'The run stopped' : 'Something went wrong', detail }), retry: null };
    }
    default:
      return t;
  }
}

/** Rebuild the path from the root down to one sub-agent's transcript, applying `fn` at the leaf. */
function withAgent(root: Transcript, agentId: string, fn: (t: Transcript) => Transcript, depth = 0): Transcript {
  if (agentId === root.rootAgentId || depth > 8) return fn(root);
  const link = root.subs[agentId];
  if (!link) return root;
  return withAgent(
    root,
    link.parentAgentId,
    (parent) => {
      const i = toolIndex(parent, link.toolCallId);
      if (i < 0) return parent;
      const tool = parent.items[i] as ToolItem;
      const subagents = tool.subagents.map((s) => (s.id === agentId ? { ...s, transcript: fn(s.transcript) } : s));
      return replaceItem(parent, i, { ...tool, subagents });
    },
    depth + 1,
  );
}

export function applyEvent(root: Transcript, e: HarnessEvent): Transcript {
  let t = root;
  if (t.rootAgentId === null) t = { ...t, rootAgentId: e.rootAgentId };
  // A resumed session gets a fresh agent (and id) per app run; follow it.
  else if (e.agentId === e.rootAgentId && e.rootAgentId !== t.rootAgentId && !e.parentAgentId) t = { ...t, rootAgentId: e.rootAgentId };
  if (e.agentId === t.rootAgentId && e.seq > t.lastSeq) t = { ...t, lastSeq: e.seq };

  if (e.type === 'subagent_started') {
    const sub: SubagentView = {
      id: e.subagentId,
      description: e.description,
      prompt: e.prompt,
      depth: e.depth,
      done: false,
      ok: null,
      status: null,
      report: null,
      usage: null,
      durationMs: null,
      transcript: { ...emptyTranscript(), rootAgentId: e.subagentId, status: 'thinking' },
      ...(e.profile ? { profile: e.profile } : {}),
      ...(e.model ? { model: e.model } : {}),
    };
    t = { ...t, subs: { ...t.subs, [e.subagentId]: { parentAgentId: e.agentId, toolCallId: e.toolCallId } } };
    return withAgent(t, e.agentId, (parent) => upsertTool(parent, e.toolCallId, e.ts, (tool) => ({ ...tool, subagents: [...tool.subagents.filter((s) => s.id !== sub.id), sub] }), { name: 'agent', state: 'running' }));
  }
  if (e.type === 'subagent_finished') {
    return withAgent(t, e.agentId, (parent) => {
      const i = toolIndex(parent, e.toolCallId);
      if (i < 0) return parent;
      const tool = parent.items[i] as ToolItem;
      const subagents = tool.subagents.map((s) =>
        s.id === e.subagentId ? { ...s, done: true, ok: e.ok, status: e.status, report: e.report, usage: e.usage, durationMs: e.durationMs, transcript: settleTranscript(s.transcript) } : s,
      );
      return replaceItem(parent, i, { ...tool, subagents });
    });
  }
  return withAgent(t, e.agentId, (target) => reduce(target, e));
}

export function applyEvents(root: Transcript, events: readonly HarnessEvent[]): Transcript {
  let t = root;
  for (const e of events) t = applyEvent(t, e);
  return t;
}

/**
 * Mark everything that was in flight as stopped. Used after replaying the log of a session that is not running
 * (the app was closed or crashed mid-run): nothing is streaming, running or waiting any more.
 */
export function settleTranscript(t: Transcript): Transcript {
  let changed = false;
  const items = t.items.map((item): TranscriptItem => {
    if (item.kind === 'assistant' && item.streaming) {
      changed = true;
      return { ...item, streaming: false, interrupted: true };
    }
    if (item.kind === 'tool') {
      const live = item.state === 'running' || item.state === 'pending';
      const subagents = item.subagents.map((s) => (s.done ? s : { ...s, done: true, ok: s.ok ?? false, transcript: settleTranscript(s.transcript) }));
      const openQuestion = item.question && !item.question.answered;
      const openPermission = item.permission && item.permission.decision === null;
      if (!live && !openQuestion && !openPermission && subagents.every((s, i) => s === item.subagents[i])) return item;
      changed = true;
      return {
        ...item,
        state: live ? 'interrupted' : item.state,
        subagents,
        question: openQuestion ? { ...item.question!, cancelled: true, answered: true } : item.question,
        permission: openPermission ? { ...item.permission!, decision: 'deny', feedback: 'The run was interrupted.' } : item.permission,
      };
    }
    return item;
  });
  const running = !['idle', 'done', 'error', 'aborted'].includes(t.status);
  if (!changed && !running && t.pendingPermissions.length === 0 && !t.pendingQuestion && t.queuePosition === null && !t.retry) return t;
  return { ...t, items, status: running ? 'aborted' : t.status, pendingPermissions: [], pendingQuestion: null, queuePosition: null, queueSource: null, retry: null };
}

/** Events that carry no lasting information and are left out of the replay log. */
export function isEphemeral(e: HarnessEvent): boolean {
  // A worker's own deltas (swarm and orchestrator sessions) are as fleeting as the session's.
  if (e.type === 'worker_event') return isEphemeral(e.event);
  return e.type === 'text_delta' || e.type === 'thinking_delta' || e.type === 'tool_call_progress' || e.type === 'queue_position' || e.type === 'llm_retry' || e.type === 'mcp_status';
}

export function isBusy(status: AgentStatus): boolean {
  return status === 'thinking' || status === 'streaming' || status === 'running_tools' || status === 'waiting_permission' || status === 'waiting_user' || status === 'compacting';
}

/** One line describing what the agent is doing, for the sidebar and the composer. */
export function activityLine(t: Transcript): string {
  if (t.queuePosition) return `Waiting for the model · queue position ${t.queuePosition}`;
  if (t.retry) return `Retrying (${t.retry.attempt}) · ${t.retry.reason}`;
  switch (t.status) {
    case 'thinking':
      return 'Thinking';
    case 'streaming':
      return 'Writing';
    case 'running_tools': {
      const i = findLast(t, (it) => it.kind === 'tool' && it.state === 'running');
      const tool = i >= 0 ? (t.items[i] as ToolItem) : null;
      return tool ? tool.summary || `Running ${tool.name}` : 'Running tools';
    }
    case 'waiting_permission':
      return 'Needs your approval';
    case 'waiting_user':
      return t.pendingQuestion?.kind === 'plan' ? 'A plan is waiting for your approval' : 'Has a question for you';
    case 'compacting':
      return 'Compacting the conversation';
    case 'error':
      return 'Stopped with an error';
    case 'aborted':
      return 'Interrupted';
    default:
      return '';
  }
}
