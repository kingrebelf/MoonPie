import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent } from '@moonpie/harness';
import { formatPlanAnswer } from '@moonpie/shared';
import { PermissionModeSchema } from '../src/shared/api';
import { activityLine, applyEvents, emptyTranscript, type ToolItem, type Transcript } from '../src/shared/transcript';
import { PERMISSION_MODES } from '../src/shared/types';
import { PlanCard } from '../src/renderer/screens/sessions/PlanCard';

let seq = 0;
function ev(payload: Record<string, unknown>): HarnessEvent {
  seq++;
  return { id: `e${seq}`, seq, ts: 1000 + seq * 100, agentId: 'root', rootAgentId: 'root', ...payload } as unknown as HarnessEvent;
}
const tool = (t: Transcript, id: string) => t.items.find((i) => i.kind === 'tool' && i.id === id) as ToolItem;
const PLAN = '# Plan\n1. Edit a.ts\n2. Run the tests';

describe('plan mode in the desktop app', () => {
  it('offers plan as a mode', () => {
    expect(PermissionModeSchema.parse('plan')).toBe('plan');
    expect(PERMISSION_MODES[0]).toMatchObject({ id: 'plan', label: 'Plan first' });
  });

  it('tracks the plan question, the approval and the mode change in the transcript', () => {
    let t = applyEvents(emptyTranscript(), [
      ev({ type: 'permission_mode_changed', mode: 'plan' }),
      ev({ type: 'status_changed', status: 'waiting_user', previous: 'running_tools' }),
      ev({ type: 'tool_call_started', toolCallId: 'c1', name: 'exit_plan', args: { plan: PLAN }, summary: 'Present plan: Plan', risk: 'read' }),
      ev({ type: 'ask_user', requestId: 'q1', toolCallId: 'c1', question: PLAN, options: [], allowMultiple: false, kind: 'plan' }),
    ]);
    expect(t.pendingQuestion).toMatchObject({ requestId: 'q1', kind: 'plan' });
    expect(tool(t, 'c1').question?.kind).toBe('plan');
    expect(activityLine(t)).toBe('A plan is waiting for your approval');
    t = applyEvents(t, [
      ev({ type: 'ask_user_resolved', requestId: 'q1', toolCallId: 'c1', answer: formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: null }), cancelled: false }),
      ev({ type: 'permission_mode_changed', mode: 'auto' }),
    ]);
    expect(t.pendingQuestion).toBeNull();
    expect(t.mode).toBe('auto');
    expect(t.items.some((i) => i.kind === 'notice' && i.title === 'Permission mode: Auto')).toBe(true);
  });

  it('renders the approval card and the answered state', () => {
    const view = { requestId: 'q1', question: PLAN, options: [], allowMultiple: false, kind: 'plan' as const, answer: null, cancelled: false, answered: false };
    const open = renderToStaticMarkup(createElement(PlanCard, { view, onAnswer: () => {} }));
    expect(open).toContain('The plan is ready');
    expect(open).toContain('2 steps');
    expect(open).toContain('Approve and run');
    expect(open).toContain('Approve, ask before changes');
    const done = renderToStaticMarkup(createElement(PlanCard, { view: { ...view, answered: true, answer: formatPlanAnswer({ decision: 'approve', mode: 'ask', editedPlan: '1. Only a.ts' }) }, onAnswer: () => {} }));
    expect(done).toContain('Approved to run in Ask mode, with your edits.');
    expect(done).toContain('Only a.ts');
    const readOnly = renderToStaticMarkup(createElement(PlanCard, { view, readOnly: true, onAnswer: () => {} }));
    expect(readOnly).not.toContain('Approve and run');
  });
});
