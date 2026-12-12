/**
 * Mock agent host: projects, files, sessions with a scripted agent, and fleets. It answers the same routes, status
 * codes and shapes as `apps/server/src/agents/routes.ts`, and the session stream carries the real envelope
 * (`AgentStreamEvent`) around real-shaped harness events. Everything advances on the world tick.
 */
import {
  FileWriteSchema, FleetCreateSchema, PERMISSION_MODE_RANK, PermissionAnswerSchema, ProjectCreateSchema, ProjectHooksUpdateSchema, ProjectUpdateSchema, QuestionAnswerSchema,
  SessionCreateSchema, SessionMessageSchema, SessionPatchSchema,
  PLAN_OPTIONS, parsePlanAnswer,
} from '@moonpie/shared';
import type {
  AgentHarnessEvent, AgentPermissionMode, AgentPermissionRequest, AgentQuestion, AgentRunSummary, AgentSession, AgentSessionContext, AgentSessionState, AgentStreamEvent,
  AgentTranscript, AgentUsage, AgentsInfo, FileContent, FileNode, FileWriteResult, Fleet, FleetResult, FleetStreamEvent, FleetTask, HookSpec, Project, SandboxInfo,
  SessionMessageResult, UploadResult,
} from '@moonpie/shared';
import type { z } from 'zod';
import { binary, err, json, sse } from './router';
import type { Ctx, Handler, MockFlags, Router } from './router';
import { makeRng } from './rng';
import type { Rng } from './rng';
import { FLEET_PROMPTS, SEED_PROJECTS, TEMPLATES, TEMPLATE_FILES, TEXT_POOL, THINKING_POOL, TODO_SETS, languageOf, placeholderContent } from './seed-agents';
import { actor, mockState } from './state';
import { LLM_DEFAULT } from './world';
import type { World } from './world';

// ---------------------------------------------------------------- records

interface FileRec {
  content: string;
  binary: boolean;
  /** Epoch seconds. */
  modified_at: number;
}
interface ProjectRec {
  /** `owner` may be `SELF`; `session_count`, `size_bytes` and `file_count` are filled in by `projectApi`. */
  row: Project;
  files: Map<string, FileRec>;
  dirs: Set<string>;
}

type Todo = AgentTranscript['todos'][number];
type ToolKind = 'plain' | 'todo' | 'ask_user' | 'subagent';

interface ToolStep {
  kind: ToolKind;
  name: string;
  args: Record<string, unknown>;
  summary: string;
  risk: AgentPermissionRequest['risk'];
  output: string;
  ok: boolean;
  meta?: Record<string, unknown>;
  /** Seconds the tool takes. */
  dur: number;
  /** bash stdout, sent as `tool_call_progress` before the result. */
  progress?: string;
  dangerous: boolean;
  reason: string;
  rule: string | null;
  todos?: Todo[];
  question?: { question: string; options: string[]; allowMultiple: boolean; kind?: 'plan' };
  /** A file the tool writes when it succeeds. */
  effect?: { path: string; content: string };
}

interface Turn {
  thinking: string;
  text: string;
  tools: ToolStep[];
  retry?: boolean;
  /** The LLM call of this turn fails with this message. */
  fail?: string;
}

type HarnessStatus = 'idle' | 'thinking' | 'streaming' | 'running_tools' | 'waiting_permission' | 'waiting_user' | 'compacting' | 'done' | 'error' | 'aborted';

interface Run {
  turns: Turn[];
  ti: number;
  phase: 'start' | 'thinking' | 'text' | 'tool';
  pos: number;
  msgId: string;
  callIds: string[];
  tool: number;
  started: boolean;
  progressed: boolean;
  wait: number;
  t0: number;
  /** Set when the pending tool was denied: the feedback text. */
  denied: string | null;
  /** Set when the pending question was answered. */
  answer: string | null;
  finalText: string;
}

interface SessRec {
  row: AgentSession;
  project: ProjectRec;
  log: AgentStreamEvent[];
  subs: Set<(ev: AgentStreamEvent) => void>;
  messages: Record<string, unknown>[];
  todos: Todo[];
  agentId: string;
  hseq: number;
  status: HarnessStatus;
  activity: string;
  run: Run | null;
  rules: Set<string>;
  steer: string[];
  /** Keeps starting new runs on its own so the UI always has something moving. */
  demo: boolean;
  restartAt: number;
  /** Seeding only: approve permission prompts at once and shift the clock into the past. */
  autoApprove: boolean;
  offset: number;
  rng: Rng;
  context: number;
  lastPrompt: number;
  finalText: string;
  deleted: boolean;
}

type Flavor = 'full' | 'short' | 'risky' | 'question' | 'subagent' | 'fail';

interface TaskRec {
  task: FleetTask;
  sess: SessRec | null;
  flavor: Flavor | null;
  text: string;
  usage: AgentUsage;
}
interface FleetRec {
  fleet: Omit<Fleet, 'tasks' | 'counts' | 'totals' | 'sessions'>;
  tasks: TaskRec[];
  per: { template?: string | undefined; name_prefix?: string | undefined; network?: Project['network'] | undefined } | null;
  cancelling: boolean;
  rng: Rng;
  deleted: boolean;
}

/** Owner of everything the signed-in mock user "created": resolved to the current user when a row is sent. */
const SELF = '@me';
const BUSY: readonly AgentSessionState[] = ['queued', 'running', 'awaiting_permission', 'awaiting_input'];
const MAX_MODE: AgentPermissionMode = 'auto';
const CONTEXT_WINDOW = 32_768;
const MB = 1024 * 1024;
const EMPTY_ZIP = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

const SANDBOX: SandboxInfo = {
  backend: 'bubblewrap', secure: true, exec_available: true, cgroup_limits: true, network_modes: ['none', 'egress'],
  detail: 'bubblewrap: commands see a read-only system and the project directory only; own pid, ipc, uts and user namespaces; outbound HTTP(S) to public addresses only, through the guarded proxy; rlimits and cgroup quotas.',
};

const zeroUsage = (): AgentUsage => ({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0 });
const camelUsage = (u: AgentUsage): Record<string, number> => ({ promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens, cachedTokens: u.cached_tokens, totalTokens: u.total_tokens, requests: u.requests });
const byteLength = (s: string): number => new TextEncoder().encode(s).length;
const labelOf = (prompt: string): string => (prompt.split('\n').find((line) => line.trim() !== '') ?? prompt).trim().slice(0, 80);
const lineCount = (s: string): number => (s === '' ? 0 : s.split('\n').length - (s.endsWith('\n') ? 1 : 0));

/** A unified diff of one changed region, with three lines of context, in the shape the harness reports. */
function makeDiff(path: string, before: string, after: string): string {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after === '' ? [] : after.replace(/\n$/, '').split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const from = Math.max(0, head - 3);
  const aEnd = Math.min(a.length, a.length - tail + 3);
  const bEnd = Math.min(b.length, b.length - tail + 3);
  const lines: string[] = [];
  for (let i = from; i < head; i++) lines.push(` ${a[i] ?? ''}`);
  for (let i = head; i < a.length - tail; i++) lines.push(`-${a[i] ?? ''}`);
  for (let i = head; i < b.length - tail; i++) lines.push(`+${b[i] ?? ''}`);
  for (let i = a.length - tail; i < aEnd; i++) lines.push(` ${a[i] ?? ''}`);
  return `Index: ${path}\n===================================================================\n--- ${path}\t\n+++ ${path}\t\n@@ -${a.length ? from + 1 : 0},${aEnd - from} +${b.length ? from + 1 : 0},${bEnd - from} @@\n${lines.join('\n')}\n`;
}

export function registerAgents(router: Router, world: World, flags: MockFlags): void {
  const projects = new Map<string, ProjectRec>();
  const sessions = new Map<string, SessRec>();
  const fleets = new Map<string, FleetRec>();
  const rng = makeRng('agents');
  let seq = 0;
  const nid = (prefix: string, len = 10): string => `${prefix}_${(++seq).toString(36).padStart(3, '0')}${rng.id(len)}`;

  const role = (): string => mockState.user?.role ?? flags.role;
  const me = (): string => `user:${mockState.user?.id ?? 'usr_mock_owner'}`;
  const ownerOf = (owner: string): string => (owner === SELF ? me() : owner);
  const clock = (rec?: SessRec): number => world.now + (rec?.offset ?? 0);
  const secs = (ms: number): number => Math.round(ms) / 1000;

  // ---------------------------------------------------------------- projects and files

  function addProject(row: Project, files: Record<string, string | null>, modifiedMs: number): ProjectRec {
    const rec: ProjectRec = { row, files: new Map(), dirs: new Set(['.moonpie', '.moonpie/sessions']) };
    let i = 0;
    for (const [path, content] of Object.entries(files)) {
      rec.files.set(path, { content: content ?? placeholderContent(path, row.name), binary: false, modified_at: secs(modifiedMs - (i++ % 7) * 5_400_000) });
    }
    projects.set(row.id, rec);
    return rec;
  }
  function newProject(name: string, description: string, origin: Project['origin'], network: Project['network'], files: Record<string, string | null>): ProjectRec {
    const now = secs(world.now);
    const row: Project = {
      id: nid('prj', 12), name, description, origin, created_by: me(), created_at: now, updated_at: now, owner: SELF, shared_with: [], network,
      size_bytes: 0, file_count: 0, over_quota: false, quota: { max_bytes: 1024 * MB, max_files: 20_000 }, session_count: 0, mcp_servers: [], deleted_at: null,
    };
    return addProject(row, files, world.now);
  }
  function projectApi(rec: ProjectRec): Project {
    let size = 0;
    for (const f of rec.files.values()) size += byteLength(f.content);
    let count = 0;
    for (const s of sessions.values()) if (!s.deleted && s.project === rec) count++;
    return {
      ...rec.row, owner: ownerOf(rec.row.owner), created_by: rec.row.created_by === SELF ? me() : rec.row.created_by, shared_with: [...rec.row.shared_with],
      size_bytes: rec.row.over_quota ? Math.max(size, rec.row.quota.max_bytes + 3 * MB) : size, file_count: rec.files.size, session_count: count,
      mcp_servers: rec.row.mcp_servers.map((m) => ({ ...m })), quota: { ...rec.row.quota },
    };
  }
  function parentDirs(path: string): string[] {
    const parts = path.split('/');
    const out: string[] = [];
    for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
    return out;
  }
  function isDir(rec: ProjectRec, path: string): boolean {
    if (path === '' || rec.dirs.has(path)) return true;
    for (const p of rec.files.keys()) if (p.startsWith(`${path}/`)) return true;
    return false;
  }
  function treeOf(rec: ProjectRec, path: string, depth: number): FileNode | null {
    if (!isDir(rec, path)) return null;
    const build = (dir: string, left: number): FileNode => {
      const prefix = dir === '' ? '' : `${dir}/`;
      const node: FileNode = { path: dir, name: dir.slice(dir.lastIndexOf('/') + 1), type: 'dir', size: 0, modified_at: rec.row.created_at };
      const dirNames = new Set<string>();
      const fileNodes: FileNode[] = [];
      for (const d of rec.dirs) if (d.startsWith(prefix) && d !== dir) dirNames.add((d.slice(prefix.length).split('/')[0] ?? ''));
      for (const [p, f] of rec.files) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        const cut = rest.indexOf('/');
        if (cut >= 0) dirNames.add(rest.slice(0, cut));
        else fileNodes.push({ path: p, name: rest, type: 'file', size: byteLength(f.content), modified_at: f.modified_at });
        if (f.modified_at > node.modified_at) node.modified_at = f.modified_at;
      }
      if (left > 0) {
        const dirsSorted = [...dirNames].filter(Boolean).sort((x, y) => x.localeCompare(y)).map((name) => build(prefix + name, left - 1));
        node.children = [...dirsSorted, ...fileNodes.sort((x, y) => x.name.localeCompare(y.name))];
      }
      return node;
    };
    return build(path, depth);
  }
  function writeFile(rec: ProjectRec, path: string, content: string, at = world.now, isBinary = false): boolean {
    const created = !rec.files.has(path);
    rec.files.set(path, { content, binary: isBinary, modified_at: secs(at) });
    rec.row.updated_at = Math.max(rec.row.updated_at, secs(at));
    return created;
  }

  // ---------------------------------------------------------------- session stream

  function sessionApi(rec: SessRec): AgentSession {
    const r = rec.row;
    return {
      ...r, owner: ownerOf(r.owner), usage: { ...r.usage }, pending_permissions: r.pending_permissions.map((p) => ({ ...p })), pending_questions: r.pending_questions.map((q) => ({ ...q })),
      sandbox: { backend: SANDBOX.backend, secure: SANDBOX.secure, network: rec.project.row.network }, options: { ...r.options },
    };
  }
  function publish(rec: SessRec, make: (base: { seq: number; time: number; session_id: string }) => AgentStreamEvent): void {
    rec.row.last_seq += 1;
    rec.row.updated_at = secs(clock(rec));
    const ev = make({ seq: rec.row.last_seq, time: clock(rec), session_id: rec.row.id });
    rec.log.push(ev);
    if (rec.log.length > 5000) rec.log.splice(0, rec.log.length - 4000);
    for (const fn of [...rec.subs]) fn(ev);
  }
  const sessionEvent = (rec: SessRec): void => publish(rec, (base) => ({ ...base, kind: 'session', session: { ...sessionApi(rec), last_seq: base.seq } }));
  /** Publish one harness event. `child` makes it an event of a sub-agent that bubbled up. */
  function h(rec: SessRec, payload: { type: string } & Record<string, unknown>, child?: { id: string; seq: number }): void {
    const ts = clock(rec);
    const event: AgentHarnessEvent = {
      id: nid('evt', 14), seq: child ? child.seq : ++rec.hseq, ts, agentId: child ? child.id : rec.agentId, ...(child ? { parentAgentId: rec.agentId } : {}),
      rootAgentId: rec.agentId, sessionId: rec.row.id, ...payload,
    };
    publish(rec, (base) => ({ ...base, time: ts, kind: 'agent', event }));
  }
  function setStatus(rec: SessRec, status: HarnessStatus, detail?: string): void {
    if (rec.status === status) return;
    h(rec, { type: 'status_changed', status, previous: rec.status, ...(detail ? { detail } : {}) });
    rec.status = status;
  }

  // ---------------------------------------------------------------- scripts

  function pickFile(rec: SessRec): string {
    const paths = [...rec.project.files.keys()];
    const code = paths.filter((p) => /\.(ts|mjs|js|py)$/.test(p) && !/test/.test(p));
    return rec.rng.pick(code.length ? code : paths.length ? paths : ['MOONPIE.md']);
  }
  function testCommand(rec: SessRec): [string, string] {
    const f = rec.project.files;
    if ([...f.keys()].some((p) => p.endsWith('.py'))) return ['python3 -m unittest -q', '----------------------------------------------------------------------\nRan 8 tests in 0.042s\n\nOK\n'];
    if (f.has('index.test.mjs')) return ['node --test', '✔ greets (0.6ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0\n'];
    return ['npm test', ' RUN  v5.1.1\n\n ✓ test/items.test.ts (6 tests) 41ms\n ✓ test/users.test.ts (8 tests) 63ms\n\n Test Files  2 passed (2)\n      Tests  14 passed (14)\n   Duration  1.12s\n'];
  }
  const tool = (step: Partial<ToolStep> & Pick<ToolStep, 'name' | 'args' | 'summary' | 'risk' | 'output'>): ToolStep => ({ kind: 'plain', ok: true, dur: 1, dangerous: false, reason: '', rule: null, ...step });
  function readStep(rec: SessRec, path: string): ToolStep {
    const body = rec.project.files.get(path)?.content ?? placeholderContent(path, rec.project.row.name);
    const lines = body.replace(/\n$/, '').split('\n');
    return tool({ name: 'read', args: { path }, summary: `Read ${path}`, risk: 'read', output: lines.map((l, i) => `${String(i + 1).padStart(4)}\t${l}`).join('\n'), meta: { path, totalLines: lines.length, startLine: 1, endLine: lines.length } });
  }
  function editStep(rec: SessRec, path: string): ToolStep {
    const before = rec.project.files.get(path)?.content ?? placeholderContent(path, rec.project.row.name);
    const lines = before.split('\n');
    const at = Math.max(0, lines.findIndex((l, i) => i >= 1 && l.trim() !== ''));
    const lang = languageOf(path);
    const note = lang === 'py' || lang === 'bash' || lang === 'toml' ? '# checked: inputs are validated before use' : lang === 'md' || lang === 'text' ? 'Checked on this pass.' : '// checked: inputs are validated before use';
    const old = lines[at] ?? '';
    const after = [...lines.slice(0, at + 1), note, ...lines.slice(at + 1)].join('\n');
    return tool({
      name: 'edit', args: { path, old_string: old, new_string: `${old}\n${note}` }, summary: `Edit ${path}`, risk: 'write', output: `Edited ${path} (1 replacement).`,
      meta: { path, replacements: 1, created: false, diff: makeDiff(path, before, after) }, reason: `Writes ${path}.`, rule: 'edit(**)', effect: { path, content: after },
    });
  }
  function writeStep(rec: SessRec, path: string, content: string): ToolStep {
    const before = rec.project.files.get(path)?.content ?? null;
    const n = lineCount(content);
    return tool({
      name: 'write', args: { path, content }, summary: `Write ${path} (${n} ${n === 1 ? 'line' : 'lines'})`, risk: 'write',
      output: `${before === null ? 'Created' : 'Wrote'} ${path} (${n} lines, ${byteLength(content)} bytes).`, meta: { path, created: before === null, diff: makeDiff(path, before ?? '', content) },
      reason: `Writes ${path}.`, rule: 'write(**)', effect: { path, content },
    });
  }
  function bashStep(command: string, output: string, extra: Partial<ToolStep> = {}): ToolStep {
    const word = command.trim().split(/\s+/)[0] ?? 'sh';
    return tool({
      name: 'bash', args: { command }, summary: `Run: ${command}`, risk: 'exec', output: output.trim() || '(no output)', progress: output, dur: 3,
      meta: { exitCode: 0, timedOut: false, aborted: false, durationMs: 1800 }, reason: `Runs a command: runs ${word}.`, rule: `bash(${word}:*)`, ...extra,
    });
  }
  function todoStep(todos: Todo[]): ToolStep {
    const done = todos.filter((t) => t.status === 'completed').length;
    return tool({ kind: 'todo', name: 'todo_write', args: { todos }, summary: `Update the plan (${done}/${todos.length} done)`, risk: 'read', output: `Plan updated: ${done} of ${todos.length} done.`, meta: { todos }, todos, dur: 0 });
  }
  const todoSet = (r: Rng, set: number, done: number): Todo[] =>
    (TODO_SETS[set % TODO_SETS.length] as string[]).map((content, i) => ({ id: `todo_${i + 1}`, content, status: i < done ? 'completed' : i === done ? 'in_progress' : 'pending' }));

  function buildScript(rec: SessRec, prompt: string, flavor: Flavor): Turn[] {
    const r = rec.rng;
    const think = (): string => r.pick(THINKING_POOL);
    const say = (): string => r.pick(TEXT_POOL);
    const file = pickFile(rec);
    const [cmd, out] = testCommand(rec);
    if (rec.row.permission_mode === 'plan') {
      // Plan mode: look around, present a plan, then carry it out once approved (answer route).
      const plan = `## Plan: ${labelOf(prompt)}\n\n1. Change \`${file}\` (one small, focused edit).\n2. Write down what changed in \`notes/plan-result.md\`.\n3. Run \`${cmd}\` to check nothing broke.\n`;
      return [
        { thinking: think(), text: 'Plan mode: I will look around first and change nothing until you approve.', tools: [readStep(rec, file)] },
        {
          thinking: 'I know enough to propose a plan.', text: '',
          tools: [tool({
            kind: 'ask_user', name: 'exit_plan', args: { plan }, summary: `Present plan: Plan: ${labelOf(prompt)}`, risk: 'read', output: '',
            question: { question: plan, options: [...PLAN_OPTIONS], allowMultiple: false, kind: 'plan' }, dur: 0,
          })],
        },
        { thinking: '', text: 'Carrying out the approved plan.', tools: [writeStep(rec, 'notes/plan-result.md', `# ${labelOf(prompt)}\n\nDone as planned.\n`)] },
        { thinking: '', text: `Done. I followed the plan and noted the result in \`notes/plan-result.md\`. \`${cmd}\` passes.`, tools: [] },
      ];
    }
    const slug = labelOf(prompt).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'task';
    const notePath = `notes/${slug}.md`;
    const note = `# ${labelOf(prompt)}\n\n- Read \`${file}\` and the tests next to it.\n- The change is small and covered by the existing suite.\n- Nothing else was touched.\n`;
    const summary = `Done. I read \`${file}\`, made the change and wrote down what I did in \`${notePath}\`.\n\n- \`${file}\`: one small edit\n- \`${cmd}\`: passes`;
    if (flavor === 'fail') {
      return [
        { thinking: think(), text: '', tools: [readStep(rec, file)] },
        { thinking: '', text: '', tools: [], retry: true, fail: 'the model server answered HTTP 503 three times in a row: no slot became free' },
      ];
    }
    if (flavor === 'short') {
      return [
        { thinking: think(), text: '', tools: [readStep(rec, file)] },
        { thinking: '', text: say(), tools: [writeStep(rec, notePath, note)] },
        { thinking: think(), text: summary, tools: [] },
      ];
    }
    if (flavor === 'question') {
      return [
        {
          thinking: 'The request can be read two ways. Asking is cheaper than guessing wrong and redoing the work.', text: '',
          tools: [tool({
            kind: 'ask_user', name: 'ask_user', args: { question: 'Which output format should the pipeline write?', options: ['Parquet', 'JSON lines', 'Both'] }, summary: 'Ask: Which output format should the pipeline write?', risk: 'read', output: '',
            question: { question: 'Which output format should the pipeline write?', options: ['Parquet', 'JSON lines', 'Both'], allowMultiple: false }, dur: 0,
          })],
        },
        { thinking: think(), text: say(), tools: [writeStep(rec, notePath, note)] },
        { thinking: '', text: summary, tools: [] },
      ];
    }
    const set = r.int(0, TODO_SETS.length - 1);
    const turns: Turn[] = [
      { thinking: think(), text: 'I will start by reading the code this touches, then make the change and run the tests.', tools: [todoStep(todoSet(r, set, 0))] },
      { thinking: think(), text: '', tools: [readStep(rec, file), tool({ name: 'grep', args: { pattern: 'TODO|FIXME', path: '.' }, summary: 'Search for /TODO|FIXME/', risk: 'read', output: `${file}:3:  // TODO: implement`, meta: { count: 1, truncated: false, engine: 'ripgrep' } })] },
    ];
    if (flavor === 'subagent') {
      turns.push({
        thinking: '', text: 'The tests are in a separate folder; a helper can survey them while I look at the handler.',
        tools: [tool({ kind: 'subagent', name: 'agent', args: { description: 'Survey the tests', prompt: 'List the test files and say what each one covers. Do not change anything.' }, summary: 'Sub-agent: Survey the tests', risk: 'read', output: 'There are two test files. `items` covers listing and upserts; `users` covers creation and disabling. Nothing covers pagination.', dur: 4, meta: { status: 'completed' } })],
      });
    }
    turns.push({ thinking: think(), text: say(), tools: [editStep(rec, file), todoStep(todoSet(r, set, 2))], retry: r.chance(0.3) });
    if (flavor === 'risky') {
      turns.push({
        thinking: '', text: 'The build output is stale, so I will clear it before building again.',
        tools: [bashStep('rm -rf dist && npm run build', '> build\n> tsc -p tsconfig.json\n', { dangerous: true, rule: null, reason: 'Deletes files recursively (rm -rf).' })],
      });
    }
    turns.push({ thinking: '', text: '', tools: [bashStep(cmd, out), todoStep(todoSet(r, set, 4))] });
    turns.push({ thinking: think(), text: summary, tools: [todoStep(todoSet(r, set, 5))] });
    turns.push({ thinking: '', text: say(), tools: [] });
    return turns;
  }

  // ---------------------------------------------------------------- the scripted agent

  function createSession(project: ProjectRec, o: { id?: string; title?: string; model?: string; mode?: AgentPermissionMode; owner?: string; fleet_id?: string | null; createdMs?: number; options?: Partial<AgentSession['options']>; seed?: string }): SessRec {
    const id = o.id ?? nid('ses', 14);
    const created = secs(o.createdMs ?? world.now);
    const row: AgentSession = {
      id, project_id: project.row.id, state: 'idle', model: o.model ?? LLM_DEFAULT, title: o.title?.trim() || 'New session', fleet_id: o.fleet_id ?? null, created_at: created, updated_at: created,
      owner: o.owner ?? SELF, permission_mode: o.mode ?? 'ask', archived: false, message_count: 0, usage: zeroUsage(), turns: 0, tool_calls: 0, error: null, last_seq: 0, loaded: true,
      pending_permissions: [], pending_questions: [], sandbox: { backend: SANDBOX.backend, secure: SANDBOX.secure, network: project.row.network },
      options: { system_prompt: null, tools: null, max_turns: 50, max_tokens: null, token_budget: null, ...o.options },
    };
    const rec: SessRec = {
      row, project, log: [], subs: new Set(), messages: [], todos: [], agentId: nid('agt', 14), hseq: 0, status: 'idle', activity: '', run: null, rules: new Set(), steer: [],
      demo: false, restartAt: 0, autoApprove: false, offset: 0, rng: makeRng(`session:${o.seed ?? id}`), context: 3900, lastPrompt: 0, finalText: '', deleted: false,
    };
    sessions.set(id, rec);
    return rec;
  }

  function addUserMessage(rec: SessRec, text: string, steered: boolean, imageCount = 0): void {
    const id = nid('m', 14);
    rec.messages.push({ role: 'user', content: text, meta: { id, ts: clock(rec), ...(steered ? { synthetic: 'steer' } : {}) } });
    rec.row.message_count = rec.messages.length;
    h(rec, { type: 'user_message', messageId: id, text, imageCount, steered });
  }

  function startRun(rec: SessRec, text: string, flavor: Flavor, imageCount = 0): void {
    rec.row.state = 'running';
    rec.row.error = null;
    rec.row.turns = 0;
    rec.status = 'idle';
    rec.activity = 'Starting';
    sessionEvent(rec);
    addUserMessage(rec, text, false, imageCount);
    rec.run = { turns: buildScript(rec, text, flavor), ti: 0, phase: 'start', pos: 0, msgId: '', callIds: [], tool: 0, started: false, progressed: false, wait: 0, t0: 0, denied: null, answer: null, finalText: '' };
  }

  function finishRun(rec: SessRec, status: AgentRunSummary['status'], error: { code: string; message: string } | null = null, reason?: string): void {
    const run = rec.run;
    setStatus(rec, status === 'completed' ? 'done' : status === 'aborted' ? 'aborted' : 'error');
    rec.finalText = status === 'completed' ? (run?.finalText ?? '') : '';
    const summary: AgentRunSummary = { status, final_text: rec.finalText, turns: rec.row.turns, usage: { ...rec.row.usage }, error };
    publish(rec, (base) => ({ ...base, kind: 'run', run: summary }));
    rec.run = null;
    rec.row.pending_permissions = [];
    rec.row.pending_questions = [];
    rec.row.state = status === 'completed' ? 'finished' : status === 'error' ? 'failed' : 'interrupted';
    rec.row.error = status === 'error' ? (error?.message ?? 'the agent failed') : status === 'aborted' ? (reason ?? 'interrupted') : status === 'max_turns' ? 'the turn limit was reached' : null;
    rec.activity = status === 'completed' ? 'Done' : rec.row.state;
    sessionEvent(rec);
    if (rec.demo) rec.restartAt = world.now + rec.rng.range(6, 12) * 1000;
  }

  /** Send a few deltas of `text`; true when all of it is out. */
  function stream(rec: SessRec, run: Run, text: string, type: 'thinking_delta' | 'text_delta'): boolean {
    for (let k = 0; k < 6 && run.pos < text.length; k++) {
      let end = Math.min(text.length, run.pos + 12);
      const space = text.indexOf(' ', end);
      end = space < 0 || space - end > 8 ? end : space + 1;
      h(rec, { type, messageId: run.msgId, text: text.slice(run.pos, end) });
      run.pos = end;
    }
    return run.pos >= text.length;
  }

  function completeMessage(rec: SessRec, run: Run, turn: Turn): void {
    const u = rec.row.usage;
    const prompt = Math.round(rec.context);
    const completion = Math.max(8, Math.round((turn.thinking.length + turn.text.length) / 4) + turn.tools.length * 24);
    const last: AgentUsage = { prompt_tokens: prompt, completion_tokens: completion, cached_tokens: rec.lastPrompt, total_tokens: prompt + completion, requests: 1 };
    u.prompt_tokens += last.prompt_tokens;
    u.completion_tokens += last.completion_tokens;
    u.cached_tokens += last.cached_tokens;
    u.total_tokens += last.total_tokens;
    u.requests += 1;
    rec.lastPrompt = prompt;
    rec.context = prompt + completion;
    h(rec, { type: 'usage', last: camelUsage(last), total: camelUsage(u), totalWithSubagents: camelUsage(u), contextTokens: prompt + completion, contextWindow: CONTEXT_WINDOW });
    run.callIds = turn.tools.map(() => rng.id(32));
    const message: Record<string, unknown> = {
      role: 'assistant', content: turn.text || null, ...(turn.thinking ? { reasoning_content: turn.thinking } : {}),
      ...(turn.tools.length ? { tool_calls: turn.tools.map((step, i) => ({ id: run.callIds[i], type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } })) } : {}),
    };
    h(rec, { type: 'message_done', messageId: run.msgId, message, finishReason: turn.tools.length ? 'tool_calls' : 'stop', interrupted: false });
    rec.messages.push({ ...message, meta: { id: run.msgId, ts: clock(rec) } });
    rec.row.message_count = rec.messages.length;
    if (turn.text) run.finalText = turn.text;
    if (rec.row.title === 'New session' && !rec.row.fleet_id) {
      const first = rec.messages.find((m) => m['role'] === 'user');
      rec.row.title = labelOf(String(first?.['content'] ?? 'Session')).slice(0, 60);
      h(rec, { type: 'session_title', title: rec.row.title });
    }
    if (turn.tools.length === 0) {
      finishRun(rec, 'completed');
      return;
    }
    setStatus(rec, 'running_tools');
    run.phase = 'tool';
    run.tool = 0;
    run.started = false;
    sessionEvent(rec);
  }

  function needsApproval(rec: SessRec, step: ToolStep): boolean {
    if (step.kind !== 'plain' || rec.row.permission_mode === 'bypass') return false;
    if (step.dangerous) return true;
    if (rec.row.permission_mode !== 'ask' || step.risk === 'read') return false;
    return !(step.rule && rec.rules.has(step.rule));
  }

  function finishTool(rec: SessRec, run: Run, step: ToolStep, outcome: 'ok' | 'error' | 'denied' | 'aborted'): void {
    const callId = run.callIds[run.tool] ?? '';
    const ok = outcome === 'ok' && step.ok;
    let output = step.output;
    if (outcome === 'denied') output = `Permission denied by the user.${run.denied ? ` Feedback: ${run.denied}` : ''}`;
    else if (outcome === 'aborted') output = 'Aborted before it finished.';
    else if (step.kind === 'ask_user') output = run.answer ?? 'The user dismissed the question without answering. Proceed with your best judgement or stop.';
    if (ok && step.effect) writeFile(rec.project, step.effect.path, step.effect.content, clock(rec));
    if (ok && step.todos) {
      rec.todos = step.todos.map((t) => ({ ...t }));
      h(rec, { type: 'todo_updated', todos: rec.todos });
    }
    if (step.kind === 'subagent' && outcome === 'ok') {
      h(rec, { type: 'subagent_finished', subagentId: `${rec.agentId}_sub${run.ti}`, toolCallId: callId, ok: true, status: 'completed', report: step.output, usage: camelUsage({ prompt_tokens: 4200, completion_tokens: 180, cached_tokens: 0, total_tokens: 4380, requests: 2 }), durationMs: Math.round(step.dur * 1000) });
    }
    h(rec, {
      type: 'tool_call_finished', toolCallId: callId, name: step.name, ok, output, imageCount: 0, durationMs: Math.max(4, clock(rec) - run.t0), outcome: ok ? 'ok' : outcome === 'ok' ? 'error' : outcome,
      ...(outcome === 'ok' && step.meta ? { meta: step.meta } : {}),
    });
    rec.messages.push({ role: 'tool', tool_call_id: callId, name: step.name, content: output, meta: { id: nid('m', 14), ts: clock(rec), ...(ok ? {} : { isError: true }), outcome: ok ? 'ok' : outcome === 'ok' ? 'error' : outcome } });
    rec.row.message_count = rec.messages.length;
    rec.context += 30 + output.length / 4;
    run.tool += 1;
    run.started = false;
    run.denied = null;
    run.answer = null;
    sessionEvent(rec);
  }

  function compact(rec: SessRec): void {
    const kept = rec.messages.slice(-16);
    // A tool message must keep its assistant call in front of it.
    while (kept.length > 0 && kept[0]?.['role'] === 'tool') kept.shift();
    const removed = rec.messages.length - kept.length;
    const before = Math.round(rec.context);
    setStatus(rec, 'compacting');
    const summary = 'Earlier work in this session: the items route gained pagination metadata, the tests were extended and the README table was updated. The suite was green at the last run.';
    rec.messages.splice(0, rec.messages.length, { role: 'user', content: `[Summary of the conversation so far]\n${summary}`, meta: { id: nid('m', 14), ts: clock(rec), synthetic: 'summary' } }, ...kept);
    rec.context = 5200;
    rec.lastPrompt = 0;
    rec.row.message_count = rec.messages.length;
    h(rec, { type: 'context_compacted', reason: 'threshold', beforeTokens: before, afterTokens: 5200, removedMessages: removed, summary });
  }

  function advance(rec: SessRec, dt: number): void {
    const run = rec.run;
    if (!run) {
      if (rec.demo && rec.restartAt > 0 && world.now >= rec.restartAt && !rec.deleted && !rec.row.archived && (rec.row.state === 'finished' || rec.row.state === 'idle')) {
        rec.restartAt = 0;
        startRun(rec, rec.rng.pick(['Good. Carry on with the next item.', 'Now run the tests again and fix anything red.', 'Please tidy that up and update the README.']), rec.rng.pick<Flavor>(['full', 'full', 'subagent', 'short']));
      }
      return;
    }
    if (rec.row.state === 'awaiting_permission' || rec.row.state === 'awaiting_input' || rec.row.state === 'queued') return;
    const turn = run.turns[run.ti];
    if (!turn) {
      finishRun(rec, 'completed');
      return;
    }
    if (run.phase === 'start') {
      for (const text of rec.steer.splice(0)) addUserMessage(rec, text, true);
      if (rec.row.options.max_turns > 0 && rec.row.turns >= rec.row.options.max_turns) {
        finishRun(rec, 'max_turns');
        return;
      }
      if (rec.messages.length > 60 || rec.context > CONTEXT_WINDOW * 0.8) compact(rec);
      rec.row.turns += 1;
      h(rec, { type: 'turn_started', turn: rec.row.turns });
      setStatus(rec, 'thinking');
      rec.activity = 'Thinking';
      h(rec, { type: 'queue_position', position: 0, source: 'server' });
      if (turn.retry) h(rec, { type: 'llm_retry', attempt: 1, delayMs: 1500, reason: 'HTTP 503: every slot of the model is busy' });
      if (turn.fail) {
        h(rec, { type: 'error', message: turn.fail, code: 'llm_error', fatal: true });
        finishRun(rec, 'error', { code: 'llm_error', message: turn.fail });
        return;
      }
      run.msgId = nid('msg', 14);
      run.pos = 0;
      run.phase = turn.thinking ? 'thinking' : 'text';
      if (!turn.thinking) setStatus(rec, 'streaming');
      return;
    }
    if (run.phase === 'thinking') {
      if (!stream(rec, run, turn.thinking, 'thinking_delta')) return;
      setStatus(rec, 'streaming');
      rec.activity = 'Writing';
      run.phase = 'text';
      run.pos = 0;
      return;
    }
    if (run.phase === 'text') {
      if (!stream(rec, run, turn.text, 'text_delta')) return;
      completeMessage(rec, run, turn);
      return;
    }
    const step = turn.tools[run.tool];
    if (!step) {
      run.ti += 1;
      run.phase = 'start';
      return;
    }
    const callId = run.callIds[run.tool] ?? '';
    if (!run.started) {
      run.started = true;
      run.progressed = false;
      run.wait = step.dur;
      run.t0 = clock(rec);
      rec.activity = step.summary;
      rec.row.tool_calls += 1;
      h(rec, { type: 'tool_call_started', toolCallId: callId, name: step.name, args: step.args, summary: step.summary, risk: step.risk });
      if (step.kind === 'ask_user' && step.question) {
        const q: AgentQuestion = {
          id: nid('ask', 14), session_id: rec.row.id, tool_call_id: callId, question: step.question.question, options: step.question.options, allow_multiple: step.question.allowMultiple, created_at: secs(clock(rec)),
          ...(step.question.kind ? { kind: step.question.kind } : {}),
        };
        setStatus(rec, 'waiting_user', q.question);
        rec.row.state = 'awaiting_input';
        rec.row.pending_questions.push(q);
        rec.activity = `Asks: ${q.question}`;
        sessionEvent(rec);
        h(rec, { type: 'ask_user', requestId: q.id, toolCallId: callId, question: q.question, options: q.options, allowMultiple: q.allow_multiple, ...(q.kind ? { kind: q.kind } : {}) });
        return;
      }
      if (needsApproval(rec, step)) {
        const req: AgentPermissionRequest = {
          id: nid('perm', 14), session_id: rec.row.id, tool: step.name, summary: step.summary, created_at: secs(clock(rec)), tool_call_id: callId, risk: step.risk,
          reason: step.reason || 'The permission mode asks before this tool runs.', dangerous: step.dangerous, suggested_rule: step.rule, args: step.args,
        };
        const request = { type: 'permission_requested', requestId: req.id, toolCallId: callId, tool: req.tool, risk: req.risk, summary: req.summary, reason: req.reason, dangerous: req.dangerous, suggestedRule: req.suggested_rule, args: req.args };
        setStatus(rec, 'waiting_permission', step.summary);
        if (rec.autoApprove) {
          h(rec, request);
          setStatus(rec, 'running_tools');
          h(rec, { type: 'permission_resolved', requestId: req.id, toolCallId: callId, decision: 'allow_once' });
          return;
        }
        rec.row.state = 'awaiting_permission';
        rec.row.pending_permissions.push(req);
        rec.activity = `Waiting for approval: ${step.summary}`;
        sessionEvent(rec);
        h(rec, request);
        sessionEvent(rec);
        return;
      }
      if (step.kind === 'subagent') {
        h(rec, { type: 'subagent_started', subagentId: `${rec.agentId}_sub${run.ti}`, toolCallId: callId, description: String(step.args['description'] ?? ''), prompt: String(step.args['prompt'] ?? ''), depth: 1 });
      }
      if (step.dur > 0) return;
    }
    if (run.denied !== null) {
      finishTool(rec, run, step, 'denied');
      return;
    }
    run.wait -= dt;
    if (!run.progressed) {
      run.progressed = true;
      if (step.progress) h(rec, { type: 'tool_call_progress', toolCallId: callId, stream: 'stdout', chunk: step.progress });
      if (step.kind === 'subagent') {
        const child = { id: `${rec.agentId}_sub${run.ti}`, seq: 0 };
        const next = (): { id: string; seq: number } => ({ id: child.id, seq: ++child.seq });
        const sub = rng.id(32);
        h(rec, { type: 'turn_started', turn: 1 }, next());
        h(rec, { type: 'status_changed', status: 'thinking', previous: 'idle' }, next());
        h(rec, { type: 'tool_call_started', toolCallId: sub, name: 'glob', args: { pattern: '**/*test*' }, summary: 'Find **/*test*', risk: 'read' }, next());
        h(rec, { type: 'tool_call_finished', toolCallId: sub, name: 'glob', ok: true, output: 'test/items.test.ts\ntest/users.test.ts', imageCount: 0, durationMs: 12, outcome: 'ok', meta: { count: 2, truncated: false } }, next());
      }
    }
    if (run.wait <= 0) finishTool(rec, run, step, 'ok');
  }

  function interrupt(rec: SessRec, reason = 'interrupted by the user'): boolean {
    const run = rec.run;
    if (!run) return false;
    const turn = run.turns[run.ti];
    if (turn && (run.phase === 'thinking' || run.phase === 'text') && run.msgId) {
      const thinking = run.phase === 'thinking' ? turn.thinking.slice(0, run.pos) : turn.thinking;
      const text = run.phase === 'text' ? turn.text.slice(0, run.pos) : '';
      const message: Record<string, unknown> = { role: 'assistant', content: text || null, ...(thinking ? { reasoning_content: thinking } : {}) };
      h(rec, { type: 'message_done', messageId: run.msgId, message, finishReason: null, interrupted: true });
      rec.messages.push({ ...message, meta: { id: run.msgId, ts: clock(rec), interrupted: true } });
      rec.row.message_count = rec.messages.length;
    } else if (turn && run.phase === 'tool' && run.started) {
      const step = turn.tools[run.tool];
      if (step) {
        for (const p of rec.row.pending_permissions) h(rec, { type: 'permission_resolved', requestId: p.id, toolCallId: p.tool_call_id, decision: 'deny', feedback: 'interrupted' });
        for (const q of rec.row.pending_questions) h(rec, { type: 'ask_user_resolved', requestId: q.id, toolCallId: q.tool_call_id, answer: '', cancelled: true });
        rec.row.pending_permissions = [];
        rec.row.pending_questions = [];
        finishTool(rec, run, step, 'aborted');
      }
    }
    rec.steer = [];
    finishRun(rec, 'aborted', null, reason);
    return true;
  }

  /** Run a seeded session forward as if it had been working since `agoMs`. Stops when the run ends or waits for a person. */
  function fastForward(rec: SessRec, agoMs: number, maxSteps = 600): void {
    rec.offset = -agoMs;
    for (let i = 0; i < maxSteps && rec.run && rec.row.state === 'running'; i++) {
      advance(rec, 30);
      rec.offset = Math.min(-1000, rec.offset + 1500);
    }
    rec.offset = 0;
  }

  // ---------------------------------------------------------------- fleets

  function fleetApi(f: FleetRec): Fleet {
    const counts: Fleet['counts'] = { queued: 0, running: 0, finished: 0, failed: 0, awaiting_permission: 0, cancelled: 0, interrupted: 0 };
    const totals: Fleet['totals'] = { ...zeroUsage(), turns: 0, tool_calls: 0 };
    const tasks = f.tasks.map((t) => {
      const task = { ...t.task, usage: { ...t.task.usage } };
      counts[task.state === 'done' ? 'finished' : task.state] += 1;
      totals.prompt_tokens += task.usage.prompt_tokens;
      totals.completion_tokens += task.usage.completion_tokens;
      totals.cached_tokens += task.usage.cached_tokens;
      totals.total_tokens += task.usage.total_tokens;
      totals.requests += task.usage.requests;
      totals.turns += task.turns;
      totals.tool_calls += task.tool_calls;
      return task;
    });
    return { ...f.fleet, owner: ownerOf(f.fleet.owner), sessions: f.tasks.flatMap((t) => (t.task.session_id ? [t.task.session_id] : [])), counts, totals, tasks };
  }

  function createFleet(o: { id?: string; name: string; project: ProjectRec | null; per?: FleetRec['per']; model: string; mode: AgentPermissionMode; concurrency: number; tasks: { prompt: string; label?: string | undefined }[]; createdMs?: number; options?: Partial<AgentSession['options']> }): FleetRec {
    const id = o.id ?? nid('flt', 12);
    const f: FleetRec = {
      fleet: { id, project_id: o.project?.row.id ?? null, concurrency: o.concurrency, created_at: secs(o.createdMs ?? world.now), name: o.name, owner: SELF, model: o.model, permission_mode: o.mode, state: 'running', finished_at: null },
      tasks: o.tasks.map((t, index) => ({
        task: {
          id: `${id}_t${index + 1}`, index, label: t.label?.trim() || labelOf(t.prompt), prompt: t.prompt, state: 'queued', session_id: null, project_id: o.project?.row.id ?? null, activity: 'Queued', turns: 0, tool_calls: 0,
          usage: zeroUsage(), queue_position: index + 1, attempts: 0, error: null, result_preview: '', started_at: null, finished_at: null,
        },
        sess: null, flavor: null, text: '', usage: zeroUsage(),
      })),
      per: o.per ?? null, cancelling: false, rng: makeRng(`fleet:${id}`), deleted: false,
    };
    fleets.set(id, f);
    return f;
  }

  function startTask(f: FleetRec, t: TaskRec, flavor?: Flavor, atMs = world.now): SessRec {
    let project = f.fleet.project_id ? projects.get(f.fleet.project_id) ?? null : null;
    if (!project) {
      const template = f.per?.template ?? 'blank';
      project = newProject(`${f.per?.name_prefix?.trim() || f.fleet.name} #${t.task.index + 1}`.slice(0, 120), '', { type: 'template', template }, f.per?.network ?? 'egress', TEMPLATE_FILES[template] ?? TEMPLATE_FILES['blank'] ?? {});
      project.row.created_at = project.row.updated_at = secs(atMs);
    }
    const sess = createSession(project, { title: t.task.label, model: f.fleet.model, mode: f.fleet.permission_mode, fleet_id: f.fleet.id, createdMs: atMs, seed: `${t.task.id}:${t.task.attempts}` });
    t.sess = sess;
    t.flavor = flavor ?? (f.rng.chance(0.12) ? 'fail' : f.rng.chance(0.12) ? 'risky' : 'short');
    t.task.session_id = sess.row.id;
    t.task.project_id = project.row.id;
    t.task.state = 'running';
    t.task.attempts += 1;
    t.task.error = null;
    t.task.started_at = secs(atMs);
    t.task.finished_at = null;
    t.task.queue_position = null;
    sess.offset = atMs - world.now;
    startRun(sess, t.task.prompt, t.flavor);
    sess.offset = 0;
    return sess;
  }

  /** Copy what the task's session is doing onto the task, start queued tasks into free slots, settle the fleet state. */
  function syncFleet(f: FleetRec): void {
    if (f.deleted) return;
    let active = 0;
    for (const t of f.tasks) {
      const s = t.sess;
      if (!s || (t.task.state !== 'running' && t.task.state !== 'awaiting_permission')) continue;
      t.task.turns = s.row.turns;
      t.task.tool_calls = s.row.tool_calls;
      t.task.usage = { ...s.row.usage };
      t.task.activity = s.activity || 'Starting';
      if (s.row.state === 'awaiting_permission') t.task.state = 'awaiting_permission';
      else if (BUSY.includes(s.row.state)) t.task.state = 'running';
      else {
        t.task.finished_at = s.row.updated_at;
        if (s.row.state === 'finished') {
          t.task.state = 'done';
          t.task.activity = 'Done';
          t.text = s.finalText;
          t.task.result_preview = t.text.slice(0, 500);
        } else if (f.cancelling && s.row.state === 'interrupted') {
          t.task.state = 'cancelled';
          t.task.activity = 'cancelled';
          t.task.error = 'cancelled';
        } else {
          t.task.state = 'failed';
          t.task.activity = 'failed';
          t.task.error = s.row.error ?? 'the agent failed';
        }
        continue;
      }
      active += 1;
    }
    if (f.fleet.state === 'running' && !f.cancelling) {
      for (const t of f.tasks) {
        if (active >= f.fleet.concurrency) break;
        if (t.task.state !== 'queued') continue;
        startTask(f, t);
        t.task.activity = 'Starting';
        active += 1;
      }
    }
    let position = 0;
    for (const t of f.tasks) t.task.queue_position = t.task.state === 'queued' ? ++position : null;
    const open = f.tasks.some((t) => t.task.state === 'queued' || t.task.state === 'running' || t.task.state === 'awaiting_permission');
    if (f.fleet.state === 'running' && !open) {
      f.fleet.state = f.cancelling ? 'cancelled' : 'done';
      f.fleet.finished_at = secs(world.now);
      f.cancelling = false;
    }
  }

  function cancelFleet(f: FleetRec): void {
    if (f.fleet.state !== 'running') return;
    f.cancelling = true;
    for (const t of f.tasks) {
      if (t.task.state === 'queued') {
        t.task.state = 'cancelled';
        t.task.activity = 'cancelled';
        t.task.error = 'cancelled';
        t.task.finished_at = secs(world.now);
      } else if (t.sess && (t.task.state === 'running' || t.task.state === 'awaiting_permission')) interrupt(t.sess, 'the fleet was cancelled');
    }
    syncFleet(f);
  }

  function fleetResults(f: FleetRec): FleetResult[] {
    return f.tasks.map((t) => ({
      task_id: t.task.id, index: t.task.index, label: t.task.label, prompt: t.task.prompt, state: t.task.state, session_id: t.task.session_id, project_id: t.task.project_id, text: t.text, error: t.task.error,
      usage: { ...t.task.usage }, turns: t.task.turns, duration_ms: t.task.started_at !== null && t.task.finished_at !== null ? Math.max(0, Math.round((t.task.finished_at - t.task.started_at) * 1000)) : null,
    }));
  }

  // ---------------------------------------------------------------- seed

  if (!flags.empty) {
    const HOUR = 3_600_000;
    for (const sp of SEED_PROJECTS) {
      const updated = world.now - sp.updated_hours * HOUR;
      const created = secs(world.now - sp.created_days * 24 * HOUR);
      addProject({
        id: sp.id, name: sp.name, description: sp.description, origin: sp.origin, created_by: SELF, created_at: created, updated_at: secs(updated), owner: SELF, shared_with: sp.shared_with ?? [], network: sp.network,
        size_bytes: 0, file_count: 0, over_quota: sp.over_quota ?? false, quota: sp.over_quota ? { max_bytes: 64 * MB, max_files: 20_000 } : { max_bytes: 1024 * MB, max_files: 20_000 }, session_count: 0,
        mcp_servers: sp.mcp_servers ?? [], deleted_at: sp.trashed_hours !== undefined ? secs(world.now - sp.trashed_hours * HOUR) : null,
      }, sp.files, updated);
    }
    const P = (id: string): ProjectRec => projects.get(id) as ProjectRec;
    const seedSession = (id: string, project: string, prompt: string, flavor: Flavor, agoMs: number, o: { mode?: AgentPermissionMode; owner?: string; title?: string; auto?: boolean; steps?: number } = {}): SessRec => {
      const rec = createSession(P(project), { id, createdMs: world.now - agoMs, ...(o.title ? { title: o.title } : {}), ...(o.mode ? { mode: o.mode } : {}), ...(o.owner ? { owner: o.owner } : {}) });
      rec.autoApprove = o.auto ?? false;
      rec.offset = -agoMs;
      startRun(rec, prompt, flavor);
      fastForward(rec, agoMs, o.steps ?? 600);
      rec.autoApprove = false;
      return rec;
    };

    seedSession('ses_demofinished', 'prj_inventory', 'Add pagination metadata to GET /items and keep the tests green.', 'subagent', 3 * HOUR, { auto: true });
    const live = seedSession('ses_demorunning', 'prj_inventory', 'Add the users route (list, create, disable) with an audit trail.', 'full', 95_000, { mode: 'auto', steps: 9 });
    live.demo = true;
    seedSession('ses_demopermission', 'prj_sensor_etl', 'Tighten the row parser and run the tests.', 'full', 140_000);
    seedSession('ses_demoquestion', 'prj_sensor_etl', 'Switch the pipeline output to a columnar format.', 'question', 20 * 60_000, { mode: 'auto' });
    const stopped = seedSession('ses_demointerrupted', 'prj_handbook', 'Rewrite the pool page so a newcomer can follow it.', 'full', 26 * HOUR, { mode: 'auto', steps: 5 });
    stopped.offset = -26 * HOUR + 30_000;
    interrupt(stopped);
    stopped.offset = 0;
    seedSession('ses_demofailed', 'prj_level_tools', 'Find rooms that cannot be reached from the spawn tile.', 'fail', 5 * HOUR, { mode: 'auto' });
    createSession(P('prj_prompt_lab'), { id: 'ses_demoidle', title: 'Compare the two models on extraction', createdMs: world.now - 50 * HOUR });
    const archived = seedSession('ses_demoarchived', 'prj_scratch', 'Check this regular expression against the sample words.', 'short', 70 * HOUR, { auto: true });
    archived.row.archived = true;
    seedSession('ses_demoshared', 'prj_sensor_etl', 'Backfill October from the raw drops.', 'full', 6 * 60_000, { owner: 'key:k7f3a9c2' });

    // A fleet in flight: three landed, one failed, three working, one waiting for approval, four queued.
    const inv = P('prj_inventory');
    const running = createFleet({ id: 'flt_demorunning', name: 'Inventory backlog', project: inv, model: LLM_DEFAULT, mode: 'auto', concurrency: 4, tasks: FLEET_PROMPTS.map((prompt) => ({ prompt })), createdMs: world.now - 9 * 60_000 });
    const plan: [Flavor, number, number][] = [['short', 8.5, 600], ['short', 8, 600], ['full', 7.5, 600], ['fail', 6, 600], ['full', 1.5, 7], ['subagent', 1, 5], ['risky', 4, 600], ['full', 0.4, 3]];
    plan.forEach(([flavor, minutesAgo, steps], i) => {
      const t = running.tasks[i] as TaskRec;
      const sess = startTask(running, t, flavor, world.now - minutesAgo * 60_000);
      fastForward(sess, minutesAgo * 60_000, steps);
    });
    syncFleet(running);

    const done = createFleet({
      id: 'flt_demodone', name: 'Changelog drafts', project: null, per: { template: 'blank', name_prefix: 'changelog' }, model: LLM_DEFAULT, mode: 'auto', concurrency: 2, createdMs: world.now - 5 * HOUR,
      tasks: ['Draft the changelog entry for the pool changes', 'Draft the changelog entry for the monitor changes', 'Draft the changelog entry for the agent changes', 'Draft the changelog entry for the installer changes'].map((prompt) => ({ prompt })),
    });
    done.tasks.forEach((t, i) => fastForward(startTask(done, t, i === 2 ? 'fail' : 'short', world.now - 5 * HOUR + i * 40_000), 5 * HOUR - i * 40_000));
    syncFleet(done);
    done.fleet.finished_at = secs(world.now - 5 * HOUR + 4 * 60_000);

    const cancelled = createFleet({
      id: 'flt_democancelled', name: 'Docs pass', project: P('prj_handbook'), model: LLM_DEFAULT, mode: 'auto', concurrency: 2, createdMs: world.now - 28 * HOUR,
      tasks: FLEET_PROMPTS.slice(0, 5).map((prompt) => ({ prompt: `Docs: ${prompt.toLowerCase()}` })),
    });
    cancelled.tasks.slice(0, 2).forEach((t) => fastForward(startTask(cancelled, t, 'short', world.now - 28 * HOUR), 28 * HOUR));
    cancelFleet(cancelled);
    cancelled.fleet.finished_at = secs(world.now - 28 * HOUR + 3 * 60_000);
    for (const t of cancelled.tasks) if (t.task.state === 'cancelled') t.task.finished_at = cancelled.fleet.finished_at;
  }

  // ---------------------------------------------------------------- tick

  let last = world.now;
  let lastTokens = 0;
  world.onTick(() => {
    const dt = Math.max(0.001, (world.now - last) / 1000);
    last = world.now;
    for (const rec of sessions.values()) if (!rec.deleted) advance(rec, dt);
    for (const f of fleets.values()) syncFleet(f);
    let active = 0;
    let tokens = 0;
    for (const rec of sessions.values()) {
      if (rec.deleted) continue;
      tokens += rec.row.usage.completion_tokens;
      if (BUSY.includes(rec.row.state) && !rec.row.fleet_id) active++;
    }
    let fleetsRunning = 0;
    let agentsRunning = 0;
    let agentsQueued = 0;
    let agentsWaiting = 0;
    for (const f of fleets.values()) {
      if (f.deleted || f.fleet.state !== 'running') continue;
      fleetsRunning++;
      for (const t of f.tasks) {
        if (t.task.state === 'running') agentsRunning++;
        else if (t.task.state === 'queued') agentsQueued++;
        else if (t.task.state === 'awaiting_permission') agentsWaiting++;
      }
    }
    Object.assign(world.fleet, { fleets_running: fleetsRunning, sessions_active: active, agents_running: agentsRunning, agents_queued: agentsQueued, agents_waiting_permission: agentsWaiting, tokens_s: Math.max(0, Math.round((tokens - lastTokens) / dt)) });
    lastTokens = tokens;
  });

  // ---------------------------------------------------------------- route helpers

  const scoped = (scope: 'projects' | 'agents', handler: Handler): Handler => (ctx) =>
    role() === 'viewer' ? err(403, 'scope_denied', `your role does not have the ${scope} scope`) : handler(ctx);
  const P = (handler: Handler): Handler => scoped('projects', handler);
  const G = (handler: Handler): Handler => scoped('agents', handler);
  const flag = (v: string | null): boolean => v === '1' || v === 'true';
  const noProject = (): Response => err(404, 'not_found', 'no such project');
  const noSession = (): Response => err(404, 'not_found', 'no such session');
  const noFleet = (): Response => err(404, 'not_found', 'no such fleet');

  function parse<S extends z.ZodType>(schema: S, body: unknown): { ok: true; data: z.output<S> } | { ok: false; res: Response } {
    const result = schema.safeParse(body);
    if (result.success) return { ok: true, data: result.data };
    const issue = result.error.issues[0];
    const where = issue?.path.join('.') ?? '';
    return { ok: false, res: json({ error: { code: 'invalid_request', message: `${where ? `${where}: ` : ''}${issue?.message ?? 'invalid request'}`, ...(where ? { param: where } : {}) } }, 400) };
  }
  function projectOf(ctx: Ctx, o: { trash?: boolean } = {}): ProjectRec | null {
    const rec = projects.get(ctx.params['id'] ?? '');
    if (!rec) return null;
    if (rec.row.deleted_at !== null && !o.trash) return null;
    return rec;
  }
  function sessionOf(id: string): SessRec | null {
    const rec = sessions.get(id);
    return rec && !rec.deleted && rec.project.row.deleted_at === null ? rec : null;
  }
  /** The session of the request, or the answer to send instead. `control`: only its owner or an admin. */
  function sessionFor(ctx: Ctx, control = false): SessRec | Response {
    const rec = sessionOf(ctx.params['id'] ?? '');
    if (!rec) return noSession();
    if (control && ownerOf(rec.row.owner) !== me() && role() !== 'owner') return err(403, 'forbidden', 'only the owner of this session (or an admin) may control it');
    return rec;
  }
  const fleetOf = (ctx: Ctx): FleetRec | null => {
    const f = fleets.get(ctx.params['id'] ?? '');
    return f && !f.deleted ? f : null;
  };
  function modeAllowed(mode: AgentPermissionMode | undefined): Response | null {
    if (mode && PERMISSION_MODE_RANK[mode] > PERMISSION_MODE_RANK[MAX_MODE]) return err(403, 'forbidden', `permission mode "${mode}" is not allowed for this credential; the highest it may use is "${MAX_MODE}"`);
    return null;
  }
  const cleanPath = (raw: string): string => raw.split('/').filter((part) => part && part !== '.').join('/');
  const flavorFor = (rec: SessRec, text: string): Flavor =>
    /\?\s*$|which|should i|ask me/i.test(text) ? 'question' : /delete|clean|rm |build/i.test(text) ? 'risky' : rec.rng.pick<Flavor>(['full', 'full', 'subagent', 'short']);

  // ---------------------------------------------------------------- info

  router.get('/api/agents/info', G(() => {
    let mine = 0;
    let server = 0;
    for (const rec of sessions.values()) {
      if (rec.deleted || !BUSY.includes(rec.row.state)) continue;
      server++;
      if (ownerOf(rec.row.owner) === me()) mine++;
    }
    const info: AgentsInfo = {
      sandbox: { ...SANDBOX, network_modes: [...SANDBOX.network_modes] },
      policy: {
        max_mode: MAX_MODE, default_mode: 'ask', max_turns: 0, max_concurrent: 4, max_projects: 20, project_max_bytes: 1024 * MB, project_max_files: 20_000, max_file_bytes: 50 * MB,
        fleet_max_tasks: 200, fleet_max_concurrency: 8, git_clone: true, web_tools: true, // on in the mock so Chat's web tools can be tried (the mock tool routes answer canned results)
      },
      tools: ['bash', 'bash_output', 'kill_bash', 'read', 'write', 'edit', 'multi_edit', 'glob', 'grep', 'ls', 'todo_write', 'memory', 'skill', 'agent', 'batch', 'ask_user'],
      templates: TEMPLATES.map((t) => ({ ...t, files: [...t.files] })),
      running: { mine, server },
    };
    return json(info);
  }));

  // ---------------------------------------------------------------- projects

  router.get('/api/projects', P((ctx) => {
    const trash = flag(ctx.query.get('trash'));
    const list = [...projects.values()].filter((r) => (r.row.deleted_at !== null) === trash).map(projectApi).sort((a, b) => b.updated_at - a.updated_at);
    return json({ projects: list });
  }));
  router.get('/api/projects/templates', P(() => json({ templates: TEMPLATES })));

  router.post('/api/projects', P((ctx) => {
    const parsed = parse(ProjectCreateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const input = parsed.data;
    let files: Record<string, string | null> = {};
    let origin: Project['origin'] = { type: 'empty' };
    if (input.template) {
      const template = TEMPLATE_FILES[input.template];
      if (!template) return err(400, 'invalid_request', `no such template "${input.template}"`);
      files = template;
      origin = { type: 'template', template: input.template };
    } else if (input.git) {
      if (!/^https:\/\/[^/@\s]+\/\S+$/.test(input.git.url)) return err(400, 'invalid_request', 'only https:// URLs of public hosts, without credentials, can be cloned');
      files = { 'README.md': `# ${input.name}\n\nCloned from ${input.git.url}.\n`, '.gitignore': null, 'src/main.py': null, 'tests/test_main.py': null };
      origin = { type: 'git', url: input.git.url };
    }
    const rec = newProject(input.name, input.description, origin, input.network ?? 'egress', files);
    rec.row.shared_with = [...input.shared_with];
    world.addAudit(actor(), 'project.create', rec.row.id, true, `${rec.row.name} (${origin.type})`);
    return json(projectApi(rec), 201);
  }));

  router.get('/api/projects/:id', P((ctx) => {
    const rec = projectOf(ctx, { trash: flag(ctx.query.get('trash')) });
    return rec ? json(projectApi(rec)) : noProject();
  }));
  router.patch('/api/projects/:id', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const parsed = parse(ProjectUpdateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const patch = parsed.data;
    if (patch.name !== undefined) rec.row.name = patch.name;
    if (patch.description !== undefined) rec.row.description = patch.description;
    if (patch.shared_with !== undefined) rec.row.shared_with = [...patch.shared_with];
    if (patch.network !== undefined) {
      if (!SANDBOX.network_modes.includes(patch.network)) return err(400, 'invalid_request', `network "${patch.network}" is not available on this server`);
      rec.row.network = patch.network;
    }
    if (patch.mcp_servers !== undefined) {
      const mask = (values: Record<string, string> | undefined): Record<string, string> | undefined => (values ? Object.fromEntries(Object.keys(values).map((k) => [k, '***'])) : undefined);
      rec.row.mcp_servers = patch.mcp_servers.map((m) => {
        const env = mask(m.env);
        const headers = mask(m.headers);
        return { name: m.name, transport: m.transport, enabled: m.enabled, ...(m.command ? { command: m.command } : {}), ...(m.args ? { args: m.args } : {}), ...(m.url ? { url: m.url } : {}), ...(env ? { env } : {}), ...(headers ? { headers } : {}) };
      });
    }
    rec.row.updated_at = secs(world.now);
    world.addAudit(actor(), 'project.update', rec.row.id);
    return json(projectApi(rec));
  }));
  router.delete('/api/projects/:id', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    for (const s of sessions.values()) if (s.project === rec) interrupt(s, 'the project was deleted');
    rec.row.deleted_at = secs(world.now);
    world.addAudit(actor(), 'project.delete', rec.row.id, true, rec.row.name);
    return json({ deleted: true, purge_after_days: 7 });
  }));
  router.post('/api/projects/:id/restore', P((ctx) => {
    const rec = projectOf(ctx, { trash: true });
    if (!rec || rec.row.deleted_at === null) return noProject();
    rec.row.deleted_at = null;
    world.addAudit(actor(), 'project.restore', rec.row.id);
    return json(projectApi(rec));
  }));

  // ---------------------------------------------------------------- hooks (docs/HOOKS.md)

  const projectHooks = new Map<string, { hooks: HookSpec[]; updated_at: number }>();
  const hooksApi = (rec: ProjectRec) => ({ project_id: rec.row.id, hooks: projectHooks.get(rec.row.id)?.hooks ?? [], exec_available: SANDBOX.exec_available, updated_at: projectHooks.get(rec.row.id)?.updated_at ?? null });
  router.get('/api/projects/:id/hooks', P((ctx) => {
    const rec = projectOf(ctx);
    return rec ? json(hooksApi(rec)) : noProject();
  }));
  router.put('/api/projects/:id/hooks', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const parsed = parse(ProjectHooksUpdateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    if (parsed.data.hooks.length) projectHooks.set(rec.row.id, { hooks: parsed.data.hooks, updated_at: secs(world.now) });
    else projectHooks.delete(rec.row.id);
    world.addAudit(actor(), 'project.hooks', rec.row.id);
    return json(hooksApi(rec));
  }));

  // ---------------------------------------------------------------- files

  router.get('/api/projects/:id/tree', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const depth = ctx.query.get('depth');
    const node = treeOf(rec, cleanPath(ctx.query.get('path') ?? ''), depth === null ? 2 : Math.max(0, Number(depth) || 0));
    return node ? json(node) : err(404, 'not_found', 'no such file or directory');
  }));
  router.get('/api/projects/:id/files/*path', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const path = cleanPath(ctx.params['path'] ?? '');
    const file = rec.files.get(path);
    if (!file) return err(isDir(rec, path) ? 400 : 404, isDir(rec, path) ? 'invalid_request' : 'not_found', isDir(rec, path) ? 'that path is a directory' : 'no such file');
    if (flag(ctx.query.get('raw'))) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      return binary(new TextEncoder().encode(file.content), 'application/octet-stream', { 'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"` });
    }
    const body: FileContent = { path, size: byteLength(file.content), binary: file.binary, encoding: file.binary ? 'base64' : 'utf8', content: file.content, truncated: false, language: file.binary ? 'text' : languageOf(path), modified_at: file.modified_at };
    return json(body);
  }));
  router.on('PUT', '/api/projects/:id/files/*path', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const path = cleanPath(ctx.params['path'] ?? '');
    if (!path || isDir(rec, path)) return err(400, 'invalid_request', 'that path is a directory');
    if (rec.row.over_quota) return err(413, 'quota_exceeded', 'the project is over its quota; remove files first');
    const parsed = parse(FileWriteSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const since = parsed.data.if_modified_at;
    if (since !== undefined) {
      const current = rec.files.get(path);
      if (!current || Math.abs(current.modified_at - since) > 0.001) {
        return json({ error: { code: 'conflict', message: current ? 'The file changed since it was opened (an agent or someone else wrote it).' : 'The file was deleted since it was opened.' }, modified_at: current?.modified_at ?? null }, 409);
      }
    }
    const created = writeFile(rec, path, parsed.data.content, world.now, parsed.data.encoding === 'base64');
    for (const dir of parentDirs(path)) rec.dirs.add(dir);
    const result: FileWriteResult = { path, size: parsed.data.encoding === 'base64' ? Math.floor((parsed.data.content.length * 3) / 4) : byteLength(parsed.data.content), created };
    return json(result, created ? 201 : 200);
  }));
  router.delete('/api/projects/:id/files/*path', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    const path = cleanPath(ctx.params['path'] ?? '');
    if (rec.files.delete(path)) return json({ deleted: true });
    if (!path || !isDir(rec, path)) return err(404, 'not_found', 'no such file or directory');
    const inside = [...rec.files.keys()].filter((p) => p.startsWith(`${path}/`));
    if (inside.length > 0 && !flag(ctx.query.get('recursive'))) return err(409, 'conflict', 'the directory is not empty; pass ?recursive=1');
    for (const p of inside) rec.files.delete(p);
    for (const d of [...rec.dirs]) if (d === path || d.startsWith(`${path}/`)) rec.dirs.delete(d);
    return json({ deleted: true });
  }));
  router.post('/api/projects/:id/upload', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    // The mock cannot unpack an archive: it leaves a note where the files would have landed.
    const dir = cleanPath(ctx.query.get('path') ?? '');
    const note = 'The mock server does not unpack archives. A real server extracts the zip here.\n';
    const path = `${dir ? `${dir}/` : ''}UPLOADED.txt`;
    writeFile(rec, path, note);
    for (const d of parentDirs(path)) rec.dirs.add(d);
    world.addAudit(actor(), 'project.upload', rec.row.id);
    const result: UploadResult = { files: 1, bytes: byteLength(note), skipped: [] };
    return json(result);
  }));
  router.get('/api/projects/:id/archive', P((ctx) => {
    const rec = projectOf(ctx);
    if (!rec) return noProject();
    return binary(EMPTY_ZIP, 'application/zip', { 'Content-Disposition': `attachment; filename="${rec.row.name.replace(/[^\w.-]+/g, '-') || rec.row.id}.zip"` });
  }));

  // ---------------------------------------------------------------- sessions

  router.post('/api/projects/:id/sessions', G((ctx) => {
    const project = projectOf(ctx);
    if (!project) return noProject();
    const parsed = parse(SessionCreateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const input = parsed.data;
    const denied = modeAllowed(input.permission_mode);
    if (denied) return denied;
    const rec = createSession(project, {
      ...(input.title ? { title: input.title } : {}), ...(input.model ? { model: input.model } : {}), mode: input.permission_mode ?? 'ask',
      options: { system_prompt: input.system_prompt ?? null, tools: input.tools ?? null, max_turns: input.max_turns ?? 0, max_tokens: input.max_tokens ?? null, token_budget: input.token_budget ?? null },
    });
    world.addAudit(actor(), 'session.create', rec.row.id, true, `${project.row.name}, ${rec.row.model}, ${rec.row.permission_mode}`);
    if (input.prompt) startRun(rec, input.prompt, flavorFor(rec, input.prompt));
    return json(sessionApi(rec), 201);
  }));
  const listSessions = (filter: (rec: SessRec) => boolean): Response =>
    json({ sessions: [...sessions.values()].filter((rec) => !rec.deleted && rec.project.row.deleted_at === null && filter(rec)).map(sessionApi).sort((a, b) => b.updated_at - a.updated_at) });
  const archivedFilter = (ctx: Ctx): ((rec: SessRec) => boolean) => {
    const archived = ctx.query.get('archived');
    return archived === null ? () => true : (rec) => rec.row.archived === flag(archived);
  };
  router.get('/api/projects/:id/sessions', G((ctx) => {
    const project = projectOf(ctx);
    if (!project) return noProject();
    const byArchive = archivedFilter(ctx);
    return listSessions((rec) => rec.project === project && byArchive(rec));
  }));
  router.get('/api/sessions', G((ctx) => {
    const projectId = ctx.query.get('project_id');
    const fleetId = ctx.query.get('fleet_id');
    if (projectId && (!projects.has(projectId) || projects.get(projectId)?.row.deleted_at !== null)) return noProject();
    const byArchive = archivedFilter(ctx);
    return listSessions((rec) => (!projectId || rec.row.project_id === projectId) && (!fleetId || rec.row.fleet_id === fleetId) && byArchive(rec));
  }));
  router.get('/api/sessions/:id', G((ctx) => {
    const rec = sessionFor(ctx);
    return rec instanceof Response ? rec : json(sessionApi(rec));
  }));
  router.patch('/api/sessions/:id', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    const parsed = parse(SessionPatchSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const denied = modeAllowed(parsed.data.permission_mode);
    if (denied) return denied;
    if (parsed.data.title !== undefined) rec.row.title = parsed.data.title;
    if (parsed.data.archived !== undefined) rec.row.archived = parsed.data.archived;
    if (parsed.data.permission_mode !== undefined && parsed.data.permission_mode !== rec.row.permission_mode) {
      rec.row.permission_mode = parsed.data.permission_mode;
      if (rec.run) h(rec, { type: 'permission_mode_changed', mode: rec.row.permission_mode });
    }
    sessionEvent(rec);
    return json(sessionApi(rec));
  }));
  router.delete('/api/sessions/:id', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    interrupt(rec, 'the session was deleted');
    rec.deleted = true;
    rec.subs.clear();
    world.addAudit(actor(), 'session.delete', rec.row.id);
    return json({ deleted: true });
  }));

  router.post('/api/sessions/:id/messages', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    const parsed = parse(SessionMessageSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    let delivery: SessionMessageResult['delivery'];
    if (rec.run) {
      rec.steer.push(parsed.data.text);
      delivery = 'steered';
    } else {
      rec.row.archived = false;
      startRun(rec, parsed.data.text, flavorFor(rec, parsed.data.text), parsed.data.images?.length ?? 0);
      delivery = 'started';
    }
    const result: SessionMessageResult = { delivery, session: sessionApi(rec) };
    return json(result, 202);
  }));
  router.post('/api/sessions/:id/interrupt', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    const interrupted = interrupt(rec);
    return json({ interrupted, session: sessionApi(rec) });
  }));
  router.post('/api/sessions/:id/permissions/:reqId', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    const parsed = parse(PermissionAnswerSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const at = rec.row.pending_permissions.findIndex((p) => p.id === ctx.params['reqId']);
    const req = rec.row.pending_permissions[at];
    if (!req || !rec.run) return err(404, 'not_found', 'no such pending permission request (it may already be answered)');
    const answer = parsed.data;
    const decision = answer.decision === 'allow' ? 'allow_once' : answer.decision;
    rec.row.pending_permissions.splice(at, 1);
    setStatus(rec, 'running_tools');
    const rule = decision === 'allow_always' ? (answer.rule ?? req.suggested_rule ?? undefined) : undefined;
    h(rec, {
      type: 'permission_resolved', requestId: req.id, toolCallId: req.tool_call_id, decision, ...(decision === 'allow_always' ? { scope: answer.scope ?? 'session' } : {}), ...(rule ? { rule } : {}),
      ...(decision === 'deny' && answer.feedback ? { feedback: answer.feedback } : {}),
    });
    if (rule) rec.rules.add(rule);
    if (decision === 'deny') rec.run.denied = answer.feedback ?? '';
    rec.row.state = rec.row.pending_permissions.length > 0 ? 'awaiting_permission' : 'running';
    sessionEvent(rec);
    world.addAudit(actor(), 'session.permission', rec.row.id, true, `${decision}: ${req.summary}`);
    return json({ resolved: true });
  }));
  router.post('/api/sessions/:id/questions/:reqId', G((ctx) => {
    const rec = sessionFor(ctx, true);
    if (rec instanceof Response) return rec;
    const parsed = parse(QuestionAnswerSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const at = rec.row.pending_questions.findIndex((q) => q.id === ctx.params['reqId']);
    const q = rec.row.pending_questions[at];
    if (!q || !rec.run) return err(404, 'not_found', 'no such pending question (it may already be answered)');
    rec.row.pending_questions.splice(at, 1);
    setStatus(rec, 'running_tools');
    h(rec, { type: 'ask_user_resolved', requestId: q.id, toolCallId: q.tool_call_id, answer: parsed.data.answer, cancelled: parsed.data.cancelled });
    rec.run.answer = parsed.data.cancelled ? null : `User answered: ${Array.isArray(parsed.data.answer) ? parsed.data.answer.join(', ') : parsed.data.answer}`;
    if (q.kind === 'plan') {
      const decision = parsePlanAnswer(parsed.data.answer, parsed.data.cancelled);
      if (decision.decision === 'approve') {
        rec.row.permission_mode = decision.mode;
        h(rec, { type: 'permission_mode_changed', mode: decision.mode });
        rec.run.answer = `The user approved the plan. The permission mode is now ${decision.mode}.`;
      } else {
        rec.run.answer = decision.decision === 'revise' ? `The user wants changes: ${decision.feedback}` : 'The user closed the plan without approving it.';
        rec.run.turns.splice(rec.run.ti + 1, Infinity, { thinking: '', text: decision.decision === 'revise' ? 'Understood. Tell me when to present the revised plan.' : 'Still in plan mode. I will wait for your next message.', tools: [] });
      }
    }
    rec.run.wait = 0;
    rec.row.state = 'running';
    sessionEvent(rec);
    return json({ resolved: true });
  }));
  router.get('/api/sessions/:id/transcript', G((ctx) => {
    const rec = sessionFor(ctx);
    if (rec instanceof Response) return rec;
    const transcript: AgentTranscript = { session: sessionApi(rec), messages: rec.messages.map((m) => ({ ...m })), todos: rec.todos.map((t) => ({ ...t })) };
    return json(transcript);
  }));
  /**
   * The context meter. `?mockContext=0.85` in the page URL pins every session's fill (for screenshots); otherwise
   * it follows the scripted agent's own count.
   */
  router.get('/api/sessions/:id/context', G((ctx) => {
    const rec = sessionFor(ctx);
    if (rec instanceof Response) return rec;
    const pinned = Number(new URLSearchParams(globalThis.location?.search ?? '').get('mockContext'));
    const used = Math.round(pinned > 0 && pinned <= 1 ? CONTEXT_WINDOW * pinned : rec.context);
    const servers = rec.project.row.mcp_servers;
    const mcpTools = servers.filter((m) => m.enabled !== false).length * 6;
    const toolNames = ['read', 'write', 'edit', 'glob', 'grep', 'ls', 'bash', 'todo_write', 'agent', 'batch', 'memory', 'skill', 'ask_user', 'web_fetch'];
    const tools = [
      ...toolNames.map((name, i) => ({ name, source: 'builtin' as const, server: null, tokens: 180 + ((i * 97) % 260) })),
      ...servers.filter((m) => m.enabled !== false).flatMap((m) => Array.from({ length: 6 }, (_, i) => ({ name: `mcp__${m.name}__${['open_map', 'list_layers', 'read_tile', 'write_tile', 'find_path', 'export'][i]}`, source: 'mcp' as const, server: m.name, tokens: 140 + i * 23 }))),
    ];
    const fixed = { system_tools: tools.filter((t) => t.source === 'builtin').reduce((n, t) => n + t.tokens, 0), mcp_tools: tools.filter((t) => t.source === 'mcp').reduce((n, t) => n + t.tokens, 0), system_prompt: 1450, skills: 210, instructions: 380, memory: 96 };
    const static_ = Object.values(fixed).reduce((n, v) => n + v, 0);
    const messages = Math.max(0, used - static_);
    const scale = used < static_ ? used / static_ : 1;
    const breakdown: AgentSessionContext['breakdown'] = [
      { key: 'messages', tokens: messages, estimated: true },
      ...(Object.entries(fixed) as [AgentSessionContext['breakdown'][number]['key'], number][]).map(([key, tokens]) => ({ key, tokens: Math.round(tokens * scale), estimated: true })),
    ];
    const body: AgentSessionContext = {
      session_id: rec.row.id, loaded: true, model: rec.row.model, used, limit: CONTEXT_WINDOW, compact_at: Math.floor(CONTEXT_WINDOW * 0.75), measured: rec.row.usage.requests > 0 || pinned > 0,
      breakdown, tools, instruction_files: [{ path: 'MOONPIE.md', tokens: 380, truncated: false }], memory: { tokens: 96, entries: 3 },
      skills: ['release-notes', 'triage'],
      environment: {
        project: { id: rec.project.row.id, name: rec.project.row.name }, cwd: '/workspace',
        git: rec.project.row.origin.type === 'git' ? { branch: 'main', commit: '3f9c2a1d8e7b6c5a4f3e2d1c0b9a8f7e6d5c4b3a', remote: rec.project.row.origin.url } : null,
        sandbox: rec.row.sandbox, permission_mode: rec.row.permission_mode, max_mode: MAX_MODE,
      },
      connectors: servers.map((m) => ({ name: m.name, transport: m.transport, enabled: m.enabled !== false, shared: m.shared === true, state: m.enabled === false ? 'disabled' as const : 'connected' as const, tools: m.enabled === false ? 0 : 6, error: null })),
    };
    return json(body);
  }));
  router.get('/api/sessions/:id/events', G((ctx) => {
    const rec = sessionFor(ctx);
    if (rec instanceof Response) return rec;
    const cursor = ctx.query.get('after') ?? ctx.headers.get('last-event-id');
    const after = cursor !== null && /^\d+$/.test(cursor) ? Number(cursor) : undefined;
    return sse(ctx, (sink, onClose) => {
      // `SseSink.send` has no id parameter; an `id:` line rides along behind the event name.
      const deliver = (ev: AgentStreamEvent): void => sink.send(ev, 'snapshot' in ev && ev.snapshot ? ev.kind : `${ev.kind}\nid: ${ev.seq}`);
      sink.comment('connected');
      deliver({ seq: rec.row.last_seq, time: world.now, session_id: rec.row.id, kind: 'session', session: sessionApi(rec), snapshot: true });
      if (after !== undefined) for (const ev of rec.log) if (ev.seq > after) deliver(ev);
      rec.subs.add(deliver);
      onClose(() => rec.subs.delete(deliver));
    });
  }));

  // ---------------------------------------------------------------- fleets

  router.post('/api/fleets', G((ctx) => {
    const parsed = parse(FleetCreateSchema, ctx.body);
    if (!parsed.ok) return parsed.res;
    const input = parsed.data;
    const denied = modeAllowed(input.permission_mode);
    if (denied) return denied;
    let project: ProjectRec | null = null;
    if (input.project_id) {
      project = projects.get(input.project_id) ?? null;
      if (!project || project.row.deleted_at !== null) return noProject();
    } else if (input.project_per_task?.template && !TEMPLATE_FILES[input.project_per_task.template]) {
      return err(400, 'invalid_request', `no such template "${input.project_per_task.template}"`);
    }
    const fill = (template: string, value: string | Record<string, string | number | boolean>): string =>
      template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, name: string) => (typeof value === 'string' ? (name === 'input' ? value : whole) : name in value ? String(value[name]) : whole));
    const tasks: { prompt: string; label?: string | undefined }[] =
      input.tasks ?? input.prompts?.map((prompt) => ({ prompt })) ?? (input.inputs ?? []).map((value) => ({ prompt: fill(input.template ?? '', value) }));
    if (tasks.length === 0) return err(400, 'invalid_request', 'a fleet needs at least one task');
    if (tasks.length > 200) return err(400, 'invalid_request', 'a fleet may have at most 200 tasks');
    const f = createFleet({
      name: input.name || `Fleet of ${tasks.length}`, project, per: input.project_per_task ? { template: input.project_per_task.template, name_prefix: input.project_per_task.name_prefix, network: input.project_per_task.network } : null,
      model: input.model ?? LLM_DEFAULT, mode: input.permission_mode ?? 'ask', concurrency: Math.min(input.concurrency, 8), tasks,
    });
    syncFleet(f);
    world.addAudit(actor(), 'fleet.create', f.fleet.id, true, `${tasks.length} tasks, ${f.fleet.concurrency} at once`);
    return json(fleetApi(f), 201);
  }));
  router.get('/api/fleets', G(() => json({ fleets: [...fleets.values()].filter((f) => !f.deleted).map(fleetApi).sort((a, b) => b.created_at - a.created_at) })));
  router.get('/api/fleets/:id', G((ctx) => {
    const f = fleetOf(ctx);
    return f ? json(fleetApi(f)) : noFleet();
  }));
  router.post('/api/fleets/:id/cancel', G((ctx) => {
    const f = fleetOf(ctx);
    if (!f) return noFleet();
    cancelFleet(f);
    world.addAudit(actor(), 'fleet.cancel', f.fleet.id);
    return json(fleetApi(f));
  }));
  router.post('/api/fleets/:id/retry', G((ctx) => {
    const f = fleetOf(ctx);
    if (!f) return noFleet();
    const again = f.tasks.filter((t) => t.task.state === 'failed' || t.task.state === 'cancelled' || t.task.state === 'interrupted');
    if (again.length === 0) return err(409, 'conflict', 'no failed, cancelled or interrupted task to retry');
    for (const t of again) {
      t.task.state = 'queued';
      t.task.activity = 'Queued';
      t.task.error = null;
      t.task.finished_at = null;
      t.task.started_at = null;
      t.sess = null;
      t.text = '';
      t.task.result_preview = '';
    }
    f.fleet.state = 'running';
    f.fleet.finished_at = null;
    f.cancelling = false;
    // A second attempt of a task the seed made fail goes through, so retry visibly helps.
    const before = again.map((t) => t.flavor);
    syncFleet(f);
    again.forEach((t, i) => {
      if (t.sess && before[i] === 'fail' && t.sess.run) t.sess.run.turns = buildScript(t.sess, t.task.prompt, 'short');
    });
    world.addAudit(actor(), 'fleet.retry', f.fleet.id);
    return json(fleetApi(f));
  }));
  router.get('/api/fleets/:id/results', G((ctx) => {
    const f = fleetOf(ctx);
    if (!f) return noFleet();
    const results = fleetResults(f);
    const jsonl = ctx.query.get('format') === 'jsonl';
    const headers: Record<string, string> = flag(ctx.query.get('download')) ? { 'Content-Disposition': `attachment; filename="${f.fleet.id}-results.${jsonl ? 'jsonl' : 'json'}"` } : {};
    if (jsonl) return binary(new TextEncoder().encode(results.map((r) => JSON.stringify(r)).join('\n') + (results.length ? '\n' : '')), 'application/x-ndjson; charset=utf-8', headers);
    return json({ fleet_id: f.fleet.id, state: f.fleet.state, results }, 200, headers);
  }));
  router.delete('/api/fleets/:id', G((ctx) => {
    const f = fleetOf(ctx);
    if (!f) return noFleet();
    if (f.fleet.state === 'running') return err(409, 'conflict', 'cancel the fleet before deleting it');
    f.deleted = true;
    world.addAudit(actor(), 'fleet.delete', f.fleet.id);
    return json({ deleted: true });
  }));
  router.get('/api/fleets/:id/events', G((ctx) => {
    const f = fleetOf(ctx);
    if (!f) return noFleet();
    return sse(ctx, (sink, onClose) => {
      sink.comment('connected');
      let sent = '';
      const push = (): void => {
        const fleet = fleetApi(f);
        const body = JSON.stringify(fleet);
        if (body !== sent) {
          sent = body;
          sink.send({ kind: 'fleet', fleet } satisfies FleetStreamEvent, 'fleet');
        }
        if (fleet.state !== 'running' || f.deleted) sink.close();
      };
      onClose(world.onTick(push));
      push();
    });
  }));
}
