/** What this credential and this server allow the chat to do beyond plain answers. */
import { ApiError, ROUTES, api, request, useQuery, type AgentsInfo, type Scope, type WhoAmI } from '../../../api';

export interface ToolAccess {
  /** The credential has the `agents` scope, which the web tool routes need. */
  allowed: boolean;
  /** `settings.web_tools.enabled` on the server. Null while it is not known yet. */
  enabled: boolean | null;
  /** Both of the above. */
  usable: boolean;
  /** Why the tools cannot be used, in words for a tooltip. Null when they can. */
  reason: string | null;
}

/** Pure: the tool access that follows from the scopes of the credential and what the server reports. */
export function toolAccess(scopes: readonly Scope[] | null, info: Pick<AgentsInfo, 'policy'> | null, infoFailed = false): ToolAccess {
  const allowed = scopes !== null && (scopes.includes('agents') || scopes.includes('admin'));
  if (!allowed) return { allowed, enabled: null, usable: false, reason: 'Web tools need the agents scope, which your role does not have.' };
  if (!info) return { allowed, enabled: null, usable: false, reason: infoFailed ? 'The server did not say whether web tools are on.' : 'Checking whether web tools are on…' };
  const enabled = info.policy.web_tools === true;
  return { allowed, enabled, usable: enabled, reason: enabled ? null : 'Web tools are turned off on this server. An owner can turn them on under Settings (web_tools.enabled).' };
}

/**
 * `GET /api/auth/whoami` says which scopes the signed-in user holds; `GET /api/agents/info` (scope `agents`) says
 * whether the server's web tools are on. `fallbackScopes` (from the session's role) is used until whoami answers,
 * and when a server does not have the route.
 */
export function useToolAccess(fallbackScopes: readonly Scope[] | null, enabled: boolean): ToolAccess {
  const who = useQuery('chat:whoami', (signal) => request<WhoAmI>('GET', ROUTES.authWhoami, { signal }), { enabled });
  const scopes = who.data?.scopes ?? fallbackScopes;
  const allowed = scopes !== null && (scopes.includes('agents') || scopes.includes('admin'));
  const info = useQuery('chat:agents-info', (signal) => api.agents.info({ signal }), { enabled: enabled && allowed, refreshMs: 60_000 });
  return toolAccess(scopes, info.data ?? null, info.error instanceof ApiError);
}
