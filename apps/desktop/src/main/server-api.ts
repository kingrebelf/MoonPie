/**
 * Everything the app says to a Moon-Pie server lives in this module: the connection test, scope discovery,
 * models, the monitor / admin calls behind the Server panel, and the agents-and-projects API of ARCHITECTURE
 * section 11. Nothing else in the app builds a server URL.
 *
 * The projects / sessions API was still being built when this was written, so every call to it is feature
 * detected: a 404 or 501 means "this server does not offer it", which the UI shows as such.
 */
import { createClient, MoonPieApiError, path as routePath, POOL_SCENE_ROUTES, ROUTES, type AdminPasswordReset, type MoonPieClient, type User, type UserCreate, type UserImpact, type UserList, type UserUpdate } from '@moonpie/shared';
import type {
  ApiKeyBrief,
  ConnectionStep,
  ConnectionTest,
  HarnessEvent,
  ModelInfo,
  ProjectsResult,
  QueueBrief,
  ReplicaBrief,
  ServerFeatures,
  ServerOverview,
  ServerProject,
} from '../shared/types.js';
import { AppError } from './context.js';

export interface ServerAuth {
  url: string;
  apiKey: string | null;
  /** Extra headers on every request (`x-moonpie-incognito` of an incognito session, main/incognito.ts). */
  headers?: Record<string, string>;
}

const TIMEOUT_MS = 12_000;

export function clientFor(auth: ServerAuth, timeoutMs = TIMEOUT_MS): MoonPieClient {
  const timedFetch: typeof fetch = (input, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    if (!auth.headers) return fetch(input, { ...init, signal, redirect: 'error' });
    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(auth.headers)) headers.set(k, v);
    return fetch(input, { ...init, headers, signal, redirect: 'error' });
  };
  return createClient({ baseUrl: auth.url, apiKey: auth.apiKey ?? undefined, fetch: timedFetch });
}

export function llmBaseUrl(serverUrl: string): string {
  return `${serverUrl.replace(/\/+$/, '')}/v1`;
}

/** The public id part of a key `mp_<id8>_<secret>`; null for legacy keys. */
export function keyIdOf(apiKey: string | null): string | null {
  const m = apiKey ? /^mp_([A-Za-z0-9]{4,16})_/.exec(apiKey) : null;
  return m ? m[1]! : null;
}

export function statusOf(err: unknown): number | null {
  return err instanceof MoonPieApiError ? err.status : null;
}

export function explain(err: unknown): string {
  if (err instanceof MoonPieApiError) return `${err.message} (HTTP ${err.status})`;
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'The server did not answer in time.';
  const cause = e?.cause?.code ?? e?.cause?.message;
  if (cause === 'ECONNREFUSED') return 'Connection refused: nothing is listening at that address.';
  if (cause === 'ENOTFOUND' || cause === 'EAI_AGAIN') return 'The host name could not be resolved.';
  if (typeof cause === 'string' && /CERT|SSL|TLS/i.test(cause)) return `TLS problem: ${cause}.`;
  return e?.message ?? 'Request failed.';
}

function toModelInfo(raw: unknown): ModelInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string') return null;
  const capList = Array.isArray(m.capabilities) ? m.capabilities.map(String) : null;
  const capMap = m.capabilities && typeof m.capabilities === 'object' && !Array.isArray(m.capabilities) ? (m.capabilities as Record<string, unknown>) : null;
  const meta = (m.meta && typeof m.meta === 'object' ? m.meta : {}) as Record<string, unknown>;
  let vision: boolean | null = null;
  if (typeof m.vision === 'boolean') vision = m.vision;
  else if (capMap && typeof capMap.vision === 'boolean') vision = capMap.vision;
  else if (capList) vision = capList.some((c) => /multimodal|vision|image/i.test(c)) ? true : capList.length > 0 ? false : null;
  const ctx = [m.context_length, m.context_window, m.ctx_per_slot, meta.n_ctx, m.n_ctx].find((v) => typeof v === 'number' && v > 0) as number | undefined;
  const frontier = (m.frontier && typeof m.frontier === 'object' ? m.frontier : null) as Record<string, unknown> | null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  return {
    id: m.id,
    label: typeof m.label === 'string' && m.label ? m.label : m.id,
    vision,
    contextWindow: ctx ?? null,
    engine: typeof m.engine === 'string' && m.engine ? m.engine : null,
    ...(frontier ? { group: str(frontier.group), choice: frontier.model ? str(frontier.model_label) ?? str(frontier.model) : null, description: str(frontier.description) } : {}),
  };
}

function toQueueBrief(raw: unknown): QueueBrief | null {
  if (!raw || typeof raw !== 'object') return null;
  const q = raw as Record<string, unknown>;
  if (typeof q.model !== 'string') return null;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return { model: q.model, waiting: n(q.waiting), running: n(q.running), capacity: n(q.capacity), freeSlots: n(q.free_slots) };
}

/** True when the key is accepted for the route (any answer that is not 401 / 403 / 404 / 501). */
async function probe(client: MoonPieClient, route: string, init: { method?: string; body?: unknown } = {}): Promise<'yes' | 'no-scope' | 'no-route' | 'bad-key' | 'error'> {
  try {
    await client.raw(route, init);
    return 'yes';
  } catch (err) {
    const s = statusOf(err);
    if (s === 401) return 'bad-key';
    if (s === 403) return 'no-scope';
    if (s === 404 || s === 405 || s === 501) return 'no-route';
    // 400 / 422 / 429 / 503: the key got past auth and the scope check; the request itself was the problem.
    if (s !== null && s >= 400) return 'yes';
    return 'error';
  }
}

async function fetchModels(client: MoonPieClient): Promise<ModelInfo[]> {
  const res = await client.json<{ data?: unknown[] }>(ROUTES.models);
  return (res.data ?? []).map(toModelInfo).filter((m): m is ModelInfo => m !== null);
}

async function fetchDefaultModel(client: MoonPieClient): Promise<string | null> {
  try {
    const res = await client.json<Record<string, unknown>>(ROUTES.activeModel);
    for (const key of ['id', 'name', 'model', 'active_model', 'default']) if (typeof res[key] === 'string') return res[key] as string;
  } catch {
    /* optional */
  }
  return null;
}

/** What `GET /api/auth/whoami` says about the credential (`WhoAmI` in @moonpie/shared). */
export interface WhoAmIInfo {
  id: string;
  name: string;
  scopes: string[];
  priority: string;
  models: string[];
  limits: { rpm: number; tpm: number; max_concurrent: number; monthly_token_quota: number; daily_job_quota: number };
  usage: { month_tokens: number; day_jobs: number };
  ip_allow: string[];
  expires_at: number | null;
  /** Policy caps by feature area, e.g. `agents.max_mode`. An `agents` entry means the server runs agents. */
  policy: Record<string, Record<string, unknown>>;
  serverVersion: string | null;
}

/**
 * Ask the server who this key is. `missing` = the route does not exist (a server from before whoami): the caller
 * falls back to probing. `denied` = the key was refused. Any other failure is thrown.
 */
export async function whoAmI(auth: ServerAuth): Promise<{ status: 'ok'; info: WhoAmIInfo } | { status: 'missing' } | { status: 'denied'; code: number }> {
  let raw: Record<string, any>;
  try {
    raw = await clientFor(auth).json<Record<string, any>>(ROUTES.authWhoami ?? '/api/auth/whoami');
  } catch (err) {
    const s = statusOf(err);
    if (s === 404 || s === 405 || s === 501) return { status: 'missing' };
    if (s === 401 || s === 403) return { status: 'denied', code: s };
    throw err;
  }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.scopes)) return { status: 'missing' };
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    status: 'ok',
    info: {
      id: String(raw.id ?? ''),
      name: String(raw.name ?? ''),
      scopes: raw.scopes.map(String),
      priority: String(raw.priority ?? 'standard'),
      models: Array.isArray(raw.models) ? raw.models.map(String) : [],
      limits: { rpm: n(raw.limits?.rpm), tpm: n(raw.limits?.tpm), max_concurrent: n(raw.limits?.max_concurrent), monthly_token_quota: n(raw.limits?.monthly_token_quota), daily_job_quota: n(raw.limits?.daily_job_quota) },
      usage: { month_tokens: n(raw.usage?.month_tokens), day_jobs: n(raw.usage?.day_jobs) },
      ip_allow: Array.isArray(raw.ip_allow) ? raw.ip_allow.map(String) : [],
      expires_at: typeof raw.expires_at === 'number' ? raw.expires_at : null,
      policy: raw.policy && typeof raw.policy === 'object' ? raw.policy : {},
      serverVersion: typeof raw.server?.version === 'string' ? raw.server.version : null,
    },
  };
}

/** Scopes a key effectively has: `admin` implies all of them. */
export function featuresFromScopes(scopes: string[], hasAgents: boolean): ServerFeatures {
  const has = (s: string) => scopes.includes('admin') || scopes.includes(s);
  return { projects: hasAgents && has('projects'), monitor: has('monitor:read'), keys: has('keys:manage'), admin: scopes.includes('admin'), webTools: has('agents') };
}

export async function testConnection(auth: ServerAuth): Promise<ConnectionTest> {
  const client = clientFor(auth);
  const steps: ConnectionStep[] = [];
  const features: ServerFeatures = { projects: false, monitor: false, keys: false, admin: false, webTools: false };
  const result: ConnectionTest = {
    ok: false,
    url: auth.url,
    reachable: false,
    latencyMs: null,
    keyValid: null,
    scopes: [],
    scopesExact: false,
    models: [],
    defaultModel: null,
    queue: null,
    features,
    steps,
    serverVersion: null,
  };

  // 1. Reachability: /health needs no key.
  const started = Date.now();
  try {
    const health = await client.json<Record<string, unknown>>(ROUTES.health);
    result.reachable = true;
    result.latencyMs = Date.now() - started;
    if (typeof health?.version === 'string') result.serverVersion = health.version;
    steps.push({ id: 'reach', label: 'Server reachable', ok: true, detail: `Answered in ${result.latencyMs} ms${result.serverVersion ? ` · version ${result.serverVersion}` : ''}` });
  } catch (err) {
    const s = statusOf(err);
    if (s !== null) {
      // Something answers HTTP there, just not /health. Keep going; the key check will tell more.
      result.reachable = true;
      result.latencyMs = Date.now() - started;
      steps.push({ id: 'reach', label: 'Server reachable', ok: true, detail: `Answered in ${result.latencyMs} ms (no /health route, HTTP ${s})` });
    } else {
      steps.push({ id: 'reach', label: 'Server reachable', ok: false, detail: explain(err) });
      steps.push({ id: 'key', label: 'API key', ok: null, detail: 'Not checked.' });
      steps.push({ id: 'models', label: 'Models', ok: null, detail: 'Not checked.' });
      steps.push({ id: 'queue', label: 'Queue', ok: null, detail: 'Not checked.' });
      return result;
    }
  }

  // 2. Key: /v1/models needs the `llm` scope.
  const scopes = new Set<string>();
  if (!auth.apiKey) {
    steps.push({ id: 'key', label: 'API key', ok: false, detail: 'Enter the API key the server owner created for you.' });
  } else {
    try {
      result.models = await fetchModels(client);
      result.keyValid = true;
      scopes.add('llm');
    } catch (err) {
      const s = statusOf(err);
      if (s === 401) result.keyValid = false;
      else if (s === 403) result.keyValid = true;
      steps.push({
        id: 'key',
        label: 'API key',
        ok: s === 403 ? true : false,
        detail: s === 401 ? 'The server does not know this key.' : s === 403 ? 'The key is valid but lacks the llm scope, so it cannot run agents.' : explain(err),
      });
    }
  }

  if (result.keyValid) {
    // 3. Scopes. The server says who the key is (`/api/auth/whoami`). Only a server from before that route is
    //    probed route by route, because every refused probe is an auth failure in its audit log.
    let projectsState: 'yes' | 'no-scope' | 'no-route' | 'bad-key' | 'error' = 'no-route';
    const who = await whoAmI(auth).catch(() => ({ status: 'missing' as const }));
    if (who.status === 'ok') {
      for (const sc of who.info.scopes) scopes.add(sc);
      result.scopesExact = true;
      result.serverVersion ??= who.info.serverVersion;
      const mayProjects = who.info.scopes.includes('admin') || who.info.scopes.includes('projects');
      // An `agents` policy block means the server runs agents; ask for the list only when the key may.
      const hasAgents = 'agents' in who.info.policy;
      projectsState = !mayProjects ? 'no-scope' : hasAgents ? 'yes' : await probe(client, ROUTES.projects);
      Object.assign(features, featuresFromScopes(who.info.scopes, projectsState === 'yes'));
    } else {
      const keyId = keyIdOf(auth.apiKey);
      if (keyId) {
        try {
          const record = await client.keys.get(keyId);
          if (Array.isArray(record.scopes)) {
            for (const s of record.scopes) scopes.add(s);
            result.scopesExact = true;
          }
        } catch {
          /* needs keys:manage */
        }
      }
      const [llm, settings, keys, projects, web] = await Promise.all([
        probe(client, ROUTES.llmStatus),
        probe(client, ROUTES.settings),
        probe(client, ROUTES.keys),
        probe(client, ROUTES.projects),
        probe(client, ROUTES.webSearch, { method: 'POST', body: {} }),
      ]);
      if (llm === 'yes') scopes.add('monitor:read');
      if (settings === 'yes') scopes.add('admin');
      if (keys === 'yes') scopes.add('keys:manage');
      if (projects === 'yes') scopes.add('projects');
      if (web === 'yes') scopes.add('agents');
      features.monitor = llm === 'yes';
      features.admin = settings === 'yes' || scopes.has('admin');
      features.keys = keys === 'yes';
      features.projects = projects === 'yes';
      features.webTools = web === 'yes';
      projectsState = projects;
    }
    const projects = projectsState;
    result.scopes = [...scopes].sort();

    if (!steps.some((s) => s.id === 'key')) {
      steps.push({
        id: 'key',
        label: 'API key',
        ok: true,
        detail: `Accepted · scopes${result.scopesExact ? '' : ' (detected)'}: ${result.scopes.join(', ') || 'none'}`,
      });
    }

    // 4. Models.
    result.defaultModel = await fetchDefaultModel(client);
    steps.push({
      id: 'models',
      label: 'Models',
      ok: result.models.length > 0,
      detail: result.models.length ? result.models.map((m) => m.id).join(', ') : scopes.has('llm') ? 'The server lists no models.' : 'Needs the llm scope.',
    });

    // 5. Queue (monitor:read).
    if (features.monitor) {
      try {
        const status = await client.llm.status();
        result.queue = (status.queues ?? []).map(toQueueBrief).filter((q): q is QueueBrief => q !== null);
        const waiting = result.queue.reduce((a, q) => a + q.waiting, 0);
        const running = result.queue.reduce((a, q) => a + q.running, 0);
        steps.push({ id: 'queue', label: 'Queue', ok: true, detail: `${running} running, ${waiting} waiting` });
      } catch (err) {
        steps.push({ id: 'queue', label: 'Queue', ok: null, detail: explain(err) });
      }
    } else {
      steps.push({ id: 'queue', label: 'Queue', ok: null, detail: 'Shown per request while you work. A live view needs the monitor:read scope.' });
    }
    steps.push({
      id: 'features',
      label: 'Server projects',
      ok: features.projects ? true : null,
      detail: features.projects ? 'Available.' : projects === 'no-scope' ? 'The key lacks the projects scope.' : 'This server does not offer projects yet.',
    });
  } else {
    steps.push({ id: 'models', label: 'Models', ok: null, detail: 'Not checked.' });
    steps.push({ id: 'queue', label: 'Queue', ok: null, detail: 'Not checked.' });
  }

  result.ok = result.reachable && result.keyValid === true && scopes.has('llm') && result.models.length > 0;
  return result;
}

export async function listModels(auth: ServerAuth): Promise<{ models: ModelInfo[]; defaultModel: string | null; error?: string }> {
  const client = clientFor(auth);
  try {
    const [models, defaultModel] = await Promise.all([fetchModels(client), fetchDefaultModel(client)]);
    return { models, defaultModel };
  } catch (err) {
    return { models: [], defaultModel: null, error: explain(err) };
  }
}

/** A 1x1 PNG. Enough for the server to say whether the model accepts image parts at all. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

export async function testVision(auth: ServerAuth, model: string): Promise<{ vision: boolean | null; detail: string }> {
  const client = clientFor(auth, 60_000);
  try {
    await client.json(ROUTES.chatCompletions, {
      body: {
        model,
        max_tokens: 1,
        stream: false,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ok' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}` } }] }],
      },
    });
    return { vision: true, detail: 'The model accepted an image.' };
  } catch (err) {
    const s = statusOf(err);
    const msg = err instanceof Error ? err.message : '';
    if (s !== null && s >= 400 && s < 600 && /image|mmproj|multimodal|vision|unsupported content/i.test(msg)) {
      return { vision: false, detail: `The model refused an image: ${msg}` };
    }
    if (s === 400 || s === 415 || s === 422 || s === 500 || s === 501) return { vision: false, detail: `The server rejected an image input (HTTP ${s}): ${msg}` };
    return { vision: null, detail: explain(err) };
  }
}

/* ------------------------------------------------------------ Server panel */

function toReplica(raw: unknown): ReplicaBrief | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    model: String(r.model ?? ''),
    type: String(r.type ?? ''),
    gpu: typeof r.gpu === 'number' ? r.gpu : null,
    state: String(r.state ?? ''),
    capacity: Number(r.capacity ?? 0),
    busy: Number(r.busy ?? 0),
    healthy: r.healthy === true,
    load_s: typeof r.load_s === 'number' ? r.load_s : null,
    restarts: Number(r.restarts ?? 0),
    last_error: typeof r.last_error === 'string' ? r.last_error : null,
  };
}

export async function serverOverview(auth: ServerAuth, knownScopes: string[]): Promise<ServerOverview> {
  const client = clientFor(auth);
  const errors: Record<string, string> = {};
  const attempt = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      const s = statusOf(err);
      if (s !== 403 && s !== 404 && s !== 501) errors[name] = explain(err);
      return null;
    }
  };
  const who = await whoAmI(auth).catch(() => ({ status: 'missing' as const }));
  const known = who.status === 'ok' ? who.info.scopes : null;
  const may = (scope: string) => known === null || known.includes('admin') || known.includes(scope);
  const keyId = who.status === 'ok' ? who.info.id : keyIdOf(auth.apiKey);
  const skip = <T,>(): Promise<T | null> => Promise.resolve(null);
  // With whoami, only routes the key may call are called. Without it (older server), routes are tried.
  const [llmRaw, system, snapshot, pool, ownKey, ownUsage, settingsProbe, keysProbe, projectsProbe] = await Promise.all([
    may('monitor:read') ? attempt('llm', () => client.llm.status()) : skip<Awaited<ReturnType<typeof client.llm.status>>>(),
    may('monitor:read') ? attempt('system', () => client.json<Record<string, unknown>>(ROUTES.system)) : skip<Record<string, unknown>>(),
    may('monitor:read') ? attempt('snapshot', () => client.json<Record<string, unknown>>(ROUTES.monitorSnapshot)) : skip<Record<string, unknown>>(),
    may('monitor:read') ? attempt('pool', () => client.json<Record<string, unknown>>(ROUTES.pool)) : skip<Record<string, unknown>>(),
    keyId && may('keys:manage') ? attempt('key', () => client.keys.get(keyId)) : skip<Awaited<ReturnType<typeof client.keys.get>>>(),
    keyId && may('keys:manage') ? attempt('usage', () => client.keys.usage(keyId, '24h')) : skip<Awaited<ReturnType<typeof client.keys.usage>>>(),
    known ? Promise.resolve(known.includes('admin') ? ('yes' as const) : ('no-scope' as const)) : probe(client, ROUTES.settings),
    known ? Promise.resolve(may('keys:manage') ? ('yes' as const) : ('no-scope' as const)) : probe(client, ROUTES.keys),
    known ? (may('projects') ? probe(client, ROUTES.projects) : Promise.resolve('no-scope' as const)) : probe(client, ROUTES.projects),
  ]);
  // Pool scenes are owner only: asked for with an admin key alone (an older server answers 404, which is ignored).
  const isAdminKey = known ? known.includes('admin') : settingsProbe === 'yes';
  const scenes = isAdminKey ? await attempt('scenes', () => client.json<Record<string, unknown>>(POOL_SCENE_ROUTES.list)) : null;
  const scopes = new Set(known ?? knownScopes);
  if (llmRaw) scopes.add('monitor:read');
  if (settingsProbe === 'yes') scopes.add('admin');
  if (keysProbe === 'yes') scopes.add('keys:manage');
  if (ownKey && Array.isArray(ownKey.scopes)) for (const s of ownKey.scopes) scopes.add(s);
  // The key's own card: the full record when it may read it, otherwise what whoami tells.
  const own: ApiKeyBrief | null =
    (ownKey as ApiKeyBrief | null) ??
    (who.status === 'ok'
      ? {
          id: who.info.id,
          prefix: `mp_${who.info.id}`,
          last_four: auth.apiKey?.slice(-4) ?? '',
          name: who.info.name,
          scopes: who.info.scopes,
          models: who.info.models,
          rpm: who.info.limits.rpm,
          tpm: who.info.limits.tpm,
          max_concurrent: who.info.limits.max_concurrent,
          monthly_token_quota: who.info.limits.monthly_token_quota,
          daily_job_quota: who.info.limits.daily_job_quota,
          priority: who.info.priority,
          expires_at: who.info.expires_at,
          enabled: true,
          created_at: 0,
          last_used_at: null,
          note: '',
          ip_allow: who.info.ip_allow,
        }
      : null);
  return {
    fetchedAt: Date.now(),
    scopes: [...scopes].sort(),
    features: {
      monitor: llmRaw !== null || snapshot !== null,
      admin: settingsProbe === 'yes' || scopes.has('admin'),
      keys: keysProbe === 'yes',
      projects: projectsProbe === 'yes',
      webTools: scopes.has('agents') || scopes.has('admin'),
    },
    llm: llmRaw
      ? {
          replicas: (llmRaw.replicas ?? []).map(toReplica).filter((r): r is ReplicaBrief => r !== null),
          queues: (llmRaw.queues ?? []).map(toQueueBrief).filter((q): q is QueueBrief => q !== null),
        }
      : null,
    system,
    snapshot,
    pool,
    scenes,
    ownKey: own,
    ownUsage: (ownUsage as unknown as Record<string, unknown> | null) ?? (who.status === 'ok' ? { month_tokens: who.info.usage.month_tokens, day_jobs: who.info.usage.day_jobs } : null),
    errors,
  };
}

export const admin = {
  users: {
    list: (auth: ServerAuth): Promise<UserList> => clientFor(auth).auth.listUsers(),
    create: (auth: ServerAuth, body: UserCreate): Promise<User> => clientFor(auth).auth.createUser(body),
    update: (auth: ServerAuth, id: string, body: UserUpdate): Promise<User> => clientFor(auth).auth.updateUser(id, body),
    impact: (auth: ServerAuth, id: string): Promise<UserImpact> => clientFor(auth).auth.userImpact(id),
    remove: (auth: ServerAuth, id: string, deleteKeys: boolean): Promise<void> => clientFor(auth).auth.deleteUser(id, { deleteKeys }),
    resetPassword: (auth: ServerAuth, id: string, body: AdminPasswordReset): Promise<void> => clientFor(auth).auth.resetUserPassword(id, body),
  },
  async listKeys(auth: ServerAuth): Promise<{ keys: ApiKeyBrief[] }> {
    return (await clientFor(auth).keys.list()) as { keys: ApiKeyBrief[] };
  },
  async createKey(auth: ServerAuth, fields: Record<string, unknown>): Promise<{ key: string; api_key: ApiKeyBrief }> {
    return (await clientFor(auth).json(ROUTES.keys, { body: fields })) as { key: string; api_key: ApiKeyBrief };
  },
  async updateKey(auth: ServerAuth, id: string, fields: Record<string, unknown>): Promise<ApiKeyBrief> {
    return (await clientFor(auth).json(routePath(ROUTES.key, { id }), { method: 'PATCH', body: fields })) as ApiKeyBrief;
  },
  async rotateKey(auth: ServerAuth, id: string): Promise<{ key: string; api_key: ApiKeyBrief }> {
    return (await clientFor(auth).keys.rotate(id)) as { key: string; api_key: ApiKeyBrief };
  },
  async removeKey(auth: ServerAuth, id: string): Promise<void> {
    await clientFor(auth).keys.remove(id);
  },
  async startReplica(auth: ServerAuth, model: string, gpu: number | null): Promise<void> {
    await clientFor(auth, 120_000).llm.start(model, gpu);
  },
  async stopReplica(auth: ServerAuth, replicaId: string): Promise<void> {
    await clientFor(auth, 120_000).llm.stop(replicaId);
  },
  /** ARCHITECTURE section 8: `POST /api/pool/models/{id}/load|unload`, `POST /api/pool/gpus/{n}/drain|resume`. */
  async poolAction(auth: ServerAuth, action: 'model.load' | 'model.unload' | 'gpu.drain' | 'gpu.resume', target: string): Promise<void> {
    const [kind, verb] = action.split('.') as ['model' | 'gpu', string];
    const route = `${ROUTES.pool}/${kind === 'model' ? 'models' : 'gpus'}/${encodeURIComponent(target)}/${verb}`;
    await clientFor(auth, 120_000).json(route, { method: 'POST' });
  },
  /** `POST /api/pool/scenes/{id}/apply`: pins the scene's models; others unload once idle (never mid-job). */
  async applyScene(auth: ServerAuth, scene: string): Promise<void> {
    await clientFor(auth, 60_000).json(routePath(POOL_SCENE_ROUTES.apply, { id: scene }), { method: 'POST', body: {} });
  },
};

/* ------------------------------------------------- projects and server sessions */

export const isMissing = (err: unknown) => {
  const s = statusOf(err);
  return s === 404 || s === 405 || s === 501;
};

function toProject(raw: unknown): ServerProject | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== 'string') return null;
  const origin = p.origin && typeof p.origin === 'object' && typeof (p.origin as { type?: unknown }).type === 'string' ? (p.origin as ServerProject['origin']) : { type: 'empty' as const };
  return {
    id: p.id,
    name: typeof p.name === 'string' ? p.name : p.id,
    description: typeof p.description === 'string' ? p.description : '',
    origin,
    created_at: Number(p.created_at ?? 0),
    updated_at: Number(p.updated_at ?? p.created_at ?? 0),
    ...(p.network === 'none' || p.network === 'egress' || p.network === 'host' ? { network: p.network } : {}),
    ...(Array.isArray(p.shared_with) ? { shared_with: p.shared_with.filter((k): k is string => typeof k === 'string') } : {}),
    ...(typeof p.session_count === 'number' ? { session_count: p.session_count } : {}),
    ...(typeof p.file_count === 'number' ? { file_count: p.file_count } : {}),
    ...(typeof p.size_bytes === 'number' ? { size_bytes: p.size_bytes } : {}),
    ...(typeof p.over_quota === 'boolean' ? { over_quota: p.over_quota } : {}),
    ...(Array.isArray(p.mcp_servers) ? { mcp_count: p.mcp_servers.length } : {}),
  };
}

export const projects = {
  /** `GET /api/agents/info`: sandbox state, what this key may do, templates. Null when the server has no agents API. */
  async info(auth: ServerAuth): Promise<ProjectsResult['info']> {
    try {
      const raw = await clientFor(auth).json<Record<string, any>>('/api/agents/info');
      return {
        sandbox: { backend: String(raw?.sandbox?.backend ?? 'unavailable'), secure: raw?.sandbox?.secure === true, execAvailable: raw?.sandbox?.exec_available === true, detail: String(raw?.sandbox?.detail ?? '') },
        maxMode: raw?.policy?.max_mode === 'bypass' || raw?.policy?.max_mode === 'auto' ? raw.policy.max_mode : 'ask',
        gitClone: raw?.policy?.git_clone === true,
        templates: Array.isArray(raw?.templates) ? raw.templates.filter((t: any) => typeof t?.id === 'string').map((t: any) => ({ id: t.id, name: String(t.name ?? t.id), description: String(t.description ?? '') })) : [],
        networkModes: Array.isArray(raw?.sandbox?.network_modes) ? raw.sandbox.network_modes.filter((m: unknown) => m === 'none' || m === 'egress' || m === 'host') : [],
        tools: Array.isArray(raw?.tools) ? raw.tools.filter((t: unknown): t is string => typeof t === 'string') : [],
        maxTurns: typeof raw?.policy?.max_turns === 'number' ? raw.policy.max_turns : null,
      };
    } catch {
      return null;
    }
  },
  async list(auth: ServerAuth): Promise<ProjectsResult> {
    try {
      const [res, info] = await Promise.all([clientFor(auth).json<unknown>(ROUTES.projects), projects.info(auth)]);
      const list = Array.isArray(res) ? res : Array.isArray((res as { projects?: unknown[] })?.projects) ? (res as { projects: unknown[] }).projects : [];
      return { supported: true, forbidden: false, projects: list.map(toProject).filter((p): p is ServerProject => p !== null), info };
    } catch (err) {
      if (isMissing(err)) return { supported: false, forbidden: false, projects: [] };
      if (statusOf(err) === 403) return { supported: true, forbidden: true, projects: [], error: 'This API key lacks the projects scope.' };
      return { supported: true, forbidden: false, projects: [], error: explain(err) };
    }
  },
  async create(auth: ServerAuth, input: { name: string; description: string; origin: ServerProject['origin'] }): Promise<ServerProject> {
    // Contract (packages/shared/src/agents.ts ProjectCreateSchema): `template` or `git`, neither for an empty project.
    const body: Record<string, unknown> = { name: input.name, description: input.description };
    if (input.origin.type === 'template') body.template = input.origin.template;
    if (input.origin.type === 'git') body.git = { url: input.origin.url };
    const res = await clientFor(auth, 180_000).json<unknown>(ROUTES.projects, { body });
    const project = toProject(res) ?? toProject((res as { project?: unknown })?.project);
    if (!project) throw new AppError('bad_response', 'The server created the project but answered in an unexpected shape.');
    return project;
  },
  async remove(auth: ServerAuth, id: string): Promise<void> {
    await clientFor(auth).json(`${ROUTES.projects}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  /** WebSocket URL of the remote-workspace protocol for a project. */
  workspaceUrl(auth: ServerAuth, id: string): string {
    return `${auth.url.replace(/^http/i, 'ws')}${ROUTES.projects}/${encodeURIComponent(id)}/workspace`;
  },
  /** HTTP mount of the same protocol (`POST <mount>/rpc`), used when the WebSocket cannot be opened. */
  workspaceHttpMount(auth: ServerAuth, id: string): string {
    return `${auth.url}${ROUTES.projects}/${encodeURIComponent(id)}/workspace`;
  },
};

export interface RemoteSessionHandle {
  sessionId: string;
  close(): void;
}

/** What the app needs from a server session row (`AgentSession` in packages/shared/src/agents.ts). */
export interface RemoteSessionState {
  state: string;
  title: string;
  lastSeq: number;
  error: string | null;
}

function toSessionState(raw: unknown): RemoteSessionState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.state !== 'string') return null;
  return { state: r.state, title: typeof r.title === 'string' ? r.title : '', lastSeq: typeof r.last_seq === 'number' ? r.last_seq : 0, error: typeof r.error === 'string' ? r.error : null };
}

export const REMOTE_BUSY_STATES = new Set(['queued', 'running', 'awaiting_permission', 'awaiting_input']);

/**
 * Server-hosted agent sessions (ARCHITECTURE 11, contract in packages/shared/src/agents.ts). The stream carries
 * envelopes `{ seq, time, session_id, kind }`: `agent` wraps a raw `HarnessEvent`, `session` the session row,
 * `run` the summary of a finished run.
 */
export const serverSessions = {
  async start(auth: ServerAuth, projectId: string, body: { prompt?: string; model: string; permission_mode: string; incognito?: boolean } & Record<string, unknown>): Promise<{ id: string; title: string }> {
    const res = await clientFor(auth, 60_000).json<Record<string, unknown>>(`${ROUTES.projects}/${encodeURIComponent(projectId)}/sessions`, { body });
    const row = (res?.session && typeof res.session === 'object' ? res.session : res) as Record<string, unknown>;
    if (typeof row?.id !== 'string') throw new AppError('bad_response', 'The server started a session but did not return its id.');
    return { id: row.id, title: typeof row.title === 'string' ? row.title : '' };
  },
  async get(auth: ServerAuth, sessionId: string): Promise<RemoteSessionState | null> {
    return toSessionState(await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}`));
  },
  /** `images` (base64, at most 8) go to the server with the text; the server refuses more. */
  async send(auth: ServerAuth, sessionId: string, text: string, images?: { mime_type: string; data: string }[]): Promise<{ steered: boolean }> {
    const res = await clientFor(auth, 120_000).json<{ delivery?: string }>(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { body: images?.length ? { text, images } : { text } });
    return { steered: res?.delivery === 'steered' };
  },
  async interrupt(auth: ServerAuth, sessionId: string): Promise<void> {
    await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, { method: 'POST' });
  },
  async setMode(auth: ServerAuth, sessionId: string, mode: string): Promise<void> {
    await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: { permission_mode: mode } });
  },
  async remove(auth: ServerAuth, sessionId: string): Promise<void> {
    await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  },
  async resolvePermission(auth: ServerAuth, sessionId: string, requestId: string, response: Record<string, unknown>): Promise<void> {
    await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`, { body: response });
  },
  async answerQuestion(auth: ServerAuth, sessionId: string, requestId: string, answer: string | string[], cancelled: boolean): Promise<void> {
    await clientFor(auth).json(`/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(requestId)}`, { body: { answer, cancelled } });
  },
  /**
   * Follow `GET /api/sessions/{id}/events` (SSE) from sequence number `after`. Reconnects with backoff until
   * `close()` is called; `onSeq` reports progress so a later attach can resume without replaying everything.
   */
  attach(
    auth: ServerAuth,
    sessionId: string,
    after: number,
    handlers: { onEvent(e: HarnessEvent): void; onSession(s: RemoteSessionState): void; onRunDone(): void; onSeq(seq: number): void; onState(state: 'open' | 'retrying' | 'closed', detail?: string): void },
  ): RemoteSessionHandle {
    const controller = new AbortController();
    let last = after;
    let attempt = 0;
    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          const res = await fetch(`${auth.url}/api/sessions/${encodeURIComponent(sessionId)}/events${last > 0 ? `?after=${last}` : ''}`, {
            headers: { accept: 'text/event-stream', ...(auth.headers ?? {}), ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}), ...(last > 0 ? { 'last-event-id': String(last) } : {}) },
            signal: controller.signal,
            redirect: 'error',
          });
          if (!res.ok || !res.body) {
            if (res.status === 401 || res.status === 403 || res.status === 404) {
              handlers.onState('closed', `HTTP ${res.status}`);
              return;
            }
            throw new Error(`HTTP ${res.status}`);
          }
          attempt = 0;
          handlers.onState('open');
          for await (const frame of readSse(res.body)) {
            let env: Record<string, unknown>;
            try {
              env = JSON.parse(frame.data) as Record<string, unknown>;
            } catch {
              continue;
            }
            const seq = typeof env.seq === 'number' ? env.seq : Number(frame.id);
            if (env.kind === 'session') {
              const state = toSessionState(env.session);
              if (state) handlers.onSession(state);
            } else if (env.kind === 'run') handlers.onRunDone();
            else {
              const event = unwrapEvent(frame.data);
              if (event) handlers.onEvent(event);
            }
            // A snapshot carries the newest seq without being an event itself; replay must still start before it.
            if (Number.isFinite(seq) && seq > last && env.snapshot !== true) {
              last = seq;
              handlers.onSeq(seq);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) break;
          handlers.onState('retrying', explain(err));
        }
        attempt++;
        await new Promise((r) => setTimeout(r, Math.min(15_000, 500 * 2 ** Math.min(attempt, 5))));
      }
      handlers.onState('closed');
    };
    void run();
    return { sessionId, close: () => controller.abort() };
  },
};

export function unwrapEvent(data: string): HarnessEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  for (let i = 0; i < 2 && value && typeof value === 'object'; i++) {
    const v = value as Record<string, unknown>;
    if (typeof v.type === 'string' && typeof v.agentId === 'string' && typeof v.seq === 'number' && typeof v.kind !== 'string') {
      return { ...v, rootAgentId: typeof v.rootAgentId === 'string' ? v.rootAgentId : v.agentId } as unknown as HarnessEvent;
    }
    value = v.event;
  }
  return null;
}

/** Minimal Server-Sent Events reader: yields `{ id, event, data }` per dispatched event. Comment lines are skipped. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<{ id: string | null; event: string; data: string }> {
  const decoder = new TextDecoder();
  let buffer = '';
  let id: string | null = null;
  let event = 'message';
  let data: string[] = [];
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.search(/\r?\n/)) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + (buffer[nl] === '\r' ? 2 : 1));
        if (line === '') {
          if (data.length) yield { id, event, data: data.join('\n') };
          event = 'message';
          data = [];
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const val = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'data') data.push(val);
        else if (field === 'event') event = val;
        else if (field === 'id') id = val;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/* ------------------------------------------------------------ server fleets */

/** Fleets that run on the server (`/api/fleets`, scope `agents`): the server's own pool runs the agents. */
export const serverFleets = {
  async create(auth: ServerAuth, body: { name: string; model: string; permission_mode: string; concurrency: number; project_id: string; tasks: { label: string; prompt: string }[] }): Promise<unknown> {
    return clientFor(auth, 60_000).json('/api/fleets', { body });
  },
  async get(auth: ServerAuth, id: string): Promise<unknown> {
    return clientFor(auth).json(`/api/fleets/${encodeURIComponent(id)}`);
  },
  async cancel(auth: ServerAuth, id: string): Promise<void> {
    await clientFor(auth).json(`/api/fleets/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
  },
  async retry(auth: ServerAuth, id: string): Promise<void> {
    await clientFor(auth).json(`/api/fleets/${encodeURIComponent(id)}/retry`, { method: 'POST' });
  },
  async remove(auth: ServerAuth, id: string): Promise<void> {
    await clientFor(auth).json(`/api/fleets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
  async results(auth: ServerAuth, id: string): Promise<{ task_id: string; text: string }[]> {
    const res = await clientFor(auth, 60_000).json<unknown>(`/api/fleets/${encodeURIComponent(id)}/results`);
    const list = Array.isArray(res) ? res : Array.isArray((res as { results?: unknown[] })?.results) ? (res as { results: unknown[] }).results : [];
    return list.filter((r): r is { task_id: string; text: string } => !!r && typeof (r as { task_id?: unknown }).task_id === 'string').map((r) => ({ task_id: r.task_id, text: String(r.text ?? '') }));
  },
  async sessionPending(auth: ServerAuth, sessionId: string): Promise<{ id: string; tool: string; summary: string; created_at: number }[]> {
    const row = await clientFor(auth).json<{ pending_permissions?: unknown[] }>(`/api/sessions/${encodeURIComponent(sessionId)}`);
    return (Array.isArray(row?.pending_permissions) ? row.pending_permissions : []).filter((p): p is { id: string; tool: string; summary: string; created_at: number } => !!p && typeof (p as { id?: unknown }).id === 'string');
  },
  async transcript(auth: ServerAuth, sessionId: string): Promise<{ messages: unknown[] }> {
    const res = await clientFor(auth, 60_000).json<{ messages?: unknown[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/transcript`);
    return { messages: Array.isArray(res?.messages) ? res.messages : [] };
  },
  /** Follow `GET /api/fleets/{id}/events` (SSE, the whole fleet each time) until the stream ends or `close()`. */
  watch(auth: ServerAuth, id: string, onFleet: (raw: unknown) => void, onEnd: () => void): { close(): void } {
    const controller = new AbortController();
    void (async () => {
      let failures = 0;
      while (!controller.signal.aborted && failures < 6) {
        try {
          const res = await fetch(`${auth.url}/api/fleets/${encodeURIComponent(id)}/events`, { headers: { accept: 'text/event-stream', ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}) }, signal: controller.signal, redirect: 'error' });
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          failures = 0;
          for await (const frame of readSse(res.body)) {
            try {
              onFleet(JSON.parse(frame.data));
            } catch {
              /* skip a malformed frame */
            }
          }
          break; // the server ends the stream when the fleet does
        } catch {
          if (controller.signal.aborted) return;
          failures++;
          await new Promise((r) => setTimeout(r, 1000 * failures));
        }
      }
      if (!controller.signal.aborted) onEnd();
    })();
    return { close: () => controller.abort() };
  },
};
