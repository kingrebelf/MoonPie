/** Hook schema and helpers come from `@moonpie/shared` (src/agent-hooks.ts); the run result is harness-only. */
import type { HookSpec } from '@moonpie/shared';

export {
  HOOK_EVENTS,
  HOOK_FEEDBACK,
  HOOK_DEFAULT_TIMEOUT_SEC,
  HOOK_MAX_TIMEOUT_SEC,
  HOOK_MAX_COMMAND_CHARS,
  HOOK_MAX_COUNT,
  HOOK_EXAMPLES,
  HookSpecSchema,
  HookListSchema,
  defaultFeedback,
  hookLabel,
  normalizeHooks,
  type HookEventName,
  type HookFeedback,
  type HookSpec,
} from '@moonpie/shared';

/** Result of one hook command. */
export interface HookRun {
  hook: HookSpec;
  /** Display name: the hook's name, or the start of its command. */
  label: string;
  /** Null when killed (timeout, abort) or not started. */
  exitCode: number | null;
  timedOut: boolean;
  /** Set when the hook was not run, with the reason (e.g. a deny rule). */
  skipped?: string;
  /** stdout and stderr, trimmed and clipped. */
  output: string;
  durationMs: number;
  /** `pre_tool` only: the hook stopped the tool call. */
  blocked: boolean;
  /** Message for the model when blocking (from JSON `reason`, stderr or stdout). */
  reason?: string;
}

