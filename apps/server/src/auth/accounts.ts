import { clampPriority, DEFAULT_RANK, userScopes, type ApiKey, type PriorityClass, type User, type UserAccess, type UserLimits } from '@moonpie/shared';
import type { KeyStore } from './keys.js';
import type { Principal } from './principal.js';
import type { UserStore } from './users.js';

/** A model allow-list entry that names no model: an empty intersection of two allow-lists (empty would mean "all"). */
export const NO_MODEL = '(no model: the key and its account allow none in common)';

/** The account a request counts against, as the queue needs it. */
export interface QueueAccount {
  id: string;
  /** Order inside a class, 0 first. */
  rank: number;
  /** Requests and jobs of the whole account running at once; 0 = unlimited. */
  maxConcurrent: number;
}

/** The stricter of two limits where 0 means unlimited. */
export function stricter(a: number, b: number): number {
  if (a <= 0) return b;
  if (b <= 0) return a;
  return Math.min(a, b);
}

/**
 * User accounts as the rest of the server sees them (docs/ACCOUNTS.md): who stands behind a key, the key as its
 * account allows it, and an account's priority and limits. A key that leads back to a person (`created_by` chain) is
 * held to that person's account; a key no account stands behind (made by the CLI, imported, `system`) is not.
 */
export class Accounts {
  /** Resolves a model name or alias to its id, so two allow-lists can be intersected. Set once the registry exists. */
  modelId: (name: string) => string | undefined = (name) => name;

  constructor(
    private readonly users: UserStore,
    private readonly keys: KeyStore,
  ) {
    keys.cap = (key) => this.capKey(key);
  }

  /** The account behind a key, or null. */
  ofKey(key: Pick<ApiKey, 'created_by'>): User | null {
    const id = this.keys.rootUserId(key.created_by);
    return id ? this.users.get(id) : null;
  }

  /** The account a principal counts against: the signed-in user, or the person behind the key. */
  ofPrincipal(principal: Principal | null): User | null {
    if (!principal) return null;
    return principal.kind === 'session' ? principal.user : this.ofKey(principal.key);
  }

  /** The account of a queue subject (`key:<id>`, `user:<id>`), or null. */
  ofSubject(subject: string): User | null {
    if (subject.startsWith('user:')) return this.users.get(subject.slice(5));
    if (subject.startsWith('key:')) {
      const id = this.keys.rootUserId(subject);
      return id ? this.users.get(id) : null;
    }
    return null;
  }

  /** What the queue needs about a subject's account; null for a subject no account stands behind. */
  queueAccount(subject: string): QueueAccount | null {
    const user = this.ofSubject(subject);
    if (!user) return null;
    const access = accessOrDefault(user);
    return { id: user.id, rank: access.rank, maxConcurrent: access.limits.max_concurrent };
  }

  /**
   * The key as its account allows it: scopes inside the account's, the lower of the two priority classes, the
   * stricter of each limit, and only models both allow-lists allow. A key without an account comes back unchanged.
   */
  capKey(key: ApiKey): ApiKey {
    const user = this.ofKey(key);
    if (!user) return key;
    const access = accessOrDefault(user);
    const allowed = userScopes(user);
    return {
      ...key,
      scopes: key.scopes.filter((scope) => allowed.includes(scope)),
      priority: clampPriority(key.priority, access.priority),
      models: this.intersect(key.models, access.models),
      rpm: stricter(key.rpm, access.limits.rpm),
      tpm: stricter(key.tpm, access.limits.tpm),
      max_concurrent: stricter(key.max_concurrent, access.limits.max_concurrent),
      monthly_token_quota: stricter(key.monthly_token_quota, access.limits.monthly_token_quota),
      daily_job_quota: stricter(key.daily_job_quota, access.limits.daily_job_quota),
    };
  }

  private intersect(keyModels: readonly string[], accountModels: readonly string[]): string[] {
    if (accountModels.length === 0) return [...keyModels];
    if (keyModels.length === 0) return [...accountModels];
    const ids = new Set(accountModels.map((name) => this.modelId(name) ?? name));
    const both = keyModels.filter((name) => ids.has(this.modelId(name) ?? name));
    return both.length ? both : [NO_MODEL];
  }

  /** The highest class a principal's requests get: a key's (capped) class, or the signed-in user's. */
  ceiling(principal: Principal | null): PriorityClass {
    if (!principal) return 'interactive';
    return principal.kind === 'key' ? principal.key.priority : accessOrDefault(principal.user).priority;
  }

  /** The model allow-list of a principal; empty means every model. */
  models(principal: Principal | null): string[] {
    if (!principal) return [];
    return principal.kind === 'key' ? principal.key.models : accessOrDefault(principal.user).models;
  }
}

/** A user's access, or the role's defaults for a user object made before accounts (tests, older callers). */
export function accessOrDefault(user: User): UserAccess {
  return user.access ?? { priority: 'interactive', rank: DEFAULT_RANK[user.role], limits: { rpm: 0, tpm: 0, max_concurrent: 0, monthly_token_quota: 0, daily_job_quota: 0 }, models: [], scopes: null };
}

/** An account's limits (0 = unlimited). */
export function limitsOf(user: User): UserLimits {
  return accessOrDefault(user).limits;
}

/**
 * The account's own request and token rate (docs/ACCOUNTS.md), for a generation request of `principal`. Throws 429.
 * A key's own `rpm`/`tpm` are checked separately (`RateLimits.checkKey`); this is the account's total.
 */
export function checkAccountRate(ctx: { accounts: Accounts; limits: { checkAccount(userId: string, limits: Pick<UserLimits, 'rpm' | 'tpm'>): void } }, principal: Principal | null): void {
  const account = ctx.accounts.ofPrincipal(principal);
  if (account) ctx.limits.checkAccount(account.id, limitsOf(account));
}
