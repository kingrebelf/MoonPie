/**
 * Zod mirrors of the agents contract (`packages/shared/src/agents.ts`), each tied to its shared interface with
 * `mirror<T>()`, plus strict schemas of every harness event (`packages/harness/src/events.ts`), which the shared
 * contract only describes as "a raw HarnessEvent".
 */
import { AGENT_SESSION_STATES, FLEET_TASK_STATES, PERMISSION_MODES, SANDBOX_NETWORKS } from '@moonpie/shared';
import type {
  AgentHarnessEvent, AgentPermissionRequest, AgentQuestion, AgentRunSummary, AgentSession, AgentStreamEvent, AgentTranscript, AgentUsage, AgentsInfo, FileContent, FileNode,
  FileWriteResult, Fleet, FleetResult, FleetStreamEvent, FleetTask, Project, ProjectTemplateInfo, SandboxInfo, SessionMessageResult, UploadResult,
} from '@moonpie/shared';
import { z } from 'zod';
import { mirror } from '../harness';

const seconds = z.number().positive();
const count = z.number().int().min(0);
const network = z.enum(SANDBOX_NETWORKS);
const mode = z.enum(PERMISSION_MODES);
const backend = z.enum(['bubblewrap', 'restricted', 'unavailable']);
const risk = z.enum(['read', 'write', 'exec', 'network', 'computer']);
const actorId = z.string().regex(/^(key|user):.+$/);

export const AgentUsageSchema = mirror<AgentUsage>()(
  z.strictObject({ prompt_tokens: count, completion_tokens: count, cached_tokens: count, total_tokens: count, requests: count }),
);

export const SandboxInfoSchema = mirror<SandboxInfo>()(
  z.strictObject({ backend, secure: z.boolean(), exec_available: z.boolean(), cgroup_limits: z.boolean(), network_modes: z.array(network), detail: z.string().min(1) }),
);

const McpServerSchema = z.strictObject({
  name: z.string(), transport: z.enum(['stdio', 'http']), command: z.string().optional(), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
  url: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), enabled: z.boolean(),
});

export const ProjectSchema = mirror<Project>()(
  z.strictObject({
    id: z.string().startsWith('prj_'), name: z.string().min(1), description: z.string(),
    origin: z.union([z.strictObject({ type: z.literal('empty') }), z.strictObject({ type: z.literal('template'), template: z.string() }), z.strictObject({ type: z.literal('git'), url: z.string() })]),
    created_by: actorId.nullable(), created_at: seconds, updated_at: seconds, owner: actorId, shared_with: z.array(z.string()), network, size_bytes: count, file_count: count, over_quota: z.boolean(),
    quota: z.strictObject({ max_bytes: count, max_files: count }), session_count: count, mcp_servers: z.array(McpServerSchema), deleted_at: seconds.nullable(),
  }),
);

export const ProjectTemplateInfoSchema = mirror<ProjectTemplateInfo>()(
  z.strictObject({ id: z.string().min(1), name: z.string().min(1), description: z.string(), files: z.array(z.string()) }),
);

const fileNodeShape = {
  path: z.string(), name: z.string(), type: z.enum(['file', 'dir', 'symlink', 'other']), size: count, modified_at: seconds, truncated: z.boolean().optional(),
};
export const FileNodeSchema: z.ZodType<FileNode> = z.strictObject({ ...fileNodeShape, get children() { return z.array(FileNodeSchema).optional(); } });
/** One level, tied to the shared interface (a recursive getter cannot go through `mirror`). */
export const FileNodeFlatSchema = mirror<Omit<FileNode, 'children'>>()(z.strictObject(fileNodeShape));

export const FileContentSchema = mirror<FileContent>()(
  z.strictObject({ path: z.string().min(1), size: count, binary: z.boolean(), encoding: z.enum(['utf8', 'base64']), content: z.string(), truncated: z.boolean(), language: z.string().min(1), modified_at: seconds }),
);
export const FileWriteResultSchema = mirror<FileWriteResult>()(z.strictObject({ path: z.string().min(1), size: count, created: z.boolean() }));
export const UploadResultSchema = mirror<UploadResult>()(
  z.strictObject({ files: count, bytes: count, skipped: z.array(z.strictObject({ path: z.string(), reason: z.string() })) }),
);

export const AgentPermissionRequestSchema = mirror<AgentPermissionRequest>()(
  z.strictObject({
    id: z.string().min(1), session_id: z.string().startsWith('ses_'), tool: z.string().min(1), summary: z.string().min(1), created_at: seconds, tool_call_id: z.string().min(1), risk,
    reason: z.string().min(1), dangerous: z.boolean(), suggested_rule: z.string().nullable(), args: z.record(z.string(), z.unknown()),
  }),
);
export const AgentQuestionSchema = mirror<AgentQuestion>()(
  z.strictObject({ id: z.string().min(1), session_id: z.string().startsWith('ses_'), tool_call_id: z.string().min(1), question: z.string().min(1), options: z.array(z.string()), allow_multiple: z.boolean(), created_at: seconds }),
);

export const AgentSessionSchema = mirror<AgentSession>()(
  z.strictObject({
    id: z.string().startsWith('ses_'), project_id: z.string().startsWith('prj_'), state: z.enum(AGENT_SESSION_STATES), model: z.string().min(1), title: z.string().min(1), fleet_id: z.string().nullable(),
    created_at: seconds, updated_at: seconds, owner: actorId, permission_mode: mode, archived: z.boolean(), message_count: count, usage: AgentUsageSchema, turns: count, tool_calls: count, error: z.string().nullable(),
    last_seq: count, loaded: z.boolean(), pending_permissions: z.array(AgentPermissionRequestSchema), pending_questions: z.array(AgentQuestionSchema),
    sandbox: z.strictObject({ backend, secure: z.boolean(), network }),
    options: z.strictObject({ system_prompt: z.string().nullable(), tools: z.array(z.string()).nullable(), max_turns: z.number().int().min(0), turns_v2: z.boolean().optional(), max_tokens: z.number().int().nullable(), token_budget: z.number().int().nullable() }),
  }),
);

export const SessionMessageResultSchema = mirror<SessionMessageResult>()(z.strictObject({ delivery: z.enum(['started', 'steered']), session: AgentSessionSchema }));

export const AgentRunSummarySchema = mirror<AgentRunSummary>()(
  z.strictObject({ status: z.enum(['completed', 'max_turns', 'aborted', 'error']), final_text: z.string(), turns: count, usage: AgentUsageSchema, error: z.strictObject({ code: z.string(), message: z.string() }).nullable() }),
);

const todo = z.strictObject({ id: z.string().min(1), content: z.string().min(1), status: z.enum(['pending', 'in_progress', 'completed']) });

/** A transcript message as the harness stores it: an OpenAI chat message plus `meta`. */
const meta = z.looseObject({ id: z.string().min(1), ts: z.number().int().positive(), interrupted: z.boolean().optional(), synthetic: z.enum(['nudge', 'summary', 'steer', 'interrupt', 'tool_images']).optional(), isError: z.boolean().optional(), truncated: z.boolean().optional(), outcome: z.string().optional() });
const toolCall = z.strictObject({ id: z.string().min(1), type: z.literal('function'), function: z.strictObject({ name: z.string().min(1), arguments: z.string() }) });
const contentPart = z.union([z.strictObject({ type: z.literal('text'), text: z.string() }), z.strictObject({ type: z.literal('image_url'), image_url: z.strictObject({ url: z.string() }) })]);
export const TranscriptMessageSchema = z.discriminatedUnion('role', [
  z.strictObject({ role: z.literal('user'), content: z.union([z.string(), z.array(contentPart)]), meta }),
  z.strictObject({ role: z.literal('assistant'), content: z.string().nullable(), reasoning_content: z.string().optional(), tool_calls: z.array(toolCall).optional(), meta }),
  z.strictObject({ role: z.literal('tool'), tool_call_id: z.string().min(1), name: z.string().optional(), content: z.string(), images: z.array(z.strictObject({ mimeType: z.string(), data: z.string() })).optional(), meta }),
]);

export const AgentTranscriptSchema = mirror<AgentTranscript>()(
  z.strictObject({ session: AgentSessionSchema, messages: z.array(z.record(z.string(), z.unknown())), todos: z.array(todo) }),
);
/** The same, with every message checked against the harness's message shapes. */
export const StrictTranscriptSchema = z.strictObject({ session: AgentSessionSchema, messages: z.array(TranscriptMessageSchema), todos: z.array(todo) });

// ---- harness events ---------------------------------------------------------------------------------------------

const eventBase = {
  id: z.string().min(1), seq: z.number().int().min(1), ts: z.number().int().positive(), agentId: z.string().min(1), parentAgentId: z.string().optional(), rootAgentId: z.string().min(1),
  sessionId: z.string().optional(),
};
export const AgentHarnessEventSchema = mirror<AgentHarnessEvent>()(z.looseObject({ ...eventBase, rootAgentId: z.string().optional(), type: z.string() }));

const harnessUsage = z.strictObject({ promptTokens: count, completionTokens: count, cachedTokens: count, totalTokens: count, requests: count });
const status = z.enum(['idle', 'thinking', 'streaming', 'running_tools', 'waiting_permission', 'waiting_user', 'compacting', 'done', 'error', 'aborted']);
const decision = z.enum(['allow_once', 'allow_always', 'deny']);
const args = z.record(z.string(), z.unknown());
const event = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) => z.strictObject({ ...eventBase, type: z.literal(type), ...shape });

/** `HarnessEvent` of `packages/harness/src/events.ts`, one strict object per `type`. */
export const HarnessEventSchema = z.discriminatedUnion('type', [
  event('status_changed', { status, previous: status, detail: z.string().optional() }),
  event('user_message', { messageId: z.string().min(1), text: z.string(), imageCount: count, steered: z.boolean() }),
  event('turn_started', { turn: z.number().int().min(1) }),
  event('text_delta', { messageId: z.string().min(1), text: z.string() }),
  event('thinking_delta', { messageId: z.string().min(1), text: z.string() }),
  event('message_done', {
    messageId: z.string().min(1),
    message: z.strictObject({ role: z.literal('assistant'), content: z.string().nullable(), reasoning_content: z.string().optional(), tool_calls: z.array(toolCall).optional() }),
    finishReason: z.string().nullable(), interrupted: z.boolean(),
  }),
  event('tool_call_started', { toolCallId: z.string().min(1), name: z.string().min(1), args, summary: z.string(), risk }),
  event('tool_call_progress', { toolCallId: z.string().min(1), stream: z.enum(['stdout', 'stderr', 'info']), chunk: z.string() }),
  event('tool_call_finished', {
    toolCallId: z.string().min(1), name: z.string().min(1), ok: z.boolean(), output: z.string(), imageCount: count, durationMs: z.number().min(0),
    outcome: z.enum(['ok', 'error', 'denied', 'invalid_args', 'unknown_tool', 'aborted']), meta: z.record(z.string(), z.unknown()).optional(),
  }),
  event('permission_requested', { requestId: z.string().min(1), toolCallId: z.string().min(1), tool: z.string().min(1), risk, summary: z.string(), reason: z.string(), dangerous: z.boolean(), suggestedRule: z.string().nullable(), args }),
  event('permission_resolved', { requestId: z.string().min(1), toolCallId: z.string().min(1), decision, scope: z.enum(['session', 'persistent']).optional(), rule: z.string().optional(), feedback: z.string().optional() }),
  event('ask_user', { requestId: z.string().min(1), toolCallId: z.string().min(1), question: z.string().min(1), options: z.array(z.string()), allowMultiple: z.boolean() }),
  event('ask_user_resolved', { requestId: z.string().min(1), toolCallId: z.string().min(1), answer: z.union([z.string(), z.array(z.string())]), cancelled: z.boolean() }),
  event('todo_updated', { todos: z.array(todo) }),
  event('usage', { last: harnessUsage, total: harnessUsage, totalWithSubagents: harnessUsage, contextTokens: count, contextWindow: z.number().int().positive() }),
  event('queue_position', { position: count, source: z.enum(['server', 'client']) }),
  event('llm_retry', { attempt: z.number().int().min(1), delayMs: z.number().min(0), reason: z.string() }),
  event('context_compacted', { reason: z.enum(['threshold', 'overflow', 'manual']), beforeTokens: count, afterTokens: count, removedMessages: count, summary: z.string(), memoriesSaved: z.array(z.string()).optional() }),
  event('subagent_started', { subagentId: z.string().min(1), toolCallId: z.string().min(1), description: z.string(), prompt: z.string(), depth: z.number().int().min(1) }),
  event('subagent_finished', { subagentId: z.string().min(1), toolCallId: z.string().min(1), ok: z.boolean(), status: z.string(), report: z.string(), usage: harnessUsage, durationMs: z.number().min(0) }),
  event('mcp_status', { server: z.string(), state: z.enum(['disabled', 'connecting', 'connected', 'reconnecting', 'failed', 'closed']), toolCount: count, error: z.string().optional() }),
  event('permission_mode_changed', { mode }),
  event('session_title', { title: z.string().min(1) }),
  event('error', { message: z.string().min(1), code: z.string().min(1), fatal: z.boolean() }),
]);
export type HarnessEventType = z.output<typeof HarnessEventSchema>['type'];

// ---- stream ------------------------------------------------------------------------------------------------------

const streamBase = { seq: count, time: z.number().int().positive(), session_id: z.string().startsWith('ses_') };
const sessionEvent = z.strictObject({ ...streamBase, kind: z.literal('session'), session: AgentSessionSchema, snapshot: z.boolean().optional(), replay_truncated_through: z.number().optional() });
const runEvent = z.strictObject({ ...streamBase, kind: z.literal('run'), run: AgentRunSummarySchema });

export const AgentStreamEventSchema = mirror<AgentStreamEvent>()(
  z.discriminatedUnion('kind', [sessionEvent, z.strictObject({ ...streamBase, kind: z.literal('agent'), event: AgentHarnessEventSchema }), runEvent]),
);
/** The envelope with the harness event checked per `type`. Use this one on streams. */
export const StrictStreamEventSchema = z.discriminatedUnion('kind', [sessionEvent, z.strictObject({ ...streamBase, kind: z.literal('agent'), event: HarnessEventSchema }), runEvent]);

// ---- fleets ------------------------------------------------------------------------------------------------------

const taskState = z.enum(FLEET_TASK_STATES);
export const FleetTaskSchema = mirror<FleetTask>()(
  z.strictObject({
    id: z.string().min(1), index: count, label: z.string().min(1), prompt: z.string().min(1), state: taskState, session_id: z.string().startsWith('ses_').nullable(), project_id: z.string().startsWith('prj_').nullable(),
    activity: z.string(), turns: count, tool_calls: count, usage: AgentUsageSchema, queue_position: z.number().int().min(1).nullable(), attempts: count, error: z.string().nullable(), result_preview: z.string().max(500),
    started_at: seconds.nullable(), finished_at: seconds.nullable(),
  }),
);
export const FleetSchema = mirror<Fleet>()(
  z.strictObject({
    id: z.string().startsWith('flt_'), project_id: z.string().startsWith('prj_').nullable(), concurrency: z.number().int().min(1), sessions: z.array(z.string().startsWith('ses_')), created_at: seconds,
    counts: z.strictObject({ queued: count, running: count, finished: count, failed: count, awaiting_permission: count, cancelled: count, interrupted: count }),
    name: z.string().min(1), owner: actorId, model: z.string().min(1), permission_mode: mode, state: z.enum(['running', 'done', 'cancelled']), finished_at: seconds.nullable(),
    totals: z.strictObject({ prompt_tokens: count, completion_tokens: count, cached_tokens: count, total_tokens: count, requests: count, turns: count, tool_calls: count }),
    tasks: z.array(FleetTaskSchema),
  }),
);
export const FleetResultSchema = mirror<FleetResult>()(
  z.strictObject({
    task_id: z.string().min(1), index: count, label: z.string(), prompt: z.string(), state: taskState, session_id: z.string().nullable(), project_id: z.string().nullable(), text: z.string(), error: z.string().nullable(),
    usage: AgentUsageSchema, turns: count, duration_ms: z.number().min(0).nullable(),
  }),
);
export const FleetStreamEventSchema = mirror<FleetStreamEvent>()(z.strictObject({ kind: z.literal('fleet'), fleet: FleetSchema }));

// ---- info --------------------------------------------------------------------------------------------------------

export const AgentsInfoSchema = mirror<AgentsInfo>()(
  z.strictObject({
    sandbox: SandboxInfoSchema,
    policy: z.strictObject({
      max_mode: mode, default_mode: mode, max_turns: z.number().int().min(0), max_concurrent: z.number().int().min(1), max_projects: count, project_max_bytes: count, project_max_files: count, max_file_bytes: count,
      fleet_max_tasks: z.number().int().min(1), fleet_max_concurrency: z.number().int().min(1), git_clone: z.boolean(), web_tools: z.boolean(),
    }),
    tools: z.array(z.string().min(1)), templates: z.array(ProjectTemplateInfoSchema), running: z.strictObject({ mine: count, server: count }),
  }),
);

export const ErrorSchema = z.strictObject({ error: z.strictObject({ code: z.string().min(1), message: z.string().min(1), param: z.string().optional() }) });
