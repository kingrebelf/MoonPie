/**
 * `owner=me|all` on the list routes ("Only mine" / "Everyone", docs/API.md "Whose jobs a list shows"). The filter is
 * applied on the server so other accounts' jobs are not even sent.
 */
import { isOwnerView, type OwnerViewInfo } from '@moonpie/shared';
import { isAdmin, type Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';

const TRUE = ['1', 'true', 'yes', 'on'];

/**
 * The filter a list request asks for. `owner` wins; the library's older `mine=1` means `me`. Unset: `me` for a
 * signed-in session (the web and desktop apps), and the old answer for an API key (`all`, which for a key without
 * the admin scope is its own jobs anyway), so scripts and agents see what they always saw. Only an admin (the owner
 * account, an admin, or an admin key) gets `all`; for anyone else it reads as `me`.
 */
export function ownerViewOf(rc: RouteContext, principal: Principal): OwnerViewInfo {
  const query = (rc.req.query ?? {}) as Record<string, string | string[] | undefined>;
  const one = (name: string): string | undefined => {
    const value = query[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const raw = one('owner')?.trim().toLowerCase();
  if (raw && !isOwnerView(raw)) throw new ApiError(400, 'invalid_request', 'owner must be me or all');
  const mine = one('mine');
  const asked = raw ? raw : mine !== undefined && TRUE.includes(mine.toLowerCase()) ? 'me' : principal.kind === 'session' ? 'me' : 'all';
  const canSeeAll = isAdmin(principal);
  return { owner: canSeeAll ? (asked as OwnerViewInfo['owner']) : 'me', can_see_all: canSeeAll };
}
