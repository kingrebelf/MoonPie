import { defineTool, type Tool } from '@moonpie/harness';
import type { RecipeRun } from '@moonpie/shared';
import { z } from 'zod';
import type { AgentToolFactory } from '../agents/extra-tools.js';
import { toApiError } from '../http/errors.js';
import type { RecipeService } from './service.js';

/**
 * `run_recipe` and `list_recipes` for server-side agent sessions: the session's owner's recipes, run with the
 * owner's rights, quota and queue class (the same checks as `POST /v1/recipes/{id}/runs`).
 */

const WAIT_MS = 45 * 60_000;

/** A run in a few lines for the model: what each step made. */
export function describeRun(run: RecipeRun): string {
  const lines = [`Recipe "${run.recipe_name}" (run ${run.id}): ${run.state}${run.error ? `: ${run.error}` : ''}`];
  for (const step of run.steps) {
    const fields = step.fields ? Object.entries(step.fields).map(([name, text]) => `${name}: ${text.slice(0, 200)}`).join(' | ') : '';
    const result = step.result ? `job ${step.result}` : step.collection_id ? `library collection ${step.collection_id}` : '';
    lines.push(`- ${step.title} (${step.kind}): ${step.state}${result ? `, ${result}` : ''}${fields ? `, wrote ${fields}` : ''}${step.error ? `, error: ${step.error}` : ''}${step.state === 'waiting' && step.waiting_reason ? `, ${step.waiting_reason}` : ''}`);
  }
  return lines.join('\n');
}

/** Wait until a run stops changing by itself (finished, failed, cancelled, or waiting for a pick). */
export function waitForRun(service: RecipeService, id: string, signal: AbortSignal | undefined, timeoutMs = WAIT_MS): Promise<RecipeRun | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (run: RecipeRun | null): void => {
      if (done) return;
      done = true;
      off();
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(run);
    };
    const settled = (run: RecipeRun | null): boolean => !run || run.state !== 'running';
    const off = service.onChange((run) => {
      if (run.id === id && settled(run)) finish(run);
    });
    const onAbort = (): void => finish(service.peekRun(id));
    const timer = setTimeout(() => finish(service.peekRun(id)), timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
    const now = service.peekRun(id);
    if (settled(now)) finish(now);
  });
}

export function recipeTools(service: () => RecipeService | null): AgentToolFactory {
  return {
    names: ['run_recipe', 'list_recipes'],
    build({ principal, priority }) {
      if (!service()) return [];
      const list: Tool = defineTool({
        name: 'list_recipes',
        description: 'List the user\'s recipes: saved chains of generation steps (write, paint, cut out, 3D, speak, film, music) with one or two blanks. Returns each recipe\'s name, its blanks and its steps.',
        schema: z.object({}),
        risk: 'read',
        summarize: () => 'List recipes',
        async execute() {
          const svc = service();
          if (!svc) return { content: 'Recipes are not available on this server.', isError: true };
          const recipes = svc.list(principal());
          if (recipes.length === 0) return { content: 'There are no recipes yet.' };
          return {
            content: recipes
              .map((r) => `- ${r.recipe.name} (id ${r.id}): blanks ${r.recipe.blanks.map((b) => `${b.name} = ${b.label}${b.example ? ` (e.g. "${b.example}")` : ''}`).join('; ') || 'none'}; steps ${r.recipe.steps.map((s) => s.title || s.kind).join(' → ')}`)
              .join('\n'),
          };
        },
      });
      const run: Tool = defineTool({
        name: 'run_recipe',
        description:
          'Run one of the user\'s recipes with its blank filled in, and wait for it. A recipe is a saved chain of generation steps; running it uses GPU time and the user\'s job quota. Returns what each step made (job ids you can fetch with the media tools). Use list_recipes to see what exists.',
        schema: z.object({
          recipe: z.string().min(1).max(120).describe('The recipe\'s name or id'),
          input: z.string().max(2000).optional().describe('The value of the first blank'),
          inputs: z.record(z.string(), z.string()).optional().describe('Blanks by name, when the recipe has more than one'),
          wait: z.boolean().optional().describe('Wait for the run to finish (default true). False: start it and return at once.'),
        }),
        aliases: { name: 'recipe', blank: 'input', text: 'input' },
        risk: 'write',
        summarize: (args) => `Run the recipe ${args.recipe.slice(0, 80)}${args.input ? ` with "${args.input.slice(0, 80)}"` : ''}`,
        async execute(args, ctx) {
          const svc = service();
          if (!svc) return { content: 'Recipes are not available on this server.', isError: true };
          try {
            const who = principal();
            const found = svc.find(who, args.recipe);
            const started = svc.startById(who, found.id, args.inputs ?? args.input, { trigger: 'agent', priority });
            if (args.wait === false) return { content: `Started.\n${describeRun(started)}`, meta: { run_id: started.id } };
            ctx.progress('info', `Baking "${started.recipe_name}"…\n`);
            const done = await waitForRun(svc, started.id, ctx.signal);
            if (ctx.signal.aborted) {
              await svc.cancelById(started.id);
              return { content: 'The run was stopped.', isError: true };
            }
            const run = done ?? started;
            return { content: describeRun(run), isError: run.state === 'failed' || run.state === 'cancelled', meta: { run_id: run.id, job_ids: run.steps.flatMap((s) => (s.result ? [s.result] : [])) } };
          } catch (error) {
            return { content: `The recipe could not be run: ${toApiError(error).message}`, isError: true };
          }
        },
      });
      return [list, run];
    },
  };
}
