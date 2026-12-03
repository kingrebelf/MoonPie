import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import { describeRevert } from '@moonpie/shared';
import { api, isChannel } from '../src/shared/api';
import { checkpointOfTool, checkpointsByTurn, conflictWords } from '../src/shared/checkpoints';
import { applyEvents, emptyTranscript } from '../src/shared/transcript';
import { reportToWire, shownPath, turnToWire } from '../src/main/checkpoints';

let seq = 0;
function ev(payload: Record<string, unknown>): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
}

const answer = (id: string) => ({ kind: 'assistant' as const, id, ts: 1, text: 'Done.', thinking: '', streaming: false, interrupted: false, finishReason: 'stop', thinkingMs: null, thinkingStartedAt: null });

describe('undo for agent file edits: transcript', () => {
  it('finds the checkpoint turn of a file tool and of each finished turn', () => {
    const t = applyEvents(emptyTranscript(), [
      ev({ type: 'user_message', messageId: 'u1', text: 'edit', imageCount: 0, steered: false }),
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'edit', args: { path: 'a.txt' }, summary: 'Edit', risk: 'write' }),
      ev({ type: 'tool_call_finished', toolCallId: 'c1', name: 'edit', ok: true, output: '', imageCount: 0, durationMs: 1, outcome: 'ok', meta: { path: '/w/a.txt', checkpoint: 'cp_abc123def' } }),
      ev({ type: 'tool_call_started', toolCallId: 'c2', name: 'bash', args: { command: 'ls' }, summary: 'Run', risk: 'exec' }),
      ev({ type: 'tool_call_finished', toolCallId: 'c2', name: 'bash', ok: true, output: '', imageCount: 0, durationMs: 1, outcome: 'ok', meta: {} }),
    ]);
    const tool = t.items.find((i) => i.kind === 'tool' && i.name === 'edit')!;
    expect(tool.kind === 'tool' && checkpointOfTool(tool)).toBe('cp_abc123def');
    expect(checkpointOfTool({ name: 'edit', state: 'error', meta: { checkpoint: 'cp_abc123def' } })).toBeNull();
    expect(checkpointOfTool({ name: 'write', state: 'ok', meta: { checkpoint: '../evil' } })).toBeNull();
    expect(checkpointOfTool({ name: 'bash', state: 'ok', meta: { checkpoint: 'cp_abc123def' } })).toBeNull();

    const items = { items: [...t.items, answer('a1')] };
    expect(checkpointsByTurn(items, false).get('a1')).toBe('cp_abc123def');
    expect(checkpointsByTurn(items, true).size).toBe(0);
    // A turn that only ran commands has no button.
    const noFiles = applyEvents(emptyTranscript(), [ev({ type: 'user_message', messageId: 'u2', text: 'ls', imageCount: 0, steered: false })]);
    expect(checkpointsByTurn({ items: [...noFiles.items, answer('a2')] }, false).size).toBe(0);
  });

  it('has the IPC channels and validates them', () => {
    expect(isChannel('sessions.checkpoints')).toBe(true);
    expect(isChannel('sessions.revertCheckpoint')).toBe(true);
    const schema = api['sessions.revertCheckpoint'].schema;
    expect(schema.safeParse({ sessionId: 's', turnId: 'cp_abc123def' }).success).toBe(true);
    expect(schema.safeParse({ sessionId: 's', all: true, skipConflicts: true }).success).toBe(true);
    expect(schema.safeParse({ sessionId: 's' }).success).toBe(false);
    expect(schema.safeParse({ sessionId: 's', turnId: 'cp_abc123def', all: true }).success).toBe(false);
    expect(schema.safeParse({ sessionId: 's', turnId: '../../x' }).success).toBe(false);
  });
});

describe('undo for agent file edits: wire format', () => {
  it('shows paths relative to the working folder', () => {
    expect(shownPath(nodePath.posix, '/w', '/w/src/a.ts')).toBe('src/a.ts');
    expect(shownPath(nodePath.posix, '/w', '/other/b.ts')).toBe('/other/b.ts');
    expect(shownPath(nodePath.win32, 'C:\\w', 'C:\\w\\src\\a.ts')).toBe('src/a.ts');
    const turn = turnToWire(nodePath.posix, '/w', { id: 'cp_abc123def', startedAt: 0, prompt: 'p', files: [{ path: '/w/a', created: true, revertible: true }], reverted: true, revertedAt: 1000, pruned: false });
    expect(turn).toMatchObject({ started_at: '1970-01-01T00:00:00.000Z', reverted_at: '1970-01-01T00:00:01.000Z', files: [{ path: 'a', created: true }] });
    const report = reportToWire(nodePath.posix, '/w', { ok: false, refused: true, turnIds: ['cp_abc123def'], restored: [], deleted: [], conflicts: [{ path: '/w/x', reason: 'changed', detail: 'd' }], skipped: [], failed: [] });
    expect(report).toMatchObject({ refused: true, turn_ids: ['cp_abc123def'], conflicts: [{ path: 'x', reason: 'changed' }] });
  });

  it('describes a revert in plain words', () => {
    const base = { refused: false, restored: [], deleted: [], conflicts: [], skipped: [], failed: [] };
    expect(describeRevert({ ...base, restored: ['a', 'b'], deleted: ['c'] })).toBe('Restored 2 files and deleted 1 new file.');
    expect(describeRevert({ ...base, refused: true, conflicts: [{ path: 'a', reason: 'changed', detail: '' }] })).toBe('Nothing was changed: 1 file changed after the agent wrote it.');
    expect(describeRevert({ ...base, restored: ['a'], skipped: [{ path: 'b', reason: 'too_large', detail: '' }] })).toBe('Restored 1 file. 1 file left as it is.');
    expect(conflictWords('later_turn')).toContain('later turn');
  });
});
