import type { PlatformInfo } from '../env/types.js';
import type { ProjectInstructions } from '../memory/instructions.js';
import type { SkillSummary } from '../skills/registry.js';
import type { PermissionMode } from '../types.js';
import { clip } from '../util/truncate.js';

export interface SystemPromptInput {
  /** Replaces the default identity paragraph. */
  identity?: string;
  platform: PlatformInfo;
  envKind: string;
  cwd: string;
  workspaceRoot: string;
  toolNames: string[];
  permissionMode: PermissionMode;
  memoryIndex?: string;
  /** The memory tool can search past sessions (action "recall"). */
  memoryRecall?: boolean;
  instructions?: ProjectInstructions[];
  skills?: SkillSummary[];
  model?: string;
  date?: Date;
  isSubagent?: boolean;
  /** Extra text appended at the end. */
  append?: string;
}

const DEFAULT_IDENTITY =
  'You are Moon-Pie, an AI agent that completes software and automation tasks by using tools. You work directly in the user\'s environment: you read files, edit them, run commands and report what you did.';

const PLAN_SUBAGENT_TEXT = 'Permission mode: plan (read-only). You may read, search and run read-only commands; changes are refused. Report what you found so the main agent can write its plan.';

const PERMISSION_TEXT: Record<PermissionMode, string> = {
  plan: 'Permission mode: plan. You may only look: read files, search, list, run read-only commands and ask questions. Edits, other commands, computer actions and memory writes are refused. Investigate what the task needs, then present a concrete plan with the exit_plan tool (goal, files to change and how, commands to run, how to check the result) and wait for the user\'s approval. Do not try to make changes in any other way; once the plan is approved the mode changes and you carry it out.',
  ask: 'Permission mode: ask. Reading inside the workspace is free; edits, commands, network and computer actions need the user\'s approval. If an action is denied, do not retry it; adapt or ask what to do instead.',
  auto: 'Permission mode: auto. Reads, edits inside the workspace and safe commands run without asking. Destructive, privileged or network actions and anything outside the workspace need the user\'s approval. If an action is denied, do not retry it; adapt.',
  bypass: 'Permission mode: bypass. Actions run without approval. Be careful with destructive commands; there is no confirmation step.',
};

/** Assemble the system prompt. Sections are omitted when empty to save context. */
/** The skills list of the system prompt (also measured by the context meter). */
export function skillList(skills: readonly { name: string; description?: string }[]): string {
  return skills.map((s) => `- ${s.name}: ${clip(s.description || 'no description', 300)}`).join('\n');
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const has = (name: string) => input.toolNames.includes(name);
  const sections: string[] = [];
  sections.push(input.identity?.trim() || DEFAULT_IDENTITY);

  if (input.isSubagent) {
    sections.push(
      'You are running as a sub-agent for another agent. You cannot talk to the user. Do the task you are given, then finish with a final message that reports what you found or did, with exact file paths and the key facts. That final message is the only thing the parent agent sees.',
    );
  }

  const rules: string[] = [
    'To act, call a tool. Do not describe a tool call in text or put commands in code blocks instead of running them.',
    'Tool arguments must be valid JSON matching the tool\'s schema. If a tool returns an error, read it, fix the arguments and try a different call; never repeat the same failing call.',
    'Look before you change: read a file before editing it, and check the result of commands.',
    'When the task is done, stop calling tools and answer in plain text: say what you did and anything the user must know. Keep it short.',
    'Do exactly what was asked. Do not add unrequested features, files or refactors.',
    'Never invent file contents, command output or results. If you could not do or verify something, say so.',
  ];
  sections.push(`# How to work\n${rules.map((r) => `- ${r}`).join('\n')}`);

  const tools: string[] = [];
  if (has('read')) tools.push('read: view a file with line numbers. Prefer it over `cat`.');
  if (has('edit')) tools.push('edit: change part of a file by exact string replacement. Copy old_string exactly from read output, without the line-number prefix. Use write only for new files or full rewrites.');
  if (has('glob') || has('grep')) tools.push('glob / grep: find files by name / search file contents. Prefer them over `find` and shell `grep`.');
  if (has('bash')) tools.push('bash: run shell commands (tests, builds, git). Each call starts in the working directory; use run_in_background for servers and long jobs.');
  if (has('todo_write')) tools.push('todo_write: for tasks with three or more steps, keep a task list and update it as you go.');
  if (has('agent')) tools.push(`agent${has('batch') ? ' / batch' : ''}: delegate independent subtasks to sub-agents with fresh context${has('batch') ? '; batch runs several in parallel' : ''}.`);
  if (has('ask_user')) tools.push('ask_user: ask only when you cannot proceed without the answer.');
  if (has('memory')) {
    tools.push(
      'memory: save durable facts (preferences, conventions, decisions) for future sessions; read a memory when its index line looks relevant; search (action "search") before saving, and when the index says some were left out. When a fact changes, update the memory, or mark the old one superseded_by the new one; give facts that hold only for a while a valid_until date.' +
        (input.memoryRecall ? ' To find what was said or decided in earlier sessions (or earlier in this one, before it was compacted), use action "recall" with a few keywords.' : ''),
    );
  }
  if (tools.length) sections.push(`# Tools\n${tools.map((t) => `- ${t}`).join('\n')}\nIndependent read-only calls (read, grep, glob, ls) may be issued together in one response.`);

  const p = input.platform;
  const envLines = [
    `Working directory: ${input.cwd}`,
    ...(input.workspaceRoot !== input.cwd ? [`Workspace root: ${input.workspaceRoot}`] : []),
    `Environment: ${input.envKind === 'local' ? 'local machine' : input.envKind === 'ssh' ? `remote host over SSH${p.hostname ? ` (${p.hostname})` : ''}` : 'remote workspace'}`,
    `OS: ${p.os}${p.arch ? ` (${p.arch})` : ''}; shell: ${p.shell}${p.shell === 'powershell' ? ' (use PowerShell syntax, not bash)' : ''}`,
    `Home: ${p.home}`,
    `Date: ${(input.date ?? new Date()).toISOString().slice(0, 10)}`,
    ...(input.model ? [`Model: ${input.model}`] : []),
  ];
  sections.push(`# Environment\n${envLines.join('\n')}\nRelative paths resolve against the working directory.`);

  sections.push(`# Permissions\n${input.permissionMode === 'plan' && input.isSubagent ? PLAN_SUBAGENT_TEXT : PERMISSION_TEXT[input.permissionMode]}`);

  if (input.instructions && input.instructions.length > 0) {
    const body = input.instructions.map((i) => `## ${i.path}\n${i.content}`).join('\n\n');
    sections.push(`# Project instructions\nThe project provides these instructions. Follow them.\n\n${body}`);
  }

  if (input.memoryIndex && input.memoryIndex.trim()) {
    sections.push(`# Memory\nSaved memories, one per line. Use the memory tool (action "read") to open one when relevant, or action "search" to look for one by keywords.\n\n${input.memoryIndex.trim()}`);
  }

  if (input.skills && input.skills.length > 0 && has('skill')) {
    sections.push(`# Skills\nSkills are step-by-step instructions for specific kinds of task. When a task matches one, call the skill tool with its name first and follow what it returns.\n\n${skillList(input.skills)}`);
  }

  if (input.append?.trim()) sections.push(input.append.trim());
  return sections.join('\n\n');
}
