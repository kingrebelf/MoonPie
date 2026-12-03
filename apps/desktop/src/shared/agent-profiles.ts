/**
 * Sub-agent profiles in the desktop app (Settings > Sub-agent profiles, docs/AGENT-PROFILES.md). Pure: the editor's
 * form state, its validation and the descriptions the screen shows. The profile shape itself is `@moonpie/shared`.
 */
import {
  AGENT_PROFILE_LIMITS,
  AgentProfileSchema,
  BUILTIN_AGENT_PROFILES,
  type AgentProfile,
  type AgentProfilePermissionMode,
} from '@moonpie/shared';

export interface AgentProfileSettings {
  /** Offer the built-in profiles (reviewer, researcher, coder). */
  builtins: boolean;
  /** Your own profiles; one with a built-in's name replaces it. */
  custom: AgentProfile[];
}

/** What the editor's form holds: text boxes stay strings until saved. */
export interface ProfileDraft {
  name: string;
  description: string;
  /** '' = the parent session's model. */
  model: string;
  /** Empty = every tool the parent has. */
  tools: string[];
  permission_mode: AgentProfilePermissionMode;
  system_prompt: string;
  /** '' = the default (half the parent's turn limit, at least 10). */
  max_turns: string;
}

export const PROFILE_MODE_INFO: Record<AgentProfilePermissionMode, { label: string; hint: string }> = {
  inherit: { label: 'Same as the session', hint: 'Uses the permission mode of the session that started it.' },
  'read-only': { label: 'Read-only', hint: 'Can read, search and run read-only commands. Every change to files is refused, even in bypass mode.' },
  ask: { label: 'Ask first', hint: 'Asks before every change, even when the session runs in Auto or Bypass.' },
  auto: { label: 'Auto', hint: 'Edits in the workspace run without asking, unless the session itself is stricter.' },
};

/** Tools a profile can be limited to, in the order the editor offers them. */
export const PROFILE_TOOL_CHOICES: readonly { name: string; group: 'files' | 'shell' | 'web' | 'helpers' }[] = [
  { name: 'read', group: 'files' },
  { name: 'ls', group: 'files' },
  { name: 'glob', group: 'files' },
  { name: 'grep', group: 'files' },
  { name: 'write', group: 'files' },
  { name: 'edit', group: 'files' },
  { name: 'multi_edit', group: 'files' },
  { name: 'bash', group: 'shell' },
  { name: 'bash_output', group: 'shell' },
  { name: 'kill_bash', group: 'shell' },
  { name: 'web_search', group: 'web' },
  { name: 'web_fetch', group: 'web' },
  { name: 'todo_write', group: 'helpers' },
  { name: 'memory', group: 'helpers' },
  { name: 'skill', group: 'helpers' },
  { name: 'agent', group: 'helpers' },
  { name: 'batch', group: 'helpers' },
];

export const BUILTIN_PROFILE_NAMES: readonly string[] = BUILTIN_AGENT_PROFILES.map((p) => p.name);

export function emptyDraft(): ProfileDraft {
  return { name: '', description: '', model: '', tools: [], permission_mode: 'inherit', system_prompt: '', max_turns: '' };
}

export function draftFromProfile(p: AgentProfile): ProfileDraft {
  return {
    name: p.name,
    description: p.description,
    model: p.model ?? '',
    tools: [...(p.tools ?? [])],
    permission_mode: p.permission_mode,
    system_prompt: p.system_prompt ?? '',
    max_turns: p.max_turns === undefined ? '' : String(p.max_turns),
  };
}

/**
 * Turn a draft into a profile, or say what is wrong with it in plain words. `taken` are the names of the other
 * custom profiles (a built-in's name is allowed: it replaces the built-in).
 */
export function profileFromDraft(draft: ProfileDraft, taken: readonly string[]): { profile: AgentProfile } | { error: string; field: keyof ProfileDraft } {
  const name = draft.name.trim().toLowerCase();
  if (!name) return { error: 'Give the profile a name.', field: 'name' };
  if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) return { error: 'Use lower case letters, digits, - and _ only (at most 40), starting with a letter or digit.', field: 'name' };
  if (taken.includes(name)) return { error: `There is already a profile called "${name}".`, field: 'name' };
  if (draft.description.trim().length > AGENT_PROFILE_LIMITS.maxDescriptionChars) return { error: `Keep the description under ${AGENT_PROFILE_LIMITS.maxDescriptionChars} characters.`, field: 'description' };
  if (draft.system_prompt.length > AGENT_PROFILE_LIMITS.maxPromptChars) return { error: `Keep the instructions under ${AGENT_PROFILE_LIMITS.maxPromptChars} characters.`, field: 'system_prompt' };
  let maxTurns: number | undefined;
  if (draft.max_turns.trim() !== '') {
    maxTurns = Number(draft.max_turns.trim());
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > AGENT_PROFILE_LIMITS.maxTurns) return { error: `Turn limit: a whole number from 1 to ${AGENT_PROFILE_LIMITS.maxTurns}, or empty.`, field: 'max_turns' };
  }
  const tools = [...new Set(draft.tools.map((t) => t.trim()).filter(Boolean))];
  if (tools.length > AGENT_PROFILE_LIMITS.maxTools) return { error: `At most ${AGENT_PROFILE_LIMITS.maxTools} tools.`, field: 'tools' };
  const parsed = AgentProfileSchema.safeParse({
    name,
    description: draft.description.trim(),
    ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
    ...(tools.length ? { tools } : {}),
    permission_mode: draft.permission_mode,
    ...(draft.system_prompt.trim() ? { system_prompt: draft.system_prompt.trim() } : {}),
    ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? 'This profile is not valid.', field: 'name' };
  return { profile: parsed.data };
}

/** Replace the profile called `previous` (or add one), keeping the list order. */
export function upsertProfile(list: readonly AgentProfile[], profile: AgentProfile, previous: string | null): AgentProfile[] {
  const at = previous === null ? -1 : list.findIndex((p) => p.name === previous);
  if (at === -1) return [...list, profile];
  return list.map((p, i) => (i === at ? profile : p));
}

/** A short "what it may use" line for a profile card. */
export function profileToolsSummary(p: Pick<AgentProfile, 'tools'>): string {
  if (!p.tools || p.tools.length === 0) return 'All of the session’s tools';
  if (p.tools.length <= 5) return p.tools.join(', ');
  return `${p.tools.slice(0, 5).join(', ')} and ${p.tools.length - 5} more`;
}
