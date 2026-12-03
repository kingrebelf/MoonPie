import type { z } from 'zod';
import type { Environment } from '../env/types.js';
import type { AskUserResponse } from '../events.js';
import type { PermissionQuery } from '../permissions/engine.js';
import type { ImageData, PermissionMode, Risk, TodoItem, Usage } from '../types.js';
import type { MemoryStore } from '../memory/store.js';
import type { SessionRecall } from '../memory/recall.js';
import type { CheckpointRecorder } from '../checkpoints/store.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { ComputerController, ComputerOptions } from './computer.js';
import type { WebFetchOptions } from '../net/fetch.js';
import type { WebSearchProvider } from './web-search.js';
import type { Notifier, Scheduler } from './notify-schedule.js';

export interface ToolResult {
  /** Text returned to the model. */
  content: string;
  images?: ImageData[];
  /** True when the tool could not do what was asked. */
  isError?: boolean;
  /** Structured data for the host UI (e.g. `diff`); not sent to the model. */
  meta?: Record<string, unknown>;
}

export interface SubagentRequest {
  prompt: string;
  description: string;
  toolCallId: string;
  signal: AbortSignal;
  /** Named sub-agent profile (`AgentConfig.agentProfiles`). Omitted: a general sub-agent like the parent. */
  profile?: string;
}

export interface SubagentResult {
  ok: boolean;
  /** `completed`, `max_turns`, `aborted`, `error`. */
  status: string;
  report: string;
  usage: Usage;
  subagentId: string;
  /** Profile the sub-agent ran with. */
  profile?: string;
}

/** Capabilities the agent (or host) lends to tools. Each is optional; tools degrade gracefully. */
export interface ToolServices {
  todos: { get(): TodoItem[]; set(todos: TodoItem[]): void };
  memory?: MemoryStore;
  /** Search of past sessions for the memory tool's `recall` action (docs/MEMORY-RECALL.md); absent: no recall. */
  sessionRecall?: SessionRecall;
  skills?: SkillRegistry;
  spawnSubagent?: (request: SubagentRequest) => Promise<SubagentResult>;
  /** Max sub-agents the `batch` tool runs at once. */
  subagentConcurrency?: number;
  askUser?: (request: { toolCallId: string; question: string; options: string[]; allowMultiple: boolean; kind?: 'question' | 'plan'; signal: AbortSignal }) => Promise<AskUserResponse>;
  /** Plan mode (`exit_plan`): whether it is on, and leaving it once the user approves. */
  planMode?: {
    active(): boolean;
    /** False in unattended runs: no one can approve, the plan is the final answer. */
    approvalAvailable: boolean;
    /** Switch to the approved mode; returns the mode actually applied (lowered to the host's cap). */
    switchTo(mode: 'auto' | 'ask'): PermissionMode;
  };
  computer?: ComputerController;
  computerOptions?: ComputerOptions;
  webSearch?: WebSearchProvider;
  webFetch?: WebFetchOptions;
  /** Messages the owner on their linked chats (`notify_me`). */
  notifier?: Notifier;
  /** Stores scheduled tasks for the owner (`schedule_task`). */
  scheduler?: Scheduler;
  /** Incognito session (`AgentConfig.incognito`): tools must not persist anything (the memory tool refuses writes). */
  incognito?: boolean;
  /** Undo for file edits of this turn (docs/AGENT-UNDO.md): file tools save the original before they change a file. */
  checkpoints?: CheckpointRecorder;
}

export interface ToolContext {
  env: Environment;
  /** Absolute cwd of the agent (same as env.cwd). */
  cwd: string;
  signal: AbortSignal;
  toolCallId: string;
  agentId: string;
  /** Stream partial output to the host. */
  progress(stream: 'stdout' | 'stderr' | 'info', chunk: string): void;
  /** Structured progress (media tools): emitted at once as `tool_call_progress` with `data` and `chunk: text`. */
  progressData?(data: Record<string, unknown>, text: string): void;
  /** Max characters a tool should return. */
  maxOutputChars: number;
  services: ToolServices;
  /** Per-agent scratch space for tools that keep state between calls. */
  state: Map<string, unknown>;
  /** Scratch space shared by an agent and all its sub-agents (one per session): limits that must hold session-wide. */
  sessionState?: Map<string, unknown>;
}

export interface PermissionContext {
  env: Environment;
  cwd: string;
}

export interface Tool<A = any> {
  name: string;
  /** Short, concrete description shown to the model. */
  description: string;
  /** Zod schema for the arguments. Omit for tools that only have a JSON schema (MCP). */
  schema?: z.ZodType<A>;
  /** JSON schema for the arguments; derived from `schema` when omitted. */
  parameters?: Record<string, unknown>;
  risk: Risk | ((args: A) => Risk);
  /** Argument names models commonly use by mistake, mapped to the real name. */
  aliases?: Record<string, string>;
  /** No effect outside the harness; never needs approval unless a rule says so. */
  internal?: boolean;
  /** Runs outside the environment (MCP). */
  external?: boolean;
  /** May run in parallel with other calls. Defaults to `risk === 'read'`. */
  concurrencySafe?: boolean | ((args: A) => boolean);
  /** One-line human-readable description of a call, for permission prompts and logs. */
  summarize(args: A, ctx: { cwd: string }): string;
  /** Extra facts for the permission engine (path, command, url, key). */
  permission?(args: A, ctx: PermissionContext): Partial<PermissionQuery> | Promise<Partial<PermissionQuery>>;
  execute(args: A, ctx: ToolContext): Promise<ToolResult>;
}

/** Identity helper that infers the argument type from the schema. */
export function defineTool<S extends z.ZodType>(tool: Omit<Tool<z.infer<S>>, 'schema'> & { schema: S }): Tool<z.infer<S>> {
  return tool as Tool<z.infer<S>>;
}

export function toolRisk(tool: Tool, args: unknown): Risk {
  return typeof tool.risk === 'function' ? tool.risk(args) : tool.risk;
}

export function isConcurrencySafe(tool: Tool, args: unknown): boolean {
  if (tool.concurrencySafe === undefined) return toolRisk(tool, args) === 'read';
  return typeof tool.concurrencySafe === 'function' ? tool.concurrencySafe(args) : tool.concurrencySafe;
}
