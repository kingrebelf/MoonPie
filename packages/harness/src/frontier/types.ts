/**
 * Frontier CLIs (docs/FRONTIER-CLIS.md): Claude Code, Codex and Antigravity (Gemini) run as their own programs, with
 * their own sign-in, tools and approvals, and Moon-Pie drives them over the machine interface each one ships:
 *
 * - Claude Code: `claude --input-format stream-json --output-format stream-json`, with `--permission-prompt-tool stdio`
 *   so its approval prompts arrive as `can_use_tool` control requests (the protocol the Claude Agent SDK uses).
 * - Codex: `codex app-server` (JSON-RPC over stdio), OpenAI's interface for building Codex into other apps.
 * - Gemini: Antigravity's ACP agent (`agy acp` / `antigravity-acp`), or any Agent Client Protocol agent.
 *
 * A driver turns its CLI's stream into the provider-neutral `FrontierEvent`s below; `FrontierAgent` turns those into
 * the harness's own events, so a session on a CLI looks and is answered like any other Moon-Pie session.
 */

export type FrontierProvider = 'claude' | 'codex' | 'gemini';

export const FRONTIER_PROVIDERS: readonly FrontierProvider[] = ['claude', 'codex', 'gemini'];

/** What the person sees for each provider. */
export const FRONTIER_LABELS: Record<FrontierProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini (Antigravity)',
};

/**
 * How much the CLI may do without asking. `ask`: every action its own rules would ask about comes to Moon-Pie as an
 * approval. `edits`: file edits in the working folder go ahead, commands still ask. `plan`: read-only. `bypass`: the
 * CLI asks nothing (its own "dangerous" mode; only where the person chose it).
 */
export type FrontierApprovalMode = 'ask' | 'edits' | 'plan' | 'bypass';

export type FrontierToolKind = 'read' | 'edit' | 'exec' | 'network' | 'mcp' | 'other';

export interface FrontierPermissionAsk {
  /** Driver-local id; answer with `FrontierDriver.respond`. */
  id: string;
  /** The CLI's own tool name (`Bash`, `commandExecution`, `edit`, …). */
  tool: string;
  kind: FrontierToolKind;
  /** One line: what will happen (`Run: npm test`). */
  title: string;
  /** Why the CLI asks, when it says. */
  reason: string;
  input: Record<string, unknown>;
  /** The CLI offers "always allow" for this ask. */
  canAlways: boolean;
  /** The tool call this ask belongs to, when the CLI links them. */
  toolCallId?: string;
}

export type FrontierDecision = 'allow_once' | 'allow_always' | 'deny';

export interface FrontierUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** The model's context window, when the CLI reports it. */
  contextWindow?: number;
  /** Cost the CLI reports (Claude Code's `total_cost_usd`); informational on a subscription. */
  costUsd?: number;
}

export type FrontierEvent =
  /** The CLI's own session/thread id (for resume and the terminal), and the model it runs. */
  | { type: 'session'; vendorSessionId: string; model?: string }
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'tool_start'; id: string; name: string; kind: FrontierToolKind; title: string; input: Record<string, unknown> }
  | { type: 'tool_output'; id: string; chunk: string }
  | { type: 'tool_end'; id: string; name: string; ok: boolean; output: string }
  | { type: 'permission'; ask: FrontierPermissionAsk }
  /** An ask that is no longer open (answered elsewhere, or the turn stopped). */
  | { type: 'permission_closed'; id: string }
  /** A picture the CLI made (Codex image generation, Gemini's image tool). `path` on disk, or base64 `data`. */
  | { type: 'image'; mimeType: string; path?: string; data?: string; prompt?: string }
  | { type: 'plan'; items: { text: string; status: 'pending' | 'in_progress' | 'completed' }[] }
  | { type: 'usage'; usage: FrontierUsage }
  /** A warning or status line from the CLI (rate limit, retry, MCP server failed). */
  | { type: 'notice'; text: string; level: 'info' | 'warning' | 'error' };

export interface FrontierTurnResult {
  status: 'completed' | 'interrupted' | 'failed';
  /** The answer's text (all text of the turn). */
  text: string;
  error?: string;
  usage: FrontierUsage;
}

export interface FrontierImageInput {
  mimeType: string;
  /** Base64 without the data: prefix. */
  data: string;
}

export interface FrontierPromptInput {
  text: string;
  images?: FrontierImageInput[];
}

/** An MCP server the CLI should connect to (Moon-Pie's own `/mcp`, so it can reach local models and agents). */
export interface FrontierMcpServer {
  name: string;
  url: string;
  headers?: Record<string, string>;
}

export interface FrontierDriverOptions {
  /** The program to run (`claude`, `codex`, `agy`); a full path or a name on PATH. */
  binary: string;
  /** Arguments that replace the driver's own launch arguments' first part (`["acp"]` for agy). */
  args?: string[];
  /** Extra arguments after the driver's own. */
  extraArgs?: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
  /** The CLI's model name; unset: the CLI's default. */
  model?: string;
  /** Resume this CLI session/thread instead of starting a new one. */
  resume?: string;
  /** Added to the CLI's own system prompt (Moon-Pie's context: who is talking, what local agents exist). */
  systemAppend?: string;
  mcpServers?: FrontierMcpServer[];
  approvals: FrontierApprovalMode;
  /** How Moon-Pie names itself to the CLI. */
  clientName?: string;
  clientVersion?: string;
  /** Lines the CLI writes to stderr (for the log). */
  onStderr?: (line: string) => void;
  /** Called once the process exits (crash or close). */
  onExit?: (code: number | null, signal: string | null) => void;
  /** Tests: spawn something else. */
  spawn?: SpawnFn;
}

export type SpawnFn = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => import('node:child_process').ChildProcessWithoutNullStreams;

export interface FrontierDriver {
  readonly provider: FrontierProvider;
  /** The CLI's session/thread id once known. */
  readonly vendorSessionId: string | null;
  /** Model the CLI reports. */
  readonly model: string | null;
  /** Launch and handshake. Idempotent. */
  start(): Promise<void>;
  /** One user turn. Events stream through `onEvent`; resolves when the turn ends. One turn at a time. */
  prompt(input: FrontierPromptInput, onEvent: (event: FrontierEvent) => void): Promise<FrontierTurnResult>;
  /** Add text to the running turn, where the CLI supports it (else it is queued for the next turn by the caller). */
  steer?(text: string): Promise<boolean>;
  /** Answer an open approval. False when the id is not open. */
  respond(id: string, decision: FrontierDecision, feedback?: string): boolean;
  /** Stop the running turn. */
  interrupt(): Promise<void>;
  /** End the process. */
  close(): Promise<void>;
  readonly running: boolean;
  readonly alive: boolean;
}

export function emptyFrontierUsage(): FrontierUsage {
  return { inputTokens: 0, outputTokens: 0, cachedTokens: 0 };
}

/** The command that opens the CLI's own interactive screen on a session (the sidebar terminal). */
export function resumeCommand(provider: FrontierProvider, binary: string, vendorSessionId: string | null): string[] {
  if (!vendorSessionId) return [binary];
  switch (provider) {
    case 'claude':
      return [binary, '--resume', vendorSessionId];
    case 'codex':
      return [binary, 'resume', vendorSessionId];
    case 'gemini':
      return [binary, '--resume', vendorSessionId];
  }
}

/** The command that signs the CLI in (run in a terminal: it shows a link and asks for a code). */
export function loginCommand(provider: FrontierProvider, binary: string): string[] {
  switch (provider) {
    case 'claude':
      // `claude auth login --claudeai` signs in with the Claude subscription: it prints a link to open on any device
      // and asks for the code shown after signing in (works on a server with no browser).
      return [binary, 'auth', 'login', '--claudeai'];
    case 'codex':
      // Device-code sign-in works on a server with no browser.
      return [binary, 'login', '--device-auth'];
    case 'gemini':
      // `agy login --no-browser` prints a link to open on any device (headless servers, antigravity.google/docs/cli/install).
      return /agy(\.exe|\.cmd)?$/i.test(binary) ? [binary, 'login', '--no-browser'] : [binary];
  }
}
