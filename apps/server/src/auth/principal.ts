import { scopesAllow, userScopes, type ApiKey, type Scope, type User } from '@moonpie/shared';

export interface KeyPrincipal {
  kind: 'key';
  key: ApiKey;
}

export interface SessionPrincipal {
  kind: 'session';
  user: User;
  /** sha256 of the session id (the row key). */
  sessionHash: string;
  csrf: string;
  expiresAt: number;
}

export type Principal = KeyPrincipal | SessionPrincipal;

export function principalScopes(principal: Principal): readonly Scope[] {
  return principal.kind === 'key' ? principal.key.scopes : userScopes(principal.user);
}

export function principalAllows(principal: Principal, scope: Scope): boolean {
  return scopesAllow(principalScopes(principal), scope);
}

/** `key:<id>` or `user:<id>`: how the audit log and `created_by` name an actor. */
export function principalActor(principal: Principal | null): string {
  if (!principal) return 'anonymous';
  return principal.kind === 'key' ? `key:${principal.key.id}` : `user:${principal.user.id}`;
}

export function principalLabel(principal: Principal | null): string | null {
  if (!principal) return null;
  return principal.kind === 'key' ? principal.key.name : principal.user.username;
}

/** Full admin: an owner session or a key with the `admin` scope. */
export function isAdmin(principal: Principal): boolean {
  return principalAllows(principal, 'admin');
}
