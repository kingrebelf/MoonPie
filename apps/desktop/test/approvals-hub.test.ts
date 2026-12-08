import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApprovalsHub } from '../src/main/approvals';
import type { Approval, PermissionRequest } from '../src/shared/types';

function hub() {
  const logs = mkdtempSync(nodePath.join(tmpdir(), 'mp-approvals-'));
  const emitted: unknown[] = [];
  const ctx = { paths: { logs }, emit: (e: unknown) => emitted.push(e), log: () => {} };
  return { hub: new ApprovalsHub(ctx as never), emitted };
}

function approval(key: string): Approval {
  const request: PermissionRequest = { requestId: key, toolCallId: key, tool: 'bash', risk: 'exec', summary: 'Run: ls', reason: 'Needs approval', dangerous: false, suggestedRule: null, args: {} };
  return { key, source: 'session', sessionId: 's1', fleetId: null, taskId: 't1', label: 'New session · t1', envLabel: 'F:\\work', request, createdAt: Date.now() };
}

describe('approvals inbox', () => {
  it('drops a request whose agent is no longer waiting, instead of keeping it forever', async () => {
    const { hub: h } = hub();
    h.add(approval('s:s1:dead'), { workspace: 'w', mode: 'ask' }, () => false);
    expect(await h.resolve(['s:s1:dead'], { decision: 'allow_once' })).toBe(0);
    expect(h.list()).toHaveLength(0);
  });

  it('keeps a live request until the harness reports the decision', async () => {
    const { hub: h } = hub();
    h.add(approval('s:s1:live'), { workspace: 'w', mode: 'ask' }, () => true);
    expect(await h.resolve(['s:s1:live'], { decision: 'allow_once' })).toBe(1);
    expect(h.list()).toHaveLength(1);
    h.settled('s:s1:live', { decision: 'allow_once' });
    expect(h.list()).toHaveLength(0);
  });

  it('clears a request cancelled by a stopped run without logging a decision', async () => {
    const { hub: h } = hub();
    h.add(approval('s:s1:gone'), { workspace: 'w', mode: 'ask' }, () => true);
    h.settled('s:s1:gone', { decision: 'deny', cancelled: true });
    expect(h.list()).toHaveLength(0);
    expect(await h.readLog()).toHaveLength(0);
  });
});
