/**
 * Named sub-agent profiles (docs/AGENT-PROFILES.md).
 *
 * The `agent` and `batch` tools of the harness start sub-agents. Without a profile a sub-agent uses the parent's
 * model, tools and permission mode. A profile gives it a name, its own model, a tool allow-list, a permission cap,
 * extra instructions and a turn limit. A profile can only narrow what the parent has: it never adds tools the parent
 * lacks and never raises the permission mode above the parent's.
 *
 * Used by the harness (`AgentConfig.agentProfiles`), the server (`config.agents.sessions.profiles`) and the desktop
 * app (Settings > Sub-agent profiles).
 */
import { z } from 'zod';

/**
 * - `inherit`: same mode as the parent agent.
 * - `read-only`: nothing that changes files; only read-only shell commands; never above the parent's mode.
 * - `ask` / `auto`: that mode, but never above the parent's mode.
 */
export const AGENT_PROFILE_PERMISSION_MODES = ['inherit', 'read-only', 'ask', 'auto'] as const;
export type AgentProfilePermissionMode = (typeof AGENT_PROFILE_PERMISSION_MODES)[number];

export const AGENT_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const AGENT_PROFILE_LIMITS = { maxProfiles: 32, maxTools: 64, maxPromptChars: 8000, maxDescriptionChars: 300, maxTurns: 5000 } as const;

export const AgentProfileSchema = z.object({
  /** Lower case letters, digits, `-` and `_`; what the model passes as `profile`. */
  name: z.string().trim().toLowerCase().regex(AGENT_PROFILE_NAME_RE, 'lower case letters, digits, - and _ (at most 40)').describe('What the model passes as `profile`: lower case letters, digits, `-` and `_`.'),
  /** One line shown to the model in the tool description and to people in the editor. */
  description: z.string().trim().max(AGENT_PROFILE_LIMITS.maxDescriptionChars).default('').describe('One line the model reads when it picks a profile.'),
  /** Model id for this profile's sub-agents. Empty or missing: the parent's model. */
  model: z.string().trim().max(200).optional().describe("Model id for this profile's sub-agents. Unset: the session's model."),
  /**
   * Tools the sub-agent may use (names, `prefix*` allowed, e.g. `mcp__github__*`). Missing or empty: all of the
   * parent's tools. Tools the parent does not have stay unavailable.
   */
  tools: z.array(z.string().trim().min(1).max(80)).max(AGENT_PROFILE_LIMITS.maxTools).optional().describe("Tools it may use (`prefix*` allowed). Unset: all of the session's tools; never more than the session has."),
  permission_mode: z.enum(AGENT_PROFILE_PERMISSION_MODES).default('inherit').describe("`inherit`, `read-only` (no file changes, read-only commands only), `ask` or `auto`; never above the session's mode."),
  /** Added to the sub-agent's system prompt. */
  system_prompt: z.string().max(AGENT_PROFILE_LIMITS.maxPromptChars).optional().describe("Instructions added to the sub-agent's system prompt."),
  /** Turn limit of one sub-agent run. Missing: half the parent's, at least 10; none when the parent has none. */
  max_turns: z.number().int().min(1).max(AGENT_PROFILE_LIMITS.maxTurns).optional().describe("Turn limit of one run. Unset: half the session's limit, at least 10; none when the session has none."),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;
export type AgentProfileInput = z.input<typeof AgentProfileSchema>;

/** A list of profiles with unique names (later ones win when a name repeats). */
export const AgentProfileListSchema = z
  .array(AgentProfileSchema)
  .max(AGENT_PROFILE_LIMITS.maxProfiles)
  .transform((list) => {
    const byName = new Map<string, AgentProfile>();
    for (const p of list) byName.set(p.name, p);
    return [...byName.values()];
  });

const READ_TOOLS = ['read', 'ls', 'glob', 'grep'];

/** Profiles every agent has unless the host turns them off. A custom profile with the same name replaces one. */
export const BUILTIN_AGENT_PROFILES: readonly AgentProfile[] = Object.freeze([
  {
    name: 'reviewer',
    description: 'Read-only reviewer: reads and searches code, runs read-only commands, reports problems. Cannot change anything.',
    tools: [...READ_TOOLS, 'bash', 'bash_output', 'todo_write', 'skill'],
    permission_mode: 'read-only',
    system_prompt:
      'You are a careful code reviewer. You must not change any file. Read the relevant code, look for bugs, unsafe behaviour, missing tests and unclear naming, and report each finding with the file path and line number, how serious it is, and a suggested fix. Say plainly when you found nothing.',
  },
  {
    name: 'researcher',
    description: 'Web researcher: searches the web and reads pages and local files, then reports with sources. Cannot change files.',
    tools: ['web_search', 'web_fetch', ...READ_TOOLS, 'todo_write', 'memory'],
    permission_mode: 'read-only',
    system_prompt:
      'You are a researcher. Search the web and read sources before answering. Prefer primary and recent sources. Report a short, plain answer first, then the details, and list every source URL you used. Say when sources disagree or when you could not find something.',
  },
  {
    name: 'coder',
    description: 'Coder: makes focused code changes with all of the parent\'s tools, then builds and tests them.',
    permission_mode: 'inherit',
    system_prompt:
      'You are a coder. Make the smallest change that does the task well, following the existing style of the code. Run the relevant build and tests after changing code and fix what you broke. Report which files you changed and how you checked them.',
  },
] satisfies AgentProfile[]);

/** Built-ins (unless `builtins` is false) merged with custom profiles; a custom profile replaces a built-in of the same name. */
export function mergeAgentProfiles(custom: readonly AgentProfile[] = [], options: { builtins?: boolean } = {}): AgentProfile[] {
  const byName = new Map<string, AgentProfile>();
  if (options.builtins !== false) for (const p of BUILTIN_AGENT_PROFILES) byName.set(p.name, p);
  for (const p of custom) byName.set(p.name, p);
  return [...byName.values()];
}

/** True when `tool` matches an allow-list entry (`name` or `prefix*`). */
export function profileAllowsTool(allow: readonly string[] | undefined, tool: string): boolean {
  if (!allow || allow.length === 0) return true;
  return allow.some((entry) => (entry.endsWith('*') ? tool.startsWith(entry.slice(0, -1)) : entry === tool));
}

/** `plan` (docs/PLAN-MODE.md) is the strictest: a profile under a planning parent stays in plan mode. */
const MODE_RANK = { plan: -1, ask: 0, auto: 1, bypass: 2 } as const;

/**
 * The permission mode a profile's sub-agent runs in, given the parent's current mode. Never above the parent's.
 * `read-only` keeps the parent's mode (capped at `auto`) and the harness additionally refuses anything that writes.
 */
export function profilePermissionMode<M extends 'plan' | 'ask' | 'auto' | 'bypass'>(profile: Pick<AgentProfile, 'permission_mode'>, parent: M): M | 'ask' | 'auto' {
  const mode = profile.permission_mode;
  if (mode === 'inherit') return parent;
  if (mode === 'read-only') return MODE_RANK[parent] > MODE_RANK.auto ? 'auto' : parent;
  return MODE_RANK[mode] < MODE_RANK[parent] ? mode : parent;
}
