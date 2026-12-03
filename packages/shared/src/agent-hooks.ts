/**
 * Agent hooks: commands the user configured to run around agent actions (docs/HOOKS.md). The schema lives here so
 * the harness, the server, the web app and the desktop app share one definition; the runner is in
 * `@moonpie/harness` (src/hooks/).
 *
 * A hook is user configuration, never something the model or a cloned repository can add: hosts load hooks from
 * their own settings (desktop settings, the server's project store) and hand them to the agent.
 */
import { z } from 'zod';

/** When a hook runs. */
export const HOOK_EVENTS = ['pre_tool', 'post_tool', 'session_start', 'run_end'] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

/** What of a hook's output goes back to the model. */
export const HOOK_FEEDBACK = ['never', 'on_failure', 'always'] as const;
export type HookFeedback = (typeof HOOK_FEEDBACK)[number];

export const HOOK_DEFAULT_TIMEOUT_SEC = 60;
export const HOOK_MAX_TIMEOUT_SEC = 600;
export const HOOK_MAX_COMMAND_CHARS = 4000;
export const HOOK_MAX_COUNT = 50;

export const HookSpecSchema = z.object({
  /** Stable id for editors; optional. */
  id: z.string().max(80).optional(),
  /** Short label shown in the transcript and the settings. */
  name: z.string().max(80).optional(),
  event: z.enum(HOOK_EVENTS),
  /**
   * For `pre_tool` / `post_tool`: which tools, as tool names or globs separated by `|`, e.g. `edit|write` or
   * `mcp__*`. Empty or `*` = every tool. Ignored for the other events.
   */
  matcher: z.string().max(300).optional(),
  /** Shell command, run with the environment's shell in the workspace root. */
  command: z.string().trim().min(1).max(HOOK_MAX_COMMAND_CHARS),
  /** Kill the command after this many seconds. Default 60, at most 600. */
  timeoutSec: z.number().int().min(1).max(HOOK_MAX_TIMEOUT_SEC).optional(),
  /**
   * When the output goes back to the model. Defaults: `pre_tool` block messages always go back; `post_tool` and
   * `run_end` on failure; `session_start` always (as context in the system prompt).
   */
  feedback: z.enum(HOOK_FEEDBACK).optional(),
  enabled: z.boolean().optional(),
});
export type HookSpec = z.infer<typeof HookSpecSchema>;

export const HookListSchema = z.array(HookSpecSchema).max(HOOK_MAX_COUNT);

export function defaultFeedback(event: HookEventName): HookFeedback {
  return event === 'session_start' || event === 'pre_tool' ? 'always' : 'on_failure';
}

export function hookLabel(hook: Pick<HookSpec, 'name' | 'command'>): string {
  const name = hook.name?.trim();
  if (name) return name;
  const cmd = hook.command.replace(/\s+/g, ' ').trim();
  return cmd.length > 40 ? `${cmd.slice(0, 39)}…` : cmd;
}

/**
 * Validate hooks from a settings file or a request. Bad entries are dropped and reported, so one broken hook does
 * not switch the others off.
 */
export function normalizeHooks(raw: unknown): { hooks: HookSpec[]; errors: string[] } {
  if (!Array.isArray(raw)) return { hooks: [], errors: raw === undefined || raw === null ? [] : ['hooks must be a list'] };
  const hooks: HookSpec[] = [];
  const errors: string[] = [];
  raw.slice(0, HOOK_MAX_COUNT).forEach((item, i) => {
    const parsed = HookSpecSchema.safeParse(item);
    if (parsed.success) hooks.push(parsed.data);
    else errors.push(`hook ${i + 1}: ${parsed.error.issues.map((x) => `${x.path.join('.') || 'value'} ${x.message}`).join('; ')}`);
  });
  if (raw.length > HOOK_MAX_COUNT) errors.push(`only the first ${HOOK_MAX_COUNT} hooks are used`);
  return { hooks, errors };
}

/** Ready-made hooks offered by the settings screens. Commands are examples; users edit them. */
export const HOOK_EXAMPLES: { title: string; description: string; hook: HookSpec }[] = [
  {
    title: 'Format after edits',
    description: 'Runs Prettier on the file the agent just changed.',
    hook: { name: 'Prettier', event: 'post_tool', matcher: 'edit|write|multi_edit', command: 'npx --no-install prettier --write "$MOONPIE_TOOL_PATH"', timeoutSec: 60, feedback: 'on_failure' },
  },
  {
    title: 'Run the tests at the end',
    description: 'When the agent finishes, run the tests. If they fail, the agent sees the output and keeps working.',
    hook: { name: 'Tests', event: 'run_end', command: 'npm test --silent', timeoutSec: 300, feedback: 'on_failure' },
  },
  {
    title: 'Block edits to lock files',
    description: 'Stops edits to package-lock.json. Exit code 2 blocks the tool call and tells the agent why.',
    hook: {
      name: 'No lock-file edits',
      event: 'pre_tool',
      matcher: 'edit|write|multi_edit',
      command: 'case "$MOONPIE_TOOL_PATH" in *package-lock.json) echo "Do not edit package-lock.json; run npm install instead." >&2; exit 2;; esac',
      timeoutSec: 10,
    },
  },
  {
    title: 'Project status at start',
    description: 'Shows git status and the branch to the agent when a session starts.',
    hook: { name: 'Git status', event: 'session_start', command: 'git status --short --branch', timeoutSec: 15, feedback: 'always' },
  },
];

/** `PUT /api/projects/:id/hooks`: replace a server project's hooks. */
export const ProjectHooksUpdateSchema = z.object({ hooks: HookListSchema });
export type ProjectHooksUpdate = z.input<typeof ProjectHooksUpdateSchema>;

/** `GET /api/projects/:id/hooks`. */
export interface ProjectHooks {
  project_id: string;
  hooks: HookSpec[];
  /** Whether commands can run on this server at all; without that, hooks are kept but never run. */
  exec_available: boolean;
  /** Epoch seconds of the last change, or null when never set. */
  updated_at: number | null;
}
