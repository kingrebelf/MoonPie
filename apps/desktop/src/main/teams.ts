/**
 * Swarm mode and orchestrator sessions in the app (docs/SWARM.md). The machinery is the harness' (`Swarm`,
 * `OrchestratorSession`, `WorkerHub`); this file decides the limits from Settings and the server's capacity, and
 * gives sessions.ts one handle per running team for worker messages, approvals and stopping.
 */
import { fetchCapacity, serverParallel, type AgentConfig, type AskUserResponse, type PermissionResponse, type ServerCapacity } from '@moonpie/harness';
import type { Settings, SwarmModeSetting } from '../shared/types.js';
import { llmBaseUrl, type ServerAuth } from './server-api.js';

/** What sessions.ts needs from a running swarm or orchestrator. */
export interface TeamHandle {
  kind: 'swarm' | 'orchestrator';
  messageWorker(workerId: string, text: string): { delivered: string };
  resolvePermission(workerId: string, requestId: string, response: PermissionResponse): boolean;
  resolveQuestion(workerId: string, requestId: string, response: AskUserResponse): boolean;
  stop(reason: string): void;
}

/** The swarm mode a session uses: its own choice, or the Settings default. Orchestrator sessions always coordinate. */
export function effectiveSwarmMode(session: { swarm?: 'inherit' | SwarmModeSetting }, settings: Settings): SwarmModeSetting {
  return !session.swarm || session.swarm === 'inherit' ? settings.swarm.mode : session.swarm;
}

/** Read `GET /api/llm/capacity` (null when the server has none or is unreachable). */
export function serverCapacity(auth: ServerAuth): Promise<ServerCapacity | null> {
  return fetchCapacity(llmBaseUrl(auth.url), auth.apiKey ?? undefined);
}

/**
 * Workers at once the owner allows: `maxParallel` (0 = what the server reports, at most 16), and with `maxGpus` no more
 * than that many replicas' slots. The server's capacity caps it again inside the harness.
 */
export function ownerParallel(settings: Settings, capacity: ServerCapacity | null, model: string): number {
  const s = settings.swarm;
  const entry = capacity?.models.find((m) => m.id === model);
  const perReplica = entry?.slots_per_replica ?? 4;
  let max = s.maxParallel > 0 ? s.maxParallel : Math.min(16, serverParallel(capacity, model) ?? 8);
  if (s.maxGpus !== null) max = Math.min(max, s.maxGpus * perReplica);
  return Math.max(1, max);
}

/** A worker's config: the session's own without its transcript and listeners, on another model when asked. */
export function workerConfigOf(base: AgentConfig, llm: AgentConfig['llm'], contextWindow: number): AgentConfig {
  const { session: _s, initialMessages: _m, initialTodos: _t, onEvent: _e, id: _id, autoTitle: _a, ...rest } = base;
  return { ...rest, llm, contextWindow };
}
