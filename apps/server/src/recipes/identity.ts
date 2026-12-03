import type { Principal } from '../auth/principal.js';
import { principalActor } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { nowS } from '../util/misc.js';

/** Who a recipe run or a wish acts as later, when nobody is signed in: the key or the user that started it. */
export interface WorkIdentity {
  /** `key:<id>` or `user:<id>`. */
  owner: string;
  key_id: string | null;
  user_id: string | null;
}

export function identityOf(principal: Principal): WorkIdentity {
  return { owner: principalActor(principal), key_id: principal.kind === 'key' ? principal.key.id : null, user_id: principal.kind === 'session' ? principal.user.id : null };
}

/** The credential behind an identity, checked now. Throws when the key or user is gone, disabled or expired. */
export function principalFor(ctx: AppContext, identity: WorkIdentity): Principal {
  if (identity.key_id) {
    const key = ctx.keys.get(identity.key_id);
    if (!key) throw new ApiError(401, 'unauthorized', 'the API key this runs as was deleted');
    if (!key.enabled) throw new ApiError(401, 'unauthorized', 'the API key this runs as is disabled');
    if (key.expires_at !== null && key.expires_at <= nowS()) throw new ApiError(401, 'unauthorized', 'the API key this runs as has expired');
    if (!ctx.keys.parentActive(key.created_by)) throw new ApiError(401, 'unauthorized', 'the API key this runs as was made by a key that has since been disabled or deleted');
    return { kind: 'key', key: ctx.keys.cap(key) };
  }
  const user = identity.user_id ? ctx.users.get(identity.user_id) : null;
  if (!user || user.disabled) throw new ApiError(401, 'unauthorized', 'the user this runs as no longer exists or is disabled');
  return { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 };
}

/** A short name for an owner string, for lists an admin reads. */
export function ownerName(ctx: AppContext, owner: string): string | null {
  if (owner.startsWith('user:')) return ctx.users.get(owner.slice(5))?.username ?? null;
  if (owner.startsWith('key:')) return ctx.keys.get(owner.slice(4))?.name ?? null;
  return null;
}
