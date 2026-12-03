import { z } from 'zod';
import { defineTool, type ToolResult } from '../tools/types.js';
import { clip } from '../util/truncate.js';
import { PLAN_OPTIONS, parsePlanAnswer } from './protocol.js';

export const EXIT_PLAN_TOOL = 'exit_plan';
/** Longest plan the tool accepts (the question channel carries up to 20,000 characters). */
export const MAX_PLAN_CHARS = 16_000;

/**
 * `exit_plan`: the last step of plan mode. The agent hands over its plan; the user approves it (optionally edited),
 * asks for changes or dismisses it. On approval the session leaves plan mode (`ToolServices.planMode.switchTo`)
 * and the tool result tells the model to carry the plan out. Only offered to the top-level agent in plan mode.
 */
export const exitPlanTool = defineTool({
  name: EXIT_PLAN_TOOL,
  description:
    'Plan mode only. When you have finished looking around (read-only) and know what to do, present your plan to the user with this tool and wait for approval. ' +
    'Write the plan in Markdown: the goal, the files you will change and how, the commands you will run, and how you will check the result. ' +
    'If approved, the session leaves plan mode and you carry the plan out. If the user asks for changes, revise and call this tool again.',
  schema: z.object({
    plan: z.string().min(1).max(MAX_PLAN_CHARS).describe('The plan, in Markdown'),
  }),
  aliases: { content: 'plan', text: 'plan', markdown: 'plan', steps: 'plan' },
  risk: 'read',
  internal: true,
  concurrencySafe: false,
  summarize: (a) => `Present plan: ${clip(a.plan.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '') ?? 'plan', 100)}`,
  async execute(args, ctx): Promise<ToolResult> {
    const plan = args.plan.trim();
    const mode = ctx.services.planMode;
    if (!mode || !mode.active()) {
      return { isError: true, content: 'The session is not in plan mode, so there is nothing to approve. Carry on with the task.' };
    }
    const ask = ctx.services.askUser;
    if (!ask || !mode.approvalAvailable) {
      return {
        content: 'Nobody is available to approve the plan in this run, so it cannot be carried out now. Stop here: give the plan as your final answer.',
        meta: { plan, decision: 'unattended' },
      };
    }
    const res = await ask({ toolCallId: ctx.toolCallId, question: plan, options: [...PLAN_OPTIONS], allowMultiple: false, kind: 'plan', signal: ctx.signal });
    const decision = parsePlanAnswer(res.answer, !!res.cancelled);
    if (decision.decision === 'dismissed') {
      return {
        content: 'The user closed the plan without approving it. You are still in plan mode (read-only). Stop now and wait for the user\'s next message.',
        meta: { plan, decision: 'dismissed' },
      };
    }
    if (decision.decision === 'revise') {
      return {
        content: `The user wants changes before approving the plan.${decision.feedback ? `\n\nTheir feedback:\n${decision.feedback}` : ''}\n\nYou are still in plan mode (read-only). Look into anything you need, then present the revised plan with exit_plan.`,
        meta: { plan, decision: 'revise', feedback: decision.feedback },
      };
    }
    const applied = mode.switchTo(decision.mode);
    const finalPlan = decision.editedPlan ?? plan;
    const edited = decision.editedPlan !== null && decision.editedPlan !== plan;
    if (applied === 'plan') {
      return {
        content: 'The user approved the plan, but this session is not allowed to leave plan mode (its highest permission mode is plan). Stop here: give the approved plan as your final answer.',
        meta: { plan: finalPlan, decision: 'approved', mode: applied, edited },
      };
    }
    const modeText = applied === 'auto'
      ? 'auto (edits inside the workspace and safe commands run without asking)'
      : 'ask (every change and command needs the user\'s approval)';
    return {
      content:
        `The user approved the plan${edited ? ' after editing it; follow their version below' : ''}. Plan mode is over: the permission mode is now ${modeText}. ` +
        'Carry out the plan now, step by step, keep the task list up to date, and finish with a short report.' +
        (edited ? `\n\nApproved plan:\n${finalPlan}` : ''),
      meta: { plan: finalPlan, decision: 'approved', mode: applied, edited },
    };
  },
});
