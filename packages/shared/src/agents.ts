/**
 * ARCHITECTURE section 11: projects, server-side agent sessions, fleets and the remote workspace.
 *
 * This file is the wire contract of `/api/projects*`, `/api/sessions*`, `/api/fleets*` and `/api/agents/info`.
 * The server (`apps/server/src/agents`) validates requests with the schemas below and answers with the interfaces
 * below, exactly. Web and desktop compile against the same file.
 */
import { z } from 'zod';
import { AgentProfileListSchema, type AgentProfilePermissionMode } from './agent-profiles.js';

// ---- Shared vocabulary ----------------------------------------------------------------------------------------

export const PERMISSION_MODES = ['plan', 'ask', 'auto', 'bypass'] as const;
export const PermissionModeSchema = z.enum(PERMISSION_MODES);
/**
 * `plan`: read-only; the agent ends with a plan the user approves (docs/PLAN-MODE.md), then the session switches to
 * `auto` or `ask`. `ask`: every write/command needs approval. `auto`: workspace edits and safe commands run.
 * `bypass`: never asks.
 */
export type AgentPermissionMode = z.infer<typeof PermissionModeSchema>;

/** `agents.sessions.deny_rules` by default: refused in every mode, bypass included. */
export const DEFAULT_SERVER_DENY_RULES: string[] = [
  'write(.git/hooks/**)', 'edit(.git/hooks/**)', 'multi_edit(.git/hooks/**)',
  'write(.git/config)', 'edit(.git/config)', 'multi_edit(.git/config)',
  'write(.moonpie/**)', 'edit(.moonpie/**)', 'multi_edit(.moonpie/**)',
];

/** Order used when a mode is capped by server policy. */
export const PERMISSION_MODE_RANK: Record<AgentPermissionMode, number> = { plan: -1, ask: 0, auto: 1, bypass: 2 };

export const SANDBOX_NETWORKS = ['none', 'egress', 'host'] as const;
export const SandboxNetworkSchema = z.enum(SANDBOX_NETWORKS);
/**
 * - `none`: no network at all inside the sandbox.
 * - `egress`: outbound HTTP and HTTPS to public addresses only, through the server's guarded proxy
 *   (`HTTP_PROXY` / `HTTPS_PROXY` are set). Loopback, private and link-local addresses are unreachable.
 * - `host`: the host's network namespace, including its loopback services. Only when the owner turns on
 *   `agents.sandbox.allow_host_network`.
 */
export type SandboxNetwork = z.infer<typeof SandboxNetworkSchema>;

export type SandboxBackend = 'bubblewrap' | 'restricted' | 'unavailable';

/** What the server can do for command execution. Part of `GET /api/agents/info` and of every session. */
export interface SandboxInfo {
  /** `unavailable`: no bubblewrap and `agents.allow_unsandboxed` is off; server-side commands are refused. */
  backend: SandboxBackend;
  /** False for `restricted` (commands run as the server user, confined only by cwd and the permission engine). */
  secure: boolean;
  exec_available: boolean;
  /** Memory, pid and CPU quotas through a cgroup (systemd user scope), on top of rlimits. */
  cgroup_limits: boolean;
  /** Network modes a project may use on this server. */
  network_modes: SandboxNetwork[];
  /** One sentence for people: why exec is unavailable or insecure, or what protects it. */
  detail: string;
}

export interface AgentUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  /** LLM requests made. */
  requests: number;
}

// ---- Server configuration (`config.agents`) -------------------------------------------------------------------

const mb = 1024 * 1024;

/**
 * The turn limit one run really gets: the session's own request (0 or missing: the server default), lowered to the
 * server cap. 0 means no limit. Worked out at the start of every run, so a settings change applies to old sessions too.
 */
export function effectiveMaxTurns(requested: number | null | undefined, sessions: { default_max_turns: number; max_turns: number }): number {
  const wanted = requested && requested > 0 ? requested : sessions.default_max_turns;
  if (sessions.max_turns > 0) return wanted > 0 ? Math.min(wanted, sessions.max_turns) : sessions.max_turns;
  return wanted > 0 ? wanted : 0;
}

export const AgentsConfigSchema = z
  .object({
    /** Turn the whole module off (routes answer 404). */
    enabled: z.boolean().default(true),
    /**
     * Also serve `/api/projects*`, `/api/sessions*`, `/api/fleets*` and `/api/agents/info` on `public-api` listeners
     * (for desktop apps that reach the server through the public hostname). Off: `full` listeners only. Needs a restart.
     */
    expose_public_api: z.boolean().default(false),
    /**
     * Without bubblewrap, run agent commands unconfined as the server user. Insecure; off by default, in which
     * case server-side command execution is refused.
     */
    allow_unsandboxed: z.boolean().default(false),
    sandbox: z
      .object({
        /** `auto` uses bubblewrap when it works on this machine. */
        backend: z.enum(['auto', 'bubblewrap', 'restricted']).default('auto'),
        bwrap_path: z.string().default('bwrap'),
        default_network: SandboxNetworkSchema.default('egress'),
        /** Lets a project choose `network: "host"` (sandboxed commands then reach loopback services). */
        allow_host_network: z.boolean().default(false),
        /** Extra host directories mounted read-only at the same path (toolchains outside /usr). */
        extra_ro_binds: z.array(z.string()).default([]),
        /** Mount the directory of the server's own Node.js read-only so `node` works in the sandbox. */
        bind_node: z.boolean().default(true),
        /** `auto` uses a systemd user scope for memory, pid and CPU quotas when one can be created. */
        cgroup: z.enum(['auto', 'off']).default('auto'),
        /**
         * Host names sandboxes may reach through the egress proxy (`*.example.com` for subdomains). Null: any public
         * host, as before. A list (even empty): only those; everything else is refused with 403 and counted.
         */
        egress_hosts: z
          .array(z.string().trim().toLowerCase().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.?$|^[0-9a-f:.]+$/, 'a host name, *.domain, or an IP address'))
          .nullable()
          .default(null)
          .describe('Host names sandboxes may reach through the egress proxy (`*.example.com` for subdomains, not the domain itself). Null: any public host, as before. A list (even empty): only those; everything else is refused with 403 and counted per project.'),
        /**
         * Load a seccomp filter into every bubblewrap sandbox: system calls a build or a script never needs
         * (ptrace, mount, keyctl, bpf, io_uring, perf_event_open, new user namespaces ...) fail with EPERM. x86_64 and
         * arm64 only. Off: no filter, as before.
         */
        seccomp: z.boolean().default(false).describe('Load a seccomp filter into every bubblewrap sandbox: ptrace, mount, keyctl, bpf, io_uring, perf_event_open, new user namespaces and similar calls fail with EPERM. x86_64 and arm64 only. Off: no filter, as before.'),
        limits: z
          .object({
            /** Wall clock per command, and the cap on a tool's own timeout. */
            exec_timeout_s: z.number().int().min(1).default(600),
            /** Wall clock of one background process. */
            background_timeout_s: z.number().int().min(1).default(3600),
            background_max: z.number().int().min(0).default(8),
            cpu_seconds: z.number().int().min(1).default(900),
            max_processes: z.number().int().min(8).default(256),
            open_files: z.number().int().min(64).default(4096),
            /** Largest file a command may write. Also capped by the project's remaining quota. */
            max_file_mb: z.number().int().min(1).default(1024),
            /** cgroup memory limit (only with `cgroup_limits`). */
            memory_mb: z.number().int().min(64).default(4096),
            /** cgroup CPU quota in percent of one core (only with `cgroup_limits`). 0 = no quota. */
            cpu_percent: z.number().int().min(0).default(400),
            /** Size of the private /tmp and home of one command. */
            tmp_mb: z.number().int().min(1).default(512),
          })
          .prefault({}),
      })
      .prefault({}),
    projects: z
      .object({
        /** Projects one key (or user) may own. 0 = unlimited. */
        max_per_key: z.number().int().min(0).default(20),
        max_bytes: z.number().int().min(mb).default(1024 * mb),
        max_files: z.number().int().min(10).default(20_000),
        /** Largest single file through the file API and the workspace protocol. */
        max_file_bytes: z.number().int().min(1024).default(50 * mb),
        /** Largest text file returned inline by `GET /files/*` before `truncated` is set. */
        max_inline_bytes: z.number().int().min(1024).default(2 * mb),
        trash_retention_days: z.number().min(0).default(7),
        /**
         * How often projects with running commands or recent writes are measured. A project found over its quota
         * has its running commands killed and new ones refused until files are removed.
         */
        quota_check_interval_s: z.number().min(1).default(10),
        git: z
          .object({
            enabled: z.boolean().default(true),
            timeout_s: z.number().int().min(5).default(180),
            /** Hosts a clone may use. Empty = any public host. */
            allowed_hosts: z.array(z.string()).default([]),
          })
          .prefault({}),
      })
      .prefault({}),
    sessions: z
      .object({
        /** Highest permission mode any key may use. `bypass` only when the owner sets it here. */
        max_mode: PermissionModeSchema.default('auto'),
        /** Per-key cap (key id -> mode). Wins over `max_mode` in either direction. */
        key_max_mode: z.record(z.string(), PermissionModeSchema).default({}),
        default_mode: PermissionModeSchema.default('ask'),
        /**
         * Permission rules that refuse a tool call in every mode, `bypass` included (`tool(pattern)`, as in the desktop
         * app). Paths are relative to the project. The defaults keep agents away from git hooks and git config (code that
         * runs later, outside the agent's turn) and from the harness's own `.moonpie` folder.
         */
        deny_rules: z.array(z.string().regex(/^[^()\s]+(\s*\([\s\S]*\))?$/, 'tool or tool(pattern)')).default(DEFAULT_SERVER_DENY_RULES).describe('Permission rules (`tool(pattern)`, paths relative to the project) refused in every mode, bypass included. Default: no writes to git hooks, git config or `.moonpie/`.'),
        /** Turn limit of a run whose session asked for none. 0 = no limit. */
        default_max_turns: z.number().int().min(0).default(0),
        /** Highest turn limit any session or fleet task may use. 0 = no cap. */
        max_turns: z.number().int().min(0).default(0),
        /** Agents running at once on the whole server (sessions and fleet tasks together). */
        max_concurrent: z.number().int().min(1).default(16),
        /** Agents running at once for one key or user. */
        max_concurrent_per_key: z.number().int().min(1).default(4),
        /** Sessions kept per project (archived ones count). */
        max_per_project: z.number().int().min(1).default(500),
        /** A run that waits this long for an approval or an answer is interrupted (it holds an agent slot). */
        awaiting_timeout_s: z.number().min(1).default(3600),
        /** A session with no run and no subscriber for this long is unloaded from memory. */
        idle_unload_s: z.number().min(1).default(600),
        /** Recent events (deltas included) kept in memory per loaded session for `Last-Event-ID` replay. */
        event_buffer: z.number().int().min(100).default(4000),
        /**
         * The persisted event log of a session: the active file is sealed into a segment at `segment_bytes`, and at
         * most `max_segments` sealed segments are kept (0 = keep all). A replay reads only segments after the cursor.
         */
        event_log: z
          .object({
            segment_bytes: z.number().int().min(4096).default(1_048_576),
            max_segments: z.number().int().min(0).default(32),
          })
          .prefault({}),
        /** Context window assumed for a model with no `ctx_per_slot`. */
        default_context_window: z.number().int().min(2048).default(32_768),
        /** Context window per model id, for models whose config does not say (external upstreams). */
        context_windows: z.record(z.string(), z.number().int().min(2048)).default({}),
        /** Request fields added to every LLM call an agent makes (for example `chat_template_kwargs`). */
        extra_body: z.record(z.string(), z.unknown()).default({}),
        /**
         * Named sub-agent profiles the `agent` and `batch` tools can target (docs/AGENT-PROFILES.md), added to the
         * built-ins (reviewer, researcher, coder); one with a built-in's name replaces it.
         */
        profiles: AgentProfileListSchema.default([]).describe('Named sub-agent profiles the `agent` and `batch` tools can target: `name`, `description`, `model`, `tools` (allow-list), `permission_mode` (`inherit`, `read-only`, `ask`, `auto`), `system_prompt`, `max_turns`. A profile only narrows what the session has. See docs/AGENT-PROFILES.md.'),
        /** Offer the built-in sub-agent profiles. */
        builtin_profiles: z.boolean().default(true).describe('Offer the built-in sub-agent profiles `reviewer` (read-only), `researcher` (web, read-only) and `coder`.'),
      })
      .prefault({}),
    fleets: z
      .object({
        max_tasks: z.number().int().min(1).default(200),
        max_concurrency: z.number().int().min(1).default(8),
        retention_days: z.number().min(0).default(30),
      })
      .prefault({}),
    workspace: z
      .object({
        /** The remote-workspace endpoint for desktop agents. */
        enabled: z.boolean().default(true),
        /** Sockets one project may have open. */
        max_connections_per_project: z.number().int().min(1).default(8),
      })
      .prefault({}),
    /** Agent memory (docs/MEMORY-RECALL.md): saving before compaction, recall of past sessions, embeddings. */
    memory: z
      .object({
        /** Before compaction, one model turn with only the memory tool saves durable facts from the part being summarised. */
        save_before_compaction: z.boolean().default(true).describe('Before compaction summarises old messages, give the agent one turn with only the memory tool to save durable facts from them (at most 3 writes; skipped in plan and ask mode and in incognito).'),
        /** The memory tool's `recall` action: search the caller's own past sessions of the project (SQLite FTS5 index). */
        session_recall: z.boolean().default(true).describe('Let agents search the words of their own past sessions of the same project (memory tool, action `recall`). Only the session owner\'s sessions; incognito sessions are never indexed; deleted sessions leave the index.'),
        /**
         * Optional embedding search on top of BM25 (MEM-03 step 2): `off`, or the id of a local embedding model served
         * by this server's gateway (`/v1/embeddings`). Off by default.
         */
        embeddings: z.string().trim().min(1).max(200).default('off').describe('Embedding model for memory search and recall, fused with keyword (BM25) scores: `off`, or the id of a local embedding model this server serves at `/v1/embeddings`. Off by default; no outside service is used.'),
        /** Weight of the cosine similarity in `bm25_norm + w * cosine`. */
        embeddings_weight: z.number().min(0).max(5).default(0.6).describe('Weight of embedding similarity against the keyword score (score = keyword score scaled to 0..1 + weight x cosine). Only with `embeddings` on.'),
      })
      .prefault({}),
    mcp: z
      .object({
        /** stdio MCP servers run inside the sandbox; refused when there is no secure sandbox. */
        allow_stdio: z.boolean().default(true),
        allow_http: z.boolean().default(true),
        max_servers_per_project: z.number().int().min(0).default(8),
      })
      .prefault({}),
  })
  .prefault({});
export type AgentsConfig = z.infer<typeof AgentsConfigSchema>;

// ---- Projects -------------------------------------------------------------------------------------------------

export type ProjectOrigin = { type: 'empty' } | { type: 'template'; template: string } | { type: 'git'; url: string };

const NameSchema = z.string().trim().min(1).max(120);
const SharedWithSchema = z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(64);

export const McpServerSchema = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
    transport: z.enum(['stdio', 'http']),
    /** stdio: runs inside the project sandbox with the project directory as cwd. */
    command: z.string().min(1).max(500).optional(),
    args: z.array(z.string().max(2000)).max(64).optional(),
    env: z.record(z.string(), z.string().max(4000)).optional(),
    /** http: a public https or http URL (checked like every other server-side fetch). */
    url: z.string().max(2000).optional(),
    headers: z.record(z.string(), z.string().max(4000)).optional(),
    enabled: z.boolean().default(true),
    /**
     * Also start this server (with its env and headers) for sessions of keys the project is shared with. Default
     * false (absent): only sessions of the project's owner or an admin get the project's MCP servers.
     */
    shared: z.boolean().optional(),
  })
  .refine((server) => (server.transport === 'stdio' ? Boolean(server.command) : Boolean(server.url)), {
    message: 'stdio servers need "command"; http servers need "url"',
  });
export type ProjectMcpServer = z.infer<typeof McpServerSchema>;

/** A branch or tag to clone: the same rule for a project and for each project of a fleet. */
const GitBranchSchema = z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/);

export const ProjectCreateSchema = z
  .object({
    name: NameSchema,
    description: z.string().max(2000).default(''),
    /** Id of a built-in template (see `GET /api/projects/templates`). */
    template: z.string().max(64).optional(),
    /** Clone a repository. Only `https://` URLs of public hosts, without credentials. */
    git: z
      .object({
        url: z.string().min(1).max(2000),
        /** `--depth 1`. Default true. */
        shallow: z.boolean().default(true),
        branch: GitBranchSchema.optional(),
      })
      .optional(),
    network: SandboxNetworkSchema.optional(),
    /** Key ids that may use the project besides its owner. */
    shared_with: SharedWithSchema.default([]),
  })
  .refine((input) => !(input.template && input.git), { message: 'choose "template" or "git", not both' });
export type ProjectCreate = z.input<typeof ProjectCreateSchema>;

export const ProjectUpdateSchema = z.object({
  name: NameSchema.optional(),
  description: z.string().max(2000).optional(),
  shared_with: SharedWithSchema.optional(),
  network: SandboxNetworkSchema.optional(),
  mcp_servers: z.array(McpServerSchema).max(32).optional(),
});
export type ProjectUpdate = z.input<typeof ProjectUpdateSchema>;

export interface Project {
  id: string;
  name: string;
  description: string;
  origin: ProjectOrigin;
  /** Actor that created it: `key:<id>` or `user:<id>`. */
  created_by: string | null;
  created_at: number;
  updated_at: number;
  /** The owner (same form as `created_by`). Owners and admins see every project; keys see their own and shared ones. */
  owner: string;
  shared_with: string[];
  network: SandboxNetwork;
  /** Last measured usage. */
  size_bytes: number;
  file_count: number;
  /** Set when the last measurement was over a quota: commands and writes are refused until files are removed. */
  over_quota: boolean;
  quota: { max_bytes: number; max_files: number };
  session_count: number;
  /** MCP servers started for sessions of this project. Header and env values are write-only: read back as `***`. */
  mcp_servers: ProjectMcpServer[];
  /** Epoch seconds when it was moved to the trash, else null. Only listed with `?trash=1`. */
  deleted_at: number | null;
}

export interface ProjectTemplateInfo {
  id: string;
  name: string;
  description: string;
  files: string[];
}

export interface FileNode {
  /** Relative to the project root, `/` separated, no leading slash. The root is `""`. */
  path: string;
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  /** Epoch seconds. */
  modified_at: number;
  /** Present on directories down to the requested depth. */
  children?: FileNode[];
  /** True when a directory had more entries than the listing limit. */
  truncated?: boolean;
}

/** `GET /api/projects/{id}/files/{path}` (without `?raw=1`). */
export interface FileContent {
  path: string;
  size: number;
  binary: boolean;
  /** `utf8` for text, `base64` for binary. */
  encoding: 'utf8' | 'base64';
  content: string;
  /** The file is longer than `agents.projects.max_inline_bytes`; `content` holds the start. Use `?raw=1`. */
  truncated: boolean;
  /** Highlighter hint from the extension: `ts`, `py`, `md`, `json`, `text`, ... */
  language: string;
  modified_at: number;
}

/** JSON form of `PUT /api/projects/{id}/files/{path}`. Any other content type is stored as the raw body. */
export const FileWriteSchema = z.object({
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).default('utf8'),
  /**
   * The `modified_at` of the copy the edit started from. When the file changed since (an agent wrote it, or it was
   * deleted), the write is refused with 409 `conflict` and nothing is written. Leave it out to overwrite.
   */
  if_modified_at: z.number().nonnegative().optional(),
});
export type FileWrite = z.input<typeof FileWriteSchema>;

export interface FileWriteResult {
  path: string;
  size: number;
  created: boolean;
}

export interface UploadResult {
  files: number;
  bytes: number;
  skipped: { path: string; reason: string }[];
}

// ---- Sessions -------------------------------------------------------------------------------------------------

export const AGENT_SESSION_STATES = ['idle', 'queued', 'running', 'awaiting_permission', 'awaiting_input', 'interrupted', 'finished', 'failed'] as const;
/**
 * - `idle`: created, nothing run yet.
 * - `queued`: a run is waiting for an agent slot (server or per-key cap).
 * - `running`: the agent is working (thinking, streaming or running tools).
 * - `awaiting_permission`: a tool call waits for `POST /permissions/{reqId}`.
 * - `awaiting_input`: the agent asked a question (`ask_user`) and waits for `POST /questions/{reqId}`.
 * - `interrupted`: stopped by `POST /interrupt`, by the turn or token limit, or by a server restart mid-run.
 * - `finished`: the last run completed. A new message starts another run.
 * - `failed`: the last run ended with an error (see `error`).
 */
export type AgentSessionState = (typeof AGENT_SESSION_STATES)[number];

export interface AgentPermissionRequest {
  /** The `reqId` of `POST /api/sessions/{id}/permissions/{reqId}`. */
  id: string;
  session_id: string;
  tool: string;
  /** One line a person can judge, for example the command. */
  summary: string;
  created_at: number;
  tool_call_id: string;
  risk: 'read' | 'write' | 'exec' | 'network' | 'computer';
  /** Why the permission engine asks. */
  reason: string;
  dangerous: boolean;
  /** Rule `allow_always` would add, when one can be suggested. */
  suggested_rule: string | null;
  args: Record<string, unknown>;
}

export interface AgentQuestion {
  /** The `reqId` of `POST /api/sessions/{id}/questions/{reqId}`. */
  id: string;
  session_id: string;
  tool_call_id: string;
  question: string;
  options: string[];
  allow_multiple: boolean;
  created_at: number;
  /**
   * `plan`: the agent presents a plan (plan mode, `question` is the plan in Markdown). Answer it with the string from
   * `formatPlanAnswer` (`plan-mode.ts`). Absent for an ordinary question.
   */
  kind?: 'plan';
}

export interface AgentSession {
  id: string;
  project_id: string;
  state: AgentSessionState;
  model: string;
  title: string;
  fleet_id: string | null;
  created_at: number;
  updated_at: number;
  owner: string;
  permission_mode: AgentPermissionMode;
  archived: boolean;
  message_count: number;
  usage: AgentUsage;
  /** Turns of the current or last run. */
  turns: number;
  tool_calls: number;
  /** Error of the last run, when `state` is `failed`; the reason, when `interrupted`. */
  error: string | null;
  /** Sequence number of the newest event. Pass it as `Last-Event-ID` (or `?after=`) to receive only later ones. */
  last_seq: number;
  /** In memory right now. Unloaded sessions load again on the next message or subscription. */
  loaded: boolean;
  /**
   * An incognito session (docs/INCOGNITO.md): no transcript or event log is kept, memory is read-only, and the
   * session is deleted when it is unloaded, when its incognito session ends, and at server start.
   */
  incognito?: boolean;
  pending_permissions: AgentPermissionRequest[];
  pending_questions: AgentQuestion[];
  /** How this session's commands are confined. */
  sandbox: { backend: SandboxBackend; secure: boolean; network: SandboxNetwork };
  options: {
    system_prompt: string | null;
    /** Tool allow-list; null = every tool the server offers. */
    tools: string[] | null;
    max_turns: number;
    /** Output tokens per model response; null = the model's default. */
    max_tokens: number | null;
    /** Total tokens the session may use across runs; null = no budget. */
    token_budget: number | null;
    /** `orchestrator` sessions coordinate workers (docs/SWARM.md). Absent = `agent`. */
    type?: 'agent' | 'orchestrator';
    /** Swarm mode of the session; absent = off. */
    swarm?: { mode: 'off' | 'auto' | 'always'; max_sessions: number } | null;
    orchestrator_model?: string | null;
    worker_model?: string | null;
  };
}

export const SessionCreateSchema = z.object({
  title: z.string().trim().max(200).optional(),
  /** Model id or alias. Default: the server's default model. Must be allowed for the key. */
  model: z.string().max(200).optional(),
  permission_mode: PermissionModeSchema.optional(),
  /** Appended to the agent's system prompt. */
  system_prompt: z.string().max(20_000).optional(),
  /** Tool allow-list (names as in `GET /api/agents/info`). Omit for all. */
  tools: z.array(z.string().max(100)).max(200).optional(),
  max_turns: z.number().int().min(1).optional(),
  max_tokens: z.number().int().min(16).optional(),
  token_budget: z.number().int().min(1).optional(),
  /** First user message; the run starts at once. */
  prompt: z.string().max(200_000).optional(),
  /**
   * `orchestrator`: a coordinator that talks with you and runs worker sessions (docs/SWARM.md). Default `agent`.
   */
  type: z.enum(['agent', 'orchestrator']).optional(),
  /** Swarm mode of an agent session: split big tasks over parallel workers (`auto`: when worthwhile; `always`). */
  swarm: z.object({ mode: z.enum(['off', 'auto', 'always']), max_sessions: z.number().int().min(1).max(64).optional() }).optional(),
  /** Model of the coordinator (orchestrator sessions). Default: `model`. */
  orchestrator_model: z.string().max(200).optional(),
  /** Model of the workers (orchestrator sessions and swarms). Default: `model`. */
  worker_model: z.string().max(200).optional(),
  /**
   * Incognito (docs/INCOGNITO.md): no transcript or event log, read-only memory, no title from the prompt; deleted
   * when unloaded, when its incognito session ends (`X-MoonPie-Incognito`) and at server start. Sending the
   * incognito header on create has the same effect. Not with `type: orchestrator` or a swarm.
   */
  incognito: z.boolean().optional(),
});
export type SessionCreate = z.input<typeof SessionCreateSchema>;

export const SessionPatchSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  archived: z.boolean().optional(),
  permission_mode: PermissionModeSchema.optional(),
});
export type SessionPatch = z.input<typeof SessionPatchSchema>;

export const SessionMessageSchema = z.object({
  text: z.string().min(1).max(200_000),
  images: z
    .array(z.object({ mime_type: z.string().regex(/^image\/[a-z0-9.+-]+$/i), data: z.string().max(14_000_000) }))
    .max(8)
    .optional(),
});
export type SessionMessage = z.input<typeof SessionMessageSchema>;

/** Answer of `POST /api/sessions/{id}/messages`. */
export interface SessionMessageResult {
  /** `started`: a new run began (or was queued). `steered`: delivered to the run in progress. */
  delivery: 'started' | 'steered';
  session: AgentSession;
}

export const PermissionAnswerSchema = z.object({
  /** `allow` is accepted as `allow_once`. */
  decision: z.enum(['allow_once', 'allow', 'allow_always', 'deny']),
  /** For `allow_always`. `persistent` survives the session (stored per owner). Default `session`. */
  scope: z.enum(['session', 'persistent']).optional(),
  /** Overrides `suggested_rule` for `allow_always`. */
  rule: z.string().max(500).optional(),
  /** For `deny`: returned to the model. */
  feedback: z.string().max(4000).optional(),
});
export type PermissionAnswer = z.input<typeof PermissionAnswerSchema>;

export const QuestionAnswerSchema = z.object({
  answer: z.union([z.string().max(20_000), z.array(z.string().max(2000)).max(50)]).default(''),
  cancelled: z.boolean().default(false),
});
export type QuestionAnswer = z.input<typeof QuestionAnswerSchema>;

/**
 * A raw event of `@moonpie/harness` (`HarnessEvent`), passed through unchanged. `type` is one of
 * `status_changed`, `user_message`, `turn_started`, `text_delta`, `thinking_delta`, `message_done`,
 * `tool_call_started`, `tool_call_progress`, `tool_call_finished`, `permission_requested`, `permission_resolved`,
 * `ask_user`, `ask_user_resolved`, `todo_updated`, `usage`, `queue_position`, `llm_retry`, `context_compacted`,
 * `subagent_started`, `subagent_finished`, `mcp_status`, `permission_mode_changed`, `session_title`, `error`.
 * Payload fields are documented in `packages/harness/README.md`, section "Events".
 */
export interface AgentHarnessEvent {
  type: string;
  id: string;
  seq: number;
  ts: number;
  agentId: string;
  parentAgentId?: string;
  rootAgentId?: string;
  sessionId?: string;
  [field: string]: unknown;
}

export interface AgentRunSummary {
  status: 'completed' | 'max_turns' | 'aborted' | 'error';
  final_text: string;
  turns: number;
  usage: AgentUsage;
  error: { code: string; message: string } | null;
}

interface StreamEventBase {
  /** Per-session, strictly increasing. Not contiguous: replay from the log omits deltas, and a restart skips ahead. */
  seq: number;
  /** Epoch milliseconds. */
  time: number;
  session_id: string;
}

/**
 * One message of `GET /api/sessions/{id}/events` (SSE: `id: <seq>`, `event: <kind>`, `data: <this object>`) and of
 * `WS /api/sessions/{id}/ws` (one JSON text frame each).
 *
 * - `session`: the session row changed (state, title, pending requests, usage). The first event of every
 *   subscription is a `session` snapshot with `snapshot: true` and the current `last_seq` as its `seq`.
 * - `agent`: a harness event.
 * - `run`: a run ended.
 */
export type AgentStreamEvent =
  | (StreamEventBase & {
      kind: 'session';
      session: AgentSession;
      snapshot?: boolean;
      /**
       * Only on a snapshot that answers a replay cursor (`Last-Event-ID` / `?after=`) older than the retained event
       * log: events up to and including this `seq` were deleted by retention; the replay starts after it. Load the
       * transcript for the full conversation.
       */
      replay_truncated_through?: number;
    })
  | (StreamEventBase & { kind: 'agent'; event: AgentHarnessEvent })
  | (StreamEventBase & { kind: 'run'; run: AgentRunSummary });

/** Client to server frames of `WS /api/sessions/{id}/ws`. Each is answered by `{ kind: "ack", ref, ok, error? }`. */
export const SessionSocketCommandSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('message'), ref: z.string().max(64).optional(), text: z.string().min(1).max(200_000) }),
  z.object({ op: z.literal('interrupt'), ref: z.string().max(64).optional() }),
  z.object({ op: z.literal('permission'), ref: z.string().max(64).optional(), id: z.string(), answer: PermissionAnswerSchema }),
  z.object({ op: z.literal('question'), ref: z.string().max(64).optional(), id: z.string(), answer: QuestionAnswerSchema }),
  z.object({ op: z.literal('ping'), ref: z.string().max(64).optional() }),
]);
export type SessionSocketCommand = z.input<typeof SessionSocketCommandSchema>;
export interface SessionSocketAck {
  kind: 'ack';
  ref: string | null;
  ok: boolean;
  error?: { code: string; message: string };
}

/** `GET /api/sessions/{id}/transcript`. Messages are OpenAI chat messages with a `meta` object (id, ts, ...). */
export interface AgentTranscript {
  session: AgentSession;
  messages: Record<string, unknown>[];
  todos: { id: string; content: string; status: 'pending' | 'in_progress' | 'completed' }[];
}

// ---- Fleets ---------------------------------------------------------------------------------------------------

export const FLEET_TASK_STATES = ['queued', 'running', 'awaiting_permission', 'done', 'failed', 'cancelled', 'interrupted'] as const;
/** `interrupted`: the server restarted while the task was running. It is not re-run automatically; use retry. */
export type FleetTaskState = (typeof FLEET_TASK_STATES)[number];

const FleetTaskInputSchema = z.object({
  prompt: z.string().min(1).max(200_000),
  label: z.string().max(200).optional(),
});

export const FleetCreateSchema = z
  .object({
    name: z.string().trim().max(200).optional(),
    model: z.string().max(200).optional(),
    permission_mode: PermissionModeSchema.optional(),
    /** Agents of this fleet running at once. Capped by `agents.fleets.max_concurrency` and the key's agent cap. */
    concurrency: z.number().int().min(1).default(2),
    /** Run every task in this existing project ... */
    project_id: z.string().optional(),
    /** ... or give each task a fresh project made from a template or a clone. */
    project_per_task: z
      .object({
        template: z.string().max(64).optional(),
        git: z.object({ url: z.string().min(1).max(2000), shallow: z.boolean().default(true), branch: GitBranchSchema.optional() }).optional(),
        /** Name prefix of the projects. Default: the fleet name. */
        name_prefix: z.string().max(80).optional(),
        network: SandboxNetworkSchema.optional(),
      })
      .optional(),
    /** Explicit tasks ... */
    tasks: z.array(FleetTaskInputSchema).optional(),
    /** ... or the same as plain strings ... */
    prompts: z.array(z.string().min(1).max(200_000)).optional(),
    /** ... or a template with `{{name}}` placeholders (`{{input}}` for string inputs) and one input per task. */
    template: z.string().min(1).max(200_000).optional(),
    inputs: z.array(z.union([z.string(), z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))])).optional(),
    system_prompt: z.string().max(20_000).optional(),
    tools: z.array(z.string().max(100)).max(200).optional(),
    max_turns: z.number().int().min(1).optional(),
    max_tokens: z.number().int().min(16).optional(),
    token_budget: z.number().int().min(1).optional(),
  })
  .refine((input) => Boolean(input.project_id) !== Boolean(input.project_per_task), { message: 'give "project_id" or "project_per_task"' })
  .refine((input) => [input.tasks, input.prompts, input.template].filter((value) => value !== undefined).length === 1, {
    message: 'give exactly one of "tasks", "prompts" or "template" (with "inputs")',
  })
  .refine((input) => input.template === undefined || (input.inputs?.length ?? 0) > 0, { message: '"template" needs "inputs"' });
export type FleetCreate = z.input<typeof FleetCreateSchema>;

export interface FleetTask {
  id: string;
  index: number;
  label: string;
  prompt: string;
  state: FleetTaskState;
  /** The session that runs (or ran) this task; null until it starts. Watch it with the session routes. */
  session_id: string | null;
  project_id: string | null;
  /** What it is doing right now, one line. */
  activity: string;
  turns: number;
  tool_calls: number;
  usage: AgentUsage;
  /** 1-based while `queued`, else null. */
  queue_position: number | null;
  attempts: number;
  error: string | null;
  /** Start of the final answer. The whole text is in `GET /api/fleets/{id}/results`. */
  result_preview: string;
  started_at: number | null;
  finished_at: number | null;
}

export interface Fleet {
  id: string;
  /** The shared project, or null when every task has its own. */
  project_id: string | null;
  concurrency: number;
  /** Session ids of the tasks that have started, in task order. */
  sessions: string[];
  created_at: number;
  counts: { queued: number; running: number; finished: number; failed: number; awaiting_permission: number; cancelled: number; interrupted: number };
  name: string;
  owner: string;
  model: string;
  permission_mode: AgentPermissionMode;
  /** `running` while any task is queued, running or waiting for approval. */
  state: 'running' | 'done' | 'cancelled';
  finished_at: number | null;
  totals: AgentUsage & { turns: number; tool_calls: number };
  tasks: FleetTask[];
}

/** One line of `GET /api/fleets/{id}/results` (`?format=jsonl`), or an element of `results` (`json`, the default). */
export interface FleetResult {
  task_id: string;
  index: number;
  label: string;
  prompt: string;
  state: FleetTaskState;
  session_id: string | null;
  project_id: string | null;
  text: string;
  error: string | null;
  usage: AgentUsage;
  turns: number;
  duration_ms: number | null;
}

/** SSE messages of `GET /api/fleets/{id}/events`: `event: fleet`, data = the whole `Fleet`, at most 4 per second. */
export interface FleetStreamEvent {
  kind: 'fleet';
  fleet: Fleet;
}

// ---- `GET /api/agents/info` ------------------------------------------------------------------------------------

/** `GET /api/projects/{id}/egress`: the project's traffic through the egress proxy since the server started. */
export interface ProjectEgress {
  project_id: string;
  /** `agents.sandbox.egress_hosts` as it stands: null = any public host. */
  allow_list: string[] | null;
  /** Connections that reached their destination. */
  connections: number;
  /** Requests the proxy refused (allow-list, private address, port, malformed request). */
  refused: number;
  /** Bytes the sandboxes sent out / received. */
  bytes_up: number;
  bytes_down: number;
  /** Last request through the proxy, Unix seconds; null when none. */
  last_at: number | null;
  /** The last (up to 10) host names the allow-list refused, newest last. */
  refused_hosts: string[];
}

export interface AgentsInfo {
  sandbox: SandboxInfo;
  /** What this credential may do. */
  policy: {
    max_mode: AgentPermissionMode;
    default_mode: AgentPermissionMode;
    max_turns: number;
    max_concurrent: number;
    max_projects: number;
    project_max_bytes: number;
    project_max_files: number;
    max_file_bytes: number;
    fleet_max_tasks: number;
    fleet_max_concurrency: number;
    git_clone: boolean;
    web_tools: boolean;
  };
  /** Tools a server-side session can use (the `computer` tool never is). */
  tools: string[];
  /** Sub-agent profiles sessions offer to the `agent` tool (built-ins and `agents.sessions.profiles`). */
  agent_profiles?: AgentProfileSummary[];
  templates: ProjectTemplateInfo[];
  /** Running right now, for this credential and for the server. */
  running: { mine: number; server: number };
}

/** A sub-agent profile as `GET /api/agents/info` shows it (its instructions stay on the server). */
export interface AgentProfileSummary {
  name: string;
  description: string;
  model: string | null;
  permission_mode: AgentProfilePermissionMode;
  /** Allow-list; null = all of the session's tools. */
  tools: string[] | null;
  max_turns: number | null;
}

/** WebSocket subprotocols. A client that cannot set headers sends its key as `moonpie-key.<key>`. */
export const WS_PROTOCOL = 'moonpie';
export const WS_KEY_PROTOCOL_PREFIX = 'moonpie-key.';
