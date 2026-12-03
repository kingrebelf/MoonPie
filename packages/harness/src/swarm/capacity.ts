/** What `GET /api/llm/capacity` of a Moon-Pie server says about one model (the fields the harness uses). */
export interface ServerModelCapacity {
  id: string;
  replicas: number;
  slots_per_replica: number;
  slots_free: number;
  can_add_now: number;
  can_add_max: number;
  parallel_now: number;
  parallel_max: number;
  ctx_per_slot: number;
  max_request_ctx: number;
  gpus?: { index: number; status: string; reason?: string }[];
}

export interface ServerCapacity {
  swarm: { enabled: boolean; max_sessions: number; gpus: number[] | null };
  models: ServerModelCapacity[];
  default_model?: string | null;
}

/** The server root of an OpenAI-style base URL (`https://host/v1`, `https://host/api/v1` -> `https://host`). */
export function serverRoot(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/(api\/)?v1$/, '');
}

/** Read the capacity endpoint. Null when the server does not have one (not Moon-Pie, older version) or is unreachable. */
export async function fetchCapacity(baseUrl: string, apiKey?: string, options: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<ServerCapacity | null> {
  const doFetch = options.fetch ?? fetch;
  try {
    const res = await doFetch(`${serverRoot(baseUrl)}/api/llm/capacity`, {
      headers: { accept: 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(options.timeoutMs ?? 8000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as ServerCapacity;
    return Array.isArray(body?.models) ? body : null;
  } catch {
    return null;
  }
}

/** Sessions a swarm on `model` may run at once on that server: what the pool could reach, capped by the key's swarm limit. */
export function serverParallel(capacity: ServerCapacity | null, model: string): number | null {
  if (!capacity) return null;
  const entry = capacity.models.find((m) => m.id === model) ?? capacity.models.find((m) => m.id === capacity.default_model);
  if (!entry) return null;
  const reach = Math.max(entry.parallel_max, entry.parallel_now, entry.slots_per_replica);
  return capacity.swarm.enabled ? Math.max(1, Math.min(reach, capacity.swarm.max_sessions)) : Math.max(1, entry.slots_free || entry.slots_per_replica);
}
