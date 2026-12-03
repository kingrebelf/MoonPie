/** Undo for the agent's file edits (docs/AGENT-UNDO.md): which turn a card or an agent block can revert. */
import type { AgentBlock, ToolItem } from './reduce';

const FILE_TOOLS = new Set(['write', 'edit', 'multi_edit']);
const TURN_ID = /^cp_[a-z0-9]{6,40}$/;

/** The undo turn of a finished file tool call, or null. */
export function checkpointOfTool(tool: Pick<ToolItem, 'name' | 'status' | 'checkpoint'>): string | null {
  if (!FILE_TOOLS.has(tool.name) || tool.status !== 'ok') return null;
  return tool.checkpoint && TURN_ID.test(tool.checkpoint) ? tool.checkpoint : null;
}

/** The undo turn of an agent block (the last file change in it), or null. */
export function checkpointOfBlock(block: Pick<AgentBlock, 'parts'>): string | null {
  let found: string | null = null;
  for (const p of block.parts) if (p.kind === 'tool') found = checkpointOfTool(p) ?? found;
  return found;
}

/** Plain words for why a file was left alone. */
export function reasonWords(reason: string): string {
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

/**
 * The checkpoint list to keep after loading it failed: only a 404 (a server without undo) hides the buttons; any
 * other failure (a network blip, a restart) keeps what was shown before, so the undo buttons do not vanish.
 */
export function checkpointsAfterError<L>(error: unknown, previous: L | null, disabled: L): L | null {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 ? disabled : previous;
}
