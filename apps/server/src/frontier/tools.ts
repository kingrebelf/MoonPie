import { defineTool, type Tool } from '@moonpie/harness';
import { FRONTIER_PROVIDER_LABELS } from '@moonpie/shared';
import { z } from 'zod';
import type { AgentToolFactory } from '../agents/extra-tools.js';
import { toApiError } from '../http/errors.js';
import { frontierTarget } from './routes.js';
import type { FrontierService } from './service.js';

/**
 * `ask_frontier_agent` for local agents (docs/FRONTIER-CLIS.md): hand a task to Claude Code, Codex or Antigravity,
 * signed in on the session owner's account. The CLI works in its own harness; its approvals show in Moon-Pie's
 * approvals tray. A sub-agent call is never "a person driving it", so Gemini on a personal plan refuses it.
 */
export function frontierTools(service: () => FrontierService | null): AgentToolFactory {
  return {
    names: ['ask_frontier_agent'],
    build({ principal }) {
      const svc = service();
      if (!svc) return [];
      const who = principal();
      if (!svc.mayUse(who)) return [];
      const offered = svc.models(who).map((model) => String(model.id));
      if (!offered.length) return [];
      const tool: Tool = defineTool({
        name: 'ask_frontier_agent',
        description:
          `Hand a task to a frontier coding agent running in its own official CLI on this server, signed in with the user's own subscription: ${offered.join(', ')}. ` +
          'Use it only when the user asks for Claude, Codex/ChatGPT or Gemini, or for a second opinion from one. The agent has its own tools (files, shell, web) in a fresh folder; ' +
          'its permission prompts go to the user in Moon-Pie. Returns its final answer and a session id: pass `session` to continue the same conversation.',
        schema: z.object({
          agent: z.string().min(1).max(120).describe('claude, codex or gemini, or a model id from the list (claude-code:opus)'),
          task: z.string().min(1).max(200_000).describe('The whole task: the agent sees nothing of this conversation'),
          session: z.string().max(80).optional().describe('Continue an earlier ask_frontier_agent conversation'),
          mode: z.enum(['ask', 'edits', 'plan']).optional().describe('ask (default): every action needs the user\'s OK; edits: file edits go through; plan: read-only'),
        }),
        aliases: { prompt: 'task', model: 'agent', provider: 'agent' },
        risk: 'exec',
        summarize: (args) => `Ask ${args.agent}: ${args.task.slice(0, 80)}`,
        async execute(args, ctx) {
          const current = service();
          if (!current) return { content: 'The frontier CLIs are not available on this server.', isError: true };
          try {
            const target = frontierTarget(args.agent);
            ctx.progress('info', `Asking ${FRONTIER_PROVIDER_LABELS[target.provider]}…\n`);
            const done = await current.runTask(principal(), {
              provider: target.provider,
              model: target.model,
              task: args.task,
              session: args.session ?? null,
              attended: false,
              mode: args.mode === 'edits' ? 'auto' : (args.mode ?? 'ask'),
              title: args.task.slice(0, 80),
            }, ctx.signal);
            return { content: `${done.text || '(no answer)'}\n\n[session ${done.session}, ${done.status}]`, isError: done.status === 'error', meta: { frontier_session: done.session } };
          } catch (error) {
            return { content: `The frontier agent could not run: ${toApiError(error).message}`, isError: true };
          }
        },
      });
      return [tool];
    },
  };
}
