import type { z } from 'zod';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import type { Principal } from '../auth/principal.js';

/** Validate a request body; the first issue becomes a 400. */
export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    throw new ApiError(400, 'invalid_request', `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`);
  }
  return result.data;
}

export function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'sign in first');
  return rc.principal;
}

export function param(rc: RouteContext, name: string): string {
  const value = (rc.req.params as Record<string, string | undefined>)[name];
  if (!value) throw new ApiError(400, 'invalid_request', `missing ${name}`);
  return value;
}

export function query(rc: RouteContext, name: string): string | undefined {
  const value = (rc.req.query as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Record an admin action. Call it after the action succeeded (failures are audited where they are rejected). */
export function audit(ctx: AppContext, rc: RouteContext, action: string, target: string | null, detail: Record<string, unknown> = {}): void {
  ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
}

/**
 * Some actions are an owner's alone, whatever key is presented: an `admin` API key (a script, a CI job, a leaked
 * token) must not be able to make itself an owner account, take an owner's password, or replace the whole database.
 */
export function requireOwnerSession(rc: RouteContext, message: string): void {
  const principal = principalOf(rc);
  if (principal.kind !== 'session' || principal.user.role !== 'owner') throw new ApiError(403, 'forbidden', message);
}
