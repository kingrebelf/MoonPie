/**
 * The background agent's work as Live mode sees it: harness events folded into a short feed (what scrolls under the
 * avatar), the open question or approval, the todo list, and how much has happened since the character last spoke.
 * `shouldNarrate` is the cheap first half of the decision model: whether it is worth asking the narrator at all.
 * Pure: no timers, no I/O.
 */

/** A harness event as both apps pass it (web: `kind: agent` events; desktop: `session.event`), plus run ends. */
export interface WorkerEvent {
  type: string;
  [field: string]: unknown;
}

export type WorkKind = 'brief' | 'tool' | 'text' | 'todo' | 'ask' | 'permission' | 'subagent' | 'done' | 'error' | 'memory' | 'note';
export type WorkState = 'running' | 'ok' | 'failed' | 'waiting' | 'info';

export interface WorkItem {
  id: string;
  at: number;
  kind: WorkKind;
  state: WorkState;
  title: string;
  detail?: string;
  /** How much this matters to the user (0..10); drives when the character speaks up. */
  weight: number;
  /** Behind the scenes only (briefs, narrator decisions): shown when the user opens the curtain. */
  backstage?: boolean;
}

export interface PendingAsk {
  requestId: string;
  question: string;
  options: string[];
}
export interface PendingPermission {
  requestId: string;
  summary: string;
  tool: string;
  /** The action is on the danger list (deleting, sending, spending, production ...): always ask the user. */
  dangerous: boolean;
}

export interface Todo {
  content: string;
  status: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** A short title for a tool call. */
export function toolTitle(name: string, summary: string, args: Record<string, unknown>): string {
  if (summary) return clip(oneLine(summary), 120);
  const pick = str(args['path']) || str(args['file_path']) || str(args['command']) || str(args['query']) || str(args['url']) || str(args['prompt']);
  return clip(oneLine(pick ? `${name}: ${pick}` : name), 120);
}

/** Weight of a finished tool: making something matters more than reading something. */
function toolWeight(name: string, ok: boolean): number {
  if (!ok) return 4;
  if (/image|video|music|sound|speech|3d|render|generate|avatar/i.test(name)) return 5;
  if (/write|edit|create|patch|apply|save|commit|deploy/i.test(name)) return 3;
  if (/bash|shell|exec|run|test/i.test(name)) return 2;
  return 1;
}

export class WorkLog {
  items: WorkItem[] = [];
  todos: Todo[] = [];
  ask: PendingAsk | null = null;
  // Parallel read-only tools can each ask for approval before either finishes.
  private readonly permissions = new Map<string, { request: PendingPermission; item: WorkItem }>();
  get permission(): PendingPermission | null {
    return this.permissions.values().next().value?.request ?? null;
  }
  get pendingCount(): number { return this.permissions.size; }
  /** The worker is running a task. */
  running = false;
  /** The last thing it said (its running commentary), and its final summary. */
  lastText = '';
  finalText = '';
  /** Weight of what happened since the character last spoke about the work, and the items it covers. */
  unsaid = 0;
  unsaidFrom = 0;
  /** A finish not yet announced, a question or approval not yet asked out loud. */
  finishedUnsaid = false;
  needsUserUnsaid = false;
  startedAt = 0;
  lastActivity = 0;
  private seq = 0;
  private readonly tools = new Map<string, WorkItem>();
  private readonly limit: number;

  constructor(limit = 400) {
    this.limit = limit;
  }

  add(item: Omit<WorkItem, 'id' | 'at'> & { at?: number }): WorkItem {
    const full: WorkItem = { id: `w${++this.seq}`, at: item.at ?? Date.now(), ...item };
    this.items.push(full);
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
    if (!full.backstage) {
      this.unsaid += full.weight;
      this.lastActivity = full.at;
    }
    return full;
  }

  /** Fold one event in. Returns the item it added or changed (null: nothing to show). */
  apply(e: WorkerEvent, now = Date.now()): WorkItem | null {
    switch (e.type) {
      case 'run_started':
        this.running = true;
        this.startedAt = now;
        this.lastText = '';
        this.finalText = '';
        return this.add({ kind: 'note', state: 'info', title: 'Started working on it', weight: 0, at: now });
      case 'tool_call_started': {
        const args = (e['args'] && typeof e['args'] === 'object' ? e['args'] : {}) as Record<string, unknown>;
        const name = str(e['name']);
        if (name === 'todo_write' || name === 'ask_user') return null;
        const item = this.add({ kind: 'tool', state: 'running', title: toolTitle(name, str(e['summary']), args), weight: 0.5, at: now });
        this.tools.set(str(e['toolCallId']), item);
        this.running = true;
        return item;
      }
      case 'tool_call_finished': {
        const item = this.tools.get(str(e['toolCallId']));
        if (!item) return null;
        this.tools.delete(str(e['toolCallId']));
        const ok = e['ok'] === true;
        item.state = ok ? 'ok' : 'failed';
        const w = toolWeight(str(e['name']), ok);
        item.weight += w;
        this.unsaid += w;
        this.lastActivity = now;
        if (!ok) item.detail = clip(oneLine(str(e['output'])), 200);
        return item;
      }
      case 'message_done': {
        const msg = e['message'] as { content?: unknown } | undefined;
        const text = (typeof msg?.content === 'string' ? msg.content : Array.isArray(msg?.content) ? (msg.content as { text?: unknown }[]).map((p) => str(p?.text)).join(' ') : '').trim();
        if (!text) return null;
        this.lastText = text;
        return this.add({ kind: 'text', state: 'info', title: clip(text, 240), weight: 1, at: now });
      }
      case 'todo_updated': {
        const todos = Array.isArray(e['todos']) ? (e['todos'] as { content?: unknown; status?: unknown }[]) : [];
        const before = new Map(this.todos.map((t) => [t.content, t.status]));
        this.todos = todos.map((t) => ({ content: str(t.content), status: str(t.status) }));
        const newlyDone = this.todos.filter((t) => t.status === 'completed' && before.get(t.content) !== 'completed');
        if (newlyDone.length === 0 && before.size > 0) return null;
        if (newlyDone.length === 0) return this.add({ kind: 'todo', state: 'info', title: `Plan: ${this.todos.length} steps`, detail: this.todos.map((t) => t.content).join(' · '), weight: 2, at: now });
        return this.add({ kind: 'todo', state: 'ok', title: `Done: ${clip(newlyDone.map((t) => t.content).join('; '), 160)}`, weight: 2.5 * newlyDone.length, at: now });
      }
      case 'ask_user': {
        this.ask = { requestId: str(e['requestId']), question: str(e['question']), options: Array.isArray(e['options']) ? (e['options'] as unknown[]).map(str) : [] };
        this.needsUserUnsaid = true;
        return this.add({ kind: 'ask', state: 'waiting', title: clip(oneLine(this.ask.question), 240), detail: this.ask.options.join(' · ') || undefined, weight: 10, at: now });
      }
      case 'ask_user_resolved':
        if (this.ask && this.ask.requestId === str(e['requestId'])) this.ask = null;
        this.settle('ask');
        return null;
      case 'permission_requested': {
        const request = { requestId: str(e['requestId']), summary: str(e['summary']), tool: str(e['tool']), dangerous: e['dangerous'] === true || e['risk'] === 'danger' };
        if (!request.requestId || this.permissions.has(request.requestId)) return null;
        const item = this.add({ kind: 'permission', state: 'waiting', title: clip(oneLine(`Wants to: ${request.summary || request.tool}`), 240), detail: str(e['reason']) || undefined, weight: 10, at: now });
        if (!this.permissions.size) this.needsUserUnsaid = true;
        this.permissions.set(request.requestId, { request, item });
        return item;
      }
      case 'permission_resolved': {
        const id = str(e['requestId']);
        const entry = this.permissions.get(id);
        if (!entry) return null;
        const first = id === this.permission?.requestId;
        entry.item.state = e['decision'] === 'deny' || e['timedOut'] ? 'failed' : 'ok';
        this.permissions.delete(id);
        if (first) this.needsUserUnsaid = !!this.permission || !!this.ask;
        return null;
      }
      case 'subagent_started':
        return this.add({ kind: 'subagent', state: 'running', title: clip(`Helper: ${oneLine(str(e['description']))}`, 160), weight: 1.5, at: now });
      case 'subagent_finished':
        return this.add({ kind: 'subagent', state: e['ok'] === true ? 'ok' : 'failed', title: clip(`Helper finished: ${oneLine(str(e['report']))}`, 200), weight: 2, at: now });
      case 'error':
        if (e['fatal'] !== true) return null;
        return this.add({ kind: 'error', state: 'failed', title: clip(oneLine(str(e['message'])), 200), weight: 6, at: now });
      case 'run_finished': {
        this.running = false;
        this.finalText = str(e['final_text']).trim() || this.lastText;
        const status = str(e['status']) || 'completed';
        this.finishedUnsaid = true;
        this.ask = null;
        for (const { item } of this.permissions.values()) item.state = 'failed';
        this.permissions.clear();
        this.needsUserUnsaid = false;
        const ok = status === 'completed';
        return this.add({ kind: ok ? 'done' : 'error', state: ok ? 'ok' : 'failed', title: ok ? 'Finished' : `Stopped (${status.replace('_', ' ')})`, detail: clip(this.finalText, 600) || undefined, weight: 10, at: now });
      }
      default:
        return null;
    }
  }

  private settle(kind: WorkKind): void {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i] as WorkItem;
      if (it.kind === kind && it.state === 'waiting') {
        it.state = 'ok';
        break;
      }
    }
  }

  /** The character spoke about the work: start counting again. */
  markSaid(): void {
    this.unsaid = 0;
    this.unsaidFrom = this.items.length;
    this.finishedUnsaid = false;
    this.needsUserUnsaid = false;
  }

  /** What happened since the character last spoke, for the narrator. */
  digest(max = 14): string {
    const fresh = this.items.slice(this.unsaidFrom).filter((i) => !i.backstage);
    const lines = fresh.slice(-max).map((i) => `- ${i.kind}${i.state === 'failed' ? ' (failed)' : ''}: ${i.title}${i.detail ? ` — ${clip(i.detail, 200)}` : ''}`);
    if (fresh.length > max) lines.unshift(`- (${fresh.length - max} earlier steps)`);
    return lines.join('\n');
  }

  /** The work in a few lines, for the talker's prompt. */
  summary(): string {
    const lines: string[] = [];
    if (this.running) lines.push(`Status: working for ${Math.max(1, Math.round((Date.now() - this.startedAt) / 1000))} s.`);
    else if (this.finalText) lines.push(`Status: finished. Result: ${clip(this.finalText, 500)}`);
    else lines.push('Status: idle.');
    if (this.todos.length) lines.push(`Plan: ${this.todos.map((t) => `${t.status === 'completed' ? '[x]' : t.status === 'in_progress' ? '[>]' : '[ ]'} ${t.content}`).join('; ')}`);
    const recent = this.items.filter((i) => !i.backstage && i.kind !== 'brief').slice(-6);
    if (recent.length) lines.push(`Recent: ${recent.map((i) => i.title).join(' | ')}`);
    if (this.ask) lines.push(`WAITING FOR THE USER: it asks "${this.ask.question}"${this.ask.options.length ? ` (options: ${this.ask.options.join(', ')})` : ''}`);
    if (this.permission) lines.push(`WAITING FOR THE USER'S OK: it wants to ${this.permission.summary || this.permission.tool}`);
    return lines.join('\n');
  }
}

/** What the decision model looks at to choose whether the character speaks up now. */
export interface GateInput {
  now: number;
  /** The character is speaking, the user is speaking, or a reply is being written. */
  busy: boolean;
  /** When the character last finished speaking, and when the user last said something. */
  lastSpoke: number;
  lastHeard: number;
  running: boolean;
  unsaid: number;
  finishedUnsaid: boolean;
  needsUserUnsaid: boolean;
  /** 0 (only when it matters) .. 2 (chatty). */
  chattiness: number;
  /** The character asked the user something and the user has not answered yet: wait for them. */
  awaitingAnswer?: boolean;
}

export interface GateResult {
  ask: boolean;
  /** The narrator must speak (finish, a question for the user): it may not answer SKIP. */
  must: boolean;
  reason: string;
}

/**
 * Whether to ask the narrator now. Never while anyone is talking; at once for a finish or a question for the user;
 * for ordinary progress only after a quiet spell, sooner when a lot happened, and now and then while a long task runs.
 */
export function shouldNarrate(g: GateInput): GateResult {
  const no = (reason: string): GateResult => ({ ask: false, must: false, reason });
  if (g.busy) return no('someone is talking');
  const quiet = g.now - Math.max(g.lastSpoke, g.lastHeard);
  if (quiet < 1200) return no('just spoke');
  if (g.needsUserUnsaid) return { ask: true, must: true, reason: 'the agent needs the user to answer or approve something' };
  if (g.finishedUnsaid) return { ask: true, must: true, reason: 'the work just finished' };
  if (!g.running) return no('idle');
  // A question is on the table: the user's turn. Only something they must know breaks the silence (above).
  if (g.awaitingAnswer) return no('waiting for the user to answer');
  // Silence is fine. Speak up only when enough new has happened to be worth interrupting the quiet for.
  if (g.chattiness <= 0) return no('quiet mode: only what matters');
  const scale = g.chattiness >= 2 ? 0.6 : 1;
  if (g.unsaid >= 8 && quiet >= 10000 * scale) return { ask: true, must: false, reason: 'a lot of new work happened' };
  if (g.unsaid >= 4 && quiet >= 25000 * scale) return { ask: true, must: false, reason: 'notable new progress' };
  return no('nothing worth saying yet');
}
