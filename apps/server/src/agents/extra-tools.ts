/**
 * Tools other server modules lend to agent sessions (the recipes module's `run_recipe`). A module registers a factory
 * here in its `register`; the sessions build the tools per run, as the session's owner. Kept apart from the agents
 * module's own files so a feature module never has to change them: it only calls `agentToolHooks(ctx).add`.
 */
import type { Tool } from '@moonpie/harness';
import type { PriorityClass } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';

export interface AgentToolInput {
  /** The session's credential, checked now (throws when it is gone). */
  principal: () => Principal;
  /** Queue class of the run (fleets and schedules: `batch`). */
  priority?: PriorityClass | undefined;
  /** Nobody is watching (a fleet task, a scheduled or webhook run). */
  unattended: boolean;
}

export interface AgentToolFactory {
  /** Tool names it can make, for allow-lists (`GET /api/agents/info`). */
  names: readonly string[];
  /** The tools for one run; empty when the feature is off or the owner may not use it. */
  build(input: AgentToolInput): Tool[];
}

export interface AgentToolHooks {
  add(id: string, factory: AgentToolFactory): void;
  remove(id: string): void;
  names(): string[];
  build(input: AgentToolInput): Tool[];
}

const registry = new WeakMap<AppContext, AgentToolHooks>();

export function agentToolHooks(ctx: AppContext): AgentToolHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    const factories = new Map<string, AgentToolFactory>();
    hooks = {
      add: (id, factory) => void factories.set(id, factory),
      remove: (id) => void factories.delete(id),
      names: () => [...factories.values()].flatMap((factory) => [...factory.names]),
      build: (input) =>
        [...factories.values()].flatMap((factory) => {
          try {
            return factory.build(input);
          } catch {
            return [];
          }
        }),
    };
    registry.set(ctx, hooks);
  }
  return hooks;
}
