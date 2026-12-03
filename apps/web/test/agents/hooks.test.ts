import { describe, expect, test } from 'vitest';
import { HOOK_EXAMPLES, ProjectHooksUpdateSchema, normalizeHooks } from '@moonpie/shared';
import { hookNotice } from '../../src/pages/agents/lib/reduce';

const ev = (p: Record<string, unknown>) => ({ id: 'e1', type: 'hook_finished', name: 'Tests', command: 'npm test', exitCode: 0, timedOut: false, blocked: false, durationMs: 900, output: '', ...p });

describe('hook notices', () => {
  test('leaves out quiet tool hooks, shows blocks and failures', () => {
    expect(hookNotice(ev({ hookEvent: 'post_tool', tool: 'edit' }), 1)).toBeNull();
    expect(hookNotice(ev({ hookEvent: 'pre_tool', tool: 'write', name: 'Guard', blocked: true, exitCode: 2, output: 'no' }), 1)).toMatchObject({ tone: 'warn', title: 'Hook "Guard" stopped write', icon: 'hook' });
    expect(hookNotice(ev({ hookEvent: 'post_tool', tool: 'edit', exitCode: 1, output: 'lint error' }), 1)).toMatchObject({ tone: 'warn', title: 'Hook "Tests" failed after edit', text: 'lint error\nexit code 1' });
    expect(hookNotice(ev({ hookEvent: 'run_end', timedOut: true, exitCode: null }), 1)?.title).toBe('Hook "Tests" timed out at the end');
    expect(hookNotice(ev({ hookEvent: 'session_start', skipped: 'Blocked by rule.' }), 1)).toMatchObject({ tone: 'info', title: 'Hook "Tests" skipped', text: 'Blocked by rule.' });
    expect(hookNotice(ev({ hookEvent: 'run_end' }), 1)?.title).toBe('Hook "Tests" ran at the end');
  });

  test('the examples offered in the dialog are valid project hooks', () => {
    expect(normalizeHooks(HOOK_EXAMPLES.map((e) => e.hook)).errors).toEqual([]);
    expect(ProjectHooksUpdateSchema.safeParse({ hooks: HOOK_EXAMPLES.map((e) => e.hook) }).success).toBe(true);
    expect(ProjectHooksUpdateSchema.safeParse({ hooks: [{ event: 'run_end', command: ' ' }] }).success).toBe(false);
  });
});
