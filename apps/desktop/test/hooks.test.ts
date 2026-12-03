import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import { HooksService, parseHooksFile } from '../src/main/hooks';
import { api } from '../src/shared/api';
import { describeWorkspaceKey, hooksFor } from '../src/shared/hooks';
import { applyEvents, emptyTranscript, type NoticeItem } from '../src/shared/transcript';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

let seq = 0;
function ev(payload: Record<string, unknown>): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
}
const hookEv = (p: Record<string, unknown>) => ev({ type: 'hook_finished', name: 'Tests', command: 'npm test', exitCode: 0, timedOut: false, blocked: false, durationMs: 1200, output: '', ...p });

describe('hooks file', () => {
  it('drops broken hooks and keeps the rest', () => {
    const { data, errors } = parseHooksFile({
      global: [{ event: 'run_end', command: 'npm test' }, { event: 'bogus', command: 'x' }],
      workspaces: { 'local:/w': [{ event: 'post_tool', matcher: 'edit', command: 'prettier' }], 'local:/empty': [], '': [{ event: 'run_end', command: 'x' }] },
    });
    expect(data.global).toHaveLength(1);
    expect(Object.keys(data.workspaces)).toEqual(['local:/w']);
    expect(errors).toHaveLength(1);
    expect(parseHooksFile(null).data).toEqual({ version: 1, global: [], workspaces: {} });
    expect(parseHooksFile([1, 2]).data.global).toEqual([]);
  });

  it('gives an agent the global hooks then the workspace ones, without disabled ones', () => {
    const state = {
      global: [{ event: 'session_start' as const, command: 'a' }, { event: 'run_end' as const, command: 'off', enabled: false }],
      workspaces: { 'local:/w': [{ event: 'run_end' as const, command: 'b' }] },
    };
    expect(hooksFor(state, 'local:/w').map((h) => h.command)).toEqual(['a', 'b']);
    expect(hooksFor(state, 'local:/other').map((h) => h.command)).toEqual(['a']);
    expect(describeWorkspaceKey('local:/home/x/app')).toBe('/home/x/app');
    expect(describeWorkspaceKey('ssh:h1:/srv')).toBe('/srv (SSH)');
  });

  it('saves per scope and reads back from disk', async () => {
    const dir = await fs.mkdtemp(nodePath.join(os.tmpdir(), 'mp-hooks-'));
    dirs.push(dir);
    const ctx = { paths: { harness: dir } as never, log: () => {} };
    const a = new HooksService(ctx);
    await a.set('global', [{ event: 'run_end', command: '  npm test  ', name: ' Tests ' }]);
    await a.set('local:/w', [{ event: 'pre_tool', matcher: 'bash', command: 'exit 0' }]);
    const b = new HooksService(ctx);
    await b.load();
    const state = await b.get();
    expect(state.global).toEqual([{ event: 'run_end', command: 'npm test', name: 'Tests' }]);
    expect(b.forEnv({ kind: 'local', cwd: '/w' })).toHaveLength(2);
    await b.set('local:/w', []);
    expect((await b.get()).workspaces).toEqual({});
  });

  it('validates hooks sent over IPC', () => {
    expect(() => api['hooks.set'].schema.parse({ scope: 'global', hooks: [{ event: 'run_end', command: '' }] })).toThrow();
    expect(() => api['hooks.set'].schema.parse({ scope: 'global', hooks: [{ event: 'run_end', command: 'x', timeoutSec: 5000 }] })).toThrow();
    expect(api['hooks.set'].schema.parse({ scope: 'global', hooks: [{ event: 'run_end', command: 'x' }] }).hooks).toHaveLength(1);
  });
});

describe('hook notices in the transcript', () => {
  it('shows blocks, failures and end-of-run results, but not quiet tool hooks', () => {
    const t = applyEvents(emptyTranscript(), [
      hookEv({ hookEvent: 'post_tool', tool: 'edit', name: 'Prettier' }),
      hookEv({ hookEvent: 'pre_tool', tool: 'write', name: 'Guard', blocked: true, exitCode: 2, output: 'no lock files' }),
      hookEv({ hookEvent: 'run_end', exitCode: 1, output: 'line1\nFAIL 2 tests' }),
      hookEv({ hookEvent: 'session_start', name: 'Git', skipped: 'Blocked by rule bash(git:*).' }),
      hookEv({ hookEvent: 'run_end' }),
    ]);
    const notices = t.items.filter((i): i is NoticeItem => i.kind === 'notice');
    expect(notices.map((n) => [n.icon, n.tone, n.title])).toEqual([
      ['hook', 'warn', 'Hook "Guard" stopped write'],
      ['hook', 'warn', 'Hook "Tests" failed at the end'],
      ['hook', 'neutral', 'Hook "Git" skipped'],
      ['hook', 'info', 'Hook "Tests" ran at the end'],
    ]);
    expect(notices[1]!.detail).toContain('FAIL 2 tests');
    expect(notices[1]!.detail).toContain('exit code 1');
    expect(notices[2]!.detail).toBe('Blocked by rule bash(git:*).');
  });
});
