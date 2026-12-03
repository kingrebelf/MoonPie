/**
 * Plan mode answers (docs/PLAN-MODE.md). In plan mode the agent ends with the `exit_plan` tool, which reaches the
 * client as an ordinary pending question with `kind: "plan"` (`AgentQuestion`, or the harness `ask_user` event on the
 * desktop). The client answers it through the ordinary question endpoint with the string `formatPlanAnswer` builds.
 *
 * Format: the first line is a token, the rest (after the first newline) is an optional body.
 * - `approve:auto` / `approve:ask` — run the plan in that mode; a body is the plan as the user edited it.
 * - `revise` — stay in plan mode; the body is what the user wants changed.
 * An empty or cancelled answer leaves the plan unapproved. Same format as `packages/harness/src/plan/protocol.ts`
 * (a harness test keeps the two in step).
 */

export const PLAN_EXECUTION_MODES = ['auto', 'ask'] as const;
export type PlanExecutionMode = (typeof PLAN_EXECUTION_MODES)[number];

/** Option labels sent with the plan (what a plain question UI or the CLI shows). */
export const PLAN_OPTIONS = ['Approve and run (auto)', 'Approve and run (ask before changes)', 'Keep planning'] as const;

export type PlanDecision =
  | { decision: 'approve'; mode: PlanExecutionMode; editedPlan: string | null }
  | { decision: 'revise'; feedback: string }
  | { decision: 'dismissed' };

/** Longest plan `exit_plan` accepts. */
export const MAX_PLAN_CHARS = 16_000;

export function formatPlanAnswer(decision: PlanDecision): string {
  switch (decision.decision) {
    case 'approve':
      return `approve:${decision.mode}${decision.editedPlan?.trim() ? `\n${decision.editedPlan.trim()}` : ''}`;
    case 'revise':
      return `revise${decision.feedback.trim() ? `\n${decision.feedback.trim()}` : ''}`;
    case 'dismissed':
      return '';
  }
}

export function parsePlanAnswer(answer: string | string[], cancelled = false): PlanDecision {
  if (cancelled) return { decision: 'dismissed' };
  const raw = (Array.isArray(answer) ? answer.join('\n') : answer).replace(/\r\n/g, '\n');
  if (!raw.trim()) return { decision: 'dismissed' };
  const nl = raw.indexOf('\n');
  const head = (nl === -1 ? raw : raw.slice(0, nl)).trim();
  const body = nl === -1 ? '' : raw.slice(nl + 1).trim();
  const token = head.toLowerCase();
  if (token === 'approve:auto' || token === 'approve' || head === PLAN_OPTIONS[0]) return { decision: 'approve', mode: 'auto', editedPlan: body || null };
  if (token === 'approve:ask' || head === PLAN_OPTIONS[1]) return { decision: 'approve', mode: 'ask', editedPlan: body || null };
  if (token === 'revise' || head === PLAN_OPTIONS[2]) return { decision: 'revise', feedback: body };
  return { decision: 'revise', feedback: raw.trim() };
}

/** Plain-English labels for the permission modes, for pickers. */
export const PERMISSION_MODE_LABELS: Record<'plan' | 'ask' | 'auto' | 'bypass', { label: string; hint: string }> = {
  plan: { label: 'Plan first', hint: 'Looks around without changing anything, then shows you a plan to approve.' },
  ask: { label: 'Ask', hint: 'Asks before every edit and command.' },
  auto: { label: 'Auto', hint: 'Edits inside the project and runs safe commands without asking.' },
  bypass: { label: 'Bypass', hint: 'Never asks. Only for trusted, throw-away work.' },
};
