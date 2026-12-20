import { FRONTIER_LABELS, type FrontierProvider } from './types.js';

export interface FrontierContextInput {
  provider: FrontierProvider;
  /** Where the conversation happens: a chat, an agent session, Live, a meeting, a sub-agent task. */
  surface: 'chat' | 'agent' | 'live' | 'meeting' | 'subagent' | 'image';
  /** The person's display name, when known. */
  person?: string;
  /** Moon-Pie's MCP server is attached as this server name (its tools are `mcp__<name>__*` in Claude Code). */
  mcpServerName?: string;
  /** Local models the person can hand work to (`id — label`). */
  localModels?: string[];
  /** Other frontier CLIs that are set up. */
  otherFrontier?: FrontierProvider[];
  /** Extra words from the host (the session's own system prompt, a Live persona's tone). */
  extra?: string;
}

/**
 * What a frontier CLI is told about where it runs. It keeps its own system prompt and tools; this is appended. The aim
 * is that it knows (1) it is inside Moon-Pie and the person reads everything there, (2) approvals reach the person in
 * Moon-Pie, and (3) how to hand work to Moon-Pie's local agents and models through the MCP tools.
 */
export function frontierContext(input: FrontierContextInput): string {
  const lines: string[] = [];
  lines.push(`You are ${FRONTIER_LABELS[input.provider]}, running inside Moon-Pie, the person's self-hosted AI server. Your output streams into Moon-Pie's ${input.surface === 'live' ? 'Live voice call' : input.surface === 'meeting' ? 'meeting room' : input.surface === 'agent' ? 'agent session screen' : input.surface === 'subagent' ? 'parent agent' : 'chat'}${input.person ? `, where ${input.person} reads it` : ''}. Your approval prompts appear there as approval cards and are answered there.`);
  if (input.surface === 'live') lines.push('This is a spoken conversation: answer in short, natural spoken sentences, no markdown, no lists, no code blocks unless asked.');
  if (input.surface === 'chat' || input.surface === 'meeting') lines.push('Write your answer straight into this conversation, however long it is (an essay, a story, a report, code to read): the person reads it here. Write files only when they ask for a file or the work is on files in your folder; a file write waits for their approval and leaves the chat empty until they answer it.');
  if (input.surface === 'subagent') lines.push('Another agent gave you this task. Do it, then end with a short report of what you did and found; the report is your whole answer to that agent.');
  if (input.mcpServerName) {
    const prefix = input.provider === 'claude' ? `mcp__${input.mcpServerName}__` : `${input.mcpServerName}.`;
    lines.push(
      `Moon-Pie's tools are attached as the MCP server "${input.mcpServerName}". When the person asks you to use local models or local agents (or "Moon-Pie's agents", "the local AI", a model by name), use them: ${prefix}run_local_agent hands a task to a local Moon-Pie agent and returns its report; ${prefix}chat asks a local model one question; ${prefix}list_models lists what is installed. Moon-Pie also makes images, video, music, speech and 3D with its own tools there (${prefix}list_generators).`,
    );
  }
  if (input.localModels?.length) lines.push(`Local models on this server: ${input.localModels.slice(0, 12).join('; ')}.`);
  if (input.otherFrontier?.length) lines.push(`The person can also reach ${input.otherFrontier.map((p) => FRONTIER_LABELS[p]).join(' and ')} through Moon-Pie (${input.mcpServerName ? `${input.mcpServerName} tool ask_frontier_agent` : 'Moon-Pie'}), when they ask for a second opinion from another lab.`);
  if (input.extra?.trim()) lines.push(input.extra.trim());
  return lines.join('\n\n');
}
