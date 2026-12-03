/**
 * Undo for the agent's file edits (docs/AGENT-UNDO.md), renderer side: which turn of a transcript a tool card or a
 * "Files" row can revert. The harness puts the turn id in a file tool's result (`meta.checkpoint`).
 */
import type { Transcript, ToolItem } from './transcript';

const FILE_TOOLS = new Set(['write', 'edit', 'multi_edit']);

/** The checkpoint turn of a finished file tool call, or null. */
export function checkpointOfTool(tool: Pick<ToolItem, 'name' | 'state' | 'meta'>): string | null {
  if (!FILE_TOOLS.has(tool.name) || tool.state !== 'ok') return null;
  const id = tool.meta?.checkpoint;
  return typeof id === 'string' && /^cp_[a-z0-9]{6,40}$/.test(id) ? id : null;
}

/**
 * For each finished turn that changed files, the id of its final assistant message -> its checkpoint turn id (where
 * the "Files" row and its "Revert this turn" button go). The turn still running has none yet.
 */
export function checkpointsByTurn(t: Pick<Transcript, 'items'>, busy: boolean): Map<string, string> {
  const result = new Map<string, string>();
  let turn: string | null = null;
  let lastAssistant: string | null = null;
  const flush = () => {
    if (lastAssistant && turn) result.set(lastAssistant, turn);
    turn = null;
    lastAssistant = null;
  };
  for (const item of t.items) {
    if (item.kind === 'user') {
      // A message sent while the agent worked belongs to the same run (and the same checkpoint turn).
      if (!item.steered) flush();
    } else if (item.kind === 'tool') turn = checkpointOfTool(item) ?? turn;
    else if (item.kind === 'assistant' && item.text && !item.streaming) lastAssistant = item.id;
  }
  if (!busy) flush();
  return result;
}

/** Plain words for why a file was left alone. */
export function conflictWords(reason: string): string {
  switch (reason) {
    case 'changed':
      return 'changed since the agent wrote it';
    case 'deleted':
      return 'deleted since the agent wrote it';
    case 'later_turn':
      return 'a later turn changed it too: revert that one first';
    case 'recreated':
      return 'it exists again since';
    case 'too_large':
      return 'too large to keep a copy of';
    case 'over_budget':
      return 'no room was left for a copy';
    case 'unreadable':
      return 'could not be read before the change';
    default:
      return reason;
  }
}
