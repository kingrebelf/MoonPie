/**
 * Undo for an agent's file edits (docs/AGENT-UNDO.md): the wire format of a session's checkpoints on the server.
 * The harness keeps a copy of each file before the agent's `write` / `edit` / `multi_edit` changes it, grouped by
 * turn (one user message and the agent's answer to it). Paths here are relative to the project folder.
 */
import { z } from 'zod';

export const CHECKPOINT_ROUTES = {
  /** GET: the turns with saved file changes, oldest first. */
  agentSessionCheckpoints: '/api/sessions/:id/checkpoints',
  /** POST {@link CheckpointRevertSchema}: revert one turn or all of them. */
  agentSessionCheckpointRevert: '/api/sessions/:id/checkpoints/revert',
} as const;

/** `cp_` followed by lower-case letters and digits (the harness's turn ids). */
export const CHECKPOINT_TURN_ID = /^cp_[a-z0-9]{6,40}$/;

export const CheckpointRevertSchema = z
  .object({
    /** The turn to revert (a tool result's `meta.checkpoint`). */
    turn_id: z.string().regex(CHECKPOINT_TURN_ID).optional(),
    /** Revert every turn not yet reverted, newest changes first. */
    all: z.literal(true).optional(),
    /** Revert the files that can be reverted and leave the ones that changed since (default: refuse the whole revert). */
    skip_conflicts: z.boolean().optional(),
  })
  .refine((b) => (b.turn_id ? !b.all : b.all === true), 'give either turn_id or all: true');
export type CheckpointRevert = z.input<typeof CheckpointRevertSchema>;

export type CheckpointSkipReason = 'too_large' | 'over_budget' | 'unreadable';
export type CheckpointConflict = 'changed' | 'deleted' | 'later_turn' | 'recreated';

export interface AgentCheckpointTurn {
  id: string;
  started_at: string;
  /** The start of the user's message. */
  prompt: string;
  files: { path: string; created: boolean; revertible: boolean; skipped?: CheckpointSkipReason }[];
  reverted: boolean;
  reverted_at: string | null;
  /** Copies dropped to stay within the size limits: the turn can no longer be reverted. */
  pruned: boolean;
}

export interface AgentCheckpointList {
  /** False for an incognito session: nothing is kept, so nothing can be reverted. */
  enabled: boolean;
  turns: AgentCheckpointTurn[];
}

export interface AgentRevertReport {
  /** Every file was handled. */
  ok: boolean;
  /** Nothing was changed because files changed since (see `conflicts`); retry with `skip_conflicts` to revert the rest. */
  refused: boolean;
  turn_ids: string[];
  restored: string[];
  deleted: string[];
  conflicts: { path: string; reason: CheckpointConflict; detail: string }[];
  skipped: { path: string; reason: CheckpointSkipReason; detail: string }[];
  failed: { path: string; detail: string }[];
}

/**
 * The agent's next message after a revert starts with a note (`[Harness note: the user reverted ...]`) followed by
 * a blank line and the user's own text. Transcript views show only the user's text.
 */
export const REVERT_NOTE_PREFIX = '[Harness note: the user reverted';

/** The user's own words of a message that may start with the revert note. */
export function stripRevertNote(text: string): string {
  if (!text.startsWith(REVERT_NOTE_PREFIX)) return text;
  const cut = text.indexOf(']\n\n');
  return cut === -1 ? text : text.slice(cut + 3);
}

/** One line for a person: what a revert did. */
export function describeRevert(report: Pick<AgentRevertReport, 'refused' | 'restored' | 'deleted' | 'conflicts' | 'skipped' | 'failed'>): string {
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (report.refused) {
    return `Nothing was changed: ${plural(report.conflicts.length, 'file')} changed after the agent wrote ${report.conflicts.length === 1 ? 'it' : 'them'}.`;
  }
  const parts: string[] = [];
  if (report.restored.length) parts.push(`restored ${plural(report.restored.length, 'file')}`);
  if (report.deleted.length) parts.push(`deleted ${plural(report.deleted.length, 'new file')}`);
  if (parts.length === 0) parts.push('no files needed changing');
  const left = report.conflicts.length + report.skipped.length + report.failed.length;
  const text = parts.join(' and ');
  return `${text[0]!.toUpperCase()}${text.slice(1)}.${left ? ` ${plural(left, 'file')} left as ${left === 1 ? 'it is' : 'they are'}.` : ''}`;
}
