/**
 * Types shared by the main process, the preload bridge and the renderer.
 * Nothing in this file may import Node or Electron: it is bundled into all three.
 */
import type {
  AgentStatus,
  HarnessEvent,
  ImageData,
  McpConnectionState,
  PermissionMode,
  PermissionRequest,
  PermissionResponse,
  PoolAgentSnapshot,
  PoolEvent,
  PoolStats,
  TodoItem,
  Usage,
} from '@moonpie/harness';
import type { AgentSessionContext } from '@moonpie/shared';
import type { AgentTuning } from './agent-tuning.js';
import type { SamplingOverride, SamplingValues } from './agent-prefs.js';

export type { AgentTuning, SamplingOverride, SamplingValues };
export type { AgentStatus, HarnessEvent, ImageData, McpConnectionState, PermissionMode, PermissionRequest, PermissionResponse, PoolAgentSnapshot, PoolEvent, PoolStats, TodoItem, Usage };

/* ------------------------------------------------------------------ settings */

export const SETTINGS_VERSION = 4;

/** Appearance as saved by the app: the `@moonpie/ui` theme choice (mode, palette, options, custom palettes). */
export interface AppearanceSettings {
  /** A `ThemeChoice` of `@moonpie/ui`, stored as it is; null = never changed (dark, Moon-Pie palette). */
  theme: Record<string, unknown> | null;
  /** Page background of the chosen palette in both modes, so the window can be created in the right colour. */
  bg: { dark: string; light: string } | null;
}

export interface RuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface ServerProfile {
  id: string;
  name: string;
  /** Origin of the Moon-Pie server, without a trailing slash and without `/v1`. */
  url: string;
  /** Last four characters of the stored API key; the key itself never leaves the main process. */
  keyTail: string | null;
  hasKey: boolean;
  /** Scopes learned at the last successful connection test. */
  scopes: string[];
  lastOkAt: number | null;
  /**
   * Custom update address for this server ("Use a custom update address"). Null: updates come from
   * `<url>/downloads/`, the address that follows from the server itself.
   */
  updateUrl: string | null;
}

export type SshAuth = 'key' | 'agent' | 'password';

export interface SshHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  /** Private key file on this computer (auth = key). */
  keyPath: string | null;
  /** A passphrase / password is stored in the OS keychain for this host. */
  hasSecret: boolean;
  /** Id of another saved host to connect through (ProxyJump). */
  jumpHostId: string | null;
  /** Seconds between keepalives; 0 disables them. */
  keepaliveSec: number;
  defaultCwd: string | null;
}

export interface McpServerEntry {
  name: string;
  transport: 'stdio' | 'http';
  command: string | null;
  args: string[];
  cwd: string | null;
  url: string | null;
  enabled: boolean;
  /** Names of environment variables (stdio) whose values live in the keychain. */
  envKeys: string[];
  /** Names of HTTP headers whose values live in the keychain. */
  headerKeys: string[];
}

export interface ModelPrefs {
  /** Set by hand in Settings; wins over what the server says. */
  contextWindow?: number;
  /** What the server last reported (`ctx_per_slot`), refreshed whenever it changes. */
  serverContextWindow?: number;
  /** null = unknown, ask the server. */
  vision?: boolean | null;
  /** Sampling of this model: replaces the global values it sets (shared/agent-prefs.ts). */
  sampling?: SamplingOverride;
}

export interface Settings {
  version: number;
  onboarded: boolean;
  activeServerId: string | null;
  servers: ServerProfile[];
  defaults: {
    model: string;
    permissionMode: PermissionMode;
    contextWindow: number;
    maxTurns: number;
  };
  /** Global sampling (shared/agent-prefs.ts). A model's own values and a session's override it. */
  sampling: SamplingValues;
  models: Record<string, ModelPrefs>;
  /** Custom instructions added to every agent's system prompt: for all sessions, and per workspace (by `workspaceKey`). */
  instructions: { global: string; workspaces: Record<string, string> };
  appearance: AppearanceSettings;
  tools: { disabled: string[] };
  shell: { path: string | null };
  /**
   * `syncServerId`: the server whose per-owner memory global memory syncs with (docs/MEMORY-SYNC.md); null: no sync.
   * `saveBeforeCompaction` / `sessionRecall`: docs/MEMORY-RECALL.md.
   */
  memory: { auto: boolean; syncServerId: string | null; syncAuto: boolean; saveBeforeCompaction: boolean; sessionRecall: boolean };
  skills: { disabled: string[] };
  mcp: { servers: McpServerEntry[]; disabledTools: string[] };
  permissions: {
    protectedPaths: { enabled: boolean; extra: string[] };
    /** Rules that only apply in one workspace, keyed by workspace key (see `workspaceKey`). */
    workspaces: Record<string, RuleSet>;
    autoApproveWebFetch: boolean;
    /** Settings > Permissions > Auto mode (shared/auto-mode.ts). */
    auto: import('./auto-mode.js').AutoModeSettings;
  };
  ssh: { hosts: SshHost[] };
  /** Docker/Podman container workspaces (shared/container.ts). */
  container: import('./container.js').ContainerSettings;
  recentFolders: string[];
  computer: {
    confirmInAsk: boolean;
    maxWidth: number;
    maxHeight: number;
    panicHotkey: string;
    /** Display computer control sees and acts on (Electron display id); null = the main display. */
    displayId: string | null;
  };
  /**
   * The agent browser (`browser` tool, main/browser/). `showWindow`: open its window on screen instead of hidden.
   * `autoSubmit`: in Auto mode, let the agent submit web forms without asking (off: a submit always asks).
   */
  browser: { showWindow: boolean; autoSubmit: boolean };
  /**
   * `source`: where updates come from: `auto` (the server's /downloads, then GitHub Releases), `server`,
   * `github`, or `off`. `channel`: `prerelease` also takes pre-releases. `autoDownload`: download in the background
   * (off: only tell me). The server feed follows the active server profile (its `updateUrl`, or
   * `<server>/downloads/`). `skipVersion`: set by "Reinstall the previous version" to the version the person went
   * back from; versions up to it are not downloaded or installed automatically (a newer one is). Null or absent: none.
   */
  updates: { source: 'auto' | 'server' | 'github' | 'off'; channel: 'stable' | 'prerelease'; autoDownload: boolean; skipVersion?: string | null };
  /**
   * `chats`: agents may message you on the chat apps linked to the server (`notify_me`), and local schedules' results
   * are forwarded there too (docs/SCHEDULES.md, docs/CHANNELS.md). Needs a server key with the agents scope.
   */
  /** `serverAlerts`: the health watchdog of connected servers as system notifications (main/server-alerts.ts). */
  notifications: { approval: boolean; finished: boolean; chats: boolean; serverAlerts: boolean };
  fleet: { defaultConcurrency: number };
  security: { allowWeakSecretStorage: boolean };
  /** Swarm mode and orchestrator sessions (docs/SWARM.md). */
  swarm: SwarmSettings;
  /** Harness limits shown on Settings, "Agent tuning" (shared/agent-tuning.ts). */
  agentTuning: AgentTuning;
  /** Start at login, keep awake, quick-ask hotkey (shared/desktop-extras.ts). */
  desktop: import('./desktop-extras.js').DesktopSettings;
  /** Named sub-agent profiles for the `agent` and `batch` tools (docs/AGENT-PROFILES.md). */
  agentProfiles: import('./agent-profiles.js').AgentProfileSettings;
}

export type SwarmModeSetting = 'off' | 'auto' | 'always';

export interface SwarmSettings {
  /** `auto`: split agentic work when the planner judges it worthwhile; `always`: whenever it can. */
  mode: SwarmModeSetting;
  /** Workers at once; 0 = what the server reports it can run (capped at 16). */
  maxParallel: number;
  /** GPUs a swarm should use; null = as many as the work needs (the server decides). */
  maxGpus: number | null;
  isolation: 'locks' | 'worktrees';
  budget: { maxAgents: number; maxTokens: number; maxMinutes: number };
  /** Defaults of new orchestrator sessions; null = the session's model. */
  orchestratorModel: string | null;
  workerModel: string | null;
}

/* --------------------------------------------------------------- environments */

export type EnvSpec =
  | { kind: 'local'; cwd: string }
  | { kind: 'ssh'; hostId: string; cwd: string }
  /** Agent loop on this computer, tools acting on a server project through the remote-workspace protocol. */
  | { kind: 'project'; serverId: string; projectId: string; projectName: string }
  /**
   * A folder on this computer whose shell commands run in a long-lived Docker/Podman container with the folder
   * bind-mounted (shared/container.ts). File tools act on the folder directly.
   */
  | { kind: 'container'; cwd: string; image: string; network: boolean };

export function workspaceKey(env: EnvSpec): string {
  if (env.kind === 'local') return `local:${env.cwd}`;
  if (env.kind === 'ssh') return `ssh:${env.hostId}:${env.cwd}`;
  if (env.kind === 'container') return `container:${env.cwd}`;
  return `project:${env.serverId}:${env.projectId}`;
}

export interface DirListing {
  path: string;
  parent: string | null;
  entries: { name: string; type: 'file' | 'dir' | 'other' }[];
  truncated: boolean;
}

export type SshState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'closed' | 'error';

export interface SshStatus {
  hostId: string;
  state: SshState;
  detail?: string;
  /** Live connections held by sessions and fleets. */
  connections: number;
}

export interface HostKeyPrompt {
  requestId: string;
  hostId: string | null;
  hostLabel: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  status: 'unknown' | 'changed' | 'revoked';
}

export interface SshImportCandidate {
  alias: string;
  host: string;
  port: number;
  username: string | null;
  keyPath: string | null;
  proxyJump: string | null;
  keepaliveSec: number | null;
  /** Already saved under this alias. */
  exists: boolean;
}

export interface SshTestResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
  os?: string;
  shell?: string;
  home?: string;
  user?: string;
  hostname?: string;
}

/* -------------------------------------------------------------------- server */

export interface ModelInfo {
  id: string;
  label: string;
  /** null when the server does not say. */
  vision: boolean | null;
  contextWindow: number | null;
  /** What runs it on the server (`llama.cpp`, `ninfer`, ...); null when the server does not say. */
  engine?: string | null;
  /** A frontier CLI's heading in model menus ("Claude Code", "Codex (this PC)"); absent for the server's own models. */
  group?: string | null;
  /** The CLI's own model this entry runs, for menus ("Opus"); absent: the CLI's default. */
  choice?: string | null;
  /** One line about the CLI's model, when the CLI says. */
  description?: string | null;
}

export interface ConnectionStep {
  id: 'reach' | 'key' | 'models' | 'queue' | 'features';
  label: string;
  ok: boolean | null;
  detail: string;
}

export interface ServerFeatures {
  /** `/api/projects` answers: server projects exist. */
  projects: boolean;
  /** Key may read the monitor / LLM status. */
  monitor: boolean;
  /** Key may manage keys. */
  keys: boolean;
  /** Key has the `admin` scope. */
  admin: boolean;
  /** Server-side web search / fetch helpers. */
  webTools: boolean;
}

export interface QueueBrief {
  model: string;
  waiting: number;
  running: number;
  capacity: number;
  freeSlots: number;
}

export interface ConnectionTest {
  ok: boolean;
  url: string;
  reachable: boolean;
  latencyMs: number | null;
  keyValid: boolean | null;
  /** Scopes of the key. `exact` when the server returned the key record, otherwise inferred by probing routes. */
  scopes: string[];
  scopesExact: boolean;
  models: ModelInfo[];
  defaultModel: string | null;
  queue: QueueBrief[] | null;
  features: ServerFeatures;
  steps: ConnectionStep[];
  serverVersion: string | null;
}

export interface ServerProject {
  id: string;
  name: string;
  description: string;
  origin: { type: 'empty' } | { type: 'template'; template: string } | { type: 'git'; url: string };
  created_at: number;
  updated_at: number;
  /** Set when the server says (newer servers always do). */
  network?: 'none' | 'egress' | 'host';
  shared_with?: string[];
  session_count?: number;
  file_count?: number;
  size_bytes?: number;
  over_quota?: boolean;
  mcp_count?: number;
}

export interface ProjectsResult {
  /** false = the server answered 404 / 501 for `/api/projects`: the feature is not there yet. */
  supported: boolean;
  /** Key lacks the `projects` scope. */
  forbidden: boolean;
  projects: ServerProject[];
  error?: string;
  /** From `GET /api/agents/info`; null when the server does not say. */
  info?: {
    sandbox: { backend: string; secure: boolean; execAvailable: boolean; detail: string };
    /** Highest permission mode this key may use for sessions on the server. */
    maxMode: PermissionMode;
    gitClone: boolean;
    templates: { id: string; name: string; description: string }[];
    /** Network modes a project may use on this server (`sandbox.network_modes`). Empty when the server does not say. */
    networkModes?: ('none' | 'egress' | 'host')[];
    /** Tool names a server session may be limited to. */
    tools?: string[];
    /** Highest turn limit a server session may ask for. */
    maxTurns?: number | null;
  } | null;
}

/** Loose shapes for the Server panel; each part is null when the key may not read it or the route is missing. */
export interface ServerOverview {
  fetchedAt: number;
  scopes: string[];
  features: ServerFeatures;
  llm: { replicas: ReplicaBrief[]; queues: QueueBrief[] } | null;
  system: Record<string, unknown> | null;
  snapshot: Record<string, unknown> | null;
  pool: Record<string, unknown> | null;
  /** `GET /api/pool/scenes` (`PoolScenesStatus`), admin keys only; absent on older servers. */
  scenes?: Record<string, unknown> | null;
  ownKey: ApiKeyBrief | null;
  ownUsage: Record<string, unknown> | null;
  errors: Record<string, string>;
}

export interface ReplicaBrief {
  id: string;
  model: string;
  type: string;
  gpu: number | null;
  state: string;
  capacity: number;
  busy: number;
  healthy: boolean;
  load_s: number | null;
  restarts: number;
  last_error: string | null;
}

export interface ApiKeyBrief {
  id: string;
  prefix: string;
  last_four: string;
  name: string;
  scopes: string[];
  models: string[];
  rpm: number;
  tpm: number;
  max_concurrent: number;
  monthly_token_quota: number;
  daily_job_quota: number;
  priority: string;
  expires_at: number | null;
  enabled: boolean;
  created_at: number;
  last_used_at: number | null;
  note: string;
  ip_allow?: string[];
}

/* ------------------------------------------------------------------ sessions */

export type SessionStatus = AgentStatus;

export interface SessionInfo {
  id: string;
  title: string;
  env: EnvSpec;
  /** Short human label of the environment, e.g. `~/code/app` or `build-box:/srv/app`. */
  envLabel: string;
  serverId: string | null;
  model: string;
  permissionMode: PermissionMode;
  pinned: boolean;
  archived: boolean;
  computerUse: boolean;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  running: boolean;
  messageCount: number;
  usage: Usage;
  parentId: string | null;
  /** `local`: the loop runs in this app. `server`: a session hosted by the Moon-Pie server that this app is attached to. */
  origin: 'local' | 'server';
  remote: { serverId: string; projectId: string; sessionId: string; lastSeq?: number } | null;
  /** Approvals or questions waiting for the user. */
  pending: number;
  /** `orchestrator`: a coordinator that runs worker sessions. Absent = an ordinary agent session. */
  kind?: 'agent' | 'orchestrator';
  /** Swarm mode of this session: `inherit` follows Settings. */
  swarm?: 'inherit' | SwarmModeSetting;
  orchestratorModel?: string | null;
  workerModel?: string | null;
  /**
   * Incognito (docs/INCOGNITO.md): kept in memory only, no transcript, replay log or index entry, no memories;
   * closing it (or the window, or the app) discards it.
   */
  incognito?: boolean;
  /** Incognito: the temporary folder it works in (deleted when it closes), or null when it works elsewhere. */
  scratchDir?: string | null;
  /** Custom instructions of this session only (added after the global and workspace ones). */
  instructions?: string;
  /** Sampling of this session: replaces the global and model values it sets. */
  sampling?: SamplingOverride;
}

export type Attachment =
  | { kind: 'image'; name: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; dataBase64: string }
  | { kind: 'file'; name: string; path: string }
  | { kind: 'text'; name: string; text: string };

export interface SessionOpenResult {
  session: SessionInfo;
  /** Replay log: every non-delta harness event of the session, oldest first. */
  events: HarnessEvent[];
  todos: TodoItem[];
}

/* --------------------------------------------------------------------- fleet */

export interface FleetTaskSpec {
  id: string;
  label: string;
  prompt: string;
  env: EnvSpec;
  /** Higher runs first among the fleet's queued tasks (shared/agent-tuning.ts, FLEET_PRIORITIES). Default 0. */
  priority?: number;
  /** This task's own permission mode, set on the board; null or missing = the fleet's mode. */
  permissionMode?: PermissionMode | null;
}

export type FleetState = 'running' | 'done' | 'cancelled';

export interface FleetInfo {
  id: string;
  name: string;
  createdAt: number;
  finishedAt: number | null;
  state: FleetState;
  concurrency: number;
  model: string;
  serverId: string | null;
  permissionMode: PermissionMode;
  tasks: FleetTaskSpec[];
  stats: PoolStats;
  /** Set when the fleet runs on the Moon-Pie server (its own agent pool) instead of in this app. */
  remote: { serverId: string; fleetId: string; projectId: string } | null;
}

export interface FleetSample {
  t: number;
  /** Completion tokens per second across the fleet since the previous sample. */
  tps: number;
  running: number;
  queued: number;
  tokens: number;
}

export interface FleetDetail {
  fleet: FleetInfo;
  agents: PoolAgentSnapshot[];
  samples: FleetSample[];
  results: Record<string, FleetResult>;
}

export interface FleetResult {
  taskId: string;
  state: 'done' | 'failed' | 'cancelled';
  text: string;
  error: string | null;
  usage: Usage;
  durationMs: number;
  turns: number;
  attempt: number;
}

/* ----------------------------------------------------------------- approvals */

export interface Approval {
  /** Unique key: `s:<sessionId>:<requestId>` or `f:<fleetId>:<taskId>:<requestId>`. */
  key: string;
  source: 'session' | 'fleet';
  sessionId: string | null;
  fleetId: string | null;
  taskId: string | null;
  /** Session title or fleet task label. */
  label: string;
  envLabel: string;
  request: PermissionRequest;
  createdAt: number;
  /** Raised by an incognito session: the decision is not written to the permission log. */
  incognito?: boolean;
}

export interface PermissionLogEntry {
  ts: number;
  source: 'session' | 'fleet';
  label: string;
  workspace: string;
  tool: string;
  summary: string;
  risk: string;
  dangerous: boolean;
  /** `auto` = decided by mode or rule without a prompt (only denials are logged in that case). */
  /** `reviewer_allow`: Auto mode's reviewer let it run without a prompt (`feedback` holds its reason). */
  decision: 'allow_once' | 'allow_always' | 'deny' | 'reviewer_allow';
  scope: 'session' | 'persistent' | 'workspace' | null;
  rule: string | null;
  feedback: string | null;
  mode: PermissionMode;
}

export interface PermissionsState {
  global: RuleSet;
  workspaces: Record<string, RuleSet>;
  protectedPaths: { enabled: boolean; extra: string[] };
  autoApproveWebFetch: boolean;
  auto: import('./auto-mode.js').AutoModeSettings;
  /** `settings.browser.autoSubmit`, shown on the Auto mode tab. */
  autoSubmit: boolean;
}

/* -------------------------------------------------------------------- memory */

export type MemoryScopeRef = { scope: 'global' } | { scope: 'project'; env: EnvSpec };

export interface MemoryItem {
  scope: 'global' | 'project';
  name: string;
  description: string;
  type: 'user' | 'feedback' | 'project' | 'reference';
  file: string;
  /** ISO 8601 time of the last write; missing on files written by hand. */
  updated?: string;
}

export interface MemoryDoc extends MemoryItem {
  content: string;
}

/** A keyword search result (harness memory/search.ts). */
export interface MemorySearchHit extends MemoryItem {
  score: number;
  matched: string[];
  snippet: string;
}

/** What one sync of global memory with a server did. */
export interface MemorySyncReport {
  pushed: string[];
  pulled: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  conflicts: { name: string; winner: 'local' | 'remote'; copy: string }[];
  unchanged: number;
  /** Memories that could not be copied or deleted (e.g. refused by the server); tried again next sync. */
  failed?: { name: string; error: string }[];
}

/** The sync of global memory with a server's per-owner memory (docs/MEMORY-SYNC.md). */
export interface MemorySyncStatus {
  serverId: string | null;
  serverName: string | null;
  auto: boolean;
  running: boolean;
  /** Epoch ms of the last finished sync with this server and key. */
  lastSyncAt: number | null;
  lastReport: MemorySyncReport | null;
  lastError: string | null;
}

export interface InstructionsDoc {
  /** Absolute path in the environment. */
  path: string;
  /** File that was found: MOONPIE.md, or a fallback (AGENTS.md / CLAUDE.md) that is read but never written. */
  file: string;
  exists: boolean;
  content: string;
}

/* -------------------------------------------------------------------- skills */

export interface SkillInfo {
  name: string;
  description: string;
  origin: 'builtin' | 'host' | 'global' | 'project';
  dir: string;
  enabled: boolean;
  /** Overridden by a skill with the same name in a later source. */
  shadowed: boolean;
}

export interface SkillDoc extends SkillInfo {
  body: string;
  raw: string;
  resources: string[];
  editable: boolean;
}

export interface SkillImportResult {
  ok: boolean;
  name: string | null;
  dir: string | null;
  files: number;
  bytes: number;
  errors: string[];
  warnings: string[];
}

export const SKILL_TEMPLATES = ['blank', 'checklist', 'workflow', 'reference'] as const;
export type SkillTemplate = (typeof SKILL_TEMPLATES)[number];

/* ----------------------------------------------------------------------- mcp */

export interface McpToolInfo {
  /** Full harness name `mcp__<server>__<tool>`. */
  fullName: string;
  name: string;
  description: string;
  readOnly: boolean;
  enabled: boolean;
}

export interface McpServerView extends McpServerEntry {
  state: McpConnectionState;
  toolCount: number;
  error: string | null;
  tools: McpToolInfo[];
}

export interface McpLogLine {
  ts: number;
  server: string;
  level: 'info' | 'warn' | 'error';
  text: string;
}

/* ------------------------------------------------------------------ session info panel */

/**
 * The session info panel and context meter of one session (`sessions.context`). A local session reports its live
 * agent's `contextReport()`; a session the server hosts reports what `GET /api/sessions/{id}/context` returns.
 * `loaded` false: no agent in memory (only the window is known; the meter takes the total from usage events).
 */
export interface DesktopSessionContext extends Omit<AgentSessionContext, 'environment' | 'connectors'> {
  origin: 'local' | 'server';
  environment: {
    kind: EnvSpec['kind'];
    label: string;
    /** The working folder as the agent sees it. */
    cwd: string | null;
    git: { branch: string | null; commit: string | null; remote: string | null } | null;
    /** The server's view of a hosted session (project, sandbox, mode cap). */
    server: AgentSessionContext['environment'] | null;
  };
  /** MCP servers: this app's (local sessions) or the server project's (hosted sessions). No commands, URLs or secrets. */
  connectors: { name: string; transport: 'stdio' | 'http'; state: string; tools: number; error: string | null }[];
}

/* ------------------------------------------------------------------ computer */

export interface ComputerCapabilities {
  platform: 'linux' | 'win32' | 'darwin' | 'other';
  /** Linux: `x11`, `wayland` or `headless`; Windows: `windows`; macOS: `macos`. */
  session: string;
  screenshot: { ok: boolean; detail: string };
  input: { ok: boolean; backend: 'xdotool' | 'ydotool' | 'powershell' | 'applescript' | 'cliclick' | null; detail: string };
  /** macOS only: what System Settings → Privacy & Security currently allows Moon-Pie. */
  macPermissions?: { accessibility: boolean | null; screenRecording: 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown' };
  /** What the user can do to make missing pieces work. */
  guidance: string[];
  panicHotkey: string;
  panicHotkeyRegistered: boolean;
  /** Reading the pointer position (Wayland has no common way; see computer/pointer.ts). */
  pointer?: { ok: boolean; backend: string | null; detail: string };
}

export interface ComputerState {
  /** An agent with computer control is currently running. */
  active: boolean;
  sessionIds: string[];
  lastAction: string | null;
}

/* ----------------------------------------------------------------------- app */

export interface SecretsStatus {
  /** OS-backed encryption is available. When false, secrets are kept in memory for this run only. */
  available: boolean;
  /** Electron's storage backend, e.g. `gnome_libsecret`, `kwallet6`, `basic_text`, `dpapi`. */
  backend: string;
  /** True for `basic_text`: encrypted with a fixed key, which protects against casual reading only. */
  weak: boolean;
  /** Secrets survive a restart. False when there is no encryption, or only weak encryption the user has not accepted. */
  persistent: boolean;
}

export interface AppInfo {
  version: string;
  electron: string;
  chrome: string;
  node: string;
  platform: string;
  arch: string;
  dataDir: string;
  defaultDataDir: string;
  homeDir: string;
  packaged: boolean;
  secrets: SecretsStatus;
}

export interface UpdateStatus {
  /** `no-feed`: every feed answered 404 (nothing published yet); not a failure. */
  state: 'disabled' | 'idle' | 'checking' | 'available' | 'not-available' | 'no-feed' | 'downloading' | 'downloaded' | 'error';
  version?: string;
  percent?: number;
  error?: string;
  /** The feed that answered (or that will be tried first). */
  url: string | null;
  /** This copy of the app: how it was installed and whether it can update itself. */
  kind?: import('./updates.js').InstallKind;
  selfUpdate?: boolean;
  /** Release notes of the new version, as plain text. */
  notes?: string | null;
  /** When the app cannot install the update itself: the file to download and how to install it. */
  manual?: { file: string; url: string; instruction: string; command: string | null } | null;
  /** Feeds that were tried and skipped (404, unreachable), with the reason. */
  skipped?: { feed: string; error: string }[];
  checkedAt?: number;
  /** The available version is held back from automatic updates because the person went back from it (`updates.skipVersion`). */
  held?: boolean;
  /** The version being downloaded or waiting for a restart is an older one: "Reinstall the previous version". */
  downgrade?: boolean;
}

/** Settings → Updates → "Reinstall the previous version": what going back would install, and how. */
export interface PreviousVersion {
  /** The running version. */
  current: string;
  /** The version to go back to, when one was found. */
  version: string | null;
  /** `install`: the app downloads it and installs it on restart; `manual`: a file to install by hand; `unsupported`. */
  mode: 'install' | 'manual' | 'unsupported';
  /** The feed it was found in. */
  feed: string | null;
  /** For `manual`: the file, its address and how to install it. */
  manual: { file: string; url: string; instruction: string; command: string | null } | null;
  /** Why nothing can be offered. */
  error: string | null;
  checkedAt: number;
}

export interface Bootstrap {
  app: AppInfo;
  settings: Settings;
  sessions: SessionInfo[];
  fleets: FleetInfo[];
  approvals: Approval[];
  sshStatus: SshStatus[];
  computer: ComputerState;
  update: UpdateStatus;
  /** UI state saved at the last run (see `app.saveUi`). */
  ui: Record<string, string | number | boolean | null>;
}

/* -------------------------------------------------------------------- events */

/** Everything the main process pushes to the renderer. */
export type AppEvent =
  | { type: 'session.event'; sessionId: string; event: HarnessEvent }
  /** Live mode: a piece of a streamed chat answer (`live.chat` with `stream`). */
  | { type: 'live.delta'; id: string; delta: string }
  | { type: 'session.updated'; session: SessionInfo }
  | { type: 'session.removed'; sessionId: string }
  | { type: 'session.speed'; sessionId: string; tokensPerSec: number }
  | { type: 'fleet.updated'; fleet: FleetInfo }
  | { type: 'fleet.removed'; fleetId: string }
  | { type: 'fleet.event'; fleetId: string; event: PoolEvent }
  | { type: 'fleet.sample'; fleetId: string; sample: FleetSample }
  | { type: 'approvals.changed'; approvals: Approval[] }
  | { type: 'settings.changed'; settings: Settings }
  | { type: 'ssh.hostkey'; prompt: HostKeyPrompt }
  | { type: 'ssh.hostkey.done'; requestId: string }
  | { type: 'ssh.status'; status: SshStatus }
  | { type: 'mcp.changed' }
  | { type: 'mcp.log'; line: McpLogLine }
  | { type: 'computer.state'; state: ComputerState }
  | { type: 'update.status'; status: UpdateStatus }
  | { type: 'window.state'; maximized: boolean; focused: boolean; fullscreen: boolean }
  | { type: 'navigate'; to: string; sessionId?: string; fleetId?: string; section?: string }
  | { type: 'datadir.progress'; done: number; total: number; bytes: number; file: string }
  | { type: 'panic'; stopped: number }
  | { type: 'connect.link'; server: string }
  /** A `moonpie://new` link opened without running: its new session, and the prompt for the composer (shared/desktop-extras.ts). */
  | { type: 'deeplink.draft'; sessionId: string; prompt: string }
  | { type: 'toast'; tone: 'info' | 'ok' | 'warn' | 'danger'; title: string; body?: string }
  /** Local schedules, their runs or notifications changed (shared/schedules-api.ts). */
  | { type: 'schedules.changed'; scheduleId?: string; runId?: string; unread?: number; serverId?: string }
  /** Requests waiting for a cold model (main/media.ts `genFetch`); empty when none wait. */
  | { type: 'model.loading'; waits: ModelLoadingWait[] }
  /** A followed Studio job moved (`studio.follow`): a state, a progress step, or the finished job. */
  | { type: 'studio.job'; jobId: string; state?: string; progress?: number; message?: string; job?: import('@moonpie/shared').JobView }
  /** The Studio's incognito switch changed (turned off by main when the window closed, or by the screen). */
  | { type: 'studio.incognito'; state: import('./media.js').StudioIncognito }
  /** The schedule event stream of a server (`schedules.watch`): `open` while live, else the screen polls. */
  | { type: 'schedules.stream'; serverId: string; state: 'open' | 'retrying' | 'closed' };

export const MODEL_PRESETS: { id: string; label: string; blurb: string }[] = [
  { id: 'qwen4-35b-a3b', label: 'Qwen 4', blurb: 'Qwen4-35B-A3B. The default for everyday agent work: fast, long context.' },
  { id: 'qwen3.8-27b', label: 'Standard', blurb: 'Qwen3.8-27B. The previous default.' },
  { id: 'qwen3.8-27b-uncensored', label: 'Uncensored', blurb: 'Qwen3.8-27B without refusals. For work the standard model declines.' },
];

/** Most agents a fleet runs at once: the sliders, Settings and the IPC contract all use this. A server fleet is also capped by the server's `fleets.max_concurrency`. */
export const MAX_FLEET_CONCURRENCY = 64;

export const PERMISSION_MODES: { id: PermissionMode; label: string; short: string; blurb: string }[] = [
  { id: 'plan', label: 'Plan first', short: 'Look, then show a plan', blurb: 'The agent only reads and looks around, changes nothing, then shows you a plan. Approve it and the session switches to Auto or Ask to carry it out.' },
  { id: 'ask', label: 'Ask', short: 'Ask before changes', blurb: 'Reading is free. Every edit, command, network or computer action waits for your approval.' },
  { id: 'auto', label: 'Auto', short: 'Safe actions run, risky ones ask', blurb: 'Edits and ordinary commands inside the workspace run on their own. Anything destructive, outside the workspace or on the network still asks.' },
  { id: 'bypass', label: "Don't ask", short: 'Never asks', blurb: 'Nothing is asked. Deny rules and protected paths still apply. Use it in a sandbox or a throwaway folder.' },
];

export function modelLabel(id: string): string {
  return MODEL_PRESETS.find((m) => m.id === id)?.label ?? id;
}

export function modeLabel(mode: PermissionMode): string {
  return PERMISSION_MODES.find((m) => m.id === mode)?.label ?? mode;
}

/** A request waiting for a cold model to load (`503 model_loading`), as the renderer shows it. */
export interface ModelLoadingWait {
  id: number;
  path: string;
  model: string | null;
  etaS: number | null;
  message: string;
  startedAt: number;
  estimatedAt: number;
  nextTryAt: number;
  attempt: number;
}
