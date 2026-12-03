import type { PermissionMode } from '../types.js';

/**
 * Plan mode (docs/PLAN-MODE.md): the agent may only look around, then presents a plan with the `exit_plan` tool. The
 * plan travels to the user as an `ask_user` request with `kind: "plan"`; the answer is a plain string so every host
 * (web, desktop, CLI, chat channels) can send it through the ordinary question channel.
 *
 * Answer format: the first line is a token, the rest (after the first newline) is an optional body.
 * - `approve:auto` / `approve:ask` — run the plan in that mode. A body is the plan as the user edited it.
 * - `revise` — stay in plan mode. The body is what the user wants changed.
 * Anything else is read leniently: the option labels below (what a CLI user picks), or free text as revise feedback.
 *
 * `packages/shared/src/plan-mode.ts` holds the same format for the web app and the desktop renderer; a test keeps
 * them in step.
 */

/** Modes a plan may be approved into. */
export const PLAN_EXECUTION_MODES = ['auto', 'ask'] as const;
export type PlanExecutionMode = (typeof PLAN_EXECUTION_MODES)[number];

/** Options shown with the plan, in the order of the decisions below. */
export const PLAN_OPTIONS = ['Approve and run (auto)', 'Approve and run (ask before changes)', 'Keep planning'] as const;

export type PlanDecision =
  | { decision: 'approve'; mode: PlanExecutionMode; editedPlan: string | null }
  | { decision: 'revise'; feedback: string }
  | { decision: 'dismissed' };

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

/** Order of modes from most to least restrictive (plan first). */
const RANK: Record<PermissionMode, number> = { plan: -1, ask: 0, auto: 1, bypass: 2 };

/** The approved mode, lowered to `max` when the host caps it (a `plan` cap keeps the session in plan mode). */
export function clampMode(mode: PlanExecutionMode, max: PermissionMode | undefined): PermissionMode {
  if (!max || RANK[mode] <= RANK[max]) return mode;
  return max;
}
