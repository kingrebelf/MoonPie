import { describe, expect, test } from 'vitest';
import { CheckpointRevertSchema, describeRevert, type AgentHarnessEvent, type AgentStreamEvent } from '@moonpie/shared';
import { applyEvents, emptyTranscript, groupItems, type AgentBlock, type ToolItem } from '../../src/pages/agents/lib/reduce';
import { checkpointOfBlock, checkpointOfTool, reasonWords } from '../../src/pages/agents/lib/checkpoints';

let seq = 0;
function agent(type: string, fields: Record<string, unknown> = {}): AgentStreamEvent {
  const n = ++seq;
  const event = { type, id: `evt_${n}`, seq: n, ts: 1_795_000_000_000 + n, agentId: 'agt_root', rootAgentId: 'agt_root', sessionId: 'ses_x', ...fields } as AgentHarnessEvent;
  return { kind: 'agent', seq: n, time: event.ts, session_id: 'ses_x', event };
}

describe('undo for agent file edits (web)', () => {
  test('a file tool card carries the turn id of its checkpoint, and the agent block offers it', () => {
    const t = applyEvents(emptyTranscript(), [
      agent('user_message', { messageId: 'u1', text: 'edit a', imageCount: 0, steered: false }),
      agent('tool_call_started', { toolCallId: 'c1', name: 'edit', args: { path: 'a.txt' }, summary: 'Edit a.txt', risk: 'write' }),
      agent('tool_call_finished', { toolCallId: 'c1', name: 'edit', ok: true, output: 'Edited', imageCount: 0, durationMs: 5, outcome: 'ok', meta: { path: '/p/a.txt', diff: '', checkpoint: 'cp_abc123def' } }),
      agent('tool_call_started', { toolCallId: 'c2', name: 'bash', args: { command: 'ls' }, summary: 'ls', risk: 'exec' }),
      agent('tool_call_finished', { toolCallId: 'c2', name: 'bash', ok: true, output: '', imageCount: 0, durationMs: 5, outcome: 'ok', meta: { checkpoint: 'cp_zzzzzzzzz' } }),
    ]);
    const tools = t.items.filter((i): i is ToolItem => i.kind === 'tool');
    expect(tools[0]!.checkpoint).toBe('cp_abc123def');
    expect(checkpointOfTool(tools[0]!)).toBe('cp_abc123def');
    // Only file tools count, and only finished ones with a valid id.
    expect(checkpointOfTool(tools[1]!)).toBeNull();
    expect(checkpointOfTool({ name: 'write', status: 'error', checkpoint: 'cp_abc123def' })).toBeNull();
    expect(checkpointOfTool({ name: 'write', status: 'ok', checkpoint: '../../etc' })).toBeNull();
    const block = groupItems(t.items).find((b): b is AgentBlock => b.kind === 'agent')!;
    expect(checkpointOfBlock(block)).toBe('cp_abc123def');
    expect(reasonWords('changed')).toContain('changed since');
  });

  test('the revert request needs a turn or all, never both', () => {
    expect(CheckpointRevertSchema.safeParse({ turn_id: 'cp_abc123def' }).success).toBe(true);
    expect(CheckpointRevertSchema.safeParse({ all: true, skip_conflicts: true }).success).toBe(true);
    expect(CheckpointRevertSchema.safeParse({}).success).toBe(false);
    expect(CheckpointRevertSchema.safeParse({ turn_id: 'cp_abc123def', all: true }).success).toBe(false);
    expect(CheckpointRevertSchema.safeParse({ turn_id: 'x/../y' }).success).toBe(false);
    expect(describeRevert({ refused: false, restored: ['a'], deleted: [], conflicts: [], skipped: [], failed: [] })).toBe('Restored 1 file.');
  });
});
