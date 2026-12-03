import type { LocalEnvironment } from '../../src/env/local.js';
import type { ToolContext } from '../../src/tools/types.js';

/** Minimal ToolContext for calling a tool's execute() directly. */
export function makeCtx(env: LocalEnvironment, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    env,
    cwd: env.cwd,
    signal: new AbortController().signal,
    toolCallId: 'call_test',
    agentId: 'agent_test',
    progress: () => {},
    maxOutputChars: 20_000,
    services: { todos: { get: () => [], set: () => {} } },
    state: new Map(),
    ...overrides,
  };
}
