/** Undo for an agent's file edits (`/api/sessions/{id}/checkpoints*`, docs/AGENT-UNDO.md). */
import { CHECKPOINT_ROUTES, type AgentCheckpointList, type AgentRevertReport, type CheckpointRevert } from '@moonpie/shared';
import { get, path, post } from './core';
import type { CallOptions } from './core';

export const checkpoints = {
  /** The turns of a session whose file changes are kept, oldest first. `enabled` is false for incognito sessions. */
  list: (id: string, o?: CallOptions) => get<AgentCheckpointList>(path(CHECKPOINT_ROUTES.agentSessionCheckpoints, { id }), o),
  /** Revert one turn (`turn_id`) or all of them (`all: true`). A file changed since makes it refuse unless `skip_conflicts`. */
  revert: (id: string, body: CheckpointRevert) => post<AgentRevertReport>(path(CHECKPOINT_ROUTES.agentSessionCheckpointRevert, { id }), body),
};
