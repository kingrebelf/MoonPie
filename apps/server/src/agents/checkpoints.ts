/**
 * Undo for an agent's file edits (docs/AGENT-UNDO.md): list a session's checkpoints and revert a turn or all of
 * them. The harness keeps the copies next to the session transcript; reverts go through the session's sandboxed
 * environment, so they can only touch the project folder. Only the session's owner (or an admin) may revert.
 */
import { relative, isAbsolute } from 'node:path';
import {
  CheckpointError, type CheckpointStore, type CheckpointTurnInfo, type RevertReport,
} from '@moonpie/harness';
import {
  CHECKPOINT_ROUTES, CheckpointRevertSchema, type AgentCheckpointList, type AgentCheckpointTurn, type AgentRevertReport, type Scope,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ApiError, badRequest, notFound } from '../http/errors.js';
import type { ProfileSelector, RouteContext, RouteDef } from '../http/registry.js';
import type { SessionManager } from './sessions.js';
import type { SessionRow } from './store.js';

export interface CheckpointRouteDeps {
  sessions: SessionManager;
  /** A session the principal may see; with `control`, one it may drive. */
  sessionFor(principal: Principal, id: string, control?: boolean): SessionRow;
  audit(rc: RouteContext, action: string, target: string, detail?: Record<string, unknown>): void;
}

/** A path as the API shows it: relative to the project folder. */
export function projectPath(projectDir: string, path: string): string {
  const rel = relative(projectDir, path);
  return rel === '' ? '.' : rel.startsWith('..') || isAbsolute(rel) ? path : rel.split('\\').join('/');
}

export function turnToApi(projectDir: string, turn: CheckpointTurnInfo): AgentCheckpointTurn {
  return {
    id: turn.id,
    started_at: new Date(turn.startedAt).toISOString(),
    prompt: turn.prompt,
    files: turn.files.map((f) => ({ path: projectPath(projectDir, f.path), created: f.created, revertible: f.revertible, ...(f.skipped ? { skipped: f.skipped } : {}) })),
    reverted: turn.reverted,
    reverted_at: turn.revertedAt ? new Date(turn.revertedAt).toISOString() : null,
    pruned: turn.pruned,
  };
}

export function reportToApi(projectDir: string, report: RevertReport): AgentRevertReport {
  const p = (path: string) => projectPath(projectDir, path);
  return {
    ok: report.ok,
    refused: report.refused,
    turn_ids: report.turnIds,
    restored: report.restored.map(p),
    deleted: report.deleted.map(p),
    conflicts: report.conflicts.map((c) => ({ ...c, path: p(c.path) })),
    skipped: report.skipped.map((s) => ({ ...s, path: p(s.path) })),
    failed: report.failed.map((f) => ({ ...f, path: p(f.path) })),
  };
}

function checkpointError(error: unknown): never {
  if (error instanceof CheckpointError) {
    if (error.code === 'not_found') throw notFound(error.message);
    if (error.code === 'invalid') throw badRequest(error.message, 'turn_id');
    throw new ApiError(409, 'conflict', error.message);
  }
  throw error;
}

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
  return rc.principal;
}

function storeOf(deps: CheckpointRouteDeps, row: SessionRow): CheckpointStore {
  const store = deps.sessions.checkpointStore(row);
  if (!store) throw new ApiError(409, 'conflict', 'an incognito session keeps no copies of files, so its changes cannot be reverted');
  return store;
}

export function checkpointRoutes(deps: CheckpointRouteDeps, profiles: readonly ProfileSelector[]): RouteDef[] {
  const auth = { scope: 'agents' as Scope };
  const id = (rc: RouteContext): string => ((rc.req.params ?? {}) as Record<string, string>).id ?? '';
  return [
    {
      method: 'GET', path: CHECKPOINT_ROUTES.agentSessionCheckpoints, profiles, auth,
      handler: async (rc): Promise<AgentCheckpointList> => {
        const row = deps.sessionFor(principalOf(rc), id(rc));
        const store = deps.sessions.checkpointStore(row);
        if (!store) return { enabled: false, turns: [] };
        const dir = deps.sessions.projectDir(row);
        return { enabled: true, turns: (await store.list()).map((t) => turnToApi(dir, t)) };
      },
    },
    {
      method: 'POST', path: CHECKPOINT_ROUTES.agentSessionCheckpointRevert, profiles, auth,
      handler: async (rc): Promise<AgentRevertReport> => {
        const row = deps.sessionFor(principalOf(rc), id(rc), true);
        const parsed = CheckpointRevertSchema.safeParse(rc.req.body ?? {});
        if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'invalid request', parsed.error.issues[0]?.path.join('.') || undefined);
        const body = parsed.data;
        const store = storeOf(deps, row);
        const report = await deps.sessions
          .withIdleEnvironment(row, (env) => store.revert(env, body.turn_id ? { turnId: body.turn_id } : { all: true }, { skipConflicts: body.skip_conflicts === true }))
          .catch(checkpointError);
        deps.audit(rc, 'session.revert', row.id, {
          project: row.project_id,
          turns: report.turnIds,
          restored: report.restored.length,
          deleted: report.deleted.length,
          refused: report.refused,
        });
        return reportToApi(deps.sessions.projectDir(row), report);
      },
    },
  ];
}
