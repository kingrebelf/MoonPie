import picomatch from 'picomatch';
import { z } from 'zod';
import type { LlmClient } from '../llm/client.js';
import { parseLenientJson } from '../llm/json-repair.js';
import { addUsage, emptyUsage, type Usage } from '../types.js';
import { clip } from '../util/truncate.js';
import type { PlanSubtask, SwarmMode, SwarmPlan } from './types.js';

const list = z.preprocess((value) => (typeof value === 'string' ? (value.trim() ? value.split(/[,\n]/).map((part) => part.trim()).filter(Boolean) : []) : value ?? []), z.array(z.string()));

/** The planner's JSON, as lenient as small models need: snake or camel case, strings for lists, missing optionals. */
const SubtaskSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== 'object' || raw === null) return raw;
    const value = raw as Record<string, unknown>;
    return {
      ...value,
      dependsOn: value.dependsOn ?? value.depends_on ?? value.deps ?? value.after ?? [],
      goal: value.goal ?? value.task ?? value.description ?? value.prompt,
      title: value.title ?? value.name ?? value.label,
      size: typeof value.size === 'string' ? value.size.toLowerCase() : value.size,
    };
  },
  z.object({
    id: z.union([z.string(), z.number()]).transform(String).optional(),
    title: z.string().min(1).max(200),
    goal: z.string().min(1),
    context: z.string().default(''),
    reads: list,
    writes: list,
    dependsOn: z.preprocess((value) => (Array.isArray(value) ? value.map(String) : value), list),
    size: z.enum(['small', 'medium', 'large']).catch('medium'),
  }),
);

const PlanSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== 'object' || raw === null) return raw;
    const value = raw as Record<string, unknown>;
    return {
      ...value,
      sharedContext: value.sharedContext ?? value.shared_context ?? value.context ?? '',
      subtasks: value.subtasks ?? value.tasks ?? value.steps ?? [],
      integration: value.integration ?? value.check ?? value.verify ?? '',
      split: typeof value.split === 'string' ? value.split.toLowerCase() === 'true' || value.split.toLowerCase() === 'yes' : value.split,
    };
  },
  z.object({
    split: z.boolean(),
    reason: z.string().default(''),
    sharedContext: z.string().default(''),
    subtasks: z.array(SubtaskSchema).default([]),
    integration: z.string().default(''),
  }),
);

export interface PlanProblem {
  message: string;
}

/**
 * Validate and normalise a parsed plan: ids unique, dependencies known and acyclic, and no two subtasks that may run
 * at the same time (no path between them in the DAG) declare overlapping write scopes. Returns the plan or the
 * problems, phrased so the model can fix them.
 */
export function validatePlan(raw: unknown, options: { maxSubtasks: number }): { ok: true; plan: SwarmPlan } | { ok: false; problems: string[] } {
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.slice(0, 6).map((issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}`) };
  }
  const value = parsed.data;
  const problems: string[] = [];
  const subtasks: PlanSubtask[] = value.subtasks.map((task, index) => ({
    id: (task.id ?? `t${index + 1}`).trim().replace(/[^A-Za-z0-9_-]/g, '-') || `t${index + 1}`,
    title: clip(task.title.trim(), 120),
    goal: task.goal.trim(),
    context: task.context.trim(),
    reads: task.reads.map(normalizePath).filter(Boolean),
    writes: task.writes.map(normalizePath).filter(Boolean),
    dependsOn: task.dependsOn.map((dep) => dep.trim()).filter(Boolean),
    size: task.size,
  }));
  const ids = new Set<string>();
  for (const task of subtasks) {
    if (ids.has(task.id)) problems.push(`subtask id "${task.id}" is used twice; give every subtask its own id`);
    ids.add(task.id);
  }
  for (const task of subtasks) {
    task.dependsOn = task.dependsOn.filter((dep) => dep !== task.id);
    for (const dep of task.dependsOn) if (!ids.has(dep)) problems.push(`subtask "${task.id}" depends on "${dep}", which is not in the plan`);
  }
  if (value.split) {
    if (subtasks.length < 2) problems.push('split is true but there are fewer than 2 subtasks; either give 2 or more subtasks or set split to false');
    if (subtasks.length > options.maxSubtasks) problems.push(`there are ${subtasks.length} subtasks; use at most ${options.maxSubtasks}`);
  }
  if (problems.length === 0) {
    const cycle = findCycle(subtasks);
    if (cycle) problems.push(`the dependencies form a cycle (${cycle.join(' -> ')}); remove one of these dependencies`);
  }
  if (problems.length === 0 && value.split) {
    const reach = reachability(subtasks);
    for (let i = 0; i < subtasks.length; i += 1) {
      for (let j = i + 1; j < subtasks.length; j += 1) {
        const a = subtasks[i] as PlanSubtask;
        const b = subtasks[j] as PlanSubtask;
        if (reach.get(a.id)?.has(b.id) || reach.get(b.id)?.has(a.id)) continue;
        const clash = overlap(a.writes, b.writes);
        if (clash) problems.push(`"${a.id}" and "${b.id}" can run at the same time but both write ${clash}; give that file to one of them, or make one depend on the other`);
      }
    }
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 8) };
  return {
    ok: true,
    plan: { split: value.split && subtasks.length >= 2, reason: value.reason.trim(), sharedContext: value.sharedContext.trim(), subtasks: value.split ? subtasks : [], integration: value.integration.trim() },
  };
}

function normalizePath(path: string): string {
  return path.trim().replace(/^\.\//, '').replace(/\\/g, '/');
}

/** A path two write scopes share (exact, or one glob matching the other's path), or null. */
export function overlap(a: string[], b: string[]): string | null {
  for (const left of a) {
    for (const right of b) {
      if (left === right) return left;
      if (picomatch.isMatch(right, left, { dot: true }) || picomatch.isMatch(left, right, { dot: true })) return left.length >= right.length ? right : left;
      // Two globs: compare their static prefixes (src/** vs src/api/*.ts).
      const staticA = left.split(/[*?[{]/)[0] ?? '';
      const staticB = right.split(/[*?[{]/)[0] ?? '';
      if ((left !== staticA || right !== staticB) && (staticA.startsWith(staticB) || staticB.startsWith(staticA)) && (left.includes('**') || right.includes('**'))) return left.includes('**') ? left : right;
    }
  }
  return null;
}

export function findCycle(tasks: PlanSubtask[]): string[] | null {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (state.get(dep) === 1) return [...stack.slice(stack.indexOf(dep)), dep];
      if (!state.get(dep)) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const task of tasks) {
    if (!state.get(task.id)) {
      const found = visit(task.id);
      if (found) return found;
    }
  }
  return null;
}

/** id -> every id it (transitively) depends on. */
function reachability(tasks: PlanSubtask[]): Map<string, Set<string>> {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const memo = new Map<string, Set<string>>();
  const of = (id: string): Set<string> => {
    const known = memo.get(id);
    if (known) return known;
    const out = new Set<string>();
    memo.set(id, out);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      out.add(dep);
      for (const deeper of of(dep)) out.add(deeper);
    }
    return out;
  };
  for (const task of tasks) of(task.id);
  return memo;
}

/** Layers of the DAG: every task in layer n depends only on tasks in earlier layers. The plan width is the widest layer. */
export function layers(tasks: PlanSubtask[]): string[][] {
  const done = new Set<string>();
  const out: string[][] = [];
  let left = [...tasks];
  while (left.length) {
    const ready = left.filter((task) => task.dependsOn.every((dep) => done.has(dep)));
    if (ready.length === 0) break;
    out.push(ready.map((task) => task.id));
    for (const task of ready) done.add(task.id);
    left = left.filter((task) => !done.has(task.id));
  }
  return out;
}

export const PLANNER_SYSTEM = `You split software and research tasks for a team of parallel AI workers. Reply with ONE JSON object and nothing else.

Split only when parts can really run at the same time on different files (for example: several modules, several documents, tests for several packages). Do NOT split small tasks, questions, single-file edits, or work that must happen step by step: then answer {"split": false, "reason": "..."}.

JSON shape:
{"split": true, "reason": "why", "shared_context": "facts every worker needs (conventions, interfaces, decisions)", "subtasks": [{"id": "t1", "title": "short", "goal": "what done means, self-contained", "context": "facts only this worker needs", "reads": ["paths or globs"], "writes": ["paths or globs it may change"], "depends_on": [], "size": "small|medium|large"}], "integration": "how to check the result, e.g. which tests to run"}

Rules: each worker sees only shared_context and its own subtask. Two subtasks without a dependency between them must not write the same file. Use depends_on only when a subtask needs another's result. Prefer 2 to 6 subtasks.`;

export interface PlanRequest {
  task: string;
  mode: SwarmMode;
  /** Most subtasks the plan may have. */
  maxSubtasks: number;
  /** Workspace facts: a file listing, project instructions. */
  workspace: string;
  llm: LlmClient;
  signal?: AbortSignal;
  /** Repair attempts after an invalid plan. Default 2. */
  repairs?: number;
  extraBody?: Record<string, unknown>;
}

export interface PlanResult {
  plan: SwarmPlan;
  attempts: number;
  usage: Usage;
  /** Set when no valid plan came back: the swarm runs one agent. */
  fallbackReason?: string;
}

/** Ask the model for a plan; validate it; send the problems back and ask again (`repairs` times). */
export async function planTask(req: PlanRequest): Promise<PlanResult> {
  let usage = emptyUsage();
  const modeLine =
    req.mode === 'always'
      ? 'The user asked for parallel workers: split the task into 2 or more subtasks unless that is impossible.'
      : 'Decide whether splitting is worthwhile.';
  const messages: { role: 'system' | 'user' | 'assistant'; content: string }[] = [
    { role: 'system', content: PLANNER_SYSTEM },
    { role: 'user', content: `${modeLine} At most ${req.maxSubtasks} subtasks.\n\n## Workspace\n${clip(req.workspace, 6000)}\n\n## Task\n${req.task}` },
  ];
  const attempts = 1 + (req.repairs ?? 2);
  let lastProblems: string[] = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const res = await req.llm.stream({ messages, maxTokens: 4000, temperature: 0.2, signal: req.signal, extraBody: req.extraBody });
    usage = addUsage(usage, res.usage);
    const text = res.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    const parsed = parseLenientJson(text);
    const checked = parsed.ok ? validatePlan(parsed.value, { maxSubtasks: req.maxSubtasks }) : { ok: false as const, problems: [`the reply is not JSON (${parsed.error ?? 'parse error'}); reply with one JSON object only`] };
    if (checked.ok) return { plan: checked.plan, attempts: attempt, usage };
    lastProblems = checked.problems;
    messages.push({ role: 'assistant', content: clip(text, 6000) || '(empty)' }, { role: 'user', content: `That plan has problems:\n- ${checked.problems.join('\n- ')}\nReply with the corrected JSON object only.` });
  }
  return {
    plan: { split: false, reason: `no valid plan (${lastProblems.join('; ')})`, sharedContext: '', subtasks: [], integration: '' },
    attempts,
    usage,
    fallbackReason: lastProblems.join('; '),
  };
}
