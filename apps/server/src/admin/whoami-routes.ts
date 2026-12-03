import { ROUTES, userScopes, type User, type WhoAmI } from '@moonpie/shared';
import { accessOrDefault } from '../auth/accounts.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteDef } from '../http/registry.js';

/**
 * `GET /api/auth/whoami`: what the presented credential is and may do. For clients (the desktop app, scripts) that
 * hold a key and must decide which features to offer without probing routes. Any valid key or session may ask;
 * nothing secret is answered (no key material, hash, CSRF token or session id), and it is served on `full` and
 * `public-api` listeners, because that is where keys are used.
 */
export function whoamiRoutes(ctx: AppContext): RouteDef[] {
  return [
    {
      method: 'GET',
      path: ROUTES.authWhoami,
      profiles: API_PROFILES,
      auth: 'authenticated',
      handler: (rc): WhoAmI => {
        const principal = rc.principal;
        if (!principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
        const policy: WhoAmI['policy'] = {};
        for (const [area, describe] of ctx.credentialPolicies) {
          try {
            policy[area] = describe(principal);
          } catch (error) {
            ctx.log.warn({ err: error, area }, 'a credential policy provider failed');
          }
        }
        const accountOf = (user: User | null): WhoAmI['account'] => {
          if (!user) return null;
          const access = accessOrDefault(user);
          return {
            id: user.id,
            username: user.username,
            role: user.role,
            priority: access.priority,
            rank: access.rank,
            limits: access.limits,
            models: access.models,
            usage: { month_tokens: ctx.usage.accountMonthTokens(user.id), day_jobs: ctx.usage.accountDayJobs(user.id), running: ctx.queue.runningOfAccount(user.id) },
          };
        };
        const server = { version: ctx.version, profile: rc.profile };
        const client = { ip: rc.client.ip, forwarded: rc.client.forwarded, https: rc.client.https };
        if (principal.kind === 'key') {
          const key = principal.key;
          return {
            kind: 'key',
            id: key.id,
            name: key.name,
            role: null,
            scopes: [...key.scopes],
            priority: key.priority,
            models: [...key.models],
            limits: { rpm: key.rpm, tpm: key.tpm, max_concurrent: key.max_concurrent, monthly_token_quota: key.monthly_token_quota, daily_job_quota: key.daily_job_quota },
            usage: { month_tokens: ctx.usage.monthTokens(key.id), day_jobs: ctx.usage.dayJobs(key.id) },
            ip_allow: [...key.ip_allow],
            expires_at: key.expires_at,
            legacy: key.legacy,
            account: accountOf(ctx.accounts.ofKey(key)),
            policy,
            server,
            client,
          };
        }
        const user = principal.user;
        const access = accessOrDefault(user);
        return {
          kind: 'session',
          id: user.id,
          name: user.username,
          role: user.role,
          scopes: [...userScopes(user)],
          // What the owner set for this account (docs/ACCOUNTS.md); by default the highest class and no limits.
          priority: access.priority,
          models: [...access.models],
          limits: { ...access.limits },
          usage: { month_tokens: ctx.usage.accountMonthTokens(user.id), day_jobs: ctx.usage.accountDayJobs(user.id) },
          account: accountOf(user),
          ip_allow: [],
          expires_at: principal.expiresAt,
          legacy: false,
          policy,
          server,
          client,
        };
      },
    },
  ];
}
