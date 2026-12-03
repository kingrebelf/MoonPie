import type { PriorityClass } from '@moonpie/shared';
import { isAdmin, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { Api } from '../generators/api.js';
import { isMine } from '../generators/jobs.js';
import type { Caller } from '../generators/kinds.js';
import { ApiError } from '../http/errors.js';
import { isRecord } from '../util/misc.js';

/**
 * Who a record of the Cast and Showrunner workflows belongs to, the way generator jobs do it: the key or the signed-in
 * user that made it, seen by the whole account (its sessions and its keys) and by admins.
 */
export interface Owned {
  keyId: string | null;
  userId: string | null;
}

export function ownerOf(principal: Principal): Owned {
  return { keyId: principal.kind === 'key' ? principal.key.id : null, userId: principal.kind === 'session' ? principal.user.id : null };
}

/** `you`: the caller's account made it; `other`: an admin looking at somebody else's; null: not the caller's to see. */
export function ownership(api: Api, principal: Principal, row: Owned): 'you' | 'other' | null {
  if (isMine(api.jobs.mineOf(principal), row)) return 'you';
  return isAdmin(principal) ? 'other' : null;
}

/**
 * The principal a workflow acts as when it carries on by itself (a film that keeps filming after its request ended,
 * or after a restart): the key or user that owns the record, as it is now. Null when the account is gone or disabled.
 */
export function principalOf(ctx: AppContext, row: Owned): Principal | null {
  if (row.keyId) {
    const key = ctx.keys.get(row.keyId);
    return key ? { kind: 'key', key: ctx.keys.cap(key) } : null;
  }
  if (row.userId) {
    const user = ctx.users.get(row.userId);
    return user && !user.disabled ? { kind: 'session', user, sessionHash: '', csrf: '', expiresAt: 0 } : null;
  }
  return null;
}

/** A caller for jobs the owner's workflow starts: the owner's own class, or `batch` for work nobody waits on. */
export function callerFor(api: Api, principal: Principal, cls?: PriorityClass): Caller {
  return { principal, cls: api.jobs.classFor(principal, cls), incognito: null };
}

export const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

export function bodyOf(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** A text field: trimmed, at most `max` characters; 422 when it is not text or too long. */
export function textField(input: Record<string, unknown>, field: string, max: number, fallback = ''): string {
  const value = input[field];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw unprocessable(`${field} must be text`, field);
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (text.length > max) throw unprocessable(`${field} must be at most ${max} characters`, field);
  return text;
}

/** The first JSON object in a model's reply (models wrap it in prose or a code fence now and then). */
export function jsonObjectIn(reply: string): Record<string, unknown> | null {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(reply.slice(start, end + 1));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
