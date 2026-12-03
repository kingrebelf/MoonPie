import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/api';
import type { AgentPermissionRequest, AgentQuestion } from '../../src/api';
import { permissionRisk, waitingBar, waitingItems } from '../../src/pages/agents/lib/waiting';
import { isFatalStreamError } from '../../src/pages/agents/useLiveSession';

// UI-06 / UI-07: the "Waiting for you" bar.
const perm = (over: Partial<AgentPermissionRequest> = {}): AgentPermissionRequest => ({
  id: 'p1', session_id: 's1', tool_call_id: 't1', tool: 'bash', args: {}, summary: 'rm -rf build', risk: 'exec', dangerous: false, created_at: 1, ...over,
} as AgentPermissionRequest);
const question = (over: Partial<AgentQuestion> = {}): AgentQuestion => ({ id: 'q1', session_id: 's1', tool_call_id: 't2', question: 'Which branch?\nmore', options: [], allow_multiple: false, created_at: 2, ...over });

describe('waiting for you', () => {
  it('lists permissions first, then questions and plans', () => {
    const items = waitingItems([perm()], [question(), question({ id: 'q2', kind: 'plan', question: '1. do it' })]);
    expect(items.map((i) => [i.kind, i.id])).toEqual([['permission', 'p1'], ['question', 'q1'], ['plan', 'q2']]);
    expect(items[1]?.summary).toBe('Which branch?');
  });

  it('shows the bar on a worker tab although the card would be "seen" (it is not mounted there)', () => {
    const items = waitingItems([perm()], []);
    expect(waitingBar(items, false, new Set(['p1']))?.item.id).toBe('p1');
    expect(waitingBar(items, true, new Set(['p1']))).toBeNull();
  });

  it('shows a question whose card is scrolled away', () => {
    const items = waitingItems([], [question()]);
    const bar = waitingBar(items, true, new Set());
    expect(bar).toMatchObject({ item: { kind: 'question', id: 'q1' }, quick: false, more: 0 });
    expect(waitingBar([], false, new Set())).toBeNull();
  });

  it('offers Allow/Deny in the bar only for a low-risk request that is not on the danger list', () => {
    expect(waitingBar(waitingItems([perm({ risk: 'read' })], []), false, new Set())?.quick).toBe(true);
    expect(waitingBar(waitingItems([perm({ risk: 'read', dangerous: true })], []), false, new Set())?.quick).toBe(false);
    expect(waitingBar(waitingItems([perm({ risk: 'exec' })], []), false, new Set())?.quick).toBe(false);
    expect(permissionRisk(perm({ tool: 'schedule_task', risk: 'read' }))).toEqual({ level: 'medium', label: 'Runs later by itself' });
    expect(permissionRisk(perm({ risk: 'write', dangerous: true })).level).toBe('high');
  });
});

describe('a dead session stream (UI-19)', () => {
  it('404, 403 and 401 end it; a dropped connection or a 5xx is retried', () => {
    const err = (status: number) => new ApiError({ status, code: 'x', message: 'x' });
    expect([404, 403, 401].map((s) => isFatalStreamError(err(s)))).toEqual([true, true, true]);
    expect(isFatalStreamError(err(503))).toBe(false);
    expect(isFatalStreamError(new TypeError('network'))).toBe(false);
  });
});
