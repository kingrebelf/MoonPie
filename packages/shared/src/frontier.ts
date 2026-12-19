/**
 * Frontier CLIs (docs/FRONTIER-CLIS.md): Claude Code, Codex and Antigravity (Gemini) run as their own programs on the
 * server, each Moon-Pie account signed in with its own subscription, and appear in Moon-Pie as models (chat, Live,
 * meetings, agent sessions, Image Studio). Config section `frontier`, owned by the frontier module.
 */
import { z } from 'zod';

export const FRONTIER_PROVIDER_IDS = ['claude', 'codex', 'gemini'] as const;
export type FrontierProviderId = (typeof FRONTIER_PROVIDER_IDS)[number];

/** The model id each CLI has in Moon-Pie (`/v1/models`); `<id>:<cli model>` picks one of the CLI's own models. */
export const FRONTIER_MODEL_IDS: Record<FrontierProviderId, string> = {
  claude: 'claude-code',
  codex: 'codex',
  gemini: 'antigravity',
};

export const FRONTIER_PROVIDER_LABELS: Record<FrontierProviderId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  gemini: 'Gemini (Antigravity)',
};

/** Which CLI a model name belongs to, and the CLI's own model after the colon (`claude-code:opus`). */
export function parseFrontierModel(name: unknown): { provider: FrontierProviderId; model: string | null } | null {
  if (typeof name !== 'string') return null;
  const [base, ...rest] = name.trim().split(':');
  const provider = FRONTIER_PROVIDER_IDS.find((id) => FRONTIER_MODEL_IDS[id] === base);
  if (!provider) return null;
  const model = rest.join(':').trim();
  return { provider, model: model || null };
}

export const FRONTIER_APPROVAL_MODES = ['ask', 'edits', 'plan', 'bypass'] as const;

const ProviderBase = {
  enabled: z.boolean().default(true).describe('Offer this CLI as a model. It only shows once the program is installed on the server.'),
  binary: z.string().max(400).nullable().default(null).describe('The program to run: a full path, or a name looked up on PATH and in the usual install folders. Null: find it.'),
  models: z.array(z.string().min(1).max(80)).max(20).default([]).describe('The CLI\'s own model names to offer as extra entries (`<id>:<name>`), for example `opus` or `sonnet` for Claude Code.'),
  default_model: z.string().max(80).nullable().default(null).describe('The CLI model the plain entry uses. Null: whatever the CLI itself defaults to.'),
  chat_approvals: z.enum(FRONTIER_APPROVAL_MODES).default('ask').describe('What the CLI may do without asking when it runs from chat, Live or a meeting: `ask` (every action its own rules ask about comes to Moon-Pie), `edits` (file edits in its folder go ahead), `plan` (read-only), `bypass` (asks nothing).'),
  extra_args: z.array(z.string().max(400)).max(30).default([]).describe('Extra command-line arguments, after Moon-Pie\'s own.'),
};

export const FrontierConfigSchema = z
  .object({
    enabled: z.boolean().default(true).describe('Offer the frontier CLIs (Claude Code, Codex, Antigravity) that are installed on the server as models.'),
    allow: z.enum(['admins', 'everyone']).default('admins').describe('Who may use them. The CLIs run commands on the server as the Moon-Pie service user (with their own approvals and sandbox), so by default only admins. `everyone`: every account with the `llm` scope, each on its own sign-in.'),
    claude: z.object({ ...ProviderBase }).prefault({}),
    codex: z.object({ ...ProviderBase }).prefault({}),
    gemini: z
      .object({
        ...ProviderBase,
        args: z.array(z.string().max(200)).max(10).default(['acp']).describe('How to start Antigravity\'s ACP agent: `["acp"]` for `agy acp`; `[]` for the `antigravity-acp` program.'),
        unattended: z
          .enum(['never', 'allow'])
          .default('never')
          .describe('Background use (a sub-agent of another agent, a scheduled or fleet run, an API key without a person). `never`: Gemini only answers when a person drives it (chat, Live, meetings, its terminal), which is what Google allows on consumer plans. `allow`: only for an Antigravity sign-in with an AI Studio API key or Gemini Enterprise.'),
      })
      .prefault({}),
    attach_mcp: z.boolean().default(true).describe('Give the CLIs Moon-Pie\'s own MCP server, so they can hand work to local agents and models and use the studios.'),
    idle_minutes: z.number().int().min(1).max(1440).default(20).describe('Close a chat\'s CLI process after this many idle minutes. The conversation carries on from the CLI\'s own saved session next time.'),
    max_processes: z.number().int().min(1).max(64).default(8).describe('CLI processes one account may have running at once (chats, Live, sub-agents and terminals together).'),
    terminal: z.boolean().default(true).describe('Let people open the CLIs\' own screens in a terminal on the CLIs page (to sign in, and to look at or change a session by hand).'),
    approval_timeout_minutes: z.number().int().min(0).max(1440).default(30).describe('Decline an approval nobody answered after this many minutes. 0: wait for ever.'),
  })
  .prefault({});
export type FrontierConfig = z.infer<typeof FrontierConfigSchema>;

export const FRONTIER_ROUTES = {
  /** What is installed and signed in for the caller's account, open sessions, open approvals. */
  status: '/v1/frontier',
  /** Open approvals of the caller's account; `?wait=25&since=<version>` waits for a change. */
  approvals: '/v1/frontier/approvals',
  approval: '/v1/frontier/approvals/:id',
  /** The CLI sessions of the caller's account (chats, Live, sub-agents, Image Studio). */
  sessions: '/v1/frontier/sessions',
  session: '/v1/frontier/sessions/:id',
  /** Open a terminal: `{ provider, action: 'login' | 'open' | 'resume', session? }`. */
  terminals: '/v1/frontier/terminals',
  terminal: '/v1/frontier/terminals/:id',
  /** WebSocket of a terminal (raw bytes both ways; text frames `{"resize":[cols,rows]}`). */
  terminalSocket: '/api/frontier/terminals/:id/ws',
  /** Make pictures with Codex (ChatGPT Image) or Antigravity (Nano Banana). */
  images: '/v1/frontier/images',
  /** A picture or file a CLI made (served to the account that made it). */
  file: '/v1/frontier/files/:id',
  /** One task for a CLI, start to finish (the `ask_frontier_agent` tool of local agents and MCP clients). */
  run: '/v1/frontier/run',
} as const;

export const FrontierRunSchema = z.object({
  /** `claude`, `codex`, `gemini`, or a model id (`claude-code`, `codex:gpt-5.5`). */
  agent: z.string().trim().min(1).max(120),
  task: z.string().trim().min(1).max(200_000),
  /** Continue an earlier task's CLI session (the `session` of its answer). */
  session: z.string().max(80).nullable().default(null),
  /** Approvals: `ask` waits for a person in Moon-Pie, `edits` lets file edits through, `plan` is read-only. */
  mode: z.enum(['ask', 'edits', 'plan']).default('ask'),
});
export type FrontierRun = z.input<typeof FrontierRunSchema>;

export const FRONTIER_TERMINAL_ACTIONS = ['login', 'open', 'resume'] as const;

export const FrontierTerminalCreateSchema = z.object({
  provider: z.enum(FRONTIER_PROVIDER_IDS),
  /** `login`: the CLI's sign-in. `open`: the CLI's own screen in a fresh folder. `resume`: a Moon-Pie CLI session. */
  action: z.enum(FRONTIER_TERMINAL_ACTIONS).default('open'),
  /** With `resume`: the Moon-Pie CLI session id (`GET /v1/frontier/sessions`). */
  session: z.string().max(80).optional(),
  cols: z.number().int().min(20).max(500).default(120),
  rows: z.number().int().min(5).max(200).default(36),
});
export type FrontierTerminalCreate = z.input<typeof FrontierTerminalCreateSchema>;

export const FrontierApprovalAnswerSchema = z.object({
  decision: z.enum(['allow_once', 'allow_always', 'deny']),
  feedback: z.string().max(2000).optional(),
});
export type FrontierApprovalAnswer = z.infer<typeof FrontierApprovalAnswerSchema>;

export const FrontierImageRequestSchema = z.object({
  provider: z.enum(['codex', 'gemini']),
  prompt: z.string().trim().min(1).max(4000),
  /** Pictures to start from or edit (data URLs). */
  images: z.array(z.string().max(16 * 1024 * 1024)).max(4).default([]),
  /** How many pictures (one request each). */
  count: z.number().int().min(1).max(4).default(1),
  size: z.enum(['square', 'portrait', 'landscape']).default('square'),
  /** The CLI model to use (Nano Banana's Gemini model, for example). Null: the CLI's own choice. */
  model: z.string().max(80).nullable().default(null),
});
export type FrontierImageRequest = z.input<typeof FrontierImageRequestSchema>;

export type FrontierSignInState = 'signed_in' | 'signed_out' | 'unknown';

export interface FrontierProviderStatus {
  provider: FrontierProviderId;
  label: string;
  /** The model id in Moon-Pie. */
  model_id: string;
  enabled: boolean;
  installed: boolean;
  binary: string | null;
  version: string | null;
  sign_in: FrontierSignInState;
  sign_in_detail: string;
  /** Model entries offered (`claude-code`, `claude-code:opus`). */
  models: string[];
  /** What the provider allows here (Gemini: only when a person drives it). */
  policy: string | null;
  /** How to install it, when it is missing. */
  install_hint: string;
  /** It can make pictures (Codex, Antigravity). */
  images: boolean;
}

export interface FrontierSessionInfo {
  id: string;
  provider: FrontierProviderId;
  /** Where it came from: `chat`, `live`, `meeting`, `agent`, `subagent`, `image`. */
  surface: string;
  title: string;
  /** The CLI's own session id (what the terminal resumes). */
  vendor_session: string | null;
  model: string | null;
  cwd: string;
  /** `running`, `waiting` (an approval is open), `idle`, `closed`. */
  state: 'running' | 'waiting' | 'idle' | 'closed';
  /** A terminal has the session; Moon-Pie waits until it is closed. */
  in_terminal: boolean;
  created_at: number;
  last_active_at: number;
}

export interface FrontierApproval {
  id: string;
  session_id: string;
  provider: FrontierProviderId;
  surface: string;
  /** One line: what will happen. */
  title: string;
  reason: string;
  /** `read`, `write`, `exec`, `network`, `computer`. */
  risk: string;
  dangerous: boolean;
  can_always: boolean;
  args: Record<string, unknown>;
  created_at: number;
}

export interface FrontierStatus {
  enabled: boolean;
  /** The Moon-Pie account the sign-ins belong to (`user:<id>` or `key:<id>`). */
  account: string;
  providers: FrontierProviderStatus[];
  sessions: FrontierSessionInfo[];
  approvals: FrontierApproval[];
  terminal: boolean;
}

export interface FrontierApprovalsResponse {
  version: number;
  approvals: FrontierApproval[];
}

export interface FrontierTerminalInfo {
  id: string;
  provider: FrontierProviderId;
  action: string;
  title: string;
  /** WebSocket path. */
  socket: string;
  created_at: number;
}

export interface FrontierImageResult {
  provider: 'codex' | 'gemini';
  images: { url: string; mime_type: string; prompt: string | null }[];
  text: string;
}
