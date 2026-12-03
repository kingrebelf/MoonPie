import { bashOutputTool, bashTool, killBashTool } from './bash-tools.js';
import { computerTool } from './computer.js';
import { editTool, globTool, grepTool, lsTool, multiEditTool, readTool, writeTool } from './fs-tools.js';
import { agentTool, askUserTool, batchTool, memoryTool, skillTool, todoWriteTool } from './misc-tools.js';
import { ToolRegistry } from './registry.js';
import type { Tool } from './types.js';
import { webFetchTool } from './web-fetch.js';
import { webSearchTool } from './web-search.js';
import { notifyMeTool, scheduleTaskTool } from './notify-schedule.js';

export * from './types.js';
export { ToolRegistry } from './registry.js';
export { prepareArgs, toolParameters, coerceToSchema, describeSchema, type PreparedArgs } from './args.js';
export { bashTool, bashOutputTool, killBashTool, DEFAULT_BASH_TIMEOUT_MS, MAX_BASH_TIMEOUT_MS } from './bash-tools.js';
export { readTool, writeTool, editTool, multiEditTool, globTool, grepTool, lsTool, applyEdit, type EditSpec, type EditOutcome } from './fs-tools.js';
export { todoWriteTool, memoryTool, skillTool, agentTool, batchTool, askUserTool, formatTodos, INCOGNITO_MEMORY_REFUSAL, createAgentTool, createBatchTool, isDelegationTool, type DelegationProfileInfo } from './misc-tools.js';
export { webFetchTool } from './web-fetch.js';
export {
  notifyMeTool,
  scheduleTaskTool,
  createServerNotifier,
  draftTrigger,
  NOTIFY_LIMIT_PER_SESSION,
  type Notifier,
  type NotifyMessage,
  type NotifyLevel,
  type ServerNotifierOptions,
  type Scheduler,
  type ScheduleDraft,
  type SchedulePlace,
  type ScheduleNotifyRule,
  type ScheduledTaskInfo,
} from './notify-schedule.js';
export * from './media/index.js';
export { webSearchTool, createServerWebSearch, type WebSearchProvider, type WebSearchResult, type ServerWebSearchOptions } from './web-search.js';
export {
  computerTool,
  fitWithin,
  toScreen,
  toImage,
  type ComputerController,
  type ComputerOptions,
  type Screenshot,
  type ScaleInfo,
  type MouseButton,
} from './computer.js';

/** Every built-in tool, in the order they are presented to the model. */
export const BUILTIN_TOOLS: readonly Tool[] = [
  bashTool,
  bashOutputTool,
  killBashTool,
  readTool,
  writeTool,
  editTool,
  multiEditTool,
  globTool,
  grepTool,
  lsTool,
  webFetchTool,
  webSearchTool,
  todoWriteTool,
  memoryTool,
  skillTool,
  agentTool,
  batchTool,
  askUserTool,
  notifyMeTool,
  scheduleTaskTool,
  computerTool,
];

export const BUILTIN_TOOL_NAMES = BUILTIN_TOOLS.map((t) => t.name);

/** A registry preloaded with the built-in tools. */
export function createDefaultRegistry(options: { disabled?: string[]; extra?: Tool[] } = {}): ToolRegistry {
  const registry = new ToolRegistry([...BUILTIN_TOOLS, ...(options.extra ?? [])]);
  for (const name of options.disabled ?? []) registry.disable(name);
  return registry;
}
