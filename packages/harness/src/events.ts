import type { NotesChange, OrchestratorMessage, SwarmBudget, SwarmIsolation, SwarmMode, SwarmPlan, WorkerSnapshot } from './swarm/types.js';
import type { AgentStatus, AssistantMessage, PermissionMode, Risk, TodoItem, Usage } from './types.js';

/**
 * Every event the harness emits. All events are plain JSON so a host can
 * forward them over IPC or a WebSocket unchanged.
 */
export interface EventBase {
  /** Unique id of this event. */
  id: string;
  /** Monotonic per-agent sequence number, starting at 1. */
  seq: number;
  /** Milliseconds since epoch. */
  ts: number;
  /** Agent that produced the event. */
  agentId: string;
  /** Set for sub-agents: the agent that spawned this one. */
  parentAgentId?: string;
  /** Root agent of the tree (equals agentId for a top-level agent). */
  rootAgentId: string;
  sessionId?: string;
}

export interface PermissionRequest {
  requestId: string;
  toolCallId: string;
  tool: string;
  risk: Risk;
  /** Human-readable one-line description of what will happen. */
  summary: string;
  /** Why approval is needed. */
  reason: string;
  /** True when the action matched the danger list. */
  dangerous: boolean;
  /** Rule that an "always allow" answer would add, e.g. `bash(npm test:*)`. Null if not offered. */
  suggestedRule: string | null;
  args: Record<string, unknown>;
}

export type PermissionDecision = 'allow_once' | 'allow_always' | 'deny';

export interface PermissionResponse {
  decision: PermissionDecision;
  /** For allow_always: where to remember the rule. Default `session`. */
  scope?: 'session' | 'persistent';
  /** For allow_always: overrides the suggested rule. */
  rule?: string;
  /** For deny: text returned to the model so it can adjust. */
  feedback?: string;
  /** Set by the harness when nobody answered within the agent's `interactionTimeoutMs`; the decision is then `deny`. */
  timedOut?: boolean;
}

export interface AskUserRequest {
  requestId: string;
  toolCallId: string;
  question: string;
  options: string[];
  allowMultiple: boolean;
  /** `plan`: the `exit_plan` tool asks for approval of the plan in `question` (answer format: `plan/protocol.ts`). */
  kind?: 'question' | 'plan';
}

export interface AskUserResponse {
  /** Selected option(s) and/or free text. */
  answer: string | string[];
  cancelled?: boolean;
  /** Set by the harness when nobody answered within the agent's `interactionTimeoutMs`; the question is then cancelled. */
  timedOut?: boolean;
}

export type McpConnectionState = 'disabled' | 'connecting' | 'connected' | 'reconnecting' | 'failed' | 'closed';

export type HarnessEventPayload =
  | { type: 'status_changed'; status: AgentStatus; previous: AgentStatus; detail?: string }
  | { type: 'user_message'; messageId: string; text: string; imageCount: number; steered: boolean }
  | { type: 'turn_started'; turn: number }
  | { type: 'text_delta'; messageId: string; text: string }
  | { type: 'thinking_delta'; messageId: string; text: string }
  | {
      type: 'message_done';
      messageId: string;
      message: AssistantMessage;
      finishReason: string | null;
      interrupted: boolean;
    }
  | {
      type: 'tool_call_started';
      toolCallId: string;
      name: string;
      args: Record<string, unknown>;
      summary: string;
      risk: Risk;
    }
  | {
      type: 'tool_call_progress';
      toolCallId: string;
      stream: 'stdout' | 'stderr' | 'info';
      chunk: string;
      /** Structured progress from tools that report it (media tools: `MediaProgressData`). */
      data?: Record<string, unknown>;
    }
  | {
      type: 'tool_call_finished';
      toolCallId: string;
      name: string;
      ok: boolean;
      /** Result text as given to the model (may be truncated). */
      output: string;
      imageCount: number;
      durationMs: number;
      /** `ok`, `error`, `denied`, `invalid_args`, `unknown_tool`, `aborted`. */
      outcome: 'ok' | 'error' | 'denied' | 'invalid_args' | 'unknown_tool' | 'aborted';
      /** Tool-specific structured data (e.g. a unified diff for edits). */
      meta?: Record<string, unknown>;
    }
  | ({ type: 'permission_requested' } & PermissionRequest)
  | {
      type: 'permission_resolved';
      requestId: string;
      toolCallId: string;
      decision: PermissionDecision;
      scope?: 'session' | 'persistent';
      rule?: string;
      feedback?: string;
      /** Nobody answered in time (see `AgentConfig.interactionTimeoutMs`). */
      timedOut?: boolean;
      /** The run stopped while the request was open; nobody answered it. */
      cancelled?: boolean;
    }
  | {
      /**
       * Auto mode's reviewer decided a call that would have asked (`AgentConfig.permissionReviewer`). `allow`: it ran
       * without a prompt. `ask`: a normal `permission_requested` follows, with the reviewer's reason in it.
       */
      type: 'permission_reviewed';
      toolCallId: string;
      tool: string;
      summary: string;
      decision: 'allow' | 'ask';
      reason: string;
      /** Model that reviewed. */
      model: string;
      /** Auto policy kind the call falls under, when known. */
      category?: string;
    }
  | ({ type: 'ask_user' } & AskUserRequest)
  | { type: 'ask_user_resolved'; requestId: string; toolCallId: string; answer: string | string[]; cancelled: boolean; timedOut?: boolean }
  | { type: 'todo_updated'; todos: TodoItem[] }
  | {
      type: 'usage';
      /** Usage of the request that just finished. */
      last: Usage;
      /** Running total for this agent (excluding sub-agents). */
      total: Usage;
      /** Running total including sub-agents. */
      totalWithSubagents: Usage;
      /** Estimated tokens currently in context. */
      contextTokens: number;
      contextWindow: number;
    }
  | { type: 'queue_position'; position: number; source: 'server' | 'client' }
  | { type: 'llm_retry'; attempt: number; delayMs: number; reason: string }
  | {
      type: 'context_compacted';
      reason: 'threshold' | 'overflow' | 'manual';
      beforeTokens: number;
      afterTokens: number;
      removedMessages: number;
      summary: string;
      /** Memories saved by the turn before compaction (docs/MEMORY-RECALL.md, "Save before compaction"); absent when none. */
      memoriesSaved?: string[];
    }
  | {
      type: 'subagent_started';
      subagentId: string;
      toolCallId: string;
      description: string;
      prompt: string;
      depth: number;
      /** Named profile it runs with (`AgentConfig.agentProfiles`); absent for a general sub-agent. */
      profile?: string;
      /** Model of a profile that names its own. */
      model?: string;
    }
  | {
      type: 'subagent_finished';
      subagentId: string;
      toolCallId: string;
      ok: boolean;
      status: string;
      report: string;
      usage: Usage;
      durationMs: number;
    }
  | { type: 'mcp_status'; server: string; state: McpConnectionState; toolCount: number; error?: string }
  | { type: 'permission_mode_changed'; mode: PermissionMode }
  | { type: 'session_title'; title: string }
  /** A user-configured hook ran or was skipped (docs/HOOKS.md). */
  | {
      type: 'hook_finished';
      hookEvent: 'pre_tool' | 'post_tool' | 'session_start' | 'run_end';
      /** The hook's name, or the start of its command. */
      name: string;
      command: string;
      tool?: string;
      toolCallId?: string;
      exitCode: number | null;
      timedOut: boolean;
      /** pre_tool: the hook stopped the tool call. */
      blocked: boolean;
      /** Set when the hook did not run, with the reason. */
      skipped?: string;
      durationMs: number;
      /** Output (clipped). */
      output: string;
    }
  | { type: 'error'; message: string; code: string; fatal: boolean }
  | SwarmEventPayload;

/**
 * Swarm mode and orchestrator sessions (`src/swarm/`). The coordinator's own conversation uses the ordinary events
 * above; these describe the workers around it. A worker's own events arrive wrapped in `worker_event`.
 */
export type SwarmEventPayload =
  | { type: 'swarm_started'; swarmId: string; task: string; mode: SwarmMode; isolation: SwarmIsolation; budget: SwarmBudget }
  /** The planner's verdict. `plan` is set when it split the task. */
  | { type: 'swarm_decision'; swarmId: string; split: boolean; reason: string; plan: SwarmPlan | null; attempts: number }
  /** How many workers run at once and why (owner limit, server capacity, plan width). */
  | { type: 'swarm_capacity'; swarmId: string; concurrency: number; ownerMax: number; serverParallel: number | null; planWidth: number; detail: string }
  | { type: 'swarm_lock'; swarmId: string; path: string; owner: string; action: 'acquired' | 'released' | 'waiting' | 'conflict'; holder?: string }
  | { type: 'swarm_merge'; swarmId: string; workerId: string; ok: boolean; files: string[]; conflict?: string; patchFile?: string }
  | {
      type: 'swarm_finished';
      swarmId: string;
      status: 'completed' | 'single' | 'failed' | 'cancelled' | 'budget';
      finalText: string;
      usage: Usage;
      durationMs: number;
      workers: number;
      detail?: string;
    }
  | { type: 'worker_updated'; worker: WorkerSnapshot }
  /** A worker's own event (its transcript, tool cards, approvals), unchanged. */
  | { type: 'worker_event'; workerId: string; event: HarnessEvent }
  /** What a worker was given at its start: the system prompt and the shared prefix (its Context view). */
  | { type: 'worker_context'; workerId: string; systemPrompt: string; sharedPrefix: string; brief: string }
  /** Text that passed between orchestrator, workers, notes and the user. */
  | ({ type: 'orchestrator_message' } & OrchestratorMessage)
  | { type: 'notes_updated'; notes: string; change: NotesChange };

export type HarnessEvent = EventBase & HarnessEventPayload;
export type HarnessEventType = HarnessEvent['type'];
export type HarnessEventOf<T extends HarnessEventType> = Extract<HarnessEvent, { type: T }>;

export type HarnessEventListener = (event: HarnessEvent) => void;
