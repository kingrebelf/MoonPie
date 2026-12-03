import { AgentsConfigSchema, PERMISSION_MODE_RANK, type AgentPermissionMode, type AgentsConfig } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { isAdmin, type Principal } from '../auth/principal.js';

let warned: unknown = null;

/** The validated `config.agents` section. Read on every use, so edits apply at once; an invalid edit keeps defaults. */
export function agentsConfig(ctx: Pick<AppContext, 'config' | 'log'>): AgentsConfig {
  const raw: unknown = ctx.config.value.agents;
  const parsed = AgentsConfigSchema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  if (warned !== raw) {
    warned = raw;
    ctx.log.error({ issues: parsed.error.issues.slice(0, 5) }, 'config.agents is invalid; using the defaults');
  }
  return AgentsConfigSchema.parse({});
}

/** The highest permission mode this credential may use. */
export function maxModeFor(config: AgentsConfig, principal: Principal): AgentPermissionMode {
  if (principal.kind === 'key') {
    const own = config.sessions.key_max_mode[principal.key.id];
    if (own) return own;
  }
  return config.sessions.max_mode;
}

export function modeAllowed(mode: AgentPermissionMode, max: AgentPermissionMode): boolean {
  return PERMISSION_MODE_RANK[mode] <= PERMISSION_MODE_RANK[max];
}

/** Owners and keys with `admin` see and manage everything. */
export function seesAll(principal: Principal): boolean {
  return isAdmin(principal);
}
