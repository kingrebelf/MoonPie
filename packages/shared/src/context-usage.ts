/**
 * The context meter (docs/API.md "Session context"): how much of the model's context window a conversation or an
 * agent session uses, and an estimated split of it. Shared by the server's `GET /api/sessions/{id}/context`, the
 * web chat (which builds the same shape in the browser) and the desktop app.
 */
import type { AgentPermissionMode, AgentSession } from './agents.js';

/** The parts the meter splits context into, in drawing order. */
export const CONTEXT_PART_KEYS = ['messages', 'attachments', 'system_tools', 'mcp_tools', 'system_prompt', 'skills', 'instructions', 'memory', 'since_update'] as const;
export type ContextPartKey = (typeof CONTEXT_PART_KEYS)[number];

export interface ContextUsagePart {
  key: ContextPartKey;
  tokens: number;
  /** The split is estimated from text lengths (and scaled to the measured total when there is one). */
  estimated: boolean;
}

export interface ContextToolInfo {
  name: string;
  source: 'builtin' | 'mcp';
  /** MCP tools: the server (from `mcp__<server>__<tool>`). */
  server: string | null;
  /** Estimated tokens of its definition. */
  tokens: number;
}

export interface ContextConnector {
  name: string;
  transport: 'stdio' | 'http';
  enabled: boolean;
  shared: boolean;
  /** `not_started`: the session is not loaded (or its credential gets no MCP servers). */
  state: 'connected' | 'connecting' | 'reconnecting' | 'failed' | 'disabled' | 'closed' | 'not_started';
  tools: number;
  /** Why it failed; only for those who manage the project. */
  error: string | null;
}

/** `GET /api/sessions/{id}/context`. */
export interface AgentSessionContext {
  session_id: string;
  /** The agent is in memory: the breakdown, tools and files are known. False: only `limit` and `compact_at`. */
  loaded: boolean;
  model: string;
  /** Tokens in context: the last request's prompt + completion as the server counted them, plus estimates after it. */
  used: number | null;
  /** The context window the agent works with (what it compacts against). */
  limit: number;
  /** Automatic compaction starts above this; null when it is off. The meter draws `limit - compact_at` as the buffer. */
  compact_at: number | null;
  /** `used` is the server's count (true) or an estimate (no model request yet). */
  measured: boolean;
  breakdown: ContextUsagePart[];
  tools: ContextToolInfo[];
  /** Project instruction files in the system prompt (MOONPIE.md, AGENTS.md, CLAUDE.md), relative to the project. */
  instruction_files: { path: string; tokens: number; truncated: boolean }[];
  /** The memory index in the system prompt. */
  memory: { tokens: number; entries: number };
  skills: string[];
  environment: {
    project: { id: string; name: string };
    /** The agent's working directory, as the agent sees it. */
    cwd: string | null;
    git: { branch: string | null; commit: string | null; remote: string | null } | null;
    sandbox: AgentSession['sandbox'];
    permission_mode: AgentPermissionMode;
    /** The highest mode this session's credential may switch to. */
    max_mode: AgentPermissionMode;
  };
  connectors: ContextConnector[];
}
