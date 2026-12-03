/**
 * Undo for the agent's file edits (docs/AGENT-UNDO.md): the desktop side. A local session's copies live next to
 * its transcript (the harness keeps them); a session the server hosts is reverted through the server's API. Both
 * answer in the server's wire format (`@moonpie/shared` checkpoints), so the renderer has one shape to show.
 */
import type { CheckpointTurnInfo, RevertReport } from '@moonpie/harness';
import { CHECKPOINT_ROUTES, type AgentCheckpointList, type AgentCheckpointTurn, type AgentRevertReport, type CheckpointRevert } from '@moonpie/shared';
import { clientFor, type ServerAuth } from './server-api.js';

/** The small part of a path API the conversion needs (an environment's `path`). */
export interface PathApi {
  relative(from: string, to: string): string;
  isAbsolute(p: string): boolean;
}

/** A path relative to the session's working folder when it is inside it, else as it is. */
export function shownPath(pathApi: PathApi, cwd: string, path: string): string {
  const rel = pathApi.relative(cwd, path);
  return rel === '' ? '.' : rel.startsWith('..') || pathApi.isAbsolute(rel) ? path : rel.split('\\').join('/');
}

export function turnToWire(pathApi: PathApi, cwd: string, t: CheckpointTurnInfo): AgentCheckpointTurn {
  return {
    id: t.id,
    started_at: new Date(t.startedAt).toISOString(),
    prompt: t.prompt,
    files: t.files.map((f) => ({ path: shownPath(pathApi, cwd, f.path), created: f.created, revertible: f.revertible, ...(f.skipped ? { skipped: f.skipped } : {}) })),
    reverted: t.reverted,
    reverted_at: t.revertedAt ? new Date(t.revertedAt).toISOString() : null,
    pruned: t.pruned,
  };
}

export function reportToWire(pathApi: PathApi, cwd: string, r: RevertReport): AgentRevertReport {
  const p = (path: string) => shownPath(pathApi, cwd, path);
  return {
    ok: r.ok,
    refused: r.refused,
    turn_ids: r.turnIds,
    restored: r.restored.map(p),
    deleted: r.deleted.map(p),
    conflicts: r.conflicts.map((c) => ({ ...c, path: p(c.path) })),
    skipped: r.skipped.map((s) => ({ ...s, path: p(s.path) })),
    failed: r.failed.map((f) => ({ ...f, path: p(f.path) })),
  };
}

const routeFor = (route: string, sessionId: string) => route.replace(':id', encodeURIComponent(sessionId));

/** A server-hosted session's checkpoints. */
export const remoteCheckpoints = {
  list(auth: ServerAuth, sessionId: string): Promise<AgentCheckpointList> {
    return clientFor(auth).json<AgentCheckpointList>(routeFor(CHECKPOINT_ROUTES.agentSessionCheckpoints, sessionId));
  },
  revert(auth: ServerAuth, sessionId: string, body: CheckpointRevert): Promise<AgentRevertReport> {
    return clientFor(auth, 60_000).json<AgentRevertReport>(routeFor(CHECKPOINT_ROUTES.agentSessionCheckpointRevert, sessionId), { body });
  },
};
