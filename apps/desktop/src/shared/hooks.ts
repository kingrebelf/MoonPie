/**
 * Hooks (docs/HOOKS.md): commands the user sets up to run around agent actions, globally and per workspace. Kept
 * in their own file (`<data>/harness/hooks.json`), never read from inside a workspace, so a cloned repository can
 * not add hooks. This file holds the IPC channels and the pure helpers; main/hooks.ts stores them.
 */
import { z } from 'zod';
import { HOOK_EXAMPLES, HookSpecSchema, type HookSpec } from '@moonpie/shared';

export { HOOK_EXAMPLES };
export type { HookSpec };

export interface HooksState {
  /** Hooks that apply to every session. */
  global: HookSpec[];
  /** Hooks for one workspace, keyed by workspace key (`local:/path`, `ssh:host:/path`, `project:server:id`). */
  workspaces: Record<string, HookSpec[]>;
  /** Where the hooks are stored on this computer. */
  file: string;
  /** Problems found while loading (broken entries were dropped). */
  errors: string[];
}

const scope = z.string().min(1).max(5000);

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

export const hooksApi = {
  'hooks.get': ch<HooksState>()(z.undefined().or(z.null()).optional()),
  /** Replace the hooks of one scope: `global` or a workspace key. An empty list removes a workspace's entry. */
  'hooks.set': ch<HooksState>()(z.object({ scope, hooks: z.array(HookSpecSchema).max(50) })),
} as const;

export type HooksChannel = keyof typeof hooksApi;

/** Hooks an agent in this workspace gets: the global ones first, then the workspace's own. */
export function hooksFor(state: Pick<HooksState, 'global' | 'workspaces'>, workspaceKey: string): HookSpec[] {
  return [...state.global, ...(state.workspaces[workspaceKey] ?? [])].filter((h) => h.enabled !== false);
}

/** Plain-English label of a workspace key for lists. */
export function describeWorkspaceKey(key: string): string {
  if (key.startsWith('local:')) return key.slice(6);
  if (key.startsWith('ssh:')) {
    const rest = key.slice(4);
    const i = rest.indexOf(':');
    return i > 0 ? `${rest.slice(i + 1)} (SSH)` : rest;
  }
  if (key.startsWith('project:')) return `Server project ${key.split(':').pop() ?? ''}`;
  return key;
}

export const HOOK_EVENT_INFO: Record<HookSpec['event'], { label: string; hint: string }> = {
  pre_tool: { label: 'Before a tool', hint: 'Runs before the agent uses a tool. Exit code 2 stops the tool and tells the agent why.' },
  post_tool: { label: 'After a tool', hint: 'Runs after a tool finished, e.g. a formatter after an edit.' },
  session_start: { label: 'Session start', hint: 'Runs once when a session starts or is reopened. Its output is shown to the agent.' },
  run_end: { label: 'When the agent finishes', hint: 'Runs when the agent is done, e.g. the tests. If it fails, the agent sees the output and keeps working.' },
};
