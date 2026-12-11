/**
 * Settings > Permissions > Auto mode: which kinds of action run without asking in Auto mode, and the optional
 * reviewer model that makes the call on the rest. The harness does the enforcing (`PermissionEngineOptions.autoPolicy`
 * and `AgentConfig.permissionReviewer`); this file holds the settings shape, the labels and the presets.
 */
import { z } from 'zod';
import type { AutoCategory } from '@moonpie/harness';

export type AutoChoice = 'allow' | 'ask';
/** Harness kinds plus `browser_submit` (the agent browser sending a form; `settings.browser.autoSubmit`). */
export type AutoKind = AutoCategory | 'browser_submit';
export type ReviewerStrictness = 'cautious' | 'balanced' | 'relaxed';

export interface AutoReviewerSettings {
  enabled: boolean;
  /** Model that reviews; null: the session's own model. */
  model: string | null;
  strictness: ReviewerStrictness;
  /** Also review actions on the danger list (they always ask otherwise). */
  includeDangerous: boolean;
  /** The person's own guidance for the reviewer. */
  instructions: string;
}

export interface AutoModeSettings {
  /** Every kind except `web_fetch` (kept in `permissions.autoApproveWebFetch`) and `browser_submit` (`browser.autoSubmit`). */
  policy: Record<Exclude<AutoKind, 'web_fetch' | 'browser_submit'>, AutoChoice>;
  reviewer: AutoReviewerSettings;
}

export type AutoGroup = 'files' | 'delete' | 'commands' | 'git' | 'remote' | 'web' | 'apps';

export interface AutoKindMeta {
  id: AutoKind;
  group: AutoGroup;
  label: string;
  detail: string;
  /** Examples, shown in monospace. */
  examples?: string;
  /** Auto mode's answer before this page existed. */
  default: AutoChoice;
  /** Shown with a warning tone when allowed. */
  risky?: boolean;
}

export const AUTO_GROUPS: { id: AutoGroup; label: string; blurb: string }[] = [
  { id: 'files', label: 'Files', blurb: 'Reading and changing files with the file tools and shell commands.' },
  { id: 'delete', label: 'Deleting', blurb: 'Only files inside the workspace can be let through; deleting anything else always asks.' },
  { id: 'commands', label: 'Commands', blurb: 'Shell commands on the machine the agent works on.' },
  { id: 'git', label: 'Git', blurb: 'Only for the workspace’s own repository. Force pushes and discarding work always ask.' },
  { id: 'remote', label: 'Other computers', blurb: 'Commands the agent runs on other machines with ssh host <command>.' },
  { id: 'web', label: 'Web and messages', blurb: 'Pages, searches, forms and messages to your own chats.' },
  { id: 'apps', label: 'Apps and devices', blurb: 'Connected MCP servers and control of your mouse and keyboard.' },
];

export const AUTO_KINDS: AutoKindMeta[] = [
  { id: 'read_outside', group: 'files', label: 'Read files anywhere', detail: 'Read files and folders outside the workspace, on this computer or the remote one the session runs on. Credentials (keys, .env files, ~/.ssh) stay blocked.', examples: 'read /var/log/syslog · cat ~/notes/todo.md · grep -r TODO /opt/app', default: 'ask' },
  { id: 'edit_workspace', group: 'files', label: 'Edit and create files in the workspace', detail: 'Untick to be asked before every file change, even in Auto mode.', examples: 'edit src/app.ts · write docs/notes.md', default: 'allow' },
  { id: 'write_outside', group: 'files', label: 'Write files outside the workspace', detail: 'Create or change files in other folders. System folders, dotfiles and your protected paths stay blocked.', examples: 'write ~/Desktop/report.md · cp out.zip /mnt/backup/', default: 'ask', risky: true },
  { id: 'delete', group: 'delete', label: 'Delete files', detail: 'Delete single files inside the workspace.', examples: 'rm build/old.js · git rm stale.txt', default: 'ask' },
  { id: 'delete_recursive', group: 'delete', label: 'Delete folders recursively', detail: 'Delete whole folders inside the workspace (never the workspace itself).', examples: 'rm -rf dist node_modules · find . -name "*.pyc" -delete · git clean -fd', default: 'ask', risky: true },
  { id: 'workspace_commands', group: 'commands', label: 'Builds, tests and scripts in the workspace', detail: 'Commands that only touch the workspace. Untick to be asked before each one.', examples: 'npm test · make · python train.py · git commit', default: 'allow' },
  { id: 'install', group: 'commands', label: 'Install or remove packages', detail: 'Package managers: project dependencies and system packages (sudo still asks).', examples: 'npm install zod · pip install torch · cargo add serde · apt install ffmpeg', default: 'ask' },
  { id: 'network', group: 'commands', label: 'Download and look things up', detail: 'Commands that fetch from the network without sending your data.', examples: 'curl -s https://api.example.com · wget file.zip · ping gpu-box · npm view react', default: 'ask' },
  { id: 'run_outside', group: 'commands', label: 'Run scripts outside the workspace', detail: 'Run programs or builds that live in other folders.', examples: 'python ~/tools/convert.py · make -C ../other', default: 'ask' },
  { id: 'containers', group: 'commands', label: 'Docker and Podman', detail: 'Build, run and manage containers. Removing containers or mounting host folders still asks.', examples: 'docker build . · docker run --rm image', default: 'ask' },
  { id: 'processes', group: 'commands', label: 'Stop a process', detail: 'Stop one process by its id. Killing by name or every process still asks.', examples: 'kill 41233', default: 'ask' },
  { id: 'unknown', group: 'commands', label: 'Commands the checker does not know', detail: 'Programs the command checker has no entry for. These could do anything; the reviewer below is a safer way to quiet them.', examples: 'ffmpeg … · blender -b … · my-tool --flag', default: 'ask', risky: true },
  { id: 'git_sync', group: 'git', label: 'Fetch, pull and clone', detail: 'Bring changes in from a remote.', examples: 'git pull · git fetch origin · git clone …', default: 'ask' },
  { id: 'git_push', group: 'git', label: 'Push commits', detail: 'A normal push. Force pushes and deleting remote branches always ask.', examples: 'git push origin my-branch', default: 'ask', risky: true },
  { id: 'git_branches', group: 'git', label: 'Rebase, and delete or rename branches and tags', detail: 'Changes to branches, tags, remotes and worktrees.', examples: 'git rebase main · git branch -d old · git tag -d v1', default: 'ask' },
  { id: 'remote_read', group: 'remote', label: 'Look around on other computers', detail: 'Read-only commands over ssh: logs, files, GPU and disk status.', examples: 'ssh gpu-box nvidia-smi · ssh box "tail -100 /var/log/app.log"', default: 'ask' },
  { id: 'remote_exec', group: 'remote', label: 'Run commands on other computers', detail: 'ssh commands that change things on the other machine. Dangerous ones (rm -rf, sudo, reboot) still ask.', examples: 'ssh box "cd app && npm run build"', default: 'ask', risky: true },
  { id: 'web_fetch', group: 'web', label: 'Open web pages', detail: 'web_fetch and opening pages in the agent browser. A page can carry text written to mislead an agent. Private and local addresses are always refused.', examples: 'web_fetch https://docs.python.org/…', default: 'ask' },
  { id: 'web_search', group: 'web', label: 'Search the web', detail: 'Searches through your server.', default: 'allow' },
  { id: 'browser_submit', group: 'web', label: 'Send forms in the agent browser', detail: 'Press submit on web forms. Off by default: a form can post, buy or delete things.', default: 'ask', risky: true },
  { id: 'notify', group: 'web', label: 'Message you on your chat apps', detail: 'notify_me: messages go only to your own linked chats.', default: 'allow' },
  { id: 'mcp_write', group: 'apps', label: 'MCP tools that change data', detail: 'Tools of connected MCP servers that are not marked read-only. Read-only ones always run.', examples: 'mcp__github__create_issue', default: 'ask', risky: true },
  { id: 'computer', group: 'apps', label: 'Control mouse and keyboard', detail: 'Clicks, typing and scrolling, in sessions where you switched computer control on.', examples: 'click · type · scroll', default: 'ask', risky: true },
];

/** Kinds a preset can name; anything left out is `ask`. */
export const AUTO_PRESETS: { id: 'careful' | 'standard' | 'hands_off'; label: string; blurb: string; allow: AutoKind[] }[] = [
  {
    id: 'careful',
    label: 'Careful',
    blurb: 'Edits and builds in the workspace run; everything else asks.',
    allow: ['edit_workspace', 'workspace_commands', 'web_search', 'notify'],
  },
  {
    id: 'standard',
    label: 'Fewer prompts',
    blurb: 'Also reads anywhere, installs packages, downloads, looks around other computers and deletes single files. Recursive deletes and pushes ask.',
    allow: ['read_outside', 'edit_workspace', 'workspace_commands', 'delete', 'install', 'network', 'containers', 'git_sync', 'remote_read', 'web_fetch', 'web_search', 'notify'],
  },
  {
    id: 'hands_off',
    label: 'Hands-off',
    blurb: 'Lets nearly everything run, deletes and pushes included. Pair it with the reviewer. Protected paths and the danger list still hold.',
    allow: ['read_outside', 'edit_workspace', 'write_outside', 'delete', 'delete_recursive', 'workspace_commands', 'install', 'network', 'run_outside', 'containers', 'processes', 'git_sync', 'git_push', 'git_branches', 'remote_read', 'remote_exec', 'web_fetch', 'web_search', 'notify', 'mcp_write'],
  },
];

const POLICY_KINDS = AUTO_KINDS.filter((k) => k.id !== 'web_fetch' && k.id !== 'browser_submit').map((k) => k.id as Exclude<AutoKind, 'web_fetch' | 'browser_submit'>);

export function defaultAutoMode(): AutoModeSettings {
  const policy = {} as AutoModeSettings['policy'];
  for (const k of AUTO_KINDS) if (k.id !== 'web_fetch' && k.id !== 'browser_submit') policy[k.id as keyof AutoModeSettings['policy']] = k.default;
  return { policy, reviewer: { enabled: false, model: null, strictness: 'balanced', includeDangerous: false, instructions: '' } };
}

const choice = z.enum(['allow', 'ask']);

export function autoModeSchema() {
  const d = defaultAutoMode();
  const policyShape = Object.fromEntries(POLICY_KINDS.map((k) => [k, choice.catch(d.policy[k])])) as Record<keyof AutoModeSettings['policy'], z.ZodCatch<typeof choice>>;
  return z.object({
    policy: z.object(policyShape).catch(d.policy),
    reviewer: z
      .object({
        enabled: z.boolean().catch(false),
        model: z.string().min(1).max(200).nullable().catch(null),
        strictness: z.enum(['cautious', 'balanced', 'relaxed']).catch('balanced'),
        includeDangerous: z.boolean().catch(false),
        instructions: z.string().max(4000).catch(''),
      })
      .catch(d.reviewer),
  });
}

/** The IPC payload of `permissions.setAuto`: a full policy (all kinds, both extras included) and the reviewer. */
export const AutoModeInputSchema = z.object({
  policy: z.record(z.string().max(40), choice),
  reviewer: z.object({
    enabled: z.boolean(),
    model: z.string().min(1).max(200).nullable(),
    strictness: z.enum(['cautious', 'balanced', 'relaxed']),
    includeDangerous: z.boolean(),
    instructions: z.string().max(4000),
  }),
});
export type AutoModeInput = z.infer<typeof AutoModeInputSchema>;

/** Every kind's current answer, the two extras included. */
export function fullPolicy(auto: AutoModeSettings, autoApproveWebFetch: boolean, autoSubmit: boolean): Record<AutoKind, AutoChoice> {
  return { ...auto.policy, web_fetch: autoApproveWebFetch ? 'allow' : 'ask', browser_submit: autoSubmit ? 'allow' : 'ask' };
}

/** Split a full policy back into the stored parts. Unknown kinds are dropped; missing ones keep their default. */
export function splitPolicy(policy: Record<string, AutoChoice>): { policy: AutoModeSettings['policy']; autoApproveWebFetch: boolean; autoSubmit: boolean } {
  const d = defaultAutoMode().policy;
  const out = { ...d };
  for (const k of POLICY_KINDS) if (policy[k] === 'allow' || policy[k] === 'ask') out[k] = policy[k];
  return { policy: out, autoApproveWebFetch: policy.web_fetch === 'allow', autoSubmit: policy.browser_submit === 'allow' };
}

/** Which preset a full policy matches exactly, if any. */
export function matchingPreset(policy: Record<AutoKind, AutoChoice>): (typeof AUTO_PRESETS)[number]['id'] | null {
  for (const p of AUTO_PRESETS) if (AUTO_KINDS.every((k) => (policy[k.id] === 'allow') === p.allow.includes(k.id))) return p.id;
  return null;
}

export function presetPolicy(id: (typeof AUTO_PRESETS)[number]['id']): Record<AutoKind, AutoChoice> {
  const p = AUTO_PRESETS.find((x) => x.id === id)!;
  return Object.fromEntries(AUTO_KINDS.map((k) => [k.id, p.allow.includes(k.id) ? 'allow' : 'ask'])) as Record<AutoKind, AutoChoice>;
}
