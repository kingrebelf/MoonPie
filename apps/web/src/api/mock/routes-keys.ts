/**
 * Mock API key routes, in the shapes and rules of `apps/server/src/admin/key-routes.ts`: owners manage every key,
 * operators only the keys they created; nobody can grant a scope they do not hold; the plaintext exists only in the
 * create and rotate answers; times are epoch seconds; 0 means unlimited.
 */
import { ApiKeyCreateSchema, ApiKeyUpdateSchema, ROLE_SCOPES, USAGE_RANGES } from '../types';
import type { ApiKey, ApiKeyWithSecret, KeyUsage, Scope, UsageBucket, UsageRange } from '../types';
import { err, json, noContent } from './router';
import type { Ctx, MockFlags, Router } from './router';
import { hash01, hashStr, makeRng } from './rng';
import { mockState, recordAudit } from './state';

const DAY = 86_400;
const OWNER = 'user:usr_owner';
const OPERATOR = 'user:usr_operator';

interface Seed {
  id: string;
  name: string;
  scopes: Scope[];
  priority: ApiKey['priority'];
  /** Share of the pretend traffic (0 = idle). */
  weight: number;
  legacy?: string;
  extra?: Partial<ApiKey>;
}

const SEEDS: Seed[] = [
  { id: 'k7f3a9c2', name: 'Desktop app · workstation', priority: 'interactive', scopes: ['llm', 'agents', 'projects'], weight: 5, extra: { rpm: 120, tpm: 400_000, max_concurrent: 4, note: 'Workstation in the office.' } },
  { id: 'b2e81d40', name: 'Agent fleet', priority: 'batch', scopes: ['llm', 'agents', 'projects'], weight: 6, extra: { max_concurrent: 12, monthly_token_quota: 2_000_000_000, note: 'Server-side fleets and batches. Runs into free slots.' } },
  { id: 'c91d55aa', name: 'Game tools', priority: 'standard', scopes: ['llm', 'images', '3d', 'sound'], weight: 3, extra: { rpm: 60, tpm: 200_000, max_concurrent: 2, monthly_token_quota: 300_000_000, daily_job_quota: 400, models: ['qwen3.8-27b'], ip_allow: ['203.0.113.0/24'], created_by: OPERATOR } },
  { id: 'd4a07be1', name: 'Asset pipeline', priority: 'standard', scopes: ['images', '3d', 'sound', 'video', 'avatar', 'voice'], weight: 3, extra: { rpm: 30, max_concurrent: 3, daily_job_quota: 1500, note: 'Build machines. Expires with the contract.' } },
  { id: 'e55c1f09', name: 'Home assistant', priority: 'interactive', scopes: ['llm', 'decisions', 'voice'], weight: 1, extra: { rpm: 20, tpm: 60_000, max_concurrent: 1, ip_allow: ['192.168.1.0/24', 'fd00::/8'], created_by: OPERATOR } },
  { id: 'f0a3c6d2', name: 'Dashboards (read only)', priority: 'batch', scopes: ['monitor:read'], weight: 0, extra: { rpm: 6, enabled: false, note: 'Expired; kept for the audit trail.' } },
  { id: 'lg5tr4t4', name: 'Old primary key', priority: 'standard', scopes: ['llm', 'decisions'], weight: 2, legacy: 'strata_', extra: { note: 'Imported at cutover. Rotate when the old clients are updated.' } },
  { id: 'lgf1ux01', name: 'Old image API key', priority: 'standard', scopes: ['images'], weight: 1, legacy: 'flux_', extra: { daily_job_quota: 2000, note: 'Imported at cutover.' } },
];

/** Range → [bucket seconds, bucket count], the same as the server (`apps/server/src/usage`). */
const RANGES: Record<UsageRange, [number, number]> = { '1h': [60, 60], '24h': [1800, 48], '7d': [14_400, 42], '30d': [86_400, 30] };

/** Activity of the day: quiet at night, busiest in the afternoon (UTC). */
const rhythm = (time: number): number => 0.35 + 0.65 * Math.max(0, Math.sin(((((time / 3600) % 24) - 6) / 24) * 2 * Math.PI) * 0.5 + 0.5);

function count(mean: number, seed: number, i: number, salt: number): number {
  if (mean <= 0) return 0;
  const v = mean * (0.55 + 0.9 * hash01(i, seed + salt));
  // Small means become occasional whole events rather than a constant zero.
  return v >= 3 ? Math.round(v) : Math.floor(v) + (hash01(i, seed + salt + 101) < v - Math.floor(v) ? 1 : 0);
}

/** One bucket of pretend usage. The same key and bucket always hold the same numbers, so charts are stable between polls. */
function bucket(key: ApiKey, weight: number, time: number, seconds: number, now: number): UsageBucket {
  const seed = hashStr(key.id);
  const i = Math.floor(time / seconds);
  const hours = Math.max(0, Math.min(now, time + seconds) - time) / 3600;
  const f = (key.enabled ? weight : 0) * hours * (seconds >= DAY ? 0.8 : rhythm(time + seconds / 2));
  const has = (s: Scope): boolean => key.scopes.includes(s) || key.scopes.includes('admin');
  const llm = has('llm') ? count(42 * f, seed, i, 1) : 0;
  const jobs = (has('images') ? count(9 * f, seed, i, 2) : 0) + (has('3d') ? count(2.4 * f, seed, i, 3) : 0) + (has('sound') ? count(3.5 * f, seed, i, 4) : 0) + (has('video') ? count(0.35 * f, seed, i, 5) : 0);
  const requests = llm + jobs;
  return {
    time, requests,
    // A key with a low per-minute limit runs into it now and then: those requests count as failed.
    failed_requests: Math.min(requests, count(requests * (key.rpm > 0 && key.rpm <= 30 ? 0.06 : 0.012), seed, i, 10)),
    prompt_tokens: Math.round(llm * (900 + 1100 * hash01(i, seed + 7))),
    cached_tokens: Math.round(llm * (1700 + 2200 * hash01(i, seed + 8))),
    output_tokens: Math.round(llm * (240 + 220 * hash01(i, seed + 9))),
    jobs,
  };
}

function usageOf(key: ApiKey, weight: number, range: UsageRange, now: number): KeyUsage {
  const [seconds, n] = RANGES[range];
  const end = Math.floor(now / seconds) * seconds;
  const since = end - (n - 1) * seconds;
  const series: UsageBucket[] = [];
  const totals: KeyUsage['totals'] = { requests: 0, failed_requests: 0, prompt_tokens: 0, cached_tokens: 0, output_tokens: 0, jobs: 0 };
  for (let k = 0; k < n; k++) {
    const b = bucket(key, weight, since + k * seconds, seconds, now);
    series.push(b);
    totals.requests += b.requests;
    totals.failed_requests += b.failed_requests;
    totals.prompt_tokens += b.prompt_tokens;
    totals.cached_tokens += b.cached_tokens;
    totals.output_tokens += b.output_tokens;
    totals.jobs += b.jobs;
  }
  // Split the LLM traffic over the models the key may use.
  const llmRequests = totals.requests - totals.jobs;
  const models = key.models.length > 0 ? key.models : ['qwen3.8-27b', 'qwen3.8-27b-uncensored'];
  const share = models.length > 1 ? [0.78, 0.22] : [1];
  const by_model = llmRequests === 0 ? [] : models.slice(0, 2).map((model, i) => {
    const s = share[i] ?? 0;
    return { model, requests: Math.round(llmRequests * s), prompt_tokens: Math.round(totals.prompt_tokens * s), cached_tokens: Math.round(totals.cached_tokens * s), output_tokens: Math.round(totals.output_tokens * s) };
  }).filter((m) => m.requests > 0);

  // Month and day counters are over calendar periods (UTC), whatever range was asked for.
  const monthStart = Date.UTC(new Date(now * 1000).getUTCFullYear(), new Date(now * 1000).getUTCMonth(), 1) / 1000;
  const dayStart = Math.floor(now / DAY) * DAY;
  let month_tokens = 0;
  for (let t = Math.floor(monthStart / DAY) * DAY; t <= now; t += DAY) {
    const b = bucket(key, weight, t, DAY, now);
    month_tokens += b.prompt_tokens + b.cached_tokens + b.output_tokens;
  }
  return { key_id: key.id, range, since, until: end + seconds, bucket_seconds: seconds, totals, by_model, series, month_tokens, day_jobs: bucket(key, weight, dayStart, DAY, now).jobs };
}

/** The key list of the running mock. Other mock modules may read it (key names for the monitor's request log). */
export const keysMock: { keys: ApiKey[] } = { keys: [] };

export function registerKeys(router: Router, _world: unknown, flags: MockFlags): void {
  const rng = makeRng('key-secrets');
  const now = (): number => mockState.now();
  const weights = new Map(SEEDS.map((k) => [k.id, k.weight]));
  const seedRng = makeRng('keys');
  const keys: ApiKey[] = flags.empty
    ? []
    : SEEDS.map((k, i): ApiKey => ({
        id: k.id, prefix: k.legacy ?? `mp_${k.id}`, last_four: seedRng.id(4), name: k.name, scopes: k.scopes.slice(), models: [], rpm: 0, tpm: 0, max_concurrent: 0,
        monthly_token_quota: 0, daily_job_quota: 0, priority: k.priority, ip_allow: [],
        expires_at: k.id === 'd4a07be1' ? now() + 41 * DAY : k.id === 'f0a3c6d2' ? now() - 3 * DAY : null,
        enabled: true, legacy: k.legacy !== undefined, created_by: k.legacy ? null : OWNER, created_at: now() - (k.legacy ? 310 : 12 + i * 23) * DAY,
        last_used_at: k.weight > 0 ? now() - Math.round(seedRng.range(2, 240)) : now() - Math.round(seedRng.range(2, 30)) * DAY, note: '', ...k.extra,
      }));
  keysMock.keys = keys;

  const me = (): string => (mockState.user ? `user:${mockState.user.id}` : 'anonymous');
  const role = (): keyof typeof ROLE_SCOPES => mockState.user?.role ?? 'owner';
  const isAdmin = (): boolean => role() === 'owner';
  const missing = (): Response => err(404, 'not_found', 'no such API key');
  /** A key the caller may see: an operator gets 404 for a key someone else made, never 403. */
  const visible = (id: string | undefined): ApiKey | undefined => keys.find((k) => k.id === id && (isAdmin() || k.created_by === me()));
  /** Nobody can hand out a scope they do not hold, and only full admins can create admin keys. */
  const grantDenied = (scopes: readonly Scope[] | undefined): Response | null => {
    if (!scopes || isAdmin()) return null;
    const own = ROLE_SCOPES[role()];
    const denied = scopes.find((s) => s === 'admin' || !own.includes(s));
    return denied ? err(403, 'scope_denied', `you cannot grant the ${denied} scope`) : null;
  };
  const invalid = (issue: { path: PropertyKey[]; message: string } | undefined): Response => {
    const where = issue?.path.map(String).join('.') ?? '';
    return err(400, 'invalid_request', `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`);
  };
  const secret = (id: string): string => {
    const A62 = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
    let s = '';
    for (let i = 0; i < 43; i++) s += A62[Math.floor(rng.next() * A62.length)];
    return `mp_${id}_${s}`;
  };

  router.get('/api/keys', () => json({ keys: isAdmin() ? keys : keys.filter((k) => k.created_by === me()) }));
  router.get('/api/keys/:id', (ctx) => {
    const k = visible(ctx.params['id']);
    return k ? json(k) : missing();
  });

  router.post('/api/keys', (ctx) => {
    const parsed = ApiKeyCreateSchema.safeParse(ctx.body);
    if (!parsed.success) return invalid(parsed.error.issues[0]);
    const denied = grantDenied(parsed.data.scopes);
    if (denied) return denied;
    const id = rng.id(8).toLowerCase();
    const key = secret(id);
    const api_key: ApiKey = { id, prefix: `mp_${id}`, last_four: key.slice(-4), legacy: false, created_by: me(), created_at: now(), last_used_at: null, ...parsed.data };
    keys.unshift(api_key);
    recordAudit('key.create', id, { name: api_key.name, scopes: api_key.scopes, priority: api_key.priority });
    const body: ApiKeyWithSecret = { key, api_key };
    return json(body, 201);
  });

  router.patch('/api/keys/:id', (ctx) => {
    const k = visible(ctx.params['id']);
    if (!k) return missing();
    const parsed = ApiKeyUpdateSchema.safeParse(ctx.body);
    if (!parsed.success) return invalid(parsed.error.issues[0]);
    const denied = grantDenied(parsed.data.scopes);
    if (denied) return denied;
    // Only the fields present change; nothing falls back to a default.
    Object.assign(k, Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)));
    recordAudit('key.update', k.id, { fields: Object.keys(parsed.data) });
    return json(k);
  });

  router.delete('/api/keys/:id', (ctx) => {
    const k = visible(ctx.params['id']);
    if (!k) return missing();
    keys.splice(keys.indexOf(k), 1);
    recordAudit('key.delete', k.id, { name: k.name });
    return noContent();
  });

  router.post('/api/keys/:id/rotate', (ctx) => {
    const k = visible(ctx.params['id']);
    if (!k) return missing();
    const was_legacy = k.legacy;
    const key = secret(k.id);
    // A rotated legacy key becomes an ordinary Moon-Pie key; the id stays.
    k.legacy = false;
    k.prefix = `mp_${k.id}`;
    k.last_four = key.slice(-4);
    recordAudit('key.rotate', k.id, { name: k.name, was_legacy });
    const body: ApiKeyWithSecret = { key, api_key: k };
    return json(body);
  });

  router.get('/api/keys/:id/usage', (ctx: Ctx) => {
    const k = visible(ctx.params['id']);
    if (!k) return missing();
    const range = (ctx.query.get('range') ?? '24h') as UsageRange;
    if (!(USAGE_RANGES as readonly string[]).includes(range)) return err(400, 'invalid_request', 'range: one of 1h, 24h, 7d, 30d');
    return json(usageOf(k, weights.get(k.id) ?? 0, range, now()));
  });
}
