import { z } from 'zod';
import { AGENT_MEMORY_LIMITS } from '@moonpie/shared';
import { isCurrentMemory, MEMORY_TYPES, memorySlug, type MemoryScope } from '../memory/store.js';
import type { TodoItem } from '../types.js';
import { errorMessage, mapLimit } from '../util/async.js';
import { clip, truncateMiddle } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

// ------------------------------------------------------------------ todo_write

const STATUS_MAP: Record<string, TodoItem['status']> = {
  pending: 'pending', todo: 'pending', open: 'pending', not_started: 'pending', queued: 'pending',
  in_progress: 'in_progress', inprogress: 'in_progress', doing: 'in_progress', active: 'in_progress', started: 'in_progress', current: 'in_progress', working: 'in_progress',
  completed: 'completed', complete: 'completed', done: 'completed', finished: 'completed', closed: 'completed',
};

const todoItem = z.preprocess(
  (v) => {
    if (typeof v === 'string') return { content: v, status: 'pending' };
    if (v && typeof v === 'object') {
      const o = { ...(v as Record<string, unknown>) };
      o.content ??= o.task ?? o.title ?? o.text ?? o.description ?? o.name;
      if (typeof o.status === 'string') o.status = STATUS_MAP[o.status.toLowerCase().replace(/[\s-]+/g, '_')] ?? o.status;
      else if (o.done === true || o.completed === true) o.status = 'completed';
      else o.status ??= 'pending';
      if (typeof o.id === 'number') o.id = String(o.id);
      return o;
    }
    return v;
  },
  z.object({
    content: z.string().min(1).describe('What to do'),
    status: z.enum(['pending', 'in_progress', 'completed']),
    id: z.string().optional(),
  }),
);

export const todoWriteTool = defineTool({
  name: 'todo_write',
  description: 'Replace the task list for this session. Use it to plan multi-step work and to mark items in_progress or completed as you go. Send the full list every time.',
  schema: z.object({ todos: z.array(todoItem).describe('The complete task list') }),
  aliases: { items: 'todos', tasks: 'todos', list: 'todos' },
  risk: 'read',
  internal: true,
  concurrencySafe: false,
  summarize: (a) => `Update task list (${a.todos.length} items)`,
  async execute(args, ctx): Promise<ToolResult> {
    const todos: TodoItem[] = args.todos.map((t, i) => ({ id: t.id ?? String(i + 1), content: t.content.trim(), status: t.status }));
    ctx.services.todos.set(todos);
    const done = todos.filter((t) => t.status === 'completed').length;
    const active = todos.filter((t) => t.status === 'in_progress');
    const next = todos.find((t) => t.status === 'pending');
    let msg = `Task list updated: ${done}/${todos.length} completed.`;
    if (active.length) msg += ` In progress: ${active.map((t) => clip(t.content, 80)).join('; ')}.`;
    else if (next) msg += ` Next: ${clip(next.content, 80)}.`;
    else if (todos.length && done === todos.length) msg += ' All tasks are done.';
    return { content: msg, meta: { todos } };
  },
});

export function formatTodos(todos: TodoItem[]): string {
  return todos.map((t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[~]' : '[ ]'} ${t.content}`).join('\n');
}

// ---------------------------------------------------------------------- memory

/** What the memory tool answers to a write in an incognito session. */
export const INCOGNITO_MEMORY_REFUSAL =
  'Memory is read-only in this incognito session: nothing from it may be saved, changed or deleted, so it leaves no trace after it closes. Do not retry; carry on without saving, and tell the user if they asked you to remember something.';

export const memoryTool = defineTool({
  name: 'memory',
  description:
    'Notes kept across sessions. Actions: list, search (words in "query", best first), read, write, update (change, append, or superseded_by to mark it replaced), delete, recall (search the words of past sessions, compacted parts too). Scope "project" (default) or "global". Save durable facts: preferences, conventions, decisions; give temporary ones valid_until. Search before writing.',
  schema: z.object({
    action: z.enum(['list', 'search', 'read', 'write', 'update', 'delete', 'recall']),
    query: z.string().optional().describe('For search and recall: words to look for'),
    limit: z.number().int().min(1).max(50).optional().describe('For search and recall: most results (default 10)'),
    include_old: z.boolean().optional().describe('For search and list: also old memories (superseded or past valid_until)'),
    valid_until: z.string().optional().describe('For write and update: date (YYYY-MM-DD) or time after which the fact no longer holds; "" clears it'),
    superseded_by: z.string().optional().describe('For update: name of the memory that replaces this one (it stays, marked old); "" makes it current again'),
    save_anyway: z.boolean().optional().describe('For write: save even though similar memories exist'),
    scope: z.enum(['project', 'global']).optional().describe('Default: project'),
    name: z.string().optional().describe('Memory name (required except for list)'),
    description: z.string().optional().describe('One-line summary shown in the memory index (required for write)'),
    type: z.enum(MEMORY_TYPES).optional().describe('user, feedback, project or reference'),
    content: z.string().optional().describe('Memory body in Markdown (required for write)'),
    append: z.string().optional().describe('For update: text to add to the end of the body'),
  }),
  aliases: { command: 'action', op: 'action', title: 'name', key: 'name', body: 'content', text: 'content', value: 'content', q: 'query', keywords: 'query', search: 'query', expires: 'valid_until', until: 'valid_until', replaced_by: 'superseded_by' },
  risk: (a) => (MEMORY_READ_ACTIONS.has(a.action) ? 'read' : 'write'),
  internal: true,
  // `global` lets the permission engine ask before a change every later session reads (SEC-26).
  permission: (a) => ({ key: a.scope === 'global' ? 'global' : 'project' }),
  concurrencySafe: (a) => MEMORY_READ_ACTIONS.has(a.action),
  summarize: (a) =>
    a.action === 'search'
      ? `Memory search "${clip(a.query ?? '', 60)}"${a.scope ? ` (${a.scope})` : ''}`
      : a.action === 'recall'
        ? `Recall past sessions "${clip(a.query ?? '', 60)}"`
        : `Memory ${a.action}${a.name ? ` "${clip(a.name, 60)}"` : ''} (${a.scope ?? 'project'})`,
  async execute(args, ctx): Promise<ToolResult> {
    if (args.action === 'recall') return recall(args, ctx);
    const store = ctx.services.memory;
    if (!store) return { isError: true, content: 'Memory is not available in this session.' };
    const scopes = store.scopes();
    if (scopes.length === 0) return { isError: true, content: 'Memory is not available in this session.' };
    const scope: MemoryScope = args.scope ?? (scopes.includes('project') ? 'project' : scopes[0]!);
    if (!scopes.includes(scope)) return { isError: true, content: `Memory scope "${scope}" is not available. Available: ${scopes.join(', ')}.` };
    const writing = !MEMORY_READ_ACTIONS.has(args.action);
    if (ctx.services.incognito && writing) {
      return { isError: true, content: INCOGNITO_MEMORY_REFUSAL, meta: { incognito: true } };
    }
    // A change to global memory must say so, so the permission check (which sees only the arguments) asks for it.
    if (writing && scope === 'global' && args.scope !== 'global') {
      return { isError: true, content: 'This session has only global memory: pass scope "global" explicitly to change it.' };
    }
    const tooLong = memoryLimitProblem(args);
    if (writing && tooLong) return { isError: true, content: tooLong };
    const validUntil = parseValidUntil(args.valid_until);
    if (writing && validUntil === null) return { isError: true, content: `valid_until "${clip(args.valid_until ?? '', 40)}" is not a date: use YYYY-MM-DD or an ISO 8601 time.` };
    try {
      switch (args.action) {
        case 'list': {
          const all = await store.list(args.scope ? scope : undefined);
          const entries = args.include_old ? all : all.filter((e) => isCurrentMemory(e));
          const hidden = all.length - entries.length;
          const note = hidden > 0 ? `\n(${hidden} old ${hidden === 1 ? 'memory' : 'memories'} not shown; list with include_old to see them.)` : '';
          if (entries.length === 0) return { content: `No memories saved yet.${note}` };
          return { content: entries.map((e) => `- [${e.scope}] ${e.name} (${e.type})${oldTag(e)} — ${e.description || 'no description'}`).join('\n') + note, meta: { count: entries.length } };
        }
        case 'search': {
          const q = (args.query ?? args.name ?? '').trim();
          if (!q) return { isError: true, content: 'memory search needs "query" (the words to look for).' };
          const hits = await store.search(q, { ...(args.scope ? { scope } : {}), limit: args.limit ?? 10, ...(args.include_old ? { includeOld: true } : {}) });
          if (hits.length === 0) return { content: `No memory matches "${clip(q, 80)}".`, meta: { count: 0 } };
          const lines = hits.map((h) => `- [${h.scope}] ${h.name} (${h.type})${h.old ? ' [old]' : ''} — ${h.description || 'no description'}${h.snippet ? `\n    ${h.snippet}` : ''}`);
          return { content: `${hits.length} ${hits.length === 1 ? 'memory matches' : 'memories match'}, best first. Use action "read" to open one.\n${lines.join('\n')}`, meta: { count: hits.length } };
        }
        case 'read': {
          if (!args.name) return { isError: true, content: 'memory read needs "name".' };
          let rec = await store.read(scope, args.name);
          if (!rec && !args.scope) for (const s of scopes) rec ??= await store.read(s, args.name);
          if (!rec) {
            const names = (await store.list()).map((e) => e.name);
            return { isError: true, content: `No memory named "${args.name}".${names.length ? ` Existing: ${names.join(', ')}` : ''}` };
          }
          return { content: `# ${rec.name} (${rec.scope}, ${rec.type})${oldTag(rec)}\n${rec.description}\n\n${truncateMiddle(rec.content, ctx.maxOutputChars).text}` };
        }
        case 'write': {
          if (!args.name || args.content === undefined) return { isError: true, content: 'memory write needs "name", "description" and "content".' };
          const existing = await store.read(scope, args.name);
          if (!existing && (await store.list(scope)).length >= AGENT_MEMORY_LIMITS.count) {
            return { isError: true, content: `There are already ${AGENT_MEMORY_LIMITS.count} memories in scope ${scope}, the most allowed. Update or delete one instead.` };
          }
          const description = args.description ?? clip(args.content.split('\n')[0] ?? '', 120);
          // A new memory that looks like one already saved: ask the model to update or supersede that one instead.
          if (!existing && !args.save_anyway) {
            const similar = await store.similar(scope, { name: args.name, description, content: args.content }).catch(() => []);
            if (similar.length > 0) {
              const lines = similar.map((h) => `- ${h.name} (${h.type}) — ${h.description || 'no description'}`);
              return {
                isError: true,
                content: `Not saved: ${similar.length === 1 ? 'a similar memory exists' : 'similar memories exist'} in scope ${scope}:\n${lines.join('\n')}\nUpdate that memory (action "update") if this is the same fact, or write the new one with save_anyway: true and then mark the old one replaced (action "update", superseded_by: "${clip(args.name, 60)}"). Use save_anyway alone only if they are different facts.`,
                meta: { similar: similar.map((h) => h.name) },
              };
            }
          }
          const entry = await store.write(scope, {
            name: args.name, description, type: args.type, content: args.content,
            ...(validUntil ? { validUntil } : {}),
            // Rewriting a memory keeps its markers unless the call changes them.
            ...(existing?.supersededBy ? { supersededBy: existing.supersededBy } : {}),
            ...(validUntil === undefined && existing?.validUntil ? { validUntil: existing.validUntil } : {}),
          });
          return { content: `Saved memory "${entry.name}" (${scope}, ${entry.type})${entry.validUntil ? `, valid until ${entry.validUntil.slice(0, 10)}` : ''}.`, meta: { entry } };
        }
        case 'update': {
          if (!args.name) return { isError: true, content: 'memory update needs "name".' };
          if (args.content === undefined && args.append === undefined && args.description === undefined && args.type === undefined && args.valid_until === undefined && args.superseded_by === undefined) {
            return { isError: true, content: 'memory update needs at least one of "content", "append", "description", "type", "valid_until", "superseded_by".' };
          }
          if (args.superseded_by) {
            const target = args.superseded_by.trim();
            if (memorySlug(target) === memorySlug(args.name)) return { isError: true, content: 'A memory cannot be superseded by itself.' };
            if (!(await store.read(scope, target))) {
              return { isError: true, content: `No memory named "${clip(target, 80)}" in scope ${scope} to supersede "${clip(args.name, 80)}" with. Write the new memory first.` };
            }
          }
          if (args.append !== undefined) {
            const before = await store.read(scope, args.name);
            if (before && (args.content ?? before.content).length + args.append.length > AGENT_MEMORY_LIMITS.content) {
              return { isError: true, content: `The memory would grow past ${AGENT_MEMORY_LIMITS.content} characters. Shorten it instead of appending.` };
            }
          }
          const entry = await store.update(scope, args.name, {
            description: args.description, type: args.type, content: args.content, append: args.append,
            ...(typeof validUntil === 'string' ? { validUntil } : {}),
            ...(args.superseded_by !== undefined ? { supersededBy: args.superseded_by.trim() } : {}),
          });
          const how = entry.supersededBy ? ` It is now marked superseded by "${entry.supersededBy}" and left out of the index.` : '';
          return { content: `Updated memory "${entry.name}" (${scope}).${how}`, meta: { entry } };
        }
        case 'delete': {
          if (!args.name) return { isError: true, content: 'memory delete needs "name".' };
          const ok = await store.delete(scope, args.name);
          return ok ? { content: `Deleted memory "${args.name}" (${scope}).` } : { isError: true, content: `No memory named "${args.name}" in scope ${scope}.` };
        }
      }
    } catch (err) {
      return { isError: true, content: `Memory ${args.action} failed: ${errorMessage(err)}` };
    }
  },
});

const MEMORY_READ_ACTIONS: ReadonlySet<string> = new Set(['list', 'read', 'search', 'recall']);

function oldTag(e: { validUntil?: string; supersededBy?: string }): string {
  if (e.supersededBy) return ` [old: superseded by "${e.supersededBy}"]`;
  if (!isCurrentMemory(e)) return ` [old: expired ${e.validUntil?.slice(0, 10)}]`;
  return e.validUntil ? ` [until ${e.validUntil.slice(0, 10)}]` : '';
}

/** `valid_until` as ISO 8601: undefined when absent, '' to clear, null when it is not a date. A bare date means the end of that day (UTC). */
function parseValidUntil(value: string | undefined): string | undefined | null {
  if (value === undefined) return undefined;
  const v = value.trim();
  if (!v) return '';
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T23:59:59.999Z` : v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** The `recall` action: search the words of past sessions (docs/MEMORY-RECALL.md). */
async function recall(args: { query?: string; name?: string; limit?: number }, ctx: Parameters<typeof memoryTool.execute>[1]): Promise<ToolResult> {
  const recall = ctx.services.sessionRecall;
  if (!recall) return { isError: true, content: 'Recall of past sessions is not available in this session.' };
  const q = (args.query ?? args.name ?? '').trim();
  if (!q) return { isError: true, content: 'memory recall needs "query" (the words to look for).' };
  try {
    const hits = await recall.search(q, { limit: args.limit ?? 10, signal: ctx.signal });
    if (hits.length === 0) return { content: `Nothing in past sessions matches "${clip(q, 80)}".`, meta: { count: 0 } };
    const lines = hits.map((h) => `- ${h.date.slice(0, 16).replace('T', ' ')} ${h.role} in "${clip(h.title, 80)}" (session ${h.sessionId}${h.link ? `, ${h.link}` : ''}):\n    ${h.snippet}`);
    return {
      content: `${hits.length} ${hits.length === 1 ? 'passage' : 'passages'} from past sessions, best first (verbatim; they may be out of date, check before relying on them):\n${lines.join('\n')}`,
      meta: { count: hits.length, sessions: [...new Set(hits.map((h) => h.sessionId))] },
    };
  } catch (err) {
    return { isError: true, content: `Recall failed: ${errorMessage(err)}` };
  }
}

/** The same limits as the server's memory API (AGENT_MEMORY_LIMITS), for what the tool writes. */
function memoryLimitProblem(a: { name?: string; description?: string; content?: string; append?: string }): string | null {
  const L = AGENT_MEMORY_LIMITS;
  if (a.name !== undefined && a.name.length > L.name) return `The memory name is longer than ${L.name} characters.`;
  if (a.description !== undefined && a.description.length > L.description) return `The description is longer than ${L.description} characters.`;
  if (a.content !== undefined && a.content.length > L.content) return `The memory is longer than ${L.content} characters.`;
  if (a.append !== undefined && a.append.length > L.content) return `The text to append is longer than ${L.content} characters.`;
  return null;
}

// ----------------------------------------------------------------------- skill

export const skillTool = defineTool({
  name: 'skill',
  description: 'Load the full instructions of a skill listed in the system prompt. Call this before doing a task that a skill covers, then follow the instructions.',
  schema: z.object({ name: z.string().min(1).describe('Skill name exactly as listed') }),
  aliases: { skill: 'name', skill_name: 'name', id: 'name' },
  risk: 'read',
  internal: true,
  summarize: (a) => `Load skill "${a.name}"`,
  async execute(args, ctx): Promise<ToolResult> {
    const registry = ctx.services.skills;
    if (!registry) return { isError: true, content: 'Skills are not available in this session.' };
    const skill = await registry.load(args.name.replace(/^\//, ''));
    if (!skill) {
      const names = registry.list().map((s) => s.name);
      return { isError: true, content: `No skill named "${args.name}".${names.length ? ` Available skills: ${names.join(', ')}` : ' No skills are installed.'}` };
    }
    let text = `# Skill: ${skill.name}\n\n${skill.body}`;
    if (skill.resources.length > 0) {
      text += `\n\n---\nSkill directory: ${skill.dir}${skill.resourcesOnHost && ctx.env.kind !== 'local' ? ' (on the harness host, not in your environment)' : ''}\nResource files:\n${skill.resources.map((r) => `- ${r}`).join('\n')}`;
      if (!skill.resourcesOnHost || ctx.env.kind === 'local') text += '\nRead a resource with the read tool when the instructions refer to it.';
    }
    return { content: truncateMiddle(text, Math.max(ctx.maxOutputChars, 12_000)).text, meta: { skill: skill.name, origin: skill.origin } };
  },
});

// --------------------------------------------------------------- agent / batch

/** What the `agent` and `batch` tools tell the model about one sub-agent profile. */
export interface DelegationProfileInfo {
  name: string;
  description: string;
}

const delegationTools = new WeakSet<object>();

/** True for an `agent` / `batch` tool made by `createAgentTool` / `createBatchTool` (the agent swaps in its own profile list). */
export function isDelegationTool(tool: unknown): boolean {
  return typeof tool === 'object' && tool !== null && delegationTools.has(tool);
}

function profileListText(profiles: readonly DelegationProfileInfo[]): string {
  if (profiles.length === 0) return '';
  const lines = profiles.map((p) => `- ${p.name}${p.description ? `: ${clip(p.description.replace(/\s+/g, ' '), 160)}` : ''}`);
  return `\nOptional "profile" picks a named sub-agent with its own model, tools and limits. Without it the sub-agent gets your model and tools. Profiles:\n${lines.join('\n')}`;
}

function profileParam(profiles: readonly DelegationProfileInfo[]) {
  const names = profiles.map((p) => p.name);
  return z
    .string()
    .trim()
    .optional()
    .describe(names.length ? `Sub-agent profile: one of ${names.join(', ')}. Omit for a general sub-agent.` : 'Sub-agent profile name. Omit for a general sub-agent.');
}

/** The `agent` tool, describing the given profiles to the model. */
export function createAgentTool(profiles: readonly DelegationProfileInfo[] = []) {
  const tool = defineTool({
    name: 'agent',
    description:
      'Delegate a self-contained task to a sub-agent with a fresh context and the same tools. It cannot see this conversation, so put everything it needs in the prompt. Returns its final report. Good for broad searches and independent subtasks.' +
      profileListText(profiles),
    schema: z.object({
      prompt: z.string().min(1).describe('Complete task description, including what to report back'),
      description: z.string().optional().describe('3-6 word label for the task'),
      profile: profileParam(profiles),
    }),
    aliases: { task: 'prompt', instructions: 'prompt', message: 'prompt', title: 'description', name: 'description', subagent_type: 'profile', agent_type: 'profile', role: 'profile', type: 'profile' },
    risk: 'read',
    internal: true,
    concurrencySafe: true,
    summarize: (a) => `Sub-agent${a.profile ? ` (${a.profile})` : ''}: ${clip(a.description ?? a.prompt, 100)}`,
    async execute(args, ctx): Promise<ToolResult> {
      const spawn = ctx.services.spawnSubagent;
      if (!spawn) return { isError: true, content: 'Sub-agents are not available here (depth limit reached). Do the task yourself.' };
      const res = await spawn({ prompt: args.prompt, description: args.description ?? clip(args.prompt, 60), toolCallId: ctx.toolCallId, signal: ctx.signal, ...(args.profile ? { profile: args.profile } : {}) });
      const note = res.status === 'completed' ? '' : `\n[Sub-agent ended with status: ${res.status}]`;
      return {
        content: truncateMiddle(res.report || '(the sub-agent returned no report)', ctx.maxOutputChars).text + note,
        isError: !res.ok,
        meta: { subagentId: res.subagentId, status: res.status, usage: res.usage, ...(res.profile ? { profile: res.profile } : {}) },
      };
    },
  });
  delegationTools.add(tool);
  return tool;
}

/** The `batch` tool, describing the given profiles to the model. */
export function createBatchTool(profiles: readonly DelegationProfileInfo[] = []) {
  const tool = defineTool({
    name: 'batch',
    description:
      'Run several independent sub-agent tasks in parallel and get all their reports. Each task gets a fresh context, so each prompt must be self-contained. Use when subtasks do not depend on each other.' +
      (profiles.length ? `\nEach task may set "profile" (${profiles.map((p) => p.name).join(', ')}); see the agent tool for what each profile does.` : ''),
    schema: z.object({
      tasks: z
        .array(
          z.preprocess(
            (v) => (typeof v === 'string' ? { prompt: v } : v),
            z.object({ prompt: z.string().min(1), description: z.string().optional(), profile: profileParam(profiles) }),
          ),
        )
        .min(1)
        .max(50)
        .describe('Tasks to run'),
      concurrency: z.number().int().min(1).max(32).optional().describe('Max tasks running at once'),
    }),
    aliases: { prompts: 'tasks', agents: 'tasks', jobs: 'tasks', parallel: 'concurrency' },
    risk: 'read',
    internal: true,
    concurrencySafe: false,
    summarize: (a) => `Run ${a.tasks.length} sub-agents in parallel`,
    async execute(args, ctx): Promise<ToolResult> {
      const spawn = ctx.services.spawnSubagent;
      if (!spawn) return { isError: true, content: 'Sub-agents are not available here (depth limit reached). Do the tasks yourself.' };
      const limit = Math.min(args.concurrency ?? ctx.services.subagentConcurrency ?? 4, ctx.services.subagentConcurrency ?? 32);
      const results = await mapLimit(args.tasks, limit, async (task, i) => {
        if (ctx.signal.aborted) return { ok: false, status: 'aborted', report: '', subagentId: '', usage: null };
        try {
          return await spawn({
            prompt: task.prompt,
            description: task.description ?? `task ${i + 1}: ${clip(task.prompt, 50)}`,
            toolCallId: ctx.toolCallId,
            signal: ctx.signal,
            ...(task.profile ? { profile: task.profile } : {}),
          });
        } catch (err) {
          return { ok: false, status: 'error', report: errorMessage(err), subagentId: '', usage: null };
        }
      });
      const per = Math.max(1500, Math.floor(ctx.maxOutputChars / results.length) - 80);
      const body = results
        .map((r, i) => {
          const task = args.tasks[i]!;
          const label = `${task.description ? `: ${task.description}` : ''}${task.profile ? ` [${task.profile}]` : ''}`;
          return `## Task ${i + 1}${label} — ${r.status}\n${truncateMiddle(r.report || '(no report)', per).text}`;
        })
        .join('\n\n');
      const failed = results.filter((r) => !r.ok).length;
      return {
        content: `${results.length - failed}/${results.length} tasks completed.\n\n${body}`,
        isError: failed === results.length,
        meta: { results: results.map((r, i) => ({ ok: r.ok, status: r.status, subagentId: r.subagentId, ...(args.tasks[i]!.profile ? { profile: args.tasks[i]!.profile } : {}) })) },
      };
    },
  });
  delegationTools.add(tool);
  return tool;
}

/** The default `agent` tool (no profiles listed; an agent replaces it with one that lists its profiles). */
export const agentTool = createAgentTool();
export const batchTool = createBatchTool();

// -------------------------------------------------------------------- ask_user

export const askUserTool = defineTool({
  name: 'ask_user',
  description: 'Ask the user a question and wait for the answer. Use only when you cannot proceed without a decision or missing information. Offer options when the choices are known.',
  schema: z.object({
    question: z.string().min(1),
    options: z.array(z.string()).max(8).optional().describe('Suggested answers'),
    allow_multiple: z.boolean().optional().describe('Allow selecting more than one option'),
  }),
  aliases: { prompt: 'question', message: 'question', choices: 'options', multi_select: 'allow_multiple', multiple: 'allow_multiple' },
  risk: 'read',
  internal: true,
  concurrencySafe: false,
  summarize: (a) => `Ask: ${clip(a.question, 120)}`,
  async execute(args, ctx): Promise<ToolResult> {
    const ask = ctx.services.askUser;
    if (!ask) return { content: 'No user is available to answer right now. Proceed with your best judgement and state the assumption you made.', meta: { unavailable: true } };
    const res = await ask({ toolCallId: ctx.toolCallId, question: args.question, options: args.options ?? [], allowMultiple: args.allow_multiple ?? false, signal: ctx.signal });
    if (res.timedOut) return { content: 'Nobody answered the question in time. Proceed with your best judgement and state the assumption you made, or stop.', meta: { cancelled: true, timedOut: true } };
    if (res.cancelled) return { content: 'The user dismissed the question without answering. Proceed with your best judgement or stop.', meta: { cancelled: true } };
    const answer = Array.isArray(res.answer) ? res.answer.join(', ') : res.answer;
    return { content: `User answered: ${answer}`, meta: { answer: res.answer } };
  },
});
