/**
 * Mapping between a fleet that runs on the Moon-Pie server (`Fleet` / `FleetTask` in packages/shared/src/agents.ts)
 * and what the fleet board shows (the harness pool's snapshot shape). Pure, so it can be tested without a server.
 */
import { emptyUsage, type PoolAgentSnapshot, type PoolStats, type Usage } from '@moonpie/harness';
import type { FleetResult } from '../shared/types.js';

export interface RemoteFleetTask {
  id: string;
  index: number;
  label: string;
  prompt: string;
  state: string;
  session_id: string | null;
  activity: string;
  turns: number;
  tool_calls: number;
  usage: Record<string, number> | null;
  queue_position: number | null;
  attempts: number;
  error: string | null;
  result_preview: string;
  started_at: number | null;
  finished_at: number | null;
}

export interface RemoteFleet {
  id: string;
  name: string;
  state: 'running' | 'done' | 'cancelled';
  concurrency: number;
  created_at: number;
  finished_at: number | null;
  tasks: RemoteFleetTask[];
}

/** Server times are epoch seconds; the app uses milliseconds. */
const ms = (t: number | null | undefined): number | null => (t == null ? null : t > 1e12 ? Math.round(t) : Math.round(t * 1000));

export function toUsage(u: Record<string, number> | null | undefined): Usage {
  if (!u) return emptyUsage();
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return { promptTokens: n(u.prompt_tokens), completionTokens: n(u.completion_tokens), cachedTokens: n(u.cached_tokens), totalTokens: n(u.total_tokens), requests: n(u.requests) };
}

/** Server task states -> the board's states. `interrupted` is shown as cancelled (it can be retried the same way). */
export function taskState(state: string): PoolAgentSnapshot['state'] {
  switch (state) {
    case 'queued':
      return 'queued';
    case 'running':
      return 'running';
    case 'awaiting_permission':
      return 'waiting-permission';
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    default:
      return 'cancelled';
  }
}

export function taskToSnapshot(task: RemoteFleetTask, fleet: RemoteFleet, envLabel: string): PoolAgentSnapshot {
  const state = taskState(task.state);
  return {
    id: task.id,
    label: task.label || `Task ${task.index + 1}`,
    group: fleet.id,
    priority: 0,
    state,
    queuePosition: state === 'queued' ? task.queue_position : null,
    agentId: task.session_id,
    agentStatus: state === 'running' ? 'running_tools' : state === 'waiting-permission' ? 'waiting_permission' : null,
    activity: task.activity || (state === 'queued' ? 'Waiting for a slot on the server' : task.state === 'interrupted' ? 'Interrupted' : ''),
    turns: task.turns,
    toolCalls: task.tool_calls,
    toolErrors: 0,
    activeSubagents: 0,
    lastText: task.result_preview ?? '',
    todos: [],
    usage: toUsage(task.usage),
    contextTokens: 0,
    contextWindow: 0,
    llmQueuePosition: null,
    pendingPermissions: [],
    pendingQuestion: null,
    enqueuedAt: ms(fleet.created_at) ?? 0,
    startedAt: ms(task.started_at),
    finishedAt: ms(task.finished_at),
    error: task.error,
    resultPreview: task.result_preview || null,
    meta: { envLabel, remote: true, sessionId: task.session_id },
  };
}

export function fleetStats(fleet: RemoteFleet): PoolStats {
  const count = (s: PoolAgentSnapshot['state']) => fleet.tasks.filter((t) => taskState(t.state) === s).length;
  const usage = fleet.tasks.reduce<Usage>((acc, t) => {
    const u = toUsage(t.usage);
    return { promptTokens: acc.promptTokens + u.promptTokens, completionTokens: acc.completionTokens + u.completionTokens, cachedTokens: acc.cachedTokens + u.cachedTokens, totalTokens: acc.totalTokens + u.totalTokens, requests: acc.requests + u.requests };
  }, emptyUsage());
  return { total: fleet.tasks.length, queued: count('queued'), running: count('running'), waitingPermission: count('waiting-permission'), done: count('done'), failed: count('failed'), cancelled: count('cancelled'), concurrency: fleet.concurrency, usage };
}

export function taskResult(task: RemoteFleetTask, text?: string): FleetResult | null {
  const state = taskState(task.state);
  if (state !== 'done' && state !== 'failed' && state !== 'cancelled') return null;
  const started = ms(task.started_at);
  const finished = ms(task.finished_at);
  return { taskId: task.id, state, text: text ?? task.result_preview ?? '', error: task.error, usage: toUsage(task.usage), durationMs: started && finished ? Math.max(0, finished - started) : 0, turns: task.turns, attempt: Math.max(1, task.attempts) };
}

/** Accept `{ kind: 'fleet', fleet }`, `{ fleet }` or the fleet itself. */
export function parseFleet(raw: unknown): RemoteFleet | null {
  let v = raw as Record<string, unknown> | null;
  if (v && typeof v === 'object' && v.fleet && typeof v.fleet === 'object') v = v.fleet as Record<string, unknown>;
  if (!v || typeof v.id !== 'string' || !Array.isArray(v.tasks)) return null;
  return v as unknown as RemoteFleet;
}
