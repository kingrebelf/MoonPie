import type { Usage } from '../types.js';

/** `off`: never split; `auto`: split when the planner judges it worthwhile; `always`: split whenever the planner can. */
export type SwarmMode = 'off' | 'auto' | 'always';
/** How parallel workers are kept from overwriting each other: per-file write locks, or a git worktree each. */
export type SwarmIsolation = 'locks' | 'worktrees';

export interface SwarmBudget {
  /** Workers started in all (including retries and the integrator). */
  maxAgents: number;
  /** Prompt + completion tokens over every model call of the swarm. */
  maxTokens: number;
  /** Wall-clock limit for the whole swarm. */
  maxWallMs: number;
}

export const DEFAULT_SWARM_BUDGET: SwarmBudget = { maxAgents: 16, maxTokens: 4_000_000, maxWallMs: 60 * 60_000 };

export type SubtaskSize = 'small' | 'medium' | 'large';

/** One subtask of a plan. Paths and globs are relative to the workspace root. */
export interface PlanSubtask {
  id: string;
  title: string;
  /** What "done" means for this subtask, self-contained. */
  goal: string;
  /** Facts the worker needs that are not in the shared context. */
  context: string;
  /** Files or globs it needs to read. */
  reads: string[];
  /** Files or globs it may change. Two subtasks running at once never get the same file. */
  writes: string[];
  /** Ids of subtasks that must finish first (a DAG). */
  dependsOn: string[];
  size: SubtaskSize;
}

export interface SwarmPlan {
  split: boolean;
  /** Why (shown to the user, also when the planner chose one agent). */
  reason: string;
  /** Context every worker gets first, word for word (the shared, cacheable prefix). */
  sharedContext: string;
  subtasks: PlanSubtask[];
  /** How the integrator should check the result (tests to run and the like). */
  integration: string;
}

export type WorkerState = 'queued' | 'running' | 'waiting-permission' | 'idle' | 'done' | 'failed' | 'cancelled' | 'blocked';

/** Everything a worker card / tab needs. JSON. */
export interface WorkerSnapshot {
  id: string;
  /** Short display name (`w1`, `api`, `integrator`). */
  name: string;
  title: string;
  state: WorkerState;
  /** Model the worker runs on. */
  model: string;
  /** What it is doing now (`Run: npm test`, `Thinking`, `Waiting for t2`). */
  activity: string;
  turns: number;
  toolCalls: number;
  toolErrors: number;
  usage: Usage;
  contextTokens: number;
  contextWindow: number;
  /** Tail of its last assistant text. */
  lastText: string;
  /** Its final report (clipped) once a run finished. */
  report: string | null;
  /** Compact summary the orchestrator sees. */
  summary: string | null;
  dependsOn: string[];
  writes: string[];
  /** Git worktree it works in (worktree isolation), else null. */
  worktree: string | null;
  /** Harness session id of the worker's own transcript, when persisted. */
  sessionId: string | null;
  /** Agent id of the worker (events in `worker_event` carry it). */
  agentId: string | null;
  pendingPermissions: number;
  pendingQuestion: { requestId: string; question: string } | null;
  runs: number;
  startedAt: number | null;
  finishedAt: number | null;
  error: string | null;
}

export type OrchestratorMessageKind = 'brief' | 'relay' | 'summary' | 'question' | 'answer' | 'user_direct' | 'note';

/** One piece of text that crossed between orchestrator, workers, notes and the user: exactly what entered the recipient's context. */
export interface OrchestratorMessage {
  messageId: string;
  /** `orchestrator`, `user`, `notes`, `planner`, or a worker id. */
  from: string;
  /** `orchestrator`, `user`, or a worker id. */
  to: string;
  kind: OrchestratorMessageKind;
  text: string;
  /** Estimated tokens of `text`. */
  tokens: number;
  /** Index of the recipient's transcript message this text became (for "jump to"), when known. */
  recipientMessageIndex?: number;
}

/** A change of the shared project notes. */
export interface NotesChange {
  version: number;
  by: string;
  action: 'append' | 'replace';
  text: string;
  ts: number;
}
