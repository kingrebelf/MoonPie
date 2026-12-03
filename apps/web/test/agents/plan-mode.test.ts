import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from 'vitest';
import { PERMISSION_MODES, formatPlanAnswer, parsePlanAnswer, type AgentHarnessEvent, type AgentQuestion, type AgentStreamEvent } from '../../src/api';
import { applyEvents, emptyTranscript, type ToolItem, type Transcript } from '../../src/pages/agents/lib/reduce';
import { PlanApprovalCard, PlanToolBody, isPlanQuestion, planModes } from '../../src/pages/agents/PlanCard';
import { PERMISSION_META, allowedModes } from '../../src/pages/agents/shared';

let seq = 0;
function agent(type: string, fields: Record<string, unknown> = {}): AgentStreamEvent {
  const n = ++seq;
  const event = { type, id: `evt_${n}`, seq: n, ts: 1_795_000_000_000 + n, agentId: 'agt_root', rootAgentId: 'agt_root', sessionId: 'ses_x', ...fields } as AgentHarnessEvent;
  return { kind: 'agent', seq: n, time: event.ts, session_id: 'ses_x', event };
}
const tool = (t: Transcript): ToolItem => t.items.find((i): i is ToolItem => i.kind === 'tool') as ToolItem;

const PLAN = '## Plan\n\n1. Edit `src/a.ts`\n2. Run the tests';
const question: AgentQuestion = { id: 'ask_1', session_id: 'ses_x', tool_call_id: 'call_1', question: PLAN, options: [], allow_multiple: false, created_at: 1, kind: 'plan' };

describe('plan mode in the web app', () => {
  test('plan is a selectable mode with a label and icon, and always allowed', () => {
    expect(PERMISSION_MODES).toContain('plan');
    expect(PERMISSION_META.plan.label).toBe('Plan first');
    expect(allowedModes('ask')).toEqual(['plan', 'ask']);
  });

  test('approval only offers modes within the cap', () => {
    expect(planModes(undefined)).toEqual(['auto', 'ask']);
    expect(planModes('auto')).toEqual(['auto', 'ask']);
    expect(planModes('ask')).toEqual(['ask']);
    expect(planModes('plan')).toEqual([]);
  });

  test('the approval card shows the plan and its controls', () => {
    expect(isPlanQuestion(question)).toBe(true);
    expect(isPlanQuestion({ kind: undefined })).toBe(false);
    const html = renderToStaticMarkup(createElement(PlanApprovalCard, { question, busy: false, canAnswer: true, onAnswer: () => {}, maxMode: 'auto' }));
    expect(html).toContain('The plan is ready');
    expect(html).toContain('2 steps');
    expect(html).toContain('Approve and run');
    expect(html).toContain('Edit plan');
    expect(html).toContain('Ask for changes');
    const capped = renderToStaticMarkup(createElement(PlanApprovalCard, { question, busy: false, canAnswer: true, onAnswer: () => {}, maxMode: 'ask' }));
    expect(capped).not.toContain('Approve and run<');
    expect(capped).toContain('Approve, ask before changes');
    const readOnly = renderToStaticMarkup(createElement(PlanApprovalCard, { question, busy: false, canAnswer: false, onAnswer: () => {} }));
    expect(readOnly).toContain('Only the person who started this session can approve the plan.');
  });

  test('the exit_plan tool card follows the ask_user events and shows the verdict', () => {
    const started = agent('tool_call_started', { toolCallId: 'call_1', name: 'exit_plan', args: { plan: PLAN }, summary: 'Present plan: Plan', risk: 'read' });
    const asked = agent('ask_user', { requestId: 'ask_1', toolCallId: 'call_1', question: PLAN, options: [], allowMultiple: false, kind: 'plan' });
    let t = applyEvents(emptyTranscript(), [started, asked]);
    expect(tool(t).status).toBe('awaiting');
    const answer = formatPlanAnswer({ decision: 'approve', mode: 'auto', editedPlan: null });
    t = applyEvents(t, [agent('ask_user_resolved', { requestId: 'ask_1', toolCallId: 'call_1', answer, cancelled: false })]);
    const q = tool(t).question!;
    expect(parsePlanAnswer(q.answer ?? '')).toEqual({ decision: 'approve', mode: 'auto', editedPlan: null });
    const html = renderToStaticMarkup(createElement(PlanToolBody, { plan: q.question, answer: q.answer, cancelled: q.cancelled, output: null }));
    expect(html).toContain('Approved to run in Auto mode');
    const revised = renderToStaticMarkup(createElement(PlanToolBody, { plan: PLAN, answer: formatPlanAnswer({ decision: 'revise', feedback: 'add tests' }), cancelled: false, output: null }));
    expect(revised).toContain('You asked for changes: add tests');
  });
});
